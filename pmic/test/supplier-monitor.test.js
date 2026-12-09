// Batch 3.4 (2026-12-09): the supplier monitor (packs/lib/supplier-monitor.js): webhook address checks, what counts as
// a change, the scheduler, signed deliveries with retries, refresh, renew, expiry and persistence, with a fake scorer
// and a fake clock.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const M = require("../packs/lib/supplier-monitor");

const T0 = Date.parse("2026-12-09T00:00:00Z");
const H = 3600000;

function scoreOut(uei, value, o = {}) {
  const band = value >= 80 ? "low" : value >= 60 ? "moderate" : value >= 40 ? "elevated" : "high";
  return {
    supplier: { uei, name: `${uei} CORP` },
    score: { value, band, decision: o.decision || (value >= 80 ? "pass" : value >= 40 ? "warn" : "fail"), status: o.status || "ok", confidence: "high", coverage_pct: o.status === "provisional" ? 75 : 100 },
    flags: o.flags || [],
    verified: { gaps: o.status === "provisional" ? [{ field: "osha", reason: "the Department of Labor API answered with an error (HTTP 429); try again later" }] : [] },
    as_of: "2026-12-09", evidence_hash: crypto.randomBytes(4).toString("hex"),
  };
}

function setup(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "supmon-"));
  const clock = { t: T0 };
  const answers = new Map(); // input key -> out or Error
  const calls = [];
  const sent = [];
  let deliverOk = true;
  const deps = {
    dataDir: dir, now: () => clock.t, gapMs: 0,
    score: async (input) => {
      calls.push(input);
      const a = answers.get(input.toLowerCase());
      if (!a) throw Object.assign(new Error(`no supplier matches '${input}'`), { code: "supplier_not_found" });
      if (a instanceof Error) throw a;
      return a;
    },
    deliver: async (url, body, headers) => {
      sent.push({ url, body, headers, ok: deliverOk });
      return deliverOk ? { ok: true, status: 204 } : { ok: false, status: 503 };
    },
    ...over,
  };
  return { dir, clock, answers, calls, sent, deps, mon: M.createMonitor(deps), setDeliverOk: (v) => { deliverOk = v; } };
}

const verify = (secret, d) => {
  const m = d.headers["X-PMIC-Signature"].match(/^t=(\d+),v1=([0-9a-f]{64})$/);
  assert.ok(m, "signature header shape");
  const want = crypto.createHmac("sha256", secret).update(`${m[1]}.${d.body}`).digest("hex");
  return want === m[2];
};

test("webhook addresses: https, port 443 and public hosts only", () => {
  for (const ip of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "172.20.0.5", "192.168.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "64:ff9b::a00:1"]) {
    assert.equal(M.isBlockedAddress(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "172.32.0.1"]) assert.equal(M.isBlockedAddress(ip), false, ip);
  assert.equal(M.checkWebhookUrl("https://hooks.example.com/pmic?x=1#frag"), "https://hooks.example.com/pmic?x=1");
  for (const u of ["http://hooks.example.com/x", "https://user:pw@hooks.example.com/", "https://hooks.example.com:8443/", "https://10.0.0.5/x", "https://[::1]/x", "https://localhost/x", "https://intranet/x", "https://box.internal/x", "ftp://x.example.com"]) {
    assert.throws(() => M.checkWebhookUrl(u), (e) => e.code === "invalid_input", u);
  }
});

test("delivery refuses a host that resolves to a private address, before connecting", async () => {
  const deliver = M.httpsDeliver((host, cb) => cb(null, [{ address: "10.0.0.7", family: 4 }]));
  const r = await deliver("https://hooks.example.com/x", "{}", {});
  assert.equal(r.ok, false);
  assert.equal(r.error, "blocked_address");
});

test("what counts as a change: drops, worse bands and new flags always; improvements only from a full read", () => {
  const snap = (score, o = {}) => M.snapshotOf(scoreOut("U1", score, o), T0);
  const prev = snap(95, { flags: [{ severity: "watch", source: "epa", text: "1 facility(ies) with a current violation" }] });
  // a 15-point drop with a new warn flag and a worse band and decision
  let r = M.diff(prev, snap(80, { flags: [...prev.flags, { severity: "warn", source: "epa", text: "1 facility(ies) flagged as significant violators" }] }), {});
  assert.deepEqual(r.changes.map((c) => c.kind), ["score_drop", "new_flag"]);
  r = M.diff(prev, snap(70, { decision: "warn" }), {});
  assert.deepEqual(r.changes.map((c) => c.kind), ["score_drop", "band_worse", "decision_worse"]);
  // a count change on an existing flag is flag_changed only at or above min_severity
  const w1 = snap(85, { flags: [{ severity: "warn", source: "osha", text: "3 serious violation(s)" }] });
  assert.deepEqual(M.diff(w1, snap(85, { flags: [{ severity: "warn", source: "osha", text: "5 serious violation(s)" }] }), {}).changes.map((c) => c.kind), ["flag_changed"]);
  assert.deepEqual(M.diff(prev, snap(95, { flags: [{ severity: "watch", source: "epa", text: "2 facility(ies) with a current violation" }] }), {}).changes, []);
  // a provisional read that looks better reports nothing and the watch keeps remembering the old score
  const low = snap(60, { flags: [{ severity: "warn", source: "osha", text: "2 willful violation(s)" }] });
  r = M.diff(low, snap(90, { status: "provisional" }), {});
  assert.deepEqual(r.changes, []);
  assert.equal(r.seen.score, 60);
  assert.equal(r.seen.flags.length, 1);
  // the same improvement from a full read is reported, with the cleared flag
  r = M.diff(low, snap(90), {});
  assert.deepEqual(r.changes.map((c) => c.kind), ["score_rise", "band_better", "decision_better", "flag_cleared"]);
  // a provisional read that is worse is reported, and not reported again on the next provisional read
  r = M.diff(prev, snap(75, { status: "provisional", flags: [{ severity: "warn", source: "sec", text: "late 10-Q" }] }), {});
  assert.deepEqual(r.changes.map((c) => c.kind), ["score_drop", "band_worse", "decision_worse", "new_flag"]);
  assert.deepEqual(M.diff(r.seen, snap(75, { status: "provisional", flags: [{ severity: "warn", source: "sec", text: "late 10-Q" }] }), {}).changes, []);
  // thresholds are the watch's own
  assert.deepEqual(M.diff(prev, snap(90), { score_drop: 3 }).changes.map((c) => c.kind), ["score_drop"]);
});

test("a watch scores its suppliers, sends one signed watch.ready, then alerts on a change", async () => {
  const s = setup();
  s.answers.set("lmt", scoreOut("ZFN2JJXBLZT3", 70));
  s.answers.set("saic", scoreOut("MMLKPW9JLX64", 95));
  const w = await s.mon.create({ suppliers: ["lmt", "SAIC", "saic"], webhook_url: "https://hooks.example.com/pmic", label: "key suppliers" });
  assert.match(w.watch_id, /^w_/);
  assert.ok(w.manage_token.length >= 30 && w.webhook_secret.length >= 30);
  assert.equal(w.suppliers.length, 2, "the same supplier twice is one");
  assert.deepEqual(w.suppliers.map((x) => x.state), ["pending", "pending"]);
  assert.equal(w.expires_at, new Date(T0 + 30 * 24 * H).toISOString());
  assert.ok(!JSON.stringify(s.mon._state()).includes(w.manage_token), "only the token's hash is stored");

  assert.equal(await s.mon.tick(), 2);
  // watch.created and watch.ready go to the webhook; per-supplier baselines stay in the feed
  assert.deepEqual(s.sent.map((d) => JSON.parse(d.body).type), ["watch.created", "watch.ready"]);
  assert.ok(s.sent.every((d) => verify(w.webhook_secret, d)));
  const ready = JSON.parse(s.sent[1].body);
  assert.deepEqual(ready.suppliers.map((x) => [x.input, x.score]), [["lmt", 70], ["SAIC", 95]]);

  let st = await s.mon.status({ watch_id: w.watch_id, manage_token: w.manage_token });
  assert.deepEqual(st.suppliers.map((x) => [x.state, x.score, x.age_hours]), [["scored", 70, 0], ["scored", 95, 0]]);
  assert.equal(await s.mon.tick(), 0, "nothing is due before 12 hours");

  // 12 hours later Lockheed's score falls and a severe flag appears
  s.clock.t += 12 * H;
  s.answers.set("lmt", scoreOut("ZFN2JJXBLZT3", 30, { flags: [{ severity: "severe", source: "sanctions", text: "exact match on the Entity List" }] }));
  assert.equal(await s.mon.tick(), 2);
  const alert = JSON.parse(s.sent[2].body);
  assert.equal(alert.type, "supplier.changed");
  assert.equal(alert.supplier.uei, "ZFN2JJXBLZT3");
  assert.deepEqual(alert.changes.map((c) => c.kind), ["score_drop", "band_worse", "decision_worse", "new_flag"]);
  assert.deepEqual([alert.previous.score, alert.current.score, alert.trigger], [70, 30, "scheduled"]);
  assert.equal(s.sent.length, 3, "SAIC did not change: no alert");

  const feed = await s.mon.feed({ watch_id: w.watch_id, manage_token: w.manage_token });
  assert.deepEqual(feed.events.map((e) => e.type), ["watch.created", "supplier.baseline", "supplier.baseline", "watch.ready", "supplier.changed"]);
  const later = await s.mon.feed({ watch_id: w.watch_id, manage_token: w.manage_token, after_seq: 4 });
  assert.deepEqual(later.events.map((e) => e.seq), [5]);
  assert.equal(later.more, false);
});

test("refresh re-scores on demand, waits 10 minutes between reads and takes at most 3 suppliers", async () => {
  const s = setup();
  for (const k of ["a", "b", "c", "d"]) s.answers.set(k, scoreOut(k.toUpperCase().repeat(12), 90));
  const w = await s.mon.create({ suppliers: ["a", "b", "c", "d"] });
  await s.mon.tick();
  const auth = { watch_id: w.watch_id, manage_token: w.manage_token };
  await assert.rejects(s.mon.refresh(auth), (e) => e.code === "invalid_input" && /at most 3/.test(e.message));
  let r = await s.mon.refresh({ ...auth, suppliers: ["a"] });
  assert.equal(r.refreshed[0].refreshed, false);
  assert.match(r.refreshed[0].reason, /refresh waits 10 min/);
  s.clock.t += 11 * 60000;
  s.answers.set("a", scoreOut("AAAAAAAAAAAA", 70));
  const before = s.calls.length;
  r = await s.mon.refresh({ ...auth, suppliers: ["A", "b"] });
  assert.equal(s.calls.length, before + 2);
  assert.deepEqual(r.refreshed.map((x) => x.refreshed), [true, true]);
  assert.deepEqual(r.alerts.map((e) => [e.supplier.input, e.trigger, e.changes[0].kind]), [["a", "refresh", "score_drop"]]);
  assert.equal(r.suppliers.find((x) => x.input === "a").age_hours, 0);
  await assert.rejects(s.mon.refresh({ ...auth, suppliers: ["zzz"] }), (e) => /not in this watch/.test(e.message));
});

test("failed deliveries are retried on a schedule, then dropped; the feed keeps the alert", async () => {
  const s = setup();
  s.answers.set("x", scoreOut("XXXXXXXXXXXX", 90));
  const w = await s.mon.create({ suppliers: ["x"], webhook_url: "https://hooks.example.com/h" });
  s.setDeliverOk(false);
  await s.mon.tick(); // watch.created and watch.ready both fail once
  assert.equal(s.sent.length, 2);
  let st = await s.mon.status({ watch_id: w.watch_id, manage_token: w.manage_token });
  assert.deepEqual([st.webhook.pending, st.webhook.last_ok, st.webhook.last_status], [2, false, 503]);
  await s.mon.tick();
  assert.equal(s.sent.length, 2, "not before the first retry time");
  for (const wait of [60000, 5 * 60000, 30 * 60000, 2 * H, 6 * H]) {
    s.clock.t += wait;
    await s.mon.tick();
  }
  assert.equal(s.sent.length, 12, "6 attempts each");
  st = await s.mon.status({ watch_id: w.watch_id, manage_token: w.manage_token });
  assert.deepEqual([st.webhook.pending, st.webhook.dropped], [0, 2]);
  assert.equal((await s.mon.feed({ watch_id: w.watch_id, manage_token: w.manage_token })).events.length, 3);
});

test("unknown suppliers, wrong tokens, bad input and the limits", async () => {
  const s = setup();
  s.answers.set("lmt", scoreOut("ZFN2JJXBLZT3", 70));
  const w = await s.mon.create({ suppliers: ["lmt", "no such company"] });
  await s.mon.tick();
  const st = await s.mon.status({ watch_id: w.watch_id, manage_token: w.manage_token });
  assert.deepEqual(st.suppliers.map((x) => x.state), ["scored", "not_found"]);
  const feed = await s.mon.feed({ watch_id: w.watch_id, manage_token: w.manage_token });
  assert.ok(feed.events.some((e) => e.type === "supplier.not_found"));
  assert.ok(feed.events.some((e) => e.type === "watch.ready"));
  await assert.rejects(s.mon.status({ watch_id: w.watch_id, manage_token: "wrong" }), (e) => e.code === "watch_not_found");
  await assert.rejects(s.mon.status({ watch_id: w.watch_id }), (e) => e.code === "invalid_input");
  await assert.rejects(s.mon.create({ suppliers: [] }), (e) => e.code === "invalid_input");
  await assert.rejects(s.mon.create({ suppliers: Array.from({ length: 26 }, (_, i) => `s${i}`) }), (e) => /1-25/.test(e.message));
  await assert.rejects(s.mon.create({ suppliers: ["lmt"], webhook_url: "http://x.example.com" }), (e) => /https/.test(e.message));
  await assert.rejects(s.mon.create({ suppliers: ["lmt"], alert_on: { score_drop: 0 } }), (e) => /score_drop/.test(e.message));
  await assert.rejects(s.mon.create({ suppliers: ["lmt"], alert_on: { noise: 1 } }), (e) => /unknown alert_on/.test(e.message));
  await assert.rejects(s.mon.create({ suppliers: ["lmt"], extra: 1 }), (e) => /unknown field/.test(e.message));
  // a supplier an earlier watch already scores starts from that score, with its own time
  s.clock.t += 2 * H;
  const w2 = await s.mon.create({ suppliers: ["LMT"] });
  assert.deepEqual([w2.suppliers[0].state, w2.suppliers[0].age_hours], ["scored", 2]);
});

test("renew, expiry notice, expiry and persistence across a restart", async () => {
  const s = setup();
  s.answers.set("lmt", scoreOut("ZFN2JJXBLZT3", 70));
  const w = await s.mon.create({ suppliers: ["lmt"] });
  const auth = { watch_id: w.watch_id, manage_token: w.manage_token };
  await s.mon.tick();
  // a new process on the same data dir knows the watch
  const again = M.createMonitor(s.deps);
  assert.equal((await again.status(auth)).suppliers[0].score, 70);
  // three days before expiry the feed gets a notice
  s.clock.t = T0 + 27 * 24 * H + 60000;
  await again.tick();
  assert.ok((await again.feed(auth)).events.some((e) => e.type === "watch.expiring"));
  const r = await again.renew({ ...auth, webhook_url: "https://hooks.example.com/new" });
  assert.equal(r.renewed_until, new Date(s.clock.t + 30 * 24 * H).toISOString());
  assert.ok(r.webhook_secret, "a webhook added on renew gets a secret");
  // past expiry nothing is checked and refresh asks for a renewal
  s.clock.t += 31 * 24 * H;
  const n = s.calls.length;
  await again.tick();
  assert.equal(s.calls.length, n);
  await assert.rejects(again.refresh(auth), (e) => e.code === "watch_expired");
  assert.equal((await again.status(auth)).active, false);
  // a week after expiry the watch is gone
  s.clock.t += 8 * 24 * H;
  await again.tick();
  await assert.rejects(again.status(auth), (e) => e.code === "watch_not_found");
  // delete
  const w3 = await again.create({ suppliers: ["lmt"] });
  assert.deepEqual(await again.delete({ watch_id: w3.watch_id, manage_token: w3.manage_token }), { watch_id: w3.watch_id, deleted: true });
  assert.equal(again.peek().watches_active, 0);
});

test("a server without storage refuses watches with a clear reason", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "supmon-")), "not-a-dir");
  fs.writeFileSync(file, "x");
  const mon = M.createMonitor({ dataDir: file, score: async () => null, deliver: async () => ({ ok: true }) });
  await assert.rejects(mon.create({ suppliers: ["lmt"] }), (e) => e.code === "monitor_unavailable");
  assert.equal(mon.peek().storage, "unavailable");
});

test("the pack serves the monitor routes with example bodies", async () => {
  process.env.PACK_FILE = "bundles/pmic-supplier-signals.json";
  process.env.CSL_PRELOAD = "0";
  process.env.SUPPLIER_MONITOR_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "supmon-srv-"));
  const srv = require("../packs/server.js");
  for (const r of ["", "/status", "/refresh", "/feed", "/renew", "/delete"]) {
    assert.ok(srv.routes.has(`POST /v1/supplier/monitor${r}`), r);
    assert.ok(srv.routeExamples()[`POST /v1/supplier/monitor${r}`], `example ${r}`);
  }
  const req = {};
  const out = await srv.routes.get("POST /v1/supplier/monitor")({ suppliers: ["lmt"] }, req);
  assert.equal(out.service, "pmic-supplier-signals");
  assert.equal(req.usageTag, "supplier=monitor");
  const st = await srv.routes.get("POST /v1/supplier/monitor/status")({ watch_id: out.watch_id, manage_token: out.manage_token }, {});
  assert.equal(st.suppliers[0].state, "pending");
  await assert.rejects(srv.routes.get("POST /v1/supplier/monitor/status")({ watch_id: out.watch_id, manage_token: "x" }, {}), (e) => e.status === 400 && e.code === "watch_not_found");
  // Batch 4.1: the supplier pack's correlate takes 'supplier'.
  assert.ok(srv.routes.has("POST /v1/correlate"));
  await assert.rejects(srv.routes.get("POST /v1/correlate")({}, {}), (e) => e.status === 400 && /'supplier' is required/.test(e.message));
  await assert.rejects(srv.routes.get("POST /v1/correlate")({ entity_id: "lmt" }, {}), (e) => e.status === 400 && /unknown field/.test(e.message));
});
