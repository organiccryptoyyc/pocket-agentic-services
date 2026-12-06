// node --test docs/envelope/validate.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validate } from "./validate.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(readFileSync(join(here, "pocket-agentic-envelope-v1.schema.json"), "utf8"));
const examples = readdirSync(join(here, "examples")).filter((f) => f.endsWith(".json"));
const load = (f) => JSON.parse(readFileSync(join(here, "examples", f), "utf8"));
const base = () => load("treasury-capital-score.score.json");

test("every example validates", () => {
  assert.ok(examples.length >= 5);
  for (const f of examples) assert.deepEqual(validate(schema, load(f)), [], f);
});

test("examples cover every subject kind used in rollout phase 1-2", () => {
  const kinds = new Set(examples.map((f) => load(f).subject.kind));
  for (const k of ["protocol", "company", "brand", "domain", "topic"]) assert.ok(kinds.has(k), k);
});

const rejects = {
  "unknown top-level field": (e) => { e.extra = 1; },
  "missing subject": (e) => { delete e.subject; },
  "bad subject id": (e) => { e.subject.id = "Aave"; },
  "unknown subject kind": (e) => { e.subject.kind = "person"; },
  "unnormalized status": (e) => { e.assessment.status = "eligible"; },
  "confidence above 100": (e) => { e.assessment.confidence = { score: 101, label: "high" }; },
  "source_tier 0": (e) => { e.evidence[0].source_tier = 0; },
  "unknown rights_status": (e) => { e.evidence[0].rights_status = "public"; },
  "evidence over 50": (e) => { e.evidence = Array(51).fill(e.evidence[0]); },
  "gap without impact": (e) => { delete e.gaps[0].impact; },
  "bad verification_status": (e) => { e.attestation_ref.verification_status = "ok"; },
  "non-ISO as_of": (e) => { e.as_of = "Nov 9 2026"; },
  "wrong schema const": (e) => { e.schema = "pocket-agentic-envelope/2"; },
};
for (const [name, mutate] of Object.entries(rejects)) {
  test(`rejects: ${name}`, () => {
    const e = base();
    mutate(e);
    assert.notDeepEqual(validate(schema, e), [], name);
  });
}

// ---- pocket-agentic-envelope/2 -------------------------------------------------------------------------------
import { createRequire } from "node:module";
import { schemas, schemaFor } from "./validate.mjs";
const C = createRequire(import.meta.url)("./verified-core.js");
const v2 = schemas["pocket-agentic-envelope/2"];

// A v2 block built by the shared core from each v1 example's own values.
function upgrade(e) {
  return C.build({
    service: e.service, version: e.service_version, route: e.route, subject: e.subject, as_of: e.as_of,
    assessment: C.assessment({ ...e.assessment, decision: null }), evidence: e.evidence, evidence_more: e.evidence_more,
    gaps: e.gaps, attestation_ref: e.attestation_ref, method: { id: `${e.service}-method`, version: e.service_version },
    nowMs: Date.parse("2026-11-29T20:00:00Z"),
  });
}

test("v2: every v1 example rebuilt by the core validates against v2", () => {
  for (const f of examples) {
    const e = upgrade(load(f));
    assert.equal(e.schema, "pocket-agentic-envelope/2");
    assert.equal(schemaFor(e), v2);
    assert.deepEqual(validate(v2, e), [], f);
  }
});

test("v2: the core never authorizes, always carries the base limitation, keeps the five measures apart", () => {
  const e = upgrade(base());
  assert.equal(e.limitations[0], C.BASE_LIMITATION);
  assert.match(e.request_id, /^req_[0-9a-f-]{36}$/);
  assert.notEqual(upgrade(base()).request_id, e.request_id);
  for (const k of ["assessment", "freshness", "coverage", "attestation_ref"]) assert.ok(k in e, k);
  assert.equal(C.action("approve", "go"), null);
  assert.deepEqual(C.action("review", "look"), { code: "review", text: "look", authorizes_execution: false });
  const forged = C.build({ ...base(), version: "1", subject: base().subject, recommended_action: { code: "no_action", text: "x", authorizes_execution: true } });
  assert.equal(forged.recommended_action, null);
});

test("v2: freshness comes from evidence times; refresh_after from max_age_seconds", () => {
  const e = C.build({
    service: "x", version: "1", route: "/v1/x", subject: { kind: "topic", id: "topic:x:y", name: null },
    evidence: [C.evidence({ source_ref: "a", observation_time: "2026-11-01" }), C.evidence({ source_ref: "b", observation_time: "2026-11-20T10:00:00Z" })],
    freshness: { max_age_seconds: 60, stale: true }, coverage: { sources_unavailable: 2 }, nowMs: Date.parse("2026-11-29T00:00:00Z"),
  });
  assert.deepEqual(e.freshness, { oldest_observation: "2026-11-01", newest_observation: "2026-11-20T10:00:00Z", refresh_after: "2026-11-29T00:01:00.000Z", stale: true });
  assert.deepEqual(e.coverage, { sources_cited: 2, sources_unavailable: 2, scope: null });
  assert.equal(e.as_of, "2026-11-29T00:00:00.000Z");
});

test("v2: a transaction subject validates", () => {
  const e = upgrade(base());
  e.subject = { kind: "transaction", id: "transaction:eip155:1:" + "ab".repeat(32), name: null, identifiers: {}, links: [{ rel: "target_contract", id: "wallet:caip10:eip155:1:0x" + "1".repeat(40), service: "agent-trust" }] };
  assert.deepEqual(validate(v2, e), []);
});

const rejects2 = {
  "authorizes_execution true": (e) => { e.recommended_action = { code: "no_action", text: "ok", authorizes_execution: true }; },
  "unknown action code": (e) => { e.recommended_action = { code: "approve", text: "ok", authorizes_execution: false }; },
  "decision ok": (e) => { e.assessment.decision = "ok"; },
  "no limitations": (e) => { e.limitations = []; },
  "bad request_id": (e) => { e.request_id = "123"; },
  "missing freshness": (e) => { delete e.freshness; },
  "negative sources_unavailable": (e) => { e.coverage.sources_unavailable = -1; },
  "v1 block claiming v2": (e) => { delete e.method; },
};
for (const [name, mutate] of Object.entries(rejects2)) {
  test(`v2 rejects: ${name}`, () => {
    const e = upgrade(base());
    mutate(e);
    assert.notDeepEqual(validate(v2, e), [], name);
  });
}

test("shared error fields: request_id on every error body; retryable only for transient causes", () => {
  const e = C.withErrorFields(400, { error: { code: "invalid_input", message: "bad" } });
  assert.equal(e.error.code, "invalid_input");
  assert.equal(e.error.message, "bad");
  assert.match(e.error.request_id, /^req_[0-9a-f-]{36}$/);
  assert.equal(e.error.retryable, false);
  assert.equal(C.withErrorFields(422, { error: { code: "upstream_unavailable", message: "x" } }).error.retryable, true);
  assert.equal(C.withErrorFields(503, { error: { code: "no_key", message: "x" } }).error.retryable, true);
  assert.equal(C.withErrorFields(429, { error: { code: "slow_down", message: "x" } }).error.retryable, true);
  const ok = { score: 1 };
  assert.equal(C.withErrorFields(200, ok), ok);
});

// ---- pocket-agentic-envelope/3 (plan Batch 1.3, 2026-12-06) --------------------------------------------------
const v3 = schemas["pocket-agentic-envelope/3"];

// A v3 block: the v1 example's evidence graded and hashed, and two findings citing it.
function upgrade3(e) {
  const ev = e.evidence.map((x, i) => C.evidence({ ...x, authority_type: i ? "aggregator" : "regulator", published_at: "2026-11-01", content_hash: "ab".repeat(32), verification_status: i ? "missing" : "valid" }));
  return C.build({
    service: e.service, version: e.service_version, route: e.route, subject: e.subject, as_of: e.as_of,
    assessment: C.assessment({ ...e.assessment, decision: null }), evidence: ev, evidence_more: e.evidence_more,
    gaps: e.gaps, attestation_ref: e.attestation_ref, method: { id: `${e.service}-method`, version: e.service_version },
    findings: [
      { finding_id: "headline", statement: "The headline result.", materiality: "high", confidence: { score: 80, label: "high" }, evidence_refs: ev.map((x) => x.source_ref), sources_expected: ev.length },
      ...(ev.length ? [{ finding_id: "first", statement: "The first source alone.", field: "evidence[0]", materiality: "low", evidence_refs: [ev[0].source_ref, "not-in-block"] }] : []),
    ],
    nowMs: Date.parse("2026-12-06T20:00:00Z"),
  });
}

test("v3: opt-in; without findings the core still emits exactly v2", () => {
  const e = upgrade(base());
  assert.equal(e.schema, "pocket-agentic-envelope/2");
  assert.ok(!("findings" in e));
  for (const x of e.evidence) for (const k of ["authority_type", "published_at", "content_hash", "verification_status"]) assert.ok(!(k in x), k);
  const graded = C.build({ ...upgrade3(base()), service: "x", version: "1", route: "/v1/x", findings: undefined,
    evidence: [C.evidence({ source_ref: "a", title: "A", publisher: "P", verification_status: "valid" })], assessment: C.notScored() });
  assert.deepEqual(Object.keys(graded.evidence[0]), ["source_ref", "title", "publisher", "url", "retrieved_at", "observation_time", "source_tier", "rights_status"]);
});

test("v3: every v1 example upgraded with findings validates; findings follow evidence and roll up verification", () => {
  for (const f of examples) {
    const e = upgrade3(load(f));
    assert.equal(e.schema, "pocket-agentic-envelope/3");
    assert.equal(schemaFor(e), v3);
    assert.deepEqual(validate(v3, e), [], f);
    const keys = Object.keys(e);
    assert.equal(keys[keys.indexOf("evidence") + 1], "findings");
    const [head, first] = e.findings;
    if (!e.evidence.length) {
      assert.equal(head.verification_status, "unknown", "no evidence: nothing graded");
      assert.equal(head.coverage.coverage_pct, null);
      continue;
    }
    assert.equal(head.verification_status, e.evidence.length > 1 ? "partially_verified" : "verified");
    assert.equal(head.coverage.coverage_pct, 100);
    assert.deepEqual(first.evidence_refs, [e.evidence[0].source_ref], "a ref to an item not in the block is dropped");
    assert.equal(first.verification_status, "verified");
    assert.match(e.evidence[0].content_hash, /^sha256:[0-9a-f]{64}$/);
  }
});

test("v3: roll-up rules", () => {
  const ev = ["valid", "invalid", "missing", "stale", null].map((s, i) => C.evidence({ source_ref: `s${i}`, title: "t", publisher: "p", verification_status: s }));
  const one = (refs) => C.build({ service: "x", version: "1", route: "/v1/x", subject: { kind: "topic", id: "topic:x:y" }, as_of: null, assessment: C.notScored(), evidence: ev,
    findings: [{ finding_id: "f", statement: "s", evidence_refs: refs }] }).findings[0].verification_status;
  assert.equal(one(["s0"]), "verified");
  assert.equal(one(["s0", "s1"]), "conflicted");
  assert.equal(one(["s0", "s2"]), "partially_verified");
  assert.equal(one(["s2", "s3"]), "unverified");
  assert.equal(one(["s4"]), "unknown");
  assert.equal(one([]), "unknown");
});

const rejects3 = {
  "missing findings": (e) => { delete e.findings; },
  "finding without statement": (e) => { delete e.findings[0].statement; },
  "materiality critical": (e) => { e.findings[0].materiality = "critical"; },
  "finding verification ok": (e) => { e.findings[0].verification_status = "ok"; },
  "bad content_hash": (e) => { e.evidence[0].content_hash = "md5:abc"; },
  "unknown authority_type": (e) => { e.evidence[0].authority_type = "blog"; },
  "evidence without v3 fields": (e) => { delete e.evidence[0].published_at; },
  "findings over 20": (e) => { e.findings = Array(21).fill(e.findings[0]); },
  "v2 block claiming v3": (e) => { delete e.findings; for (const x of e.evidence) { delete x.authority_type; delete x.published_at; delete x.content_hash; delete x.verification_status; } },
};
for (const [name, mutate] of Object.entries(rejects3)) {
  test(`v3 rejects: ${name}`, () => {
    const e = upgrade3(base());
    mutate(e);
    assert.notDeepEqual(validate(v3, e), [], name);
  });
}
