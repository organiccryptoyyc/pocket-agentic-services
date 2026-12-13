// PMIC service pack: one paid Pocket service that bundles several related verticals and answers
// from the PMIC hub. The bundle file (bundles/<service_id>.json, picked with PACK_FILE) says which
// verticals it sells and which slice of the hub it may read. The pack never fetches public data
// itself; it asks the hub (http://pmic-hub-backend:8080 on the pocket-supplier network), caches
// answers for cache_seconds, and serves the last good answer if the hub is briefly away.
//
//   POST /v1/verticals {}                                   what this service sells
//   POST /v1/brief     {vertical, entity_id?, horizon?, countries?}   one scored brief
//                      (entity_id: the pack's id, or an LEI, CIK, CUSIP, ISIN or name the hub registry resolves)
//   POST /v1/overview  {entity_id?, horizon?}               every brief at once, compact
//   POST /v1/signals   {source_id?, category?, entity_id?, horizon?, sort?, direction?, min_confidence?, limit?}
//   POST /v1/signal    {series_id}        POST /v1/explain {series_id, horizon?}
//   POST /v1/catalog   {entity_id?, q?, ...}
//   POST /v1/events    {entity_id?, event_type?, severity?, since?, limit?}   (company and pharma bundles)
//   POST /v1/evidence-packet {entity_id, from?, to?, kinds?, q?, max_items?, cursor?}  (company, pharma, public-sector)
//   POST /v1/changes   {entity_id, since, until?, limit?}   what changed since a date (company, public-sector)
//   POST /v1/inflation/adjust {amount, from: "YYYY-MM", to?: "YYYY-MM"}     (macro bundle)
//   POST /v1/tools/address {address}; POST /v1/tools/units {amount, from, to}  (crypto bundle)
//   GET  /v1/version, /v1/health, /healthz
//   GET  /v1/selftest                                       every vertical end to end; 200 only if all pass
"use strict";

const crypto = require("crypto");
const path = require("path");
const { createServer, ClientError } = require("./lib/http");
const { fetchJSON, cached, withRetry } = require("./lib/net");
const V = require("./lib/verticals");

const PACK = require(path.resolve(__dirname, process.env.PACK_FILE || "bundle.json"));
const HUB = (process.env.PMIC_HUB_URL || "http://pmic-hub-backend:8080").replace(/\/$/, "");
const TOKEN = process.env.PMIC_API_TOKEN || "";
const PORT = Number(process.env.PORT || 8080);
const TTL = (PACK.cache_seconds || 300) * 1000;
const HORIZONS = ["7d", "30d", "90d", "365d"];
const DAY = 86400000;
const VERTICALS = new Map(PACK.verticals.map((v) => [v.id, v]));
const PASS = ["horizon", "sort", "direction", "min_confidence", "limit", "entity_id", "industry", "geography", "q", "category", "metric_name", "event_type", "severity", "since"];

// ---- hub access ---------------------------------------------------------------------------

async function hubRaw(route, body) {
  const key = `${route} ${JSON.stringify(body)}`;
  const r = await cached(key, TTL, async () => {
    const res = await fetchJSON(`${HUB}${route}`, { method: "POST", headers: { "Content-Type": "application/json", ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}) }, body: JSON.stringify(body) });
    // Hub 4xx are input problems: pass them through as 400 with the hub's reason.
    if (!res.ok) throw new ClientError(400, (res.body.error && res.body.error.code) || "invalid_input", (res.body.error && res.body.error.message) || `hub answered ${res.status}`);
    return res.body;
  });
  return r;
}

async function hub(route, body) {
  return (await hubRaw(route, body)).value;
}

// A series the bundle names but the hub does not have (a metric a company doesn't report).
async function hubOptional(route, body) {
  try {
    return await hub(route, body);
  } catch (e) {
    if (e instanceof ClientError && e.code === "unknown_series") return null;
    throw e;
  }
}

// Signed input attestations (Phase 3): fetched from the hub for the series an answer cites, verified
// here, passed through unchanged. Never changes the answer; a hub without the route is "missing".
const A = require("./lib/attestation");
const ATTEST_KEYS = A.loadKeys();
async function withAttestation(out) {
  const ids = A.seriesOf(out);
  if (!ids.length) {
    if (Array.isArray(out.country_scores)) return { ...out, attestation: A.aggregateBlock() };
    return out.vertical ? { ...out, attestation: A.noSeriesBlock() } : out; // briefs always carry a block
  }
  let envelopes = {};
  try {
    envelopes = (await hub("/v1/attestations", { series_ids: ids })).attestations || {};
  } catch {
    envelopes = {};
  }
  return { ...out, attestation: A.block(ids, envelopes, ATTEST_KEYS) };
}

function wrap(obj, stale = false) {
  const { service, ...rest } = obj;
  return { service: PACK.service_id, pack_version: PACK.version, ...rest, ...(stale ? { cache: { stale: true } } : {}) };
}

// ---- input checks -------------------------------------------------------------------------

function obj(body) {
  if (body === undefined || body === null) return {};
  if (typeof body !== "object" || Array.isArray(body)) throw new ClientError(400, "invalid_input", "request body must be a JSON object");
  return body;
}

function horizonOf(body, fallback = PACK.default_horizon) {
  const h = body.horizon === undefined ? fallback : body.horizon;
  if (!HORIZONS.includes(h)) throw new ClientError(400, "invalid_input", "field 'horizon' must be one of 7d, 30d, 90d, 365d", { field: "horizon", valid: HORIZONS });
  return h;
}

// Briefs taken off sale, with what replaces them, so an old caller gets a clear answer.
const RETIRED = { "imf-outlook": { use: "global-compare", reason: "IMF data needs a commercial licence; the same indicators now come from the World Bank (CC BY 4.0)", date: "2026-12-13" } };

function verticalOf(body) {
  const id = body.vertical;
  const old = typeof id === "string" && !VERTICALS.has(id) && RETIRED[id];
  if (old) throw new ClientError(400, "retired_vertical", `vertical '${id}' was retired on ${old.date}: ${old.reason}. Use '${old.use}'.`, { field: "vertical", use: old.use, see: "POST /v1/verticals" });
  if (typeof id !== "string" || !VERTICALS.has(id)) throw new ClientError(400, "unknown_vertical", `field 'vertical' must be one of: ${[...VERTICALS.keys()].join(", ")}`, { field: "vertical", valid: [...VERTICALS.keys()], see: "POST /v1/verticals" });
  return VERTICALS.get(id);
}

// entity_id takes this pack's own id (pfe) or any identifier the hub's registry knows: LEI, CIK, CUSIP,
// ISIN, ticker, company-register number or name (Batch 1.1, 2026-12-06). A resolved id is reported back as
// entity_resolution {input, entity_id, matched_on}, so the caller sees which entity answered.
async function resolveId(value, allowed) {
  if (typeof value !== "string" || !value.trim()) return null;
  const own = value.trim().toLowerCase();
  if (allowed.includes(own)) return { id: own, resolution: null };
  // bundle.entity_aliases (Batch 7.1): other names this pack answers to, such as a state for its grid region.
  const alias = PACK.entity_aliases && Object.prototype.hasOwnProperty.call(PACK.entity_aliases, own) ? PACK.entity_aliases[own] : null;
  if (alias && allowed.includes(alias)) return { id: alias, resolution: { input: value.trim(), entity_id: alias, matched_on: "alias" } };
  let r = null;
  try {
    r = await hub("/v1/resolve", { ids: [value.trim()] });
  } catch {
    r = null; // a hub without /v1/resolve: the plain unknown_entity answer below
  }
  const hit = r && r.resolved && r.resolved[0];
  const miss = r && r.unresolved && r.unresolved[0];
  if (hit && allowed.includes(hit.entity_id)) return { id: hit.entity_id, resolution: { input: hit.input, entity_id: hit.entity_id, matched_on: hit.matched_on } };
  if (hit) throw new ClientError(400, "entity_not_covered", `'${value}' is ${hit.entity.name} (entity_id '${hit.entity_id}'), which this service does not cover; it covers: ${allowed.join(", ")}`, { field: "entity_id", valid: allowed });
  if (miss && miss.code === "ambiguous_identifier") {
    const inPack = (miss.candidates || []).filter((c) => allowed.includes(c.entity_id));
    throw new ClientError(400, "ambiguous_identifier", miss.message, { field: "entity_id", valid: inPack.length ? inPack.map((c) => c.entity_id) : allowed });
  }
  return undefined;
}

async function entityRef(body, required) {
  const e = body.entity_id;
  const valid = PACK.entities || [];
  if (e === undefined || e === null || e === "") {
    if (required) throw new ClientError(400, "invalid_input", `field 'entity_id' is required: one of ${valid.join(", ")}, or any LEI, CIK, CUSIP, ISIN or name of one`, { field: "entity_id", valid });
    return { id: null, resolution: null };
  }
  const r = await resolveId(e, valid);
  if (!r) throw new ClientError(400, "unknown_entity", `field 'entity_id' must be one of: ${valid.join(", ")} (or an LEI, CIK, CUSIP, ISIN or name of one)`, { field: "entity_id", valid });
  return r;
}
const withResolution = (out, resolution) => (resolution ? { ...out, entity_resolution: resolution } : out);

// Batch 1.2 (2026-12-06): every answer about one entity is recorded in the hub's snapshot history
// (POST /v1/snapshots/record; the hub keeps a new row only when the answer changed). Fire and forget: never
// awaited, never changes or delays the answer; a hub without the route just answers 404. PMIC_SNAPSHOTS=0 turns it off.
let snapshotErrors = 0;
function snapshot(kind, entityId, out) {
  if (!entityId || process.env.PMIC_SNAPSHOTS === "0") return;
  const as_of = (out && out.verified && out.verified.as_of) || out.as_of || null;
  fetchJSON(`${HUB}/v1/snapshots/record`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}) },
    body: JSON.stringify({ service_id: PACK.service_id, entity_id: entityId, kind, as_of, payload: out }),
  }).then((res) => {
    if (!res.ok && snapshotErrors++ < 5) console.error(JSON.stringify({ snapshot_error: res.status, kind, entity_id: entityId }));
  }).catch((e) => {
    if (snapshotErrors++ < 5) console.error(JSON.stringify({ snapshot_error: String(e && e.message), kind, entity_id: entityId }));
  });
}

const needsEntity = (v) => v.kind === "entity_composite" || v.kind === "entity_events" || v.kind === "entity_distress" || v.kind === "peer_table";
const sinceFor = (horizon) => new Date(Date.now() - Number(horizon.replace("d", "")) * DAY).toISOString().slice(0, 10);

let entityCache = { at: 0, map: null };
async function entityInfo(id) {
  if (!entityCache.map || Date.now() - entityCache.at > TTL) {
    const r = await hub("/v1/entities", {});
    entityCache = { at: Date.now(), map: new Map(r.entities.map((e) => [e.entity_id, e])) };
  }
  const e = entityCache.map.get(id);
  if (!e) return { entity_id: id };
  // The registry's identifiers (hub 2026-12-06+): the same LEI and CIK in every pack that serves this entity.
  const x = e.identifiers;
  const ids = x ? Object.fromEntries(Object.entries({ lei: x.lei, cik: x.cik, isin: x.isin }).filter(([, v]) => v)) : null;
  // A state or province (Batch 5.1) says so, so its verified block names a jurisdiction, not a company.
  return { entity_id: e.entity_id, name: e.name, ticker: e.ticker, industry: e.industry, ...(e.entity_type === "geography" ? { entity_type: "geography" } : {}), ...(ids && Object.keys(ids).length ? { identifiers: ids } : {}) };
}

// ---- the shared `verified` block (lib/verified.js) ---------------------------------------
// Additive: never changes the answer, and a failure to build it leaves the answer without it.
const VF = require("./lib/verified");
const cikOf = (id) => {
  const e = entityCache.map && entityCache.map.get(id);
  return e && e.cik ? String(e.cik) : null;
};
async function sourceTable() {
  const r = await hubOptional("/v1/sources", {});
  return new Map(((r && r.sources) || []).map((s) => [s.source_id, { name: s.name, tier: s.tier }]));
}
async function withVerified(out, fn, { entityId = null, countries = null } = {}) {
  try {
    const entity = entityId ? await entityInfo(entityId) : null;
    const ctx = { pack: PACK, version: PACK.version, cik: entityId ? cikOf(entityId) : null, entity, sources: await sourceTable(), countries, provenance: PROV };
    return { ...out, verified: fn(out, ctx) };
  } catch (e) {
    console.error(JSON.stringify({ verified_error: String(e && e.message) }));
    return out;
  }
}

// ---- briefs -------------------------------------------------------------------------------

// The hub's provenance of each series' latest reading (when the collector fetched it, SHA-256 of the raw payload),
// kept for the `verified` block's evidence (envelope v3). Bounded; the newest answer for a series wins.
const PROV = new Map();
const PROV_MAX = 5000;
function keepProvenance(x) {
  const p = x && x.provenance;
  if (!x || !x.series_id || !p || (!p.fetch_time && !p.raw_sha256)) return;
  PROV.delete(x.series_id);
  PROV.set(x.series_id, { fetch_time: p.fetch_time || null, raw_sha256: p.raw_sha256 || null });
  if (PROV.size > PROV_MAX) PROV.delete(PROV.keys().next().value);
}

async function member(cfg, horizon) {
  const ex = await hubOptional("/v1/explain", { series_id: cfg.series_id, horizon });
  if (!ex) return null;
  if (ex.status === "ok") {
    keepProvenance(ex.current);
    return V.scoreMember(cfg, ex.current, ex.previous);
  }
  const sig = await hubOptional("/v1/signal", { series_id: cfg.series_id });
  keepProvenance(sig);
  return sig ? V.scoreMember(cfg, sig, null) : null;
}

function curve(members) {
  const val = (id) => {
    const m = members.find((x) => x.series_id === id);
    return m && m.value ? m.value.current : null;
  };
  const slope = val("fred:T10Y2Y");
  const dff = val("fred:DFF");
  const y10 = val("fred:DGS10");
  return {
    policy_rate_pct: dff,
    treasury_2y_pct: val("fred:DGS2"),
    treasury_10y_pct: y10,
    slope_10y_minus_2y_pct: slope,
    inverted: slope === null ? null : slope < 0,
    policy_minus_10y_pct: dff !== null && y10 !== null ? Math.round((dff - y10) * 100) / 100 : null,
  };
}

// Treasury yields by tenor, with both slopes markets watch for inversion.
const TENORS = [["1m", "fred:DGS1MO"], ["3m", "fred:DGS3MO"], ["1y", "fred:DGS1"], ["2y", "fred:DGS2"], ["5y", "fred:DGS5"], ["10y", "fred:DGS10"], ["30y", "fred:DGS30"]];
function termStructure(members) {
  const val = (id) => {
    const m = members.find((x) => x.series_id === id);
    return m && m.value ? m.value.current : null;
  };
  const s3m = val("fred:T10Y3M");
  const s2y = val("fred:T10Y2Y");
  return {
    yields_pct: Object.fromEntries(TENORS.map(([t, id]) => [t, val(id)])),
    slope_10y_minus_3m_pct: s3m,
    slope_10y_minus_2y_pct: s2y,
    inverted_10y_3m: s3m === null ? null : s3m < 0,
    inverted_10y_2y: s2y === null ? null : s2y < 0,
  };
}

async function brief(v, { horizon, entity, countries }) {
  if (v.kind === "composite") {
    const members = (await Promise.all(v.members.map((m) => member(m, horizon)))).filter(Boolean);
    const out = V.combine(v, members, { horizon });
    if ((v.extras || []).includes("curve")) out.curve = curve(members);
    if ((v.extras || []).includes("term_structure")) out.term_structure = termStructure(members);
    if (v.events_entities) {
      // Sector briefs (recalls, bank failures) list the latest events of their sector entities.
      // event_types narrows a shared entity's events (drug-shortages lists shortages, not recalls).
      const lists = await Promise.all(v.events_entities.map((id) => hub("/v1/events", { entity_id: id, since: sinceFor(horizon), limit: v.event_types ? 500 : 20 })));
      const all = lists.flatMap((l) => l.events).filter((e) => !v.event_types || v.event_types.includes(e.event_type));
      out.recent_events = all.sort((a, b) => String(b.event_time).localeCompare(String(a.event_time))).slice(0, 20);
    }
    if (v.upcoming_entities) {
      // Scheduled events (the release calendar): the next ones from now, soonest first.
      const now = new Date().toISOString();
      const lists = await Promise.all(v.upcoming_entities.map((id) => hub("/v1/events", { entity_id: id, since: now.slice(0, 10), limit: 500, ...(v.upcoming_severity ? { severity: v.upcoming_severity } : {}) })));
      out.upcoming_events = lists.flatMap((l) => l.events)
        .filter((e) => String(e.event_time) >= now)
        .sort((a, b) => String(a.event_time).localeCompare(String(b.event_time))).slice(0, 20);
    }
    if ((v.extras || []).includes("fed_consensus")) out.fed_consensus = V.fedConsensus(out, members, out.upcoming_events);
    return out;
  }
  if (v.kind === "entity_composite") {
    const ticker = entity.toUpperCase();
    // m.series (Batch 5.1): a full series id template per metric, {ENTITY} being the entity id as given
    // (fema:{ENTITY}:declarations_monthly -> fema:us-tx:declarations_monthly); a region lacking one is left out.
    const cfgs = v.metrics.map((m) => ({ ...m, series_id: m.series ? m.series.replace("{ENTITY}", entity) : v.series_pattern.replace("{TICKER}", ticker).replace("{metric}", m.metric) }));
    const members = (await Promise.all(cfgs.map((m) => member(m, horizon)))).filter(Boolean);
    const out = V.combine(v, members, { horizon, entity: await entityInfo(entity) });
    if (v.include_events) {
      // event_types narrows the list (insider-activity shows Form 4 and 13D only).
      const events = (await hub("/v1/events", { entity_id: entity, since: sinceFor(horizon), limit: v.event_types ? 500 : 20 })).events;
      out.recent_events = (v.event_types ? events.filter((e) => v.event_types.includes(e.event_type)) : events).slice(0, 20);
    }
    return out;
  }
  if (v.kind === "peer_table") {
    const byMetric = new Map();
    for (const m of v.metrics) {
      const r = await hub("/v1/signals", { source_id: v.source_id, metric_name: m.metric, limit: 200, horizon });
      byMetric.set(m.metric, r.signals);
    }
    return V.peerTable(v, byMetric, { horizon, entity: await entityInfo(entity), peers: PACK.entities });
  }
  if (v.kind === "entity_events") {
    const events = (await hub("/v1/events", { entity_id: entity, since: sinceFor(horizon), limit: 500 })).events;
    const w = await member({ series_id: `sec:${entity.toUpperCase()}:${v.watch_metric}`, direction: 0 }, horizon);
    return V.filingRisk(v, events, { horizon, entity: await entityInfo(entity), watch: w ? [w] : [] });
  }
  if (v.kind === "entity_distress") {
    // The previous score (recent_days ago) needs the events of a horizon before it as well.
    const days = (Number(String(horizon).replace("d", "")) || 365) + v.recent_days;
    // One query per counted type, so busy types the score ignores (Form 4s) cannot crowd them out of the hub's 500 cap.
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const events = [];
    for (const t of Object.keys(v.type_weights)) events.push(...(await hub("/v1/events", { entity_id: entity, event_type: t, since, limit: 500 })).events);
    return V.distress(v, events, { horizon, entity: await entityInfo(entity) });
  }
  if (v.kind === "country_table") {
    const byMetric = new Map();
    for (const metric of v.metrics) {
      const r = await hub("/v1/signals", { source_id: v.source_id, metric_name: metric, sort: "confidence", limit: 50, horizon });
      byMetric.set(metric, r.signals);
    }
    return V.countryTable(v, byMetric, { horizon, countries });
  }
  throw new ClientError(400, "invalid_input", `vertical '${v.id}' has an unknown kind`);
}

function countriesOf(body) {
  if (body.countries === undefined) return null;
  if (!Array.isArray(body.countries) || !body.countries.every((c) => typeof c === "string" && c.length <= 8)) throw new ClientError(400, "invalid_input", "field 'countries' must be a list of country ids, e.g. [\"us\",\"de\"]");
  return body.countries.map((c) => c.toLowerCase());
}

// ---- scope for the raw routes ------------------------------------------------------------

function scopeFilters(body) {
  // A scope entry pinned to one entity only answers for that entity.
  const fs = PACK.hub_scope.filter((f) => (!body.source_id || f.source_id === body.source_id) && (!body.entity_id || !f.entity_id || f.entity_id === body.entity_id));
  if (!fs.length) throw new ClientError(400, "out_of_scope", `nothing in scope for that source_id/entity_id; 'source_id' must be one of: ${[...new Set(PACK.hub_scope.map((f) => f.source_id))].join(", ")}`, { field: "source_id", valid: [...new Set(PACK.hub_scope.map((f) => f.source_id))] });
  return fs;
}

const pick = (body) => Object.fromEntries(PASS.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));

let scopeIds = { at: 0, ids: null };
async function loadScopeIds() {
  if (!scopeIds.ids || Date.now() - scopeIds.at > TTL) {
    const ids = new Set();
    for (const f of PACK.hub_scope) for (const s of (await hub("/v1/catalog", { ...f, limit: 2000 })).series) ids.add(s.series_id);
    scopeIds = { at: Date.now(), ids };
  }
  return scopeIds.ids;
}
// A missing or unknown series_id (0.10.x) answers with a sample of real ids, so the caller can retry at once.
async function seriesHint() {
  const ids = await loadScopeIds().catch(() => null);
  return { field: "series_id", see: "POST /v1/catalog", ...(ids ? { valid_count: ids.size, valid_sample: [...ids].sort().slice(0, 12) } : {}) };
}
async function inScope(seriesId) {
  if (typeof seriesId !== "string" || !seriesId) throw new ClientError(400, "invalid_input", "field 'series_id' is required; list ids with POST /v1/catalog", await seriesHint());
  const ids = await loadScopeIds();
  if (!ids.has(seriesId)) throw new ClientError(400, "unknown_series", `'${String(seriesId).slice(0, 80)}' is not covered by ${PACK.service_id}; list ids with POST /v1/catalog`, await seriesHint());
}

const SORTS = {
  composite: (s) => s.composite_score,
  change: (s, h) => (s.changes_pct ? s.changes_pct[h] : null),
  abs_change: (s, h) => (s.changes_pct && s.changes_pct[h] !== null ? Math.abs(s.changes_pct[h]) : null),
  confidence: (s) => (s.confidence ? s.confidence.score : null),
  deviation: (s) => (s.zscore === null || s.zscore === undefined ? null : Math.abs(s.zscore)),
};

async function signals(body) {
  const h = horizonOf(body, PACK.default_horizon);
  const sort = body.sort || "composite";
  if (!SORTS[sort]) throw new ClientError(400, "invalid_input", "field 'sort' must be composite, change, abs_change, confidence or deviation", { field: "sort", valid: Object.keys(SORTS) });
  const dir = body.direction === "asc" ? 1 : -1;
  const limit = body.limit === undefined ? 20 : body.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ClientError(400, "invalid_input", "field 'limit' must be an integer 1-200", { field: "limit", valid_range: [1, 200] });
  const all = [];
  for (const f of scopeFilters(body)) all.push(...(await hub("/v1/signals", { ...pick(body), horizon: h, limit, ...f })).signals);
  const key = SORTS[sort];
  all.sort((a, b) => {
    const x = key(a, h);
    const y = key(b, h);
    if (x === null && y === null) return 0;
    if (x === null) return 1;
    if (y === null) return -1;
    return dir * (x - y) || a.series_id.localeCompare(b.series_id);
  });
  return { horizon: h, sort, direction: dir === 1 ? "asc" : "desc", count: Math.min(limit, all.length), signals: all.slice(0, limit) };
}

async function catalog(body) {
  const series = [];
  for (const f of scopeFilters(body)) series.push(...(await hub("/v1/catalog", { ...pick(body), limit: 2000, ...f })).series);
  return { count: series.length, series };
}

// ---- extras -------------------------------------------------------------------------------

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

async function inflationAdjust(body) {
  const amount = body.amount;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 || amount > 1e15) throw new ClientError(400, "invalid_input", "field 'amount' must be a positive number");
  if (typeof body.from !== "string" || !MONTH.test(body.from)) throw new ClientError(400, "invalid_input", "field 'from' must be a month, YYYY-MM");
  if (body.to !== undefined && (typeof body.to !== "string" || !MONTH.test(body.to))) throw new ClientError(400, "invalid_input", "field 'to' must be a month, YYYY-MM");
  const s = await hub("/v1/series", { series_id: "fred:CPIAUCSL", limit: 5000 });
  const obs = s.observations.filter((o) => o.value !== null);
  if (!obs.length) throw new ClientError(400, "no_data", "CPI has not been collected yet");
  const month = (o) => o.observation_time.slice(0, 7);
  const first = month(obs[0]);
  const last = month(obs[obs.length - 1]);
  const at = (m) => obs.find((o) => month(o) === m);
  const from = at(body.from);
  const to = body.to ? at(body.to) : obs[obs.length - 1];
  if (!from || !to) throw new ClientError(400, "out_of_range", `CPI months available: ${first} to ${last}`);
  const factor = to.value / from.value;
  return {
    amount,
    from: month(from),
    to: month(to),
    adjusted: Math.round(amount * factor * 100) / 100,
    change_pct: Math.round((factor - 1) * 10000) / 100,
    cpi: { series_id: "fred:CPIAUCSL", from: from.value, to: to.value, label: s.label },
    summary: `${amount} in ${month(from)} has the same buying power as ${Math.round(amount * factor * 100) / 100} in ${month(to)} (CPI ${factor >= 1 ? "+" : ""}${Math.round((factor - 1) * 10000) / 100}%).`,
    citation_url: "https://fred.stlouisfed.org/series/CPIAUCSL",
    available_range: { from: first, to: last },
  };
}

// ---- routes -------------------------------------------------------------------------------

function verticalList() {
  return {
    count: PACK.verticals.length,
    verticals: PACK.verticals.map((v) => ({
      id: v.id,
      title: v.title,
      question: v.question,
      kind: v.kind,
      needs_entity_id: needsEntity(v),
      ...(needsEntity(v) ? { entities: PACK.entities } : {}),
      labels: v.labels || null,
      note: v.note || null,
      inputs: v.members ? v.members.map((m) => m.series_id) : v.metrics ? v.metrics.map((m) => (typeof m === "string" ? m : m.metric || m.series)) : null,
    })),
    ...(PACK.extra_routes || []).includes("inflation_adjust") ? { extra_routes: ["POST /v1/inflation/adjust {amount, from: \"YYYY-MM\", to?}"] } : {},
    ...(PACK.extra_routes || []).includes("crypto_tools") ? { extra_routes: ["POST /v1/tools/address {address}", "POST /v1/tools/units {amount, from, to, decimals?}"] } : {},
  };
}

async function overview(body) {
  const horizon = horizonOf(body);
  const { id: entity, resolution } = await entityRef(body, false);
  const vs = PACK.verticals.filter((v) => (entity ? needsEntity(v) : !needsEntity(v)));
  if (!vs.length) throw new ClientError(400, "invalid_input", `send 'entity_id', one of: ${(PACK.entities || []).join(", ")}`, { field: "entity_id", valid: PACK.entities || [] });
  const briefs = await Promise.all(vs.map((v) => brief(v, { horizon, entity })));
  return {
    horizon,
    ...(entity ? { entity: briefs[0].entity } : {}),
    ...(resolution ? { entity_resolution: resolution } : {}),
    count: briefs.length,
    briefs: briefs.map((b) => ({ vertical: b.vertical, title: b.title, status: b.status, score: b.score ?? null, label: b.label ?? null, trend: b.trend ?? null, change: b.change ?? null, summary: b.summary, risk_flags: b.risk_flags || [], confidence: b.confidence || null, ...(b.country_scores ? { country_scores: b.country_scores } : {}) })),
  };
}

const routes = new Map([
  ["POST /v1/verticals", async () => wrap(verticalList())],
  ["POST /v1/brief", async (raw, req) => {
    const b = obj(raw);
    const v = verticalOf(b);
    req.usageTag = `vertical=${b.vertical}`;
    const { id: entity, resolution } = await entityRef(b, needsEntity(v));
    const countries = countriesOf(b);
    const horizon = horizonOf(b);
    const out = wrap(withResolution(await withAttestation(await brief(v, { horizon, entity, countries })), resolution));
    const final = await withVerified(out, VF.forBrief, { entityId: entity, countries });
    if (entity && needsEntity(v)) snapshot(`brief:${v.id}:${horizon}`, entity, final);
    return final;
  }],
  ["POST /v1/overview", async (raw) => {
    const out = wrap(await overview(obj(raw)));
    const id = out.entity ? out.entity.entity_id : null;
    const final = await withVerified(out, VF.forOverview, { entityId: id });
    if (id) snapshot(`overview:${out.horizon}`, id, final);
    return final;
  }],
  ["POST /v1/signals", async (raw) => wrap(await signals(obj(raw)))],
  ["POST /v1/signal", async (raw, req) => { const b = obj(raw); await inScope(b.series_id); req.usageTag = `series=${b.series_id}`; return wrap(await withAttestation(await hub("/v1/signal", { series_id: b.series_id }))); }],
  ["POST /v1/explain", async (raw, req) => { const b = obj(raw); await inScope(b.series_id); req.usageTag = `series=${b.series_id}`; return wrap(await hub("/v1/explain", { series_id: b.series_id, horizon: horizonOf(b) })); }],
  ["POST /v1/catalog", async (raw) => wrap(await catalog(obj(raw)))],
]);
// A bundle with no verticals (the supplier pack, Batch 3.1) sells only its own routes: no briefs or hub series.
if (!PACK.verticals.length) for (const k of ["POST /v1/verticals", "POST /v1/brief", "POST /v1/overview", "POST /v1/signals", "POST /v1/signal", "POST /v1/explain", "POST /v1/catalog"]) routes.delete(k);
// The fields /v1/events reads. Anything else is refused (0.9.0): a misspelt filter such as 'entity'
// used to be ignored, so the caller got every event back unfiltered.
const EVENT_FIELDS = ["entity_id", "event_type", "severity", "since", "limit"];

// What a /v1/events answer searched (0.9.0): the filters it applied and, per source that can hold
// events for this scope, how many it returned and whether that source is current. An empty list
// then says "these sources were read and are current" or "this source is stale", never just 0.
async function eventsSearched(b, entity, events) {
  const filters = Object.fromEntries(EVENT_FIELDS.map((k) => [k, b[k] === undefined ? null : b[k]]));
  if (entity) filters.entity_id = entity;
  const cfg = PACK.evidence_packet;
  if (!cfg) return { filters, scope: PACK.events_scope, sources: null };
  const EV = require("./lib/evidence");
  const ids = entity
    ? EV.sourcesFor(cfg, { entity_id: entity, industry: (entityCache.map && entityCache.map.get(entity) || {}).industry || null })
    : [...new Set(cfg.sources.map((s) => s.source_id))];
  const src = await hubOptional("/v1/sources", {}).catch(() => null);
  const health = new Map(((src && src.sources) || []).map((s) => [s.source_id, s]));
  const now = Date.now();
  const sources = ids.map((id) => {
    const line = EV.coverageLine(id, events.filter((e) => e.source_id === id).length, health, now, (src && src.collector) || null);
    const { items_in_window, ...rest } = line;
    return { ...rest, events_returned: items_in_window };
  });
  const limit = Number.isInteger(b.limit) ? b.limit : null;
  const notes = [];
  if (!events.length) notes.push("No events matched these filters. Each source listed was searched; a source marked stale or failed may be missing recent events.");
  if (limit && events.length >= limit) notes.push(`the list stopped at 'limit' (${limit}); older events may exist.`);
  const bad = sources.filter((s) => s.status === "stale" || s.status === "failed");
  if (bad.length) notes.push(`not current: ${bad.map((s) => `${s.source_id} (${s.status})`).join(", ")}.`);
  return { filters, scope: PACK.events_scope, sources, complete: !bad.length && !(limit && events.length >= limit), notes };
}

if (PACK.events_scope) {
  // Bundles without an industry scope (company) only answer for one of their own entities.
  routes.set("POST /v1/events", async (raw) => {
    const b = obj(raw);
    const unknown = Object.keys(b).filter((k) => !EVENT_FIELDS.includes(k));
    if (unknown.length) throw new ClientError(400, "invalid_input", `unknown field(s): ${unknown.join(", ")}; /v1/events takes ${EVENT_FIELDS.join(", ")}`);
    const { id: entity, resolution } = await entityRef(b, !PACK.events_scope.industry);
    if (entity) await entityInfo(entity).catch(() => null); // loads industry for the source list
    const res = await hub("/v1/events", { ...pick(b), ...PACK.events_scope, ...(entity ? { entity_id: entity } : {}) });
    let searched = null;
    try {
      searched = await eventsSearched(b, entity, res.events || []);
    } catch (e) {
      console.error(JSON.stringify({ searched_error: String(e && e.message) }));
    }
    const out = wrap(withResolution({ ...res, ...(searched ? { searched } : {}) }, resolution));
    return withVerified(out, VF.forEvents, { entityId: entity });
  });
}
if (PACK.evidence_packet) {
  // Dated, cited regulatory events for one entity in a window (lib/evidence.js). Reads only the hub's
  // /v1/events and /v1/sources, so nothing on the hub changes.
  const EV = require("./lib/evidence");
  routes.set("POST /v1/evidence-packet", async (raw) => {
    const b = obj(raw);
    const r = await resolveId(b.entity_id, PACK.evidence_packet.entities);
    const input = EV.parseInput(r ? { ...b, entity_id: r.id } : b, PACK.evidence_packet);
    const entity = await entityInfo(input.entity);
    const ask = (extra) => hub("/v1/events", { entity_id: input.entity, since: input.from, limit: EV.HUB_LIMIT, ...extra }).then((r) => r.events);
    let lists = input.kinds ? await Promise.all(input.kinds.map((k) => ask({ event_type: k }))) : [await ask({})];
    // One list hit the hub limit: ask again kind by kind (each kind gets its own 500), up to 10 kinds.
    if (!input.kinds && lists[0].length >= EV.HUB_LIMIT) {
      const kinds = [...new Set(lists[0].map((e) => e.event_type))];
      if (kinds.length <= 10) lists = await Promise.all(kinds.map((k) => ask({ event_type: k })));
    }
    const src = await hubOptional("/v1/sources", {});
    const health = new Map(((src && src.sources) || []).map((s) => [s.source_id, s]));
    const out = wrap(withResolution(EV.buildPacket({ input, entity, cfg: PACK.evidence_packet, lists, health, collector: (src && src.collector) || null }), r && r.resolution));
    const final = await withVerified(out, VF.forEvidencePacket, { entityId: entity.ticker ? input.entity : null });
    // Only the default packet (last 365 days, first page, no filters) is a comparable snapshot.
    if (!["from", "to", "kinds", "q", "cursor", "max_items"].some((k) => b[k] !== undefined)) snapshot("evidence-packet:default", input.entity, final);
    return final;
  });
}
// Set by the changes block (Batch 2.4): entity_id -> {r, scope}, for /v1/changes and /v1/watch events targets.
let changesEntity = null;
if (PACK.changes) {
  // Batch 2.4 (2026-12-07): what changed about one entity since a date (hub POST /v1/changes, lib/changes.js there).
  // The bundle's `changes` block sets the scope: which hub sources count, and whether award notices naming the company
  // and changed service answers are included. `since` takes a date or time, or 7d/30d/90d/365d back from now.
  const CH = PACK.changes;
  const FIELDS = ["entity_id", "since", "until", "limit"];
  // Own entities first (this pack's ids and topics), then, where the bundle allows it, any company in the registry.
  // Returns {r: {id, resolution}, scope} (scope: the changes block that applies); shared with /v1/watch (Batch 4.2).
  changesEntity = async (entityId, field = "entity_id") => {
    const own = [...new Set([...(PACK.entities || []), ...(CH.entities || [])])];
    let r = await resolveId(entityId, own).catch((e) => {
      if (CH.registry_companies && e instanceof ClientError && e.code === "entity_not_covered") return null;
      throw e;
    });
    let scope = CH;
    if (!r && CH.registry_companies && typeof entityId === "string" && entityId.trim()) {
      const res = await hub("/v1/resolve", { ids: [entityId.trim()] }).catch(() => null);
      const hit = res && res.resolved && res.resolved[0];
      const info = hit ? await entityInfo(hit.entity_id).catch(() => null) : null;
      if (info && info.ticker) {
        r = { id: hit.entity_id, resolution: { input: hit.input, entity_id: hit.entity_id, matched_on: hit.matched_on } };
        scope = CH.registry_companies;
      }
    }
    if (!r) throw new ClientError(400, "unknown_entity", `field '${field}' must be one of: ${own.join(", ")}${CH.registry_companies ? ", or any company the registry knows (LEI, CIK, ticker or name)" : " (or an LEI, CIK, CUSIP, ISIN or name of one)"}`, { field, valid: own });
    return { r, scope };
  };
  routes.set("POST /v1/changes", async (raw, req) => {
    const b = obj(raw);
    const unknown = Object.keys(b).filter((k) => !FIELDS.includes(k));
    if (unknown.length) throw new ClientError(400, "invalid_input", `unknown field(s): ${unknown.join(", ")}; /v1/changes takes ${FIELDS.join(", ")}`);
    if (b.since === undefined || b.since === null || b.since === "") throw new ClientError(400, "invalid_input", "field 'since' is required: a date (YYYY-MM-DD), a time (RFC 3339), or 7d, 30d, 90d or 365d", { field: "since", valid: HORIZONS });
    const since = HORIZONS.includes(b.since) ? new Date(Date.now() - Number(b.since.replace("d", "")) * DAY).toISOString() : b.since;
    const { r, scope } = await changesEntity(b.entity_id);
    req.usageTag = `entity=${r.id}`;
    const info = await entityInfo(r.id).catch(() => null);
    const res = await hub("/v1/changes", {
      entity_id: r.id, since, ...(b.until !== undefined ? { until: b.until } : {}), ...(b.limit !== undefined ? { limit: b.limit } : {}),
      ...(scope.source_ids ? { source_ids: scope.source_ids } : {}), awards: !!scope.awards, answers: scope.answers !== false,
    });
    const { entity_resolution, ...rest } = res;
    const out = wrap(withResolution(rest, r.resolution));
    return withVerified(out, VF.forChanges, { entityId: info && info.ticker ? r.id : null });
  });
}
// Set by the supplier block: a supplier input (a UEI, say) -> the recipient's legal name on USAspending, so a UEI the
// registry does not hold can still find its registry company by name.
let supplierNameOf = null;
if (PACK.correlate) {
  // Batch 4.1 (R16, 2026-12-09): which records from different domains (SEC filings, FDA actions, clinical trials,
  // federal awards, supplier score changes, attention spikes) fell close together for one company, with base rates
  // across the registry; correlation, not causation (hub POST /v1/correlate, lib/correlate.js there). The company
  // pack takes entity_id, the supplier pack supplier; either way only the registry's companies are covered.
  const KEY = PACK.correlate.input || "entity_id";
  const FIELDS = [KEY, "since", "until", "window_days", "limit"];
  routes.set("POST /v1/correlate", async (raw, req) => {
    const b = obj(raw);
    const unknown = Object.keys(b).filter((k) => !FIELDS.includes(k));
    if (unknown.length) throw new ClientError(400, "invalid_input", `unknown field(s): ${unknown.join(", ")}; /v1/correlate takes ${FIELDS.join(", ")}`);
    const id = b[KEY];
    if (typeof id !== "string" || !id.trim()) throw new ClientError(400, "invalid_input", `field '${KEY}' is required: a registry company's ticker, LEI, CIK, UEI or name`, { field: KEY });
    const lookup = async (x) => {
      const res = await hub("/v1/resolve", { ids: [x] }).catch(() => null);
      return (res && res.resolved && res.resolved[0]) || null;
    };
    let hit = await lookup(id.trim());
    if (!hit && supplierNameOf) {
      const name = await supplierNameOf(id.trim()).catch(() => null);
      const byName = name ? await lookup(name) : null;
      if (byName) hit = { ...byName, input: id.trim(), matched_on: `${byName.matched_on}_via_usaspending` };
    }
    const info = hit && hit.entity_id ? await entityInfo(hit.entity_id).catch(() => null) : null;
    if (!info || !info.ticker) {
      const all = await hub("/v1/entities", { entity_type: "company" }).catch(() => null);
      const valid = ((all && all.entities) || []).filter((x) => x.ticker || (x.identifiers && x.identifiers.ticker)).map((x) => x.entity_id);
      throw new ClientError(400, "not_covered", `'${id}' is not one of the registry's companies; correlation covers ${valid.length ? valid.join(", ") : "the registry's companies"} (by ticker, LEI, CIK, UEI or name)`, { field: KEY, ...(valid.length ? { valid } : {}) });
    }
    const since = HORIZONS.includes(b.since) ? new Date(Date.now() - Number(b.since.replace("d", "")) * DAY).toISOString() : b.since;
    req.usageTag = `entity=${hit.entity_id}`;
    const out = await hub("/v1/correlate", { entity_id: hit.entity_id, ...(since !== undefined ? { since } : {}), ...(b.until !== undefined ? { until: b.until } : {}),
      ...(b.window_days !== undefined ? { window_days: b.window_days } : {}), ...(b.limit !== undefined ? { limit: b.limit } : {}) });
    const { entity_resolution, ...rest } = out;
    return withVerified(wrap(withResolution(rest, { input: id, entity_id: hit.entity_id, matched_on: hit.matched_on })), VF.forCorrelation, { entityId: hit.entity_id });
  });
}
if ((PACK.extra_routes || []).includes("token_risk")) {
  // Build 2: token control and exit risk for established EVM tokens, from the hub's replica of the Pi's snapshot.
  // Same request shape as pump-check ({tokens: [{chain, address}]}, 1-10); Solana, memecoin launches and other chains
  // are out of scope and point to pump-check.
  const TR = require("./lib/tokenrisk");
  routes.set("POST /v1/token-risk", async (raw) => {
    const out = wrap(await TR.answer(obj(raw), (body) => hub("/v1/token-risk", body)));
    return withVerified(out, VF.forTokenRisk);
  });
}
// Batch 3.1 (R1): Supplier Intelligence. Live USAspending.gov and GLEIF reads (free, public, no key), plus the hub
// registry for identifiers; lib/supplier.js has the logic and the sources. Answers about a company the registry
// knows are recorded in the hub's snapshot history, like every other entity answer.
let SUPPLIER = null;
// ---- hazard exposure for locations, portfolios and suppliers (Batch 5.2, plan R2) -------------------------
// bundle.exposure: {vertical} names this pack's own hazard brief (public sector: POST /v1/exposure), or
// {vertical, vertical_from} borrows another bundle's (the supplier pack: a hazard block on profile and score).
// package-psm.js inlines a borrowed vertical as exposure.vertical_def, since a deployed pack ships one bundle.
let EXPOSURE = null;
let UFLPA_LOADER = null;
if (PACK.exposure) {
  const X = require("./lib/exposure");
  const GEO = require("./lib/geocode");
  const ex = PACK.exposure;
  const vdef = VERTICALS.get(ex.vertical) || ex.vertical_def
    || require(path.join(path.dirname(path.resolve(__dirname, process.env.PACK_FILE || "bundle.json")), `${ex.vertical_from}.json`)).verticals.find((v) => v.id === ex.vertical);
  if (!vdef) throw new Error(`bundle.exposure: no vertical '${ex.vertical}'`);
  const REGION = /^(us|ca)-[a-z]{2}$/;
  const regionIds = (PACK.entities || []).filter((e) => REGION.test(e));
  const GEO_TTL = Number(process.env.GEOCODE_CACHE_SECONDS || 86400) * 1000;
  const GEO_TIMEOUT = Number(process.env.GEOCODER_TIMEOUT_MS || 15000);
  const geoFetch = (url, init) => fetchJSON(url, init, GEO_TIMEOUT);
  const g = GEO.geocoder({ fetchJSON: geoFetch });
  // Geocodes are cached a day (an address does not move); a miss is cached too, an upstream failure is not.
  const geocode = {
    address: async (text, country) => (await cached(`geo a ${country || ""} ${text.toLowerCase()}`, GEO_TTL, async () => ({ hit: await g.address(text, country) }))).value.hit,
    point: async (lat, lon) => (await cached(`geo p ${lat} ${lon}`, GEO_TTL, async () => ({ hit: await g.point(lat, lon) }))).value.hit,
  };
  const regionBrief = async (region, horizon) => (await cached(`exposure-brief ${region} ${horizon}`, TTL, () => brief(vdef, { horizon, entity: region }))).value;
  // Only the vertical's own event types: a state also carries WARN layoff notices (Batch 6.1), which are not hazards.
  const regionEvents = async (region, horizon) => (await cached(`exposure-events ${region} ${horizon}`, TTL, async () => (await hub("/v1/events", { entity_id: region, since: sinceFor(horizon), limit: 500 })).events
    .filter((e) => !vdef.event_types || vdef.event_types.includes(e.event_type)))).value;
  const resolveRegion = async (text) => {
    const t = text.trim().toLowerCase();
    if (REGION.test(t)) return !regionIds.length || regionIds.includes(t) ? t : null;
    const hit = GEO.fromText(`, ${text}`) || GEO.fromText(text);
    if (hit) return hit.region;
    const r = await hub("/v1/resolve", { ids: [text.trim()] }).catch(() => null);
    const id = r && r.resolved && r.resolved[0] && r.resolved[0].entity_id;
    return id && REGION.test(id) ? id : null;
  };
  const scaleOf = { high: `60+ = ${vdef.labels.high}`, mid: `41-59 = ${vdef.labels.mid}`, low: `40 or less = ${vdef.labels.low}`, note: "Each region against its own history: 50 is ordinary, lower is more hazard and loss activity than usual." };
  const run = (body, horizon) => X.exposure(body, {
    horizon, geocode, resolveRegion, scale: scaleOf,
    brief: (r) => regionBrief(r, horizon), events: (r) => regionEvents(r, horizon),
    labelFor: (score) => V.labelFor(score, vdef.labels),
  });
  EXPOSURE = {
    run,
    // A supplier's hazard block: its USAspending address (state, or province for a Canadian recipient). Never
    // changes the supplier's own score; a failure reads as status unavailable.
    async forSupplier(loc, horizon) {
      const st = loc && loc.state ? String(loc.state).toLowerCase() : null;
      const country = loc && loc.country ? String(loc.country).toUpperCase() : null;
      const region = st && (country === "USA" || country === "US" || !country) ? `us-${st}` : st && (country === "CAN" || country === "CA") ? `ca-${st}` : null;
      if (!region || !REGION.test(region)) return { status: "not_covered", reason: "the supplier's address is outside the US and Canada, or has no state" };
      try {
        const r = await run({ location: { region } }, horizon);
        const l = r.location;
        if (l.status !== "ok") return { status: l.status, region, reason: l.reason };
        return { status: "ok", region, region_name: l.resolved.region_name, basis: "the supplier's address on its USAspending record (state level)", horizon, score: l.score, label: l.label, trend: l.trend, drivers: l.drivers, risk_flags: l.risk_flags, region_event_count: l.evidence.region_event_count, region_events: l.evidence.region_events, scale: r.scale, note: "Hazard and loss activity where the supplier is based, against that state's own history; it does not change the supplier score." };
      } catch (e) {
        return { status: "unavailable", region, reason: String((e && e.message) || e).slice(0, 120) };
      }
    },
  };
  if (VERTICALS.has(ex.vertical)) {
    routes.set("POST /v1/exposure", async (raw, req) => {
      const b = obj(raw);
      const unknown = Object.keys(b).filter((k) => !["location", "locations", "horizon"].includes(k));
      if (unknown.length) throw new ClientError(400, "invalid_input", `unknown field(s): ${unknown.join(", ")}; /v1/exposure takes location or locations, and horizon`);
      try {
        const out = await run(b, horizonOf(b, PACK.exposure.horizon || PACK.default_horizon));
        req.usageTag = `exposure=${out.portfolio ? out.portfolio.locations : 1}`;
        return wrap(out);
      } catch (e) {
        if (e instanceof X.ExposureError) throw new ClientError(400, e.code, e.message, e.details);
        throw e;
      }
    });
  }
}

let MONITOR = null;
if ((PACK.extra_routes || []).includes("supplier")) {
  const S = require("./lib/supplier");
  const SUP_TTL = (PACK.supplier_cache_seconds || 3600) * 1000;
  const USA = (process.env.USASPENDING_URL || "https://api.usaspending.gov").replace(/\/$/, "");
  const GLEIF = (process.env.GLEIF_URL || "https://api.gleif.org/api/v1").replace(/\/$/, "");
  const SUP_TIMEOUT = Number(process.env.SUPPLIER_TIMEOUT_MS || 20000);
  const usa = async (method, p, body) => (await cached(`usa ${method} ${p} ${body ? JSON.stringify(body) : ""}`, SUP_TTL, async () => {
    const res = await withRetry(() => fetchJSON(`${USA}${p}`, method === "GET" ? {} : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, SUP_TIMEOUT));
    if (!res.ok) throw new ClientError(400, "upstream_unavailable", `USAspending answered HTTP ${res.status}; try again shortly`);
    return res.body;
  })).value;
  const gleif = async (p) => (await cached(`gleif ${p}`, SUP_TTL, () => withRetry(() => fetchJSON(`${GLEIF}${p}`, { headers: { Accept: "application/vnd.api+json" } }, SUP_TIMEOUT)))).value;
  supplierNameOf = async (id) => (await S.resolve(id, { usa, gleif, hubResolve: async () => null })).rec.name;
  const hubResolve = async (id) => {
    const r = await hub("/v1/resolve", { ids: [id] });
    return (r && r.resolved && r.resolved[0]) || null;
  };
  // Batch 3.2: compliance and financial risk (lib/supplier-risk.js). EPA ECHO and the Consolidated Screening List
  // need no key; the Department of Labor API needs DOL_API_KEY and SEC EDGAR a contact User-Agent
  // (PMIC_SEC_USER_AGENT). Without them those sections answer not_checked and the rest still works.
  const R = require("./lib/supplier-risk");
  const Sc = require("./lib/supplier-score");
  const ECHO = (process.env.ECHO_URL || "https://echodata.epa.gov/echo").replace(/\/$/, "");
  const DOL = (process.env.DOL_API_URL || "https://apiprod.dol.gov/v4/get").replace(/\/$/, "");
  const DOL_KEY = process.env.DOL_API_KEY || "";
  const SEC_UA = process.env.PMIC_SEC_USER_AGENT || "";
  const CSL_URL = process.env.CSL_URL || "https://data.trade.gov/downloadable_consolidated_screening_list/v1/consolidated.json";
  const CSL_TIMEOUT = Number(process.env.CSL_TIMEOUT_MS || 120000);
  const BROWSER_UA = { "User-Agent": "Mozilla/5.0 (compatible; PMIC-supplier/0.2)" }; // ECHO answers 503 to Node's default agent
  const echo = async (p) => (await cached(`echo ${p}`, SUP_TTL, async () => {
    const res = await fetchJSON(`${ECHO}${p}`, { headers: BROWSER_UA }, SUP_TIMEOUT); // no retry: ECHO answers bursts with 429
    if (!res.ok) throw Object.assign(new Error(`echo ${res.status}`), { status: res.status });
    return res.body;
  })).value;
  const dol = async (endpoint, params) => {
    if (!DOL_KEY) return null;
    const qs = new URLSearchParams({ ...params, "X-API-KEY": DOL_KEY }).toString();
    // The key rides in the query (the DOL API's documented form): it is in the cache key but never logged or returned.
    return (await cached(`dol ${endpoint} ${JSON.stringify(params)}`, SUP_TTL, async () => {
      let res;
      try {
        res = await fetchJSON(`${DOL}/${endpoint}/json?${qs}`, {}, SUP_TIMEOUT);
      } catch (e) {
        throw new Error(`dol ${endpoint}: no answer`); // the upstream error quotes the URL, which holds the key
      }
      if (!res.ok) throw Object.assign(new Error(`dol ${endpoint} ${res.status}`), { status: res.status });
      return res.body;
    })).value;
  };
  const sec = async (url) => {
    if (!SEC_UA) return null;
    return (await cached(`sec ${url}`, SUP_TTL, async () => {
      const res = await withRetry(() => fetchJSON(url, { headers: { "User-Agent": SEC_UA } }, SUP_TIMEOUT));
      if (!res.ok) throw new Error(`sec ${res.status}`);
      return res.body;
    })).value;
  };
  const secText = async (url) => {
    if (!SEC_UA || !/^https:\/\/www\.sec\.gov\/Archives\//.test(url)) return null;
    return (await cached(`sectext ${url}`, SUP_TTL, async () => {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), SUP_TIMEOUT);
      try {
        const res = await fetch(url, { headers: { "User-Agent": SEC_UA }, signal: ctl.signal });
        if (!res.ok) throw new Error(`sec ${res.status}`);
        return (await res.text()).slice(0, 400000);
      } finally {
        clearTimeout(t);
      }
    })).value;
  };
  // Batch 3.3: SourceProof (POST /v1/verify) on the same Docker network checks cited pages for /v1/supplier/score
  // when the caller passes verify: true. Unset SOURCEPROOF_URL = not connected (the answer says so).
  const SOURCEPROOF = (process.env.SOURCEPROOF_URL || "").replace(/\/$/, "");
  const sourceproof = SOURCEPROOF ? async (body) => {
    const res = await fetchJSON(`${SOURCEPROOF}/v1/verify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, Number(process.env.SOURCEPROOF_TIMEOUT_MS || 12000));
    if (!res.ok) throw new Error(`sourceproof ${res.status}`);
    return res.body;
  } : null;
  const secTickers = async () => (SEC_UA ? (await cached("sec tickers", 24 * 3600000, () => sec("https://www.sec.gov/files/company_tickers.json"))).value : null);
  // The screening list (about 34 MB, about 26,000 entries) is read once a day; the last good copy is kept if a refresh fails.
  let cslState = null;
  let cslLoading = null;
  const loadCsl = async () => {
    const res = await fetchJSON(CSL_URL, { headers: BROWSER_UA }, CSL_TIMEOUT);
    if (!res.ok || !res.body || !Array.isArray(res.body.results)) throw new Error(`csl ${res.status}`);
    const results = res.body.results.map((e) => ({ source: e.source, name: e.name, alt_names: e.alt_names, programs: e.programs, start_date: e.start_date, addresses: (e.addresses || []).slice(0, 1).map((a) => ({ country: a.country })), country: e.country, federal_register_notice: e.federal_register_notice, source_list_url: e.source_list_url, id: e.id }));
    cslState = { results, sources: [...new Set(results.map((e) => e.source))].sort(), loaded_at: new Date().toISOString(), fetched: Date.now() };
    return cslState;
  };
  const csl = async () => {
    if (cslState && Date.now() - cslState.fetched < 24 * 3600000) return cslState;
    if (!cslLoading) cslLoading = loadCsl().finally(() => { cslLoading = null; });
    try {
      return await cslLoading;
    } catch (e) {
      if (cslState) return cslState;
      throw e;
    }
  };
  if (process.env.CSL_PRELOAD !== "0") csl().catch(() => {}); // warm it at start, so the first answer does not wait
  // Batch 7.3: the UFLPA Entity List. DHS refuses data-centre addresses (HTTP 403 from the hub's server), so the
  // collector reads the page and pushes the parsed list to the hub (lib/sync.js reflists): the hub's copy first, the
  // DHS page second, and a copy older than 8 days only when neither answers (its loaded_at says how old it is).
  const UFLPA_URL = process.env.UFLPA_URL || "https://www.dhs.gov/uflpa-entity-list";
  const UFLPA_MAX_AGE = 8 * 86400000;
  const U = require("./lib/uflpa");
  let uflpaState = null;
  const uflpa = async () => {
    if (uflpaState && Date.now() - uflpaState.fetched < 6 * 3600000 && Date.now() - Date.parse(uflpaState.loaded_at) < UFLPA_MAX_AGE) return uflpaState;
    const why = [];
    let stale = null;
    try {
      const r = await hub("/v1/reflist", { name: "uflpa" });
      if (!Array.isArray(r.list) || r.list.length < 50) throw new Error(`only ${Array.isArray(r.list) ? r.list.length : 0} entities`);
      const st = { list: r.list, loaded_at: r.loaded_at, via: "hub", fetched: Date.now() };
      if (Date.now() - Date.parse(r.loaded_at) < UFLPA_MAX_AGE) return (uflpaState = st);
      stale = st;
      why.push(`hub copy from ${r.loaded_at}`);
    } catch (e) {
      why.push(`hub: ${String(e.message).slice(0, 60)}`);
    }
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), SUP_TIMEOUT);
      let html;
      try {
        const res = await fetch(UFLPA_URL, { headers: { "User-Agent": "PMIC-supplier/0.7 (public data research)" }, signal: ctl.signal });
        if (!res.ok) throw new Error(`dhs ${res.status}`);
        html = await res.text();
      } finally {
        clearTimeout(t);
      }
      return (uflpaState = { list: U.parseUflpa(html), loaded_at: new Date().toISOString(), via: "dhs", fetched: Date.now() });
    } catch (e) {
      why.push(String(e.message).slice(0, 60));
    }
    const older = [stale, uflpaState].filter(Boolean).sort((a, b) => Date.parse(b.loaded_at) - Date.parse(a.loaded_at))[0];
    if (older) return (uflpaState = { ...older, fetched: Date.now() });
    throw new Error(why.join("; "));
  };
  UFLPA_LOADER = uflpa;
  const deps = () => ({ usa, gleif, hubResolve, echo, dol, sec, secText, secTickers, csl, sourceproof, service: PACK.service_id, version: PACK.version, now: Date.now() });
  const FIELDS = { profile: ["supplier"], contracts: ["supplier", "from", "to", "sort", "limit", "family"], relationships: ["supplier", "from", "to"], compliance: ["supplier", "from", "to"], "financial-risk": ["supplier", "from", "to"], score: ["supplier", "from", "to", "verify"] };
  const FN = { profile: S.profile, contracts: S.contracts, relationships: S.relationships, compliance: R.compliance, "financial-risk": R.financialRisk, score: Sc.score };
  const run = (name) => async (raw, req) => {
    const b = obj(raw);
    const unknown = Object.keys(b).filter((k) => !FIELDS[name].includes(k));
    if (unknown.length) throw new ClientError(400, "invalid_input", `unknown field(s): ${unknown.join(", ")}; /v1/supplier/${name} takes ${FIELDS[name].join(", ")}`);
    let r;
    try {
      r = await FN[name](b, deps());
    } catch (e) {
      if (e instanceof S.SupplierError) throw new ClientError(e.status, e.code, e.message, e.details);
      throw e;
    }
    req.usageTag = `supplier=${r.out.supplier.uei}`;
    const out = wrap(r.out);
    if (r.entityId) snapshot(`supplier:${name}`, r.entityId, out);
    // Batch 5.2: profile and score carry the hazard exposure where the supplier is based. Added after the
    // snapshot, so a moving hazard reading never makes a new row in the supplier's own history.
    if (EXPOSURE && (name === "profile" || name === "score")) {
      const loc = name === "profile" ? r.out.supplier.location
        : await S.profile({ supplier: r.out.supplier.uei }, deps()).then((p) => p.out.supplier.location).catch(() => null);
      out.hazard_exposure = await EXPOSURE.forSupplier(loc, PACK.exposure.horizon || PACK.default_horizon);
    }
    return out;
  };
  for (const name of Object.keys(FIELDS)) routes.set(`POST /v1/supplier/${name}`, run(name));
  // Batch 7.3 (R3): the supply chain graph (lib/supply-chain.js). Any company with an LEI, not only federal
  // contractors; the pack's trade briefs and, for drug makers, their FDA manufacturing footprint ride along.
  const SC = require("./lib/supply-chain");
  const SC_FIELDS = ["supplier", "max_subsidiaries"];
  routes.set("POST /v1/supplier/supply-chain", async (raw, req) => {
    const b = obj(raw);
    const unknown = Object.keys(b).filter((k) => !SC_FIELDS.includes(k));
    if (unknown.length) throw new ClientError(400, "invalid_input", `unknown field(s): ${unknown.join(", ")}; /v1/supplier/supply-chain takes ${SC_FIELDS.join(", ")}`);
    let r;
    try {
      r = await SC.supplyChain(b, { gleif, hubResolve, csl, uflpa, now: Date.now() });
    } catch (e) {
      if (e instanceof SC.ChainError) throw new ClientError(e.status, e.code, e.message, e.details);
      throw e;
    }
    req.usageTag = `supplier=${r.out.supplier.lei}`;
    const out = wrap(r.out);
    if (r.entityId) snapshot("supplier:supply-chain", r.entityId, out);
    // Context, added after the snapshot so moving market readings never make a new history row.
    out.market_context = await Promise.all(PACK.verticals.filter((v) => !needsEntity(v)).map(async (v) => {
      try {
        const x = await brief(v, { horizon: PACK.default_horizon, entity: null, countries: null });
        return { vertical: v.id, title: v.title, status: x.status, score: x.score ?? null, label: x.label ?? null, summary: x.summary || null };
      } catch (e) {
        return { vertical: v.id, title: v.title, status: "unavailable" };
      }
    }));
    if (r.entityId) {
      const ids = ["sites_weekly", "site_countries_weekly", "site_country_hhi_weekly", "foreign_sites_pct_weekly", "ingredients_thin_supply_pct_quarterly"].map((k) => `fdamfg:${r.entityId}:${k}`);
      const rows = (await Promise.all(ids.map((id) => hub("/v1/signal", { series_id: id }).then((x) => x && x.status === "ok" && x.value ? { series_id: id, label: (x.metric && x.metric.label) || null, value: x.value.current, unit: x.value.unit, as_of: x.value.as_of } : null).catch(() => null)))).filter(Boolean);
      if (rows.length) out.fda_manufacturing = { note: "FDA-registered drug establishments and ingredient supplier depth for this company (pmic-pharma-signals company-manufacturing)", series: rows };
    }
    return out;
  });
  SUPPLIER = {
    profile: (b) => S.profile(b, deps()),
    // Batch C.2: the dossier sections reuse these routes' own functions.
    run: (name, b) => FN[name](b, deps()),
    supplyChain: (b) => SC.supplyChain(b, { gleif, hubResolve, csl, uflpa, now: Date.now() }),
    resolve: (input) => S.resolve(input, deps()),
    resolveLei: (input) => SC.resolveLei(input, { gleif, hubResolve }),
    leiName: async (lei) => {
      const r = await gleif(`/lei-records/${lei}`).catch(() => null);
      return r && r.ok && r.body && r.body.data ? require("./lib/gleif").entityOf(r.body.data).legal_name : null;
    },
    SupplierError: S.SupplierError,
    ChainError: SC.ChainError,
  };

  // Batch 3.4 (R18, R21): the supplier monitor (lib/supplier-monitor.js). Watches live in one JSON file on the
  // container's volume (SUPPLIER_MONITOR_DIR); the scheduler re-scores watched suppliers every 12 hours and sends
  // signed webhooks. Set SUPPLIER_MONITOR=0 to stop the scheduler (the routes still answer).
  const M = require("./lib/supplier-monitor");
  const monitorDir = process.env.SUPPLIER_MONITOR_DIR
    || (require.main === module ? "/var/lib/pmic-supplier" : path.join(require("os").tmpdir(), `pmic-supplier-monitor-${process.pid}`));
  MONITOR = M.createMonitor({
    dataDir: monitorDir,
    score: async (input) => (await Sc.score({ supplier: input }, deps())).out,
    deliver: M.httpsDeliver(),
    log: (m) => console.error(m),
  });
  const mon = (fn) => async (raw, req) => {
    req.usageTag = "supplier=monitor";
    try {
      return wrap(await fn(obj(raw)));
    } catch (e) {
      if (e instanceof M.MonitorError || e instanceof S.SupplierError) throw new ClientError(e.status, e.code, e.message, e.details);
      throw e;
    }
  };
  routes.set("POST /v1/supplier/monitor", mon(MONITOR.create));
  for (const name of ["status", "refresh", "feed", "renew", "delete"]) routes.set(`POST /v1/supplier/monitor/${name}`, mon(MONITOR[name]));
}
if ((PACK.extra_routes || []).includes("inflation_adjust")) routes.set("POST /v1/inflation/adjust", async (raw) => wrap(await inflationAdjust(obj(raw))));
if ((PACK.extra_routes || []).includes("crypto_tools")) {
  // Deterministic utilities: no hub, no network. Bad input is a 400 with the reason.
  const T = require("./lib/cryptotools");
  const tool = (fn, hint) => async (raw) => {
    const r = fn(obj(raw));
    if (r.error) throw new ClientError(400, "invalid_input", r.error, hint);
    return wrap(r);
  };
  const address = tool(T.addressCheck);
  routes.set("POST /v1/tools/address", async (raw) => withVerified(await address(raw), VF.forAddress));
  routes.set("POST /v1/tools/units", tool(T.unitConvert, { valid_units: Object.keys(T.UNITS), or: "pass 'decimals' (0-36) with from/to 'raw' or 'token' for any token" }));
}

// Every vertical end to end through the hub. 200 only if each one answers status ok with a score,
// so a deploy probed at /v1/selftest proves the service on the server without a shell there.
// Company verticals do not apply to every company (banks report no capex, Pfizer no operating
// income), so an entity vertical passes when any of up to three companies scores, tried in order:
// the bundle's selftest_entities, then the rest.
// Batch C.2 (R20): dossiers (lib/dossier.js), the kinds and sections set in bundle.dossiers. A section is one of the
// pack's own answers: a supplier route ({route}), a set of briefs ({briefs}) or the subject's dated events ({events}).
let DOSSIERS = null;
if (Array.isArray(PACK.dossiers) && PACK.dossiers.length) {
  const D = require("./lib/dossier");
  const REGION = /^(us|ca)-[a-z]{2}$/;
  const fedOf = async (value) => {
    try {
      const r = await SUPPLIER.resolve(value);
      return { uei: r.rec.uei, name: r.rec.name, lei: r.lei || (r.registry && r.registry.lei) || null, entity_id: r.registry ? r.registry.entity_id : null, resolution: r.resolution };
    } catch (e) {
      if (e instanceof SUPPLIER.SupplierError && e.code === "supplier_not_found") return null;
      if (e instanceof SUPPLIER.SupplierError && e.code !== "upstream_unavailable") throw e;
      return { error: "USAspending did not answer during the plan; plan again for these sections" };
    }
  };
  const RESOLVE = {
    supplier: async (value) => {
      const f = await fedOf(value);
      if (!f) throw new ClientError(400, "supplier_not_found", `no USAspending recipient matches '${value}'; pass its UEI, or use kind 'counterparty' for a company that is not a federal contractor`, { field: "supplier" });
      if (f.error) throw new ClientError(400, "upstream_unavailable", "USAspending did not answer; try again shortly", { field: "supplier" });
      const { resolution, ...subject } = f;
      // A UEI or a name gives no LEI by itself: GLEIF's exact legal name may (the supply chain section needs it).
      if (!subject.lei) subject.lei = await SUPPLIER.resolveLei(subject.name).then((l) => l.lei).catch(() => null);
      return { subject, resolution };
    },
    counterparty: async (value) => {
      const l = await SUPPLIER.resolveLei(value);
      // Its federal record: by the name or id given, then by its LEI (the registry or GLEIF's legal name).
      let f = await fedOf(value);
      if (!f && l.lei !== value.toUpperCase()) f = await fedOf(l.lei);
      const fed = f && !f.error ? f : null;
      const subject = { lei: l.lei, name: (await SUPPLIER.leiName(l.lei)) || (fed && fed.name) || null, entity_id: l.entityId || (fed && fed.entity_id) || null, uei: fed ? fed.uei : null };
      const unavailable = {};
      if (f && f.error) for (const s of PACK.dossiers.find((k) => k.id === "counterparty").sections) if ((s.requires || []).includes("uei")) unavailable[s.id] = f.error;
      return { subject, resolution: l.resolution, unavailable };
    },
    entity: async (value) => {
      const { id, resolution } = await entityRef({ entity_id: value }, true);
      const info = await entityInfo(id).catch(() => ({ entity_id: id }));
      return { subject: { entity_id: id, name: info.name || null, ticker: info.ticker || null }, resolution };
    },
    region: async (value) => {
      const regions = (PACK.entities || []).filter((e) => REGION.test(e));
      const { id, resolution } = await entityRef({ entity_id: value }, true).catch((e) => {
        throw new ClientError(400, "invalid_input", `field 'region' must be a US state or territory or a Canadian province: ${regions.slice(0, 8).join(", ")}, ... (us-<postal code> or ca-<code>)`, { field: "region", valid: regions });
      });
      if (!REGION.test(id)) throw new ClientError(400, "invalid_input", `'${value}' is not a region; pass a US state or territory or a Canadian province such as us-tx or ca-bc`, { field: "region", valid: regions });
      const info = await entityInfo(id).catch(() => ({ entity_id: id }));
      return { subject: { region: id, name: info.name || null }, resolution };
    },
  };
  const briefsOf = async (ids, subject, horizon) => Promise.all(ids.map(async (vid) => {
    const v = VERTICALS.get(vid);
    try {
      const entity = needsEntity(v) ? subject.entity_id || subject.region : null;
      return { vertical: vid, ...(await brief(v, { horizon, entity, countries: null })) };
    } catch (e) {
      return { vertical: vid, title: v.title, status: "unavailable", code: e instanceof ClientError ? e.code : "unavailable" };
    }
  }));
  const RUN = async (k, def, subject, { horizon }) => {
    const h = horizon || PACK.default_horizon;
    if (def.route === "supplier/supply-chain") return (await SUPPLIER.supplyChain({ supplier: subject.lei })).out;
    if (def.route) return (await SUPPLIER.run(def.route.replace("supplier/", ""), { supplier: subject.uei })).out;
    if (def.briefs) return { horizon: h, briefs: await briefsOf(def.briefs, subject, h) };
    if (def.events) {
      const id = subject.entity_id || subject.region;
      const since = new Date(Date.now() - (def.events.since_days || 365) * DAY).toISOString().slice(0, 10);
      const events = (await hub("/v1/events", { entity_id: id, since, limit: def.events.limit || 200 })).events || [];
      const count = (key) => events.reduce((m, e) => ({ ...m, [e[key] || "unknown"]: (m[e[key] || "unknown"] || 0) + 1 }), {});
      return { since, count: events.length, by_type: count("event_type"), by_severity: count("severity"), events: events.slice(0, def.events.show || 50) };
    }
    throw new Error(`dossier section ${def.id} has no source`);
  };
  DOSSIERS = D.createDossiers({
    service: PACK.service_id,
    kinds: PACK.dossiers,
    resolve: (k, value) => RESOLVE[k.subject](value),
    run: RUN,
  });
  const route = (fn) => async (raw, req) => {
    const b = obj(raw);
    try {
      const out = await fn(b);
      req.usageTag = `dossier=${out.kind || "kinds"}${out.section ? `:${out.section}` : ""}`;
      return wrap(out);
    } catch (e) {
      if (e instanceof D.DossierError) throw new ClientError(e.status, e.code, e.message, e.details);
      if (SUPPLIER && (e instanceof SUPPLIER.SupplierError || e instanceof SUPPLIER.ChainError)) throw new ClientError(e.status, e.code, e.message, e.details);
      throw e;
    }
  };
  routes.set("POST /v1/dossier/kinds", route(async () => DOSSIERS.list()));
  routes.set("POST /v1/dossier/plan", route((b) => {
    if (b.horizon !== undefined) horizonOf(b);
    return DOSSIERS.plan(b);
  }));
  routes.set("POST /v1/dossier/section", route((b) => DOSSIERS.section(b)));
}

async function selftest() {
  // A pack with supplier routes proves them with one live profile of the bundle's selftest supplier, then its verticals (if any).
  let supplierResult = null;
  if (SUPPLIER) {
    const who = PACK.selftest_supplier || "lmt";
    let r;
    try {
      const { out } = await SUPPLIER.profile({ supplier: who });
      r = { route: "supplier/profile", supplier: who, uei: out.supplier.uei, pass: !!out.supplier.uei && typeof out.federal_totals.obligations_usd === "number" };
    } catch (e) {
      r = { route: "supplier/profile", supplier: who, status: "error", code: e && e.code ? e.code : "unavailable", pass: false };
    }
    if (!r.pass) throw new ClientError(400, "selftest_failed", `supplier/profile: ${r.code || "no UEI or totals"}`);
    if (!PACK.verticals.length) return { service: PACK.service_id, pack_version: PACK.version, pass: true, results: [r] };
    supplierResult = r;
  }
  const preferred = PACK.selftest_entities || ((PACK.entities || []).includes("pfe") ? ["pfe"] : []);
  const order = [...new Set([...preferred, ...(PACK.entities || [])])].slice(0, 3);
  const one = async (v, entity) => {
    try {
      const b = await brief(v, { horizon: PACK.default_horizon, entity, countries: null });
      const score = typeof b.score === "number" ? b.score : (b.country_scores || []).find((c) => typeof c.score === "number")?.score ?? null;
      return { vertical: v.id, ...(entity ? { entity_id: entity } : {}), status: b.status, score, pass: b.status === "ok" && score !== null };
    } catch (e) {
      // Only the error code: hub messages can name internal hosts, and this route is public.
      return { vertical: v.id, ...(entity ? { entity_id: entity } : {}), status: "error", code: e instanceof ClientError ? e.code : "unavailable", pass: false };
    }
  };
  const results = await Promise.all(PACK.verticals.map(async (v) => {
    if (!needsEntity(v)) return one(v, null);
    let r;
    for (const entity of order) {
      r = await one(v, entity);
      if (r.pass) break;
    }
    return r;
  }));
  if (supplierResult) results.unshift(supplierResult);
  const out = { service: PACK.service_id, pack_version: PACK.version, pass: results.every((r) => r.pass), results };
  if (!out.pass) throw new ClientError(400, "selftest_failed", results.filter((r) => !r.pass).map((r) => `${r.vertical}: ${r.code || r.status}`).join("; "));
  return out;
}
routes.set("GET /v1/selftest", selftest);

function health() {
  return { service: PACK.service_id, version: PACK.version, verticals: PACK.verticals.map((v) => v.id), hub: HUB.replace(/\/\/[^@]*@/, "//"),
    ...(MONITOR ? { supplier_monitor: MONITOR.peek() } : {}), ...(WATCH ? { watches: WATCH.peek() } : {}) };
}

// A working example body per route (0.10.x), returned with every 4xx on that route so an agent can
// correct its call without reading the spec. Only routes this pack serves get an entry.
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
function routeExamples() {
  const plain = PACK.verticals.find((v) => !needsEntity(v)) || PACK.verticals[0] || { id: null };
  const ent = (PACK.entities || [])[0];
  const sup = PACK.selftest_supplier || "lmt";
  const all = {
    "POST /v1/supplier/profile": { supplier: sup },
    "POST /v1/supplier/contracts": { supplier: sup, limit: 10 },
    "POST /v1/supplier/relationships": { supplier: sup },
    "POST /v1/supplier/compliance": { supplier: sup },
    "POST /v1/supplier/financial-risk": { supplier: sup },
    "POST /v1/supplier/score": { supplier: sup },
    "POST /v1/supplier/monitor": { suppliers: [sup, "saic"], webhook_url: "https://example.com/pmic-hook", label: "key suppliers" },
    "POST /v1/supplier/monitor/status": { watch_id: "<from POST /v1/supplier/monitor>", manage_token: "<from POST /v1/supplier/monitor>" },
    "POST /v1/supplier/monitor/refresh": { watch_id: "<watch_id>", manage_token: "<manage_token>", suppliers: [sup] },
    "POST /v1/supplier/monitor/feed": { watch_id: "<watch_id>", manage_token: "<manage_token>", after_seq: 0 },
    "POST /v1/supplier/monitor/renew": { watch_id: "<watch_id>", manage_token: "<manage_token>" },
    "POST /v1/supplier/monitor/delete": { watch_id: "<watch_id>", manage_token: "<manage_token>" },
    "POST /v1/verticals": {},
    "POST /v1/brief": { vertical: plain.id, horizon: PACK.default_horizon, ...(needsEntity(plain) && ent ? { entity_id: ent } : {}) },
    "POST /v1/overview": PACK.verticals.some((v) => !needsEntity(v)) ? {} : { entity_id: ent },
    "POST /v1/signals": { sort: "composite", limit: 10 },
    "POST /v1/signal": { series_id: "<an id from POST /v1/catalog>" },
    "POST /v1/explain": { series_id: "<an id from POST /v1/catalog>", horizon: PACK.default_horizon },
    "POST /v1/catalog": {},
    "POST /v1/events": { entity_id: ent, limit: 20 },
    "POST /v1/evidence-packet": { entity_id: ent },
    "POST /v1/token-risk": { tokens: [{ chain: "ethereum", address: USDC }] },
    "POST /v1/inflation/adjust": { amount: 100, from: "2020-01" },
    "POST /v1/tools/address": { address: USDC },
    "POST /v1/tools/units": { amount: "1.5", from: "eth", to: "gwei" },
    "POST /v1/dossier/kinds": {},
    "POST /v1/dossier/plan": PACK.dossiers && PACK.dossiers[0] ? { kind: PACK.dossiers[0].id, [PACK.dossiers[0].input]: PACK.dossiers[0].example } : {},
    "POST /v1/dossier/section": { dossier_id: "<from POST /v1/dossier/plan>", section: PACK.dossiers && PACK.dossiers[0] ? PACK.dossiers[0].sections[0].id : "" },
  };
  return Object.fromEntries(Object.entries(all).filter(([k]) => routes.has(k)));
}

// Hourly route counts (0.10.0): aggregate only, see lib/usage.js.
const U = require("./lib/usage");
const PROBE_PATHS = ["/", "/v1/version", "/v1/health", "/healthz"];
// Batch 4.2 (R18): watches on every pack with briefs (lib/watch.js): a brief ({vertical, entity_id?}) or, where the
// pack has /v1/changes, an entity's new dated events ({entity_id}), re-checked every 6 hours, with signed webhooks.
// Watches live in one JSON file on the container's volume (WATCH_DIR); set WATCH=0 to stop the scheduler.
let WATCH = null;
if (PACK.verticals.length) {
  const W = require("./lib/watch");
  const M = require("./lib/supplier-monitor");
  const watchDir = process.env.WATCH_DIR
    || (require.main === module ? "/var/lib/pmic-watch" : path.join(require("os").tmpdir(), `pmic-watch-${PACK.service_id}-${process.pid}`));
  const eventRef = (e) => crypto.createHash("sha256").update([e.source_id, e.event_type, e.event_time, e.title, e.source_url].join("|")).digest("hex").slice(0, 24);
  const item = (kind) => (e) => ({
    ref: eventRef(e), kind, source_id: e.source_id, event_type: e.event_type, event_time: e.event_time, title: e.title,
    severity: e.severity || "low", source_url: e.source_url || null, ...(e.reported_late ? { reported_late: true } : {}),
  });
  WATCH = W.createWatch({
    dataDir: watchDir,
    service: PACK.service_id,
    resolve: async (t, field) => {
      const unknown = Object.keys(t).filter((k) => k !== "vertical" && k !== "entity_id");
      if (unknown.length) throw new ClientError(400, "invalid_input", `${field}: unknown field(s) ${unknown.join(", ")}; a target is {vertical, entity_id?} or {entity_id}`, { field });
      if (t.vertical !== undefined) {
        const v = verticalOf(t);
        let id = null;
        if (needsEntity(v)) id = (await entityRef(t, true)).id;
        else if (t.entity_id !== undefined) throw new ClientError(400, "invalid_input", `${field}: '${v.id}' is a topic brief and takes no entity_id`, { field });
        return { key: `brief:${v.id}:${id || ""}`, kind: "brief", target: { vertical: v.id, ...(id ? { entity_id: id } : {}) }, name: v.title || null };
      }
      if (!changesEntity) throw new ClientError(400, "invalid_input", `${field}: this service watches briefs only; pass {vertical${(PACK.entities || []).length ? ", entity_id" : ""}}`, { field });
      const { r } = await changesEntity(t.entity_id, `${field}.entity_id`);
      const info = await entityInfo(r.id).catch(() => null);
      return { key: `events:${r.id}`, kind: "events", target: { entity_id: r.id }, name: (info && info.name) || null };
    },
    check: async (x, since) => {
      if (x.kind === "brief") return brief(VERTICALS.get(x.target.vertical), { horizon: PACK.default_horizon, entity: x.target.entity_id || null, countries: null });
      const { scope } = await changesEntity(x.target.entity_id);
      const res = await hub("/v1/changes", { entity_id: x.target.entity_id, since, ...(scope.source_ids ? { source_ids: scope.source_ids } : {}), awards: !!scope.awards, answers: false, limit: 200 });
      return { items: [...(res.events || []).map(item("event")), ...(res.awards || []).map(item("award"))] };
    },
    deliver: M.httpsDeliver(),
    log: (m) => console.error(m),
  });
  const run = (fn) => async (raw, req) => {
    req.usageTag = "watch";
    try {
      return wrap(await fn(obj(raw)));
    } catch (e) {
      if (e instanceof M.MonitorError) throw new ClientError(e.status, e.code, e.message, e.details);
      throw e;
    }
  };
  routes.set("POST /v1/watch", run(WATCH.create));
  for (const name of ["status", "refresh", "feed", "renew", "delete"]) routes.set(`POST /v1/watch/${name}`, run(WATCH[name]));
}
function usageDone(usage) {
  return (req, status, ms) => usage.record(U.keyFor(req.method, req.usagePath, { routes, probePaths: PROBE_PATHS, tag: req.usageTag }), status, ms);
}

if (require.main === module) {
  const usage = U.createUsage({ service: PACK.service_id, version: PACK.version });
  setInterval(usage.tick, 60 * 1000).unref();
  if (MONITOR && process.env.SUPPLIER_MONITOR !== "0") {
    setInterval(() => MONITOR.tick().catch(() => {}), 60 * 1000).unref();
    setTimeout(() => MONITOR.tick().catch(() => {}), 15 * 1000).unref();
  }
  if (WATCH && process.env.WATCH !== "0") {
    setInterval(() => WATCH.tick().catch(() => {}), 60 * 1000).unref();
    setTimeout(() => WATCH.tick().catch(() => {}), 20 * 1000).unref();
  }
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { usage.flush(); process.exit(0); });
  createServer({ service: PACK.service_id, version: PACK.version, versionPath: "/v1/version", healthPath: "/v1/health", routes, health, onDone: usageDone(usage), examples: routeExamples() })
    .listen(PORT, () => console.log(JSON.stringify({ service: PACK.service_id, version: PACK.version, port: PORT, hub: HUB, listening: true })));
}

// Batch 7.3: the supplier pack's UFLPA loader, for tests.
module.exports = { routes, PACK, dossiers: () => DOSSIERS, usageDone, PROBE_PATHS, routeExamples, exposure: () => EXPOSURE, uflpaList: () => UFLPA_LOADER && UFLPA_LOADER() };
