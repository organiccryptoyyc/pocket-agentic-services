// Eurostat dissemination API (JSON-stat 2.0), plan Batch 8.1 (2026-12-12). No key; Eurostat's copyright notice
// allows reuse, commercial included, with the source acknowledged ("Source: Eurostat").
// Each series names a dataset and one value for each dimension (params.filters), so one request answers it.
// Used for sts_rb_q: quarterly registrations (REG) and declarations of bankruptcy (BKRT) of businesses,
// index 2021=100, seasonally and calendar adjusted, for the EU and its largest economies.
"use strict";

const { SchemaError } = require("./common");

const API = "https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data";
const PAGE = (ds) => `https://ec.europa.eu/eurostat/databrowser/view/${encodeURIComponent(ds)}/default/table`;
const UA = "PMIC-collector/1.0 (open-data reader)";

// JSON-stat time label to the period's first day: 2026-Q3 -> 2026-07-01, 2026-09 -> 2026-09-01, 2026 -> 2026-01-01.
function periodStart(label) {
  let m = /^(\d{4})-Q([1-4])$/.exec(label);
  if (m) return `${m[1]}-${String((Number(m[2]) - 1) * 3 + 1).padStart(2, "0")}-01`;
  m = /^(\d{4})-(\d{2})$/.exec(label);
  if (m) return `${m[1]}-${m[2]}-01`;
  m = /^(\d{4})$/.exec(label);
  if (m) return `${m[1]}-01-01`;
  return null;
}

// A JSON-stat dataset whose every dimension but time has one category: [[timeLabel, value], ...].
function timeValues(d) {
  if (!d || !Array.isArray(d.id) || !Array.isArray(d.size) || !d.dimension || !d.value) throw new SchemaError("eurostat: not a JSON-stat dataset");
  const t = d.id.indexOf("time");
  if (t < 0) throw new SchemaError("eurostat: no time dimension");
  d.id.forEach((k, i) => { if (i !== t && d.size[i] !== 1) throw new SchemaError(`eurostat: dimension ${k} has ${d.size[i]} categories, expected 1`); });
  const stride = d.size.slice(t + 1).reduce((a, b) => a * b, 1);
  const out = [];
  for (const [label, pos] of Object.entries(d.dimension.time.category.index)) {
    const v = d.value[String(pos * stride)];
    if (v !== undefined && v !== null) out.push([label, Number(v)]);
  }
  return out;
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  for (const s of series) {
    try {
      const since = ctx.since(s);
      const q = new URLSearchParams({ format: "JSON", lang: "en", ...s.params.filters });
      const first = Number(since.slice(0, 4));
      q.set("sinceTimePeriod", s.frequency === "quarterly" ? `${first}-Q1` : s.frequency === "monthly" ? `${first}-01` : String(first));
      const r = await ctx.get(`eurostat:${s.series_id}`, `${API}/${encodeURIComponent(s.params.dataset)}?${q}`, { headers: { "User-Agent": UA, Accept: "application/json" } });
      let d;
      try { d = JSON.parse(r.text); } catch { throw new SchemaError("eurostat: answer is not JSON"); }
      if (d.error) throw new SchemaError(`eurostat: ${JSON.stringify(d.error).slice(0, 160)}`);
      const rows = timeValues(d);
      if (!rows.length) throw new SchemaError("eurostat: no values");
      for (const [label, value] of rows) {
        const start = periodStart(label);
        if (!start || start < since || !Number.isFinite(value)) continue;
        out.observations.push({ series_id: s.series_id, observation_time: start, period: label, value, source_url: PAGE(s.params.dataset), raw_sha256: r.sha256 });
      }
    } catch (e) {
      ctx.fail([s.series_id], e);
    }
  }
  return out;
}

module.exports = { collect, timeValues, periodStart };
