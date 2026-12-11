// NOAA NCEI Storm Events Database (Batch 5.1), public domain, no key. One gzipped CSV of storm details
// per year (12-16 MB compressed); the newest version of each year in the window is read once a week
// and not kept. Per state (params.fips):
//   feed "events":     storm events reported, by month of onset
//   feed "damage":     property + crop damage (USD)
//   feed "casualties": deaths + injuries, direct and indirect
// NCEI publishes with a lag of about three months, so months after the newest month in the data are
// left out rather than written as zero. An episode (NCEI's group of related events) with $1M+ damage or
// a death becomes one event on the state's entity, listing its counties as 5-digit FIPS.
"use strict";

const zlib = require("zlib");
const { SchemaError, eachCsvRow, monthlyCounts } = require("./common");

const DIR = "https://www.ncei.noaa.gov/pub/data/swdi/stormevents/csvfiles/";
const CITE = "https://www.ncdc.noaa.gov/stormevents/";
const EPISODE_MIN_USD = 1e6;
const WANT = ["BEGIN_YEARMONTH", "BEGIN_DAY", "EPISODE_ID", "EVENT_ID", "STATE_FIPS", "EVENT_TYPE", "CZ_TYPE", "CZ_FIPS", "CZ_NAME",
  "INJURIES_DIRECT", "INJURIES_INDIRECT", "DEATHS_DIRECT", "DEATHS_INDIRECT", "DAMAGE_PROPERTY", "DAMAGE_CROPS"];

// "5.00K", "1.2M", "0.5B", "250", "" -> dollars.
function dollars(v) {
  const m = /^\s*([\d.]+)\s*([KMB]?)\s*$/i.exec(String(v || ""));
  if (!m) return 0;
  const mult = { "": 1, K: 1e3, M: 1e6, B: 1e9 }[m[2].toUpperCase()];
  const n = Number(m[1]) * mult;
  return Number.isFinite(n) ? n : 0;
}

// The newest details file per year from the directory listing: {year -> filename}.
function filesOf(listing) {
  const out = new Map();
  for (const m of listing.matchAll(/StormEvents_details-ftp_v1\.0_d(\d{4})_c(\d{8})\.csv\.gz/g)) {
    const prev = out.get(m[1]);
    if (!prev || prev.c < m[2]) out.set(m[1], { c: m[2], name: m[0] });
  }
  return new Map([...out].map(([y, v]) => [y, v.name]));
}

// CSV text into compact storm rows; marine zones and unknown states are dropped by the caller.
function stormsOf(text) {
  const rows = [];
  let idx = null;
  eachCsvRow(text.replace(/^﻿/, ""), (r) => {
    if (!idx) {
      idx = Object.fromEntries(WANT.map((k) => [k, r.indexOf(k)]));
      if (idx.BEGIN_YEARMONTH < 0 || idx.STATE_FIPS < 0) throw new SchemaError("stormevents: header has no BEGIN_YEARMONTH or STATE_FIPS");
      return;
    }
    const g = (k) => (idx[k] >= 0 ? r[idx[k]] || "" : "");
    const ym = g("BEGIN_YEARMONTH");
    if (!/^\d{6}$/.test(ym)) return;
    const fips = g("STATE_FIPS").padStart(2, "0");
    rows.push({
      date: `${ym.slice(0, 4)}-${ym.slice(4, 6)}-${String(g("BEGIN_DAY") || "1").padStart(2, "0")}`,
      fips,
      episode: g("EPISODE_ID"),
      event: g("EVENT_ID"),
      type: g("EVENT_TYPE"),
      county: g("CZ_TYPE") === "C" && g("CZ_FIPS") ? `${fips}${g("CZ_FIPS").padStart(3, "0")}` : null,
      place: g("CZ_NAME"),
      deaths: (Number(g("DEATHS_DIRECT")) || 0) + (Number(g("DEATHS_INDIRECT")) || 0),
      injuries: (Number(g("INJURIES_DIRECT")) || 0) + (Number(g("INJURIES_INDIRECT")) || 0),
      damage: dollars(g("DAMAGE_PROPERTY")) + dollars(g("DAMAGE_CROPS")),
    });
  });
  return rows;
}

function episodesOf(storms) {
  const byEp = new Map();
  for (const s of storms) {
    if (!s.episode) continue;
    const k = `${s.fips}:${s.episode}`;
    const e = byEp.get(k) || { episode: s.episode, fips: s.fips, date: s.date, events: 0, deaths: 0, injuries: 0, damage: 0, types: new Map(), counties: new Set(), places: new Set(), top: null };
    if (s.date < e.date) e.date = s.date;
    e.events++;
    e.deaths += s.deaths;
    e.injuries += s.injuries;
    e.damage += s.damage;
    e.types.set(s.type, (e.types.get(s.type) || 0) + 1);
    if (s.county) e.counties.add(s.county);
    if (s.place) e.places.add(s.place);
    if (s.event && (!e.top || s.damage + 1e6 * s.deaths > e.top.weight)) e.top = { id: s.event, weight: s.damage + 1e6 * s.deaths };
    byEp.set(k, e);
  }
  return [...byEp.values()].map((e) => ({ ...e, types: [...e.types].sort((a, b) => b[1] - a[1]).map(([t]) => t), counties: [...e.counties].sort(), places: [...e.places].sort() }));
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  try {
    const since = series.map((s) => ctx.since(s)).concat(ctx.eventSince()).sort()[0];
    const listing = await ctx.get("stormev:listing", DIR);
    const files = filesOf(listing.text);
    const years = [...files.keys()].filter((y) => y >= since.slice(0, 4)).sort();
    if (!years.length) throw new SchemaError("stormevents: no details files in the window");
    const storms = [];
    const sha = new Map();
    for (const y of years) {
      const r = await ctx.get(`stormev:${y}`, `${DIR}${files.get(y)}`, { binary: true, bulk: true });
      const text = zlib.gunzipSync(Buffer.from(r.text, "base64")).toString("utf8");
      const rows = stormsOf(text);
      for (const s of rows) sha.set(s.date.slice(0, 4), r.sha256);
      storms.push(...rows);
    }
    if (!storms.length) throw new SchemaError("stormevents: no rows");
    const newest = storms.reduce((m, s) => (s.date > m ? s.date : m), "");
    // The last month NCEI has published, as a cut-off "now" for monthlyCounts (it counts complete months before it).
    const cut = new Date(`${newest.slice(0, 7)}-01T00:00:00Z`);
    cut.setUTCMonth(cut.getUTCMonth() + 1);
    const byFips = new Map();
    for (const s of storms) {
      if (!byFips.has(s.fips)) byFips.set(s.fips, []);
      byFips.get(s.fips).push(s);
    }
    for (const s of series) {
      const list = byFips.get(s.params.fips) || [];
      const val = { events: () => 1, damage: (x) => x.damage, casualties: (x) => x.deaths + x.injuries }[s.params.feed];
      if (!val) throw new SchemaError(`stormev: unknown feed '${s.params.feed}'`);
      for (const [m, v] of monthlyCounts(list.map((x) => [x.date, val(x)]), ctx.since(s), cut)) {
        out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: Math.round(v), source_url: CITE, raw_sha256: sha.get(m.slice(0, 4)) || null });
      }
    }
    const eventSince = ctx.eventSince();
    const stateOf = new Map(series.map((s) => [s.params.fips, s.params.region]));
    for (const e of episodesOf(storms)) {
      const st = stateOf.get(e.fips);
      if (!st || e.date < eventSince || (e.damage < EPISODE_MIN_USD && e.deaths < 1)) continue;
      const usd = e.damage >= 1e9 ? `$${(e.damage / 1e9).toFixed(1)}B` : `$${(e.damage / 1e6).toFixed(1)}M`;
      out.events.push({
        external_id: `stormev:${e.episode}:${st}`,
        entity_id: `us-${st.toLowerCase()}`,
        event_type: "severe_weather_losses",
        event_time: e.date,
        title: `${e.types.slice(0, 2).join(" and ")} in ${st}: ${[e.damage >= EPISODE_MIN_USD ? `${usd} damage` : null, e.deaths ? `${e.deaths} dead` : null, e.injuries ? `${e.injuries} injured` : null].filter(Boolean).join(", ")} (${e.places.slice(0, 3).join(", ")})`.slice(0, 300),
        severity: e.damage >= 25e6 || e.deaths >= 3 ? "high" : "medium",
        detail: { state: st, episode_id: e.episode, event_types: e.types, storm_events: e.events, damage_usd: Math.round(e.damage), deaths: e.deaths, injuries: e.injuries, county_fips: e.counties.slice(0, 50), zones_or_counties: e.places.slice(0, 25) },
        source_url: e.top ? `https://www.ncdc.noaa.gov/stormevents/eventdetails.jsp?id=${e.top.id}` : CITE,
        raw_sha256: sha.get(e.date.slice(0, 4)) || null,
      });
    }
  } catch (e) {
    ctx.fail(series.map((s) => s.series_id), e);
  }
  return out;
}

module.exports = { collect, dollars, filesOf, stormsOf, episodesOf };
