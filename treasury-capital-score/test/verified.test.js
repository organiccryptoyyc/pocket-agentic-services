// 1.15.0 (owner 2026-11-29): the shared `verified` block (pocket-agentic-envelope/2), added when a report is served.
// Checks: every golden report gets a schema-valid block; the paid schema still accepts the served report; nothing
// else in the report changes (scores and golden fixtures are untouched); and the block agrees with the one
// capital-integrity-dossier returns on /v1/dossier/plan for the same report and bundle.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.TCS6_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "tcs6-verified-test-"));

const S = require("../lib/scoring");
const { buildReport, insufficientReport, stampEntitlement } = require("../lib/report");
const { validateReport } = require("../lib/schema");
const { withVerified } = require("../lib/verified");
const dossier = require("../../capital-integrity-dossier/lib/verified");

const ENV = path.join(__dirname, "..", "..", "docs", "envelope");
const DIR = path.join(__dirname, "fixtures", "golden");
const files = fs.readdirSync(DIR).filter((f) => f.endsWith(".json")).sort();

function served(g) {
  if (g.input.insufficient) {
    const i = g.input.insufficient;
    return { report: stampEntitlement(insufficientReport(i.entity, i.reason, i.now), i.now), bundle: null };
  }
  const base = S.computeBase(g.input.bundle);
  const peers = g.input.peer_nrts && g.input.peer_nrts.length ? g.input.peer_nrts : [base.nrt];
  return { report: stampEntitlement(buildReport(g.input.entity, g.input.bundle, base, peers), "2026-11-29T00:00:00Z"), bundle: g.input.bundle };
}

test("vendored core is an unchanged copy", () => {
  assert.strictEqual(fs.readFileSync(path.join(__dirname, "..", "lib", "verified-core.js"), "utf8"), fs.readFileSync(path.join(ENV, "verified-core.js"), "utf8"));
});

test("every golden report: valid v2 block, paid schema still passes, nothing else changes", async () => {
  const { validate } = await import(require("url").pathToFileURL(path.join(ENV, "validate.mjs")).href);
  const v2 = JSON.parse(fs.readFileSync(path.join(ENV, "pocket-agentic-envelope-v2.schema.json"), "utf8"));
  for (const f of files) {
    const { report, bundle } = served(JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8")));
    const out = withVerified(report, bundle, "1.15.0");
    assert.deepStrictEqual(validate(v2, out.verified), [], f);
    const r = validateReport(out);
    assert.ok(r.ok, `${f}: ${r.errors.join("; ")}`);
    const { verified, ...rest } = out;
    assert.deepStrictEqual(rest, report, `${f}: only verified is added`);
    assert.strictEqual(verified.subject.id, `protocol:tcs6:${report.entity.entity_id}`);
    assert.strictEqual(verified.method.id, "tcs-6");
    assert.strictEqual(verified.assessment.score, report.overall_score.score);
    assert.ok(verified.limitations.length >= 2);
    assert.ok(!verified.evidence.some((e) => e.rights_status === "internal_only"));
  }
});

test("agrees with capital-integrity-dossier's plan block for the same report", () => {
  for (const f of files) {
    const { report, bundle } = served(JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8")));
    if (!bundle) continue;
    const t = withVerified(report, bundle, "1.15.0").verified;
    const d = dossier.build("/v1/dossier/plan", "x", report, bundle, { assessment: "tcs6" });
    assert.strictEqual(t.subject.id, d.subject.id, f);
    assert.deepStrictEqual(t.subject.links, d.subject.links, f);
    for (const k of ["status", "native_status", "score", "label", "coverage_pct"]) assert.deepStrictEqual(t.assessment[k], d.assessment[k], `${f} ${k}`);
    assert.deepStrictEqual(t.evidence.map((e) => e.source_ref), d.evidence.map((e) => e.source_ref), f);
    assert.deepStrictEqual(t.method, d.method, f);
    assert.strictEqual(t.freshness.refresh_after, d.freshness.refresh_after, f);
  }
});
