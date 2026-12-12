// Batch 7.1: electricity from EIA's API v2 (grid regions, fuel mix, nuclear outages, retail prices, gas storage),
// the Macro electricity brief and the energy pack's grid-region brief, against the stub upstream (stub-batch7.js).
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dbLib = require("../lib/db");
const catalogLib = require("../lib/catalog");
const { collectOnce } = require("../lib/collect");
const { makeFetch } = require("./stub-upstream");
const EIA = require("../lib/adapters/eiaapi");

const NOW = new Date("2026-12-12T06:00:00Z");
const catalog = catalogLib.load();
const ENV = { EIA_API_KEY: "test-key" };

const obs = (db, id) => db.prepare("SELECT observation_time t, metric_value v FROM observations WHERE series_id = ? ORDER BY observation_time").all(id);

let shared = null;
async function once() {
  if (shared) return shared;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-b71-"));
  const db = dbLib.open({ dataDir: dir });
  const fetchImpl = makeFetch(catalog, { now: NOW });
  const summary = await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: ENV, fetchImpl, sources: ["eiaapi"] });
  return (shared = { db, dir, summary, fetchImpl });
}

test("catalog: 14 grid regions with four daily series each, plus 12 national electricity and gas series", () => {
  const s = catalog.series.filter((x) => x.source_id === "eiaapi");
  assert.equal(s.length, 14 * 4 + 12);
  assert.equal(catalog.entities.filter((e) => e.entity_id.startsWith("grid-")).length, 14);
  assert.ok(catalog.entities.some((e) => e.entity_id === "us-power"));
  const tex = catalog.series.find((x) => x.series_id === "eiaapi:grid-tex:demand_daily");
  assert.deepEqual(tex.params, { feed: "region", metric: "demand", respondent: "TEX" });
  assert.equal(tex.frequency, "daily");
  assert.equal(catalog.series.find((x) => x.series_id === "eiaapi:us-energy:gas_storage_weekly").frequency, "weekly");
  const src = catalog.sources.find((x) => x.source_id === "eiaapi");
  assert.equal(src.key_env, "EIA_API_KEY");
  assert.equal(src.required_key, true);
});

test("eiaapi: one request per feed and type, every series filled, derived metrics computed per day", async () => {
  const { db, summary, fetchImpl } = await once();
  const eia = fetchImpl.calls.filter((c) => c.url.includes("api.eia.gov"));
  // region D, DF, NG, TI (2 pages each: 14 regions x ~560 days) + fuel (2 pages) + nuclear + retail + gas storage
  assert.ok(eia.length <= 14, `${eia.length} requests`);
  for (const c of eia) assert.match(c.url, /api_key=test-key/);
  const s = catalog.series.filter((x) => x.source_id === "eiaapi");
  for (const x of s) assert.ok(obs(db, x.series_id).length > 0, `${x.series_id} has no observations`);
  const fe = obs(db, "eiaapi:grid-tex:forecast_error_daily");
  assert.ok(fe.every((r) => Math.abs(r.v - 2) < 0.05), "stub demand is 2% above its forecast");
  const ni = obs(db, "eiaapi:grid-cal:net_imports_daily");
  assert.ok(ni.every((r) => Math.abs(r.v - 5) < 0.05), "stub interchange is -5% of demand");
  const price = obs(db, "eiaapi:us-power:retail_price_ind_monthly");
  assert.match(price[0].t, /^\d{4}-\d{2}-01/);
  assert.ok(!JSON.stringify(summary).includes("test-key"), "the key never reaches the summary");
  const logged = db.prepare("SELECT url FROM fetch_logs WHERE source_id = 'eiaapi'").all();
  assert.ok(logged.length && logged.every((r) => !r.url.includes("test-key")), "fetch logs redact api_key");
});

test("eiaapi: the next pass re-reads only the last 21 days", async () => {
  const { db, dir } = await once();
  const later = new Date(NOW.getTime() + 13 * 3600 * 1000);
  const fetchImpl = makeFetch(catalog, { now: later });
  await collectOnce(db, catalog, { now: later, dataDir: dir, env: ENV, fetchImpl, sources: ["eiaapi"], force: true });
  const region = fetchImpl.calls.filter((c) => c.url.includes("daily-region-data"));
  assert.ok(region.length >= 1);
  for (const c of region) {
    const start = new URL(c.url).searchParams.get("start");
    assert.ok(start >= "2026-11-19", `region start ${start}`);
  }
});

test("eiaapi: without EIA_API_KEY every series is skipped as missing_key, with no request", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-b71k-"));
  const db = dbLib.open({ dataDir: dir });
  const fetchImpl = makeFetch(catalog, { now: NOW });
  await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: {}, fetchImpl, sources: ["eiaapi"] });
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes("api.eia.gov")).length, 0);
  const alerts = db.prepare("SELECT COUNT(*) n FROM alerts WHERE kind = 'missing_key' AND series_id LIKE 'eiaapi:%'").get();
  assert.ok(alerts.n > 0);
});

test("eiaapi: request URLs carry the facets EIA expects", () => {
  const u = new URL(EIA.url("electricity/rto/daily-region-data", { frequency: "daily", data: ["value"], facets: { respondent: ["CAL", "TEX"], type: ["D"] }, start: "2026-01-01" }, "k"));
  assert.equal(u.pathname, "/v2/electricity/rto/daily-region-data/data/");
  assert.deepEqual(u.searchParams.getAll("facets[respondent][]"), ["CAL", "TEX"]);
  assert.equal(u.searchParams.get("data[0]"), "value");
  assert.equal(u.searchParams.get("length"), "5000");
});
