// Batch 3.1 (2026-12-08): Supplier Intelligence (packs/lib/supplier.js) against a fake USAspending and GLEIF.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const S = require("../packs/lib/supplier");

const NOW = Date.parse("2026-12-08T12:00:00Z");
const LEI = "DPRBOZP0K5RM2YE8UU08";

// USAspending fixtures shaped like the live API (2026-12-08).
const RECIPIENTS = [
  { id: "b97d-P", uei: "ZFN2JJXBLZT3", duns: "834951691", name: "LOCKHEED MARTIN CORP", recipient_level: "P", amount: 48.7e9 },
  { id: "779b-C", uei: "XFJMYSYFJEK4", duns: "794571448", name: "LOCKHEED MARTIN CORPORATION", recipient_level: "C", amount: 15.5e9 },
  { id: "d7df-P", uei: "CWM4UN76ZQW8", duns: "848028494", name: "LOCKHEED MARTIN CORPORATION", recipient_level: "P", amount: 0.97e9 },
  { id: "aaaa-R", uei: "LMXYZ1234567", duns: "000000001", name: "LOCKHEED MARTIN SPACE FANS CLUB", recipient_level: "R", amount: 1e3 },
];
const PROFILE = {
  "b97d-P": { name: "LOCKHEED MARTIN CORP", alternate_names: ["LOCKHEED MARTIN CORPORATION"], duns: "834951691", uei: "ZFN2JJXBLZT3", recipient_id: "b97d-P", recipient_level: "P",
    parent_id: null, parent_name: null, parent_duns: null, parent_uei: null, parents: [], business_types: ["other_than_small_business", "manufacturer_of_goods"],
    location: { city_name: "BETHESDA", state_code: "MD", zip: "20817", country_code: "USA", congressional_code: "08" }, total_transaction_amount: 48766e6, total_transactions: 9000, total_face_value_loan_amount: 0 },
  "779b-C": { name: "LOCKHEED MARTIN CORPORATION", alternate_names: [], duns: "794571448", uei: "XFJMYSYFJEK4", recipient_id: "779b-C", recipient_level: "C",
    parent_name: "LOCKHEED MARTIN CORP", parent_duns: "834951691", parent_uei: "ZFN2JJXBLZT3", parents: [{ parent_name: "LOCKHEED MARTIN CORP", parent_uei: "ZFN2JJXBLZT3", parent_duns: "834951691" }],
    business_types: ["small_business"], location: { city_name: "GRAND PRAIRIE", state_code: "TX", zip: "75051", country_code: "USA", congressional_code: "33" }, total_transaction_amount: 15.5e9, total_transactions: 691 },
};
const CHILDREN = [
  { recipient_id: "779b-C", name: "LOCKHEED MARTIN CORPORATION", duns: "794571448", uei: "XFJMYSYFJEK4", amount: 15.5e9, state_province: "TX" },
  { recipient_id: "d645-C", name: "SIKORSKY AIRCRAFT CORPORATION", duns: "835551474", uei: "UTJWTSLMFNG4", amount: 3.05e9, state_province: "CT" },
];

function fakeUsa(log = []) {
  return async (method, p, body) => {
    log.push({ method, p, body });
    if (p === "/api/v2/recipient/") {
      const kw = body.keyword.toUpperCase().replace(/\.$/, "");
      return { results: RECIPIENTS.filter((r) => r.name.includes(kw) || r.uei === kw) };
    }
    const m = /^\/api\/v2\/recipient\/([^/]+)\/\?year=latest$/.exec(p);
    if (m && PROFILE[m[1]]) return PROFILE[m[1]];
    if (p.startsWith("/api/v2/recipient/children/")) return CHILDREN;
    if (p === "/api/v2/search/spending_by_category/awarding_agency/") return { results: [{ code: "DOD", name: "Department of Defense", amount: 47.2e9 }, { code: "NASA", name: "NASA", amount: 0.8e9 }] };
    if (p === "/api/v2/search/spending_by_category/naics/") return { results: [{ code: "336414", name: "Guided Missile and Space Vehicle Manufacturing", amount: 19.5e9 }] };
    if (p === "/api/v2/search/spending_by_award/" && body.spending_level === "subawards") {
      return { results: [
        { "Sub-Awardee Name": "LOCKHEED MARTIN CORPORATION", "Sub-Recipient UEI": "XFJMYSYFJEK4", "Sub-Award Amount": 100, "Prime Recipient Name": "RAYTHEON COMPANY", "Prime Award Recipient UEI": "HEBCLD22EJD1" },
        { "Sub-Awardee Name": "LOCKHEED MARTIN CORPORATION", "Sub-Recipient UEI": "XFJMYSYFJEK4", "Sub-Award Amount": 50, "Prime Recipient Name": "RAYTHEON COMPANY", "Prime Award Recipient UEI": "HEBCLD22EJD1" },
        // A subaward between two of its own UEIs is not a prime it supplies.
        { "Sub-Awardee Name": "LOCKHEED MARTIN CORPORATION", "Sub-Recipient UEI": "XFJMYSYFJEK4", "Sub-Award Amount": 999, "Prime Recipient Name": "SIKORSKY AIRCRAFT CORPORATION", "Prime Award Recipient UEI": "UTJWTSLMFNG4" },
        // Someone else's subaward that matched the text search.
        { "Sub-Awardee Name": "ACME", "Sub-Recipient UEI": "ACME12345678", "Sub-Award Amount": 5, "Prime Recipient Name": "X", "Prime Award Recipient UEI": "X12345678901" },
      ], page_metadata: { hasNext: false } };
    }
    if (p === "/api/v2/search/spending_by_award/") {
      return { results: [
        { "Award ID": "N0001917C0001", "Recipient Name": "LOCKHEED MARTIN CORPORATION", "Recipient UEI": "G4KDGE4JFFK7", "Award Amount": 35.1e9, "Awarding Agency": "Department of Defense", "Awarding Sub Agency": "DCMA",
          "Start Date": "2017-11-17", "End Date": "2031-03-31", Description: "LRIP LOT 12", NAICS: { code: "336411", description: "AIRCRAFT MANUFACTURING" }, PSC: { code: "1510", description: "AIRCRAFT" },
          generated_internal_id: "CONT_AWD_N0001917C0001_9700_-NONE-_-NONE-", "Last Modified Date": "2026-08-13 11:28:59" },
      ], page_metadata: { hasNext: true } };
    }
    if (p === "/api/v2/subawards/") {
      return { results: [
        { recipient_name: "NORTHROP GRUMMAN SYSTEMS CORPORATION", amount: 900 },
        { recipient_name: "Northrop Grumman Systems Corp.", amount: 100 },
        { recipient_name: "LOCKHEED MARTIN CORPORATION", amount: 5000 },
        { recipient_name: "SIKORSKY AIRCRAFT CORPORATION", amount: 7000 },
        { recipient_name: "BAE SYSTEMS (OPERATIONS) LIMITED", amount: 400 },
      ] };
    }
    throw new Error(`unexpected USAspending call ${method} ${p}`);
  };
}

function fakeGleif() {
  return async (p) => {
    if (p === `/lei-records/${LEI}`) {
      return { ok: true, status: 200, body: { meta: { goldenCopy: { publishDate: "2026-12-07T16:00:00Z" } }, data: { id: LEI, attributes: { lei: LEI,
        entity: { legalName: { name: "LOCKHEED MARTIN CORPORATION" }, jurisdiction: "US-MD", status: "ACTIVE", legalAddress: { country: "US" }, legalForm: { id: "HLR4" } },
        registration: { status: "ISSUED", nextRenewalDate: "2027-05-29T00:00:00Z" } },
        relationships: { "direct-parent": { links: { "reporting-exception": "x" } }, "ultimate-parent": { links: { "reporting-exception": "x" } }, "direct-children": { links: { related: "x" } } } } } };
    }
    if (p.endsWith("-parent-reporting-exception")) return { ok: true, status: 200, body: { data: { attributes: { reason: "NON_CONSOLIDATING" } } } };
    if (p.includes("direct-children")) return { ok: true, status: 200, body: { meta: { pagination: { total: 2 } } } };
    return { ok: false, status: 404, body: {} };
  };
}

const LMT_REGISTRY = { input: "lmt", entity_id: "lmt", matched_on: "entity_id",
  entity: { entity_id: "lmt", name: "Lockheed Martin Corp.", names: ["Lockheed Martin Corp.", "LOCKHEED MARTIN CORPORATION"], identifiers: { ticker: "LMT", cik: "0000936468", lei: LEI, uei: null } } };
const hubResolve = async (id) => (["lmt", LEI, "LMT"].includes(id) ? LMT_REGISTRY : null);
const deps = (log) => ({ usa: fakeUsa(log), gleif: fakeGleif(), hubResolve, now: NOW });

const noDuns = (out) => assert.ok(!/"duns"|794571448|834951691/i.test(JSON.stringify(out)), "DUNS numbers (D&B data) are never returned");

test("UEI shape: 12 characters, no O or I, at least one letter; an LEI or CIK is not a UEI", () => {
  assert.ok(S.isUei("ZFN2JJXBLZT3"));
  assert.ok(!S.isUei("ZFN2JJXBLZT"));
  assert.ok(!S.isUei("ZFN2JJXBLZTO"), "O is not used");
  assert.ok(!S.isUei("000093646812"));
  assert.ok(!S.isUei(LEI));
});

test("profile from the registry: the suffix-free name finds the largest parent record; GLEIF from the registry's LEI", async () => {
  const log = [];
  const { out, entityId } = await S.profile({ supplier: "lmt" }, deps(log));
  assert.equal(entityId, "lmt");
  assert.equal(out.supplier.uei, "ZFN2JJXBLZT3", "the $48.7B parent, not the smaller parent record named exactly LOCKHEED MARTIN CORPORATION");
  assert.ok(log.some((c) => c.p === "/api/v2/recipient/" && c.body.keyword === "lockheed martin"), "searched by the name key, since USAspending matches substrings");
  assert.equal(out.supplier.record_level, "parent");
  assert.equal(out.supplier.small_business, false);
  assert.deepEqual(out.supplier.location, { city: "BETHESDA", state: "MD", zip5: "20817", country: "USA", congressional_district: "MD-08" });
  assert.equal(out.federal_totals.obligations_usd, 48766e6);
  assert.equal(out.registry.ticker, "LMT");
  assert.equal(out.lei_record.status, "ok");
  assert.equal(out.lei_record.direct_parent.reason, "NON_CONSOLIDATING");
  assert.equal(out.lei_record.children.direct, 2);
  assert.equal(out.resolution.matched_on, "registry_entity_id+name");
  assert.equal(out.resolution.other_parent_records[0].uei, "CWM4UN76ZQW8", "the other parent record under the same name is named");
  assert.ok(!out.resolution.other_parent_records.some((c) => c.uei === "LMXYZ1234567"), "a different name is never a match");
  assert.equal(out.resolution.other_parent_records.filter((c) => c.uei === "CWM4UN76ZQW8").length, 1, "a record found by both searches is listed once");
  assert.match(out.evidence_hash, /^[0-9a-f]{64}$/);
  assert.equal(out.citations[0].url, "https://www.usaspending.gov/recipient/b97d-P/latest");
  noDuns(out);
});

test("profile by UEI: that record, its parent named, no registry or GLEIF", async () => {
  const { out, entityId } = await S.profile({ supplier: "xfjmysyfjek4" }, deps());
  assert.equal(entityId, null);
  assert.equal(out.supplier.uei, "XFJMYSYFJEK4");
  assert.equal(out.supplier.record_level, "child");
  assert.deepEqual(out.supplier.parent, { name: "LOCKHEED MARTIN CORP", uei: "ZFN2JJXBLZT3" });
  assert.equal(out.supplier.small_business, true);
  assert.equal(out.lei_record, null);
  assert.equal(out.resolution.matched_on, "uei");
  noDuns(out);
});

test("an unknown name is refused with candidates, never the nearest name", async () => {
  await assert.rejects(S.profile({ supplier: "Lockheed Martin Space" }, deps()), (e) => {
    assert.equal(e.code, "supplier_not_found");
    assert.ok(Array.isArray(e.details.candidates));
    return true;
  });
  await assert.rejects(S.profile({ supplier: "" }, deps()), (e) => e.code === "invalid_input");
  await assert.rejects(S.profile({ supplier: "ZZZZZZZZZZZZ" }, deps()), (e) => e.code === "supplier_not_found");
});

test("windows: default 365 days to today; bad dates, reversed, before 2007-10-01 or over five years are refused", () => {
  assert.deepEqual(S.windowOf({}, NOW), { from: "2025-12-08", to: "2026-12-08" });
  assert.deepEqual(S.windowOf({ from: "2026-01-01", to: "2026-06-30" }, NOW), { from: "2026-01-01", to: "2026-06-30" });
  for (const b of [{ from: "2026-13-01" }, { from: "2026-06-01", to: "2026-01-01" }, { from: "2007-01-01", to: "2008-01-01" }, { from: "2015-01-01", to: "2026-01-01" }, { to: 20260101 }]) {
    assert.throws(() => S.windowOf(b, NOW), (e) => e.code === "invalid_input", JSON.stringify(b));
  }
});

test("contracts: the award list searches the family's UEIs; totals use the parent record, which covers the whole family", async () => {
  const log = [];
  const { out } = await S.contracts({ supplier: "lmt", limit: 5 }, deps(log));
  const awardCall = log.find((c) => c.p === "/api/v2/search/spending_by_award/");
  assert.deepEqual(awardCall.body.filters.recipient_search_text, ["ZFN2JJXBLZT3", "XFJMYSYFJEK4", "UTJWTSLMFNG4"]);
  assert.deepEqual(awardCall.body.filters.award_type_codes, ["A", "B", "C", "D"]);
  assert.equal(awardCall.body.limit, 5);
  const agencyCall = log.find((c) => c.p.endsWith("/awarding_agency/"));
  assert.equal(agencyCall.body.filters.recipient_id, "b97d-P");
  assert.equal(out.summary.obligated_in_window_usd, 48e9);
  assert.equal(out.summary.top_agency, "Department of Defense");
  assert.equal(out.summary.top_agency_share, 0.983);
  assert.equal(out.summary.more_awards, true);
  assert.equal(out.awards[0].url, "https://www.usaspending.gov/award/CONT_AWD_N0001917C0001_9700_-NONE-_-NONE-");
  assert.equal(out.by_naics[0].code, "336414");
  assert.equal(out.scope.totals_cover, "the whole family (USAspending parent record)");
  noDuns(out);

  const one = [];
  await S.contracts({ supplier: "lmt", family: false }, deps(one));
  assert.deepEqual(one.find((c) => c.p === "/api/v2/search/spending_by_award/").body.filters.recipient_search_text, ["ZFN2JJXBLZT3"], "family: false searches the record alone");
  assert.ok(one.find((c) => c.p.endsWith("/awarding_agency/")).body.filters.recipient_search_text, "and totals it alone");

  for (const b of [{ limit: 0 }, { limit: 51 }, { sort: "value" }, { family: "yes" }]) {
    await assert.rejects(S.contracts({ supplier: "lmt", ...b }, deps()), (e) => e.code === "invalid_input", JSON.stringify(b));
  }
});

test("relationships: family, legal parents, customers, primes it supplies, subcontractors without its own family", async () => {
  const { out } = await S.relationships({ supplier: "lmt" }, deps());
  assert.equal(out.corporate_family.children_count, 2);
  assert.equal(out.corporate_family.children[0].uei, "XFJMYSYFJEK4");
  assert.equal(out.legal_parents.ultimate_parent.status, "exception");
  assert.equal(out.customers.agencies[0].code, "DOD");
  assert.deepEqual(out.supplies_to_primes.primes, [{ name: "RAYTHEON COMPANY", uei: "HEBCLD22EJD1", count: 2, amount_usd: 150 }], "own-family primes and other subawardees are left out");
  const subs = out.subcontractors.subcontractors;
  assert.deepEqual(subs.map((s) => [s.name, s.count, s.amount_usd]), [["NORTHROP GRUMMAN SYSTEMS CORPORATION", 2, 1000], ["BAE SYSTEMS (OPERATIONS) LIMITED", 1, 400]], "names merged by key; Lockheed and Sikorsky (its child) are internal");
  assert.equal(out.subcontractors.to_own_family, 2);
  assert.equal(out.subcontractors.prime_awards_read[0].award_id, "N0001917C0001");
  noDuns(out);
});

test("the supplier pack: its own routes plus the supply chain briefs (Batch 7.3), unknown fields refused, a 400 for every upstream failure", async () => {
  const path = require("node:path");
  process.env.PACK_FILE = path.join(__dirname, "..", "packs", "bundles", "pmic-supplier-signals.json");
  process.env.PMIC_SNAPSHOTS = "0";
  process.env.CSL_PRELOAD = "0";
  delete require.cache[require.resolve("../packs/server")];
  const { routes, PACK, routeExamples } = require("../packs/server");
  delete process.env.PACK_FILE;
  assert.equal(PACK.service_id, "pmic-supplier-signals");
  for (const r of ["POST /v1/supplier/profile", "POST /v1/supplier/contracts", "POST /v1/supplier/relationships", "POST /v1/supplier/compliance", "POST /v1/supplier/financial-risk", "POST /v1/supplier/score", "POST /v1/supplier/supply-chain", "GET /v1/selftest"]) assert.ok(routes.has(r), r);
  // Batch 7.3: the pack now also sells two market briefs on hub source supplychain.
  for (const r of ["POST /v1/brief", "POST /v1/overview", "POST /v1/signals", "POST /v1/catalog", "POST /v1/verticals"]) assert.ok(routes.has(r), r);
  assert.deepEqual(PACK.verticals.map((v) => v.id), ["trade-dependency", "trade-restrictions"]);
  await assert.rejects(routes.get("POST /v1/supplier/supply-chain")({ supplier: "lmt", depth: 2 }, {}), (e) => e.status === 400 && /unknown field/.test(e.message));
  assert.deepEqual(routeExamples()["POST /v1/supplier/profile"], { supplier: "lmt" });
  await assert.rejects(routes.get("POST /v1/supplier/profile")({ supplier: "lmt", entity: "x" }, {}), (e) => e.status === 400 && /unknown field/.test(e.message));
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 503, text: async () => "{}" });
  try {
    await assert.rejects(routes.get("POST /v1/supplier/profile")({ supplier: "ZFN2JJXBLZT3" }, {}), (e) => e.status === 400 && e.code === "upstream_unavailable");
  } finally {
    global.fetch = realFetch;
  }
});
