// Batch 8.1: UK, EU and Australia. The five hub sources (ukgov, ted, austender, eurostat, asic) against the stub
// upstream (stub-batch81.js), and their parsers on their own.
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
const UK = require("../lib/adapters/ukgov");
const TED = require("../lib/adapters/ted");
const AUS = require("../lib/adapters/austender");
const ES = require("../lib/adapters/eurostat");
const ASIC = require("../lib/adapters/asic");
const stub = require("./stub-batch81");

const NOW = new Date("2026-12-12T06:00:00Z");
const catalog = catalogLib.load();
const SOURCES = ["ukgov", "ted", "austender", "eurostat", "asic"];

const obs = (db, id) => db.prepare("SELECT observation_time t, metric_value v FROM observations WHERE series_id = ? ORDER BY observation_time").all(id);
const last = (db, id) => { const o = obs(db, id); return o.length ? o[o.length - 1] : null; };

let shared = null;
async function once() {
  if (shared) return shared;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-b81-"));
  const db = dbLib.open({ dataDir: dir });
  const fetchImpl = makeFetch(catalog, { now: NOW });
  const summary = await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: { AUSTENDER_PAGES: "1000", CF_SEARCHES: "100" }, fetchImpl, sources: SOURCES });
  return (shared = { db, dir, summary, fetchImpl });
}

test("catalog: 31 international series on six new entities, no keys", () => {
  const s = catalog.series.filter((x) => SOURCES.includes(x.source_id));
  assert.equal(s.length, 31);
  for (const e of ["uk-procurement", "eu-procurement", "au-procurement", "uk-business", "eu-business", "au-business"]) assert.ok(catalog.entities.some((x) => x.entity_id === e), e);
  for (const id of SOURCES) assert.equal(catalog.sources.find((x) => x.source_id === id).required_key, false, id);
  assert.equal(s.find((x) => x.series_id === "ukgov:company_insolvencies_ew_monthly").polarity, -1);
  assert.equal(s.find((x) => x.series_id === "asic:registrations_monthly").polarity, 1);
});

test("international: every series filled, nothing failed or rejected", async () => {
  const { db, summary } = await once();
  for (const id of SOURCES) {
    const src = summary.sources.find((x) => x.source_id === id);
    assert.deepEqual(src.failed, [], id);
    assert.equal(src.rejected, 0, id);
  }
  for (const x of catalog.series.filter((s) => SOURCES.includes(s.source_id))) assert.ok(obs(db, x.series_id).length > 0, `${x.series_id} has no observations`);
});

test("ukgov: Contracts Finder monthly counts and GBP 50M+ awards inside the event window", async () => {
  const { db } = await once();
  const aw = obs(db, "ukgov:cf_award_notices_monthly");
  assert.ok(aw.length >= 24, "two years of months on the first pass");
  assert.equal(aw[aw.length - 1].t, "2026-11-01");
  assert.ok(aw.every((o) => o.v >= 2400 && o.v < 2800));
  const ev = db.prepare("SELECT title, severity, source_url, event_time FROM events WHERE entity_id = 'uk-procurement' ORDER BY event_time DESC").all();
  assert.equal(ev.length, 3);
  assert.match(ev[1].title, /Ministry of Defence: contract award to BAE Systems plc and 1 other\(s\), GBP 1\.90B/);
  assert.equal(ev[1].severity, "high");
  assert.match(ev[0].source_url, /^https:\/\/www\.contractsfinder\.service\.gov\.uk\/Notice\/cf-0$/);
});

test("ukgov: insolvencies from the newest release's long-run CSV, not the announcement", async () => {
  const { db, fetchImpl } = await once();
  const ins = obs(db, "ukgov:company_insolvencies_ew_monthly");
  assert.ok(ins.length >= 24);
  assert.equal(ins[ins.length - 1].t, "2026-10-01");
  assert.ok(fetchImpl.calls.some((c) => c.url.endsWith("/api/content/government/statistics/company-insolvencies-october-2026")));
  assert.ok(!fetchImpl.calls.some((c) => c.url.includes("/announcements/")), "announcements are never opened");
  const rows = UK.parseInsolv(stub.insolvCsv(NOW));
  assert.equal(rows["2026-10-01"].total_ew_nsa, "[x]");
});

test("ukgov: incorporations from monthly releases; the older quarterly layout is skipped", async () => {
  const { db } = await once();
  const inc = obs(db, "ukgov:incorporations_monthly");
  assert.equal(inc.length, 9, "two releases of six months overlap by three");
  assert.equal(inc[inc.length - 1].t, "2026-10-01");
  assert.ok(last(db, "ukgov:register_size_monthly").v > 5e6, "thousands separators parsed");
  assert.ok(inc.every((o) => o.v > 60000), "All Companies rows only, not LLPs");
  assert.deepEqual(UK.parseIncorp("Date,Region,Corporate body type,Attribute,Value\n30/06/2012,UK,All companies,Incorporations,1\n"), {});
  assert.throws(() => UK.parseIncorp("a,b\n1,2\n"), /missing Attribute\/Value/);
});

test("ukgov: Contracts Finder backfill keeps within the search budget, newest months first", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-b81cf-"));
  const db = dbLib.open({ dataDir: dir });
  const fetchImpl = makeFetch(catalog, { now: NOW });
  const summary = await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: { CF_SEARCHES: "10" }, fetchImpl, sources: ["ukgov"] });
  const cf = fetchImpl.calls.filter((c) => c.url.includes("contractsfinder") && !/valueFrom/.test(c.init.body));
  assert.equal(cf.length, 10);
  const aw = obs(db, "ukgov:cf_award_notices_monthly");
  assert.equal(aw.length, 5);
  assert.equal(aw[aw.length - 1].t, "2026-11-01");
  assert.ok(summary.sources.find((x) => x.source_id === "ukgov").notes.some((n) => /search budget \(10\) reached/.test(n)));
});

test("ted: one count search per series and month; EUR 250M+ award events, other currencies skipped", async () => {
  const { db } = await once();
  const aw = obs(db, "ted:award_notices_monthly");
  assert.ok(aw.length >= 24);
  assert.ok(aw.every((o) => o.v >= 30000 && o.v < 32000));
  assert.ok(last(db, "ted:contract_notices_monthly").v >= 40000);
  assert.ok(last(db, "ted:award_notices_deu_monthly").v >= 5000);
  const ev = db.prepare("SELECT title, severity, source_url FROM events WHERE entity_id = 'eu-procurement' ORDER BY event_time DESC").all();
  assert.equal(ev.length, 3, "the SEK notice is not an event");
  assert.match(ev[0].title, /^Direction Générale de l'Armement \(FRA\): contract award to MBDA FRANCE, EUR 5\.00B \(Fourniture de systèmes\)$/);
  assert.equal(ev[0].severity, "high");
  assert.equal(ev[0].source_url, "https://ted.europa.eu/en/notice/-/detail/759000-2026");
});

test("ted: queries and multilingual fields", () => {
  assert.equal(TED.queryOf({ kind: "awards", country: "DEU" }, "2026-11-01", "2026-11-30"), "publication-date>=20261101 AND publication-date<=20261130 AND notice-type=can-standard AND buyer-country=DEU");
  assert.match(TED.queryOf({ kind: "large_awards" }, "2026-11-01", "2026-11-30"), /total-value>=100000000 AND total-value-cur=EUR$/);
  assert.match(TED.queryOf({ kind: "contract_notices" }, "2026-11-01", "2026-11-30"), /notice-type=cn-standard/);
  assert.equal(TED.pickLang({ fra: ["a"], eng: ["b"] }), "b");
  assert.equal(TED.pickLang({ nld: ["x", "y"] }), "x");
  assert.equal(TED.pickLang(null), null);
});

test("austender: days paged to the end, amendments not counted, AUD 50M+ contracts as events, no contacts kept", async () => {
  const { db } = await once();
  const n = obs(db, "austender:contract_notices_monthly");
  assert.ok(n.length >= 12, "a year of months");
  const nov = n.find((o) => o.t === "2026-11-01");
  assert.equal(nov.v, 29 * 108, "90 contracts on the first page and 18 on the second, each day; 6 November had none (HTTP 400)");
  const ev = db.prepare("SELECT title, detail_json, source_url FROM events WHERE entity_id = 'au-procurement'").all();
  assert.ok(ev.length > 10);
  assert.match(ev[0].title, /^Department of Defence: contract CN\d+0 to Leidos Australia, AUD 94M \(Training Services\)$/);
  assert.match(ev[0].source_url, /^https:\/\/api\.tenders\.gov\.au\/ocds\/findById\/CN\d+$/);
  assert.ok(!ev.some((e) => /example\.com/.test(e.detail_json)), "contact emails are never stored");
});

test("austender: a run stops at its page budget and finishes the backfill on the next run", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-b81au-"));
  const db = dbLib.open({ dataDir: dir });
  const fetchImpl = makeFetch(catalog, { now: NOW });
  const s1 = await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: { AUSTENDER_PAGES: "90" }, fetchImpl, sources: ["austender"] });
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes("api.tenders.gov.au")).length, 90);
  assert.deepEqual(obs(db, "austender:contract_notices_monthly").map((o) => o.t), ["2026-11-01"], "only the complete month");
  assert.ok(s1.sources[0].notes.some((x) => /page budget \(90\) reached/.test(x)));
  await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: { AUSTENDER_PAGES: "90" }, fetchImpl, sources: ["austender"], force: true });
  assert.ok(obs(db, "austender:contract_notices_monthly").length >= 2);
});

test("eurostat: quarterly index values from JSON-stat, gaps left out", async () => {
  const { db } = await once();
  const reg = obs(db, "eurostat:registrations_eu27_quarterly");
  assert.ok(reg.length >= 30);
  assert.ok(!reg.some((o) => o.t === "2017-10-01"), "the missing 2017-Q4 value is not filled");
  assert.equal(reg[reg.length - 1].t, "2026-07-01");
  assert.equal(ES.periodStart("2026-Q3"), "2026-07-01");
  assert.equal(ES.periodStart("2026-09"), "2026-09-01");
  assert.equal(ES.periodStart("x"), null);
  assert.throws(() => ES.timeValues({ id: ["geo", "time"], size: [2, 3], dimension: { time: { category: { index: {} } } }, value: {} }), /geo has 2 categories/);
});

test("asic: one row per company, monthly registrations, status counts; the zip is read once per file", async () => {
  const { db, fetchImpl } = await once();
  const reg = obs(db, "asic:registrations_monthly");
  assert.ok(reg.length >= 24);
  assert.equal(reg[reg.length - 1].t, "2026-11-01", "the snapshot month is left out");
  const s = ASIC.summarise();
  for (const l of stub.asicText(NOW).split("\r\n")) s.line(l);
  const r = s.result();
  assert.equal(Object.values(r.registrations).reduce((a, b) => a + b, 0), r.rows, "former-name rows are not counted");
  assert.equal(last(db, "asic:external_administration").v, r.status.EXAD);
  assert.equal(last(db, "asic:external_administration").t, "2026-12-01");
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes("data.gov.au") && c.url.endsWith(".zip")).length, 1);
  await collectOnce(db, catalog, { now: NOW, dataDir: shared.dir, env: {}, fetchImpl, sources: ["asic"], force: true });
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes("data.gov.au") && c.url.endsWith(".zip")).length, 1, "same file: not downloaded again");
  assert.equal(ASIC.monthOf("27/11/2017"), "2017-11-01");
  assert.equal(ASIC.monthOf(""), null);
});
