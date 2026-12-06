// Batch 1.2 (2026-12-06): entity snapshot history (lib/history.js) on its own.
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

const reg = registry.build(catalogLib.load());
const fresh = () => dbLib.open({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "pmic-history-")) });
const brief = (score, extra = {}) => ({ service: "pmic-company-signals", pack_version: "0.12.0", vertical: "fundamentals", score, label: "strong", verified: { request_id: `req_${Math.random()}`, generated_at: new Date().toISOString() }, ...extra });
const t = (s) => new Date(`2026-12-0${s}T12:00:00Z`);

test("a changed answer is a new row; an unchanged one only moves last_seen_at; volatile fields never count", () => {
  const db = fresh();
  const rec = (score, day, extra) => H.record(db, reg, { service_id: "pmic-company-signals", entity_id: "765LHXWGK1KXCLTFYQ30", kind: "brief:fundamentals:365d", as_of: "2026-09-27", payload: brief(score, extra) }, t(day));
  const a = rec(62, 1);
  assert.equal(a.stored, "new");
  assert.equal(a.entity_id, "pfe", "an LEI is stored under the registry's entity_id");
  assert.equal(rec(62, 2, { attestation: { signed_at: "x" }, entity_resolution: { input: "PFE" } }).stored, "unchanged", "request ids, signatures and resolution are not changes");
  const c = rec(64, 3);
  assert.equal(c.stored, "new");
  assert.equal(c.previous_sha256, a.content_sha256);
  assert.equal(rec(62, 4).stored, "new", "going back to an old answer is a new version too");

  const h = H.query(db, reg, { entity_id: "0000078003", include_payload: true });
  assert.equal(h.entity.entity_id, "pfe");
  assert.equal(h.entity.identifiers.lei, "765LHXWGK1KXCLTFYQ30");
  assert.deepEqual(h.snapshots.map((s) => s.payload.score), [62, 64, 62], "newest first");
  assert.equal(h.snapshots[2].seen_count, 2);
  assert.equal(h.snapshots[2].last_seen_at, t(2).toISOString());
  assert.ok(h.snapshots.every((s) => s.integrity === "ok" && !("verified" in s.payload) && !("pack_version" in s.payload)));
  assert.deepEqual(h.coverage, [{ service_id: "pmic-company-signals", kind: "brief:fundamentals:365d", versions: 3, first_seen_at: t(1).toISOString(), last_seen_at: t(4).toISOString() }]);

  // `at`: the answer in effect at that time.
  const at = H.query(db, reg, { entity_id: "pfe", at: "2026-12-03T18:00:00Z" });
  assert.equal(at.snapshots.length, 1);
  assert.equal(at.snapshots[0].payload.score, 64);
  assert.equal(H.query(db, reg, { entity_id: "pfe", at: "2026-11-01T00:00:00Z" }).count, 0, "nothing before the first snapshot");
  // filters
  assert.equal(H.query(db, reg, { entity_id: "pfe", service_id: "pmic-pharma-signals" }).count, 0);
  assert.equal(H.query(db, reg, { entity_id: "pfe", from: "2026-12-03T00:00:00Z" }).count, 2);
  assert.ok(!("payload" in H.query(db, reg, { entity_id: "pfe" }).snapshots[0]), "payloads only on request");
  db.close();
});

test("a tampered payload reads as hash_mismatch, never as the stored answer", () => {
  const db = fresh();
  H.record(db, reg, { service_id: "pmic-pharma-signals", entity_id: "lly", kind: "brief:company-safety:90d", payload: brief(50) });
  db.prepare("UPDATE entity_snapshots SET payload_json = replace(payload_json, '50', '99')").run();
  const s = H.query(db, reg, { entity_id: "lly", include_payload: true }).snapshots[0];
  assert.equal(s.integrity, "hash_mismatch");
  assert.equal(s.payload, null);
  db.close();
});

test("retention drops old versions but always keeps the latest per entity, service and kind", () => {
  const db = fresh();
  const rec = (score, when) => H.record(db, reg, { service_id: "pmic-company-signals", entity_id: "aapl", kind: "overview:365d", payload: brief(score) }, when);
  rec(1, new Date("2023-01-01T00:00:00Z"));
  rec(2, new Date("2023-06-01T00:00:00Z"));
  H.record(db, reg, { service_id: "pmic-company-signals", entity_id: "msft", kind: "overview:365d", payload: brief(5) }, new Date("2023-01-01T00:00:00Z"));
  assert.equal(H.prune(db, 1095, new Date("2026-12-06T00:00:00Z")), 1);
  const left = db.prepare("SELECT entity_id, payload_json FROM entity_snapshots ORDER BY id").all();
  assert.deepEqual(left.map((r) => [r.entity_id, JSON.parse(r.payload_json).score]), [["aapl", 2], ["msft", 5]]);
  db.close();
});

test("bad input is a 400", () => {
  const db = fresh();
  const bad = (body, code = "invalid_input") => assert.throws(() => H.record(db, reg, body), (e) => e.status === 400 && e.code === code, JSON.stringify(body).slice(0, 80));
  const ok = { service_id: "pmic-company-signals", entity_id: "pfe", kind: "brief:x:365d", payload: { a: 1 } };
  bad({ ...ok, service_id: "Bad Id" });
  bad({ ...ok, kind: "Has Spaces" });
  bad({ ...ok, payload: [1] });
  bad({ ...ok, entity_id: "no such company" }, "unknown_identifier");
  bad({ ...ok, payload: { big: "x".repeat(H.MAX_PAYLOAD_BYTES) } }, "payload_too_large");
  assert.throws(() => H.query(db, reg, { entity_id: "pfe", limit: 0 }), (e) => e.status === 400);
  assert.throws(() => H.query(db, reg, { entity_id: "pfe", at: "yesterday" }), (e) => e.status === 400);
  assert.throws(() => H.query(db, reg, {}), (e) => e.status === 400);
  db.close();
});
