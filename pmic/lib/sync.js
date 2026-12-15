// Collector -> hub replication, the same shape as the TCS-6 Pi collector pushing evidence to
// the Hetzner box: the Pi pushes normalized observations, revisions and events (never raw
// payloads) to the hub's private ingest listener with a bearer token. The hub has the same
// config, applies its own retention, and rescores what it received, so the service packs on the
// hub read exactly what the Pi computed.
"use strict";

const http = require("http");
const crypto = require("crypto");
const { sendJson, readJsonBody, ClientError } = require("./http");
const { tx, kvGet, kvSet, syncCatalog } = require("./db");
const { rescoreAll } = require("./collect");
const { applyBatch: applyPricebank } = require("./pricebank");
const attest = require("./attest");

const BATCH = Number(process.env.PMIC_PUSH_BATCH || 2000);
// Reference lists (Batch 7.3): whole lists a pack screens against, kept by the collector (kv key) and sent with the
// last request of a push whenever they change. The hub keeps each as kv reflist:<name>, served by POST /v1/reflist.
const REFLISTS = { uflpa: "supplychain:uflpa_list" };
const REFLIST_MAX = 20000;
function reflistsToSend(db) {
  const sent = kvGet(db, "push_reflists") || {};
  const out = {};
  for (const [name, key] of Object.entries(REFLISTS)) {
    const v = kvGet(db, key);
    if (v && Array.isArray(v.list) && v.sha256 !== sent[name]) out[name] = v;
  }
  return Object.keys(out).length ? out : null;
}
const MAX_SYNC_BYTES = 8 * 1024 * 1024;
const OBS_COLS = ["source_id", "series_id", "entity_id", "metric_name", "metric_value", "unit", "observation_time", "period", "fetch_time", "source_url",
  "raw_sha256", "transform_version", "retention_class", "confidence_score", "qc_flags", "revision", "updated_at"];
const EVT_COLS = ["source_id", "external_id", "entity_id", "event_type", "event_time", "title", "severity", "detail_json", "source_url", "raw_sha256",
  "fetch_time", "retention_class", "updated_at"];

// Cursor-paged reads: (updated_at, id) so thousands of rows sharing one timestamp page cleanly.
function page(db, table, cols, cursor) {
  return db.prepare(`SELECT id, ${cols.join(", ")} FROM ${table} WHERE updated_at > ? OR (updated_at = ? AND id > ?) ORDER BY updated_at, id LIMIT ?`)
    .all(cursor.t, cursor.t, cursor.id, BATCH);
}

async function push(db, { url, token, fetchImpl = fetch, statusExtra = {}, resendEvents = false, resendSources = [] } = {}) {
  if (!url || !token) throw new Error("PMIC_PUSH_URL and PMIC_PUSH_TOKEN are required to push");
  const cur = kvGet(db, "push_cursor") || { obs: { t: "", id: 0 }, evt: { t: "", id: 0 } };
  // --resend-events: send every stored event again (events skipped by a hub that lagged the Pi).
  if (resendEvents) cur.evt = { t: "", id: 0 };
  let sent = { observations: 0, events: 0, requests: 0 };
  // Series the hub didn't know yet (its catalog lagged the Pi's) are resent from scratch on every
  // push until the hub accepts them, since the cursor has already moved past their rows.
  const post = async (body) => {
    const res = await fetchImpl(url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`hub answered HTTP ${res.status}: ${text.slice(0, 300)}`);
    sent.requests++;
    let r = {};
    try { r = JSON.parse(text); } catch { r = {}; }
    // Events for entities the hub didn't know yet are resent the same way, by entity.
    if (Array.isArray(r.unknown_entities) && r.unknown_entities.length) kvSet(db, "push_unknown_entities", [...new Set([...(kvGet(db, "push_unknown_entities") || []), ...r.unknown_entities])]);
    return Array.isArray(r.unknown_series) ? r.unknown_series : [];
  };
  const unknownEntities = kvGet(db, "push_unknown_entities") || [];
  if (unknownEntities.length) {
    kvSet(db, "push_unknown_entities", []);
    const rows = db.prepare(`SELECT id, ${EVT_COLS.join(", ")} FROM events WHERE entity_id IN (${unknownEntities.map(() => "?").join(",")}) ORDER BY id`).all(...unknownEntities);
    for (let i = 0; i < rows.length; i += BATCH) {
      const chunk = rows.slice(i, i + BATCH);
      await post({ pushed_at: new Date().toISOString(), observations: [], revisions: [], events: chunk.map(({ id, ...r }) => r), collector_status: null });
      sent.events += chunk.length;
    }
  }
  // --resend-source: queue every series of these sources for a full resend (one-off repair).
  if (resendSources.length) {
    const ids = db.prepare(`SELECT DISTINCT series_id FROM observations WHERE source_id IN (${resendSources.map(() => "?").join(",")})`).all(...resendSources).map((r) => r.series_id);
    kvSet(db, "push_unknown_series", [...new Set([...(kvGet(db, "push_unknown_series") || []), ...ids])]);
  }
  const unknown = new Set(kvGet(db, "push_unknown_series") || []);
  if (unknown.size) {
    const ids = [...unknown];
    const rows = db.prepare(`SELECT id, ${OBS_COLS.join(", ")} FROM observations WHERE series_id IN (${ids.map(() => "?").join(",")}) ORDER BY id`).all(...ids);
    const still = new Set();
    for (let i = 0; i < rows.length; i += BATCH) {
      const chunk = rows.slice(i, i + BATCH);
      for (const id of await post({ pushed_at: new Date().toISOString(), observations: chunk.map(({ id, ...r }) => r), revisions: [], events: [], collector_status: null })) still.add(id);
      sent.observations += chunk.length;
    }
    kvSet(db, "push_unknown_series", [...still]);
  }
  for (;;) {
    const obs = page(db, "observations", OBS_COLS, cur.obs);
    const evt = page(db, "events", EVT_COLS, cur.evt);
    const revIds = obs.map((o) => o.id);
    const revisions = revIds.length
      ? db.prepare(`SELECT o.source_id, o.entity_id, o.observation_time, o.metric_name, r.revision, r.metric_value, r.fetch_time, r.raw_sha256, r.replaced_at
          FROM observation_revisions r JOIN observations o ON o.id = r.observation_id WHERE r.observation_id IN (${revIds.map(() => "?").join(",")})`).all(...revIds)
      : [];
    const last = obs.length < BATCH && evt.length < BATCH;
    const reflists = last ? reflistsToSend(db) : null;
    const body = {
      pushed_at: new Date().toISOString(),
      observations: obs.map(({ id, ...r }) => r),
      revisions,
      events: evt.map(({ id, ...r }) => r),
      ...(reflists ? { reflists } : {}),
      collector_status: last ? { last_collect: kvGet(db, "last_collect"), maintenance_last: kvGet(db, "maintenance_last"), open_alerts: db.prepare("SELECT kind, source_id, series_id, detail, last_seen, count FROM alerts WHERE resolved_at IS NULL ORDER BY last_seen DESC LIMIT 200").all(), ...statusExtra } : null,
    };
    if (!obs.length && !evt.length && sent.requests > 0) break;
    const missing = await post(body);
    if (reflists) {
      kvSet(db, "push_reflists", { ...(kvGet(db, "push_reflists") || {}), ...Object.fromEntries(Object.entries(reflists).map(([n, v]) => [n, v.sha256])) });
      sent.reflists = Object.keys(reflists);
    }
    if (missing.length) kvSet(db, "push_unknown_series", [...new Set([...(kvGet(db, "push_unknown_series") || []), ...missing])]);
    sent.observations += obs.length;
    sent.events += evt.length;
    if (obs.length) cur.obs = { t: obs[obs.length - 1].updated_at, id: obs[obs.length - 1].id };
    if (evt.length) cur.evt = { t: evt[evt.length - 1].updated_at, id: evt[evt.length - 1].id };
    kvSet(db, "push_cursor", cur);
    if (last) break;
  }
  kvSet(db, "last_push", { at: new Date().toISOString(), ...sent });
  return sent;
}

// Signed series attestations (lib/attest.js) to the hub's /ingest/attestations, next to /ingest/sync.
// Only envelopes signed since the last successful push are sent.
async function pushAttestations(db, { url, token, fetchImpl = fetch } = {}) {
  if (!url || !token) throw new Error("PMIC_PUSH_URL and PMIC_PUSH_TOKEN are required to push");
  const target = url.replace(/\/ingest\/sync\/?$/, "/ingest/attestations");
  const todo = attest.pending(db);
  if (!todo.length) return { sent: 0 };
  let accepted = 0;
  const rejected = [];
  for (let i = 0; i < todo.length; i += 50) {
    const chunk = todo.slice(i, i + 50);
    const res = await fetchImpl(target, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ attestations: chunk.map(([, v]) => v.envelope) }) });
    const text = await res.text();
    if (!res.ok) throw new Error(`hub answered HTTP ${res.status}: ${text.slice(0, 300)}`);
    const r = JSON.parse(text);
    accepted += r.accepted || 0;
    rejected.push(...(r.rejected || []));
    const bad = new Set((r.rejected || []).map((x) => x.series_id));
    attest.markPushed(db, chunk.map(([id]) => id).filter((id) => !bad.has(id)));
  }
  return { sent: todo.length, accepted, rejected: rejected.slice(0, 5) };
}

// Hub side: upsert what arrived, keep the collector's own fetch_time/revision/provenance, rescore.
function apply(db, catalog, body, now = new Date()) {
  if (!body || !Array.isArray(body.observations) || !Array.isArray(body.events)) throw new ClientError(400, "invalid_input", "body needs observations[] and events[]");
  const known = new Set(catalog.series.map((s) => s.series_id));
  const knownEntities = new Set(catalog.entities.map((e) => e.entity_id));
  const touched = new Set();
  let skipped = 0;
  const unknownSeries = new Set();
  const unknownEntities = new Set();
  const reflistsIn = [];
  tx(db, () => {
    const upObs = db.prepare(`INSERT INTO observations (${OBS_COLS.join(", ")}) VALUES (${OBS_COLS.map(() => "?").join(", ")})
      ON CONFLICT (source_id, entity_id, observation_time, metric_name) DO UPDATE SET ${OBS_COLS.filter((c) => !["source_id", "entity_id", "observation_time", "metric_name"].includes(c)).map((c) => `${c}=excluded.${c}`).join(", ")}`);
    for (const o of body.observations) {
      if (!known.has(o.series_id)) unknownSeries.add(o.series_id);
      if (!known.has(o.series_id) || typeof o.metric_value !== "number") { skipped++; continue; }
      upObs.run(...OBS_COLS.map((c) => (o[c] === undefined ? null : o[c])));
      touched.add(o.series_id);
    }
    const upRev = db.prepare(`INSERT OR IGNORE INTO observation_revisions (observation_id, revision, metric_value, fetch_time, raw_sha256, replaced_at)
      SELECT id, ?, ?, ?, ?, ? FROM observations WHERE source_id = ? AND entity_id = ? AND observation_time = ? AND metric_name = ?`);
    for (const r of body.revisions || []) upRev.run(r.revision, r.metric_value, r.fetch_time, r.raw_sha256, r.replaced_at, r.source_id, r.entity_id, r.observation_time, r.metric_name);
    const upEvt = db.prepare(`INSERT INTO events (${EVT_COLS.join(", ")}) VALUES (${EVT_COLS.map(() => "?").join(", ")})
      ON CONFLICT (source_id, external_id) DO UPDATE SET ${EVT_COLS.filter((c) => !["source_id", "external_id"].includes(c)).map((c) => `${c}=excluded.${c}`).join(", ")}`);
    for (const e of body.events) {
      if (!knownEntities.has(e.entity_id)) { skipped++; unknownEntities.add(e.entity_id); continue; }
      upEvt.run(...EVT_COLS.map((c) => (e[c] === undefined ? null : e[c])));
    }
    if (body.reflists && typeof body.reflists === "object") {
      for (const [name, v] of Object.entries(body.reflists)) {
        if (!REFLISTS[name] || !v || !Array.isArray(v.list) || v.list.length > REFLIST_MAX) continue;
        kvSet(db, `reflist:${name}`, { name, list: v.list, loaded_at: v.loaded_at || null, sha256: v.sha256 || null, source_url: v.source_url || null, received_at: now.toISOString() });
        reflistsIn.push(name);
      }
    }
    if (body.collector_status) kvSet(db, "collector_status", { received_at: now.toISOString(), ...body.collector_status });
    kvSet(db, "last_sync", { at: now.toISOString(), observations: body.observations.length, events: body.events.length, skipped });
  });
  const rescored = touched.size ? rescoreAll(db, catalog, { now, seriesIds: [...touched] }) : 0;
  return { accepted_observations: body.observations.length - skipped, events: body.events.length, skipped, rescored, ...(reflistsIn.length ? { reflists: reflistsIn } : {}), ...(unknownSeries.size ? { unknown_series: [...unknownSeries] } : {}), ...(unknownEntities.size ? { unknown_entities: [...unknownEntities] } : {}) };
}

// Hub side: POST /v1/reflist {name}: the list as the collector last read it.
function reflist(db, body) {
  const name = body && body.name;
  if (!Object.prototype.hasOwnProperty.call(REFLISTS, name)) throw new ClientError(400, "invalid_input", `field 'name' must be one of ${Object.keys(REFLISTS).join(", ")}`, { field: "name", valid: Object.keys(REFLISTS) });
  const v = kvGet(db, `reflist:${name}`);
  if (!v) throw new ClientError(404, "not_found", `no ${name} list has been pushed yet`);
  return v;
}

function tokenOk(header, token) {
  const m = /^Bearer (.+)$/.exec(header || "");
  if (!m) return false;
  const a = crypto.createHash("sha256").update(m[1]).digest();
  const b = crypto.createHash("sha256").update(token).digest();
  return crypto.timingSafeEqual(a, b);
}

// Private listener on its own port (default 127.0.0.1:8091), never the RelayMiner backend.
function startIngest({ openDb, catalog }) {
  const token = process.env.PMIC_INGEST_TOKEN;
  if (!token) {
    console.log(JSON.stringify({ ingest: "disabled", reason: "PMIC_INGEST_TOKEN not set" }));
    return null;
  }
  const host = process.env.PMIC_INGEST_HOST || "127.0.0.1";
  const port = Number(process.env.PMIC_INGEST_PORT || 8091);
  const db = openDb();
  syncCatalog(db, catalog);
  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, "http://x").pathname;
      if (req.method === "POST" && pathname === "/ingest/pricebank") {
        // Signed price-bank batches from the Pi: the Ed25519 signature is the credential.
        const body = await readJsonBody(req, MAX_SYNC_BYTES);
        return sendJson(res, 200, applyPricebank(db, body));
      }
      if (req.method === "POST" && pathname === "/ingest/tokenrisk") {
        // Signed token-risk batches from the Pi (Build 2): same key and rules as the price bank.
        const body = await readJsonBody(req, MAX_SYNC_BYTES);
        return sendJson(res, 200, require("./tokenrisk").applyBatch(db, body));
      }
      if (req.method === "POST" && pathname === "/ingest/tokenrisk/queue") {
        // The Pi's run-start queue request, signed with the same key (no bearer).
        const body = await readJsonBody(req, 16 * 1024);
        return sendJson(res, 200, require("./tokenrisk").queueFor(db, body));
      }
      if (req.method === "POST" && pathname === "/ingest/attestations") {
        if (!tokenOk(req.headers.authorization, token)) return sendJson(res, 401, { error: { code: "unauthorized", message: "bearer token required" } });
        const body = await readJsonBody(req, MAX_SYNC_BYTES);
        return sendJson(res, 200, attest.storeEnvelopes(db, body && body.attestations, attest.loadKeysFile()));
      }
      if (pathname.startsWith("/vault/")) {
        // History vault (lib/vault.js): its own token and volume; off unless both are set.
        const vtoken = process.env.PMIC_VAULT_TOKEN;
        const vroot = process.env.PMIC_VAULT_DIR;
        if (!vtoken || !vroot) return sendJson(res, 404, { error: { code: "not_found", message: "history vault not enabled" } });
        if (!tokenOk(req.headers.authorization, vtoken)) return sendJson(res, 401, { error: { code: "unauthorized", message: "bearer token required" } });
        const vault = require("./vault");
        if (req.method === "GET" && pathname === "/vault/status") return sendJson(res, 200, vault.status(vroot));
        if (req.method === "POST" && pathname === "/vault/put") { const r = vault.receive(vroot, await readJsonBody(req, 72 * 1024 * 1024)); return sendJson(res, r.status, r.body); }
        if (req.method === "POST" && pathname === "/vault/ots") { const r = vault.receiveOts(vroot, await readJsonBody(req, 64 * 1024)); return sendJson(res, r.status, r.body); }
        return sendJson(res, 404, { error: { code: "not_found", message: "GET /vault/status, POST /vault/put or /vault/ots only" } });
      }
      if (req.method !== "POST" || pathname !== "/ingest/sync") return sendJson(res, 404, { error: { code: "not_found", message: "POST /ingest/sync, /ingest/attestations, /ingest/pricebank, /ingest/tokenrisk or /ingest/tokenrisk/queue only" } });
      if (!tokenOk(req.headers.authorization, token)) return sendJson(res, 401, { error: { code: "unauthorized", message: "bearer token required" } });
      const body = await readJsonBody(req, MAX_SYNC_BYTES);
      return sendJson(res, 200, apply(db, catalog, body));
    } catch (e) {
      return sendJson(res, e instanceof ClientError ? e.status : 400, { error: { code: e.code || "ingest_error", message: String(e.message).slice(0, 300) }, ...(e.extra || {}) });
    }
  });
  server.listen(port, host, () => console.log(JSON.stringify({ ingest: "listening", host, port })));
  return server;
}

module.exports = { push, pushAttestations, apply, startIngest, tokenOk, reflist, REFLISTS };
