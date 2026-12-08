// Supplier Intelligence (Batch 3.1, plan R1): who a federal supplier is, what it holds, and who it is tied to.
//
//   POST /v1/supplier/profile        {supplier}
//   POST /v1/supplier/contracts      {supplier, from?, to?, sort?, limit?, family?}
//   POST /v1/supplier/relationships  {supplier, from?, to?}
//
// `supplier` is a SAM.gov Unique Entity ID (UEI), or anything the PMIC registry resolves (entity_id, LEI, CIK,
// ticker, legal name), or a company name. Sources, all free and public with no key:
//   USAspending.gov API (U.S. Treasury, public domain): recipient profiles, the recipient parent/child hierarchy,
//     prime contract awards, spending by agency and NAICS, and FFATA subaward reports.
//   GLEIF (CC0 1.0): the LEI record and its accounting parents, when the supplier has an LEI in the registry.
//   The PMIC hub registry (POST /v1/resolve): identifiers we already hold.
// DUNS numbers are Dun & Bradstreet data and are never returned, though USAspending lists them.
//
// No network code here: callers pass usa(method, path, body) -> parsed JSON body (throws on failure),
// gleif(path) -> { ok, status, body }, and hubResolve(id) -> the registry's resolved entry or null.
"use strict";

const crypto = require("crypto");
const G = require("./gleif");

const USA_WEB = "https://www.usaspending.gov";
const CONTRACT_CODES = ["A", "B", "C", "D"]; // BPA call, purchase order, delivery order, definitive contract
const EARLIEST = "2007-10-01"; // USAspending's search API floor
const DAY = 86400000;
const MAX_WINDOW_DAYS = 1827; // five years
const FAMILY_MAX = 16; // UEIs in one award search (USAspending answers 503 to 25)
const PRIMES_FOR_SUBS = 5; // prime awards whose subcontracts are read for /relationships
const LEVEL = { P: "parent", C: "child", R: "recipient" };

class SupplierError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const sha256 = (x) => crypto.createHash("sha256").update(typeof x === "string" ? x : JSON.stringify(x)).digest("hex");
const day = (t) => new Date(t).toISOString().slice(0, 10);

// SAM.gov UEI: 12 characters, letters and digits, no O or I, not starting with 0. An LEI is 20, so no overlap.
const UEI_RE = /^[A-HJ-NP-Z1-9][A-HJ-NP-Z0-9]{11}$/;
const isUei = (s) => UEI_RE.test(s) && /[A-Z]/.test(s);

// Same normal form as the hub registry's name key: case, punctuation, a leading "the" and legal suffixes ignored.
const SUFFIXES = new Set(["inc", "incorporated", "corp", "corporation", "co", "company", "plc", "ltd", "limited", "llc", "sa", "ag", "nv", "se", "group"]);
function nameKey(s) {
  const words = String(s).toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  if (words[0] === "the" && words.length > 1) words.shift();
  while (words.length > 1 && SUFFIXES.has(words[words.length - 1])) words.pop();
  return words.join(" ");
}

const recipientUrl = (id) => `${USA_WEB}/recipient/${id}/latest`;
const awardUrl = (gid) => `${USA_WEB}/award/${gid}`;

// ---- inputs --------------------------------------------------------------------------------------------------

function windowOf(body, now, defaultDays = 365) {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  for (const f of ["from", "to"]) {
    if (body[f] !== undefined && (typeof body[f] !== "string" || !iso.test(body[f]) || Number.isNaN(Date.parse(body[f])))) {
      throw new SupplierError(400, "invalid_input", `field '${f}' must be a date (YYYY-MM-DD)`, { field: f });
    }
  }
  const to = body.to || day(now);
  const from = body.from || day(Date.parse(to) - defaultDays * DAY);
  if (from > to) throw new SupplierError(400, "invalid_input", "'from' is after 'to'", { field: "from" });
  if (from < EARLIEST) throw new SupplierError(400, "invalid_input", `USAspending searches start at ${EARLIEST}`, { field: "from", earliest: EARLIEST });
  if ((Date.parse(to) - Date.parse(from)) / DAY > MAX_WINDOW_DAYS) throw new SupplierError(400, "invalid_input", `a window is at most ${MAX_WINDOW_DAYS} days (five years)`, { field: "from" });
  return { from, to };
}

// ---- resolution ----------------------------------------------------------------------------------------------

// USAspending recipients for a keyword (a name or a UEI), each level separately: P is the parent record that
// rolls up a corporate family, C a child of a parent, R a recipient with no parent.
async function recipients(usa, keyword) {
  const r = await usa("POST", "/api/v2/recipient/", { keyword, award_type: "all", limit: 50, page: 1 });
  return (r.results || []).map((x) => ({ id: x.id, name: x.name, uei: x.uei || null, level: x.recipient_level, amount_usd: x.amount }));
}

// The record to answer from: the one with the most obligations over the latest 12 months, a parent record on a tie
// (a parent's amount sums its family, but USAspending can show a parent record with nothing while its child holds all).
function pick(list) {
  const order = (x) => (x.level === "P" ? 0 : x.level === "R" ? 1 : 2);
  return [...list].sort((a, b) => (b.amount_usd || 0) - (a.amount_usd || 0) || order(a) - order(b))[0] || null;
}

const candidates = (list) => list.slice(0, 8).map((x) => ({ name: x.name, uei: x.uei, level: LEVEL[x.level] || x.level, obligations_12m_usd: x.amount_usd }));

async function resolve(input, { usa, gleif, hubResolve }) {
  if (typeof input !== "string" || !input.trim()) {
    throw new SupplierError(400, "invalid_input", "field 'supplier' is required: a UEI, an LEI, CIK, ticker or entity_id the registry knows, or a company name", { field: "supplier" });
  }
  const raw = input.trim().slice(0, 200);
  const up = raw.toUpperCase();
  const resolution = { input: raw };

  if (isUei(up)) {
    const hits = (await recipients(usa, up)).filter((x) => x.uei === up);
    const rec = pick(hits);
    if (!rec) throw new SupplierError(400, "supplier_not_found", `USAspending has no recipient with UEI ${up}`, { field: "supplier" });
    return { rec, names: [rec.name], registry: null, lei: null, resolution: { ...resolution, matched_on: "uei", uei: up } };
  }

  // The registry first: it knows tickers, CIKs, LEIs and legal names, and holds the LEI for GLEIF.
  let registry = null;
  let names = [];
  let lei = null;
  const hit = await hubResolve(raw).catch(() => null);
  if (hit && hit.entity) {
    const ids = hit.entity.identifiers || {};
    registry = { entity_id: hit.entity_id, matched_on: hit.matched_on, name: hit.entity.name, ticker: ids.ticker || null, cik: ids.cik || null, lei: ids.lei || null };
    names = [...new Set([...(hit.entity.names || []), hit.entity.name].filter(Boolean))];
    lei = ids.lei || null;
    if (ids.uei) {
      const rec = pick((await recipients(usa, ids.uei)).filter((x) => x.uei === ids.uei));
      if (rec) return { rec, names, registry, lei, resolution: { ...resolution, matched_on: `registry_${hit.matched_on}`, entity_id: hit.entity_id, uei: rec.uei } };
    }
  } else if (G.isValidLei(up)) {
    // An LEI the registry does not hold: GLEIF's legal name, then the name search below.
    const rec = await gleif(`/lei-records/${up}`);
    if (rec.status === 404) throw new SupplierError(400, "supplier_not_found", `GLEIF has no record for LEI ${up}`, { field: "supplier" });
    const legal = rec.ok && rec.body && rec.body.data ? G.entityOf(rec.body.data).legal_name : null;
    if (!legal) throw new SupplierError(400, "upstream_unavailable", "GLEIF did not answer for that LEI; try again or pass the UEI", { field: "supplier" });
    names = [legal];
    lei = up;
  } else {
    names = [raw];
  }

  // Exact name match (legal suffixes ignored) against USAspending recipients; never the nearest name.
  const keys = new Set(names.map(nameKey).filter((k) => k.length >= 2));
  // USAspending's keyword is a substring match on the recipient name, largest first, so "LOCKHEED MARTIN CORPORATION"
  // misses the "LOCKHEED MARTIN CORP" parent record. Search the suffix-free key, then the name as given.
  const queries = [...new Set([...keys, names[0]])].slice(0, 3);
  // The searches overlap, so one record can come back twice: keep each recipient record (id) once.
  const found = [...new Map((await Promise.all(queries.map((q) => recipients(usa, q)))).flat().map((x) => [x.id, x])).values()];
  const exact = found.filter((x) => keys.has(nameKey(x.name)));
  const rec = pick(exact);
  if (!rec) {
    const seen = new Map(found.map((x) => [`${x.uei}|${x.level}`, x]));
    throw new SupplierError(400, "supplier_not_found", `no USAspending recipient is named exactly '${names[0]}'; pass one of the candidates' UEI`, { field: "supplier", candidates: candidates([...seen.values()]) });
  }
  const others = exact.filter((x) => x !== rec && x.level === "P");
  return {
    rec, names, registry, lei,
    resolution: {
      ...resolution,
      matched_on: registry ? `registry_${registry.matched_on}+name` : lei ? "lei+name" : "name",
      ...(registry ? { entity_id: registry.entity_id } : {}),
      uei: rec.uei,
      ...(others.length ? { other_parent_records: candidates(others), note: "USAspending holds more than one parent record under this name; the one with the most obligations is answered. Pass a UEI to choose another." } : {}),
    },
  };
}

// ---- profile -------------------------------------------------------------------------------------------------

function locationOf(l) {
  if (!l) return null;
  return { city: l.city_name || null, state: l.state_code || null, zip5: l.zip || null, country: l.country_code || null, congressional_district: l.state_code && l.congressional_code ? `${l.state_code}-${l.congressional_code}` : null };
}

async function gleifBlock(lei, gleif) {
  if (!lei) return null;
  try {
    const o = await G.lookup(lei, gleif);
    const p = (x) => (x.status === "reported" ? { status: "reported", lei: x.parent.lei, legal_name: x.parent.legal_name, country: x.parent.legal_address.country } : x.status === "exception" ? { status: "exception", reason: x.reason, meaning: x.meaning } : { status: x.status });
    return {
      status: "ok",
      lei: o.entity.lei, legal_name: o.entity.legal_name, jurisdiction: o.entity.jurisdiction, entity_status: o.entity.entity_status,
      registration_status: o.entity.registration.status, next_renewal: o.entity.registration.next_renewal, legal_form: o.entity.legal_form,
      direct_parent: p(o.direct_parent), ultimate_parent: p(o.ultimate_parent), children: o.children,
      record_url: o.entity.record_url, golden_copy_published: o.golden_copy_published, content_hash: o.content_hash,
    };
  } catch (e) {
    return { status: e.notFound ? "not_found" : "unavailable", lei };
  }
}

async function profile(body, deps) {
  const r = await resolve(body.supplier, deps);
  const [p, lei] = await Promise.all([deps.usa("GET", `/api/v2/recipient/${r.rec.id}/?year=latest`), gleifBlock(r.lei, deps.gleif)]);
  const parents = (p.parents || []).filter((x) => x.parent_uei && x.parent_uei !== p.uei).map((x) => ({ name: x.parent_name, uei: x.parent_uei }));
  const out = {
    supplier: {
      name: p.name, uei: p.uei || r.rec.uei, record_level: LEVEL[p.recipient_level] || p.recipient_level,
      alternate_names: (p.alternate_names || []).slice(0, 10),
      business_types: p.business_types || [],
      small_business: (p.business_types || []).includes("small_business") ? true : (p.business_types || []).includes("other_than_small_business") ? false : null,
      location: locationOf(p.location),
      parent: p.parent_uei && p.parent_uei !== p.uei ? { name: p.parent_name, uei: p.parent_uei } : null,
      other_parent_records: parents.filter((x) => !(p.parent_uei && x.uei === p.parent_uei)),
    },
    federal_totals: {
      period: "latest 12 months (USAspending 'latest')",
      obligations_usd: p.total_transaction_amount ?? null,
      transactions: p.total_transactions ?? null,
      loans_face_value_usd: p.total_face_value_loan_amount ?? null,
      note: "All award types (contracts, grants, loans and other assistance) obligated to this record; a parent record sums its children.",
    },
    registry: r.registry,
    lei_record: lei,
    resolution: r.resolution,
    citations: [
      { source: "USAspending.gov recipient profile", url: recipientUrl(r.rec.id) },
      ...(lei && lei.record_url ? [{ source: "GLEIF LEI record", url: lei.record_url }] : []),
    ],
    as_of: day(deps.now),
  };
  out.evidence_hash = sha256({ supplier: out.supplier, federal_totals: out.federal_totals, lei: lei && lei.content_hash });
  return { out, entityId: r.registry ? r.registry.entity_id : null };
}

// ---- contracts -----------------------------------------------------------------------------------------------

// The UEIs searched: the record itself, plus its children when it is a parent record and family is on.
async function familyOf(r, usa, family) {
  const ueis = [r.rec.uei];
  let children = [];
  if (r.rec.level === "P") {
    const c = await usa("GET", `/api/v2/recipient/children/${r.rec.uei}/?year=latest`);
    children = (Array.isArray(c) ? c : []).map((x) => ({ name: x.name, uei: x.uei || null, state: x.state_province || null, obligations_12m_usd: x.amount ?? null, url: x.recipient_id ? recipientUrl(x.recipient_id) : null }))
      .sort((a, b) => (b.obligations_12m_usd || 0) - (a.obligations_12m_usd || 0));
    if (family !== false) for (const ch of children) if (ch.uei && !ueis.includes(ch.uei) && ueis.length < FAMILY_MAX) ueis.push(ch.uei);
  }
  return { ueis, children };
}

const awardFields = ["Award ID", "Recipient Name", "Recipient UEI", "Award Amount", "Awarding Agency", "Awarding Sub Agency", "Start Date", "End Date", "Description", "NAICS", "PSC", "generated_internal_id", "Last Modified Date"];
const awardOf = (x) => ({
  award_id: x["Award ID"], recipient: x["Recipient Name"], recipient_uei: x["Recipient UEI"] || null,
  awarding_agency: x["Awarding Agency"] || null, awarding_sub_agency: x["Awarding Sub Agency"] || null,
  award_amount_usd: x["Award Amount"] ?? null, start_date: x["Start Date"] || null, end_date: x["End Date"] || null,
  description: x.Description ? String(x.Description).slice(0, 240) : null,
  naics: x.NAICS && x.NAICS.code ? { code: x.NAICS.code, description: x.NAICS.description || null } : null,
  psc: x.PSC && x.PSC.code ? { code: x.PSC.code, description: x.PSC.description || null } : null,
  last_modified: x["Last Modified Date"] || null,
  url: x.generated_internal_id ? awardUrl(x.generated_internal_id) : null,
  generated_internal_id: x.generated_internal_id || null,
});

const filtersFor = (ueis, w) => ({ award_type_codes: CONTRACT_CODES, recipient_search_text: ueis, time_period: [{ start_date: w.from, end_date: w.to }] });
// Totals by category: a parent record's recipient_id covers its whole family exactly (the award list cannot use it).
const totalsFilter = (r, ueis, w, family) => (r.rec.level === "P" && family !== false && r.rec.id
  ? { award_type_codes: CONTRACT_CODES, recipient_id: r.rec.id, time_period: [{ start_date: w.from, end_date: w.to }] }
  : filtersFor(ueis, w));

async function byCategory(usa, category, filters, limit) {
  const r = await usa("POST", `/api/v2/search/spending_by_category/${category}/`, { filters, limit, page: 1 });
  return (r.results || []).map((x) => ({ code: x.code || null, name: x.name || null, obligated_usd: x.amount ?? null }));
}

async function contracts(body, deps) {
  const w = windowOf(body, deps.now);
  const limit = body.limit === undefined ? 20 : body.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new SupplierError(400, "invalid_input", "field 'limit' must be an integer from 1 to 50", { field: "limit" });
  const sort = body.sort === undefined ? "amount" : body.sort;
  if (!["amount", "start_date"].includes(sort)) throw new SupplierError(400, "invalid_input", "field 'sort' must be 'amount' or 'start_date'", { field: "sort", valid: ["amount", "start_date"] });
  if (body.family !== undefined && typeof body.family !== "boolean") throw new SupplierError(400, "invalid_input", "field 'family' must be true or false", { field: "family" });
  const r = await resolve(body.supplier, deps);
  const fam = await familyOf(r, deps.usa, body.family);
  const filters = filtersFor(fam.ueis, w);
  const totals = totalsFilter(r, fam.ueis, w, body.family);
  const [awards, agencies, naics] = await Promise.all([
    deps.usa("POST", "/api/v2/search/spending_by_award/", { filters, fields: awardFields, sort: sort === "amount" ? "Award Amount" : "Start Date", order: "desc", limit, page: 1 }),
    byCategory(deps.usa, "awarding_agency", totals, 10),
    byCategory(deps.usa, "naics", totals, 10),
  ]);
  const list = (awards.results || []).map(awardOf);
  const obligated = agencies.reduce((s, a) => s + (a.obligated_usd || 0), 0);
  const out = {
    supplier: { name: r.rec.name, uei: r.rec.uei, record_level: LEVEL[r.rec.level] || r.rec.level },
    window: w,
    scope: {
      award_types: "contracts (definitive contracts, delivery orders, purchase orders, BPA calls)",
      ueis_searched: fam.ueis.length,
      family: r.rec.level === "P" && body.family !== false,
      totals_cover: totals.recipient_id ? "the whole family (USAspending parent record)" : `${fam.ueis.length} UEI(s)`,
      ...(fam.children.length > FAMILY_MAX - 1 && body.family !== false ? { note: `the award list searches the parent and its ${FAMILY_MAX - 1} largest children; ${fam.children.length - (FAMILY_MAX - 1)} smaller children are in the totals only` } : {}),
    },
    summary: {
      obligated_in_window_usd: Math.round(obligated * 100) / 100,
      top_agency: agencies[0] ? agencies[0].name : null,
      top_agency_share: agencies[0] && obligated > 0 ? Math.round((agencies[0].obligated_usd / obligated) * 1000) / 1000 : null,
      awards_listed: list.length,
      more_awards: !!(awards.page_metadata && awards.page_metadata.hasNext),
    },
    by_agency: agencies,
    by_naics: naics,
    awards: list,
    notes: [
      "obligated_in_window_usd and by_agency / by_naics sum the contract actions dated in the window.",
      "award_amount_usd is the award's total obligation over its life, so it can exceed what was obligated in the window.",
    ],
    resolution: r.resolution,
    citations: [{ source: "USAspending.gov award search", url: recipientUrl(r.rec.id) }],
    as_of: day(deps.now),
  };
  out.evidence_hash = sha256({ window: w, ueis: fam.ueis, awards: list.map((a) => [a.generated_internal_id, a.award_amount_usd, a.last_modified]), agencies });
  return { out, entityId: r.registry ? r.registry.entity_id : null };
}

// ---- relationships -------------------------------------------------------------------------------------------

function group(rows, keyOf, nameOfRow, amountOf, extra) {
  const m = new Map();
  for (const x of rows) {
    const k = keyOf(x);
    if (!k) continue;
    const g = m.get(k) || { name: nameOfRow(x), ...extra(x), count: 0, amount_usd: 0 };
    g.count += 1;
    g.amount_usd += amountOf(x) || 0;
    m.set(k, g);
  }
  return [...m.values()].map((g) => ({ ...g, amount_usd: Math.round(g.amount_usd * 100) / 100 })).sort((a, b) => b.amount_usd - a.amount_usd);
}

async function relationships(body, deps) {
  const w = windowOf(body, deps.now);
  const r = await resolve(body.supplier, deps);
  const [prof, fam, lei] = await Promise.all([
    deps.usa("GET", `/api/v2/recipient/${r.rec.id}/?year=latest`),
    familyOf(r, deps.usa, true),
    gleifBlock(r.lei, deps.gleif),
  ]);
  const filters = filtersFor(fam.ueis, w);
  const [agencies, subAs, topPrimes] = await Promise.all([
    byCategory(deps.usa, "awarding_agency", totalsFilter(r, fam.ueis, w, true), 10),
    // Subawards the supplier received: the primes it supplies (as reported by those primes under FFATA).
    deps.usa("POST", "/api/v2/search/spending_by_award/", {
      spending_level: "subawards", filters,
      fields: ["Sub-Award ID", "Sub-Awardee Name", "Sub-Recipient UEI", "Sub-Award Amount", "Prime Recipient Name", "Prime Award Recipient UEI", "Prime Award ID", "Sub-Award Date", "Awarding Agency", "prime_award_generated_internal_id"],
      sort: "Sub-Award Amount", order: "desc", limit: 100, page: 1,
    }),
    // Its largest prime contracts in the window, whose subcontracts are read next.
    deps.usa("POST", "/api/v2/search/spending_by_award/", { filters, fields: awardFields, sort: "Award Amount", order: "desc", limit: PRIMES_FOR_SUBS, page: 1 }),
  ]);
  const own = new Set(fam.ueis);
  const asSub = (subAs.results || []).filter((x) => own.has(x["Sub-Recipient UEI"]) && !own.has(x["Prime Award Recipient UEI"]));
  const primes = (topPrimes.results || []).map(awardOf).filter((a) => a.generated_internal_id);
  const subLists = await Promise.all(primes.map((a) => deps.usa("POST", "/api/v2/subawards/", { award_id: a.generated_internal_id, sort: "amount", order: "desc", limit: 25, page: 1 })
    .then((x) => (x.results || []).map((s) => ({ ...s, prime_award_id: a.award_id })))
    .catch(() => null)));
  // Subawards to the supplier's own family (same name, suffixes ignored) are internal work, listed apart.
  const selfKeys = new Set([r.rec.name, ...r.names, ...fam.children.map((c) => c.name)].filter(Boolean).map(nameKey));
  const subsAll = subLists.filter(Boolean).flat();
  const subsRead = subsAll.filter((x) => !(x.recipient_name && selfKeys.has(nameKey(x.recipient_name))));
  const intra = subsAll.length - subsRead.length;
  const parents = (prof.parents || []).filter((x) => x.parent_uei && x.parent_uei !== prof.uei).map((x) => ({ name: x.parent_name, uei: x.parent_uei }));

  const out = {
    supplier: { name: r.rec.name, uei: r.rec.uei, record_level: LEVEL[r.rec.level] || r.rec.level },
    window: w,
    corporate_family: {
      source: "USAspending recipient hierarchy (from SAM.gov registrations)",
      parent: prof.parent_uei && prof.parent_uei !== prof.uei ? { name: prof.parent_name, uei: prof.parent_uei } : null,
      other_parent_records: parents.filter((x) => !(prof.parent_uei && x.uei === prof.parent_uei)),
      children_count: fam.children.length,
      children: fam.children.slice(0, 25),
    },
    legal_parents: lei,
    customers: { source: "contract obligations in the window, by awarding agency", agencies },
    supplies_to_primes: {
      source: "FFATA subaward reports naming this supplier as subcontractor (reported by the prime)",
      primes: group(asSub, (x) => x["Prime Award Recipient UEI"] || x["Prime Recipient Name"], (x) => x["Prime Recipient Name"], (x) => x["Sub-Award Amount"], (x) => ({ uei: x["Prime Award Recipient UEI"] || null })).slice(0, 15),
      subawards_read: asSub.length,
    },
    subcontractors: {
      source: `FFATA subaward reports under this supplier's ${primes.length} largest prime contracts in the window (up to 25 subawards each)`,
      prime_awards_read: primes.map((a) => ({ award_id: a.award_id, awarding_agency: a.awarding_agency, url: a.url })),
      subcontractors: group(subsRead, (x) => x.recipient_name && nameKey(x.recipient_name), (x) => x.recipient_name, (x) => x.amount, () => ({})).slice(0, 20),
      subawards_read: subsAll.length,
      ...(intra ? { to_own_family: intra } : {}),
      ...(subLists.some((x) => x === null) ? { partial: true } : {}),
    },
    notes: [
      "Subaward amounts are as the prime reported them under FFATA; reports can be late, missing or revised, and are dated by subaward action, not by when the prime was awarded.",
      "Agency, prime and subcontractor ties are what federal records show; they are not a full supply chain.",
    ],
    resolution: r.resolution,
    citations: [
      { source: "USAspending.gov recipient profile", url: recipientUrl(r.rec.id) },
      ...(lei && lei.record_url ? [{ source: "GLEIF LEI record", url: lei.record_url }] : []),
    ],
    as_of: day(deps.now),
  };
  out.evidence_hash = sha256({ family: out.corporate_family, lei: lei && lei.content_hash, agencies, primes: out.supplies_to_primes.primes, subs: out.subcontractors.subcontractors });
  return { out, entityId: r.registry ? r.registry.entity_id : null };
}

module.exports = { SupplierError, profile, contracts, relationships, resolve, isUei, nameKey, windowOf, USA_WEB, LEVEL };
