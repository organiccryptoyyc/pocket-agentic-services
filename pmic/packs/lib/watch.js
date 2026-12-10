// POST /v1/watch and its management routes (plan Batch 4.2, R18): a watch on up to 25 targets of one PMIC pack.
// A target is a scored brief ({vertical, entity_id?}) or, on packs with /v1/changes, a company's or topic's new dated
// events ({entity_id}). The server re-checks every target every 6 hours and, when a brief's score, label or risk
// flags move past the watch's thresholds or new events arrive, records an alert in the watch's feed and POSTs it,
// HMAC-signed, to the watch's webhook. The supplier pack keeps its own /v1/supplier/monitor (lib/supplier-monitor.js);
// this module reuses its webhook address checks, signing and delivery unchanged.
//
//   POST /v1/watch          {targets, webhook_url?, label?, alert_on?}   create; returns watch_id, manage_token and
//                           webhook_secret once (only the token's SHA-256 and the secret are kept)
//   POST /v1/watch/status   {watch_id, manage_token}                     each target's last check and its age
//   POST /v1/watch/refresh  {watch_id, manage_token, targets?}           re-check up to MAX_REFRESH targets now
//   POST /v1/watch/feed     {watch_id, manage_token, after_seq?, limit?} the alerts (poll instead of a webhook)
//   POST /v1/watch/renew    {watch_id, manage_token, webhook_url?}       another WATCH_DAYS from now
//   POST /v1/watch/delete   {watch_id, manage_token}
//
// Webhooks: as the supplier monitor's (https on 443 to public addresses only, checked again on every delivery; no
// redirects; X-PMIC-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">; retried after 1 min, 5 min,
// 30 min, 2 h and 6 h, then dropped, the feed keeping the alert either way).
//
// State is one JSON file in dataDir, written temp-file + rename. Pure apart from deps:
//   resolve(target, i) -> {key, kind: "brief" | "events", target, name}   (throws a client error for a bad target)
//   check(t, since)    -> brief: {snapshot}; events: {items: [{ref, ...}]} (items that arrived since `since`)
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { checkWebhookUrl, sign, MonitorError } = require("./supplier-monitor");

const WATCH_DAYS = 30;
const DAY = 86400000;
const CHECK_MS = 6 * 3600000;         // a scheduled check per target
const ERROR_RETRY_MS = 3600000;       // a target whose check failed is tried again after an hour
const REFRESH_MIN_MS = 10 * 60000;    // refresh does not re-check a target checked in the last 10 minutes
const REFRESH_BUDGET_MS = 20000;      // refresh stops starting new checks after 20 s (relay timeout is 30 s)
const EVENTS_BASELINE_MS = 7 * DAY;   // an events target's first check reads the last 7 days, as its baseline
const EVENTS_OVERLAP_MS = 3600000;    // later checks overlap the previous one by an hour (refs drop repeats)
const MAX_REFS = 500;
const MAX_REFRESH = 5;
const MAX_TARGETS = 25;
const MAX_WATCHES = 200;
const MAX_TRACKED = 300;
const MAX_ALERT_ITEMS = 25;
const FEED_KEEP = 200;
const KEEP_EXPIRED_MS = 7 * DAY;
const EXPIRY_NOTICE_MS = 3 * DAY;
const RETRY_MS = [60000, 5 * 60000, 30 * 60000, 2 * 3600000, 6 * 3600000];
const EVENT_SEVERITY = { low: 0, medium: 1, high: 2 };
const DEFAULT_ALERT_ON = { score_move: 10, label_change: true, flags: true, min_event_severity: "medium" };

const bad = (message, details) => new MonitorError(400, "invalid_input", message, details);
const sha256hex = (s) => crypto.createHash("sha256").update(s).digest("hex");
const iso = (t) => new Date(t).toISOString();

// ---- what changed ---------------------------------------------------------------------------------------------

// The part of a brief a watch compares and shows.
function briefSnapshot(out, nowMs) {
  return {
    title: out.title || null, score: typeof out.score === "number" ? out.score : null, label: out.label ?? null,
    status: out.status || null, trend: out.trend ?? null, confidence: out.confidence ?? null,
    risk_flags: [...new Set(out.risk_flags || [])].sort(), summary: typeof out.summary === "string" ? out.summary.slice(0, 300) : null,
    as_of: out.as_of || null, checked_at: iso(nowMs),
  };
}

// Compares a brief with what the watch last saw. A brief whose status is not "ok" (its inputs were stale or missing)
// can move only because data is missing, so from such a read only new flags are reported and nothing is remembered
// but those flags. Returns the changes and what the watch now remembers.
function briefDiff(prev, cur, alertOn) {
  const a = { ...DEFAULT_ALERT_ON, ...(alertOn || {}) };
  const full = cur.status === "ok";
  const changes = [];
  if (full && typeof prev.score === "number" && typeof cur.score === "number") {
    const d = Math.round((cur.score - prev.score) * 10) / 10;
    if (Math.abs(d) >= a.score_move) changes.push({ kind: d < 0 ? "score_down" : "score_up", from: prev.score, to: cur.score, points: d });
  }
  if (full && a.label_change && prev.label && cur.label && prev.label !== cur.label) changes.push({ kind: "label_changed", from: prev.label, to: cur.label });
  const before = new Set(prev.risk_flags || []);
  const after = new Set(cur.risk_flags || []);
  if (a.flags) {
    for (const f of after) if (!before.has(f)) changes.push({ kind: "flag_raised", flag: f });
    if (full) for (const f of before) if (!after.has(f)) changes.push({ kind: "flag_cleared", flag: f });
  }
  if (full && prev.status && prev.status !== "ok") changes.push({ kind: "status_restored", from: prev.status, to: cur.status });
  else if (!full && prev.status === "ok") changes.push({ kind: "status_degraded", from: prev.status, to: cur.status });
  const seen = full ? cur : { ...prev, risk_flags: [...new Set([...before, ...after])].sort(), status: cur.status, checked_at: cur.checked_at };
  return { changes, seen };
}

// ---- the watch store ------------------------------------------------------------------------------------------

function createWatch({ dataDir, service, resolve, check, deliver, now = () => Date.now(), gapMs = 2000, log = () => {} }) {
  const file = path.join(dataDir, "watch.json");
  let state = { watches: {}, checks: {} };
  let writable = true;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    if (fs.existsSync(file)) state = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.accessSync(dataDir, fs.constants.W_OK);
  } catch (e) {
    writable = false;
    log(`watch: data dir not usable (${e.code || e.message}); watches are refused`);
  }
  const save = () => {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, file);
  };
  const need = () => {
    if (!writable) throw new MonitorError(400, "watch_unavailable", "watches have no storage on this server; try again later");
  };

  const active = (w, t = now()) => Date.parse(w.expires_at) > t;
  const trackedKeys = () => {
    const t = now();
    const keys = new Set();
    for (const w of Object.values(state.watches)) if (active(w, t)) for (const x of w.targets) keys.add(x.key);
    return keys;
  };

  function auth(b) {
    need();
    if (typeof b.watch_id !== "string" || typeof b.manage_token !== "string") throw bad("watch_id and manage_token are required (both strings, as POST /v1/watch returned them)");
    const w = state.watches[b.watch_id];
    if (!w || !crypto.timingSafeEqual(Buffer.from(sha256hex(b.manage_token)), Buffer.from(w.token_hash))) {
      throw new MonitorError(400, "watch_not_found", "no watch with this watch_id and manage_token");
    }
    return w;
  }

  function parseAlertOn(x) {
    if (x === undefined) return { ...DEFAULT_ALERT_ON };
    if (!x || typeof x !== "object" || Array.isArray(x)) throw bad("alert_on must be an object: {score_move?, label_change?, flags?, min_event_severity?}");
    const unknown = Object.keys(x).filter((k) => !(k in DEFAULT_ALERT_ON));
    if (unknown.length) throw bad(`unknown alert_on field(s): ${unknown.join(", ")}`);
    const a = { ...DEFAULT_ALERT_ON, ...x };
    if (typeof a.score_move !== "number" || !Number.isFinite(a.score_move) || a.score_move < 1 || a.score_move > 100) throw bad("alert_on.score_move must be a number from 1 to 100 (points, up or down)");
    if (typeof a.label_change !== "boolean" || typeof a.flags !== "boolean") throw bad("alert_on.label_change and flags must be true or false");
    if (!(a.min_event_severity in EVENT_SEVERITY)) throw bad("alert_on.min_event_severity must be low, medium or high");
    return a;
  }

  async function parseTargets(list, field = "targets") {
    if (!Array.isArray(list) || !list.length || list.length > MAX_TARGETS) {
      throw bad(`${field} must be a list of 1-${MAX_TARGETS} targets: {vertical, entity_id?} for a brief, or {entity_id} for new events`);
    }
    const out = [];
    for (const [i, x] of list.entries()) {
      if (!x || typeof x !== "object" || Array.isArray(x)) throw bad(`${field}[${i}] must be an object: {vertical, entity_id?} or {entity_id}`, { field: `${field}[${i}]` });
      const t = await resolve(x, `${field}[${i}]`);
      if (!out.some((y) => y.key === t.key)) out.push(t);
    }
    return out;
  }
  const matchTargets = async (w, list) => {
    const want = await parseTargets(list);
    const missing = want.filter((t) => !w.targets.some((x) => x.key === t.key));
    if (missing.length) throw bad(`not in this watch: ${missing.map((t) => JSON.stringify(t.target)).join(", ")}`);
    return w.targets.filter((x) => want.some((t) => t.key === x.key));
  };

  const view = (x) => {
    const c = state.checks[x.key];
    const base = { target: x.target, kind: x.kind, ...(x.name ? { name: x.name } : {}) };
    if (!c || !c.checked_ok_at) {
      return { ...base, state: c && c.error ? "error" : "pending", ...(c && c.error ? { last_error: c.error, last_error_at: c.checked_at } : { note: "first check not taken yet; scheduled checks start within minutes" }) };
    }
    const age = (now() - Date.parse(c.checked_ok_at)) / 3600000;
    return {
      ...base, state: "checked", checked_at: c.checked_ok_at, age_hours: Math.round(age * 10) / 10, next_check_at: iso(Date.parse(c.checked_ok_at) + CHECK_MS),
      ...(x.kind === "brief" ? { current: c.snapshot } : { events_since: iso(Date.parse(c.cursor) - EVENTS_BASELINE_MS), events_seen: (c.refs || []).length }),
      ...(c.error ? { last_error: c.error, last_error_at: c.checked_at } : {}),
    };
  };

  function pushEvent(w, type, payload) {
    const ev = { event_id: crypto.randomBytes(8).toString("hex"), seq: (w.next_seq = (w.next_seq || 0) + 1), type, service, watch_id: w.id, ...(w.label ? { label: w.label } : {}), at: iso(now()), ...payload };
    w.feed.push(ev);
    if (w.feed.length > FEED_KEEP) w.feed.splice(0, w.feed.length - FEED_KEEP);
    if (w.webhook_url && type !== "target.baseline") w.outbox.push({ event: ev, attempts: 0, next_at: now() });
    return ev;
  }

  const readyIfDone = (w) => {
    if (w.ready_sent || !w.targets.every((x) => w.seen[x.key])) return null;
    w.ready_sent = true;
    return pushEvent(w, "watch.ready", { targets: w.targets.map((x) => ({ target: x.target, kind: x.kind, ...(x.kind === "brief" ? { current: w.seen[x.key] } : { events_seen: (state.checks[x.key].refs || []).length }) })) });
  };

  // One check's result for one target: update the shared check record, then compare it for every active watch.
  function apply(x, result, trigger) {
    const t = now();
    const prevCheck = state.checks[x.key] || {};
    if (result.error) {
      state.checks[x.key] = { ...prevCheck, error: result.error, checked_at: iso(t) };
      return [];
    }
    const events = [];
    if (x.kind === "brief") {
      state.checks[x.key] = { snapshot: result.snapshot, checked_at: iso(t), checked_ok_at: iso(t) };
      for (const w of Object.values(state.watches)) {
        if (!active(w, t) || !w.targets.some((y) => y.key === x.key)) continue;
        const prev = w.seen[x.key];
        if (!prev) {
          w.seen[x.key] = result.snapshot;
          events.push(pushEvent(w, "target.baseline", { target: x.target, kind: "brief", ...(x.name ? { name: x.name } : {}), current: result.snapshot, trigger }));
        } else {
          const { changes, seen } = briefDiff(prev, result.snapshot, w.alert_on);
          w.seen[x.key] = seen;
          if (changes.length) events.push(pushEvent(w, "target.changed", { target: x.target, kind: "brief", ...(x.name ? { name: x.name } : {}), changes, previous: prev, current: result.snapshot, trigger }));
        }
        const r = readyIfDone(w);
        if (r) events.push(r);
      }
      return events;
    }
    // events: items not seen before are new; the first check only records what is already there.
    const refs = new Set(prevCheck.refs || []);
    const first = !prevCheck.checked_ok_at;
    const fresh = result.items.filter((it) => !refs.has(it.ref));
    const allRefs = [...(prevCheck.refs || []), ...fresh.map((it) => it.ref)].slice(-MAX_REFS);
    state.checks[x.key] = { cursor: iso(t), refs: allRefs, checked_at: iso(t), checked_ok_at: iso(t) };
    for (const w of Object.values(state.watches)) {
      if (!active(w, t) || !w.targets.some((y) => y.key === x.key)) continue;
      if (!w.seen[x.key] || first) {
        if (!w.seen[x.key]) {
          w.seen[x.key] = { since: iso(t) };
          events.push(pushEvent(w, "target.baseline", { target: x.target, kind: "events", ...(x.name ? { name: x.name } : {}), recent_events_7d: result.items.length, trigger }));
        }
      } else {
        const min = EVENT_SEVERITY[w.alert_on.min_event_severity] ?? 1;
        const items = fresh.filter((it) => (EVENT_SEVERITY[it.severity] ?? 0) >= min);
        if (items.length) {
          events.push(pushEvent(w, "target.events", {
            target: x.target, kind: "events", ...(x.name ? { name: x.name } : {}), count: items.length,
            items: items.slice(0, MAX_ALERT_ITEMS), ...(items.length > MAX_ALERT_ITEMS ? { more: items.length - MAX_ALERT_ITEMS } : {}), trigger,
          }));
        }
      }
      const r = readyIfDone(w);
      if (r) events.push(r);
    }
    return events;
  }

  async function checkOne(x) {
    try {
      const c = state.checks[x.key];
      const since = x.kind === "events"
        ? iso(c && c.checked_ok_at ? Date.parse(c.cursor) - EVENTS_OVERLAP_MS : now() - EVENTS_BASELINE_MS)
        : null;
      const r = await check(x, since);
      return x.kind === "brief" ? { snapshot: briefSnapshot(r, now()) } : { items: r.items || [] };
    } catch (e) {
      return { error: String((e && e.message) || e).slice(0, 200) };
    }
  }

  // Targets due a scheduled check: never checked, a good check older than CHECK_MS, or a failed one past its retry.
  function due() {
    const t = now();
    const byKey = new Map();
    for (const w of Object.values(state.watches)) if (active(w, t)) for (const x of w.targets) if (!byKey.has(x.key)) byKey.set(x.key, x);
    const out = [];
    for (const x of byKey.values()) {
      const c = state.checks[x.key];
      const ok = c && c.checked_ok_at ? Date.parse(c.checked_ok_at) : 0;
      const last = c ? Date.parse(c.checked_at || 0) : 0;
      if (!c) out.push({ x, prio: 0 });
      else if (c.error && last > ok && t - last >= ERROR_RETRY_MS) out.push({ x, prio: 1 });
      else if (!(c.error && last > ok) && t - ok >= CHECK_MS) out.push({ x, prio: 1 });
    }
    return out.sort((a, b) => a.prio - b.prio).map((d) => d.x);
  }

  let delivering = false;
  async function deliverDue() {
    if (delivering) return false; // a refresh and the scheduler never deliver the same item twice
    delivering = true;
    try {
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
          const d = w.delivery || {};
          w.delivery = { last_at: iso(now()), last_status: res.status || 0, last_ok: !!res.ok, ...(res.error ? { last_error: res.error } : {}), delivered: (d.delivered || 0) + (res.ok ? 1 : 0), dropped: d.dropped || 0 };
          changed = true;
          if (res.ok) continue;
          if (item.attempts > RETRY_MS.length) { w.delivery.dropped += 1; continue; }
          item.next_at = now() + RETRY_MS[item.attempts - 1];
          keep.push(item);
        }
        w.outbox = keep;
      }
      return changed;
    } finally {
      delivering = false;
    }
  }

  function housekeeping() {
    const t = now();
    let changed = false;
    for (const [id, w] of Object.entries(state.watches)) {
      const exp = Date.parse(w.expires_at);
      if (t - exp > KEEP_EXPIRED_MS) { delete state.watches[id]; changed = true; continue; }
      if (exp > t && exp - t <= EXPIRY_NOTICE_MS && !w.expiry_notice_for) {
        w.expiry_notice_for = w.expires_at;
        pushEvent(w, "watch.expiring", { expires_at: w.expires_at, renew: `POST /v1/watch/renew {watch_id, manage_token} keeps it for another ${WATCH_DAYS} days` });
        changed = true;
      }
    }
    const tracked = trackedKeys();
    for (const k of Object.keys(state.checks)) if (!tracked.has(k)) { delete state.checks[k]; changed = true; }
    return changed;
  }

  let busy = false;
  // One pass of the scheduler: due checks one at a time (gapMs apart), then due webhook deliveries.
  async function tick({ maxChecks = 20 } = {}) {
    if (!writable || busy) return 0;
    busy = true;
    let n = 0;
    try {
      let changed = housekeeping();
      for (const x of due().slice(0, maxChecks)) {
        if (n && gapMs) await new Promise((r) => setTimeout(r, gapMs));
        apply(x, await checkOne(x), "scheduled");
        n += 1;
        changed = true;
        save();
      }
      if (await deliverDue()) changed = true;
      if (changed) save();
    } catch (e) {
      log(`watch tick: ${e.message}`);
    } finally {
      busy = false;
    }
    return n;
  }

  // ---- routes --------------------------------------------------------------------------------------------------

  const ALLOWED = {
    create: ["targets", "webhook_url", "label", "alert_on"],
    status: ["watch_id", "manage_token"],
    refresh: ["watch_id", "manage_token", "targets"],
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
    watch_id: w.id, service, ...(w.label ? { label: w.label } : {}), created_at: w.created_at, expires_at: w.expires_at, active: active(w),
    webhook: w.webhook_url ? { url: w.webhook_url, pending: w.outbox.length, ...(w.delivery || {}) } : null,
    alert_on: w.alert_on, check_every_hours: CHECK_MS / 3600000, latest_seq: w.next_seq || 0,
    targets: w.targets.map(view),
  });
  const HOW = {
    freshness: `Each target is re-checked every ${CHECK_MS / 3600000} hours; age_hours says how old its check is. POST /v1/watch/refresh re-checks up to ${MAX_REFRESH} now (one relay).`,
    alerts: "target.changed when a brief's score moves by alert_on.score_move points or more (up or down), its label changes, or a risk flag is raised or cleared (alert_on.flags); a brief whose status is not ok reports only new flags. target.events when new dated events at or above alert_on.min_event_severity arrive for an {entity_id} target.",
    pricing: `A watch lasts ${WATCH_DAYS} days from the call that creates or renews it; renew with POST /v1/watch/renew.`,
  };

  async function create(b) {
    fields("create", b);
    need();
    const targets = await parseTargets(b.targets);
    const alertOn = parseAlertOn(b.alert_on);
    const webhook = b.webhook_url === undefined || b.webhook_url === null ? null : checkWebhookUrl(b.webhook_url);
    if (b.label !== undefined && (typeof b.label !== "string" || b.label.length > 80)) throw bad("label must be a string of up to 80 characters");
    const t = now();
    if (Object.values(state.watches).filter((w) => active(w, t)).length >= MAX_WATCHES) throw new MonitorError(400, "watch_full", `this server holds ${MAX_WATCHES} active watches; try again later`);
    const tracked = trackedKeys();
    if (tracked.size + targets.filter((x) => !tracked.has(x.key)).length > MAX_TRACKED) throw new MonitorError(400, "watch_full", `this server tracks at most ${MAX_TRACKED} distinct targets; try fewer`);
    const token = crypto.randomBytes(24).toString("base64url");
    const w = {
      id: `w_${crypto.randomBytes(9).toString("base64url")}`, token_hash: sha256hex(token), label: b.label || null,
      created_at: iso(t), expires_at: iso(t + WATCH_DAYS * DAY), alert_on: alertOn,
      webhook_url: webhook, webhook_secret: webhook ? crypto.randomBytes(24).toString("base64url") : null,
      targets, seen: {}, feed: [], outbox: [], next_seq: 0, ready_sent: false, delivery: null,
    };
    state.watches[w.id] = w;
    // Targets another watch already checks start from that check (with its own time); the rest are pending.
    for (const x of targets) {
      const c = state.checks[x.key];
      if (!c || !c.checked_ok_at) continue;
      if (x.kind === "brief") {
        w.seen[x.key] = c.snapshot;
        pushEvent(w, "target.baseline", { target: x.target, kind: "brief", ...(x.name ? { name: x.name } : {}), current: c.snapshot, trigger: "existing" });
      } else {
        w.seen[x.key] = { since: iso(t) };
        pushEvent(w, "target.baseline", { target: x.target, kind: "events", ...(x.name ? { name: x.name } : {}), events_seen: (c.refs || []).length, trigger: "existing" });
      }
    }
    pushEvent(w, "watch.created", { targets: targets.map((x) => x.target), expires_at: w.expires_at });
    readyIfDone(w);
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
    const chosen = b.targets === undefined ? w.targets : await matchTargets(w, b.targets);
    if (chosen.length > MAX_REFRESH) throw bad(`refresh takes at most ${MAX_REFRESH} targets per call; pass targets to choose (this watch has ${w.targets.length})`);
    const started = now();
    const results = [];
    const events = [];
    for (const x of chosen) {
      const c = state.checks[x.key];
      const at = c && c.checked_ok_at ? Date.parse(c.checked_ok_at) : 0;
      if (at && now() - at < REFRESH_MIN_MS) { results.push({ target: x.target, refreshed: false, reason: `checked ${Math.round((now() - at) / 60000)} min ago; refresh waits ${REFRESH_MIN_MS / 60000} min between checks` }); continue; }
      if (now() - started > REFRESH_BUDGET_MS) { results.push({ target: x.target, refreshed: false, reason: "out of time in this call; call refresh again for it" }); continue; }
      const r = await checkOne(x);
      events.push(...apply(x, r, "refresh"));
      results.push({ target: x.target, refreshed: !r.error, ...(r.error ? { reason: r.error } : {}) });
    }
    save();
    deliverDue().then((ch) => { if (ch) save(); }).catch(() => {});
    return { ...watchView(w), refreshed: results, alerts: events.filter((e) => e.watch_id === w.id && (e.type === "target.changed" || e.type === "target.events")), how_it_works: HOW };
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
    w.expires_at = iso(now() + WATCH_DAYS * DAY);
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
    return { storage: writable ? "ok" : "unavailable", watches_active: ws.filter((w) => active(w, t)).length, targets_tracked: trackedKeys().size,
      webhooks_pending: ws.reduce((n, w) => n + w.outbox.length, 0), due_now: writable ? due().length : 0 };
  }

  return { create, status, refresh, feed, renew, delete: remove, tick, peek, _state: () => state };
}

module.exports = { createWatch, briefDiff, briefSnapshot, WATCH_DAYS, CHECK_MS, MAX_TARGETS, MAX_REFRESH, DEFAULT_ALERT_ON };
