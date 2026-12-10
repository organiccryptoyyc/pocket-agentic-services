// Batch 4.2 (2026-12-09): /v1/watch on the brief packs (packs/lib/watch.js): brief and events targets, what counts as
// a change, the scheduler, signed deliveries, refresh, renew, expiry and persistence, with fake checks and a fake clock.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const W = require("../packs/lib/watch");
const { MonitorError } = require("../packs/lib/supplier-monitor");

const T0 = Date.parse("2026-12-09T00:00:00Z");
const H = 3600000;

const briefOut = (score, o = {}) => ({ title: "Filing risk", score, label: o.label || (score >= 60 ? "elevated" : "normal"), status: o.status || "ok", trend: "flat", confidence: "high", risk_flags: o.flags || [], summary: "s", as_of: "2026-12-09" });
const ev = (ref, severity = "medium", title = ref) => ({ ref, kind: "event", source_id: "sec", event_type: "filing_8k", event_time: "2026-12-09", title, severity, source_url: `https://example.gov/${ref}` });

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-"));
  const clock = { t: T0 };
  const briefs = new Map();   // key -> brief out or Error
  const events = new Map();   // entity -> list of items
  const calls = [];
  const sent = [];
  let deliverOk = true;
  const deps = {
    dataDir: dir, service: "pmic-test-signals", now: () => clock.t, gapMs: 0,
    resolve: async (t, field) => {
      if (t.vertical === "nope" || t.entity_id === "nope") throw new MonitorError(400, "unknown_vertical", `${field}: unknown`);
      if (t.vertical) return { key: `brief:${t.vertical}:${t.entity_id || ""}`, kind: "brief", target: { vertical: t.vertical, ...(t.entity_id ? { entity_id: t.entity_id } : {}) }, name: "Filing risk" };
      return { key: `events:${t.entity_id}`, kind: "events", target: { entity_id: t.entity_id }, name: `${t.entity_id} Inc.` };
    },
    check: async (x, since) => {
      calls.push({ key: x.key, since });
      if (x.kind === "brief") {
        const b = briefs.get(x.key);
        if (b instanceof Error) throw b;
        return b;
      }
      return { items: events.get(x.target.entity_id) || [] };
    },
    deliver: async (url, body, headers) => {
      sent.push({ url, body: JSON.parse(body), raw: body, headers });
      return deliverOk ? { ok: true, status: 200 } : { ok: false, status: 500 };
    },
  };
  const w = W.createWatch(deps);
  return { w, dir, clock, briefs, events, calls, sent, deps, setOk: (v) => { deliverOk = v; } };
}

test("watch: create validates targets and alert_on, and returns the manage token once", async () => {
  const { w } = setup();
  await assert.rejects(w.create({}), /targets must be a list/);
  await assert.rejects(w.create({ targets: ["filing-risk"] }), /must be an object/);
  await assert.rejects(w.create({ targets: [{ vertical: "nope" }] }), /unknown/);
  await assert.rejects(w.create({ targets: [{ vertical: "a" }], extra: 1 }), /unknown field/);
  await assert.rejects(w.create({ targets: [{ vertical: "a" }], alert_on: { score_move: 0 } }), /score_move/);
  await assert.rejects(w.create({ targets: [{ vertical: "a" }], alert_on: { min_event_severity: "huge" } }), /min_event_severity/);
  await assert.rejects(w.create({ targets: [{ vertical: "a" }], webhook_url: "http://example.com/x" }), /https/);
  const out = await w.create({ targets: [{ vertical: "a" }, { vertical: "a" }, { entity_id: "pfe" }], label: "mine" });
  assert.match(out.watch_id, /^w_/);
  assert.equal(typeof out.manage_token, "string");
  assert.equal(out.targets.length, 2, "duplicate targets are dropped");
  assert.equal(out.targets[0].state, "pending");
  assert.equal(out.check_every_hours, 6);
  assert.equal(out.service, "pmic-test-signals");
  await assert.rejects(w.status({ watch_id: out.watch_id, manage_token: "wrong" }), /no watch/);
  const st = await w.status({ watch_id: out.watch_id, manage_token: out.manage_token });
  assert.equal(st.manage_token, undefined, "the token is never shown again");
});

test("watch: a brief alerts on a score move, a label change and a new flag; baseline is not delivered", async () => {
  const s = setup();
  s.briefs.set("brief:a:pfe", briefOut(50));
  const out = await s.w.create({ targets: [{ vertical: "a", entity_id: "pfe" }], webhook_url: "https://hooks.example.com/pmic" });
  await s.w.tick();
  let feed = await s.w.feed({ watch_id: out.watch_id, manage_token: out.manage_token });
  assert.deepEqual(feed.events.map((e) => e.type), ["watch.created", "target.baseline", "watch.ready"]);
  assert.deepEqual(s.sent.map((x) => x.body.type), ["watch.created", "watch.ready"], "the baseline is in the feed only");

  // 4 points: below the default 10; nothing to say.
  s.clock.t += 6 * H;
  s.briefs.set("brief:a:pfe", briefOut(54));
  await s.w.tick();
  feed = await s.w.feed({ watch_id: out.watch_id, manage_token: out.manage_token, after_seq: 3 });
  assert.equal(feed.events.length, 0);

  s.clock.t += 6 * H;
  s.briefs.set("brief:a:pfe", briefOut(66, { flags: ["sharp_move"] }));
  await s.w.tick();
  feed = await s.w.feed({ watch_id: out.watch_id, manage_token: out.manage_token, after_seq: 3 });
  assert.equal(feed.events.length, 1);
  const e = feed.events[0];
  assert.equal(e.type, "target.changed");
  assert.deepEqual(e.changes.map((c) => c.kind).sort(), ["flag_raised", "label_changed", "score_up"]);
  assert.equal(e.changes.find((c) => c.kind === "score_up").points, 12, "compared with the last full read it remembered (54)");
  const hook = s.sent.find((x) => x.body.type === "target.changed");
  const [, t, v1] = hook.headers["X-PMIC-Signature"].match(/^t=(\d+),v1=([0-9a-f]+)$/);
  assert.equal(v1, crypto.createHmac("sha256", out.webhook_secret).update(`${t}.${hook.raw}`).digest("hex"));
});

test("watch: a brief that is not ok reports only new flags and keeps the last full score", async () => {
  const s = setup();
  s.briefs.set("brief:a:", briefOut(50));
  const out = await s.w.create({ targets: [{ vertical: "a" }] });
  await s.w.tick();
  s.clock.t += 6 * H;
  s.briefs.set("brief:a:", briefOut(20, { status: "degraded", flags: ["stale_data"] }));
  await s.w.tick();
  let feed = await s.w.feed({ watch_id: out.watch_id, manage_token: out.manage_token, after_seq: 3 });
  assert.deepEqual(feed.events[0].changes.map((c) => c.kind).sort(), ["flag_raised", "status_degraded"]);
  s.clock.t += 6 * H;
  s.briefs.set("brief:a:", briefOut(52, { flags: ["stale_data"] }));
  await s.w.tick();
  feed = await s.w.feed({ watch_id: out.watch_id, manage_token: out.manage_token, after_seq: 4 });
  assert.deepEqual(feed.events[0].changes.map((c) => c.kind), ["status_restored"], "52 against the remembered 50: no score alert");
});

test("watch: an events target starts from a baseline, then alerts once per new event at or above min severity", async () => {
  const s = setup();
  s.events.set("pfe", [ev("old1"), ev("old2", "low")]);
  const out = await s.w.create({ targets: [{ entity_id: "pfe" }] });
  await s.w.tick();
  assert.ok(Date.parse(s.calls[0].since) === T0 - 7 * 24 * H, "the first check reads the last 7 days");
  let feed = await s.w.feed({ watch_id: out.watch_id, manage_token: out.manage_token });
  assert.deepEqual(feed.events.map((e) => e.type), ["watch.created", "target.baseline", "watch.ready"]);
  assert.equal(feed.events[1].recent_events_7d, 2);

  s.clock.t += 6 * H;
  s.events.set("pfe", [ev("old1"), ev("old2", "low"), ev("new-high", "high"), ev("new-low", "low")]);
  await s.w.tick();
  assert.equal(Date.parse(s.calls[1].since), T0 - H, "later checks overlap the last one by an hour");
  feed = await s.w.feed({ watch_id: out.watch_id, manage_token: out.manage_token, after_seq: 3 });
  assert.equal(feed.events.length, 1);
  assert.equal(feed.events[0].type, "target.events");
  assert.deepEqual(feed.events[0].items.map((i) => i.ref), ["new-high"], "low severity is below the default (medium)");

  s.clock.t += 6 * H;
  await s.w.tick(); // the same items again: nothing new
  feed = await s.w.feed({ watch_id: out.watch_id, manage_token: out.manage_token, after_seq: 4 });
  assert.equal(feed.events.length, 0);
});

test("watch: a second watch on a checked target starts from that check; refresh, renew, expiry and delete", async () => {
  const s = setup();
  s.briefs.set("brief:a:", briefOut(50));
  const one = await s.w.create({ targets: [{ vertical: "a" }] });
  await s.w.tick();
  const two = await s.w.create({ targets: [{ vertical: "a" }] });
  const f2 = await s.w.feed({ watch_id: two.watch_id, manage_token: two.manage_token });
  assert.deepEqual(f2.events.map((e) => e.type), ["target.baseline", "watch.created", "watch.ready"]);
  assert.equal(f2.events[0].trigger, "existing");

  // refresh waits 10 minutes between checks of the same target
  let r = await s.w.refresh({ watch_id: one.watch_id, manage_token: one.manage_token });
  assert.equal(r.refreshed[0].refreshed, false);
  s.clock.t += 20 * 60000;
  s.briefs.set("brief:a:", briefOut(30));
  r = await s.w.refresh({ watch_id: one.watch_id, manage_token: one.manage_token });
  assert.equal(r.refreshed[0].refreshed, true);
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].watch_id, one.watch_id, "refresh answers with this watch's alerts only");
  const f2b = await s.w.feed({ watch_id: two.watch_id, manage_token: two.manage_token, after_seq: 3 });
  assert.equal(f2b.events[0].type, "target.changed", "the other watch on the same target hears it too");
  await assert.rejects(s.w.refresh({ watch_id: one.watch_id, manage_token: one.manage_token, targets: [{ vertical: "b" }] }), /not in this watch/);

  // expiry notice three days before, renew, then delete
  s.clock.t = T0 + 27.5 * 24 * H;
  await s.w.tick();
  const f1 = await s.w.feed({ watch_id: one.watch_id, manage_token: one.manage_token, after_seq: 4 });
  assert.ok(f1.events.some((e) => e.type === "watch.expiring"));
  const rn = await s.w.renew({ watch_id: one.watch_id, manage_token: one.manage_token });
  assert.equal(Date.parse(rn.renewed_until), s.clock.t + 30 * 24 * H);
  assert.deepEqual(await s.w.delete({ watch_id: one.watch_id, manage_token: one.manage_token }), { watch_id: one.watch_id, deleted: true });
  await assert.rejects(s.w.status({ watch_id: one.watch_id, manage_token: one.manage_token }), /no watch/);
});

test("watch: failed checks retry after an hour; deliveries retry; state survives a restart", async () => {
  const s = setup();
  s.briefs.set("brief:a:", new Error("hub 503"));
  const out = await s.w.create({ targets: [{ vertical: "a" }], webhook_url: "https://hooks.example.com/pmic" });
  s.setOk(false);
  await s.w.tick();
  let st = await s.w.status({ watch_id: out.watch_id, manage_token: out.manage_token });
  assert.equal(st.targets[0].state, "error");
  assert.equal(st.webhook.pending, 1, "watch.created is waiting for its retry");
  s.clock.t += 30 * 60000;
  assert.equal(await s.w.tick(), 0, "no recheck before an hour");
  s.clock.t += 31 * 60000;
  s.briefs.set("brief:a:", briefOut(50));
  s.setOk(true);
  assert.equal(await s.w.tick(), 1);
  st = await s.w.status({ watch_id: out.watch_id, manage_token: out.manage_token });
  assert.equal(st.targets[0].state, "checked");
  assert.equal(st.webhook.pending, 0);
  assert.equal(st.webhook.delivered, 2, "watch.created on retry, then watch.ready");

  const again = W.createWatch({ ...s.deps });
  const st2 = await again.status({ watch_id: out.watch_id, manage_token: out.manage_token });
  assert.equal(st2.targets[0].current.score, 50);
});
