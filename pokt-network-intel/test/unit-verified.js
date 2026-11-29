// 1.3.0: the shared `verified` block (pocket-agentic-envelope/2) for every route, valid against the repo schema.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { withVerified } = require("../lib/verified");

const ENV = path.join(__dirname, "..", "..", "docs", "envelope");
assert.equal(fs.readFileSync(path.join(__dirname, "..", "lib", "verified-core.js"), "utf8"), fs.readFileSync(path.join(ENV, "verified-core.js"), "utf8"), "lib/verified-core.js must be an unchanged copy");

(async () => {
  const { validate } = await import(require("node:url").pathToFileURL(path.join(ENV, "validate.mjs")).href);
  const schema = JSON.parse(fs.readFileSync(path.join(ENV, "pocket-agentic-envelope-v2.schema.json"), "utf8"));
  const meta = { service: "pokt-network-intel", network: "main", fetched_at: "2026-11-29T23:00:00.000Z", cache: { stale: false, age_ms: 10_000 } };
  for (const route of ["/v1/pulse", "/v1/tokenomics", "/v1/validators", "/v1/suppliers", "/v1/throughput", "/v1/applications", "/v1/service-demand"]) {
    const out = withVerified(route, { ...meta }, "1.3.0");
    assert.deepEqual(validate(schema, out.verified), [], route);
    assert.equal(out.verified.subject.kind, "topic");
    assert.equal(out.verified.assessment.status, "not_scored");
    assert.equal(out.verified.as_of, "2026-11-29T22:59:50.000Z", "as_of = fetch time minus cache age");
  }
  const t = withVerified("/v1/supplier-trust", { ...meta, operator_id: "pokt1abc", trust_score: 88 }, "1.3.0");
  assert.deepEqual(validate(schema, t.verified), []);
  assert.equal(t.verified.subject.id, "network_actor:pokt:pokt1abc");
  assert.equal(t.verified.assessment.score, 88);
  const stale = withVerified("/v1/pulse", { ...meta, cache: { stale: true, age_ms: 0 } }, "1.3.0");
  assert.equal(stale.verified.freshness.stale, true);
  assert.equal(stale.verified.gaps.length, 1);
  assert.equal(stale.verified.coverage.sources_unavailable, 2);
  assert.equal(withVerified("/v1/unknown", { a: 1 }, "1.3.0").verified, undefined);
  console.log("unit-verified: all assertions passed");
})().catch((e) => { console.error(e); process.exit(1); });
