// National Interagency Fire Center, WFIGS Incident Locations (ArcGIS FeatureServer), no key.
// One statistics request per complete month: the number of wildfire incidents discovered that
// month and the acres they cover (IncidentSize, as last reported). Acres are a moving total for
// fires still burning, so the latest months can be revised upward.
// Batch 5.1: per-state series (feeds state_incidents and state_acres, params.region) come from the same
// statistics grouped by POOState (US-CA); a fire of 10,000 acres or more is an event on the state's
// entity (us-xx) with its county FIPS (POOFips).
"use strict";

const { SchemaError, parseJson, completeMonths, addMonths, anyDate } = require("./common");

const BASE = "https://services3.arcgis.com/T4QMspbfLg3qTGWY/arcgis/rest/services/WFIGS_Incident_Locations/FeatureServer/0/query";
const CITE = "https://data-nifc.opendata.arcgis.com/";
const STATS = encodeURIComponent(JSON.stringify([
  { statisticType: "count", onStatisticField: "OBJECTID", outStatisticFieldName: "n" },
  { statisticType: "sum", onStatisticField: "IncidentSize", outStatisticFieldName: "acres" },
]));

const LARGE_ACRES = 10000;

async function collectStates(series, ctx, out) {
  try {
    const since = series.map((s) => ctx.since(s)).sort()[0];
    const byMonth = new Map();
    let sha = null;
    for (const m of completeMonths(since, ctx.now)) {
      const where = encodeURIComponent(`FireDiscoveryDateTime >= date '${m}' AND FireDiscoveryDateTime < date '${addMonths(m, 1)}'`);
      const r = await ctx.get(`nifc:states:${m}`, `${BASE}?where=${where}&outStatistics=${STATS}&groupByFieldsForStatistics=POOState&f=json`);
      sha = r.sha256;
      const body = parseJson(r.text, "nifc state statistics");
      if (body.error) throw new SchemaError(`nifc: ${body.error.message || "error"}`);
      if (!Array.isArray(body.features)) throw new SchemaError("nifc: no features");
      const row = new Map();
      for (const f of body.features) {
        const a = f.attributes || {};
        const st = /^US-([A-Z]{2})$/.exec(String(a.POOState || ""));
        if (st) row.set(st[1], { incidents: Number(a.n) || 0, acres: Math.round(Number(a.acres) || 0) });
      }
      byMonth.set(m, row);
    }
    for (const s of series) {
      const key = { state_incidents: "incidents", state_acres: "acres" }[s.params.feed];
      if (!key) throw new SchemaError(`nifc: unknown feed '${s.params.feed}'`);
      const from = ctx.since(s);
      for (const [m, row] of byMonth) {
        if (m < from) continue;
        const v = row.get(s.params.region);
        out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: v ? v[key] : 0, source_url: CITE, raw_sha256: sha });
      }
    }
    const covered = new Set(series.map((s) => s.params.region));
    const where = encodeURIComponent(`IncidentSize >= ${LARGE_ACRES} AND FireDiscoveryDateTime >= date '${ctx.eventSince()}'`);
    const fields = "UniqueFireIdentifier,IncidentName,POOState,POOCounty,POOFips,IncidentSize,FireDiscoveryDateTime";
    const r = await ctx.get("nifc:large", `${BASE}?where=${where}&outFields=${fields}&orderByFields=FireDiscoveryDateTime&resultRecordCount=2000&f=json`);
    const body = parseJson(r.text, "nifc large fires");
    if (body.error) throw new SchemaError(`nifc: ${body.error.message || "error"}`);
    for (const f of body.features || []) {
      const a = f.attributes || {};
      const st = (/^US-([A-Z]{2})$/.exec(String(a.POOState || "")) || [])[1];
      const date = typeof a.FireDiscoveryDateTime === "number" ? new Date(a.FireDiscoveryDateTime).toISOString().slice(0, 10) : anyDate(a.FireDiscoveryDateTime);
      if (!st || !covered.has(st) || !date || !a.UniqueFireIdentifier) continue;
      const acres = Math.round(Number(a.IncidentSize) || 0);
      out.events.push({
        external_id: `nifc:${a.UniqueFireIdentifier}`,
        entity_id: `us-${st.toLowerCase()}`,
        event_type: "large_wildfire",
        event_time: date,
        title: `${a.IncidentName || "Wildfire"} fire in ${st}: ${acres.toLocaleString("en-US")} acres${a.POOCounty ? ` (${a.POOCounty} County)` : ""}`.slice(0, 300),
        severity: acres >= 100000 ? "high" : "medium",
        detail: { state: st, acres, county: a.POOCounty || null, county_fips: a.POOFips ? [String(a.POOFips).padStart(5, "0")] : [], fire_id: a.UniqueFireIdentifier },
        source_url: CITE,
        raw_sha256: r.sha256,
      });
    }
  } catch (e) {
    ctx.fail(series.map((s) => s.series_id), e);
  }
}

async function collect(all, ctx) {
  const out = { observations: [], events: [] };
  const states = all.filter((s) => String(s.params.feed).startsWith("state_"));
  const series = all.filter((s) => !String(s.params.feed).startsWith("state_"));
  if (states.length) await collectStates(states, ctx, out);
  if (!series.length) return out;
  try {
    const since = series.map((s) => ctx.since(s)).sort()[0];
    const months = new Map();
    let sha = null;
    for (const m of completeMonths(since, ctx.now)) {
      const where = encodeURIComponent(`FireDiscoveryDateTime >= date '${m}' AND FireDiscoveryDateTime < date '${addMonths(m, 1)}'`);
      const r = await ctx.get(`nifc:${m}`, `${BASE}?where=${where}&outStatistics=${STATS}&f=json`);
      sha = r.sha256;
      const body = parseJson(r.text, "nifc statistics");
      if (body.error) throw new SchemaError(`nifc: ${body.error.message || "error"}`);
      const a = body.features && body.features[0] && body.features[0].attributes;
      if (!a) throw new SchemaError("nifc: no statistics row");
      months.set(m, { incidents: Number(a.n) || 0, acres: Math.round(Number(a.acres) || 0) });
    }
    for (const s of series) {
      const f = s.params.feed;
      if (f !== "incidents" && f !== "acres") throw new SchemaError(`nifc: unknown feed '${f}'`);
      const since2 = ctx.since(s);
      for (const [m, v] of months) {
        if (m < since2) continue;
        out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: v[f], source_url: CITE, raw_sha256: sha });
      }
    }
  } catch (e) {
    ctx.fail(series.map((s) => s.series_id), e);
  }
  return out;
}

module.exports = { collect };
