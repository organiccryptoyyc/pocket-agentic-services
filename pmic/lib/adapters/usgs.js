// USGS earthquake catalog (FDSN event service). One count request per complete month and series:
// global quakes of magnitude 6 or more, and magnitude 4 or more inside a box around the US
// (lower 48, Alaska, Hawaii, Puerto Rico; it also catches nearby Canada and Mexico). Quakes of
// magnitude 6.5 or more anywhere in the event window become events.
// Batch 5.1: per-state series (feed "state", params.region) count magnitude 3+ quakes whose USGS place
// names that state, one query per year of the US box; a 4.5+ quake in a state is an event on us-xx.
"use strict";

const { SchemaError, parseJson, ymd, completeMonths, addMonths, monthlyCounts } = require("./common");

const BASE = "https://earthquake.usgs.gov/fdsnws/event/1";
const CITE = "https://earthquake.usgs.gov/earthquakes/search/";
const REGION = { us: "&minlatitude=17&maxlatitude=72&minlongitude=-180&maxlongitude=-64", global: "" };

// The state a USGS place string names: "12 km NE of Ridgecrest, CA", "Alaska", "off the coast of Oregon".
// Only the part after the last comma counts, so "Baja California, Mexico" is Mexico, not California.
function stateOf(place, regions) {
  const p = String(place || "").trim();
  const tail = p.includes(",") ? p.slice(p.lastIndexOf(",") + 1).trim() : p;
  if (/Aleutian/i.test(tail)) return "AK";
  for (const r of regions) if (tail === r.code || tail === r.name) return r.code;
  // No comma ("off the coast of Oregon"): the longest state name inside it, so West Virginia is not Virginia.
  if (!p.includes(",")) for (const r of [...regions].sort((a, b) => b.name.length - a.name.length)) if (new RegExp(`\\b${r.name}\\b`).test(tail)) return r.code;
  return null;
}

async function collectStates(series, ctx, out) {
  try {
    const regions = (ctx.catalog.regions && ctx.catalog.regions.us) || [];
    const since = series.map((s) => ctx.since(s)).sort()[0];
    const quakes = [];
    let sha = null;
    for (let y = Number(since.slice(0, 4)); y <= ctx.now.getUTCFullYear(); y++) {
      const start = y === Number(since.slice(0, 4)) ? since : `${y}-01-01`;
      const url = `${BASE}/query?format=geojson&starttime=${start}&endtime=${y + 1}-01-01&minmagnitude=3${REGION.us}&orderby=time-asc&limit=20000`;
      const r = await ctx.get(`usgs:states:${y}`, url);
      sha = r.sha256;
      const body = parseJson(r.text, "usgs states");
      if (!Array.isArray(body.features)) throw new SchemaError("usgs query: no features array");
      for (const f of body.features) {
        const p = f.properties || {};
        const st = stateOf(p.place, regions);
        if (st && p.time) quakes.push({ id: f.id, st, date: ymd(new Date(p.time)), mag: p.mag, place: p.place, url: p.url, sha: r.sha256 });
      }
    }
    for (const s of series) {
      for (const [m, n] of monthlyCounts(quakes.filter((q) => q.st === s.params.region).map((q) => [q.date, 1]), ctx.since(s), ctx.now)) {
        out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: n, source_url: CITE, raw_sha256: sha });
      }
    }
    const eventSince = ctx.eventSince();
    const covered = new Set(series.map((s) => s.params.region));
    for (const q of quakes) {
      if (q.mag < 4.5 || q.date < eventSince || !covered.has(q.st)) continue;
      out.events.push({
        external_id: `usgs:${q.id}:${q.st}`,
        entity_id: `us-${q.st.toLowerCase()}`,
        event_type: "earthquake",
        event_time: q.date,
        title: `Magnitude ${q.mag} earthquake: ${q.place}`.slice(0, 300),
        severity: q.mag >= 6 ? "high" : "medium",
        detail: { magnitude: q.mag, place: q.place, state: q.st },
        source_url: q.url || CITE,
        raw_sha256: q.sha,
      });
    }
  } catch (e) {
    ctx.fail(series.map((s) => s.series_id), e);
  }
}

async function collect(all, ctx) {
  const out = { observations: [], events: [] };
  const states = all.filter((s) => s.params.feed === "state");
  const series = all.filter((s) => s.params.feed !== "state");
  if (states.length) await collectStates(states, ctx, out);
  for (const s of series) {
    try {
      const region = REGION[s.params.region];
      if (region === undefined) throw new SchemaError(`usgs: unknown region '${s.params.region}'`);
      for (const m of completeMonths(ctx.since(s), ctx.now)) {
        const url = `${BASE}/count?format=geojson&starttime=${m}&endtime=${addMonths(m, 1)}&minmagnitude=${s.params.min_magnitude}${region}`;
        const r = await ctx.get(`usgs:${s.series_id}:${m}`, url);
        const body = parseJson(r.text, `usgs ${s.series_id}`);
        if (typeof body.count !== "number") throw new SchemaError("usgs count: no count field");
        out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: body.count, source_url: CITE, raw_sha256: r.sha256 });
      }
    } catch (e) {
      ctx.fail([s.series_id], e);
    }
  }
  try {
    const url = `${BASE}/query?format=geojson&starttime=${ctx.eventSince()}&endtime=${ymd(ctx.now)}&minmagnitude=6.5&orderby=time`;
    const r = await ctx.get("usgs:events", url);
    const body = parseJson(r.text, "usgs events");
    for (const f of body.features || []) {
      const p = f.properties || {};
      if (!f.id || !p.time) continue;
      out.events.push({
        external_id: `usgs:${f.id}`,
        entity_id: "us-hazards",
        event_type: "earthquake",
        event_time: ymd(new Date(p.time)),
        title: `Magnitude ${p.mag} earthquake: ${p.place || "unknown location"}`.slice(0, 300),
        severity: p.mag >= 7 || p.alert === "red" || p.alert === "orange" ? "high" : "medium",
        detail: { magnitude: p.mag, place: p.place, tsunami: p.tsunami === 1, pager_alert: p.alert || null, felt_reports: p.felt || null },
        source_url: p.url || CITE,
        raw_sha256: r.sha256,
      });
    }
  } catch (e) {
    ctx.fail([], e);
  }
  return out;
}

module.exports = { collect, stateOf };
