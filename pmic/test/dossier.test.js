// Batch C.2 (R20): the dossier engine (packs/lib/dossier.js) with a fake resolver and section runner: the plan
// discloses calls up front, sections need what their subject lacks, ids survive a restart, and bad ids are refused.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const D = require("../packs/lib/dossier");

const KINDS = [{
  id: "supplier", title: "Supplier dossier", question: "q", subject: "supplier", input: "supplier", input_description: "a UEI", example: "caci",
  requires_reason: { lei: "no LEI is known for this supplier" },
  sections: [
    { id: "identity", title: "Identity", question: "who", route: "supplier/profile" },
    { id: "supply_chain", title: "Supply chain", question: "chain", route: "supplier/supply-chain", requires: ["lei"] },
    { id: "score", title: "Score", question: "score", route: "supplier/score" },
  ],
}, {
  id: "distress", title: "Distress dossier", question: "q", subject: "entity", input: "entity_id", input_description: "a ticker", example: "ba", horizon: true,
  sections: [{ id: "events", title: "Events", question: "e", briefs: ["distress"] }],
}];

function make({ clock = { t: Date.parse("2026-12-13T00:00:00Z") }, lei = null, service = "pmic-supplier-signals" } = {}) {
  const ran = [];
  const d = D.createDossiers({
    service,
    kinds: KINDS,
    now: () => clock.t,
    resolve: async (k, value) => (k.subject === "supplier" ? { subject: { uei: "QSRTXLFKV857", name: value.toUpperCase(), lei }, resolution: { input: value, matched_on: "test" } } : { subject: { entity_id: value } }),
    run: async (k, def, subject, opts) => {
      ran.push([k.id, def.id, subject, opts]);
      return { from: def.route || def.briefs, subject };
    },
  });
  return { d, ran, clock };
}

test("kinds: every dossier, its sections, calls up to and an example plan", () => {
  const { d } = make();
  const l = d.list();
  assert.equal(l.schema_version, "pmic-dossier/1");
  assert.deepEqual(l.dossiers.map((k) => [k.kind, k.calls_up_to]), [["supplier", 4], ["distress", 2]]);
  assert.deepEqual(l.dossiers[0].example, { plan: { kind: "supplier", supplier: "caci" } });
  assert.match(l.note, /up to 4 calls/);
});

test("plan: calls disclosed up front; a section whose subject lacks a requirement is left out with the reason", async () => {
  const { d } = make();
  const p = await d.plan({ kind: "supplier", supplier: "caci" });
  assert.match(p.dossier_id, /^dos_/);
  assert.deepEqual(p.sections.map((s) => [s.section, s.available]), [["identity", true], ["supply_chain", false], ["score", true]]);
  assert.equal(p.sections[1].reason, "no LEI is known for this supplier");
  assert.equal(p.calls_required, 3);
  assert.equal(p.calls_used, 1);
  assert.equal(p.calls_remaining, 2);
  assert.match(p.notice, /takes 3 calls/);
  assert.equal(Date.parse(p.expires_at) - Date.parse(p.created_at), D.TTL_MS);
  const withLei = await make({ lei: "529900ABI5CBFXD01Q05" }).d.plan({ kind: "supplier", supplier: "caci" });
  assert.equal(withLei.calls_required, 4);
});

test("section: any order, counts calls, an unavailable one answers available false, a repeat is noted", async () => {
  const { d, ran } = make();
  const p = await d.plan({ kind: "supplier", supplier: "caci" });
  const s = await d.section({ dossier_id: p.dossier_id, section: "score" });
  assert.equal(s.available, true);
  assert.deepEqual(s.data.from, "supplier/score");
  assert.equal(s.subject.uei, "QSRTXLFKV857");
  assert.equal(s.calls_used, 2);
  assert.equal(s.calls_remaining, 1);
  const off = await d.section({ dossier_id: p.dossier_id, section: "supply_chain" });
  assert.equal(off.available, false);
  assert.equal(off.data, null);
  assert.match(off.reason, /no LEI/);
  assert.equal(ran.filter((r) => r[1] === "supply_chain").length, 0, "an unavailable section is never run");
  const id = await d.section({ dossier_id: p.dossier_id, section: "identity" });
  assert.equal(id.calls_remaining, 0);
  assert.equal(id.calls_used, 4);
  const again = await d.section({ dossier_id: p.dossier_id, section: "identity" });
  assert.match(again.note, /already returned/);
  assert.equal(again.calls_used, 5);
});

test("horizon: passed to brief sections when the kind takes one, refused when it does not", async () => {
  const { d, ran } = make();
  const p = await d.plan({ kind: "distress", entity_id: "ba", horizon: "90d" });
  await d.section({ dossier_id: p.dossier_id, section: "events" });
  assert.deepEqual(ran[0][3], { horizon: "90d" });
  await assert.rejects(d.plan({ kind: "supplier", supplier: "caci", horizon: "90d" }), (e) => e.code === "invalid_input" && /horizon/.test(e.message));
});

test("ids: survive a restart within 24 hours, expire after, and a tampered or foreign id is refused", async () => {
  const clock = { t: Date.parse("2026-12-13T00:00:00Z") };
  const p = await make({ clock }).d.plan({ kind: "supplier", supplier: "caci" });
  const fresh = make({ clock }).d; // a new process: nothing in memory
  const s = await fresh.section({ dossier_id: p.dossier_id, section: "identity" });
  assert.equal(s.available, true);
  assert.equal(s.calls_used, 1);
  assert.match(s.note_calls, /restarted/);
  const body = p.dossier_id.slice(4, p.dossier_id.indexOf("."));
  const forged = D.encodeId({ ...JSON.parse(Buffer.from(body, "base64url").toString()), u: {} }).replace(/\.[a-f0-9]{12}$/, ".000000000000");
  await assert.rejects(fresh.section({ dossier_id: forged, section: "supply_chain" }), (e) => e.code === "unknown_dossier");
  await assert.rejects(make({ clock, service: "pmic-company-signals" }).d.section({ dossier_id: p.dossier_id, section: "identity" }), (e) => e.code === "unknown_dossier");
  clock.t += D.TTL_MS + 1;
  await assert.rejects(fresh.section({ dossier_id: p.dossier_id, section: "identity" }), (e) => e.code === "dossier_expired");
});

test("bad input: unknown kind, missing subject, unknown fields and sections", async () => {
  const { d } = make();
  await assert.rejects(d.plan({}), (e) => e.code === "invalid_input" && e.details.field === "kind" && e.details.valid.includes("distress"));
  await assert.rejects(d.plan({ kind: "supplier" }), (e) => e.details.field === "supplier");
  await assert.rejects(d.plan({ kind: "supplier", supplier: "caci", entity_id: "x" }), (e) => /unknown field/.test(e.message));
  const p = await d.plan({ kind: "supplier", supplier: "caci" });
  await assert.rejects(d.section({ dossier_id: p.dossier_id, section: "nope" }), (e) => e.details.valid.includes("score"));
  await assert.rejects(d.section({ section: "score" }), (e) => e.details.field === "dossier_id");
  await assert.rejects(d.section({ dossier_id: "dos_x", section: "score" }), (e) => e.code === "unknown_dossier");
  await assert.rejects(d.section({ dossier_id: p.dossier_id, section: "score", extra: 1 }), (e) => /unknown field/.test(e.message));
});
