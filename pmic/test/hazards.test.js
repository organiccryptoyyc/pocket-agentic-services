// Batch 5.1: hazard and loss series per US state and Canadian province, against the stub upstream.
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

const NOW = new Date("2026-12-10T06:00:00Z");
const catalog = catalogLib.load();
const SOURCES = ["fema", "nfip", "stormev", "usgs", "nifc", "eqcanada", "eccc", "cwfis"];

let shared = null;
async function run() {
  if (shared) return shared;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-b51-"));
  const db = dbLib.open({ dataDir: dir });
  const summary = await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: {}, fetchImpl: makeFetch(catalog, { now: NOW }), sources: SOURCES });
  shared = { db, summary };
  return shared;
}
const obs = (db, id) => db.prepare("SELECT observation_time t, metric_value v FROM observations WHERE series_id = ? ORDER BY observation_time").all(id);
const events = (db, entity, type) => db.prepare("SELECT external_id, event_time, title, severity, detail_json FROM events WHERE entity_id = ? AND event_type = ? ORDER BY event_time").all(entity, type)
  .map((e) => ({ ...e, detail: JSON.parse(e.detail_json) }));

test("catalog: one entity per state and province, series only where they mean something", () => {
  const ids = new Set(catalog.entities.map((e) => e.entity_id));
  for (const id of ["us-tx", "us-pr", "us-dc", "ca-bc", "ca-yt"]) assert.ok(ids.has(id), id);
  const has = (id) => catalog.series.some((s) => s.series_id === id);
  assert.ok(has("nfip:us-tx:claims_monthly") && has("stormev:us-fl:damage_monthly") && has("fema:us-ia:declarations_monthly"));
  assert.ok(has("usgs:us-ca:quakes_m3_monthly") && !has("usgs:us-ia:quakes_m3_monthly"), "quakes only where flagged");
  assert.ok(has("eqcanada:ca-bc:quakes_m3_monthly") && !has("eqcanada:ca-mb:quakes_m3_monthly"));
  assert.ok(has("eccc:ca-mb:warning_zones_active") && has("cwfis:ca-ab:hectares_active"));
  assert.equal(catalog.entities.find((e) => e.entity_id === "us-ca").name, "California", "the existing state entity is kept, not duplicated");
});

test("parsers: storm damage, NCEI file picking, USGS place to state, Canadian quakes, warnings and fires", () => {
  const S = require("../lib/adapters/stormev");
  assert.equal(S.dollars("5.00K"), 5000);
  assert.equal(S.dollars("1.2M"), 1200000);
  assert.equal(S.dollars("0.5B"), 500000000);
  assert.equal(S.dollars(""), 0);
  const files = S.filesOf("StormEvents_details-ftp_v1.0_d2026_c20261026.csv.gz StormEvents_details-ftp_v1.0_d2026_c20261119.csv.gz StormEvents_fatalities-ftp_v1.0_d2026_c20261201.csv.gz");
  assert.equal(files.get("2026"), "StormEvents_details-ftp_v1.0_d2026_c20261119.csv.gz", "the newest details file, never fatalities");

  const { stateOf } = require("../lib/adapters/usgs");
  const R = catalog.regions.us;
  assert.equal(stateOf("12 km NE of Ridgecrest, CA", R), "CA");
  assert.equal(stateOf("Baja California, Mexico", R), null, "only the part after the last comma counts");
  assert.equal(stateOf("south of the Aleutian Islands", R), "AK");
  assert.equal(stateOf("West Virginia", R), "WV");
  assert.equal(stateOf("off the coast of Oregon", R), "OR");

  const { quakesOf } = require("../lib/adapters/eqcanada");
  const q = quakesOf("#EventID|Time|Latitude|Longitude|Depth/km|MagType|Magnitude|EventLocationName\nca1|2026-12-07T04:39:31.000Z|59|-138|5|ML|3.37|165 km SSW of Haines Junction, YT/165 km SSO de Haines Junction, YT\nca2|2026-12-06T01:00:00.000Z|58|-135|5|ML|3.1|50 km W of Skagway, Alaska/50 km O de Skagway, Alaska\n");
  assert.deepEqual(q.map((x) => [x.id, x.province, x.date]), [["ca1", "YT", "2026-12-07"], ["ca2", null, "2026-12-06"]]);
  assert.throws(() => quakesOf("<html>error</html>"), /EventID/);

  const { warningsOf } = require("../lib/adapters/eccc");
  const w = warningsOf([{ properties: { province: "AB/SK", alert_type: "warning", status_en: "issued", id: "1_a" } }, { properties: { province: "AB", alert_type: "warning", status_en: "ended", id: "2_a" } }, { properties: { province: "ON", alert_type: "advisory", id: "3_a" } }]);
  assert.deepEqual(w.map((x) => x.province), ["AB", "SK"], "a shared zone counts for both; ended warnings and advisories do not count");

  const { firesOf } = require("../lib/adapters/cwfis");
  assert.deepEqual(firesOf([{ properties: { agency: "bc", hectares: 5, firename: "A" } }, { properties: { agency: "pc", hectares: 9, firename: "B" } }]).map((x) => x.province), ["BC"], "Parks Canada is not a province");

  const { clustersOf } = require("../lib/adapters/nfip");
  const claims = Array.from({ length: 12 }, (_, i) => ({ date: "2026-07-04", paid: 100, county: i < 8 ? "48201" : "48157", event: "July Flood" })).concat([{ date: "2026-07-05", paid: 1, county: "48201", event: null }]);
  const c = clustersOf("TX", claims);
  assert.equal(c.length, 1, "only days with 10+ claims");
  assert.deepEqual(c[0].counties[0], { fips: "48201", claims: 8 });
  assert.equal(c[0].paid_usd, 1200);
});

test("collection: per-state and per-province series and dated loss events from every source", async () => {
  const { db, summary } = await run();
  for (const id of SOURCES) assert.ok(!summary.failures || !summary.failures.some((f) => f.source_id === id), `${id} did not fail: ${JSON.stringify(summary.failures || [])}`);

  const claims = obs(db, "nfip:us-tx:claims_monthly");
  assert.ok(claims.length >= 20, "two years of monthly NFIP claims");
  assert.ok(claims.some((o) => o.v >= 30), "the claim clusters show in the monthly counts");
  assert.ok(obs(db, "nfip:us-ia:claims_monthly").every((o) => o.v === 0), "a state with no claims reads zero, not missing");
  const paid = obs(db, "nfip:us-fl:paid_monthly");
  assert.ok(paid.at(-1).v < paid.at(-4).v, "open claims have no paid amount yet");

  const storms = obs(db, "stormev:us-tx:events_monthly");
  assert.ok(storms.length >= 18);
  assert.ok(storms.at(-1).t <= "2026-09-01", "no zero months after the newest month NCEI has published");
  assert.ok(obs(db, "stormev:us-tx:damage_monthly").some((o) => o.v >= 2500000));

  assert.ok(obs(db, "usgs:us-ca:quakes_m3_monthly").some((o) => o.v > 0));
  assert.ok(obs(db, "nifc:us-ca:acres_monthly").length >= 20);
  assert.ok(obs(db, "fema:us-tx:declarations_monthly").some((o) => o.v > 0));
  assert.ok(obs(db, "eqcanada:ca-yt:quakes_m3_monthly").some((o) => o.v > 0));
  assert.ok(obs(db, "eqcanada:ca-bc:quakes_m3_monthly").length >= 20);
  assert.deepEqual(obs(db, "eccc:ca-bc:warning_zones_active").map((o) => o.v), [2]);
  assert.deepEqual(obs(db, "eccc:ca-sk:warning_zones_active").map((o) => o.v), [1], "the AB/SK zone counts for Saskatchewan");
  assert.deepEqual(obs(db, "eccc:ca-ab:warning_zones_active").map((o) => o.v), [1], "an ended warning does not count");
  assert.deepEqual(obs(db, "cwfis:ca-bc:hectares_active").map((o) => o.v), [15013]);

  const decl = events(db, "us-tx", "disaster_declaration");
  assert.ok(decl.length > 0 && decl.every((e) => /^fema:\d+:TX$/.test(e.external_id)));
  const floods = events(db, "us-tx", "flood_insurance_losses");
  assert.ok(floods.length > 0);
  assert.match(floods[0].title, /NFIP flood claims in TX with loss on \d{4}-\d{2}-\d{2}/);
  assert.equal(floods[0].detail.county_fips[0].fips, "48201");
  const st = events(db, "us-tx", "severe_weather_losses");
  assert.ok(st.length > 0 && st.every((e) => e.detail.damage_usd >= 1e6 || e.detail.deaths >= 1));
  assert.ok(st[0].detail.county_fips.every((f) => /^48\d{3}$/.test(f)));
  assert.equal(events(db, "us-ca", "large_wildfire")[0].detail.county_fips[0], "06037");
  assert.ok(events(db, "ca-bc", "weather_warning").length === 1, "one orange warning, both zones in it");
  assert.equal(events(db, "ca-bc", "large_wildfire").length, 1);
});

test("events_version: a source whose events changed reads the full event window once, then the usual overlap", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-b51v-"));
  const db = dbLib.open({ dataDir: dir });
  const fetchImpl = makeFetch(catalog, { now: NOW });
  const full = new Date(NOW.getTime() - catalog.retention.classes.event_standard * 864e5).toISOString().slice(0, 10);
  const recent = "2026-11-26"; // 14 days before the watermark below
  const stateEvents = () => db.prepare("SELECT event_time t FROM events WHERE source_id = 'fema' AND entity_id LIKE 'us-__'").all().map((r) => r.t.slice(0, 10));

  // A hub that collected FEMA before Batch 5.1: a fresh watermark and no events_version.
  dbLib.kvSet(db, "events_watermark:fema", "2026-12-10T06:00:00.000Z");
  await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: {}, fetchImpl, sources: ["fema"], force: true });
  const first = stateEvents();
  assert.ok(first.some((t) => t < recent), "per-state events older than the 14-day overlap are backfilled");
  assert.ok(first.every((t) => t >= full), `nothing before the event window (${full})`);
  assert.equal(dbLib.kvGet(db, "events_version:fema"), 2);

  // Without the bump the same hub would only have read the overlap.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-b51w-"));
  const db2 = dbLib.open({ dataDir: dir2 });
  dbLib.kvSet(db2, "events_watermark:fema", "2026-12-10T06:00:00.000Z");
  dbLib.kvSet(db2, "events_version:fema", 2);
  await collectOnce(db2, catalog, { now: NOW, dataDir: dir2, env: {}, fetchImpl, sources: ["fema"], force: true });
  const t2 = db2.prepare("SELECT event_time t FROM events WHERE source_id = 'fema'").all().map((r) => r.t.slice(0, 10));
  assert.ok(t2.every((t) => t >= recent), "a current version reads only the overlap");
});

test("geocode: what reads as Canadian, postal letters, and a region named in the text", () => {
  const G = require("../packs/lib/geocode");
  for (const t of ["1600 Harvey Ave, Kelowna, BC V1Y 6H2", "V1Y 6H2", "100 Queen St W, Toronto, ON", "Calgary, Alberta", "Ottawa, Canada"]) assert.ok(G.looksCanadian(t), t);
  for (const t of ["901 Bagby St, Houston, TX 77002", "1 Infinite Loop, Cupertino, CA 95014", "nowhere special xyz"]) assert.ok(!G.looksCanadian(t), t);
  assert.equal(G.provinceOfPostal("T2P 1J9"), "ab");
  assert.equal(G.provinceOfPostal("X0A 0H0"), null, "X is NT or NU: not guessed");
  assert.equal(G.provinceOfTitle("500 Main Street, Winnipeg, Manitoba"), "mb");
  assert.equal(G.provinceOfTitle("Main Street, Some Town, Nova Scotia"), "ns");
  const r = (t, c) => (G.fromText(t, c) || {}).region;
  assert.equal(r("1 Infinite Loop, Cupertino, CA 95014"), "us-ca");
  assert.equal(r("Washington, DC"), "us-dc");
  assert.equal(r("Main St, Portland, OR"), "us-or");
  assert.equal(r("Some Rd, West Virginia"), "us-wv", "the longest state name wins");
  assert.equal(r("Calgary, Alberta"), "ca-ab");
  assert.equal(r("Calgary, Alberta", "us"), undefined, "country us never reads a province");
  assert.equal(r("nowhere special xyz"), undefined);
});
