// Change detection (Batch 2.4, 2026-12-07): what changed about one entity between two times.
//
//   POST /v1/changes {entity_id, since, until?, source_ids?, awards?, answers?, limit?}
//
// Four kinds of change, each from data the hub already keeps:
//   data_changes   a series got a new period: its newest new value against the period before it (one line per series,
//                  with how many new periods arrived). "New" means first fetched inside the window (fetch_time), so a
//                  late filing or a backfilled quarter counts once, when it arrived.
//   revisions      a value already held was changed by its source inside the window (observation_revisions).
//   events         dated events for the entity whose event time is in the window, or that first arrived in it
//                  (reported_late: true when the event itself is older than `since`).
//   awards         (awards: true) federal contract awards (USAspending, SAM.gov) whose recipient is this entity:
//                  matched on its UEI, or on its exact name or legal name after suffixes are dropped (lib/registry.js).
//   answer_changes a service's answer about the entity (entity snapshot history, lib/history.js) that changed in the
//                  window: which fields changed, with old and new values for plain values.
// Nothing is inferred: each line cites the row it came from. Read-only.
"use strict";

const { ClientError } = require("./http");
const registry = require("./registry");

const DAY = 86400000;
const MAX_WINDOW_DAYS = 400;
const SOURCE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const AWARD_SOURCES = ["usaspending", "sam"];
const AWARD_ENTITY = "us-procurement";
const MAX_DIFF_PATHS = 25;

function isoArg(body, k, required) {
  const v = body[k];
  if (v === undefined || v === null || v === "") {
    if (required) throw new ClientError(400, "invalid_input", `field '${k}' is required: a date (YYYY-MM-DD) or time (RFC 3339)`, { field: k });
    return null;
  }
  if (typeof v !== "string" || v.length > 32 || !Number.isFinite(Date.parse(v))) throw new ClientError(400, "invalid_input", `field '${k}' must be a date (YYYY-MM-DD) or time (RFC 3339)`, { field: k });
  return new Date(Date.parse(v)).toISOString();
}

function window(body, now) {
  const since = isoArg(body, "since", true);
  const until = isoArg(body, "until", false) || now.toISOString();
  if (since >= until) throw new ClientError(400, "invalid_input", "field 'since' must be before 'until' (default now)", { field: "since" });
  if (since > now.toISOString()) throw new ClientError(400, "invalid_input", "field 'since' is in the future", { field: "since" });
  if (Date.parse(until) - Date.parse(since) > MAX_WINDOW_DAYS * DAY) throw new ClientError(400, "invalid_input", `the window from 'since' to 'until' is at most ${MAX_WINDOW_DAYS} days`, { field: "since" });
  return { since, until };
}

function sourceList(body) {
  const v = body.source_ids;
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || !v.length || v.length > 40 || !v.every((s) => typeof s === "string" && SOURCE_RE.test(s))) throw new ClientError(400, "invalid_input", "field 'source_ids' must be a list of 1 to 40 source ids", { field: "source_ids" });
  return [...new Set(v)];
}

const pct = (v, prev) => (prev === null || prev === undefined || prev === 0 ? null : Math.round(((v - prev) / Math.abs(prev)) * 10000) / 100);
const inList = (col, list) => (list ? ` AND ${col} IN (${list.map(() => "?").join(",")})` : "");
const dateOf = (iso) => iso.slice(0, 10);

function dataChanges(db, entity, w, sources, limit) {
  const rows = db.prepare(`SELECT o.id, o.series_id, o.source_id, o.metric_name, o.metric_value, o.unit, o.observation_time, o.period, o.fetch_time,
      o.source_url, o.revision, s.label, s.frequency, s.polarity
    FROM observations o JOIN series s USING (series_id)
    WHERE o.entity_id = ? AND o.fetch_time > ? AND o.fetch_time <= ?${inList("o.source_id", sources)}
    ORDER BY o.series_id, o.observation_time`).all(entity, w.since, w.until, ...(sources || []));
  const prevOf = db.prepare("SELECT metric_value, observation_time, period FROM observations WHERE series_id = ? AND observation_time < ? ORDER BY observation_time DESC LIMIT 1");
  const oldOf = db.prepare("SELECT revision, metric_value, fetch_time, replaced_at FROM observation_revisions WHERE observation_id = ? AND replaced_at > ? AND replaced_at <= ? ORDER BY revision ASC LIMIT 1");
  const bySeries = new Map();
  const revisions = [];
  for (const r of rows) {
    const old = r.revision > 0 ? oldOf.get(r.id, w.since, w.until) : null;
    if (old) {
      // Revised inside the window: the value before the first revision in the window, against the value now.
      revisions.push({
        series_id: r.series_id, source_id: r.source_id, metric_name: r.metric_name, label: r.label, unit: r.unit,
        observation_time: r.observation_time, period: r.period, value: r.metric_value, previous_value: old.metric_value,
        change_pct: pct(r.metric_value, old.metric_value), revised_at: old.replaced_at, revision: r.revision, source_url: r.source_url,
      });
      continue;
    }
    if (!bySeries.has(r.series_id)) bySeries.set(r.series_id, []);
    bySeries.get(r.series_id).push(r);
  }
  const data = [];
  for (const [, list] of bySeries) {
    const r = list[list.length - 1];
    const prev = prevOf.get(r.series_id, list[0].observation_time);
    // The value before the first new period: what the series said when the window opened.
    data.push({
      series_id: r.series_id, source_id: r.source_id, metric_name: r.metric_name, label: r.label, unit: r.unit, frequency: r.frequency, polarity: r.polarity,
      new_periods: list.length,
      latest: { observation_time: r.observation_time, period: r.period, value: r.metric_value, fetched_at: r.fetch_time, source_url: r.source_url },
      previous: prev ? { observation_time: prev.observation_time, period: prev.period, value: prev.metric_value } : null,
      change_pct: prev ? pct(r.metric_value, prev.metric_value) : null,
      period_before_window: r.observation_time < dateOf(w.since),
    });
  }
  data.sort((a, b) => (a.latest.fetched_at < b.latest.fetched_at ? 1 : a.latest.fetched_at > b.latest.fetched_at ? -1 : a.series_id < b.series_id ? -1 : 1));
  revisions.sort((a, b) => (a.revised_at < b.revised_at ? 1 : -1));
  return { data: data.slice(0, limit), dataTotal: data.length, revisions: revisions.slice(0, limit), revisionsTotal: revisions.length };
}

const eventRow = (w) => ({ detail_json, id, ...r }) => ({ ...r, detail: JSON.parse(detail_json), reported_late: r.event_time < dateOf(w.since) });

function events(db, entity, w, sources, limit) {
  const rows = db.prepare(`SELECT id, source_id, entity_id, event_type, event_time, title, severity, detail_json, source_url, fetch_time FROM events
    WHERE entity_id = ? AND ((event_time >= ? AND event_time <= ?) OR (fetch_time > ? AND fetch_time <= ?))${inList("source_id", sources)}
    ORDER BY event_time DESC, id DESC`).all(entity, dateOf(w.since), w.until, w.since, w.until, ...(sources || [])).map(eventRow(w));
  return { list: rows.slice(0, limit), total: rows.length };
}

// Awards naming this entity as recipient: by UEI when the registry holds one, else by exact name key. Returns null
// when the entity is not in the registry, else {uei, keys, match(event) -> "uei" | "name" | null}.
function awardMatcher(reg, entity) {
  const rec = reg.records.get(entity);
  if (!rec) return null;
  const uei = rec.identifiers.uei || null;
  const keys = new Set(rec.names.map((n) => registry.nameKey(n)).filter((k) => k.length >= 2));
  const match = (e) => {
    const d = e.detail || {};
    const name = d.recipient || d.awardee || d.recipient_name || null;
    const id = d.recipient_uei || d.uei || d.awardee_uei || null;
    if (uei && id && String(id).toUpperCase() === uei) return "uei";
    if (name && keys.has(registry.nameKey(name))) return "name";
    return null;
  };
  return { uei, keys, match };
}

function awards(db, reg, entity, w, limit) {
  const m = awardMatcher(reg, entity);
  if (!m) return { list: [], total: 0, matched_on: null };
  const { uei, keys } = m;
  const rows = db.prepare(`SELECT id, source_id, entity_id, event_type, event_time, title, severity, detail_json, source_url, fetch_time FROM events
    WHERE entity_id = ? AND source_id IN (${AWARD_SOURCES.map(() => "?").join(",")}) AND ((event_time >= ? AND event_time <= ?) OR (fetch_time > ? AND fetch_time <= ?))
    ORDER BY event_time DESC, id DESC`).all(AWARD_ENTITY, ...AWARD_SOURCES, dateOf(w.since), w.until, w.since, w.until).map(eventRow(w));
  const hit = [];
  for (const e of rows) {
    const on = m.match(e);
    if (on) hit.push({ ...e, matched_on: on });
  }
  return { list: hit.slice(0, limit), total: hit.length, matched_on: { uei, names: [...keys] } };
}

// Leaf paths that differ between two answers; old and new values for plain values, a marker for objects and arrays.
function diff(a, b, path = "", out = []) {
  if (out.length >= MAX_DIFF_PATHS) return out;
  const plain = (v) => v === null || typeof v !== "object";
  if (plain(a) || plain(b) || Array.isArray(a) !== Array.isArray(b)) {
    if (JSON.stringify(a) !== JSON.stringify(b)) out.push({ path: path || "$", old: plain(a) ? a : Array.isArray(a) ? `[${a.length} items]` : "{...}", new: plain(b) ? b : Array.isArray(b) ? `[${b.length} items]` : "{...}" });
    return out;
  }
  const keys = Array.isArray(a) ? [...Array(Math.max(a.length, b.length)).keys()] : [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const k of keys) {
    const p = Array.isArray(a) ? `${path}[${k}]` : path ? `${path}.${k}` : String(k);
    const x = a[k];
    const y = b[k];
    if (x === undefined || y === undefined) {
      if (out.length < MAX_DIFF_PATHS) out.push({ path: p, old: x === undefined ? null : plain(x) ? x : "{...}", new: y === undefined ? null : plain(y) ? y : "{...}", ...(x === undefined ? { added: true } : { removed: true }) });
      continue;
    }
    diff(x, y, p, out);
    if (out.length >= MAX_DIFF_PATHS) break;
  }
  return out;
}

function answerChanges(db, entity, w, limit) {
  const rows = db.prepare(`SELECT id, service_id, kind, as_of, content_sha256, previous_sha256, payload_json, first_seen_at FROM entity_snapshots
    WHERE entity_id = ? AND first_seen_at > ? AND first_seen_at <= ? AND previous_sha256 IS NOT NULL ORDER BY first_seen_at DESC, id DESC`).all(entity, w.since, w.until);
  const prevOf = db.prepare("SELECT payload_json, first_seen_at, last_seen_at FROM entity_snapshots WHERE entity_id = ? AND service_id = ? AND kind = ? AND id < ? ORDER BY id DESC LIMIT 1");
  const list = rows.slice(0, limit).map((r) => {
    const p = prevOf.get(entity, r.service_id, r.kind, r.id);
    const fields = p ? diff(JSON.parse(p.payload_json), JSON.parse(r.payload_json)) : [];
    return {
      service_id: r.service_id, kind: r.kind, changed_at: r.first_seen_at, as_of: r.as_of,
      previous_seen: p ? { first_seen_at: p.first_seen_at, last_seen_at: p.last_seen_at } : null,
      content_sha256: r.content_sha256, previous_sha256: r.previous_sha256,
      fields, fields_truncated: fields.length >= MAX_DIFF_PATHS,
    };
  });
  const watched = db.prepare("SELECT service_id, kind, MIN(first_seen_at) first_recorded FROM entity_snapshots WHERE entity_id = ? GROUP BY service_id, kind ORDER BY service_id, kind").all(entity);
  return { list, total: rows.length, watched };
}

function query(db, reg, body, now = new Date()) {
  if (typeof body.entity_id !== "string" || !body.entity_id.trim()) throw new ClientError(400, "invalid_input", "field 'entity_id' is required (an entity_id or any identifier the registry resolves)", { field: "entity_id" });
  const r = registry.resolveOne(reg, body.entity_id);
  if (!r.entity_id) throw new ClientError(400, r.code, r.message, { field: "entity_id" });
  const entity = r.entity_id;
  const w = window(body, now);
  const sources = sourceList(body);
  const limit = body.limit === undefined ? 100 : body.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new ClientError(400, "invalid_input", "field 'limit' must be an integer from 1 to 500 (per section)", { field: "limit" });
  const wantAwards = body.awards === true;
  const wantAnswers = body.answers !== false;
  const view = registry.view(reg, entity);

  const d = dataChanges(db, entity, w, sources, limit);
  const ev = events(db, entity, w, sources, limit);
  const aw = wantAwards ? awards(db, reg, entity, w, limit) : null;
  const ans = wantAnswers ? answerChanges(db, entity, w, limit) : null;
  const notes = [];
  if (ans && !ans.watched.length) notes.push("No service has recorded an answer about this entity yet, so answer_changes is empty by construction: answers are recorded as they are asked for.");
  else if (ans) {
    const later = ans.watched.filter((x) => x.first_recorded > w.since);
    if (later.length) notes.push(`Answer history starts after 'since' for ${later.map((x) => `${x.service_id} ${x.kind}`).slice(0, 5).join(", ")}${later.length > 5 ? " and others" : ""}: a change before it was first recorded is not visible.`);
  }
  if (aw && !aw.matched_on.uei) notes.push("Awards are matched on the recipient's exact name (suffixes such as Corp or Inc ignored); the registry has no UEI for this entity, so an award to a subsidiary under another name is not included.");
  for (const [k, n, shown] of [["data_changes", d.dataTotal, d.data.length], ["revisions", d.revisionsTotal, d.revisions.length], ["events", ev.total, ev.list.length], ...(aw ? [["awards", aw.total, aw.list.length]] : []), ...(ans ? [["answer_changes", ans.total, ans.list.length]] : [])]) {
    if (n > shown) notes.push(`${k}: ${shown} of ${n} shown ('limit' ${limit}); narrow the window or raise 'limit'.`);
  }
  return {
    entity: { entity_id: entity, name: view.name, entity_type: view.entity_type, identifiers: { lei: view.identifiers.lei, cik: view.identifiers.cik, uei: view.identifiers.uei } },
    entity_resolution: { input: body.entity_id, entity_id: entity, matched_on: r.matched_on || null },
    window: { since: w.since, until: w.until },
    filters: { source_ids: sources, awards: wantAwards, answers: wantAnswers, limit },
    summary: {
      data_changes: d.dataTotal, revisions: d.revisionsTotal, events: ev.total,
      high_severity_events: ev.list.filter((e) => e.severity === "high").length,
      ...(aw ? { awards: aw.total, award_value_usd: aw.list.reduce((s, e) => s + (Number(e.detail && e.detail.amount_usd) || 0), 0) } : {}),
      ...(ans ? { answer_changes: ans.total } : {}),
      changed: d.dataTotal + d.revisionsTotal + ev.total + (aw ? aw.total : 0) + (ans ? ans.total : 0) > 0,
    },
    data_changes: d.data,
    revisions: d.revisions,
    events: ev.list,
    ...(aw ? { awards: aw.list, award_matching: aw.matched_on } : {}),
    ...(ans ? { answer_changes: ans.list, answers_watched: ans.watched } : {}),
    notes,
  };
}

module.exports = { query, diff, awardMatcher, isoArg, MAX_WINDOW_DAYS, AWARD_SOURCES, AWARD_ENTITY };
