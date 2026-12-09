// POST /v1/supplier/monitor and its management routes (plan Batch 3.4, R1 + R18 + R21): a watch on up to 25 federal
// suppliers. The server re-scores each watched supplier every 12 hours with POST /v1/supplier/score (method
// pmic-supplier-score/1) and, when a score, band, decision or flag changes past the watch's thresholds, records an
// alert in the watch's feed and POSTs it, HMAC-signed, to the watch's webhook.
//
// Pricing (R21) rides on Pocket relays: a watch lasts WATCH_DAYS from the call that creates or renews it. Every answer
// says when each supplier was last scored; refresh re-scores chosen suppliers now (sources read in the last hour are
// reused), so a customer can pay one relay for a fresher read instead of waiting for the next scheduled check.
//
//   POST /v1/supplier/monitor          {suppliers, webhook_url?, label?, alert_on?}   create; returns watch_id,
//                                      manage_token and webhook_secret once (only their SHA-256 / the secret is kept)
//   POST /v1/supplier/monitor/status   {watch_id, manage_token}                        each supplier's last score and age
//   POST /v1/supplier/monitor/refresh  {watch_id, manage_token, suppliers?}            re-score up to MAX_REFRESH now
//   POST /v1/supplier/monitor/feed     {watch_id, manage_token, after_seq?, limit?}    the alerts (poll instead of a webhook)
//   POST /v1/supplier/monitor/renew    {watch_id, manage_token, webhook_url?}          another WATCH_DAYS from now
//   POST /v1/supplier/monitor/delete   {watch_id, manage_token}
//
// Webhooks: https only, port 443, never a private, loopback, link-local or reserved address (checked when the watch is
// made and again on every delivery, against the address actually connected to). No redirects are followed. Each
// delivery carries X-PMIC-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" with webhook_secret>.
// A delivery that does not get a 2xx is retried after 1 min, 5 min, 30 min, 2 h and 6 h, then dropped (the feed
// keeps the alert either way).
//
// State is one JSON file in dataDir, written temp-file + rename. Pure apart from deps (score, deliver, now, lookup).
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const net = require("net");

const WATCH_DAYS = 30;
const DAY = 86400000;
const CHECK_MS = 12 * 3600000;        // a scheduled re-score per supplier
const ERROR_RETRY_MS = 3600000;       // a supplier whose score failed is tried again after an hour
const REFRESH_MIN_MS = 10 * 60000;    // refresh does not re-score a supplier scored in the last 10 minutes
const REFRESH_BUDGET_MS = 20000;      // refresh stops starting new scores after 20 s (relay timeout is 30 s)
const MAX_REFRESH = 3;
const MAX_SUPPLIERS = 25;
const MAX_WATCHES = 200;
const MAX_TRACKED = 300;
const FEED_KEEP = 200;
const KEEP_EXPIRED_MS = 7 * DAY;
const EXPIRY_NOTICE_MS = 3 * DAY;
const RETRY_MS = [60000, 5 * 60000, 30 * 60000, 2 * 3600000, 6 * 3600000];
const SEVERITY = { info: 0, watch: 1, warn: 2, severe: 3 };
const BAND_RANK = { low: 0, moderate: 1, elevated: 2, high: 3 };
const DECISION_RANK = { pass: 0, unknown: 1, warn: 2, fail: 3 };
const DEFAULT_ALERT_ON = { score_drop: 10, min_severity: "warn", band_change: true, decision_change: true };

class MonitorError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
const bad = (message, details) => new MonitorError(400, "invalid_input", message, details);

const sha256hex = (s) => crypto.createHash("sha256").update(s).digest("hex");
const iso = (t) => new Date(t).toISOString();
const keyOf = (input) => String(input).trim().toLowerCase().replace(/\s+/g, " ");

// ---- webhook address checks -----------------------------------------------------------------------------------

function v4ToInt(ip) {
  return ip.split(".").reduce((a, o) => a * 256 + Number(o), 0);
}
const V4_BLOCKED = [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]].map(([b, n]) => [v4ToInt(b), n]);

// True for any address a webhook must never reach: private, loopback, link-local, carrier-grade NAT, documentation,
// multicast and reserved ranges, and their IPv6 equivalents (including IPv4-mapped and NAT64 forms).
function isBlockedAddress(ip) {
  const fam = net.isIP(ip);
  if (fam === 4) {
    const x = v4ToInt(ip);
    return V4_BLOCKED.some(([base, bits]) => Math.floor(x / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));
  }
  if (fam !== 6) return true;
  const a = ip.toLowerCase().split("%")[0];
  const mapped = a.match(/^(?:0*:)*:?ffff:(\d+\.\d+\.\d+\.\d+)$/) || a.match(/^::(\d+\.\d+\.\d+\.\d+)$/) || a.match(/^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isBlockedAddress(mapped[1]);
  if (a === "::" || a === "::1") return true;
  const first = parseInt(a.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return true;   // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true;   // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true;   // ff00::/8 multicast
  if (a.startsWith("2001:db8:") || a.startsWith("2001:0db8:")) return true; // documentation
  if (a.startsWith("64:ff9b:")) return true;      // NAT64 in any other form
  return first === 0;                              // ::/8 and other reserved forms
}

function checkWebhookUrl(raw) {
  if (typeof raw !== "string" || raw.length > 500) throw bad("webhook_url must be an https URL of up to 500 characters");
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw bad("webhook_url is not a valid URL");
  }
  if (u.protocol !== "https:") throw bad("webhook_url must use https");
  if (u.username || u.password) throw bad("webhook_url must not carry a user name or password");
  if (u.port && u.port !== "443") throw bad("webhook_url must use the default https port (443)");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && isBlockedAddress(host)) throw bad("webhook_url points at a private or reserved address");
  if (!net.isIP(host) && (!host.includes(".") || /\.(local|localhost|internal|lan|home|corp)$/i.test(host) || /^localhost$/i.test(host))) {
    throw bad("webhook_url must name a public internet host");
  }
  u.hash = "";
  return u.toString();
}

// The default delivery: https POST, 10 s timeout, no redirects, to an address checked after DNS resolution (the
// lookup hook refuses a blocked address, so a name that later resolves somewhere private is still refused).
function httpsDeliver(lookupImpl) {
  const https = require("https");
  const dns = require("dns");
  const lookup = lookupImpl || ((host, cb) => dns.lookup(host, { all: true }, cb));
  return (url, body, headers) => new Promise((resolve) => {
    const u = new URL(url);
    const guarded = (hostname, opts, cb) => {
      lookup(hostname, (err, addrs) => {
        if (err) return cb(err);
        const list = (Array.isArray(addrs) ? addrs : [{ address: addrs, family: net.isIP(addrs) }]);
        if (!list.length || list.some((x) => isBlockedAddress(x.address))) return cb(Object.assign(new Error("webhook host resolves to a private or reserved address"), { code: "EBLOCKED" }));
        if (opts && opts.all) return cb(null, list);
        return cb(null, list[0].address, list[0].family);
      });
    };
    const req = https.request({ hostname: u.hostname.replace(/^\[|\]$/g, ""), port: 443, path: `${u.pathname}${u.search}`, method: "POST", lookup: guarded, timeout: 10000,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "User-Agent": "pmic-supplier-monitor/1", ...headers } }, (res) => {
      res.resume();
      res.on("end", () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ ok: false, status: 0, error: e.code === "EBLOCKED" ? "blocked_address" : (e.code || e.message || "error").toString().slice(0, 40) }));
    req.end(body);
  });
}

function sign(secret, body, nowMs) {
  const t = Math.floor(nowMs / 1000);
  return `t=${t},v1=${crypto.createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

// ---- what changed ---------------------------------------------------------------------------------------------

// The part of a score answer a watch compares and shows.
function snapshotOf(out, nowMs) {
  return {
    uei: out.supplier.uei, name: out.supplier.name,
    score: out.score.value, band: out.score.band, decision: out.score.decision, status: out.score.status,
    confidence: out.score.confidence, coverage_pct: out.score.coverage_pct,
    flags: (out.flags || []).map((f) => ({ severity: f.severity, source: f.source, text: f.text })),
    gaps: ((out.verified && out.verified.gaps) || []).map((g) => `${g.field}: ${g.reason}`).slice(0, 4),
    as_of: out.as_of, scored_at: iso(nowMs), evidence_hash: out.evidence_hash,
  };
}

const flagKey = (f) => `${f.source}|${String(f.text).replace(/\d[\d,.]*/g, "#")}`;

// Compares a new snapshot with what the watch last saw. A provisional snapshot (a record set was not read) can make a
// score look better only because records are missing, so improvements and cleared flags are reported only from a
// full ("ok") read; anything worse is reported from either. Returns the changes and what the watch now remembers.
function diff(prev, cur, alertOn) {
  const a = { ...DEFAULT_ALERT_ON, ...(alertOn || {}) };
  const full = cur.status === "ok";
  const changes = [];
  if (typeof prev.score === "number" && typeof cur.score === "number") {
    const d = cur.score - prev.score;
    if (d <= -a.score_drop) changes.push({ kind: "score_drop", from: prev.score, to: cur.score });
    else if (d >= a.score_drop && full) changes.push({ kind: "score_rise", from: prev.score, to: cur.score });
  }
  if (a.band_change && prev.band && cur.band && prev.band !== cur.band) {
    const worse = BAND_RANK[cur.band] > BAND_RANK[prev.band];
    if (worse || full) changes.push({ kind: worse ? "band_worse" : "band_better", from: prev.band, to: cur.band });
  }
  if (a.decision_change && prev.decision && cur.decision && prev.decision !== cur.decision && cur.decision !== "unknown") {
    const worse = (DECISION_RANK[cur.decision] || 0) > (DECISION_RANK[prev.decision] || 0);
    if (worse || full) changes.push({ kind: worse ? "decision_worse" : "decision_better", from: prev.decision, to: cur.decision });
  }
  const min = SEVERITY[a.min_severity] ?? 2;
  const before = new Map((prev.flags || []).map((f) => [flagKey(f), f]));
  const after = new Map((cur.flags || []).map((f) => [flagKey(f), f]));
  for (const [k, f] of after) {
    const old = before.get(k);
    if (!old && SEVERITY[f.severity] >= min) changes.push({ kind: "new_flag", severity: f.severity, source: f.source, text: f.text });
    else if (old && SEVERITY[f.severity] > SEVERITY[old.severity] && SEVERITY[f.severity] >= min) changes.push({ kind: "flag_escalated", severity: f.severity, source: f.source, from: old.text, to: f.text });
    else if (old && old.text !== f.text && SEVERITY[f.severity] >= min) changes.push({ kind: "flag_changed", severity: f.severity, source: f.source, from: old.text, to: f.text });
  }
  if (full) {
    for (const [k, f] of before) if (!after.has(k) && SEVERITY[f.severity] >= min) changes.push({ kind: "flag_cleared", severity: f.severity, source: f.source, text: f.text });
  }
  // What the watch remembers: the full read as is; from a provisional read only what got worse (so a missing source
  // neither raises the remembered score nor clears its flags, and the same new flag is not reported twice).
  let seen = cur;
  if (!full) {
    const worseScore = typeof cur.score === "number" && (typeof prev.score !== "number" || cur.score < prev.score);
    const flags = [...before.values()];
    for (const [k, f] of after) {
      const i = flags.findIndex((x) => flagKey(x) === k);
      if (i < 0) flags.push(f);
      else if (SEVERITY[f.severity] >= SEVERITY[flags[i].severity]) flags[i] = f;
    }
    seen = {
      ...prev,
      score: worseScore ? cur.score : prev.score,
      band: cur.band && (!prev.band || BAND_RANK[cur.band] > BAND_RANK[prev.band]) ? cur.band : prev.band,
      decision: cur.decision && cur.decision !== "unknown" && (!prev.decision || (DECISION_RANK[cur.decision] || 0) > (DECISION_RANK[prev.decision] || 0)) ? cur.decision : prev.decision,
      flags,
      scored_at: cur.scored_at, status: cur.status,
    };
  }
  return { changes, seen };
}

// ---- the monitor ----------------------------------------------------------------------------------------------

function createMonitor({ dataDir, score, deliver, now = () => Date.now(), gapMs = 5000, log = () => {} }) {
  const file = path.join(dataDir, "supplier-monitor.json");
  let state = { watches: {}, scores: {} };
  let writable = true;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    if (fs.existsSync(file)) state = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.accessSync(dataDir, fs.constants.W_OK);
  } catch (e) {
    writable = false;
    log(`supplier monitor: data dir not usable (${e.code || e.message}); watches are refused`);
  }
  const save = () => {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, file);
  };
  const need = () => {
    if (!writable) throw new MonitorError(400, "monitor_unavailable", "the supplier monitor has no storage on this server; try again later");
  };

  const active = (w, t = now()) => Date.parse(w.expires_at) > t;
  const trackedKeys = () => {
    const t = now();
    const keys = new Set();
    for (const w of Object.values(state.watches)) if (active(w, t)) for (const s of w.suppliers) keys.add(s.key);
    return keys;
  };

  function auth(b) {
    need();
    if (typeof b.watch_id !== "string" || typeof b.manage_token !== "string") throw bad("watch_id and manage_token are required (both strings, as POST /v1/supplier/monitor returned them)");
    const w = state.watches[b.watch_id];
    if (!w || !crypto.timingSafeEqual(Buffer.from(sha256hex(b.manage_token)), Buffer.from(w.token_hash))) {
      throw new MonitorError(400, "watch_not_found", "no watch with this watch_id and manage_token");
    }
    return w;
  }

  function parseAlertOn(x) {
    if (x === undefined) return { ...DEFAULT_ALERT_ON };
    if (!x || typeof x !== "object" || Array.isArray(x)) throw bad("alert_on must be an object: {score_drop?, min_severity?, band_change?, decision_change?}");
    const unknown = Object.keys(x).filter((k) => !(k in DEFAULT_ALERT_ON));
    if (unknown.length) throw bad(`unknown alert_on field(s): ${unknown.join(", ")}`);
    const a = { ...DEFAULT_ALERT_ON, ...x };
    if (!Number.isInteger(a.score_drop) || a.score_drop < 1 || a.score_drop > 100) throw bad("alert_on.score_drop must be a whole number from 1 to 100 (points)");
    if (!(a.min_severity in SEVERITY)) throw bad("alert_on.min_severity must be info, watch, warn or severe");
    if (typeof a.band_change !== "boolean" || typeof a.decision_change !== "boolean") throw bad("alert_on.band_change and decision_change must be true or false");
    return a;
  }

  function parseSuppliers(list, field = "suppliers") {
    if (!Array.isArray(list) || !list.length || list.length > MAX_SUPPLIERS) throw bad(`${field} must be a list of 1-${MAX_SUPPLIERS} suppliers (UEI, LEI, CIK, ticker or exact name)`);
    const out = [];
    for (const [i, s] of list.entries()) {
      if (typeof s !== "string" || !s.trim() || s.length > 120) throw bad(`${field}[${i}] must be a non-empty string of up to 120 characters`);
      const key = keyOf(s);
      if (!out.some((x) => x.key === key)) out.push({ input: s.trim(), key });
    }
    return out;
  }

  const view = (s) => {
    const sc = state.scores[s.key];
    const t = now();
    if (!sc) return { input: s.input, state: "pending", note: "first score not taken yet; scheduled checks start within minutes" };
    if (sc.state === "not_found") return { input: s.input, state: "not_found", reason: sc.error, checked_at: sc.checked_at };
    const base = { input: s.input, state: sc.snapshot ? "scored" : "error" };
    if (sc.snapshot) {
      const age = (t - Date.parse(sc.snapshot.scored_at)) / 3600000;
      Object.assign(base, { ...sc.snapshot, age_hours: Math.round(age * 10) / 10, next_check_at: iso(Date.parse(sc.snapshot.scored_at) + CHECK_MS) });
    }
    if (sc.error) Object.assign(base, { last_error: sc.error, last_error_at: sc.checked_at });
    return base;
  };

  function pushEvent(w, type, payload) {
    const ev = { event_id: crypto.randomBytes(8).toString("hex"), seq: (w.next_seq = (w.next_seq || 0) + 1), type, watch_id: w.id, ...(w.label ? { label: w.label } : {}), at: iso(now()), ...payload };
    w.feed.push(ev);
    if (w.feed.length > FEED_KEEP) w.feed.splice(0, w.feed.length - FEED_KEEP);
    if (w.webhook_url && type !== "supplier.baseline") w.outbox.push({ event: ev, attempts: 0, next_at: now() });
    return ev;
  }

  // A new score for one supplier: compare it for every active watch that has it.
  function apply(key, result, trigger) {
    const t = now();
    const prevScore = state.scores[key];
    if (result.kind === "not_found") state.scores[key] = { state: "not_found", error: result.message, checked_at: iso(t) };
    else if (result.kind === "error") state.scores[key] = { ...(prevScore || {}), state: prevScore && prevScore.snapshot ? "scored" : "error", error: result.message, checked_at: iso(t) };
    else state.scores[key] = { state: "scored", snapshot: result.snapshot, checked_at: iso(t) };
    const events = [];
    for (const w of Object.values(state.watches)) {
      if (!active(w, t)) continue;
      const s = w.suppliers.find((x) => x.key === key);
      if (!s) continue;
      if (result.kind === "not_found") {
        if (w.seen[key] !== "not_found") events.push(pushEvent(w, "supplier.not_found", { supplier: { input: s.input }, reason: result.message }));
        w.seen[key] = "not_found";
      } else if (result.kind === "score") {
        const cur = result.snapshot;
        const prev = w.seen[key];
        if (!prev || prev === "not_found") {
          w.seen[key] = cur;
          events.push(pushEvent(w, "supplier.baseline", { supplier: { input: s.input, uei: cur.uei, name: cur.name }, current: brief(cur), trigger }));
        } else {
          const { changes, seen } = diff(prev, cur, w.alert_on);
          w.seen[key] = seen;
          if (changes.length) events.push(pushEvent(w, "supplier.changed", { supplier: { input: s.input, uei: cur.uei, name: cur.name }, changes, previous: brief(prev), current: brief(cur), trigger }));
        }
      }
      if (!w.ready_sent && w.suppliers.every((x) => w.seen[x.key])) {
        w.ready_sent = true;
        events.push(pushEvent(w, "watch.ready", { suppliers: w.suppliers.map((x) => ({ input: x.input, ...(w.seen[x.key] === "not_found" ? { state: "not_found" } : brief(w.seen[x.key])) })) }));
      }
    }
    return events;
  }
  const brief = (s) => ({ score: s.score, band: s.band, decision: s.decision, status: s.status, confidence: s.confidence, flags: s.flags, scored_at: s.scored_at });

  async function scoreOne(key, input) {
    try {
      const out = await score(input);
      return { kind: "score", snapshot: snapshotOf(out, now()) };
    } catch (e) {
      if (e && (e.code === "supplier_not_found" || e.code === "invalid_input")) return { kind: "not_found", message: String(e.message || "not found").slice(0, 200) };
      return { kind: "error", message: String((e && e.message) || e).slice(0, 200) };
    }
  }

  // Suppliers due a scheduled check: never scored, a full read older than CHECK_MS, or a failed read past its retry.
  function due() {
    const t = now();
    const keys = [];
    const inputs = new Map();
    for (const w of Object.values(state.watches)) if (active(w, t)) for (const s of w.suppliers) if (!inputs.has(s.key)) inputs.set(s.key, s.input);
    for (const [key, input] of inputs) {
      const sc = state.scores[key];
      const last = sc && Date.parse(sc.checked_at || 0);
      const scoredAt = sc && sc.snapshot ? Date.parse(sc.snapshot.scored_at) : 0;
      if (!sc) keys.push({ key, input, prio: 0 });
      else if (sc.state === "not_found") { if (t - last >= CHECK_MS) keys.push({ key, input, prio: 2 }); }
      else if (sc.error && t - last >= ERROR_RETRY_MS && last > scoredAt) keys.push({ key, input, prio: 1 });
      else if (t - scoredAt >= CHECK_MS) keys.push({ key, input, prio: 1 });
    }
    return keys.sort((a, b) => a.prio - b.prio);
  }

  let delivering = false;
  async function deliverDue() {
    if (delivering) return false; // a refresh and the scheduler never deliver the same item twice
    delivering = true;
    try {
      return await deliverDueNow();
    } finally {
      delivering = false;
    }
  }
  async function deliverDueNow() {
    const t = now();
    let changed = false;
    for (const w of Object.values(state.watches)) {
      if (!w.webhook_url || !w.outbox.length) continue;
      const keep = [];
      for (const item of w.outbox) {
        if (item.next_at > t) { keep.push(item); continue; }
        const body = JSON.stringify(item.event);
        const res = await deliver(w.webhook_url, body, { "X-PMIC-Signature": sign(w.webhook_secret, body, now()), "X-PMIC-Event-Id": item.event.event_id, "X-PMIC-Event-Type": item.event.type });
        item.attempts += 1;
        w.delivery = { last_at: iso(now()), last_status: res.status || 0, last_ok: !!res.ok, ...(res.error ? { last_error: res.error } : {}), delivered: (w.delivery && w.delivery.delivered || 0) + (res.ok ? 1 : 0), dropped: (w.delivery && w.delivery.dropped || 0) };
        changed = true;
        if (res.ok) continue;
        if (item.attempts > RETRY_MS.length) { w.delivery.dropped += 1; continue; }
        item.next_at = now() + RETRY_MS[item.attempts - 1];
        keep.push(item);
      }
      w.outbox = keep;
    }
    return changed;
  }

  function housekeeping() {
    const t = now();
    let changed = false;
    for (const [id, w] of Object.entries(state.watches)) {
      const exp = Date.parse(w.expires_at);
      if (t - exp > KEEP_EXPIRED_MS) { delete state.watches[id]; changed = true; continue; }
      if (exp > t && exp - t <= EXPIRY_NOTICE_MS && !w.expiry_notice_for) {
        w.expiry_notice_for = w.expires_at;
        pushEvent(w, "watch.expiring", { expires_at: w.expires_at, renew: "POST /v1/supplier/monitor/renew {watch_id, manage_token} keeps it for another 30 days" });
        changed = true;
      }
    }
    const tracked = trackedKeys();
    for (const k of Object.keys(state.scores)) if (!tracked.has(k)) { delete state.scores[k]; changed = true; }
    return changed;
  }

  let busy = false;
  // One pass of the scheduler: due scores one at a time (gapMs apart, to stay under the sources' rate limits), then
  // due webhook deliveries. Returns how many suppliers it scored.
  async function tick({ maxScores = 10 } = {}) {
    if (!writable || busy) return 0;
    busy = true;
    let n = 0;
    try {
      let changed = housekeeping();
      for (const d of due().slice(0, maxScores)) {
        if (n && gapMs) await new Promise((r) => setTimeout(r, gapMs));
        apply(d.key, await scoreOne(d.key, d.input), "scheduled");
        n += 1;
        changed = true;
        save();
      }
      if (await deliverDue()) changed = true;
      if (changed) save();
    } catch (e) {
      log(`supplier monitor tick: ${e.message}`);
    } finally {
      busy = false;
    }
    return n;
  }

  // ---- routes --------------------------------------------------------------------------------------------------

  const ALLOWED = {
    create: ["suppliers", "webhook_url", "label", "alert_on"],
    status: ["watch_id", "manage_token"],
    refresh: ["watch_id", "manage_token", "suppliers"],
    feed: ["watch_id", "manage_token", "after_seq", "limit"],
    renew: ["watch_id", "manage_token", "webhook_url"],
    delete: ["watch_id", "manage_token"],
  };
  const fields = (name, b) => {
    if (!b || typeof b !== "object" || Array.isArray(b)) throw bad("the body must be a JSON object");
    const unknown = Object.keys(b).filter((k) => !ALLOWED[name].includes(k));
    if (unknown.length) throw bad(`unknown field(s): ${unknown.join(", ")}; this route takes ${ALLOWED[name].join(", ")}`);
  };
  const watchView = (w) => ({
    watch_id: w.id, ...(w.label ? { label: w.label } : {}), created_at: w.created_at, expires_at: w.expires_at, active: active(w),
    webhook: w.webhook_url ? { url: w.webhook_url, pending: w.outbox.length, ...(w.delivery || {}) } : null,
    alert_on: w.alert_on, check_every_hours: CHECK_MS / 3600000, latest_seq: w.next_seq || 0,
    suppliers: w.suppliers.map(view),
  });
  const HOW = {
    freshness: `Each supplier is re-scored every ${CHECK_MS / 3600000} hours; age_hours says how old its score is. POST /v1/supplier/monitor/refresh re-scores up to ${MAX_REFRESH} now (one relay; sources read in the last hour are reused).`,
    alerts: "An alert (supplier.changed) when the score falls by alert_on.score_drop points or more, the band or decision changes, or a flag at or above alert_on.min_severity appears, escalates or changes. A provisional score (a record set was not read) only ever reports what got worse.",
    pricing: `A watch lasts ${WATCH_DAYS} days from the call that creates or renews it; renew with POST /v1/supplier/monitor/renew.`,
  };

  async function create(b) {
    fields("create", b);
    need();
    const suppliers = parseSuppliers(b.suppliers);
    const alertOn = parseAlertOn(b.alert_on);
    const webhook = b.webhook_url === undefined || b.webhook_url === null ? null : checkWebhookUrl(b.webhook_url);
    if (b.label !== undefined && (typeof b.label !== "string" || b.label.length > 80)) throw bad("label must be a string of up to 80 characters");
    const t = now();
    if (Object.values(state.watches).filter((w) => active(w, t)).length >= MAX_WATCHES) throw new MonitorError(400, "monitor_full", `this server holds ${MAX_WATCHES} active watches; try again later`);
    const tracked = trackedKeys();
    const extra = suppliers.filter((s) => !tracked.has(s.key)).length;
    if (tracked.size + extra > MAX_TRACKED) throw new MonitorError(400, "monitor_full", `this server tracks at most ${MAX_TRACKED} distinct suppliers; try fewer`);
    const token = crypto.randomBytes(24).toString("base64url");
    const w = {
      id: `w_${crypto.randomBytes(9).toString("base64url")}`, token_hash: sha256hex(token), label: b.label || null,
      created_at: iso(t), expires_at: iso(t + WATCH_DAYS * DAY), alert_on: alertOn,
      webhook_url: webhook, webhook_secret: webhook ? crypto.randomBytes(24).toString("base64url") : null,
      suppliers, seen: {}, feed: [], outbox: [], next_seq: 0, ready_sent: false, delivery: null,
    };
    state.watches[w.id] = w;
    // Suppliers someone else's watch already scores start from that score (with its own time); the rest are pending.
    for (const s of suppliers) {
      const sc = state.scores[s.key];
      if (sc && sc.snapshot) {
        w.seen[s.key] = sc.snapshot;
        pushEvent(w, "supplier.baseline", { supplier: { input: s.input, uei: sc.snapshot.uei, name: sc.snapshot.name }, current: brief(sc.snapshot), trigger: "existing" });
      } else if (sc && sc.state === "not_found") w.seen[s.key] = "not_found";
    }
    pushEvent(w, "watch.created", { suppliers: suppliers.map((s) => s.input), expires_at: w.expires_at });
    if (suppliers.every((s) => w.seen[s.key])) {
      w.ready_sent = true;
      pushEvent(w, "watch.ready", { suppliers: suppliers.map((x) => ({ input: x.input, ...(w.seen[x.key] === "not_found" ? { state: "not_found" } : brief(w.seen[x.key])) })) });
    }
    save();
    return {
      ...watchView(w), manage_token: token, ...(webhook ? { webhook_secret: w.webhook_secret } : {}),
      keep_safe: "manage_token (and webhook_secret) are shown only now. Anyone holding manage_token can read, refresh, renew or delete this watch.",
      ...(webhook ? { webhook_signature: "Each delivery has X-PMIC-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of \"<t>.<raw body>\" keyed with webhook_secret>, plus X-PMIC-Event-Id and X-PMIC-Event-Type. Reject a delivery whose signature does not match or whose t is more than 5 minutes old." } : {}),
      how_it_works: HOW,
    };
  }

  async function status(b) {
    fields("status", b);
    const w = auth(b);
    return { ...watchView(w), how_it_works: HOW };
  }

  async function refresh(b) {
    fields("refresh", b);
    const w = auth(b);
    if (!active(w)) throw new MonitorError(400, "watch_expired", `this watch expired at ${w.expires_at}; renew it first`);
    let chosen = w.suppliers;
    if (b.suppliers !== undefined) {
      const want = parseSuppliers(b.suppliers).map((s) => s.key);
      chosen = w.suppliers.filter((s) => want.includes(s.key));
      const missing = want.filter((k) => !w.suppliers.some((s) => s.key === k));
      if (missing.length) throw bad(`not in this watch: ${missing.join(", ")}`);
    }
    if (chosen.length > MAX_REFRESH) throw bad(`refresh takes at most ${MAX_REFRESH} suppliers per call; pass suppliers to choose (this watch has ${w.suppliers.length})`);
    const started = now();
    const results = [];
    const events = [];
    for (const s of chosen) {
      const sc = state.scores[s.key];
      const at = sc && sc.snapshot ? Date.parse(sc.snapshot.scored_at) : 0;
      if (at && now() - at < REFRESH_MIN_MS) { results.push({ input: s.input, refreshed: false, reason: `scored ${Math.round((now() - at) / 60000)} min ago; refresh waits ${REFRESH_MIN_MS / 60000} min between reads` }); continue; }
      if (now() - started > REFRESH_BUDGET_MS) { results.push({ input: s.input, refreshed: false, reason: "out of time in this call; call refresh again for it" }); continue; }
      const r = await scoreOne(s.key, s.input);
      events.push(...apply(s.key, r, "refresh"));
      results.push({ input: s.input, refreshed: r.kind === "score", ...(r.kind !== "score" ? { reason: r.message } : {}) });
    }
    save();
    deliverDue().then((c) => { if (c) save(); }).catch(() => {});
    return { ...watchView(w), refreshed: results, alerts: events.filter((e) => e.type === "supplier.changed"), how_it_works: HOW };
  }

  async function feed(b) {
    fields("feed", b);
    const w = auth(b);
    const after = b.after_seq === undefined ? 0 : b.after_seq;
    if (!Number.isInteger(after) || after < 0) throw bad("after_seq must be a whole number (the seq of the last event you have)");
    const limit = b.limit === undefined ? 50 : b.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw bad("limit must be a whole number from 1 to 200");
    const events = w.feed.filter((e) => e.seq > after).slice(0, limit);
    const oldest = w.feed.length ? w.feed[0].seq : null;
    return {
      watch_id: w.id, events, latest_seq: w.next_seq || 0, more: w.feed.some((e) => e.seq > (events.length ? events[events.length - 1].seq : after)),
      ...(oldest && after + 1 < oldest ? { note: `events before seq ${oldest} are no longer kept (the feed keeps the newest ${FEED_KEEP})` } : {}),
    };
  }

  async function renew(b) {
    fields("renew", b);
    const w = auth(b);
    if (b.webhook_url !== undefined) {
      const next = b.webhook_url === null ? null : checkWebhookUrl(b.webhook_url);
      if (next && !w.webhook_secret) w.webhook_secret = crypto.randomBytes(24).toString("base64url");
      w.webhook_url = next;
      if (!next) w.outbox = [];
    }
    const t = now();
    w.expires_at = iso(t + WATCH_DAYS * DAY);
    w.expiry_notice_for = null;
    save();
    const fresh = b.webhook_url && w.webhook_secret ? { webhook_secret: w.webhook_secret } : {};
    return { ...watchView(w), ...fresh, renewed_until: w.expires_at, how_it_works: HOW };
  }

  async function remove(b) {
    fields("delete", b);
    const w = auth(b);
    delete state.watches[w.id];
    housekeeping();
    save();
    return { watch_id: w.id, deleted: true };
  }

  function peek() {
    const t = now();
    const ws = Object.values(state.watches);
    return { storage: writable ? "ok" : "unavailable", watches_active: ws.filter((w) => active(w, t)).length, suppliers_tracked: trackedKeys().size,
      webhooks_pending: ws.reduce((n, w) => n + w.outbox.length, 0), due_now: writable ? due().length : 0 };
  }

  return { create, status, refresh, feed, renew, delete: remove, tick, peek, _state: () => state };
}

module.exports = { createMonitor, diff, snapshotOf, checkWebhookUrl, isBlockedAddress, httpsDeliver, sign, MonitorError,
  WATCH_DAYS, CHECK_MS, MAX_SUPPLIERS, MAX_REFRESH, DEFAULT_ALERT_ON };
