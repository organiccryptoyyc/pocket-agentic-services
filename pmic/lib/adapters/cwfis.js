// Canadian Wildland Fire Information System (Natural Resources Canada), GeoServer WFS layer
// public:activefires_current (Batch 5.1), no key. A daily snapshot per province or territory
// (params.region) of the active fires each agency reports and their hectares. The layer has one point
// per fire with its agency code (bc, ab, on; pc for Parks Canada, which is left out). A fire of 10,000
// hectares or more is an event on the province (ca-xx), keyed by agency and fire name.
"use strict";

const { SchemaError, parseJson, ymd, anyDate } = require("./common");

const URL_ACTIVE = "https://cwfis.cfs.nrcan.gc.ca/geoserver/public/ows?service=WFS&version=2.0.0&request=GetFeature&typeNames=public:activefires_current&outputFormat=application/json";
const CITE = "https://cwfis.cfs.nrcan.gc.ca/interactive-map";
const LARGE_HA = 10000;

const pick = (p, ...keys) => {
  for (const k of keys) if (p[k] !== undefined && p[k] !== null && p[k] !== "") return p[k];
  return null;
};

function firesOf(features) {
  const out = [];
  for (const f of features) {
    const p = f.properties || {};
    const agency = String(pick(p, "agency", "AGENCY") || "").trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(agency) || agency === "PC") continue;
    out.push({ province: agency, name: String(pick(p, "firename", "FIRENAME", "fire_name") || "").trim() || null, hectares: Number(pick(p, "hectares", "HECTARES")) || 0, stage: pick(p, "stage_of_control", "STAGE_OF_CONTROL"), start: anyDate(pick(p, "startdate", "STARTDATE")) });
  }
  return out;
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  try {
    const r = await ctx.get("cwfis:active", URL_ACTIVE);
    const body = parseJson(r.text, "cwfis active fires");
    if (!Array.isArray(body.features)) throw new SchemaError("cwfis: no features array");
    const fires = firesOf(body.features);
    const today = ymd(ctx.now);
    for (const s of series) {
      const mine = fires.filter((x) => x.province === s.params.region);
      const v = { fires: mine.length, hectares: Math.round(mine.reduce((t, x) => t + x.hectares, 0)) }[s.params.feed];
      if (v === undefined) throw new SchemaError(`cwfis: unknown feed '${s.params.feed}'`);
      out.observations.push({ series_id: s.series_id, observation_time: today, period: today, value: v, source_url: CITE, raw_sha256: r.sha256 });
    }
    const covered = new Set(series.map((s) => s.params.region));
    for (const x of fires) {
      if (!covered.has(x.province) || x.hectares < LARGE_HA || !x.name) continue;
      out.events.push({
        external_id: `cwfis:${x.province}:${x.name}:${x.start || "undated"}`,
        entity_id: `ca-${x.province.toLowerCase()}`,
        event_type: "large_wildfire",
        event_time: x.start || today,
        title: `Wildfire ${x.name} in ${x.province}: ${Math.round(x.hectares).toLocaleString("en-US")} hectares${x.stage ? ` (${x.stage})` : ""}`.slice(0, 300),
        severity: x.hectares >= 100000 ? "high" : "medium",
        detail: { province: x.province, fire: x.name, hectares: Math.round(x.hectares), stage_of_control: x.stage, start_date: x.start },
        source_url: CITE,
        raw_sha256: r.sha256,
      });
    }
  } catch (e) {
    ctx.fail(series.map((s) => s.series_id), e);
  }
  return out;
}

module.exports = { collect, firesOf };
