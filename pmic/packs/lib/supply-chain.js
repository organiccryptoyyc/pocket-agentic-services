// Supply chain dependency graph (Batch 7.3, R3): POST /v1/supplier/supply-chain {supplier, max_subsidiaries?}.
//
// For one company, by LEI, ticker, CIK, entity_id or exact legal name (it need not be a federal contractor):
//   ownership   its GLEIF record, direct and ultimate parents, and its ultimately consolidated subsidiaries (GLEIF
//               Level 2, CC0), as nodes and edges.
//   screening   every node's legal name against the U.S. Consolidated Screening List (trade.gov, 11 lists) and the
//               UFLPA Entity List (DHS, forced labor). The company and its parents also get the partial-name match the
//               supplier routes use; subsidiaries, which can number in the hundreds, are matched on exact names only.
//   exposure    where the subsidiaries are registered: countries, concentration (HHI), share outside the company's
//               own country, share in China or Hong Kong, and any in comprehensively sanctioned countries.
//   assessment  a rule-based level (low / elevated / high) with the reasons, like the supplier score: no percentile,
//               so it reads the same on the first call as on the hundredth.
// Name screening is not a clearance, and a match needs review against addresses and identifiers.
// deps: gleif(path) -> { ok, status, body }; hubResolve(id) -> registry entry | null; csl() -> { results, sources,
// loaded_at }; uflpa() -> { list, loaded_at }; now.
"use strict";

const crypto = require("crypto");
const G = require("./gleif");
const S = require("./supplier");
const R = require("./supplier-risk");

const MAX_DEFAULT = 500;
const MAX_LIMIT = 1000;
const PAGE = 200;
const NODES_LISTED = 300;
// OFAC programs that bar nearly all dealings with the country.
const EMBARGOED = { CU: "Cuba", IR: "Iran", KP: "North Korea", SY: "Syria" };
// Countries under broad (not comprehensive) US sanctions programs.
const BROAD = { RU: "Russia", BY: "Belarus", VE: "Venezuela", MM: "Burma (Myanmar)" };
const UFLPA_PAGE = "https://www.dhs.gov/uflpa-entity-list";
const CSL_PAGE = "https://www.trade.gov/consolidated-screening-list";

const sha256 = (x) => crypto.createHash("sha256").update(JSON.stringify(x)).digest("hex");
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const day = (t) => new Date(t).toISOString().slice(0, 10);

class ChainError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// The company's LEI and names: the hub registry (ticker, CIK, entity_id, LEI, legal names), else an LEI, else one
// active GLEIF entity with exactly that legal name. Never the nearest name.
async function resolveLei(input, deps) {
  if (typeof input !== "string" || !input.trim()) throw new ChainError(400, "invalid_input", "field 'supplier' is required: an LEI, ticker, CIK, entity_id or exact legal name", { field: "supplier" });
  const raw = input.trim().slice(0, 200);
  const up = raw.toUpperCase();
  const hit = await deps.hubResolve(raw).catch(() => null);
  if (hit && hit.entity && hit.entity.identifiers && hit.entity.identifiers.lei) {
    return { lei: hit.entity.identifiers.lei, entityId: hit.entity_id, resolution: { input: raw, matched_on: `registry_${hit.matched_on}`, entity_id: hit.entity_id } };
  }
  if (G.isValidLei(up)) return { lei: up, entityId: hit ? hit.entity_id : null, resolution: { input: raw, matched_on: "lei" } };
  const name = hit && hit.entity ? hit.entity.name : raw;
  let found;
  try {
    found = await G.search(name, null, deps.gleif);
  } catch (e) {
    throw new ChainError(400, "upstream_unavailable", "GLEIF did not answer; try again shortly");
  }
  if (found.status === "resolved") return { lei: found.lei, entityId: hit ? hit.entity_id : null, resolution: { input: raw, matched_on: "gleif_exact_legal_name" } };
  throw new ChainError(400, "supplier_not_found", `no single active GLEIF entity is named exactly '${name}'; pass its LEI`, { field: "supplier", candidates: (found.candidates || []).slice(0, 10) });
}

async function subsidiaries(lei, total, max, gleif) {
  const out = [];
  const pages = Math.ceil(Math.min(total, max) / PAGE);
  for (let n = 1; n <= pages; n++) {
    const r = await gleif(`/lei-records/${lei}/ultimate-children?page%5Bsize%5D=${PAGE}&page%5Bnumber%5D=${n}`);
    if (!r.ok || !r.body || !Array.isArray(r.body.data)) throw new ChainError(400, "upstream_unavailable", `GLEIF answered HTTP ${r.status} for the subsidiaries of ${lei}; try again shortly`);
    for (const d of r.body.data) out.push(G.entityOf(d));
    if (r.body.data.length < PAGE) break;
  }
  return out.slice(0, max);
}

const hhi = (counts, total) => (total ? round([...counts.values()].reduce((a, n) => a + (100 * n / total) ** 2, 0), 0) : null);

function exposureOf(entity, subs) {
  const home = entity.legal_address.country;
  const by = new Map();
  for (const s of subs) {
    const c = s.legal_address.country || "unknown";
    by.set(c, (by.get(c) || 0) + 1);
  }
  const n = subs.length;
  const inSet = (set) => Object.keys(set).filter((c) => by.has(c)).map((c) => ({ country: c, name: set[c], subsidiaries: by.get(c) }));
  return {
    subsidiaries: n,
    countries: [...by.keys()].filter((c) => c !== "unknown").length,
    country_hhi: hhi(by, n),
    outside_home_pct: n ? round(100 * subs.filter((s) => s.legal_address.country && s.legal_address.country !== home).length / n) : null,
    china_hong_kong_pct: n ? round(100 * ((by.get("CN") || 0) + (by.get("HK") || 0)) / n) : null,
    embargoed_countries: inSet(EMBARGOED),
    broad_sanctions_countries: inSet(BROAD),
    by_country: [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([country, count]) => ({ country, subsidiaries: count, share_pct: round(100 * count / n) })),
    home_country: home,
  };
}

// Exact-name index of a list, built once per list load.
const indexCache = new WeakMap();
function exactIndex(listObj, entriesOf) {
  if (indexCache.has(listObj)) return indexCache.get(listObj);
  const idx = new Map();
  for (const e of entriesOf(listObj)) {
    for (const n of e.names) {
      const k = S.nameKey(n);
      if (k.length < 2) continue;
      if (!idx.has(k)) idx.set(k, []);
      idx.get(k).push(e);
    }
  }
  indexCache.set(listObj, idx);
  return idx;
}
const cslEntries = (csl) => (csl.results || []).map((e) => ({ names: [e.name, ...(e.alt_names || [])].filter(Boolean), e }));
const uflpaEntries = (u) => (u.list || []).map((e) => ({ names: [e.name, ...(e.aliases || [])], e }));

// Partial matching (word-boundary containment, the shorter side at least two words) for the few top names.
function uflpaScreen(names, u) {
  const keys = names.map(S.nameKey).filter((k) => k.length >= 2);
  const out = [];
  for (const e of u.list || []) {
    let best = null;
    for (const n of [e.name, ...(e.aliases || [])]) {
      const lk = S.nameKey(n);
      for (const k of keys) {
        if (lk === k) { best = { match: "exact", matched_name: n }; break; }
        const [short, long] = lk.length < k.length ? [lk, k] : [k, lk];
        if (!best && short.split(" ").length >= 2 && ` ${long} `.includes(` ${short} `)) best = { match: "partial", matched_name: n };
      }
      if (best && best.match === "exact") break;
    }
    if (best) out.push({ ...best, list: "UFLPA Entity List (DHS)", listed_name: e.name, effective: e.effective, source_list_url: UFLPA_PAGE });
  }
  return out;
}

// Which of the company and its parents a listed name matched: equal keys, else word-boundary containment either way.
function nodeFor(top, listedName) {
  const lk = S.nameKey(listedName);
  const keys = (t) => [t.name, ...(t.other_names || [])].map(S.nameKey).filter((k) => k.length >= 2);
  const hit = top.find((t) => keys(t).includes(lk))
    || top.find((t) => keys(t).some((k) => ` ${k} `.includes(` ${lk} `) || ` ${lk} `.includes(` ${k} `)));
  return (hit || top[0]).lei;
}

function screenNodes(top, subs, csl, uflpa) {
  const res = { csl: null, uflpa: null };
  // GLEIF's other names too: a Chinese legal name often has its English trading name there.
  const topNames = [...new Set(top.flatMap((t) => [t.name, ...(t.other_names || [])]).filter(Boolean))];
  if (csl) {
    const matches = R.screen(topNames, csl).map((m) => ({ ...m, node: nodeFor(top, m.matched_name) }));
    const idx = exactIndex(csl, cslEntries);
    for (const s of subs) {
      for (const [nm, { e }] of [s.legal_name, ...(s.other_names || [])].flatMap((nm) => (idx.get(S.nameKey(nm)) || []).map((x) => [nm, x]))) {
        matches.push({ match: "exact", matched_name: nm, list: e.source, listed_name: e.name, programs: e.programs || [], start_date: e.start_date || null, country: (e.addresses && e.addresses[0] && e.addresses[0].country) || null, source_list_url: e.source_list_url || null, id: e.id, node: s.lei });
      }
    }
    res.csl = { lists: csl.sources || [], entries_screened: (csl.results || []).length, list_read_at: csl.loaded_at || null, matches: matches.slice(0, 50) };
  }
  if (uflpa) {
    const matches = uflpaScreen(topNames, uflpa).map((m) => ({ ...m, node: nodeFor(top, m.matched_name) }));
    const idx = exactIndex(uflpa, uflpaEntries);
    for (const s of subs) for (const [nm, { e }] of [s.legal_name, ...(s.other_names || [])].flatMap((nm) => (idx.get(S.nameKey(nm)) || []).map((x) => [nm, x]))) matches.push({ match: "exact", matched_name: nm, list: "UFLPA Entity List (DHS)", listed_name: e.name, effective: e.effective, source_list_url: UFLPA_PAGE, node: s.lei });
    res.uflpa = { entities_screened: (uflpa.list || []).length, list_read_at: uflpa.loaded_at || null, ...(uflpa.via ? { copy: uflpa.via === "hub" ? "PMIC hub copy of the DHS page" : "DHS page" } : {}), matches: matches.slice(0, 50) };
  }
  return res;
}

function assess(exposure, screening, own) {
  const reasons = [];
  let level = "low";
  const raise = (to, why) => {
    if (to === "high" || (to === "elevated" && level === "low")) level = to;
    reasons.push({ level: to, reason: why });
  };
  for (const [k, label] of [["csl", "the U.S. Consolidated Screening List"], ["uflpa", "the UFLPA Entity List (forced labor)"]]) {
    const ms = (screening[k] && screening[k].matches) || [];
    const exact = ms.filter((m) => m.match === "exact");
    if (exact.length) raise("high", `${exact.length} exact name match(es) on ${label}, first: ${exact[0].matched_name} = ${exact[0].listed_name} (${exact[0].list})`);
    else if (ms.length) raise("elevated", `${ms.length} similar name(s) on ${label} for the company or its parents, first: ${ms[0].listed_name}; review before relying on it`);
  }
  if (exposure.embargoed_countries.length) raise("high", `subsidiaries registered in comprehensively sanctioned countries: ${exposure.embargoed_countries.map((c) => `${c.name} (${c.subsidiaries})`).join(", ")}`);
  if (exposure.broad_sanctions_countries.length) raise("elevated", `subsidiaries registered in countries under broad US sanctions: ${exposure.broad_sanctions_countries.map((c) => `${c.name} (${c.subsidiaries})`).join(", ")}`);
  if (exposure.china_hong_kong_pct !== null && exposure.china_hong_kong_pct >= 25) raise("elevated", `${exposure.china_hong_kong_pct}% of subsidiaries registered in China or Hong Kong (25% or more)`);
  if (exposure.subsidiaries >= 5 && exposure.country_hhi !== null && exposure.country_hhi >= 5000) raise("elevated", `subsidiaries concentrated in few countries (HHI ${exposure.country_hhi}, 5,000 or more)`);
  if (own && own.status === "exception" && G.OPAQUE.has(own.reason)) raise("elevated", `the company does not disclose its ultimate parent in GLEIF (${own.reason})`);
  // A list that could not be read leaves the answer incomplete: never "low" on a partial screen.
  const missing = [["csl", "the U.S. Consolidated Screening List"], ["uflpa", "the UFLPA Entity List (forced labor)"]].filter(([k]) => !screening[k]).map(([, label]) => label);
  for (const label of missing) reasons.push({ level: "incomplete", reason: `not screened against ${label}: it could not be read; try again shortly` });
  if (missing.length && level === "low") level = "incomplete";
  if (!reasons.length) reasons.push({ level: "low", reason: "no screening match, no subsidiaries in sanctioned countries, and no country concentration above the thresholds" });
  return { level, reasons, complete: !missing.length, method: "rule-based: exact list match or a subsidiary in an embargoed country = high; similar names, broad-sanctions countries, 25%+ of subsidiaries in China or Hong Kong, country HHI 5,000+ (5+ subsidiaries) or an undisclosed parent = elevated; else low; incomplete when a screening list could not be read and nothing else was found" };
}

async function supplyChain(body, deps) {
  const max = body.max_subsidiaries === undefined ? MAX_DEFAULT : body.max_subsidiaries;
  if (!Number.isInteger(max) || max < 1 || max > MAX_LIMIT) throw new ChainError(400, "invalid_input", `field 'max_subsidiaries' must be an integer from 1 to ${MAX_LIMIT}`, { field: "max_subsidiaries" });
  const who = await resolveLei(body.supplier, deps);
  let o;
  try {
    o = await G.lookup(who.lei, deps.gleif);
  } catch (e) {
    if (e.notFound) throw new ChainError(400, "supplier_not_found", `GLEIF has no record for LEI ${who.lei}`, { field: "supplier" });
    throw new ChainError(400, "upstream_unavailable", "GLEIF did not answer; try again shortly");
  }
  const total = o.children.ultimate || 0;
  const subs = total ? await subsidiaries(who.lei, total, max, deps.gleif) : [];
  const parent = (role, p) => (p.status === "reported" ? { role, lei: p.parent.lei, name: p.parent.legal_name, other_names: p.parent.other_names, country: p.parent.legal_address.country, status: p.parent.entity_status } : null);
  const top = [
    { role: "company", lei: o.entity.lei, name: o.entity.legal_name, other_names: o.entity.other_names, country: o.entity.legal_address.country, status: o.entity.entity_status },
    parent("direct_parent", o.direct_parent),
    parent("ultimate_parent", o.ultimate_parent),
  ].filter(Boolean).filter((n, i, a) => a.findIndex((x) => x.lei === n.lei) === i);
  const errs = {};
  const [csl, uflpa] = await Promise.all([deps.csl().catch((e) => { errs.csl = e; return null; }), deps.uflpa().catch((e) => { errs.uflpa = e; return null; })]);
  const screening = screenNodes(top, subs, csl, uflpa);
  const exposure = exposureOf(o.entity, subs);
  const flagged = new Set([...((screening.csl && screening.csl.matches) || []), ...((screening.uflpa && screening.uflpa.matches) || [])].map((m) => m.node));
  const subNodes = subs.map((s) => ({ role: "subsidiary", lei: s.lei, name: s.legal_name, country: s.legal_address.country, status: s.entity_status }));
  // Flagged subsidiaries first, so a truncated node list never hides one.
  const listed = [...subNodes.filter((n) => flagged.has(n.lei)), ...subNodes.filter((n) => !flagged.has(n.lei))].slice(0, NODES_LISTED);
  const edges = [
    ...(o.direct_parent.status === "reported" ? [{ from: o.entity.lei, to: o.direct_parent.parent.lei, type: "direct_parent" }] : []),
    ...(o.ultimate_parent.status === "reported" ? [{ from: o.entity.lei, to: o.ultimate_parent.parent.lei, type: "ultimate_parent" }] : []),
    ...listed.map((n) => ({ from: n.lei, to: o.entity.lei, type: "ultimately_consolidated_by" })),
  ];
  const out = {
    supplier: { name: o.entity.legal_name, lei: o.entity.lei, country: o.entity.legal_address.country, jurisdiction: o.entity.jurisdiction, entity_status: o.entity.entity_status },
    assessment: assess(exposure, screening, o.ultimate_parent),
    ownership: {
      direct_parent: o.direct_parent.status === "reported" ? { lei: o.direct_parent.parent.lei, name: o.direct_parent.parent.legal_name, country: o.direct_parent.parent.legal_address.country } : { status: o.direct_parent.status, reason: o.direct_parent.reason || null, meaning: o.direct_parent.meaning || null },
      ultimate_parent: o.ultimate_parent.status === "reported" ? { lei: o.ultimate_parent.parent.lei, name: o.ultimate_parent.parent.legal_name, country: o.ultimate_parent.parent.legal_address.country } : { status: o.ultimate_parent.status, reason: o.ultimate_parent.reason || null, meaning: o.ultimate_parent.meaning || null },
      direct_subsidiaries: o.children.direct,
      subsidiaries_total: total,
      subsidiaries_read: subs.length,
      truncated: subs.length < total,
    },
    exposure,
    screening: {
      consolidated_screening_list: screening.csl || { status: "unavailable", reason: "the Consolidated Screening List could not be read; try again shortly" },
      uflpa_entity_list: screening.uflpa || { status: "unavailable", reason: `the UFLPA Entity List could not be read (${String((errs.uflpa && errs.uflpa.message) || "no answer").slice(0, 80)}); try again shortly` },
      method: "legal names and GLEIF's other names; the company and its parents: exact and partial name matches (legal suffixes ignored); subsidiaries: exact name matches only",
    },
    graph: { nodes: [...top, ...listed], edges, nodes_listed: top.length + listed.length, nodes_total: top.length + subs.length },
    notes: [
      "Subsidiaries are the entities GLEIF records as ultimately consolidated by the company (Level 2 data the entities report); companies without an LEI and unconsolidated suppliers are not in GLEIF.",
      "Name screening only: a match needs review against addresses and identifiers before any action, and no match is not a clearance.",
      "Countries are the subsidiaries' legal (registered) addresses, not where they operate or make goods.",
    ],
    resolution: who.resolution,
    citations: [
      { source: "GLEIF LEI record and Level 2 relationships", url: o.entity.record_url },
      { source: "Consolidated Screening List (trade.gov)", url: CSL_PAGE },
      { source: "UFLPA Entity List (DHS)", url: UFLPA_PAGE },
    ],
    as_of: day(deps.now),
  };
  out.evidence_hash = sha256({ lei: o.content_hash, subs: subs.map((s) => [s.lei, s.legal_address.country, s.entity_status]), csl: (screening.csl || {}).matches, uflpa: (screening.uflpa || {}).matches });
  return { out, entityId: who.entityId };
}

module.exports = { supplyChain, resolveLei, exposureOf, screenNodes, assess, ChainError, EMBARGOED, BROAD };
