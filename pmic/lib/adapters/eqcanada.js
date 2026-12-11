// Earthquakes Canada (Natural Resources Canada) FDSN event service (Batch 5.1), no key. Events of
// magnitude 3+ per year of the window, as pipe-separated text. The province or territory is the code
// at the end of the English location ("165 km SSW of Haines Junction, YT/165 km SSO de ..."); quakes
// located outside Canada (Alaska, Washington) carry no Canadian code and are left out. Per province
// (params.region): magnitude 3+ quakes by month. A 4.5+ quake is an event on the province (ca-xx).
"use strict";

const { SchemaError, ymd, monthlyCounts } = require("./common");

const BASE = "https://earthquakescanada.nrcan.gc.ca/fdsnws/event/1/query";
const CITE = "https://earthquakescanada.nrcan.gc.ca/recent/index-en.php";
const PROVINCES = new Set(["AB", "BC", "MB", "NB", "NL", "NS", "NT", "NU", "ON", "PE", "QC", "SK", "YT"]);

// FDSN text into quakes: {id, time, date, mag, place, province}.
function quakesOf(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  if (!/^#\s*EventID\|/i.test(lines[0])) throw new SchemaError("earthquakes canada: no #EventID header");
  const head = lines[0].replace(/^#\s*/, "").split("|").map((h) => h.trim().toLowerCase());
  const at = (k) => head.indexOf(k);
  const [iId, iTime, iMag, iLoc] = [at("eventid"), at("time"), at("magnitude"), at("eventlocationname")];
  if ([iId, iTime, iMag, iLoc].some((i) => i < 0)) throw new SchemaError("earthquakes canada: header is missing a column");
  const out = [];
  for (const l of lines.slice(1)) {
    const c = l.split("|");
    const place = (c[iLoc] || "").split("/")[0].trim();
    const code = (/,\s*([A-Z]{2})\s*$/.exec(place) || [])[1];
    const t = Date.parse(c[iTime]);
    if (!c[iId] || !Number.isFinite(t)) continue;
    out.push({ id: c[iId].trim(), date: ymd(new Date(t)), mag: Number(c[iMag]), place, province: PROVINCES.has(code) ? code : null });
  }
  return out;
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  try {
    const since = series.map((s) => ctx.since(s)).concat(ctx.eventSince()).sort()[0];
    const quakes = [];
    const sha = new Map();
    const shaYear = new Map();
    for (let y = Number(since.slice(0, 4)); y <= ctx.now.getUTCFullYear(); y++) {
      const start = y === Number(since.slice(0, 4)) ? since : `${y}-01-01`;
      const r = await ctx.get(`eqcanada:${y}`, `${BASE}?starttime=${start}&endtime=${y + 1}-01-01&minmagnitude=3&format=text`, {}, { allowStatus: [204] });
      // 204: no events in that window.
      const rows = r.status === 204 ? [] : quakesOf(r.text);
      for (const q of rows) sha.set(q.id, r.sha256);
      shaYear.set(String(y), r.sha256);
      quakes.push(...rows);
    }
    for (const s of series) {
      if (s.params.feed !== "province") throw new SchemaError(`eqcanada: unknown feed '${s.params.feed}'`);
      for (const [m, n] of monthlyCounts(quakes.filter((q) => q.province === s.params.region).map((q) => [q.date, 1]), ctx.since(s), ctx.now)) {
        out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: n, source_url: CITE, raw_sha256: shaYear.get(m.slice(0, 4)) || null });
      }
    }
    const covered = new Set(series.map((s) => s.params.region));
    const eventSince = ctx.eventSince();
    for (const q of quakes) {
      if (!q.province || !covered.has(q.province) || q.mag < 4.5 || q.date < eventSince) continue;
      out.events.push({
        external_id: `eqcanada:${q.id}`,
        entity_id: `ca-${q.province.toLowerCase()}`,
        event_type: "earthquake",
        event_time: q.date,
        title: `Magnitude ${q.mag} earthquake: ${q.place}`.slice(0, 300),
        severity: q.mag >= 6 ? "high" : "medium",
        detail: { magnitude: q.mag, place: q.place, province: q.province },
        source_url: `https://earthquakescanada.nrcan.gc.ca/stndon/NEDB-BNDS/bulletin-en.php`,
        raw_sha256: sha.get(q.id) || null,
      });
    }
  } catch (e) {
    ctx.fail(series.map((s) => s.series_id), e);
  }
  return out;
}

module.exports = { collect, quakesOf };
