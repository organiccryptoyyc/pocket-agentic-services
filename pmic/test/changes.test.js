// Batch 2.4 (2026-12-07): change detection (lib/changes.js) on its own.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dbLib = require("../lib/db");
const catalogLib = require("../lib/catalog");
const registry = require("../lib/registry");
const H = require("../lib/history");
const C = require("../lib/changes");

const catalog = catalogLib.load();
const reg = registry.build(catalog);
const NOW = new Date("2026-12-07T12:00:00Z");

function fresh() {
  const db = dbLib.open({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "pmic-changes-")) });
  dbLib.syncCatalog(db, catalog, "2026-10-01T00:00:00Z");
  return db;
}
function obs(db, series_id, observation_time, value, fetch_time, extra = {}) {
  const s = db.prepare("SELECT * FROM series WHERE series_id = ?").get(series_id);
  assert.ok(s, series_id);
  return db.prepare(`INSERT INTO observations (source_id, series_id, entity_id, metric_name, metric_value, unit, observation_time, period, fetch_time, source_url,
    raw_sha256, transform_version, retention_class, confidence_score, qc_flags, revision, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(s.source_id, series_id, s.entity_id, s.metric_name, value, s.unit, observation_time, extra.period || null, fetch_time, `https://www.sec.gov/x/${observation_time}`,
      null, "t1", s.retention_class, 0.9, "[]", extra.revision || 0, fetch_time).lastInsertRowid;
}
function event(db, row) {
  db.prepare(`INSERT INTO events (source_id, external_id, entity_id, event_type, event_time, title, severity, detail_json, source_url, fetch_time, retention_class, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.source_id, row.external_id, row.entity_id, row.event_type, row.event_time, row.title || row.external_id, row.severity || "low",
    JSON.stringify(row.detail || {}), "https://example.gov/x", row.fetch_time, "event_standard", row.fetch_time);
}

test("data changes: one line per series with its newest new period against the value before the window; revisions apart", () => {
  const db = fresh();
  const OCF = "sec:LMT:operating_cash_flow_q";
  obs(db, OCF, "2026-03-29", 220e6, "2026-05-01T00:00:00Z", { period: "CY2026Q1" });
  // The SEC year-to-date fix lands two quarters in the window.
  obs(db, OCF, "2026-06-28", 3235e6, "2026-12-07T03:33:00Z", { period: "CY2026Q2" });
  obs(db, OCF, "2026-09-27", 3438e6, "2026-12-07T03:33:00Z", { period: "CY2026Q3" });
  // A revenue value revised inside the window.
  const REV = "sec:LMT:revenue_q";
  const id = obs(db, REV, "2026-09-27", 20711e6, "2026-12-06T00:00:00Z", { revision: 1, period: "CY2026Q3" });
  db.prepare("INSERT INTO observation_revisions (observation_id, revision, metric_value, fetch_time, raw_sha256, replaced_at) VALUES (?,?,?,?,?,?)").run(id, 0, 20500e6, "2026-10-25T00:00:00Z", null, "2026-12-06T00:00:00Z");
  // Outside the window: not a change.
  obs(db, "sec:LMT:net_income_q", "2026-09-27", 1e9, "2026-10-25T00:00:00Z");

  const r = C.query(db, reg, { entity_id: "DPRBOZP0K5RM2YE8UU08", since: "2026-12-01" }, NOW);
  assert.equal(r.entity.entity_id, "lmt");
  assert.equal(r.summary.data_changes, 1);
  const d = r.data_changes[0];
  assert.equal(d.series_id, OCF);
  assert.equal(d.new_periods, 2);
  assert.equal(d.latest.value, 3438e6);
  assert.deepEqual(d.previous, { observation_time: "2026-03-29", period: "CY2026Q1", value: 220e6 }, "the value the series had when the window opened");
  assert.equal(d.period_before_window, true, "a backfilled period older than 'since' is marked");
  assert.equal(r.summary.revisions, 1);
  assert.equal(r.revisions[0].previous_value, 20500e6);
  assert.equal(r.revisions[0].change_pct, Math.round((20711 / 20500 - 1) * 10000) / 100);
  assert.equal(r.summary.changed, true);
  // source filter
  assert.equal(C.query(db, reg, { entity_id: "lmt", since: "2026-12-01", source_ids: ["wikimedia"] }, NOW).summary.data_changes, 0);
  db.close();
});

test("events in the window, late arrivals flagged; awards matched to the company by name only when asked", () => {
  const db = fresh();
  event(db, { source_id: "sec", external_id: "a1", entity_id: "lmt", event_type: "filing_8k", event_time: "2026-12-03", severity: "high", fetch_time: "2026-12-03T10:00:00Z" });
  event(db, { source_id: "sec", external_id: "a0", entity_id: "lmt", event_type: "filing_10q", event_time: "2026-10-21", fetch_time: "2026-12-04T10:00:00Z" });
  event(db, { source_id: "sec", external_id: "old", entity_id: "lmt", event_type: "filing_10q", event_time: "2026-07-21", fetch_time: "2026-07-22T10:00:00Z" });
  event(db, { source_id: "usaspending", external_id: "u1", entity_id: "us-procurement", event_type: "contract_award", event_time: "2026-12-02", fetch_time: "2026-12-03T00:00:00Z", detail: { recipient: "LOCKHEED MARTIN CORP", recipient_uei: "ZFN2JJXBLZT3", amount_usd: 125000000 } });
  event(db, { source_id: "sam", external_id: "s1", entity_id: "us-procurement", event_type: "award_notice", event_time: "2026-12-04", fetch_time: "2026-12-04T00:00:00Z", detail: { awardee: "Lockheed Martin Corporation", amount_usd: 5000000 } });
  event(db, { source_id: "usaspending", external_id: "u2", entity_id: "us-procurement", event_type: "contract_award", event_time: "2026-12-02", fetch_time: "2026-12-03T00:00:00Z", detail: { recipient: "LOCKHEED MARTIN SPACE OPERATIONS LLC", amount_usd: 9e6 } });

  const r = C.query(db, reg, { entity_id: "lmt", since: "2026-12-01" }, NOW);
  assert.deepEqual(r.events.map((e) => [e.event_type, e.reported_late]), [["filing_8k", false], ["filing_10q", true]]);
  assert.equal(r.summary.high_severity_events, 1);
  assert.ok(!("awards" in r), "awards only on request");
  const a = C.query(db, reg, { entity_id: "lmt", since: "2026-12-01", awards: true }, NOW);
  assert.deepEqual(a.awards.map((e) => [e.source_id, e.matched_on]), [["sam", "name"], ["usaspending", "name"]]);
  assert.equal(a.summary.award_value_usd, 130000000);
  assert.ok(a.notes.some((n) => /subsidiary/.test(n)), "says a subsidiary under another name is missed");
  db.close();
});

test("answer changes: which fields of a recorded answer changed, with old and new values", () => {
  const db = fresh();
  const rec = (payload, at) => H.record(db, reg, { service_id: "agent-trust", entity_id: "lmt", kind: "ownership", payload }, new Date(at));
  rec({ verdict: "pass", entity: { entity_status: "ACTIVE" }, direct_parent: { status: "exception", reason: "NON_CONSOLIDATING" } }, "2026-11-20T00:00:00Z");
  rec({ verdict: "warn", entity: { entity_status: "ACTIVE" }, direct_parent: { status: "reported", parent: { lei: "X" } } }, "2026-12-05T00:00:00Z");
  const r = C.query(db, reg, { entity_id: "lmt", since: "2026-12-01" }, NOW);
  assert.equal(r.summary.answer_changes, 1);
  const c = r.answer_changes[0];
  assert.equal(c.service_id, "agent-trust");
  assert.equal(c.kind, "ownership");
  assert.deepEqual(c.fields.map((f) => f.path).sort(), ["direct_parent.parent", "direct_parent.reason", "direct_parent.status", "verdict"]);
  assert.deepEqual(c.fields.find((f) => f.path === "verdict"), { path: "verdict", old: "pass", new: "warn" });
  assert.equal(c.previous_seen.first_seen_at, "2026-11-20T00:00:00.000Z");
  // The first recording is not a change; history starting after 'since' is noted.
  const early = C.query(db, reg, { entity_id: "lmt", since: "2026-11-01", until: "2026-11-30" }, NOW);
  assert.equal(early.summary.answer_changes, 0);
  assert.ok(early.notes.some((n) => /starts after 'since'/.test(n)));
  assert.equal(C.query(db, reg, { entity_id: "lmt", since: "2026-12-01", answers: false }, NOW).answer_changes, undefined);
  db.close();
});

test("input: since required, ordered, not in the future, at most 400 days; unknown entity is the registry's 400", () => {
  const db = fresh();
  const bad = (body, re) => assert.throws(() => C.query(db, reg, body, NOW), (e) => e.status === 400 && re.test(e.message));
  bad({ entity_id: "lmt" }, /'since' is required/);
  bad({ entity_id: "lmt", since: "yesterday" }, /must be a date/);
  bad({ entity_id: "lmt", since: "2026-12-08" }, /before 'until'|future/);
  bad({ entity_id: "lmt", since: "2025-01-01" }, /at most 400 days/);
  bad({ entity_id: "lmt", since: "2026-12-01", source_ids: "sec" }, /source_ids/);
  bad({ entity_id: "lmt", since: "2026-12-01", limit: 0 }, /limit/);
  bad({ entity_id: "no such co", since: "2026-12-01" }, /no entity/);
  const r = C.query(db, reg, { entity_id: "lmt", since: "2026-12-01" }, NOW);
  assert.equal(r.summary.changed, false);
  assert.ok(r.notes.some((n) => /No service has recorded/.test(n)));
  db.close();
});

test("diff stops at 25 paths and marks objects and arrays", () => {
  const a = Object.fromEntries([...Array(40).keys()].map((i) => [`k${String(i).padStart(2, "0")}`, i]));
  const b = Object.fromEntries([...Array(40).keys()].map((i) => [`k${String(i).padStart(2, "0")}`, i + 1]));
  assert.equal(C.diff(a, b).length, 25);
  assert.deepEqual(C.diff({ x: [1, 2] }, { x: { y: 1 } }), [{ path: "x", old: "[2 items]", new: "{...}" }]);
});
