// Batch 3.3 (2026-12-08): POST /v1/supplier/score (packs/lib/supplier-score.js): the score rule, its coverage and
// decision, the v3 evidence packet and the SourceProof connection, against fakes shaped like the live sources.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const Sc = require("../packs/lib/supplier-score");

const NOW = Date.parse("2026-12-08T12:00:00Z");
const REC = { id: "acme-P", uei: "ACMEDEF12345", name: "ACME DEFENSE SYSTEMS INC", recipient_level: "P", amount: 2e9 };
const usa = async (method, p, body) => {
  if (p === "/api/v2/recipient/") return { results: body.keyword === REC.uei || REC.name.includes(body.keyword.toUpperCase()) ? [REC] : [] };
  if (p === `/api/v2/recipient/${REC.id}/?year=latest`) return { name: REC.name, uei: REC.uei, recipient_level: "P", total_transaction_amount: 1.5e9 };
  throw new Error(`unexpected ${method} ${p}`);
};
const hubResolve = async () => ({ entity_id: "acme", matched_on: "entity_id", entity: { name: "Acme Defense Systems, Inc.", names: ["Acme Defense Systems, Inc."], identifiers: { uei: REC.uei, cik: "1234567" } } });
const CSL = (extra = []) => ({ loaded_at: "2026-12-08T00:00:00.000Z", sources: ["Specially Designated Nationals (SDN) - Treasury Department"],
  results: [{ source: "Specially Designated Nationals (SDN) - Treasury Department", name: "Globex Trading LLC", alt_names: [], id: "sdn3" }, ...extra] });
const fac = (name, o) => ({ FacName: name, RegistryID: o.id, FacCity: "TOWN", FacState: "VA", FacSNCFlg: o.snc ? "Y" : "N", FacComplianceStatus: o.status, FacQtrsWithNC: "4",
  FacInspectionCount: "2", FacDateLastInspection: "03/04/2025", FacFormalActionCount: "1", FacTotalPenalties: o.pen || "$0", FacDateLastPenalty: o.penDate || null });
const echo = async (p) => {
  if (p.includes("get_facilities")) return { Results: { QueryID: "77", QueryRows: "2" } };
  if (p.includes("get_qid")) return { Results: { Facilities: [
    fac("ACME DEFENSE SYSTEMS - PLANT 2", { id: "110001", snc: true, status: "Significant Violation", pen: "$120,000", penDate: "05/29/2026" }),
    fac("ACME DEFENSE SYSTEMS INC", { id: "110002", status: "No Violation Identified" }),
  ] } };
  throw new Error(`unexpected echo ${p}`);
};
const dol = async (endpoint) => {
  if (endpoint === "osha/inspection") return { data: [{ activity_nr: 1001, estab_name: "ACME DEFENSE SYSTEMS INC", site_city: "TOWN", site_state: "VA", open_date: "2025-03-01", insp_type: "B" }] };
  if (endpoint === "osha/violation") return { data: [{ activity_nr: 1001, viol_type: "S", current_penalty: "15000" }] };
  throw new Error(`unexpected dol ${endpoint}`);
};
const usd = (...rows) => ({ units: { USD: rows } });
const fy = (y, val) => ({ val, fy: y, fp: "FY", form: "10-K", frame: `CY${y}`, start: `${y}-01-01`, end: `${y}-12-31` });
const FACTS = { facts: { "us-gaap": { Revenues: usd(fy(2025, 1e9), fy(2024, 1.0e9)), NetIncomeLoss: usd(fy(2025, 5e7)) } } };
const SUB = { name: "ACME DEFENSE SYSTEMS INC", filings: { recent: { form: ["8-K"], filingDate: ["2026-02-20"], accessionNumber: ["0001-26-7"], primaryDocument: ["t.htm"], items: ["4.01"] } } };
const sec = async (url) => {
  if (url.includes("companyfacts/")) return FACTS;
  if (url.includes("submissions/")) return SUB;
  if (url.startsWith("https://efts.sec.gov/")) return { hits: { hits: [] } };
  throw new Error(`unexpected sec ${url}`);
};
const deps = (over = {}) => ({ usa, gleif: async () => ({ ok: false, status: 404 }), hubResolve, csl: async () => CSL(), echo, dol, sec, secText: async () => null, secTickers: async () => ({}),
  now: NOW, service: "pmic-supplier-signals", version: "0.3.0", ...over });

// Hand-built compliance and financial answers for the pure rule.
const comp = (o = {}) => ({ sanctions: { status: o.sanctions || "no_match" }, epa: { status: o.epa || "ok" }, osha: { status: o.osha || "ok" }, summary: { flags: o.flags || [] } });
const fin = (o = {}) => ({ sec_filer: { status: o.sec || "ok" }, summary: { flags: o.flags || [] } });

test("score rule: points per flag by severity, each side capped at 50, bands", () => {
  const lockheedLike = Sc.scoreOf(comp({ flags: [{ severity: "warn", source: "epa" }, { severity: "watch", source: "epa" }, { severity: "watch", source: "epa" }, { severity: "watch", source: "osha" }] }),
    fin({ flags: [{ severity: "info", source: "usaspending" }] }));
  assert.deepEqual([lockheedLike.value, lockheedLike.band, lockheedLike.status, lockheedLike.confidence, lockheedLike.coverage_pct], [70, "moderate", "ok", "high", 100]);
  assert.equal(Sc.decisionOf(lockheedLike), "warn");
  const capped = Sc.scoreOf(comp({ flags: Array(5).fill({ severity: "warn", source: "osha" }) }), fin({ flags: [{ severity: "severe", source: "sec" }, { severity: "warn", source: "sec" }] }));
  assert.deepEqual(capped.deductions, { compliance: 50, financial: 50 });
  assert.deepEqual([capped.value, capped.band], [0, "high"]);
  assert.equal(Sc.decisionOf(capped), "fail");
  const clean = Sc.scoreOf(comp(), fin());
  assert.deepEqual([clean.value, clean.band, Sc.decisionOf(clean)], [100, "low", "pass"]);
});

test("score rule: an exact screening match caps at 20; a partial one is never a pass", () => {
  const hit = Sc.scoreOf(comp({ sanctions: "match", flags: [{ severity: "severe", source: "sanctions" }] }), fin());
  assert.deepEqual([hit.value, hit.band, Sc.decisionOf(hit)], [20, "high", "fail"]);
  const partial = Sc.scoreOf(comp({ sanctions: "possible_match", flags: [{ severity: "watch", source: "sanctions" }] }), fin());
  assert.deepEqual([partial.value, partial.band, Sc.decisionOf(partial)], [95, "low", "warn"]);
});

test("score rule: unread record sets lower confidence; without the screening list there is no score", () => {
  const privateCo = Sc.scoreOf(comp(), fin({ sec: "not_a_filer" }));
  assert.deepEqual([privateCo.value, privateCo.status, privateCo.confidence, privateCo.coverage_pct], [100, "ok", "medium", 75]);
  const thin = Sc.scoreOf(comp({ osha: "not_checked" }), fin({ sec: "not_a_filer" }));
  assert.deepEqual([thin.status, thin.confidence], ["provisional", "low"]);
  const outage = Sc.scoreOf(comp({ osha: "unavailable" }), fin());
  assert.deepEqual([outage.value, outage.status, outage.cov.failed], [100, "provisional", ["osha"]], "a source outage never reads as a clean, final score");
  const noList = Sc.scoreOf(comp({ sanctions: "unavailable" }), fin());
  assert.deepEqual([noList.value, noList.band, noList.status, Sc.decisionOf(noList)], [null, null, "insufficient_data", "unknown"]);
});

test("score route: the evidence packet is envelope v3 and each finding cites the records behind its flag", async () => {
  const { out, entityId } = await Sc.score({ supplier: "acme" }, deps());
  assert.equal(entityId, "acme");
  // EPA significant violator (warn 15), the same site's current violation (watch 5), penalized in window (watch 5),
  // OSHA serious (watch 5), auditor change (watch 5).
  assert.equal(out.score.value, 65);
  assert.equal(out.score.band, "moderate");
  assert.deepEqual(out.components.compliance.deduction, 30);
  assert.deepEqual(out.components.financial.deduction, 5);
  const v = out.verified;
  assert.equal(v.schema, "pocket-agentic-envelope/3");
  assert.equal(v.route, "/v1/supplier/score");
  assert.equal(v.subject.id, "company:sec-cik:0001234567");
  assert.equal(v.assessment.score, 65);
  assert.equal(v.assessment.decision, "warn");
  assert.deepEqual(v.method, { id: "pmic-supplier-score", version: "1" });
  const byRef = new Map(v.evidence.map((e) => [e.source_ref, e]));
  for (const r of ["csl", "echo:110001", "osha:1001", "sec:companyfacts:0001234567", `usaspending:${REC.uei}`]) assert.ok(byRef.has(r), r);
  assert.equal(byRef.get("echo:110001").authority_type, "regulator");
  assert.equal(byRef.get("sec:companyfacts:0001234567").authority_type, "issuer_disclosure");
  const sv = v.findings.find((f) => /significant violators/.test(f.statement));
  assert.deepEqual([sv.materiality, sv.evidence_refs], ["high", ["echo:110001"]]);
  const osha = v.findings.find((f) => /serious OSHA/.test(f.statement));
  assert.deepEqual(osha.evidence_refs, ["osha:1001"]);
  const auditor = v.findings.find((f) => /item 4\.01/.test(f.statement));
  assert.equal(auditor.evidence_refs[0], "sec:filing:https://www.sec.gov/Archives/edgar/data/1234567/0001267/t.htm");
  assert.ok(v.findings.some((f) => f.finding_id === "sanctions:no_match"));
  assert.equal(v.findings[0].finding_id, "score");
  assert.equal(out.sourceproof.status, "not_requested");
  assert.ok(out.sourceproof.requests.some((r) => r.source_ref === "echo:110001" && r.request.sources[0] === "https://echo.epa.gov/detailed-facility-report?fid=110001"));
  assert.match(out.evidence_hash, /^[0-9a-f]{64}$/);
});

test("score route: verify: true sends up to 3 findings to SourceProof and grades their evidence", async () => {
  const calls = [];
  const sourceproof = async (body) => {
    calls.push(body);
    return /110001/.test(body.sources[0]) ? { verdict: "supported", confidence: 0.8 } : { verdict: "unsupported", confidence: 0.2 };
  };
  const { out } = await Sc.score({ supplier: "acme", verify: true }, deps({ sourceproof }));
  assert.equal(out.sourceproof.status, "checked");
  assert.ok(calls.length >= 1 && calls.length <= 3);
  const ev = new Map(out.verified.evidence.map((e) => [e.source_ref, e]));
  assert.equal(ev.get("echo:110001").verification_status, "valid");
  assert.equal(out.verified.findings.find((f) => /significant violators/.test(f.statement)).verification_status, "verified");
  const off = (await Sc.score({ supplier: "acme", verify: true }, deps())).out;
  assert.equal(off.sourceproof.status, "not_configured");
  await assert.rejects(() => Sc.score({ supplier: "acme", verify: "yes" }, deps()), /verify/);
});

test("score route: an exact screening-list match caps the score and escalates", async () => {
  const hit = { source: "Specially Designated Nationals (SDN) - Treasury Department", name: "Acme Defense Systems Inc", alt_names: [], programs: ["RUSSIA-EO14024"], source_list_url: "https://sanctionssearch.ofac.treas.gov/", id: "sdn9" };
  const { out } = await Sc.score({ supplier: "acme" }, deps({ csl: async () => CSL([hit]) }));
  assert.equal(out.score.value, 20);
  assert.equal(out.score.decision, "fail");
  assert.equal(out.components.sanctions_cap, 20);
  assert.equal(out.verified.recommended_action.code, "escalate");
  const f = out.verified.findings.find((x) => /exact name match/.test(x.statement));
  assert.deepEqual(f.evidence_refs, ["csl", "csl:sdn9"]);
});

test("SourceProof 0.2.0: a primary-page contradiction marks the evidence invalid and keeps the reason (Batch 4.3)", async () => {
  const c = { kind: "value_mismatch", claim_value: "1234567", source_value: "7654321", quote: "Inspection 7654321 at ACME" };
  const g = Sc.gradeOf({ verdict: "contradicted", confidence: 0.9, verdict_basis: "primary", primary_sources: 1,
    evidence: [{ url: "https://www.osha.gov/x", verdict: "contradicts", source_tier: 1, authority: "government or regulator", contradiction: c }] });
  assert.equal(g.status, "invalid");
  assert.equal(g.source_tier, 1);
  assert.equal(g.contradiction.kind, "value_mismatch");
  assert.match(g.reason, /1234567.*7654321/);
  const weak = Sc.gradeOf({ verdict: "contradicted", confidence: 0.6, verdict_basis: "other", evidence: [{ verdict: "contradicts", source_tier: 3, contradiction: c }] });
  assert.equal(weak.status, null, "a contradiction from a non-primary page is not applied");
  assert.match(weak.reason, /not applied/);
  assert.equal(Sc.gradeOf({ verdict: "supported", confidence: 0.9, verdict_basis: "primary", evidence: [{ verdict: "supports", source_tier: 1 }] }).status, "valid");
  const old = Sc.gradeOf({ verdict: "contradicted", confidence: 0.8, evidence: [{ verdict: "contradicts" }] });
  assert.equal(old.status, "invalid", "0.1.x answers keep the plain mapping");
  assert.equal(old.verdict_basis, undefined);
});

test("score route: SourceProof 0.2.0 answers switch the method text and carry the contradiction (Batch 4.3)", async () => {
  const sourceproof = async (body) => (/110001/.test(body.sources[0])
    ? { verdict: "contradicted", confidence: 0.9, verdict_basis: "primary", evidence: [{ verdict: "contradicts", source_tier: 1, contradiction: { kind: "status_mismatch", claim_value: "in compliance", source_value: "violation", quote: "q" } }] }
    : { verdict: "insufficient_evidence", confidence: 0.05, verdict_basis: "other", evidence: [] });
  const { out } = await Sc.score({ supplier: "acme", verify: true }, deps({ sourceproof }));
  assert.match(out.sourceproof.method, /tier-1/);
  const r = out.sourceproof.results.find((x) => x.source_ref === "echo:110001");
  assert.equal(r.status, "invalid");
  assert.equal(r.contradiction.kind, "status_mismatch");
  assert.equal(out.verified.evidence.find((e) => e.source_ref === "echo:110001").verification_status, "invalid");
});
