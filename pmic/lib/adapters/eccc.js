// Environment and Climate Change Canada weather alerts, MSC GeoMet OGC API (Batch 5.1), no key. The API
// serves only alerts in force now, one feature per forecast zone, so this is a daily snapshot per
// province (params.region): the forecast zones under a warning that has not ended. History builds one
// point a day from the first run. An orange or red warning is an event on the province (ca-xx), one per
// alert, with the zones it covers. A feature for "AB/SK" counts for both provinces.
"use strict";

const { SchemaError, parseJson, ymd } = require("./common");

const BASE = "https://api.weather.gc.ca/collections/weather-alerts/items";
const CITE = "https://weather.gc.ca/warnings/index_e.html";
const FIELDS = "province,alert_type,alert_name_en,risk_colour_en,feature_name_en,validity_datetime,event_end_datetime,id,status_en";
const PAGE = 1000;

function warningsOf(features) {
  const out = [];
  for (const f of features) {
    const p = f.properties || {};
    if (p.alert_type !== "warning" || p.status_en === "ended" || !p.province) continue;
    for (const prov of String(p.province).split("/")) {
      out.push({ province: prov.trim(), alert: String(p.id || "").split("_")[0], name: p.alert_name_en || "warning", colour: p.risk_colour_en || null, zone: p.feature_name_en || null, from: p.validity_datetime || null, to: p.event_end_datetime || null });
    }
  }
  return out;
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  try {
    const features = [];
    let sha = null;
    for (let offset = 0; offset < 20000; offset += PAGE) {
      const r = await ctx.get(`eccc:alerts:${offset}`, `${BASE}?f=json&limit=${PAGE}&offset=${offset}&properties=${FIELDS}`);
      sha = r.sha256;
      const body = parseJson(r.text, "eccc alerts");
      if (!Array.isArray(body.features)) throw new SchemaError("eccc alerts: no features array");
      features.push(...body.features);
      if (body.features.length < PAGE) break;
    }
    const warnings = warningsOf(features);
    const today = ymd(ctx.now);
    for (const s of series) {
      if (s.params.feed !== "warnings") throw new SchemaError(`eccc: unknown feed '${s.params.feed}'`);
      out.observations.push({ series_id: s.series_id, observation_time: today, period: today, value: warnings.filter((w) => w.province === s.params.region).length, source_url: CITE, raw_sha256: sha });
    }
    const covered = new Set(series.map((s) => s.params.region));
    const byAlert = new Map();
    for (const w of warnings) {
      if (!covered.has(w.province) || !w.alert || (w.colour !== "orange" && w.colour !== "red")) continue;
      const k = `${w.alert}:${w.province}`;
      const a = byAlert.get(k) || { ...w, zones: [] };
      if (w.zone) a.zones.push(w.zone);
      byAlert.set(k, a);
    }
    for (const a of byAlert.values()) {
      out.events.push({
        external_id: `eccc:${a.alert}:${a.province}`,
        entity_id: `ca-${a.province.toLowerCase()}`,
        event_type: "weather_warning",
        event_time: (a.from || ctx.nowIso).slice(0, 10),
        title: `${a.colour === "red" ? "Red" : "Orange"} ${a.name} in ${a.province}: ${a.zones.slice(0, 3).join(", ")}${a.zones.length > 3 ? ` and ${a.zones.length - 3} more zones` : ""}`.slice(0, 300),
        severity: a.colour === "red" ? "high" : "medium",
        detail: { province: a.province, warning: a.name, risk_colour: a.colour, zones: a.zones.slice(0, 50), valid_from: a.from, ends: a.to },
        source_url: CITE,
        raw_sha256: sha,
      });
    }
  } catch (e) {
    ctx.fail(series.map((s) => s.series_id), e);
  }
  return out;
}

module.exports = { collect, warningsOf };
