// GLEIF ownership (agent-trust 1.11.0, plan Batch 2.3, R12).
// Vendored copy of agent-trust/lib/gleif.js (each container ships alone); used by the supplier routes (lib/supplier.js).
//
// The Global Legal Entity Identifier Foundation's public API (https://api.gleif.org/api/v1, CC0 1.0, no key)
// publishes, for every LEI: the entity's legal record (name, jurisdiction, register and register number, status),
// its registration status with GLEIF, and its "Level 2" relationship data: the direct and ultimate accounting
// consolidation parent, or the reason the entity gives for not naming one (a reporting exception).
//
// This module turns one LEI into that picture and judges it as three preflight-style checks:
//   legal_entity   (definitive)  is the entity and its LEI registration current?
//   ownership      (heuristic)   does it disclose who owns it, and are those parents current?
//   sanctions_owner              the entity and its parents' legal names on the U.S. Consolidated Screening List
// It has no network code of its own: callers pass get(path) -> { ok, status, body } (lib/net.js fetchJSON).
"use strict";

const crypto = require("crypto");

const API = "https://api.gleif.org/api/v1";
const RECORD_PAGE = "https://search.gleif.org/#/record/";

// ISO 17442: 18 alphanumerics then two check digits; the whole code, letters as 10..35, is 1 mod 97.
const LEI_RE = /^[A-Z0-9]{18}[0-9]{2}$/;
function isValidLei(s) {
  if (typeof s !== "string" || !LEI_RE.test(s)) return false;
  let rem = 0;
  for (const ch of s) {
    const v = /[0-9]/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

const sha256 = (x) => crypto.createHash("sha256").update(typeof x === "string" ? x : JSON.stringify(x)).digest("hex");
const day = (t) => (typeof t === "string" && t.length >= 10 ? t.slice(0, 10) : null);

// One lei-records item -> the fields an agent needs. Raw codes are kept (ISO 3166, ELF legal-form codes, RA codes).
function entityOf(rec) {
  const a = (rec && rec.attributes) || {};
  const e = a.entity || {};
  const r = a.registration || {};
  const la = e.legalAddress || {};
  const hq = e.headquartersAddress || {};
  return {
    lei: a.lei || rec.id,
    legal_name: (e.legalName && e.legalName.name) || null,
    other_names: (e.otherNames || []).map((n) => n.name).filter(Boolean).slice(0, 5),
    jurisdiction: e.jurisdiction || null,
    legal_address: { city: la.city || null, region: la.region || null, country: la.country || null },
    headquarters_country: hq.country || null,
    legal_form: (e.legalForm && (e.legalForm.id || e.legalForm.other)) || null,
    category: e.category || null,
    entity_status: e.status || null,
    expiration: e.expiration && e.expiration.reason ? { date: day(e.expiration.date), reason: e.expiration.reason } : null,
    successor_lei: (e.successorEntity && e.successorEntity.lei) || ((e.successorEntities || [])[0] || {}).lei || null,
    creation_date: day(e.creationDate),
    registered_at: (e.registeredAt && (e.registeredAt.id || e.registeredAt.other)) || null,
    registered_as: e.registeredAs || null,
    registration: {
      status: r.status || null,
      initial: day(r.initialRegistrationDate),
      last_update: day(r.lastUpdateDate),
      next_renewal: day(r.nextRenewalDate),
      corroboration: r.corroborationLevel || null,
      managing_lou: r.managingLou || null,
    },
    record_url: `${RECORD_PAGE}${a.lei || rec.id}`,
  };
}

function relationshipOf(rel) {
  const a = (rel && rel.attributes) || {};
  const r = a.relationship || {};
  const reg = a.registration || {};
  const period = (r.periods || []).find((p) => p.type === "RELATIONSHIP_PERIOD") || {};
  return {
    type: r.type || null,
    status: r.status || null,
    start_date: day(period.startDate),
    end_date: day(period.endDate),
    corroboration: reg.corroborationLevel || null,
    registration_status: reg.status || null,
  };
}

const EXCEPTION_TEXT = {
  NATURAL_PERSONS: "it is controlled by one or more people, who are not named in GLEIF",
  NON_CONSOLIDATING: "it reports no parent that prepares consolidated accounts including it",
  NO_KNOWN_PERSON: "no person or entity controls it (for example, it is widely held)",
  NON_PUBLIC: "it declines to disclose its parent (legal obstacle or detriment)",
  NO_LEI: "its parent has no LEI, so the parent is not identified in GLEIF",
  BINDING_LEGAL_COMMITMENTS: "a binding legal commitment prevents disclosure",
  LEGAL_OBSTACLES: "the law prevents disclosure",
  DISCLOSURE_DETRIMENTAL: "disclosure would harm it or its parent",
  DETRIMENT_NOT_EXCLUDED: "disclosure could harm it or its parent",
  CONSENT_NOT_OBTAINED: "the parent did not consent to disclosure",
};
// Reasons that hide an owner who exists, as opposed to there being no controlling owner to name.
const OPAQUE = new Set(["NON_PUBLIC", "BINDING_LEGAL_COMMITMENTS", "LEGAL_OBSTACLES", "DISCLOSURE_DETRIMENTAL", "DETRIMENT_NOT_EXCLUDED", "CONSENT_NOT_OBTAINED"]);

// Read one LEI and its parents. get(path) is relative to the API root. Throws { notFound } for an unknown LEI.
async function lookup(lei, get) {
  const recRes = await get(`/lei-records/${lei}`);
  if (recRes.status === 404) {
    const e = new Error(`GLEIF has no record for LEI ${lei}`);
    e.notFound = true;
    throw e;
  }
  if (!recRes.ok || !recRes.body || !recRes.body.data) throw new Error(`GLEIF answered HTTP ${recRes.status} for ${lei}`);
  const rec = recRes.body.data;
  const published = (recRes.body.meta && recRes.body.meta.goldenCopy && recRes.body.meta.goldenCopy.publishDate) || null;
  const rels = rec.relationships || {};
  const read = [rec];

  async function parent(kind) {
    const links = (rels[`${kind}-parent`] && rels[`${kind}-parent`].links) || {};
    if (links["lei-record"]) {
      const [p, r] = await Promise.all([get(`/lei-records/${lei}/${kind}-parent`), get(`/lei-records/${lei}/${kind}-parent-relationship`)]);
      if (!p.ok || !p.body || !p.body.data) throw new Error(`GLEIF answered HTTP ${p.status} for the ${kind} parent of ${lei}`);
      read.push(p.body.data);
      if (r.ok && r.body && r.body.data) read.push(r.body.data);
      return { status: "reported", parent: entityOf(p.body.data), relationship: r.ok && r.body && r.body.data ? relationshipOf(r.body.data) : null };
    }
    if (links["reporting-exception"]) {
      const x = await get(`/lei-records/${lei}/${kind}-parent-reporting-exception`);
      if (!x.ok || !x.body || !x.body.data) throw new Error(`GLEIF answered HTTP ${x.status} for the ${kind} parent exception of ${lei}`);
      read.push(x.body.data);
      const reason = (x.body.data.attributes && x.body.data.attributes.reason) || null;
      return { status: "exception", reason, meaning: EXCEPTION_TEXT[reason] || null };
    }
    return { status: "not_reported" };
  }

  async function children(kind) {
    const links = (rels[`${kind}-children`] && rels[`${kind}-children`].links) || {};
    if (!links.related) return 0;
    const c = await get(`/lei-records/${lei}/${kind}-children?page%5Bsize%5D=1`);
    return c.ok && c.body && c.body.meta && c.body.meta.pagination ? c.body.meta.pagination.total : null;
  }

  const [direct, ultimate, dc, uc] = await Promise.all([parent("direct"), parent("ultimate"), children("direct"), children("ultimate")]);
  return {
    entity: entityOf(rec),
    direct_parent: direct,
    ultimate_parent: ultimate,
    children: { direct: dc, ultimate: uc },
    golden_copy_published: published,
    content_hash: sha256(read),
  };
}

const candidateOf = (d) => {
  const e = entityOf(d);
  return { lei: e.lei, legal_name: e.legal_name, country: e.legal_address.country, jurisdiction: e.jurisdiction, entity_status: e.entity_status, registration_status: e.registration.status };
};

// A legal name -> one LEI when exactly one active entity has exactly that legal name (case, accents and punctuation
// ignored), else candidates. GLEIF's legal-name filter also matches near names ("Google Ireland Limited" finds
// "Google Payment Ireland Limited"), so the exact comparison is ours. country (ISO 3166 alpha-2) narrows by the
// legal address. Never guesses.
async function search(name, country, get) {
  const q = (filter) => `/lei-records?${filter}${country ? `&filter%5Bentity.legalAddress.country%5D=${encodeURIComponent(country)}` : ""}&page%5Bsize%5D=10`;
  const named = await get(q(`filter%5Bentity.legalName%5D=${encodeURIComponent(name)}`));
  if (!named.ok || !named.body) throw new Error(`GLEIF search answered HTTP ${named.status}`);
  const hits = (named.body.data || []).map(candidateOf);
  const exactActive = hits.filter((h) => h.entity_status === "ACTIVE" && norm(h.legal_name) === norm(name));
  if (exactActive.length === 1) return { status: "resolved", lei: exactActive[0].lei, candidates: hits };
  if (hits.length) return { status: "ambiguous", candidates: hits };
  const loose = await get(q(`filter%5Bfulltext%5D=${encodeURIComponent(name)}`));
  return { status: "not_found", candidates: loose.ok && loose.body ? (loose.body.data || []).map(candidateOf) : [] };
}

// --- judging ------------------------------------------------------------------------------------------------

const check = (id, result, method, summary, extra = {}) => ({ id, result, method, summary, ...extra });
const nameOf = (e) => `${e.legal_name} (${e.jurisdiction || e.legal_address.country || "?"}, LEI ${e.lei})`;

function legalEntityCheck(o) {
  const e = o.entity;
  const reg = e.registration.status;
  const data = { lei: e.lei, legal_name: e.legal_name, entity_status: e.entity_status, registration_status: reg, next_renewal: e.registration.next_renewal, registered_at: e.registered_at, registered_as: e.registered_as };
  if (e.entity_status === "INACTIVE") {
    const why = e.expiration ? ` (${e.expiration.reason.toLowerCase().replace(/_/g, " ")}${e.expiration.date ? `, ${e.expiration.date}` : ""})` : "";
    return check("legal_entity", "fail", "definitive", `GLEIF lists ${e.legal_name} as no longer active${why}${e.successor_lei ? `; successor LEI ${e.successor_lei}` : ""}`, { data: { ...data, successor_lei: e.successor_lei } });
  }
  if (reg === "ANNULLED") return check("legal_entity", "fail", "definitive", `the LEI of ${e.legal_name} was annulled (issued in error or on false information)`, { data });
  if (["RETIRED", "MERGED", "DUPLICATE", "TRANSFERRED"].includes(reg)) {
    return check("legal_entity", "warn", "definitive", `the LEI registration of ${e.legal_name} is ${reg.toLowerCase()}${e.successor_lei ? `; use successor LEI ${e.successor_lei}` : ""}`, { data: { ...data, successor_lei: e.successor_lei } });
  }
  if (reg === "LAPSED") return check("legal_entity", "warn", "definitive", `${e.legal_name} is active, but its LEI lapsed (renewal was due ${e.registration.next_renewal || "earlier"}), so GLEIF's data on it is no longer checked each year`, { data });
  if (reg && reg !== "ISSUED") return check("legal_entity", "warn", "definitive", `the LEI registration of ${e.legal_name} is ${reg.toLowerCase().replace(/_/g, " ")}`, { data });
  return check("legal_entity", "pass", "definitive", `${e.legal_name} is active, registered ${e.registered_at ? `with ${e.registered_at} as ${e.registered_as}` : "in its jurisdiction"} (${e.jurisdiction || e.legal_address.country}); LEI current until ${e.registration.next_renewal || "its next renewal"}`, { data });
}

function parentLine(kind, p) {
  if (p.status === "reported") return `${kind} parent ${nameOf(p.parent)}`;
  if (p.status === "exception") return `no ${kind} parent named: ${p.meaning || p.reason}`;
  return `no ${kind} parent reported`;
}

function ownershipCheck(o) {
  const d = o.direct_parent;
  const u = o.ultimate_parent;
  const data = {
    direct_parent: d.status === "reported" ? { lei: d.parent.lei, legal_name: d.parent.legal_name } : { status: d.status, reason: d.reason || null },
    ultimate_parent: u.status === "reported" ? { lei: u.parent.lei, legal_name: u.parent.legal_name } : { status: u.status, reason: u.reason || null },
    children: o.children,
  };
  const line = [parentLine("direct", d), parentLine("ultimate", u)].join("; ");
  const opaque = [d, u].filter((p) => p.status === "exception" && OPAQUE.has(p.reason));
  if (opaque.length) return check("ownership", "warn", "heuristic", `the owner is withheld: ${line}`, { data });
  if (d.status === "not_reported" || u.status === "not_reported") return check("ownership", "warn", "heuristic", `ownership is not reported to GLEIF: ${line}`, { data });
  const stale = [d, u].filter((p) => p.status === "reported" && (p.parent.entity_status === "INACTIVE" || (p.relationship && p.relationship.status === "INACTIVE")));
  if (stale.length) return check("ownership", "warn", "heuristic", `a reported parent is no longer active or the relationship has ended: ${line}`, { data });
  return check("ownership", "pass", "heuristic", line, { data });
}

// The names to screen: the entity and each distinct reported parent.
function screenTargets(o) {
  const out = [{ role: "entity", lei: o.entity.lei, name: o.entity.legal_name }];
  for (const [role, p] of [["direct_parent", o.direct_parent], ["ultimate_parent", o.ultimate_parent]]) {
    if (p.status === "reported" && !out.some((t) => t.lei === p.parent.lei)) out.push({ role, lei: p.parent.lei, name: p.parent.legal_name });
  }
  return out.filter((t) => t.name);
}

const norm = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").trim();

// screened: [{ role, lei, name, result: CSL answer | null, error? }] or null when screening isn't configured.
function sanctionsOwnerCheck(screened) {
  if (!screened) return check("sanctions_owner", "not_available", "definitive", "Consolidated Screening List screening is not configured on this backend");
  const failed = screened.filter((s) => !s.result);
  const rows = screened.filter((s) => s.result).map((s) => {
    const matches = (s.result.matches || []).map((m) => ({ name: m.name, type: m.type, programs: m.programs, source: m.source }));
    return { role: s.role, lei: s.lei, name: s.name, match_count: s.result.match_count || 0, exact: matches.some((m) => norm(m.name) === norm(s.name)), matches: matches.slice(0, 5) };
  });
  const data = { screened: rows.map(({ role, lei, name, match_count, exact }) => ({ role, lei, name, match_count, exact })) };
  const exact = rows.find((r) => r.exact);
  if (exact) return check("sanctions_owner", "fail", "definitive", `${exact.role.replace("_", " ")} ${exact.name}: exact name match on the U.S. Consolidated Screening List (${exact.matches[0].source || "listed"})`, { data: { ...data, matches: exact.matches } });
  const similar = rows.filter((r) => r.match_count);
  if (similar.length) return check("sanctions_owner", "warn", "heuristic", `similar names on the U.S. Consolidated Screening List for ${similar.map((r) => r.name).join(", ")}; review before dealing`, { data: { ...data, matches: similar.flatMap((r) => r.matches).slice(0, 5) } });
  if (failed.length) return check("sanctions_owner", "unknown", "definitive", `the screening list did not answer for ${failed.map((s) => s.name).join(", ")}`, { data });
  return check("sanctions_owner", "pass", "definitive", `no match on the U.S. Consolidated Screening List for ${rows.map((r) => r.name).join(", ")}`, { data });
}

module.exports = { API, RECORD_PAGE, isValidLei, entityOf, relationshipOf, lookup, search, legalEntityCheck, ownershipCheck, sanctionsOwnerCheck, screenTargets, EXCEPTION_TEXT, OPAQUE };
