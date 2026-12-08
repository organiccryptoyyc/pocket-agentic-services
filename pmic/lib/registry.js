// Master entity registry (Batch 1.1, 2026-12-06): one entity_id for every identifier we hold.
//
// Built from the expanded catalog (entity_id, name, ticker, CIK, geography; per SEC company also CUSIP,
// FDA firm names, DailyMed labelers, ClinicalTrials.gov sponsors) plus config/entity_ids.json (LEI and the
// company-register number from GLEIF; later UEI, FEI and chain addresses). Every identifier resolves to
// exactly one entity, or the build fails: two entities sharing a CIK or LEI is a config error, never a guess.
// Names are the one fuzzy scheme: a normalized name shared by two entities answers with both as candidates.
//
//   resolve(reg, "0000078003")        -> { entity_id: "pfe", matched_on: "cik", ... }
//   resolve(reg, "lei:765LHXWGK1KXCLTFYQ30") -> { entity_id: "pfe", matched_on: "lei", ... }
"use strict";

const fs = require("fs");
const path = require("path");
const { ClientError } = require("./http");

// Order matters for bare values (no "scheme:" prefix): the first scheme whose shape fits is tried.
const SCHEMES = ["entity_id", "lei", "isin", "cusip", "cik", "ticker", "registration", "fei", "uei", "chain", "name"];

// ---- check digits ---------------------------------------------------------------------------

// ISO 17442: 18 characters + 2 check digits, letters as 10..35, whole number mod 97 == 1.
function leiValid(s) {
  if (!/^[A-Z0-9]{18}[0-9]{2}$/.test(s)) return false;
  let r = 0;
  for (const ch of s) {
    const v = /[0-9]/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of v) r = (r * 10 + Number(d)) % 97;
  }
  return r === 1;
}

// CUSIP: 8 characters + check digit (modulus 10 "double add double").
function cusipCheck(s8) {
  let sum = 0;
  for (let i = 0; i < 8; i++) {
    const c = s8[i];
    let v = /[0-9]/.test(c) ? Number(c) : /[A-Z]/.test(c) ? c.charCodeAt(0) - 55 : c === "*" ? 36 : c === "@" ? 37 : c === "#" ? 38 : NaN;
    if (Number.isNaN(v)) return null;
    if (i % 2 === 1) v *= 2;
    sum += Math.floor(v / 10) + (v % 10);
  }
  return String((10 - (sum % 10)) % 10);
}
const cusipValid = (s) => /^[A-Z0-9*@#]{8}[0-9]$/.test(s) && cusipCheck(s.slice(0, 8)) === s[8];

// ISIN: country + 9 characters + Luhn check digit over the letters-as-numbers expansion.
function isinCheck(s11) {
  const digits = [...s11].map((c) => (/[0-9]/.test(c) ? c : String(c.charCodeAt(0) - 55))).join("");
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return String((10 - (sum % 10)) % 10);
}
const isinValid = (s) => /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(s) && isinCheck(s.slice(0, 11)) === s[11];
const isinFromCusip = (cusip, country = "US") => `${country}${cusip}${isinCheck(country + cusip)}`;

// ---- normalization: one key per identifier ---------------------------------------------------

const SUFFIXES = new Set(["inc", "incorporated", "corp", "corporation", "co", "company", "plc", "ltd", "limited", "llc", "sa", "ag", "nv", "se", "group", "holding", "holdings"]);
function nameKey(s) {
  const words = String(s).toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  if (words[0] === "the" && words.length > 1) words.shift();
  while (words.length > 1 && SUFFIXES.has(words[words.length - 1])) words.pop();
  return words.join(" ");
}

const NORMALIZE = {
  entity_id: (v) => (/^[a-z0-9][a-z0-9-]{0,63}$/i.test(v) ? v.toLowerCase() : null),
  lei: (v) => { const s = v.toUpperCase(); return leiValid(s) ? s : null; },
  isin: (v) => { const s = v.toUpperCase(); return isinValid(s) ? s : null; },
  cusip: (v) => { const s = v.toUpperCase(); return cusipValid(s) ? s : null; },
  cik: (v) => (/^[0-9]{1,10}$/.test(v) && Number(v) > 0 ? String(Number(v)) : null),
  ticker: (v) => (/^[A-Za-z][A-Za-z.\-]{0,9}$/.test(v) ? v.toUpperCase() : null),
  // "<GLEIF RA code>:<number>"; the number with spaces and dashes dropped.
  registration: (v) => { const m = /^(RA[0-9]{6}):(.+)$/i.exec(v); return m ? `${m[1].toUpperCase()}:${m[2].replace(/[\s-]/g, "").toUpperCase()}` : null; },
  fei: (v) => (/^[0-9]{7,10}$/.test(v) ? String(Number(v)) : null),
  uei: (v) => { const s = v.toUpperCase(); return /^[A-Z0-9]{12}$/.test(s) ? s : null; },
  // "<chain>:<address>"; EVM addresses compare lowercased.
  chain: (v) => { const m = /^([a-z0-9-]{2,32}):(\S{8,128})$/i.exec(v); if (!m) return null; const a = /^0x[0-9a-f]{40}$/i.test(m[2]) ? m[2].toLowerCase() : m[2]; return `${m[1].toLowerCase()}:${a}`; },
  name: (v) => { const k = nameKey(v); return k.length >= 2 ? k : null; },
};

// ---- build ----------------------------------------------------------------------------------

function readOverlay(configDir) {
  const file = path.join(configDir, "entity_ids.json");
  if (!fs.existsSync(file)) return { sources: {}, entities: {} };
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function build(catalog, { configDir = require("./catalog").CONFIG_DIR, overlay = readOverlay(configDir) } = {}) {
  const sec = new Map(((catalog.sec && catalog.sec.companies) || []).map((c) => [c.ticker.toLowerCase(), c]));
  const records = new Map();
  for (const e of catalog.entities) {
    const co = sec.get(e.entity_id);
    const ov = (overlay.entities || {})[e.entity_id] || {};
    const ids = {
      ticker: e.ticker || null,
      cik: e.cik ? String(e.cik).padStart(10, "0") : null,
      cusip: (co && co.cusip) || null,
      isin: co && co.cusip ? isinFromCusip(co.cusip) : null,
      lei: ov.lei || null,
      registration: ov.registration || null,
      fei: ov.fei || [],
      uei: ov.uei || null,
      chain: ov.chain || [],
      fda_firm: co && co.fda_firm ? [co.fda_firm, ...(co.fda_aliases || [])] : [],
    };
    const names = [e.name, ov.lei_legal_name, ...(ov.aliases || []), ...ids.fda_firm, ...((co && co.dailymed_labelers) || []), ...((co && co.ctgov_sponsors) || [])].filter(Boolean);
    records.set(e.entity_id, { entity_id: e.entity_id, entity_type: e.entity_type, name: e.name, geography: e.geography || null, industry: e.industry || null, identifiers: ids, names: [...new Set(names)], lei_check: ov.lei_check || null });
  }
  for (const id of Object.keys(overlay.entities || {})) {
    if (!records.has(id)) throw new Error(`entity_ids.json: '${id}' is not an entity in the catalog`);
  }

  // scheme -> key -> entity_id (names: key -> Set of entity_ids)
  const index = Object.fromEntries(SCHEMES.map((s) => [s, new Map()]));
  const add = (scheme, raw, id) => {
    if (raw === null || raw === undefined || raw === "") return;
    const key = NORMALIZE[scheme](String(raw));
    if (key === null) throw new Error(`entity ${id}: ${scheme} '${raw}' is not a valid ${scheme}`);
    if (scheme === "name") {
      if (!index.name.has(key)) index.name.set(key, new Set());
      index.name.get(key).add(id);
      return;
    }
    const prev = index[scheme].get(key);
    if (prev && prev !== id) throw new Error(`${scheme} '${raw}' is claimed by both '${prev}' and '${id}'`);
    index[scheme].set(key, id);
  };
  for (const r of records.values()) {
    const x = r.identifiers;
    add("entity_id", r.entity_id, r.entity_id);
    add("ticker", x.ticker, r.entity_id);
    add("cik", x.cik, r.entity_id);
    add("cusip", x.cusip, r.entity_id);
    add("isin", x.isin, r.entity_id);
    add("lei", x.lei, r.entity_id);
    if (x.registration) add("registration", `${x.registration.authority}:${x.registration.number}`, r.entity_id);
    for (const f of x.fei) add("fei", f, r.entity_id);
    add("uei", x.uei, r.entity_id);
    for (const c of x.chain) add("chain", c, r.entity_id);
    for (const n of r.names) add("name", n, r.entity_id);
  }
  return { records, index, sources: overlay.sources || {} };
}

// ---- resolve --------------------------------------------------------------------------------

// The public view of one entity: every identifier, and where the ones from entity_ids.json came from.
function view(reg, id) {
  const r = reg.records.get(id);
  if (!r) return null;
  const x = r.identifiers;
  const src = {};
  if (x.lei) src.lei = { ...reg.sources.lei, ...(r.lei_check ? { lei_check: r.lei_check } : {}) };
  if (x.registration) src.registration = reg.sources.registration || null;
  if (x.cik || x.cusip) src.cik = { name: "SEC EDGAR company record", note: "CIK and CUSIP as configured for the SEC, 13F and FTD collectors; ISIN derived from the CUSIP" };
  return {
    entity_id: r.entity_id,
    entity_type: r.entity_type,
    name: r.name,
    geography: r.geography,
    industry: r.industry,
    identifiers: {
      ticker: x.ticker, cik: x.cik, cusip: x.cusip, isin: x.isin, lei: x.lei, registration: x.registration,
      fei: x.fei, uei: x.uei, chain: x.chain, fda_firm: x.fda_firm,
    },
    names: r.names,
    identifier_sources: src,
  };
}

function parse(input, scheme) {
  if (typeof input !== "string" || !input.trim() || input.length > 200) throw new ClientError(400, "invalid_input", "each identifier must be a non-empty string of at most 200 characters");
  const v = input.trim();
  if (scheme) {
    if (!SCHEMES.includes(scheme)) throw new ClientError(400, "invalid_input", `field 'scheme' must be one of: ${SCHEMES.join(", ")}`);
    return [[scheme, v]];
  }
  const m = /^([a-z_]+):(.+)$/i.exec(v);
  if (m && SCHEMES.includes(m[1].toLowerCase())) return [[m[1].toLowerCase(), m[2].trim()]];
  // A bare value: every scheme whose shape fits, in SCHEMES order ("chain" only with its chain prefix).
  return SCHEMES.filter((s) => s !== "registration" && s !== "fei" && s !== "uei").map((s) => [s, v]);
}

// One identifier -> { input, entity_id, matched_on } or { input, code, message, candidates? }.
function resolveOne(reg, input, scheme = null) {
  const tries = parse(input, scheme);
  for (const [s, raw] of tries) {
    const key = NORMALIZE[s](raw);
    if (key === null) continue;
    if (s === "name") {
      let hits = reg.index.name.get(key);
      let how = "name";
      // No exact name: a name that starts with every word sent ("Booz Allen Hamilton" -> "Booz Allen Hamilton
      // Holding Corporation", PNF 2026-12-08). Whole words only, at least 4 letters sent; two or more entities
      // answer as ambiguous with candidates, never a guess.
      if (!hits && key.length >= 4) {
        const found = new Set();
        for (const [k, ids] of reg.index.name) if (k.startsWith(key + " ")) for (const id of ids) found.add(id);
        if (found.size) { hits = found; how = "name_prefix"; }
      }
      if (!hits) continue;
      if (hits.size > 1) {
        const candidates = [...hits].slice(0, 10).map((id) => ({ entity_id: id, name: reg.records.get(id).name }));
        return { input, code: "ambiguous_identifier", message: `'${input}' names more than one entity (${candidates.map((c) => `${c.entity_id}: ${c.name}`).join("; ")}); send an exact identifier (LEI, CIK, ticker or entity_id)`, candidates };
      }
      return { input, entity_id: [...hits][0], matched_on: how };
    }
    const id = reg.index[s].get(key);
    if (id) return { input, entity_id: id, matched_on: s };
    if (tries.length === 1) break;
  }
  return { input, code: "unknown_identifier", message: `no entity in the registry has the identifier '${input}'`, schemes: SCHEMES };
}

// POST /v1/resolve {id, scheme?} | {ids: [...], scheme?}
// One id: the entity or a 400. A list (at most 100): resolved and unresolved side by side, always 200.
function query(reg, body) {
  const scheme = body.scheme === undefined || body.scheme === null ? null : body.scheme;
  if (scheme !== null && (typeof scheme !== "string" || !SCHEMES.includes(scheme))) throw new ClientError(400, "invalid_input", `field 'scheme' must be one of: ${SCHEMES.join(", ")}`);
  if (body.ids !== undefined) {
    if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length > 100) throw new ClientError(400, "invalid_input", "field 'ids' must be a list of 1 to 100 identifiers");
    const results = body.ids.map((x) => resolveOne(reg, x, scheme));
    return {
      count: results.length,
      resolved: results.filter((r) => r.entity_id).map((r) => ({ ...r, entity: view(reg, r.entity_id) })),
      unresolved: results.filter((r) => !r.entity_id),
    };
  }
  if (body.id === undefined) throw new ClientError(400, "invalid_input", "send 'id' (one identifier) or 'ids' (a list)");
  const r = resolveOne(reg, body.id, scheme);
  if (!r.entity_id) throw new ClientError(400, r.code, r.code === "unknown_identifier" ? `${r.message}; schemes: ${SCHEMES.join(", ")} (prefix one, e.g. 'lei:<LEI>', to skip guessing)` : r.message);
  return { ...r, entity: view(reg, r.entity_id) };
}

module.exports = { build, resolveOne, query, view, SCHEMES, leiValid, cusipValid, isinValid, isinFromCusip, nameKey };
