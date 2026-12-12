// Batch 7.2: FDA drug manufacturing (DECRS establishment registrations, import alert 66-40, the DMF list and
// openFDA NDC ingredients) against the stub upstream (stub-batch72.js), and the parsers on their own.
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
const stub = require("./stub-batch72");
const MFG = require("../lib/adapters/fdamfg");

const NOW = new Date("2026-12-12T06:00:00Z");
const catalog = catalogLib.load();

const obs = (db, id) => db.prepare("SELECT observation_time t, metric_value v FROM observations WHERE series_id = ? ORDER BY observation_time").all(id);
const last = (db, id) => { const o = obs(db, id); return o.length ? o[o.length - 1] : null; };

let shared = null;
async function once() {
  if (shared) return shared;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-b72-"));
  const db = dbLib.open({ dataDir: dir });
  const fetchImpl = makeFetch(catalog, { now: NOW });
  const summary = await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: {}, fetchImpl, sources: ["fdamfg"] });
  return (shared = { db, dir, summary, fetchImpl });
}

test("catalog: 10 US drug supply series and 8 per company for Pfizer, Lilly and J&J", () => {
  const s = catalog.series.filter((x) => x.source_id === "fdamfg");
  assert.equal(s.length, 10 + 3 * 8);
  assert.ok(catalog.entities.some((e) => e.entity_id === "us-drug-supply"));
  const pfe = s.find((x) => x.series_id === "fdamfg:pfe:ingredients_thin_supply_pct_quarterly");
  assert.equal(pfe.frequency, "quarterly");
  assert.equal(pfe.retention_class, "slow");
  assert.deepEqual(pfe.params.labelers, ["Pfizer"]);
  assert.equal(s.find((x) => x.series_id === "fdamfg:jnj:sites_weekly").frequency, "weekly");
  // Per-company files that set no frequency stay monthly.
  assert.equal(catalog.series.find((x) => x.series_id.startsWith("warn:pfe:")).frequency, "monthly");
  const src = catalog.sources.find((x) => x.source_id === "fdamfg");
  assert.equal(src.required_key, false);
});

test("fdamfg: every series filled, nothing failed, DMF list read once", async () => {
  const { db, summary, fetchImpl } = await once();
  const src = summary.sources.find((x) => x.source_id === "fdamfg");
  assert.deepEqual(src.failed, []);
  for (const x of catalog.series.filter((s) => s.source_id === "fdamfg")) assert.ok(obs(db, x.series_id).length > 0, `${x.series_id} has no observations`);
  // Only the newest list (3rd quarter 2026) is downloaded, not the 2nd quarter one also linked.
  const dmf = fetchImpl.calls.filter((c) => /\/media\/99\d{4}\/download/.test(c.url));
  assert.equal(dmf.length, 1);
  assert.match(dmf[0].url, /\/media\/999001\/download/);
  // Nothing personal is kept: contact columns are never read into an observation or event.
  const ev = JSON.stringify(db.prepare("SELECT title, detail_json FROM events").all());
  assert.doesNotMatch(ev, /contact@example\.com|Contact Person/);
});

test("decrs: market shares and concentration, company sites matched on firm or registrant, FEI counted once", async () => {
  const { db } = await once();
  const v = (k) => last(db, `fdamfg:us-drug-supply:${k}`).v;
  // Generic sites: 3,000 (every third makes API) plus 13 company rows with one FEI listed twice.
  assert.equal(v("registered_sites_weekly"), 3000 + 12);
  assert.equal(last(db, "fdamfg:us-drug-supply:registered_sites_weekly").t, "2026-12-07");
  const apiCn = 200, apiIn = 220, api = v("api_sites_weekly");
  assert.ok(Math.abs(v("api_sites_china_india_pct_weekly") - Math.round(10000 * (apiCn + apiIn) / api) / 100) < 0.01);
  assert.ok(v("api_site_country_hhi_weekly") > 1000 && v("api_site_country_hhi_weekly") < 10000);
  // Pfizer: 5 sites (one registered by Hospira, one by Wyeth) in USA, IRL, ITA, IND.
  assert.equal(last(db, "fdamfg:pfe:sites_weekly").v, 5);
  assert.equal(last(db, "fdamfg:pfe:site_countries_weekly").v, 4);
  assert.equal(last(db, "fdamfg:pfe:foreign_sites_pct_weekly").v, 60);
  assert.equal(last(db, "fdamfg:pfe:api_sites_weekly").v, 2);
  // HHI of 2 US + 1 + 1 + 1 of 5: 40^2 + 3 x 20^2 = 2800.
  assert.equal(last(db, "fdamfg:pfe:site_country_hhi_weekly").v, 2800);
  // J&J: Omrix listed twice under one FEI counts once.
  assert.equal(last(db, "fdamfg:jnj:sites_weekly").v, 4);
});

test("redlist: snapshot counts, monthly additions, events in the window", async () => {
  const { db } = await once();
  assert.equal(last(db, "fdamfg:us-drug-supply:redlist_firms_weekly").v, 69);
  assert.equal(last(db, "fdamfg:us-drug-supply:redlist_china_india_weekly").v, 54);
  const added = obs(db, "fdamfg:us-drug-supply:redlist_added_monthly");
  assert.ok(added.length >= 24);
  assert.ok(added.every((r) => r.t.endsWith("-01")));
  const ev = db.prepare("SELECT * FROM events WHERE event_type = 'import_alert' ORDER BY event_time DESC").all();
  assert.ok(ev.length > 10);
  assert.equal(ev[0].entity_id, "us-drug-supply");
  assert.match(ev[0].title, /^FDA import alert 66-40 \(drug GMP red list\): CHINA Drug Works 0 Co\., Ltd\. & Partners, CHINA$/);
});

test("dmf: quarterly Type II filings and active counts, company ingredient supply depth", async () => {
  const { db } = await once();
  const q = obs(db, "fdamfg:us-drug-supply:type2_dmfs_new_quarterly");
  assert.equal(q[q.length - 1].t, "2026-07-01");
  assert.ok(q.every((r) => /-(01|04|07|10)-01$/.test(r.t)));
  const active = obs(db, "fdamfg:us-drug-supply:type2_dmfs_active_quarterly");
  for (let i = 1; i < active.length; i++) assert.ok(active[i].v >= active[i - 1].v, "active by submission quarter never falls");
  // Pfizer rates 6 ingredients: 4 with outside DMFs (lorlatinib thin with 1), its own atorvastatin DMF left out, and
  // bevacizumab with none. Thin share of those with a DMF: 1/5 = 20%; none share 1/6.
  assert.equal(last(db, "fdamfg:pfe:ingredients_thin_supply_pct_quarterly").v, 20);
  assert.equal(last(db, "fdamfg:pfe:ingredients_no_outside_dmf_pct_quarterly").v, 16.67);
  assert.equal(last(db, "fdamfg:pfe:ingredient_outside_holders_median_quarterly").v, 6);
  // Lilly: selpercatinib thin (2 outside holders), 1 of the 4 ingredients with DMFs; insulin lispro has none.
  assert.equal(last(db, "fdamfg:lly:ingredients_thin_supply_pct_quarterly").v, 25);
  assert.equal(obs(db, "fdamfg:lly:ingredients_thin_supply_pct_quarterly").length, 20);
});

test("fdamfg second pass: DMF list not read again; a company site no longer registered becomes an event", async () => {
  const { db, dir } = await once();
  const fetchImpl = makeFetch(catalog, { now: new Date("2026-12-15T06:00:00Z") });
  stub.opts.dropFei = "3002807475";
  try {
    const summary = await collectOnce(db, catalog, { now: new Date("2026-12-15T06:00:00Z"), dataDir: dir, env: {}, fetchImpl, sources: ["fdamfg"], force: true });
    assert.deepEqual(summary.sources.find((x) => x.source_id === "fdamfg").failed, []);
  } finally {
    stub.opts.dropFei = null;
  }
  assert.equal(fetchImpl.calls.filter((c) => /\/media\/99\d{4}\/download/.test(c.url)).length, 0);
  const ev = db.prepare("SELECT * FROM events WHERE event_type = 'facility_registration'").all();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].entity_id, "lly");
  assert.match(ev[0].title, /no longer registered for Eli Lilly.*Lilly France \(FRA, FEI 3002807475\)/);
  assert.equal(last(db, "fdamfg:lly:sites_weekly").v, 2);
  assert.equal(last(db, "fdamfg:lly:sites_weekly").t, "2026-12-14");
});

test("parsers: DMF link picks the newest quarter, names normalize, depth counts holders by date", () => {
  const link = MFG.dmfLink('<a href="/media/1/download?attachment" title="DMF 4th Quarter 2025 Excel">x</a><a href="/media/2/download?attachment" title="DMF 1st Quarter 2026 Excel">y</a>');
  assert.deepEqual(link, { url: "https://www.fda.gov/media/2/download?attachment", q: 1, year: 2026 });
  assert.equal(MFG.normName("Apixaban USP (Process II) micronized"), "APIXABAN");
  assert.equal(MFG.normName("ATORVASTATIN CALCIUM, NON-STERILE"), "ATORVASTATIN CALCIUM");
  const idx = MFG.dmfIndex([
    { active: true, submitted: "2020-01-01", holder: "A", subject: "X" },
    { active: true, submitted: "2024-01-01", holder: "B", subject: "X FORM" },
    { active: false, submitted: "2019-01-01", holder: "C", subject: "X" },
    { active: true, submitted: "2018-01-01", holder: "OWNCO", subject: "X" },
  ]);
  const list = MFG.ingredientHolders(["X", "Y"], idx, "OWNCO");
  assert.deepEqual(MFG.depthAt(list, "2021-01-01").thin, ["X"]);
  const d = MFG.depthAt(list, "2025-01-01");
  assert.equal(d.ingredient_outside_holders_median, 2);
  assert.equal(d.ingredients_no_outside_dmf_pct, 50);
  assert.throws(() => MFG.parseRedlist("<html>no list</html>"), /no red list heading/);
});
