// U.S. Energy Information Administration API v2 (Batch 7.1, plan R4 + R10), free key EIA_API_KEY.
//
//   feed "region"       electricity/rto/daily-region-data: demand (D), net generation (NG), day-ahead demand
//                       forecast (DF) and total interchange (TI) for the EIA-930 grid regions in config/energy.json,
//                       Eastern-time days. Series: demand, generation, forecast_error_pct = (D - DF) / DF x 100 and
//                       net_import_share_pct = -TI / D x 100 (EIA counts net exports as positive interchange).
//   feed "fuel"         electricity/rto/daily-fuel-type-data: US48 generation by fuel (NG, COL, NUC, WND, SUN, WAT).
//   feed "nuclear"      nuclear-outages/us-nuclear-outages: capacity out of service, MW and percent.
//   feed "retail"       electricity/retail-sales: US average retail price by sector, monthly (cents per kWh).
//   feed "gas_storage"  natural-gas/stor/wkly: Lower 48 working gas in underground storage, weekly (Bcf).
//
// One request per feed and data type covers every series of that feed (pages of 5,000 rows). The first pass reads
// the whole retention window; later passes start 21 days before the newest date already read for each series
// (kv "last:<series_id>"), since EIA-930 revises recent days. The key rides in the query string (EIA's documented
// form) and lib/net.js redacts api_key from every logged or cited URL.
"use strict";

const { SchemaError, parseJson } = require("./common");

const BASE = "https://api.eia.gov/v2";
const PAGE = 5000;
const MAX_PAGES = 10;
const OVERLAP_DAYS = 21;
const DAY = 86400000;
const REGION_TYPES = { demand: ["D"], generation: ["NG"], forecast_error_pct: ["D", "DF"], net_import_share_pct: ["D", "TI"] };
const CITE = {
  region: "https://www.eia.gov/electricity/gridmonitor/",
  fuel: "https://www.eia.gov/electricity/gridmonitor/",
  nuclear: "https://www.eia.gov/nuclear/outages/",
  retail: "https://www.eia.gov/electricity/monthly/",
  gas_storage: "https://ir.eia.gov/ngs/ngs.html",
};

const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const minus = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);

function url(route, { frequency, data, facets = {}, start, offset = 0 }, key) {
  const q = new URLSearchParams({ frequency });
  data.forEach((d, i) => q.append(`data[${i}]`, d));
  for (const [k, vals] of Object.entries(facets)) for (const v of vals) q.append(`facets[${k}][]`, v);
  if (start) q.set("start", start);
  q.set("sort[0][column]", "period");
  q.set("sort[0][direction]", "asc");
  q.set("offset", String(offset));
  q.set("length", String(PAGE));
  q.set("api_key", key);
  return `${BASE}/${route}/data/?${q}`;
}

// Every row of one query, following offsets.
async function rows(ctx, key, jobKey, route, opts) {
  const out = [];
  let sha = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await ctx.get(`${jobKey}:${page}`, url(route, { ...opts, offset: page * PAGE }, key), { headers: { Accept: "application/json" } });
    sha = sha || r.sha256;
    const body = parseJson(r.text, `eiaapi ${route}`);
    const resp = body && body.response;
    if (!resp || !Array.isArray(resp.data)) throw new SchemaError(`eiaapi ${route}: no response.data array${body && body.error ? ` (${String(body.error).slice(0, 120)})` : ""}`);
    out.push(...resp.data);
    const total = Number(resp.total);
    if (resp.data.length < PAGE || !Number.isFinite(total) || out.length >= total) break;
  }
  return { rows: out, sha };
}

const value = (v) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const dayOf = (period) => (/^\d{4}-\d{2}-\d{2}$/.test(period) ? period : /^\d{4}-\d{2}$/.test(period) ? `${period}-01` : null);

// The start date for a group of series: the oldest one needed by any of them.
function startFor(ctx, series) {
  let start = null;
  for (const s of series) {
    const last = ctx.kvGet(`last:${s.series_id}`);
    const since = ctx.since(s);
    const from = last ? (minus(last, OVERLAP_DAYS) > since ? minus(last, OVERLAP_DAYS) : since) : since;
    if (!start || from < start) start = from;
  }
  return start;
}

// Region feed: one query per needed EIA-930 type, all regions at once; derived metrics need both their types.
async function regionFeed(ctx, key, series) {
  const start = startFor(ctx, series);
  const respondents = [...new Set(series.map((s) => s.params.respondent))].sort();
  const types = [...new Set(series.flatMap((s) => REGION_TYPES[s.params.metric] || []))].sort();
  const got = new Map(); // `${resp}|${type}|${date}` -> value
  const shas = {};
  for (const type of types) {
    const { rows: list, sha } = await rows(ctx, key, `eiaapi:region:${type}`, "electricity/rto/daily-region-data", {
      frequency: "daily", data: ["value"], facets: { respondent: respondents, type: [type], timezone: ["Eastern"] }, start,
    });
    shas[type] = sha;
    for (const x of list) {
      const d = dayOf(x.period);
      const v = value(x.value);
      if (d && v !== null) got.set(`${x.respondent}|${type}|${d}`, v);
    }
  }
  const dates = (resp, type) => [...got.keys()].filter((k) => k.startsWith(`${resp}|${type}|`)).map((k) => k.split("|")[2]).sort();
  const obs = [];
  for (const s of series) {
    const { respondent: r, metric } = s.params;
    const since = ctx.since(s);
    let n = 0;
    let newest = null;
    for (const d of dates(r, metric === "generation" ? "NG" : "D")) {
      if (d < since) continue;
      const D = got.get(`${r}|D|${d}`);
      let v = null;
      let sha = shas.D;
      if (metric === "demand") v = D;
      else if (metric === "generation") { v = got.get(`${r}|NG|${d}`); sha = shas.NG; }
      else if (metric === "forecast_error_pct") { const f = got.get(`${r}|DF|${d}`); v = D && f ? round(((D - f) / f) * 100) : null; }
      else if (metric === "net_import_share_pct") { const ti = got.get(`${r}|TI|${d}`); v = D && ti !== undefined ? round((-ti / D) * 100) : null; }
      if (v === null || v === undefined) continue;
      obs.push({ series_id: s.series_id, observation_time: d, period: d, value: v, source_url: CITE.region, raw_sha256: sha || null });
      n++;
      if (!newest || d > newest) newest = d;
    }
    if (!n && !ctx.kvGet(`last:${s.series_id}`)) ctx.fail([s.series_id], new SchemaError(`eiaapi region ${r} ${metric}: no rows`), { kind: "empty_response" });
    if (newest) ctx.kvSet(`last:${s.series_id}`, newest);
  }
  return obs;
}

// The other feeds: one query each, one series per facet value (or per data field for nuclear outages).
const SIMPLE = {
  fuel: (series) => ({ route: "electricity/rto/daily-fuel-type-data", frequency: "daily", data: ["value"],
    facets: { respondent: ["US48"], timezone: ["Eastern"], fueltype: series.map((s) => s.params.fueltype) }, pick: (s, x) => (x.fueltype === s.params.fueltype ? value(x.value) : null) }),
  nuclear: () => ({ route: "nuclear-outages/us-nuclear-outages", frequency: "daily", data: ["outage", "percentOutage"], facets: {},
    pick: (s, x) => value(x[s.params.field]) }),
  retail: (series) => ({ route: "electricity/retail-sales", frequency: "monthly", data: ["price"],
    facets: { stateid: ["US"], sectorid: series.map((s) => s.params.sector) }, pick: (s, x) => (x.sectorid === s.params.sector ? value(x.price) : null) }),
  gas_storage: (series) => ({ route: "natural-gas/stor/wkly", frequency: "weekly", data: ["value"],
    facets: { duoarea: series.map((s) => s.params.duoarea), process: ["SWO"] }, pick: (s, x) => (x.duoarea === s.params.duoarea && x.process === "SWO" ? value(x.value) : null) }),
};

async function simpleFeed(ctx, key, feed, series) {
  const spec = SIMPLE[feed](series);
  const start = startFor(ctx, series);
  const { rows: list, sha } = await rows(ctx, key, `eiaapi:${feed}`, spec.route, { frequency: spec.frequency, data: spec.data, facets: spec.facets, start: spec.frequency === "monthly" ? start.slice(0, 7) : start });
  const obs = [];
  for (const s of series) {
    const since = ctx.since(s);
    let newest = null;
    for (const x of list) {
      const d = dayOf(x.period);
      const v = d ? spec.pick(s, x) : null;
      if (!d || v === null || d < since) continue;
      obs.push({ series_id: s.series_id, observation_time: d, period: x.period, value: v, source_url: CITE[feed], raw_sha256: sha || null });
      if (!newest || d > newest) newest = d;
    }
    if (!newest && !ctx.kvGet(`last:${s.series_id}`)) ctx.fail([s.series_id], new SchemaError(`eiaapi ${feed} ${s.series_id}: no rows`), { kind: "empty_response" });
    if (newest) ctx.kvSet(`last:${s.series_id}`, newest);
  }
  return obs;
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  const key = ctx.env.EIA_API_KEY;
  if (!key) {
    ctx.missingKey("eiaapi", "EIA_API_KEY", series.map((s) => s.series_id));
    return out;
  }
  const byFeed = new Map();
  for (const s of series) {
    const f = s.params.feed;
    if (!byFeed.has(f)) byFeed.set(f, []);
    byFeed.get(f).push(s);
  }
  for (const [feed, list] of byFeed) {
    try {
      if (feed === "region") out.observations.push(...(await regionFeed(ctx, key, list)));
      else if (SIMPLE[feed]) out.observations.push(...(await simpleFeed(ctx, key, feed, list)));
      else ctx.fail(list.map((s) => s.series_id), new SchemaError(`eiaapi: unknown feed '${feed}'`));
    } catch (e) {
      ctx.fail(list.map((s) => s.series_id), e);
    }
  }
  return out;
}

module.exports = { collect, url, REGION_TYPES };
