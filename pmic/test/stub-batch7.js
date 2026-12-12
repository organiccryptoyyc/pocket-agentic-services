// Batch 7.1 stubs: EIA API v2 (api.eia.gov). Honors the facets, start, offset and length the adapter sends, and
// answers 403 without api_key like the real API. Values are synthetic but shaped like the live answers (2026-12-12):
// strings for numbers, "YYYY-MM-DD" daily and weekly periods, "YYYY-MM" monthly periods.
"use strict";

const DAY = 86400000;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const BASE_MWH = { US48: 11000000, CAL: 700000, CAR: 550000, CENT: 450000, FLA: 650000, MIDA: 2200000, MIDW: 2100000, NE: 330000, NW: 1100000, NY: 400000, SE: 750000, SW: 300000, TEN: 480000, TEX: 1300000 };
const FUEL_MWH = { NG: 4300000, COL: 1900000, NUC: 2250000, WND: 1300000, SUN: 450000, WAT: 600000 };

function wave(i, seed) {
  return 1 + 0.08 * Math.sin((i + seed) / 9) + 0.03 * Math.cos((i * 7 + seed) / 5);
}

function batch7(u, init, now, json) {
  if (u.host !== "api.eia.gov") return null;
  if (!u.searchParams.get("api_key")) return json({ error: { code: "API_KEY_MISSING", message: "No api_key was supplied." } }, 403);
  const route = u.pathname.replace(/^\/v2\//, "").replace(/\/data\/?$/, "");
  const facet = (k) => u.searchParams.getAll(`facets[${k}][]`);
  const start = u.searchParams.get("start") || "2000-01-01";
  const offset = Number(u.searchParams.get("offset") || 0);
  const length = Number(u.searchParams.get("length") || 5000);
  const today = now.getTime();
  const days = [];
  for (let t = Date.parse("2025-06-01T00:00:00Z"); t <= today - DAY; t += DAY) days.push(ymd(t));
  let rows = [];
  if (route === "electricity/rto/daily-region-data") {
    for (const type of facet("type")) {
      for (const r of facet("respondent")) {
        days.forEach((d, i) => {
          if (d < start) return;
          const D = BASE_MWH[r] * wave(i, r.length);
          const v = type === "D" ? D : type === "DF" ? D / 1.02 : type === "NG" ? D * 0.95 : type === "TI" ? -0.05 * D : null;
          rows.push({ period: d, respondent: r, "respondent-name": r, type, "type-name": type, timezone: "Eastern", "timezone-description": "Eastern", value: String(Math.round(v)), "value-units": "megawatthours" });
        });
      }
    }
  } else if (route === "electricity/rto/daily-fuel-type-data") {
    for (const f of facet("fueltype")) {
      days.forEach((d, i) => {
        if (d >= start) rows.push({ period: d, respondent: "US48", fueltype: f, "type-name": f, timezone: "Eastern", value: String(Math.round(FUEL_MWH[f] * wave(i, 3))), "value-units": "megawatthours" });
      });
    }
  } else if (route === "nuclear-outages/us-nuclear-outages") {
    days.forEach((d, i) => {
      const pct = 6 + 4 * Math.sin(i / 20);
      if (d >= start) rows.push({ period: d, outage: (pct * 1000.567).toFixed(3), capacity: "100056.7", percentOutage: pct.toFixed(2), "outage-units": "megawatts" });
    });
  } else if (route === "electricity/retail-sales") {
    const months = [...new Set(days.map((d) => d.slice(0, 7)))].slice(0, -2); // EIA publishes about two months behind
    for (const s of facet("sectorid")) {
      months.forEach((m, i) => {
        if (m >= start.slice(0, 7)) rows.push({ period: m, stateid: "US", sectorid: s, price: ((s === "IND" ? 8.5 : s === "RES" ? 17 : 13.5) * wave(i, 1)).toFixed(2), "price-units": "cents per kilowatt-hour" });
      });
    }
  } else if (route === "natural-gas/stor/wkly") {
    days.filter((d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 5).forEach((d, i) => {
      for (const a of facet("duoarea")) if (d >= start) rows.push({ period: d, duoarea: a, process: "SWO", "process-name": "Underground Storage - Working Gas", value: String(Math.round(3200 * wave(i, 2))), units: "BCF" });
    });
  } else {
    return json({ error: { code: "NOT_FOUND", message: `no route ${route}` } }, 404);
  }
  rows.sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : 0));
  return json({ response: { total: String(rows.length), dateFormat: "YYYY-MM-DD", data: rows.slice(offset, offset + length) }, request: {}, apiVersion: "2.1.12" });
}

module.exports = { batch7 };
