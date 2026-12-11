// Batch 5.1 stubs: hazard and loss by state and province. NFIP claims (OpenFEMA v3), NOAA Storm Events
// (directory listing and one gzipped CSV per year), USGS state quakes, NIFC grouped by state and large
// fires, Earthquakes Canada (FDSN text), Environment Canada alerts and CWFIS active fires.
"use strict";

const zlib = require("zlib");

const DAY = 86400000;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const hash = (s) => [...String(s)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
const STATES = [["TX", "48", "201"], ["FL", "12", "086"], ["CA", "06", "037"], ["LA", "22", "071"], ["AK", "02", "020"]];

// One claim row per (state, day) with a few claims on most days and a cluster every 40 days.
function nfipRows(now) {
  const rows = [];
  for (let k = 1; k < 820; k++) {
    const day = ymd(now.getTime() - k * DAY);
    for (const [st, fips, county] of STATES) {
      const n = k % 40 === 7 ? 30 + (hash(st + k) % 20) : hash(st + day) % 3;
      for (let i = 0; i < n; i++) rows.push({ dateOfLoss: `${day}T00:00:00.000Z`, state: st, countyCode: `${fips}${county}`, amountPaidOnBuildingClaim: k > 60 ? 20000 + (hash(st + day + i) % 50000) : null, amountPaidOnContentsClaim: k > 60 ? 2000 : null, amountPaidOnIncreasedCostOfComplianceClaim: null, floodEvent: n >= 30 ? `Stub Flood ${st} ${day.slice(0, 7)}` : null });
    }
  }
  return rows;
}

const STORM_HEADER = "BEGIN_YEARMONTH,BEGIN_DAY,BEGIN_TIME,END_YEARMONTH,END_DAY,END_TIME,EPISODE_ID,EVENT_ID,STATE,STATE_FIPS,YEAR,MONTH_NAME,EVENT_TYPE,CZ_TYPE,CZ_FIPS,CZ_NAME,INJURIES_DIRECT,INJURIES_INDIRECT,DEATHS_DIRECT,DEATHS_INDIRECT,DAMAGE_PROPERTY,DAMAGE_CROPS,EPISODE_NARRATIVE";
// Storms for one year, through three months before now (NCEI's publishing lag).
function stormCsv(year, now) {
  const lines = [STORM_HEADER];
  const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3, 1));
  for (let m = 1; m <= 12; m++) {
    if (Date.UTC(year, m - 1, 1) > last.getTime()) break;
    for (const [st, fips, county] of STATES) {
      const n = 3 + (hash(st + year + m) % 6);
      for (let i = 0; i < n; i++) {
        const ep = `${year}${String(m).padStart(2, "0")}${fips}`;
        const big = i === 0 && (hash(ep) % 3 === 0);
        lines.push([`${year}${String(m).padStart(2, "0")}`, 1 + i, "1200", `${year}${String(m).padStart(2, "0")}`, 1 + i, "1300", ep, `${ep}${i}`, st, fips, year, "Month", big ? "Flash Flood" : "Thunderstorm Wind", "C", county, `COUNTY ${county}`, big ? 2 : 0, 0, big ? 1 : 0, 0, big ? "2.50M" : `${(hash(ep + i) % 90) + 1}.00K`, "0.00K", "\"Storms, with a comma\""].join(","));
      }
    }
  }
  return lines.join("\n") + "\n";
}

function batch5(u, init, now, json) {
  if (u.host === "www.fema.gov" && u.pathname.endsWith("/NfipClaims")) {
    const skip = Number(u.searchParams.get("$skip") || 0);
    const top = Number(u.searchParams.get("$top") || 10000);
    const since = (/'(\d{4}-\d{2}-\d{2})'/.exec(u.searchParams.get("$filter") || "") || [])[1] || "1970-01-01";
    const rows = nfipRows(now).filter((r) => r.dateOfLoss.slice(0, 10) >= since);
    return json({ metadata: { count: rows.length }, NfipClaims: rows.slice(skip, skip + top) });
  }
  if (u.host === "www.ncei.noaa.gov" && u.pathname.startsWith("/pub/data/swdi/stormevents/csvfiles")) {
    const file = /d(\d{4})_c(\d{8})\.csv\.gz$/.exec(u.pathname);
    if (!file) {
      const names = [];
      for (let y = now.getUTCFullYear() - 3; y <= now.getUTCFullYear(); y++) names.push(`StormEvents_details-ftp_v1.0_d${y}_c20260101.csv.gz`, `StormEvents_details-ftp_v1.0_d${y}_c20260901.csv.gz`, `StormEvents_fatalities-ftp_v1.0_d${y}_c20260901.csv.gz`);
      return { status: 200, ok: true, text: `<html><body>${names.map((n) => `<a href="${n}">${n}</a>`).join("\n")}</body></html>`, contentType: "text/html" };
    }
    const gz = zlib.gzipSync(Buffer.from(stormCsv(Number(file[1]), now)));
    return { status: 200, ok: true, text: init.binary ? gz.toString("base64") : "binary", contentType: "application/gzip" };
  }
  if (u.host === "earthquake.usgs.gov" && u.pathname.endsWith("/query") && u.searchParams.get("minmagnitude") === "3") {
    const start = Date.parse(u.searchParams.get("starttime"));
    const end = Math.min(Date.parse(u.searchParams.get("endtime")), now.getTime());
    const features = [];
    for (let t = start; t < end; t += 2 * DAY) {
      const k = Math.floor(t / DAY);
      const place = ["12 km NE of Ridgecrest, CA", "80 km SW of Anchorage, Alaska", "Baja California, Mexico", "10 km N of Pecos, Texas", "off the coast of Oregon"][k % 5];
      features.push({ id: `stub${k}`, properties: { mag: k % 97 === 0 ? 4.8 : 3 + (k % 10) / 10, place, time: t, url: `https://earthquake.usgs.gov/earthquakes/eventpage/stub${k}` } });
    }
    return json({ type: "FeatureCollection", features });
  }
  if (u.host === "services3.arcgis.com" && (u.searchParams.get("groupByFieldsForStatistics") || u.searchParams.get("outFields"))) {
    const where = u.searchParams.get("where") || "";
    if (u.searchParams.get("outFields")) {
      return json({ features: [{ attributes: { UniqueFireIdentifier: "2026-CAXXX-000123", IncidentName: "STUB", POOState: "US-CA", POOCounty: "Los Angeles", POOFips: "06037", IncidentSize: 25000, FireDiscoveryDateTime: now.getTime() - 20 * DAY } }] });
    }
    const m = /date '(\d{4}-\d{2})/.exec(where);
    const month = m ? Number(m[1].slice(5, 7)) : 1;
    const season = 1 + Math.sin(((month - 4) / 12) * 2 * Math.PI);
    return json({ features: STATES.map(([st]) => ({ attributes: { POOState: `US-${st}`, n: Math.round((50 + (hash(st) % 100)) * season), acres: 1000 + 9000 * season + (hash(st + month) % 500) } })) });
  }
  if (u.host === "earthquakescanada.nrcan.gc.ca") {
    const start = Date.parse(u.searchParams.get("starttime"));
    const end = Math.min(Date.parse(u.searchParams.get("endtime")), now.getTime());
    const lines = ["#EventID|Time|Latitude|Longitude|Depth/km|Author|Catalog|Contributor|ContributorID|MagType|Magnitude|MagAuthor|EventLocationName"];
    for (let t = start; t < end; t += 3 * DAY) {
      const k = Math.floor(t / DAY);
      const loc = ["165 km SSW of Haines Junction, YT/165 km SSO de Haines Junction, YT", "231 km SW of Port Hardy, BC/231 km SO de Port Hardy, BC", "30 km N of Fox Creek, AB/30 km N de Fox Creek, AB", "50 km W of Skagway, Alaska/50 km O de Skagway, Alaska"][k % 4];
      lines.push(`ca${k}|${new Date(t).toISOString()}|60|-138|5|NRCan|NRCan|||ML|${k % 89 === 0 ? 4.9 : (3 + (k % 10) / 10).toFixed(2)}|NRCan|${loc}`);
    }
    return { status: 200, ok: true, text: lines.join("\n") + "\n", contentType: "text/plain" };
  }
  if (u.host === "api.weather.gc.ca") {
    const p = (province, alert_type, colour, zone, id, status = "issued") => ({ properties: { province, alert_type, alert_name_en: alert_type === "warning" ? "rainfall warning" : "special weather statement", risk_colour_en: colour, feature_name_en: zone, validity_datetime: now.toISOString(), event_end_datetime: now.toISOString(), id, status_en: status } });
    return json({ type: "FeatureCollection", numberMatched: 5, features: [p("BC", "warning", "orange", "Metro Vancouver", "111_a"), p("BC", "warning", "orange", "Fraser Valley", "111_b"), p("AB/SK", "warning", "yellow", "Border zone", "222_a"), p("AB", "warning", "yellow", "Calgary", "333_a", "ended"), p("ON", "statement", null, "Toronto", "444_a")] });
  }
  if (u.host === "cwfis.cfs.nrcan.gc.ca") {
    return json({ type: "FeatureCollection", features: [
      { properties: { agency: "bc", firename: "G70123", hectares: 15000.5, stage_of_control: "OC", startdate: "2026-07-01 00:00:00" } },
      { properties: { agency: "bc", firename: "G70124", hectares: 12, stage_of_control: "UC", startdate: "2026-07-03 00:00:00" } },
      { properties: { agency: "ab", firename: "HWF001", hectares: 300, stage_of_control: "BH", startdate: "2026-07-02 00:00:00" } },
      { properties: { agency: "pc", firename: "JAS01", hectares: 900, stage_of_control: "OC", startdate: "2026-07-02 00:00:00" } },
    ] });
  }
  return null;
}

module.exports = { batch5, stormCsv, nfipRows };
