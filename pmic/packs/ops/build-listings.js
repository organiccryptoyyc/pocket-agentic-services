// Writes the marketplace files for every bundle from bundles/<service_id>.json:
//   ops/<service_id>/card.json               Pocket service card (registered on chain via PSM)
//   ops/<service_id>/portal-descriptor.json  Agentic Portal listing (agent.pocket.network)
//   ops/<service_id>/sage-service.yaml       SAGE gateway entry (send to the Pocket partner channel)
//   ops/<service_id>/openapi.json            request and response shapes for agents
//   ops/pocket-health-checks-entry.yaml      entries for pocket-network-resources/pocket-health-checks.yaml
//
//   node pmic/packs/ops/build-listings.js
// Re-run after editing a bundle. registrationTx comes from REGISTRATION_TX below (placeholder until registered).
// Output matches the committed (registered) files. A card only changes, and only then gets today's
// date, when its content does; card_changed: true in the log means it must be re-registered (PSM).
"use strict";

// MainNet registration txs (2026-10-04, 1,000 POKT each).
const REGISTRATION_TX = {
  "pmic-macro-signals": "13C220122C7865E33430599E3EFCDE8CE1B76784A1CBCB5BC8915F8BF53B568C",
  "pmic-company-signals": "76013FFEACCA53888EE67ACD08C2D26B4BA08CA1C649A0945975C8A2BD2F074F",
  "pmic-pharma-signals": "F5ABC787554042422697E628E834592EA280E2D416B41B3794A1B440F276667E",
  "pmic-crypto-signals": "689195FDE0976ECDCDAAC0A81D86BD586F07621339851790F5EF12B81AF4745D",
  // 2026-12-08, block 1,042,006 (Batch 3.1).
  "pmic-supplier-signals": "03AD2C9BFB5F5CD76EB55031D00D8C56A91DD84B4DC87D88FB2FAC508DB04E38",
  // 2026-12-12, block 1,048,390 (Batch 7.1).
  "pmic-energy-signals": "AFE0DCF61FA22F66CA380A5349A3CE12AED95F583EA8862B97CA0D0379244867"
};

// Example requests from live MainNet relays, and the shape of the answer as it really comes back
// (trimmed to a few fields, but every field keeps its real type). Gateways may derive a response
// schema from this example, so a summary that turns an object into a string breaks real answers.
const SAMPLES = {
  "pmic-macro-signals": {
    request: { vertical: "inflation" },
    response: { service: "pmic-macro-signals", vertical: "inflation", title: "Inflation pressure", status: "ok", score: 59, label: "steady", trend: "steady", trend_basis: "score_history", summary: "Inflation pressure: 59/100, steady.", drivers: [{ series_id: "fred:CPILFESL", label: "Core CPI", score: 94 }], risk_flags: ["mixed_signals", "extreme_level"], confidence: { score: 93, label: "high" }, inputs: [], watch: [], citations: [{ label: "Core CPI", url: "https://fred.stlouisfed.org/series/CPILFESL" }] },
  },
  "pmic-company-signals": {
    request: { vertical: "filing-risk", entity_id: "nvda" },
    response: { service: "pmic-company-signals", vertical: "filing-risk", title: "Filing risk", entity: { entity_id: "nvda", name: "NVIDIA" }, horizon: "365d", status: "ok", score: 45, label: "active", summary: "Filing risk for NVIDIA: 45/100, active.", counts: { high: 0, medium: 6, other_8k: 7 }, drivers: [], risk_flags: [], confidence: { score: 90, label: "high" }, watch: [], citations: [{ label: "8-K", url: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=0001045810&type=8-K" }] },
  },
  "pmic-pharma-signals": {
    request: { vertical: "company-safety", entity_id: "lly", horizon: "365d" },
    response: { service: "pmic-pharma-signals", vertical: "company-safety", title: "Company drug safety", entity: { entity_id: "lly", name: "Eli Lilly and Co." }, horizon: "365d", status: "ok", score: 52, label: "normal", trend: "steady", trend_basis: "input_trends", summary: "Company drug safety for Eli Lilly and Co.: 52/100, normal.", drivers: [], risk_flags: [], confidence: { score: 88, label: "high" }, inputs: [], watch: [], recent_events: [], citations: [{ label: "FAERS adverse event reports", url: "https://api.fda.gov/drug/event.json" }] },
  },
};

// The shared `verified` block (pocket-agentic-envelope/3 since 2026-12-06; v2 before): typed loosely here (plain JSON Schema and OpenAPI 3.0 can't
// share the full 2020-12 schema); the full schema is in docs/envelope.
const VERIFIED = {
  type: "object",
  description: "The shared pocket-agentic-envelope/3 block: who the answer is about (a company by SEC CIK, else the pack's topic), when it was true (as_of), what was concluded (assessment, copied from status/score/label/confidence), how fresh it is (freshness), how much was covered (coverage), the sources behind it (evidence, at most 50: publisher, authority type, observation, publish and retrieval times, SHA-256 of the raw payload, signed cross-check status), the material findings (findings: the headline and each input, with materiality, confidence, coverage, verification status and the evidence each cites), what is missing or unverified (gaps), what it does not establish (limitations), and a request_id. Never an authorization to act. Full schema: https://github.com/organiccryptoyyc/pocket-agentic-services/blob/main/docs/envelope/pocket-agentic-envelope-v3.schema.json. Also on /v1/overview, /v1/events and /v1/tools/address.",
  properties: { schema: { type: "string", enum: ["pocket-agentic-envelope/3"] }, request_id: { type: "string" }, service: { type: "string" }, service_version: { type: "string" }, route: { type: "string" }, subject: { type: "object" }, as_of: { type: "string" }, generated_at: { type: "string" }, assessment: { type: "object" }, evidence: { type: "array", items: { type: "object" } }, findings: { type: "array", items: { type: "object" } }, gaps: { type: "array", items: { type: "object" } }, method: { type: "object" }, freshness: { type: "object" }, coverage: { type: "object" }, limitations: { type: "array", items: { type: "string" } }, recommended_action: { type: ["object", "null"] } },
};

// Signed input attestations (the Verified layer, 2026-10-19/20): on every brief.
const ATTESTATION = {"type": "object", "description": "Signed input attestations for the series this answer cites (Verified layer). Each series has a verification status (valid, stale, invalid, or missing when no cross-check is run for it) and, unless invalid, the envelope exactly as the collector signed it: Ed25519 over an RFC 8785 payload, public key in config/attestation_keys.json. Attestation only: it never changes a score, label or value.", "properties": {"schema_version": {"type": "string"}, "summary": {"type": "object", "properties": {"series": {"type": "integer"}, "valid": {"type": "integer"}, "stale": {"type": "integer"}, "invalid": {"type": "integer"}, "missing": {"type": "integer"}}}, "statement": {"type": "string"}, "series": {"type": "array", "items": {"type": "object", "properties": {"series_id": {"type": "string"}, "verification_status": {"type": "string", "enum": ["valid", "stale", "invalid", "missing"]}, "verification_detail": {"type": "string"}, "envelope": {"type": ["object", "null"]}}}}}};

// OpenAPI 3.0 form of ATTESTATION (no type lists; an example and a description in place of the nullable envelope type).
const ATTESTATION_OAS = {"type": "object", "description": "Signed input attestations for the series this answer cites (Verified layer). Each series has a verification status (valid, stale, invalid, or missing when no cross-check is run for it) and, unless invalid, the envelope exactly as the collector signed it: Ed25519 over an RFC 8785 payload, public key in config/attestation_keys.json. Attestation only: it never changes a score, label or value.", "properties": {"schema_version": {"type": "string", "example": "pmic-attestation/1.1"}, "summary": {"type": "object", "properties": {"series": {"type": "integer"}, "valid": {"type": "integer"}, "stale": {"type": "integer"}, "invalid": {"type": "integer"}, "missing": {"type": "integer"}}}, "statement": {"type": "string"}, "series": {"type": "array", "items": {"type": "object", "properties": {"series_id": {"type": "string"}, "verification_status": {"type": "string", "enum": ["valid", "stale", "invalid", "missing"]}, "verification_detail": {"type": "string"}, "envelope": {"description": "{payload, payload_hash, signature}: the signed attestation, unchanged; null when missing or invalid"}}}}}};

// Extra fields a pack's brief can carry, after attestation (keyed by service_id).
const OUTPUT_PROPERTIES = {
  "pmic-macro-signals": { fed_consensus: {"type": "object", "description": "fed-consensus brief only: three independent views of the Fed's next move side by side.", "properties": {"prediction_market": {"type": "object", "properties": {"source": {"type": "string"}, "meeting": {"type": ["string", "null"]}, "market_closes_at": {"type": ["string", "null"]}, "p_cut": {"type": ["number", "null"]}, "p_hold": {"type": ["number", "null"]}, "p_hike": {"type": ["number", "null"]}, "implied_change_bp": {"type": ["number", "null"], "description": "Probability-weighted change in basis points (50+ counted as 50)."}, "most_likely": {"type": ["string", "null"]}, "volume_24h_usd": {"type": ["number", "null"]}, "observed_at": {"type": ["string", "null"]}, "stale": {"type": ["boolean", "null"]}, "url": {"type": ["string", "null"]}, "attribution": {"type": "string", "description": "Credits Polymarket and states that this service is not affiliated with it."}, "lean": {"type": ["string", "null"], "enum": ["cut", "hold", "hike", null], "description": "cut, hold or hike; null when that view has no reading."}}}, "bond_market": {"type": "object", "properties": {"policy_rate_pct": {"type": ["number", "null"]}, "treasury_2y_pct": {"type": ["number", "null"]}, "spread_2y_minus_policy_bp": {"type": ["integer", "null"]}, "lean": {"type": ["string", "null"], "enum": ["cut", "hold", "hike", null], "description": "cut, hold or hike; null when that view has no reading."}, "horizon": {"type": "string"}}}, "data": {"type": "object", "properties": {"score": {"type": ["integer", "null"]}, "label": {"type": ["string", "null"]}, "lean": {"type": ["string", "null"], "enum": ["cut", "hold", "hike", null], "description": "cut, hold or hike; null when that view has no reading."}}}, "prediction_vs_bond": {"type": ["string", "null"], "enum": ["aligned", "mixed", "diverging", null]}, "agreement": {"type": ["string", "null"], "enum": ["aligned", "mixed", "diverging", null]}, "summary": {"type": "string"}, "method": {"type": "string"}}} },
};

// Card text that differs from the generic template, as registered on chain (D7: the repo matches
// what runs). attestation_note goes before "Every response"; lead replaces the bundle description
// at the start; compact is the shorter template public-sector needs to stay under 4,096 bytes;
// minified cards are stored on one line (as registered).
const ATTEST_LONG = "Each brief carries signed input attestations for the series it cites (Ed25519, verified by the service, passed through unchanged); they never change a score.";
const ATTEST_SHORT = "Briefs carry signed input attestations (Ed25519) that never change a score.";
const CARD_TEXT = {
  // lead (Batch 2.2, 2026-12-06): the registered card names the first 14 companies; the bundle description lists
  // all 26 for the OpenAPI and portal. The card follows at the next re-registration.
  "pmic-company-signals": { attestation_note: ATTEST_SHORT, minified: true, questions: { "peer-ranking": "How does this company rank against the other 13 large US companies on growth, profitability and cash generation?" }, lead: "Scored company briefs from SEC EDGAR for 14 large US companies (Apple, Microsoft, Nvidia, Amazon, Walmart, JPMorgan, Bank of America, Exxon, Pfizer, Lilly, J&J, UnitedHealth, Netflix, Disney): fundamentals, filing risk (8-K items, 13D, Form 4), insider activity, balance sheet strength, a peer ranking, earnings quality, shareholder returns (buybacks and dividends), interest coverage, the investment cycle (capex), settlement fails (SEC fails-to-deliver) and institutional ownership (13F). Every input carries its SEC citation." },
  // Batch 4.2: crypto and pharma cards are stored minified with the short attestation note, to stay under 4 KiB with
  // the watch sentence.
  "pmic-crypto-signals": { attestation_note: ATTEST_SHORT, minified: true },
  "pmic-macro-signals": { attestation_note: ATTEST_LONG },
  // Batch 7.3: the supplier card is stored minified too (its own builder; only the minified flag is read).
  "pmic-supplier-signals": { minified: true },
  "pmic-pharma-signals": { attestation_note: ATTEST_SHORT, minified: true, lead: "Scored drug-market and company safety briefs from openFDA, FDA, NLM DailyMed and BLS: drug recalls, adverse event reports, label changes and approvals for the US drug market and for Pfizer, Eli Lilly and Johnson & Johnson, clinical-trial pipelines (ClinicalTrials.gov), drug shortages, medical device recalls and adverse events, FDA warning letters, drug price inflation (CPI and PPI), and drug manufacturing (FDA establishment registrations, import alert 66-40, Drug Master Files): where active-ingredient plants are, and each company's sites and ingredient supplier depth. Each brief is a 0-100 score with label, trend, drivers, risk flags, confidence and citations." },
  "pmic-energy-signals": { attestation_note: ATTEST_SHORT, minified: true, lead: "Scored US energy and grid briefs from EIA and FRED: grid stress for 13 EIA-930 regions and the Lower 48 (daily demand, demand against the day-ahead forecast, reliance on imports; ask by region or state), US electricity (demand, nuclear outages, gas storage, retail prices, generation by fuel), power costs and fuel supply. Each brief is a 0-100 score with label, trend, drivers, risk flags, confidence and a citation for every input." },
  "pmic-public-sector-signals": { attestation_note: ATTEST_SHORT, compact: true, minified: true, questions: { "medicare-providers": "Is Medicare enrollment growing and shifting to Medicare Advantage?" }, lead: "Scored public sector briefs from official government data (US agencies, Canada, UK, EU, Australia): product recalls, political money, federal spending, natural hazards, hazard and loss exposure by US state, Canadian province, address or portfolio, cyber threat, respiratory illness, wildfire, climate anomaly, air travel, rulemaking, legislation, EPA enforcement, Medicare, nonprofits, public procurement (US, Canada, UK, EU, Australia) and UK, EU and Australian business health (insolvencies, bankruptcies, company registrations). Each brief is a 0-100 score with label, trend, driving inputs, risk flags, confidence and a citation for every input." },
};

// The answer to POST /v1/brief, as JSON Schema both the openapi spec and the portal descriptor carry.
// Fields that can be null carry no type: OpenAPI 3.0's "nullable" is ignored by plain JSON Schema
// validators (a gateway refused an insufficient_data brief with score null for it).
// entity_id (2026-12-06, Batch 1.1): the pack's own id or any identifier the hub's entity registry resolves.
const REGION_ID = /^(us|ca)-[a-z]{2}$/;
// Batch 5.1: a pack with region entities (us-tx, ca-bc) names the pattern rather than listing 69 ids.
const entityDesc = (ids) => {
  // Batch 7.1: the energy pack's EIA-930 grid regions, which also answer to a state (entity_aliases).
  if (ids.length && ids.every((i) => i.startsWith("grid-"))) return `An EIA-930 grid region: ${ids.join(", ")} (grid-us48 is the Lower 48). A US state also works, as TX, us-tx or Texas, or a region name or EIA code (Texas grid, New England is NE): it maps to the grid region that mainly serves it. The answer's entity_resolution says what matched.`;
  const regions = ids.filter((i) => REGION_ID.test(i));
  if (!regions.length) return `One of ${ids.join(", ")} (lower-case ticker), or any LEI, SEC CIK, CUSIP, US ISIN, company-register number (registration:<GLEIF RA code>:<number>) or company name of one of them; a prefix such as lei: pins the scheme. The answer's entity_resolution says what matched; an identifier of a company this service does not cover is a 400 entity_not_covered.`;
  const topics = ids.filter((i) => !REGION_ID.test(i));
  return `${topics.length ? `A topic (${topics.join(", ")}), or ` : ""}a US state or territory as us-<postal code> (us-tx, us-pr, us-dc) or a Canadian province or territory as ca-<code> (ca-bc, ca-yt), or its name (Texas, British Columbia). The answer's entity_resolution says what matched.`;
};

const BRIEF = {
  type: "object",
  properties: {
    service: { type: "string" }, pack_version: { type: "string" }, vertical: { type: "string" }, title: { type: "string" }, question: { type: "string" },
    entity: { description: "The company ({entity_id, name, ticker, industry, identifiers {lei, cik, isin}}) on company briefs; absent otherwise." },
    entity_resolution: { type: "object", description: "Present when entity_id was sent as another identifier: {input, entity_id, matched_on} (matched_on: lei, cik, cusip, isin, registration, name, name_prefix, ...)." },
    horizon: { type: "string" }, status: { type: "string", enum: ["ok", "insufficient_data"] },
    score: { type: ["integer", "null"], minimum: 0, maximum: 100, description: "Integer 0-100, or null when status is insufficient_data." },
    label: { type: ["string", "null"], description: "The vertical's label for the score, or null with no score." }, trend: { type: "string" },
    trend_basis: { type: ["string", "null"], description: "score_history, input_trends, or null when there is no trend." }, summary: { type: "string" },
    drivers: { type: "array", items: { type: "object" } }, risk_flags: { type: "array", items: { type: "string" } },
    confidence: { type: "object", properties: { score: { type: "integer" }, label: { type: "string" } } },
    inputs: { type: "array", items: { type: "object" } }, watch: { type: "array", items: { type: "object" } },
    recent_events: { type: "array", items: { type: "object" } },
    citations: { type: "array", items: { type: "object", properties: { url: { type: "string" }, label: { type: "string" } } } },
    attestation: ATTESTATION,
    verified: VERIFIED,
  },
  required: ["service", "vertical", "status", "summary"],
};

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
// PMIC_LISTINGS_OUT writes the files somewhere else (the drift test compares them with the committed ones).
const OUT = process.env.PMIC_LISTINGS_OUT ? path.resolve(process.env.PMIC_LISTINGS_OUT) : path.join(ROOT, "ops");
const REPO = "https://github.com/organiccryptoyyc/pocket-agentic-services";
const RAW = "https://raw.githubusercontent.com/organiccryptoyyc/pocket-agentic-services/main/pmic/packs";
const SUPPLIER = "pokt1a0e9xlhmrpsw44upzmxqj7ct6eh7enqr7tzysx";
const OWNER = "pokt16cqt2tjzec6gsxdncl0v6k2aa7awya0wghevlw";
const ENDPOINT = "https://agentic.organiccryptoyyc.com";
const CU = 100000;

// The portal applies one outputSchema to every route of a service (2026-12-07: a POST /v1/verticals
// answer, which is also a PNF health check, was refused for lacking vertical/status/summary). The
// descriptor therefore requires nothing and leaves status open (signals use no_data, health ok);
// the openapi spec keeps the strict brief schema on /v1/brief.
function portalOutput(schema) {
  const { required, ...rest } = schema;
  const { status, summary, ...props } = rest.properties;
  // summary is text on briefs and an object of counts on /v1/changes (PNF 2026-12-08), so the one schema takes both.
  return { ...rest, properties: { ...props, status: { type: "string", description: "ok or insufficient_data on briefs; other routes use their own values" }, summary: { type: ["string", "object"], description: "Text on briefs; on /v1/changes an object of counts (data_changes, revisions, events, high_severity_events, changed, ...)" } } };
}

// BRIEF plus the pack's own extra fields, placed after attestation and before verified.
function briefFor(b) {
  const extra = OUTPUT_PROPERTIES[b.service_id] || {};
  const { verified, ...rest } = BRIEF.properties;
  return { ...BRIEF, properties: { ...rest, ...extra, verified } };
}

const needsEntity = (v) => v.kind === "entity_composite" || v.kind === "entity_events" || v.kind === "entity_distress" || v.kind === "peer_table";

// Batch 3.1 (2026-12-08): the supplier pack sells routes of its own (lib/supplier.js); Batch 3.2 added compliance and
// financial-risk (lib/supplier-risk.js). Batch 7.3 (2026-12-12) added /supply-chain (lib/supply-chain.js) and two
// market briefs, so the supplier listing now also carries the brief and watch routes (supplierBriefRoutes).
const isSupplier = (b) => (b.extra_routes || []).includes("supplier");
const SUPPLIER_ROUTES = ["POST /v1/supplier/profile", "POST /v1/supplier/contracts", "POST /v1/supplier/relationships", "POST /v1/supplier/compliance", "POST /v1/supplier/financial-risk", "POST /v1/supplier/score",
  // Batch 7.3 (2026-12-12): the supply chain graph.
  "POST /v1/supplier/supply-chain",
  // Batch 3.4 (2026-12-09): the supplier monitor (lib/supplier-monitor.js).
  "POST /v1/supplier/monitor", "POST /v1/supplier/monitor/status", "POST /v1/supplier/monitor/refresh", "POST /v1/supplier/monitor/feed", "POST /v1/supplier/monitor/renew", "POST /v1/supplier/monitor/delete",
  // Batch 4.1 (2026-12-09)
  "POST /v1/correlate"];
// From a local run against live USAspending and GLEIF on 2026-12-08 (trimmed; every field keeps its real type).
const SUPPLIER_SAMPLE = {
  request: { supplier: "lmt" },
  response: { service: "pmic-supplier-signals", pack_version: "0.1.0", supplier: { name: "LOCKHEED MARTIN CORP", uei: "ZFN2JJXBLZT3", record_level: "parent", alternate_names: [], business_types: ["other_than_small_business"], small_business: false, location: { city: "BETHESDA", state: "MD", zip5: "20817", country: "USA", congressional_district: "MD-08" }, parent: null, other_parent_records: [] }, federal_totals: { period: "latest 12 months (USAspending 'latest')", obligations_usd: 48766000000, transactions: 9000, loans_face_value_usd: 0, note: "All award types obligated to this record; a parent record sums its children." }, registry: { entity_id: "lmt", matched_on: "entity_id", name: "Lockheed Martin Corp.", ticker: "LMT", cik: "0000936468", lei: "DPRBOZP0K5RM2YE8UU08" }, lei_record: { status: "ok", lei: "DPRBOZP0K5RM2YE8UU08", legal_name: "LOCKHEED MARTIN CORPORATION", jurisdiction: "US-MD", entity_status: "ACTIVE", direct_parent: { status: "exception", reason: "NON_CONSOLIDATING" } }, resolution: { input: "lmt", matched_on: "registry_entity_id+name", entity_id: "lmt", uei: "ZFN2JJXBLZT3" }, citations: [{ source: "USAspending.gov recipient profile", url: "https://www.usaspending.gov/recipient/b97d19b0-833c-8d8f-3a2c-157d04ea55ef-P/latest" }], as_of: "2026-12-08", evidence_hash: "0".repeat(64) },
};
const SUPPLIER_DESC = "A SAM.gov UEI (12 characters), or an LEI, SEC CIK, ticker or entity_id the PMIC registry knows, or a company's exact name (legal suffixes such as Corp or Inc ignored). A name with no exact USAspending match is a 400 supplier_not_found with candidates and their UEIs.";
const SUPPLIER_OUTPUT = {
  type: "object",
  description: "Every supplier answer: the supplier ({name, uei, record_level}), the route's own sections, resolution (what the input matched and, for a name held by several parent records, the others), citations, as_of and an evidence_hash (SHA-256 of the sections). Errors return {error: {code, message}} with HTTP 400.",
  properties: {
    service: { type: "string" }, pack_version: { type: "string" },
    supplier: { type: "object", properties: { name: { type: "string" }, uei: { type: "string" }, record_level: { type: "string", enum: ["parent", "child", "recipient"] } } },
    federal_totals: { type: "object", description: "profile: obligations and transactions over the latest 12 months, all award types." },
    registry: { description: "profile: the PMIC registry entry ({entity_id, ticker, cik, lei}) when the supplier is one, else null." },
    lei_record: { description: "profile and relationships: the GLEIF record and its accounting parents when the registry holds an LEI, else null." },
    window: { type: "object", properties: { from: { type: "string" }, to: { type: "string" } } },
    summary: { type: "object", description: "contracts: obligated_in_window_usd, top_agency, top_agency_share, awards_listed, more_awards. compliance: sanctions status, epa and osha counts, flags. financial-risk: highest_severity and flags ({severity: info|watch|warn|severe, source, text, url?})." },
    by_agency: { type: "array", items: { type: "object" } }, by_naics: { type: "array", items: { type: "object" } }, awards: { type: "array", items: { type: "object" } },
    corporate_family: { type: "object" }, legal_parents: { description: "relationships: as lei_record." }, customers: { type: "object" }, supplies_to_primes: { type: "object" }, subcontractors: { type: "object" },
    sanctions: { type: "object", description: "compliance: status (match, possible_match, no_match or unavailable), the lists screened, entries_screened, list_read_at and matches ({match: exact|partial, list, listed_name, programs, start_date, country, source_list_url})." },
    epa: { type: "object", description: "compliance: EPA ECHO facilities named for the supplier, with significant violators, current violations, formal actions, penalties and the 15 most notable facilities; or status not_checked or unavailable with a reason." },
    osha: { type: "object", description: "compliance: OSHA inspections opened in the window with serious, willful and repeat violations and current penalties; status not_checked when the server has no Department of Labor key." },
    not_covered: { type: "array", items: { type: "string" }, description: "compliance and financial-risk: what the answer does not check." },
    sec_filer: { type: "object", description: "financial-risk: status (ok, not_a_filer, not_checked or unavailable), cik, how it matched, filer name and EDGAR link." },
    indicators: { description: "financial-risk: the latest fiscal year's revenue and change, net and operating margin, current ratio, liabilities to assets, equity, interest coverage, cash, operating cash flow and loss years; null when not an SEC filer." },
    annual: { type: "array", items: { type: "object" }, description: "financial-risk: up to four fiscal years of XBRL values." },
    filing_events: { type: "array", items: { type: "object" }, description: "financial-risk: 8-K items 1.03, 2.04, 2.06, 3.01, 4.01 and 4.02, and late-filing notices, in the window, with links." },
    going_concern_mentions: { description: "financial-risk: 10-K and 10-Q filings in the window that mention substantial doubt about going concern (EDGAR full-text search)." },
    federal_dependence: { type: "object", description: "financial-risk: federal obligations over the latest 12 months and their share of the latest fiscal year's revenue." },
    windows: { type: "object", description: "score: the compliance and financial windows used." },
    score: { type: "object", description: "score: value (0-100, higher is less risk found; null when too little could be read), band (low, moderate, elevated, high), status (ok, provisional, insufficient_data), confidence, coverage_pct and decision (pass, warn, fail, unknown)." },
    components: { type: "object", description: "score: compliance and financial deductions with their caps, the record-set summaries, and sanctions_cap when an exact screening-list match capped the score." },
    flags: { type: "array", items: { type: "object" }, description: "score: every flag with severity, source, component, points taken off and text." },
    method: { type: "object", description: "score: the rule, bands and method version." },
    sourceproof: { type: "object", description: "score: status (not_requested, not_configured or checked), SourceProof results for up to 3 findings when verify is true, and a ready SourceProof POST /v1/verify request for every finding whose record is a web page." },
    verified: { type: "object", description: "score: the evidence packet, pocket-agentic-envelope/3: assessment, evidence (each record with authority, retrieval and observation time, verification status), findings (each flag with materiality, coverage and the records it rests on), gaps and limitations." },
    resolution: { type: "object" }, citations: { type: "array", items: { type: "object", properties: { source: { type: "string" }, url: { type: "string" } } } },
    as_of: { type: "string" }, evidence_hash: { type: "string" },
  },
  required: ["service", "supplier", "resolution", "as_of"],
};
// The portal holds one schema for every route. Supplier routes answer summary and score as objects; /v1/brief answers
// summary as text and score as a number, or null with insufficient_data. OpenAPI types each route on its own.
const supplierPortalProps = (props) => ({
  ...props,
  summary: { ...props.summary, type: ["object", "string"], description: `Text on briefs; an object on supplier routes. ${props.summary.description}` },
  score: { ...props.score, type: ["object", "number", "null"], description: `A number 0-100 on briefs, or null when status is insufficient_data; an object on /v1/supplier/score. ${props.score.description}` },
});
const SUPPLIER_BODIES = {
  "/v1/supplier/profile": { summary: "Who a federal supplier is: name, UEI, record level (parent, child or standalone), alternate names, business types, small-business status, location and congressional district, parent record, obligations over the latest 12 months, and the GLEIF legal record with its accounting parents when the registry holds its LEI. Batch 5.2: carries hazard_exposure, the hazard-exposure brief of the supplier's state from its USAspending address (score, label, trend, drivers, dated loss events), which never changes the supplier score.", props: {} },
  "/v1/supplier/contracts": { summary: "Prime contract awards with actions in a window (default the last 365 days, at most five years), across the corporate family when the supplier is a parent record: obligations in the window by awarding agency and by NAICS (the whole family), the top agency's share, and the largest awards (or the newest) with agency, dates, NAICS, PSC, lifetime amount and a USAspending link.", props: { from: { type: "string", format: "date" }, to: { type: "string", format: "date" }, sort: { type: "string", enum: ["amount", "start_date"] }, limit: { type: "integer", minimum: 1, maximum: 50 }, family: { type: "boolean", description: "Default true: a parent record's children are included." } } },
  "/v1/supplier/relationships": { summary: "Who a supplier is tied to in federal records: parent and child recipients (SAM.gov hierarchy via USAspending), GLEIF direct and ultimate accounting parents, customer agencies by obligations in the window, the primes it subcontracts to (FFATA reports naming it), and the subcontractors under its five largest prime contracts in the window (its own family listed apart).", props: { from: { type: "string", format: "date" }, to: { type: "string", format: "date" } } },
  "/v1/supplier/compliance": { summary: "Compliance records over a window (default five years): the supplier's names screened against the Consolidated Screening List (12 U.S. sanctions and export lists, among them OFAC SDN, the BIS Entity List and Denied Persons), EPA ECHO facilities named for it with significant violators, violations, formal actions and penalties, and OSHA inspections with serious, willful and repeat violations when the server has a Department of Labor key. Flags say what the records show; not a legal opinion.", props: { from: { type: "string", format: "date" }, to: { type: "string", format: "date" } } },
  "/v1/supplier/score": { summary: "One supplier risk score (0-100, higher is less risk found) from the compliance and financial-risk flags: 100 minus severe 40, warn 15, watch 5 per flag, each side capped at 50, an exact screening-list match capping it at 20. Band, decision, confidence and coverage; no score without the screening list. The answer carries an evidence packet (envelope v3) whose findings cite every record behind each flag. With verify: true, up to 3 cited pages are checked by SourceProof. Batch 5.2: carries hazard_exposure, the hazard-exposure brief of the supplier's state from its USAspending address (score, label, trend, drivers, dated loss events), which never changes the supplier score.", props: { from: { type: "string", format: "date" }, to: { type: "string", format: "date" }, verify: { type: "boolean", description: "Default false: check up to 3 cited pages with SourceProof." } } },
  "/v1/supplier/supply-chain": { summary: "Supply chain dependency graph for any company with an LEI (federal contractor or not; the supplier field also takes an exact legal name GLEIF holds): its GLEIF record, direct and ultimate parents and ultimately consolidated subsidiaries as nodes and edges; every node's legal name screened against the Consolidated Screening List (11 U.S. lists) and the UFLPA Entity List (forced labor) (the company and its parents also by similar name, subsidiaries by exact name); where its subsidiaries are registered (countries, HHI, share abroad, share in China or Hong Kong, any in sanctioned countries); and a rule-based level (low, elevated, high, or incomplete when a list could not be read) with its reasons. Carries market_context (the pack's import-dependence and trade-restriction briefs) and, for Pfizer, Lilly and J&J, fda_manufacturing (FDA-registered sites and ingredient supplier depth). Name screening is not a clearance.", props: { max_subsidiaries: { type: "integer", minimum: 1, maximum: 1000, description: "Subsidiaries read from GLEIF; default 500. 300 are listed as nodes, flagged ones first." } } },
  "/v1/supplier/financial-risk": { summary: "Financial distress signals for SEC filers over a window (default three years): indicators from the latest annual XBRL filings (revenue change, margins, current ratio, leverage, interest coverage, loss years), 8-K bankruptcy, debt-acceleration, delisting, restatement and auditor-change items, late-filing notices, going-concern mentions, and federal obligations as a share of revenue. Private companies get the federal figures only. Not a credit opinion.", props: { from: { type: "string", format: "date" }, to: { type: "string", format: "date" } } },
};

// Batch 4.1 (2026-12-09): POST /v1/correlate, the same on the company pack (entity_id) and the supplier pack (supplier).
const CORRELATE_SUMMARY = "Records from different domains that fell close together in time for one registry company: SEC 8-K, Form 4 and 13D/13G filings, FDA recalls, shortages, warning letters and approvals, stopped clinical trials, product recalls, federal contract awards, supplier score changes and Wikipedia attention spikes. A cluster is the records within window_days of its first record that span two or more domains; each pairing of domains carries its base rate across all registry companies in the year before 'until' (rare, uncommon or common), rarer pairings rank first, and recent clusters set an early-warning level (none, watch, elevated). Correlation, not causation: every cluster says so, and every record cites its source.";
function CORRELATE_OP(key, body, okResp, errResp) {
  return {
    summary: CORRELATE_SUMMARY,
    requestBody: body({ [key]: { type: "string", description: "A registry company: ticker, LEI, CIK, UEI or name. Others answer 400 not_covered with the list." },
      since: { type: "string", description: "Date, time, or 7d/30d/90d/365d back from now. Default: 180 days before 'until'." }, until: { type: "string", description: "Default: now. At most 400 days after 'since'." },
      window_days: { type: "integer", minimum: 1, maximum: 60, description: "Default 14." }, limit: { type: "integer", minimum: 1, maximum: 50, description: "Clusters returned; default 20." } }, [key]),
    responses: { 200: okResp, 400: errResp },
  };
}

// Batch 3.4: the monitor's routes take a watch, not one supplier, so they have request schemas of their own.
const WATCH_AUTH = { watch_id: { type: "string", description: "From POST /v1/supplier/monitor." }, manage_token: { type: "string", description: "From POST /v1/supplier/monitor; shown once." } };
const MONITOR_BODIES = {
  "/v1/supplier/monitor": { summary: "Watch up to 25 suppliers for 30 days: each is re-scored every 12 hours (POST /v1/supplier/score) and a change (score down by alert_on.score_drop points, a worse band or decision, a new, escalated or changed flag at or above alert_on.min_severity) is recorded in the watch's feed and POSTed to webhook_url, signed with HMAC-SHA256. Returns watch_id, manage_token and webhook_secret once, and each supplier's last score with its age. A provisional score only ever reports what got worse.",
    props: { suppliers: { type: "array", minItems: 1, maxItems: 25, items: { type: "string", description: SUPPLIER_DESC } }, webhook_url: { type: "string", description: "Optional https URL on port 443 of a public host; deliveries carry X-PMIC-Signature: t=<unix>,v1=<hex HMAC-SHA256 of \"<t>.<body>\">." },
      label: { type: "string", maxLength: 80 }, alert_on: { type: "object", properties: { score_drop: { type: "integer", minimum: 1, maximum: 100, description: "Default 10 points." }, min_severity: { type: "string", enum: ["info", "watch", "warn", "severe"], description: "Default warn." }, band_change: { type: "boolean" }, decision_change: { type: "boolean" } } } },
    required: ["suppliers"] },
  "/v1/supplier/monitor/status": { summary: "The watch: expiry, webhook delivery state, and each supplier's last score, band, decision, flags, scored_at, age_hours and next_check_at.", props: { ...WATCH_AUTH }, required: ["watch_id", "manage_token"] },
  "/v1/supplier/monitor/refresh": { summary: "Re-score up to 3 of the watch's suppliers now instead of waiting for the next 12-hour check (sources read in the last hour are reused; a supplier scored in the last 10 minutes is not re-read). Changes found are alerted as usual.", props: { ...WATCH_AUTH, suppliers: { type: "array", maxItems: 3, items: { type: "string" }, description: "Which of the watch's suppliers; required when it has more than 3." } }, required: ["watch_id", "manage_token"] },
  "/v1/supplier/monitor/feed": { summary: "The watch's events in order (watch.created, supplier.baseline, watch.ready, supplier.changed, supplier.not_found, watch.expiring), for callers without a webhook. The newest 200 are kept.", props: { ...WATCH_AUTH, after_seq: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 200 } }, required: ["watch_id", "manage_token"] },
  "/v1/supplier/monitor/renew": { summary: "Keep the watch for another 30 days from now; optionally set, change or (null) remove webhook_url.", props: { ...WATCH_AUTH, webhook_url: { type: "string", nullable: true } }, required: ["watch_id", "manage_token"] },
  "/v1/supplier/monitor/delete": { summary: "Delete the watch and its feed.", props: { ...WATCH_AUTH }, required: ["watch_id", "manage_token"] },
};

function supplierCard(b, updated) {
  return {
    schema: "pocket-service-card/v1",
    description: `${b.description} POST /v1/supplier/{profile,contracts,relationships,compliance,financial-risk,score} {supplier, from?, to?} (contracts: sort?, limit?, family?; score: verify?); /supply-chain {supplier, max_subsidiaries?}; POST /v1/supplier/monitor {suppliers, webhook_url?, alert_on?}: watch up to 25 for 30 days, re-scored every 12 h, signed webhook on a change; /monitor/status|refresh|feed|renew|delete {watch_id, manage_token}; POST /v1/correlate {supplier}: records close in time; correlation, not causation. ${dossierLine(b).trim()}${b.verticals.length ? ` POST /v1/brief {vertical}: ${b.verticals.map((v) => v.id).join(", ")}; also /v1/overview, /v1/verticals, /v1/signals, /v1/watch.` : ""} Every response is one JSON object. Not a credit, legal or investment opinion.`,
    rpc_types: [{ type: "REST", intent: "expected", backend_hint: `${b.service_id}-backend on :8080; mount at /`, notes: `POST /v1/supplier/{profile,contracts,relationships,compliance,financial-risk,score,supply-chain,monitor}, POST /v1/supplier/monitor/{status,refresh,feed,renew,delete}, POST /v1/correlate${b.verticals.length ? ", POST /v1/{verticals,brief,overview,signals,signal,explain,catalog}, POST /v1/watch{,/status,/refresh,/feed,/renew,/delete}" : ""}${b.dossiers ? ", POST /v1/dossier/{kinds,plan,section}" : ""}; GET /v1/version, /v1/health. JSON body only. Bad input returns 400 + JSON.` }],
    apis: [`${b.service_id}-supplier`],
    specs: [{ kind: "openapi", api: `${b.service_id}-supplier`, url: `${RAW}/ops/${b.service_id}/openapi.json` }],
    access: "public",
    results: "variable",
    serving: {
      backend: "Node.js HTTP server behind a RelayMiner at http://<container>:8080. No caller auth. Reads USAspending, GLEIF, EPA ECHO, trade.gov, DHS, the DOL API and SEC EDGAR live (1-hour cache) and a private PMIC hub for identifiers and briefs, so it needs outbound HTTPS. Webhooks: HTTPS, public hosts only.",
      implementations: [`${b.service_id} >= 0.1`],
      min_disk_gb: 1,
      min_ram_gb: 1,
      healthcheck: [
        { rpc_type: "REST", request: { path: "/v1/version", method: "GET" }, expect: { json_path: "$.service", matches: `^${b.service_id}$` }, notes: "Identity probe." },
        { rpc_type: "REST", request: { path: "/v1/health", method: "GET" }, expect: { json_path: "$.status", matches: "^ok$" }, notes: "Readiness probe." },
        { rpc_type: "REST", request: { path: "/v1/supplier/profile", method: "POST", body: { supplier: "ZFN2JJXBLZT3" } }, expect: { json_path: "$.supplier.uei", matches: "^ZFN2JJXBLZT3$" }, notes: "Functional probe: a live USAspending profile." },
      ],
      notes: "Each upstream read has a 20 s timeout (USAspending, GLEIF and SEC with one retry); use a relay timeout of 30 s. Gateway operators: configure as type passthrough with rpc_types [\"rest\"].",
    },
    docs: `${REPO}/blob/main/pmic/packs/README.md`,
    updated,
  };
}

function supplierPortal(b) {
  const methods = { "GET /v1/health": "read", "GET /v1/version": "read" };
  for (const r of routesOf(b)) methods[r] = "read";
  return {
    serviceId: b.service_id,
    displayName: b.display_name,
    description: `${b.description} Results vary as public records update (1-hour cache). Not a credit, legal or investment opinion. Pay per request in USDC; no account, no API key.`,
    category: b.category,
    protocols: ["rest"],
    inputSchema: {
      type: "object",
      description: "Body for POST /v1/supplier/profile (contracts, relationships, compliance and financial-risk take the same supplier field plus a window).",
      properties: { supplier: { type: "string", description: SUPPLIER_DESC } },
      required: ["supplier"],
    },
    // One schema for every route (the portal fix of 2026-12-07): nothing required, since /v1/health has no supplier.
    // summary and score also take the briefs' text and number (portal report of 2026-12-21).
    outputSchema: (({ required, ...rest }) => ({ ...rest, properties: supplierPortalProps(rest.properties), description: `One schema for every route, so nothing is required: supplier answers carry service, supplier, resolution and as_of; /v1/health and /v1/version return their own objects. ${rest.description}` }))(SUPPLIER_OUTPUT),
    methods,
    example: { method: "POST", path: "/v1/supplier/profile", request: SUPPLIER_SAMPLE.request, responseSummary: SUPPLIER_SAMPLE.response },
    pocket: {
      network: "mainnet",
      serviceId: b.service_id,
      computeUnitsPerRelay: CU,
      supplierOperator: SUPPLIER,
      supplierEndpoint: ENDPOINT,
      owner: OWNER,
      registrationTx: REGISTRATION_TX[b.service_id] || "{{REGISTRATION_TX}}",
      healthChecks: [`GET /v1/version contains "service":"${b.service_id}"`, 'GET /v1/health contains "status":"ok"', 'POST /v1/supplier/profile {"supplier":"ZFN2JJXBLZT3"} contains "ZFN2JJXBLZT3"'],
    },
  };
}

function supplierOpenapi(b) {
  const err = { description: "Bad input or an upstream that did not answer: JSON object with error {code, message}, plus field, candidates (on supplier_not_found) and a working example body.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } };
  const ok = { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/Supplier" } } } };
  const paths = {};
  for (const [p, d] of Object.entries(SUPPLIER_BODIES)) {
    paths[p] = { post: { summary: d.summary, requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { supplier: { type: "string", description: SUPPLIER_DESC }, ...d.props }, required: ["supplier"] } } } }, responses: { 200: ok, 400: err } } };
  }
  paths["/v1/correlate"] = { post: CORRELATE_OP("supplier", (props, required) => ({ required: true, content: { "application/json": { schema: { type: "object", properties: props, required } } } }), { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/Object" } } } }, err) };
  const watch = { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/Watch" } } } };
  for (const [p, d] of Object.entries(MONITOR_BODIES)) {
    paths[p] = { post: { summary: d.summary, requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: d.props, required: d.required } } } }, responses: { 200: watch, 400: err } } };
  }
  Object.assign(paths, dossierPaths(b, (props, required = []) => ({ required: true, content: { "application/json": { schema: { type: "object", properties: props, required } } } }), () => ({ description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/Object" } } } }), err));
  paths["/v1/version"] = { get: { summary: "Service identity.", responses: { 200: { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/Object" } } } } } } };
  paths["/v1/health"] = { get: { summary: "Readiness.", responses: { 200: { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/Object" } } } } } } };
  // Batch 7.3: the pack's briefs and brief watches, from the brief-pack spec (its Watch schema renamed BriefWatch,
  // since the supplier monitor's is Watch).
  const extra = {};
  if (b.verticals.length) {
    const br = briefOpenapi(b);
    for (const [p, op] of Object.entries(br.paths)) {
      if (paths[p]) continue;
      paths[p] = JSON.parse(JSON.stringify(op).replace(/#\/components\/schemas\/Watch"/g, '#/components/schemas/BriefWatch"'));
    }
    Object.assign(extra, { BriefWatch: br.components.schemas.Watch, Brief: br.components.schemas.Brief, Attestation: br.components.schemas.Attestation });
  }
  return {
    openapi: "3.0.3",
    info: { title: b.display_name, version: b.version, description: b.description },
    servers: [{ url: ENDPOINT }],
    paths,
    components: {
      schemas: {
        ...extra,
        Object: { type: "object" },
        Error: { type: "object", properties: { error: { type: "object", properties: { code: { type: "string", description: "invalid_input, supplier_not_found, upstream_unavailable, request_not_served, not_covered (correlate), or for the monitor watch_not_found, watch_expired, monitor_full or monitor_unavailable" }, message: { type: "string" }, field: { type: "string" }, candidates: { type: "array", items: { type: "object", properties: { name: { type: "string" }, uei: { type: "string" }, level: { type: "string" }, obligations_12m_usd: { type: "number" } } } }, example: { type: "object" }, routes: { type: "array", items: { type: "string" } } } } } },
        Supplier: oas30(SUPPLIER_OUTPUT),
        Watch: { type: "object", description: "A supplier watch: watch_id, label, created_at, expires_at, active, webhook ({url, pending, last_at, last_status, last_ok, delivered, dropped} or null), alert_on, check_every_hours, latest_seq and suppliers ([{input, state: pending|scored|not_found|error, uei, name, score, band, decision, status, confidence, coverage_pct, flags, gaps, scored_at, age_hours, next_check_at}]). Create adds manage_token and webhook_secret (once); refresh adds refreshed and alerts; feed returns {events, latest_seq, more}; delete returns {deleted: true}.", properties: { watch_id: { type: "string" }, expires_at: { type: "string" }, suppliers: { type: "array", items: { type: "object" } }, events: { type: "array", items: { type: "object" } } } },
      },
    },
  };
}

// Batch 4.2 (2026-12-09): POST /v1/watch on every pack with briefs (packs/lib/watch.js): briefs ({vertical,
// entity_id?}) and, where the pack has /v1/changes, an entity's new events ({entity_id}).
const WATCH_ROUTES = ["POST /v1/watch", "POST /v1/watch/status", "POST /v1/watch/refresh", "POST /v1/watch/feed", "POST /v1/watch/renew", "POST /v1/watch/delete"];
const GW_AUTH = { watch_id: { type: "string", description: "From POST /v1/watch." }, manage_token: { type: "string", description: "From POST /v1/watch; shown once." } };
function watchBodies(b) {
  const ev = !!b.changes;
  const target = { type: "object", description: ev
    ? "{vertical, entity_id?}: a brief (entity_id when the vertical needs one); or {entity_id}: that entity's new dated events (as POST /v1/changes finds them)."
    : `{vertical${(b.entities || []).length ? ", entity_id?" : ""}}: a brief${(b.entities || []).length ? " (entity_id when the vertical needs one)" : ""}.`,
  properties: { vertical: { type: "string", enum: b.verticals.map((v) => v.id) }, ...(ev || (b.entities || []).length ? { entity_id: { type: "string" } } : {}) } };
  return {
    "/v1/watch": { summary: `Watch up to 25 targets for 30 days: each is re-checked every 6 hours, and a change is recorded in the watch's feed and POSTed to webhook_url, signed with HMAC-SHA256. A brief alerts when its score moves by alert_on.score_move points (up or down), its label changes, or a risk flag is raised or cleared (a brief whose status is not ok reports only new flags)${ev ? "; an {entity_id} target alerts on new dated events at or above alert_on.min_event_severity" : ""}. Returns watch_id, manage_token and webhook_secret once.`,
      props: { targets: { type: "array", minItems: 1, maxItems: 25, items: target }, webhook_url: { type: "string", description: "Optional https URL on port 443 of a public host; deliveries carry X-PMIC-Signature: t=<unix>,v1=<hex HMAC-SHA256 of \"<t>.<body>\">." },
        label: { type: "string", maxLength: 80 },
        alert_on: { type: "object", properties: { score_move: { type: "number", minimum: 1, maximum: 100, description: "Default 10 points." }, label_change: { type: "boolean", description: "Default true." }, flags: { type: "boolean", description: "Default true." },
          ...(ev ? { min_event_severity: { type: "string", enum: ["low", "medium", "high"], description: "Default medium." } } : {}) } } },
      required: ["targets"] },
    "/v1/watch/status": { summary: "The watch: expiry, webhook delivery state, and each target's last check (a brief's score, label, status and risk flags; an events target's count), checked_at, age_hours and next_check_at.", props: { ...GW_AUTH }, required: ["watch_id", "manage_token"] },
    "/v1/watch/refresh": { summary: "Re-check up to 5 of the watch's targets now instead of waiting for the next 6-hour check (a target checked in the last 10 minutes is not re-read). Changes found are alerted as usual.", props: { ...GW_AUTH, targets: { type: "array", maxItems: 5, items: target, description: "Which of the watch's targets; required when it has more than 5." } }, required: ["watch_id", "manage_token"] },
    "/v1/watch/feed": { summary: `The watch's events in order (watch.created, target.baseline, watch.ready, target.changed${ev ? ", target.events" : ""}, watch.expiring), for callers without a webhook. The newest 200 are kept.`, props: { ...GW_AUTH, after_seq: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 200 } }, required: ["watch_id", "manage_token"] },
    "/v1/watch/renew": { summary: "Keep the watch for another 30 days from now; optionally set, change or (null) remove webhook_url.", props: { ...GW_AUTH, webhook_url: { description: "A new https URL, or null to stop deliveries (the feed keeps working)." } }, required: ["watch_id", "manage_token"] },
    "/v1/watch/delete": { summary: "Delete the watch and its feed.", props: { ...GW_AUTH }, required: ["watch_id", "manage_token"] },
  };
}
const WATCH_SCHEMA = { type: "object", description: "A watch: watch_id, service, label, created_at, expires_at, active, webhook ({url, pending, last_at, last_status, last_ok, delivered, dropped} or null), alert_on, check_every_hours, latest_seq and targets ([{target, kind: brief|events, name, state: pending|checked|error, checked_at, age_hours, next_check_at, current (a brief: title, score, label, status, trend, confidence, risk_flags, summary, as_of) or events_seen}]). Create adds manage_token and webhook_secret (once); refresh adds refreshed and alerts; feed returns {events, latest_seq, more}; delete returns {deleted: true}.", properties: { watch_id: { type: "string" }, expires_at: { type: "string" }, targets: { type: "array", items: { type: "object" } }, events: { type: "array", items: { type: "object" } } } };

// card: the on-chain card's list. A route added since the last registration is served and documented in the OpenAPI
// and portal files, but joins the card only when the owner next re-registers it (list it here until then, e.g.
// { "<service_id>": new Set(["POST /v1/x"]) }). None pending: /v1/changes joined the public-sector card 2026-12-09.
const CARD_PENDING_ROUTES = {};
// Batch C.2 (R20): dossiers (packs/lib/dossier.js) on a pack whose bundle sets dossiers.
const DOSSIER_ROUTES = ["POST /v1/dossier/kinds", "POST /v1/dossier/plan", "POST /v1/dossier/section"];
const dossierLine = (b) => (b.dossiers && b.dossiers.length
  ? `POST /v1/dossier/plan {kind, ${[...new Set(b.dossiers.map((k) => k.input))].join("|")}}: ${b.dossiers.map((k) => `${k.id} (${1 + k.sections.length} calls)`).join(", ")} dossier: plan + 1 paid call per section; /v1/dossier/section, /kinds. `
  : "");
function dossierPaths(b, body, ok, err) {
  if (!b.dossiers || !b.dossiers.length) return {};
  const inputs = Object.fromEntries(b.dossiers.map((k) => [k.input, { type: "string", description: `For kind ${b.dossiers.filter((x) => x.input === k.input).map((x) => x.id).join(" or ")}: ${k.input_description}.` }]));
  const kinds = b.dossiers.map((k) => `${k.id} (${k.title}: ${k.sections.map((x) => x.id).join(", ")}; up to ${1 + k.sections.length} calls)`).join("; ");
  const H = b.dossiers.some((k) => k.horizon) ? { horizon: { type: "string", enum: ["7d", "30d", "90d", "365d"], description: "For dossiers with brief sections; default the pack's." } } : {};
  return {
    "/v1/dossier/kinds": { post: { summary: "The dossiers this service sells, their sections and an example plan body.", requestBody: body({}), responses: { 200: ok("Object"), 400: err } } },
    "/v1/dossier/plan": { post: { summary: `Start a dossier: resolves the subject, lists the sections it can support (with the reason for any it cannot), and says calls_required before you commit: the plan call plus one call per available section, each billed at the price of the marketplace you call through. Returns a dossier_id valid for 24 hours. Kinds: ${kinds}.`, requestBody: body({ kind: { type: "string", enum: b.dossiers.map((k) => k.id) }, ...inputs, ...H }, ["kind"]), responses: { 200: ok("Object"), 400: err } } },
    "/v1/dossier/section": { post: { summary: "One section of a planned dossier, in any order: the same answer as the route or briefs it is built from, read now (each carries as_of), with calls_used and calls_remaining. An unavailable section answers 200 with available false and the reason.", requestBody: body({ dossier_id: { type: "string", description: "From POST /v1/dossier/plan." }, section: { type: "string", enum: [...new Set(b.dossiers.flatMap((k) => k.sections.map((x) => x.id)))] } }, ["dossier_id", "section"]), responses: { 200: ok("Object"), 400: err } } },
  };
}
// The card's route notes: the watch family in one short form, to keep the card under 4 KiB.
const cardRoutes = (b) => routesOf(b, { card: true }).filter((r) => (!WATCH_ROUTES.includes(r) || r === "POST /v1/watch") && (!DOSSIER_ROUTES.includes(r) || r === DOSSIER_ROUTES[0]))
  .map((r) => (r === "POST /v1/watch" ? "POST /v1/watch{,/status,/refresh,/feed,/renew,/delete}" : r === DOSSIER_ROUTES[0] ? "POST /v1/dossier/{kinds,plan,section}" : r)).join(", ");
// Batch 5.2: POST /v1/exposure, on the pack whose own hazard brief scores the locations.
const hasExposure = (b) => !!(b.exposure && !b.exposure.vertical_from && b.verticals.some((v) => v.id === b.exposure.vertical));

function routesOf(b, { card = false } = {}) {
  if (card) return routesOf(b).filter((r) => !(CARD_PENDING_ROUTES[b.service_id] || new Set()).has(r));
  if (isSupplier(b)) return [...SUPPLIER_ROUTES, ...(b.verticals.length ? ["POST /v1/verticals", "POST /v1/brief", "POST /v1/overview", "POST /v1/signals", "POST /v1/signal", "POST /v1/explain", "POST /v1/catalog", ...WATCH_ROUTES] : []), ...(b.dossiers ? DOSSIER_ROUTES : [])];
  const r = ["POST /v1/verticals", "POST /v1/brief", "POST /v1/overview", "POST /v1/signals", "POST /v1/signal", "POST /v1/explain", "POST /v1/catalog"];
  if (b.events_scope) r.push("POST /v1/events");
  if (b.evidence_packet) r.push("POST /v1/evidence-packet");
  if (b.changes) r.push("POST /v1/changes");
  if (b.correlate) r.push("POST /v1/correlate");
  if (hasExposure(b)) r.push("POST /v1/exposure");
  if ((b.extra_routes || []).includes("inflation_adjust")) r.push("POST /v1/inflation/adjust");
  if ((b.extra_routes || []).includes("crypto_tools")) r.push("POST /v1/tools/address", "POST /v1/tools/units");
  if ((b.extra_routes || []).includes("token_risk")) r.push("POST /v1/token-risk");
  if (b.verticals.length) r.push(...WATCH_ROUTES);
  if (b.dossiers) r.push(...DOSSIER_ROUTES);
  return r;
}

// Without a live capture, an example that shows the answer's shape (types only, no invented numbers).
function shapeOnly(b) {
  const v = b.verticals[0];
  return { service: b.service_id, vertical: v.id, title: v.title, status: "ok", summary: `${v.title}: score/100 and label, with the inputs that drive it.`, drivers: [], risk_flags: [], confidence: { score: 0, label: "low" }, inputs: [], watch: [], citations: [] };
}

function example(b) {
  const v = b.verticals[0];
  return { vertical: v.id, ...(needsEntity(v) ? { entity_id: b.entities[0] } : {}) };
}

// The card description is capped at 2,048 characters on chain. Verticals are listed with their
// questions when that fits, and by id only when it does not (POST /v1/verticals has the questions).
const CARD_DESCRIPTION_MAX = 2048;

function cardDescription(b) {
  const t = CARD_TEXT[b.service_id] || {};
  const lead = t.lead || b.description;
  const note = t.attestation_note ? `${t.attestation_note} ` : "";
  const ev = b.events_scope ? ", /v1/events" : "";
  // Build 3 (2026-11-14): the evidence packet, one sentence.
  // Build 2 (2026-11-15): token control and exit risk, one sentence.
  const tr = (b.extra_routes || []).includes("token_risk") ? "POST /v1/token-risk {tokens: [{chain, address}]}: who controls an established EVM token (proxy admin, owner, Safe, timelock) and what selling $10k/$100k/$1M costs on chain; Solana and memecoins: see pump-check. " : "";
  const pk = b.evidence_packet ? "POST /v1/evidence-packet {entity_id, from?, to?, kinds?, q?}: every dated, cited regulatory event for one entity in up to 366 days, with per-source coverage and hashes. " : "";
  // Batch 4.1: change detection and correlation, one sentence.
  const ck = b.changes && b.correlate ? "POST /v1/changes {entity_id, since}: what changed; POST /v1/correlate {entity_id, window_days?}: SEC, FDA, award and score records that fell close together, ranked by how rare the pairing is across the registry (correlation, not causation). " : b.changes && b.changes.registry_companies ? "POST /v1/changes {entity_id, since}: what is new since a date, for a topic (its data and events) or any registry company (federal awards naming it). "
    : b.changes ? "POST /v1/changes {entity_id, since}: new and revised data and events for one entity since a date. " : "";
  // Batch 4.2: watches, one sentence.
  const xp = hasExposure(b) ? "POST /v1/exposure {locations}: up to 100 addresses, points or regions scored by their region's hazard brief, county losses first. " : "";
  const dk = dossierLine(b);
  const wk = b.verticals.length ? `POST /v1/watch {targets, webhook_url?}: up to 25 briefs${b.changes ? " or entities' new events" : ""} re-checked every 6 h for 30 days; a change goes to a feed and a signed webhook. ` : "";
  // Batch 5.1: public sector serves topic briefs and per-region briefs, so its entity_id is optional; the other
  // packs keep the wording already on chain.
  const ent = b.entities ? (b.entities.some((i) => REGION_ID.test(i)) && !b.verticals.every(needsEntity) ? ", entity_id?" : ", entity_id") : "";
  const text = t.compact
    ? (verts) => `${lead} POST /v1/brief {vertical${ent}}: one brief; /v1/overview: all briefs; /v1/verticals: the list. Verticals: ${verts}. Raw series: /v1/signals, /v1/signal, /v1/explain, /v1/catalog${ev}. ${pk}${ck}${xp}${wk}${dk}${tr}${note}Every response is one JSON object. Research signal, not investment advice.`
    : (verts) => `${lead} POST /v1/brief {vertical${ent}} returns one scored brief; POST /v1/overview returns every brief at once; POST /v1/verticals lists them. Verticals: ${verts}. Raw scored series: /v1/signals, /v1/signal, /v1/explain, /v1/catalog${ev}. ${pk}${ck}${xp}${wk}${dk}${tr}${note}Every response is a single JSON object. Research signal, not investment advice.`;
  // A vertical marked card_pending is served, in the OpenAPI and on the portal, but left off the on-chain card
  // until the owner next re-registers it (Batch 2.1, 2026-12-06: no card change without a registration).
  const vs = b.verticals.filter((v) => !v.card_pending);
  const long = text(vs.map((v) => `${v.id} (${(t.questions || {})[v.id] || v.question})`).join("; "));
  if (long.length <= CARD_DESCRIPTION_MAX) return long;
  const short = text(vs.map((v) => v.id).join(", "));
  if (short.length > CARD_DESCRIPTION_MAX) throw new Error(`${b.service_id}: card description is ${short.length} characters, over ${CARD_DESCRIPTION_MAX}`);
  return short;
}

// `updated` is passed in: the existing card's date when nothing else changed.
function card(b, updated = new Date().toISOString().slice(0, 10)) {
  if (isSupplier(b)) return supplierCard(b, updated);
  return {
    schema: "pocket-service-card/v1",
    description: cardDescription(b),
    rpc_types: [{ type: "REST", intent: "expected", backend_hint: `${b.service_id}-backend on :8080; mount at /`, notes: `${cardRoutes(b)}; GET /v1/version, /v1/health. JSON body only. Bad input returns 400 + JSON.` }],
    apis: [`${b.service_id}-briefs`],
    specs: [
      { kind: "openapi", api: `${b.service_id}-briefs`, url: `${RAW}/ops/${b.service_id}/openapi.json` },
    ],
    access: "public",
    results: "variable",
    serving: {
      backend: "Node.js HTTP server (zero npm dependencies) behind a RelayMiner at http://<container>:8080. No caller auth. Answers come from a private hub refreshed by a scheduled collector of official public data; 5-minute cache.",
      implementations: [`${b.service_id} >= 0.1`],
      min_disk_gb: 1,
      min_ram_gb: 1,
      healthcheck: [
        { rpc_type: "REST", request: { path: "/v1/version", method: "GET" }, expect: { json_path: "$.service", matches: `^${b.service_id}$` }, notes: "Identity probe." },
        { rpc_type: "REST", request: { path: "/v1/health", method: "GET" }, expect: { json_path: "$.status", matches: "^ok$" }, notes: "Readiness probe." },
        { rpc_type: "REST", request: { path: "/v1/verticals", method: "POST", body: {} }, expect: { json_path: "$.service", matches: `^${b.service_id}$` }, notes: "Functional probe." },
      ],
      notes: "Gateway operators: configure as type passthrough with rpc_types [\"rest\"].",
    },
    docs: `${REPO}/blob/main/pmic/packs/README.md`,
    updated,
  };
}

function portal(b) {
  if (isSupplier(b)) return supplierPortal(b);
  const methods = { "GET /v1/health": "read", "GET /v1/version": "read" };
  for (const r of routesOf(b)) methods[r] = "read";
  return {
    serviceId: b.service_id,
    displayName: b.display_name,
    description: `${b.description} POST /v1/brief with a small JSON body for one scored, cited brief; POST /v1/overview for all of them at once. Results vary as public data updates (5-minute cache). Research signal, not investment advice. Pay per request in USDC; no account, no API key.`,
    category: b.category,
    protocols: ["rest"],
    inputSchema: {
      type: "object",
      description: "Body for POST /v1/brief (other routes take similar small bodies).",
      properties: {
        vertical: { type: "string", enum: b.verticals.map((v) => v.id), description: "Which brief. POST /v1/verticals describes each." },
        ...(b.entities ? { entity_id: { type: "string", description: `${entityDesc(b.entities)} Required for ${b.verticals.filter(needsEntity).map((v) => v.id).join(", ")}.` } } : {}),
        horizon: { type: "string", enum: ["7d", "30d", "90d", "365d"], description: `Comparison window; default ${b.default_horizon}.` },
      },
      required: ["vertical"],
    },
    outputSchema: {
      ...portalOutput(briefFor(b)),
      description: "One schema for every route, so nothing is required: POST /v1/brief answers carry service, vertical, status and summary; other routes (overview, verticals, signals, catalog, health, version) return their own JSON objects (see the openapi spec). score, label and trend_basis are null on insufficient_data briefs; entity is an object on company briefs. Errors return {error: {code, message}} with HTTP 4xx.",
    },
    methods,
    example: { method: "POST", path: "/v1/brief", request: SAMPLES[b.service_id] ? SAMPLES[b.service_id].request : example(b), responseSummary: SAMPLES[b.service_id] ? SAMPLES[b.service_id].response : shapeOnly(b) },
    pocket: {
      network: "mainnet",
      serviceId: b.service_id,
      computeUnitsPerRelay: CU,
      supplierOperator: SUPPLIER,
      supplierEndpoint: ENDPOINT,
      owner: OWNER,
      registrationTx: REGISTRATION_TX[b.service_id] || "{{REGISTRATION_TX}}",
      healthChecks: [`GET /v1/version contains "service":"${b.service_id}"`, 'GET /v1/health contains "status":"ok"', `POST /v1/verticals {} contains "service":"${b.service_id}"`],
    },
  };
}

// The third probe: POST /v1/verticals on brief packs, a live profile on the supplier pack.
const probe = (b) => (isSupplier(b)
  ? { name: "supplier-profile", path: "/v1/supplier/profile", body: '{"supplier":"ZFN2JJXBLZT3"}', contains: '"ZFN2JJXBLZT3"', timeout: "30s" }
  : { name: "verticals", path: "/v1/verticals", body: "{}", contains: `"service":"${b.service_id}"`, timeout: "5s" });

function sage(b) {
  const pr = probe(b);
  return `# SAGE gateway configuration for ${b.service_id}. Send to the Pocket partner channel /
# portal@pokt.foundation. Gateways do NOT read the service card; without this entry SAGE refuses
# REST requests for the service and it is not discoverable on agent.pocket.network.
gateway_config:
  services:
    - id: ${b.service_id}
      type: passthrough
      rpc_types: ["rest"]
      timeout_config:
        relay_timeout: ${isSupplier(b) ? "30s        # live USAspending and GLEIF reads behind a 1-hour cache" : "15s        # relay path is a hub read behind a 5-minute cache"}
  active_health_checks:
    local:
      - service_id: ${b.service_id}
        enabled: true
        checks:
          - name: version
            type: rest
            method: GET
            path: /v1/version
            expected_status_code: 200
            reputation_signal: critical_error
            timeout: 5s
          - name: health
            type: rest
            method: GET
            path: /v1/health
            expected_status_code: 200
            reputation_signal: major_error
            timeout: 5s
          - name: ${pr.name}
            type: rest
            method: POST
            path: ${pr.path}
            body: '${pr.body}'
            expected_status_code: 200
            expected_response_contains: '${pr.contains}'
            reputation_signal: major_error
            timeout: ${pr.timeout}
        # No sync_check / sync_allowance: not a blockchain service.
`;
}

// OpenAPI 3.0.3 has no type lists. A field that can be null (["integer", "null"]) carries no type
// there, never "nullable": plain JSON Schema validators ignore "nullable" and then refuse the null
// (PNF's gateway refused insufficient_data briefs for it on 2026-10-06). The portal descriptor keeps
// the plain JSON Schema type lists (what PNF validates against).
function oas30(schema) {
  if (Array.isArray(schema)) return schema.map(oas30);
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) out[k] = k === "type" ? v : oas30(v);
  if (Array.isArray(schema.type)) {
    const types = schema.type.filter((t) => t !== "null");
    if (schema.type.includes("null") || types.length !== 1) delete out.type;
    else out.type = types[0];
  }
  // An enum that allows null can't be expressed without a type list either.
  if (Array.isArray(schema.enum) && schema.enum.includes(null)) delete out.enum;
  return out;
}

function openapi(b) {
  return isSupplier(b) ? supplierOpenapi(b) : briefOpenapi(b);
}

function briefOpenapi(b) {
  const err = { description: "Bad input: JSON object with error {code, message}, plus hints where known: field, valid values, a sample of real ids, and a working example body.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } };
  const ok = (ref) => ({ description: "OK", content: { "application/json": { schema: { $ref: `#/components/schemas/${ref}` } } } });
  const body = (props, required = []) => ({ required: true, content: { "application/json": { schema: { type: "object", properties: props, required } } } });
  const H = { type: "string", enum: ["7d", "30d", "90d", "365d"] };
  const E = b.entities ? { entity_id: { type: "string", description: entityDesc(b.entities) } } : {};
  const paths = {
    "/v1/verticals": { post: { summary: "List the verticals this service sells.", requestBody: body({}), responses: { 200: ok("Object"), 400: err } } },
    "/v1/brief": { post: { summary: "One scored brief.", requestBody: body({ vertical: { type: "string", enum: b.verticals.map((v) => v.id) }, ...E, horizon: H, ...(b.verticals.some((v) => v.kind === "country_table") ? { countries: { type: "array", items: { type: "string" } } } : {}) }, ["vertical"]), responses: { 200: ok("Brief"), 400: err } } },
    "/v1/overview": { post: { summary: b.entities && b.verticals.every(needsEntity) ? "Every brief for one company." : "Every brief at once, compact.", requestBody: body({ ...E, horizon: H }), responses: { 200: ok("Object"), 400: err } } },
    "/v1/signals": { post: { summary: "Ranked scored series inside this service's scope.", requestBody: body({ source_id: { type: "string", enum: b.hub_scope.map((f) => f.source_id) }, horizon: H, sort: { type: "string", enum: ["composite", "change", "abs_change", "confidence", "deviation"] }, direction: { type: "string", enum: ["asc", "desc"] }, min_confidence: { type: "integer" }, limit: { type: "integer", minimum: 1, maximum: 200 } }), responses: { 200: ok("Object"), 400: err } } },
    "/v1/signal": { post: { summary: "One scored series.", requestBody: body({ series_id: { type: "string" } }, ["series_id"]), responses: { 200: ok("Object"), 400: err } } },
    "/v1/explain": { post: { summary: "Why a series moved over the horizon.", requestBody: body({ series_id: { type: "string" }, horizon: H }, ["series_id"]), responses: { 200: ok("Object"), 400: err } } },
    "/v1/catalog": { post: { summary: "Series this service covers.", requestBody: body({ entity_id: { type: "string" }, q: { type: "string" } }), responses: { 200: ok("Object"), 400: err } } },
    "/v1/version": { get: { summary: "Service identity.", responses: { 200: ok("Object") } } },
    "/v1/health": { get: { summary: "Readiness.", responses: { 200: ok("Object") } } },
  };
  if (b.events_scope) paths["/v1/events"] = { post: { summary: "Dated events with source links. Only entity_id, event_type, severity, since and limit are accepted (any other field is a 400). Every answer carries `searched`: the filters applied and, per source, events returned and whether the source is current (checked_ok, empty, stale or failed).", requestBody: body({ ...E, event_type: { type: "string" }, severity: { type: "string", enum: ["low", "medium", "high"] }, since: { type: "string", format: "date" }, limit: { type: "integer" } }), responses: { 200: ok("Object"), 400: err } } };
  if (b.evidence_packet) {
    const P = b.evidence_packet;
    paths["/v1/evidence-packet"] = { post: {
      summary: "Every dated, cited regulatory event for one entity in a window of up to 366 days, newest first, with per-source coverage (checked_ok, empty, stale, failed), an evidence_hash per item and a packet_hash. Titles and the source's own field values only.",
      requestBody: body({ entity_id: { type: "string", description: entityDesc(P.entities) }, from: { type: "string", format: "date", description: "Default: 365 days before 'to'." }, to: { type: "string", format: "date", description: "Default: today (UTC)." }, kinds: { type: "array", items: { type: "string" }, maxItems: 10, description: "Event kinds to keep, e.g. drug_recall; every packet lists kinds_found." }, q: { type: "string", maxLength: 80, description: "Word or phrase matched in titles and fields." }, max_items: { type: "integer", minimum: 1, maximum: 50 }, cursor: { type: "string", description: "next_cursor of the previous page." } }, ["entity_id"]),
      responses: { 200: ok("Object"), 400: err },
    } };
  }
  if (b.changes) {
    const CH = b.changes;
    const ents = [...new Set([...(b.entities || []), ...(CH.entities || [])])];
    paths["/v1/changes"] = { post: {
      summary: `What changed about one entity since a date, each line from a row the hub holds: series that got a new period (newest value against the value before the window, and how many periods arrived), values the source revised, dated events in the window (reported_late when older than 'since' but new to the hub)${CH.awards || (CH.registry_companies && CH.registry_companies.awards) ? ", federal contract awards and award notices naming the company (matched on UEI or exact name)" : ""}${CH.answers !== false ? ", and service answers about the entity that changed (which fields, old and new values)" : ""}. summary.changed is false when nothing did. Window up to 400 days; each section up to 'limit' lines.`,
      requestBody: body({ entity_id: { type: "string", description: `${entityDesc(ents)}${CH.registry_companies ? " Or any company the registry knows (LEI, CIK, ticker or name): its federal awards." : ""}` }, since: { type: "string", description: "Date (YYYY-MM-DD), time (RFC 3339), or 7d, 30d, 90d or 365d back from now." }, until: { type: "string", description: "Default: now." }, limit: { type: "integer", minimum: 1, maximum: 500, description: "Lines per section; default 100." } }, ["entity_id", "since"]),
      responses: { 200: ok("Object"), 400: err },
    } };
  }
  if (hasExposure(b)) {
    const loc = { type: "object", description: "Exactly one of: address (with country when ambiguous), lat and lon, or region.", properties: {
      id: { type: "string", maxLength: 64, description: "Your own label, echoed back." },
      address: { type: "string", maxLength: 200, description: "A US or Canadian street address, or a Canadian postal code. Geocoded by the US Census Geocoder or Natural Resources Canada; with no street match, a state or province named in it still places it (precision region)." },
      country: { type: "string", enum: ["US", "CA"], description: "Only with address." },
      lat: { type: "number", minimum: -90, maximum: 90 }, lon: { type: "number", minimum: -180, maximum: 180 },
      region: { type: "string", description: "us-<postal code> (us-tx), ca-<code> (ca-bc), or a state or province name." },
      value: { type: "number", minimum: 0, description: "Insured or replacement value; give it for every location or none." },
    } };
    paths["/v1/exposure"] = { post: {
      summary: "Hazard and loss exposure for one location or a portfolio of up to 100. Each location is placed in its US state or territory (and county) or Canadian province or territory, and scored with that region's hazard-exposure brief (0-100 against the region's own history; 50 is ordinary, lower is more hazard and loss activity). Its evidence is the region's dated, cited loss events in the horizon, its own county's first. A portfolio adds a value-weighted score (equal weights without values), the most exposed locations and a breakdown by region. A location that cannot be placed is reported as unresolved or unavailable, never failing the call. Research signal, not an insurance rating.",
      requestBody: body({ location: loc, locations: { type: "array", minItems: 1, maxItems: 100, items: loc }, horizon: { ...H, description: "Default 365d: a year of dated losses." } }),
      responses: { 200: ok("Object"), 400: err },
    } };
  }
  if (b.correlate) paths["/v1/correlate"] = { post: CORRELATE_OP(b.correlate.input || "entity_id", body, ok("Object"), err) };
  for (const [p, d] of Object.entries(watchBodies(b))) paths[p] = { post: { summary: d.summary, requestBody: body(d.props, d.required), responses: { 200: ok("Watch"), 400: err } } };
  if ((b.extra_routes || []).includes("crypto_tools")) {
    paths["/v1/tools/address"] = { post: { summary: "Check an address: EVM (EIP-55 checksum), Pocket/Cosmos/Bitcoin bech32, Bitcoin and Tron base58check, Solana. No network calls.", requestBody: body({ address: { type: "string" } }, ["address"]), responses: { 200: ok("Object"), 400: err } } };
    paths["/v1/tools/units"] = { post: { summary: "Convert units of one asset exactly (wei/gwei/eth, sat/btc, lamport/sol, upokt/pokt, sun/trx), or any token with 'decimals' between 'raw' and 'token'.", requestBody: body({ amount: { type: "string" }, from: { type: "string" }, to: { type: "string" }, decimals: { type: "integer" } }, ["amount", "from", "to"]), responses: { 200: ok("Object"), 400: err } } };
  }
  if ((b.extra_routes || []).includes("token_risk")) {
    paths["/v1/token-risk"] = { post: {
      summary: "Token control and exit risk for 1-10 established EVM tokens (Ethereum, Arbitrum, Base, Optimism, Polygon), from a 12-hourly on-chain snapshot: upgradeability and who holds the proxy admin, owner()/admin() (EOA, Safe threshold, timelock delay, governor), privileged functions in the verified ABI, supply change, Ethereum holder concentration, sale proceeds at $10k/$100k/$1M (Uniswap v3, Curve), stablecoin peg. Verdict low | elevated | high | unknown with flags, confidence and gaps. Uncovered tokens are queued for the next run; Solana and other chains are out_of_scope (see pump-check). Not financial advice.",
      requestBody: body({ tokens: { type: "array", minItems: 1, maxItems: 10, items: { type: "object", properties: { chain: { type: "string", description: "ethereum, arbitrum, base, optimism or polygon (aliases eth, arb, op, matic)" }, address: { type: "string", description: "token contract, 0x..." } }, required: ["chain", "address"] } } }, ["tokens"]),
      responses: { 200: ok("Object"), 400: err },
    } };
  }
  Object.assign(paths, dossierPaths(b, body, ok, err));
  if ((b.extra_routes || []).includes("inflation_adjust")) paths["/v1/inflation/adjust"] = { post: { summary: "What an amount is worth in another month, by US CPI (months the hub holds).", requestBody: body({ amount: { type: "number" }, from: { type: "string", pattern: "^\\d{4}-\\d{2}$" }, to: { type: "string", pattern: "^\\d{4}-\\d{2}$" } }, ["amount", "from"]), responses: { 200: ok("Object"), 400: err } } };
  return {
    openapi: "3.0.3",
    info: { title: b.display_name, version: b.version, description: b.description },
    servers: [{ url: ENDPOINT }],
    paths,
    components: {
      schemas: {
        Object: { type: "object" },
        Error: { type: "object", properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" }, field: { type: "string", description: "The input field that needs fixing." }, valid: { type: "array", items: { type: "string" }, description: "The accepted values for that field." }, valid_sample: { type: "array", items: { type: "string" }, description: "Some real series ids (all of them: POST /v1/catalog)." }, valid_count: { type: "integer" }, valid_units: { type: "array", items: { type: "string" } }, valid_range: { type: "array", items: { type: "integer" } }, see: { type: "string", description: "The route that lists the accepted values." }, example: { type: "object", description: "A request body that works on this route, as sent." }, routes: { type: "array", items: { type: "string" }, description: "On a 404: the routes this service answers." } } } } },
        Watch: WATCH_SCHEMA,
        Brief: (() => { const br = oas30(briefFor(b)); br.properties.attestation = { $ref: "#/components/schemas/Attestation" }; return br; })(),
        Attestation: ATTESTATION_OAS,
      },
    },
  };
}

function healthEntry(b) {
  const pr = probe(b);
  return `- service_id: ${b.service_id}
  # ${b.display_name}: an agentic REST service (not a blockchain), so no sync_check or
  # sync_allowance. Identity, readiness and one functional check, matching the service card.
  check_interval: 30s
  enabled: true
  checks:
    - name: version
      type: rest
      method: GET
      path: /v1/version
      expected_status_code: 200
      expected_response_contains: '"${b.service_id}"'
      timeout: 5s
      reputation_signal: critical_error
    - name: health
      type: rest
      method: GET
      path: /v1/health
      expected_status_code: 200
      expected_response_contains: '"status":"ok"'
      timeout: 5s
      reputation_signal: major_error
    - name: ${pr.name}
      type: rest
      method: POST
      path: ${pr.path}
      body: '${pr.body}'
      expected_status_code: 200
      expected_response_contains: '${pr.contains}'
      timeout: ${pr.timeout}
      reputation_signal: major_error
`;
}

const entries = [];
for (const f of fs.readdirSync(path.join(ROOT, "bundles")).filter((x) => x.endsWith(".json")).sort()) {
  const b = JSON.parse(fs.readFileSync(path.join(ROOT, "bundles", f), "utf8"));
  entries.push(healthEntry(b));
  const dir = path.join(OUT, b.service_id);
  fs.mkdirSync(dir, { recursive: true });
  const cardFile = path.join(dir, "card.json");
  const prevFile = path.join(ROOT, "ops", b.service_id, "card.json");
  const prev = fs.existsSync(prevFile) ? JSON.parse(fs.readFileSync(prevFile, "utf8")) : null;
  const same = Boolean(prev) && JSON.stringify(card(b, prev.updated)) === JSON.stringify(prev);
  const c = card(b, same ? prev.updated : undefined);
  fs.writeFileSync(cardFile, ((CARD_TEXT[b.service_id] || {}).minified ? JSON.stringify(c) : JSON.stringify(c, null, 2)) + "\n");
  fs.writeFileSync(path.join(dir, "portal-descriptor.json"), JSON.stringify(portal(b), null, 2) + "\n");
  fs.writeFileSync(path.join(dir, "sage-service.yaml"), sage(b));
  fs.writeFileSync(path.join(dir, "openapi.json"), JSON.stringify(openapi(b), null, 2) + "\n");
  console.log(JSON.stringify({ service_id: b.service_id, card_bytes: fs.statSync(cardFile).size, card_changed: !same, routes: routesOf(b).length }));
}
fs.writeFileSync(path.join(OUT, "pocket-health-checks-entry.yaml"), entries.join(""));
