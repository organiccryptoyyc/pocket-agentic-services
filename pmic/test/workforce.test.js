// Batch 6.1: workforce series and events per registry company (state WARN notices, DOL Wage and Hour cases, OSHA
// inspections) and state WARN totals, against the stub upstream.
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
const { redact } = require("../lib/net");
const W = require("../lib/adapters/warn");
const correlate = require("../lib/correlate");

const NOW = new Date("2026-12-10T06:00:00Z");
const catalog = catalogLib.load();
const SOURCES = ["warn", "dolwhd", "dolosha"];
const KEY = { DOL_API_KEY: "stub-dol-key" };

async function run(env = KEY, fetchImpl = makeFetch(catalog, { now: NOW })) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-b61-"));
  const db = dbLib.open({ dataDir: dir });
  const summary = await collectOnce(db, catalog, { now: NOW, dataDir: dir, env, fetchImpl, sources: SOURCES });
  return { db, dir, summary, fetchImpl };
}
let shared = null;
const once = async () => (shared = shared || (await run()));
const obs = (db, id) => db.prepare("SELECT observation_time t, metric_value v FROM observations WHERE series_id = ? ORDER BY observation_time").all(id);
const events = (db, entity, type) => db.prepare("SELECT external_id, event_time, title, severity, source_url, detail_json FROM events WHERE entity_id = ? AND event_type = ? ORDER BY event_time").all(entity, type)
  .map((e) => ({ ...e, detail: JSON.parse(e.detail_json) }));
const sum = (rows) => rows.reduce((a, r) => a + r.v, 0);

test("catalog: five workforce series per registry company and WARN totals for California and Texas only", () => {
  const has = (id) => catalog.series.some((s) => s.series_id === id);
  for (const id of ["warn:aapl:workers_monthly", "warn:wmt:notices_monthly", "dolwhd:wmt:backwages_monthly", "dolwhd:caci:cases_monthly", "dolosha:ba:inspections_monthly"]) assert.ok(has(id), id);
  assert.ok(has("warn:us-ca:notices_monthly") && has("warn:us-tx:workers_monthly"));
  assert.ok(!has("warn:us-ny:notices_monthly") && !has("warn:ca-on:notices_monthly"), "WARN totals only where a state source is read");
  const s = catalog.series.find((x) => x.series_id === "warn:us-tx:notices_monthly");
  assert.equal(s.category, "workforce");
  assert.equal(catalog.series.find((x) => x.series_id === "warn:aapl:workers_monthly").polarity, -1);
  assert.equal(catalog.series.filter((x) => x.category === "workforce" && /^(warn|dolwhd|dolosha):[a-z]+:/.test(x.series_id) && !/:us-/.test(x.series_id)).length, 26 * 5);
});

test("warn: one notice per company and date across sites; the same notice under two names counts once; hyphens kept", () => {
  const rows = [
    { state: "CA", date: "2026-11-20", company: "Apple, Inc. - Cupertino", workers: 79, county: "Santa Clara", kind: "Layoff Permanent", site: "a" },
    { state: "CA", date: "2026-11-20", company: "Apple, Inc. - Sunnyvale", workers: 28, county: "Santa Clara", kind: "Layoff Permanent", site: "b" },
    { state: "TX", date: "2026-11-02", company: "Wal-Mart Stores", workers: 5, county: "", kind: "", site: "" },
  ];
  const n = W.noticesOf(rows);
  assert.deepEqual(n.map((x) => [x.company, x.workers]), [["Apple, Inc.", 107], ["Wal-Mart Stores", 5]]);
});

test("warn: company and state months, California from its program year, events with citations", async () => {
  const { db, summary } = await once();
  const warn = summary.sources.find((s) => s.source_id === "warn");
  assert.equal(warn.failed.length, 0, JSON.stringify(warn.failed));

  const ca = obs(db, "warn:us-ca:notices_monthly");
  assert.equal(ca[0].t, "2026-07-01T00:00:00.000Z".slice(0, ca[0].t.length), "California starts at its program year (07/01/26), not before");
  const tx = obs(db, "warn:us-tx:workers_monthly");
  assert.ok(tx.length >= 24 && tx[0].t < "2025-01", "Texas keeps its history");
  // The RTX / Collins Aerospace notice is one notice for California's total.
  const caNotices = sum(ca);
  assert.equal(caNotices, 6, "Apple (two sites), RTX+Collins, Wal-Mart, Amazon Lily Spa, Acme, Small Shop -> 6 notices");

  // Company months start where every state has data (California's program year), and include Texas.
  const aapl = obs(db, "warn:aapl:workers_monthly");
  assert.ok(aapl[0].t.startsWith("2026-07"));
  assert.equal(sum(aapl), 107);
  assert.equal(sum(obs(db, "warn:wmt:notices_monthly")), 2, "Wal-Mart Associates (CA) and Walmart Inc. (TX)");
  assert.equal(sum(obs(db, "warn:amzn:notices_monthly")), 0, "'Amazon Lily Spa' is not Amazon");
  assert.equal(sum(obs(db, "warn:rtx:notices_monthly")), 1);

  const rtx = events(db, "rtx", "layoff_notice");
  assert.equal(rtx.length, 1);
  assert.deepEqual(rtx[0].detail.names.sort(), ["Collins Aerospace", "RTX"]);
  const jpm = events(db, "jpm", "layoff_notice");
  assert.equal(jpm.length, 1);
  assert.match(jpm[0].title, /JPMorgan Chase & Co\. to lay off 244 workers in Collin, TX/);
  assert.equal(jpm[0].source_url, "https://data.texas.gov/dataset/8w53-c4f6");
  assert.equal(events(db, "aapl", "layoff_notice")[0].source_url, "https://edd.ca.gov/en/jobs_and_training/Layoff_Services_WARN");
  // State events only for notices of 250+ workers.
  const stateCa = events(db, "us-ca", "layoff_notice");
  assert.deepEqual(stateCa.map((e) => e.detail.workers), [400]);
  assert.ok(events(db, "us-tx", "layoff_notice").every((e) => e.detail.workers >= 250));
});

test("dol: back wages and violation cases by month, future dates dropped, events for large cases and H-1B", async () => {
  const { db, summary } = await once();
  for (const id of ["dolwhd", "dolosha"]) {
    const s = summary.sources.find((x) => x.source_id === id);
    assert.equal(s.failed.length, 0, JSON.stringify(s.failed));
  }
  // Walmart: $250,000 + $1,200 in violation cases (the zero-violation case and the 3021 typo are left out).
  assert.equal(sum(obs(db, "dolwhd:wmt:backwages_monthly")), 251200);
  assert.equal(sum(obs(db, "dolwhd:wmt:cases_monthly")), 2);
  assert.equal(sum(obs(db, "dolwhd:aapl:cases_monthly")), 1, "'Pineapple Inc.' is not Apple");
  const wv = events(db, "wmt", "wage_violation");
  assert.deepEqual(wv.map((e) => e.external_id), ["dolwhd:9001"], "only the $10,000+ case");
  assert.match(wv[0].title, /\$250,000 back wages for 140 employees/);
  const h1b = events(db, "aapl", "wage_violation");
  assert.equal(h1b.length, 1);
  assert.equal(h1b[0].detail.h1b_violations, 1);
  assert.equal(h1b[0].severity, "medium");

  const insp = obs(db, "dolosha:wmt:inspections_monthly");
  assert.ok(sum(insp) >= 10);
  const acc = events(db, "wmt", "workplace_accident");
  assert.deepEqual(acc.map((e) => e.detail.inspection_type).sort(), ["accident", "fatality or catastrophe"]);
  assert.equal(acc.find((e) => e.detail.inspection_type === "fatality or catastrophe").severity, "high");
  assert.match(acc[0].source_url, /^https:\/\/www\.osha\.gov\/ords\/imis\/establishment\.inspection_detail\?id=17000\d\d$/);
  assert.equal(events(db, "ba", "workplace_accident").length, 1);
});

test("dol: the key never reaches the fetch log or raw store", async () => {
  const { db, dir } = await once();
  const urls = db.prepare("SELECT url FROM fetch_logs WHERE source_id IN ('dolwhd', 'dolosha')").all().map((r) => r.url);
  assert.ok(urls.length >= 52);
  assert.ok(urls.every((u) => !u.includes("stub-dol-key") && u.includes("X-API-KEY=REDACTED")));
  assert.equal(redact("https://apiprod.dol.gov/v4/get/x/json?limit=1&X-API-KEY=secret"), "https://apiprod.dol.gov/v4/get/x/json?limit=1&X-API-KEY=REDACTED");
  const raw = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? raw(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of raw(dir)) if (!f.endsWith(".db") && !f.endsWith("-wal") && !f.endsWith("-shm")) assert.ok(!fs.readFileSync(f).includes("stub-dol-key"), f);
});

test("dol: skipped without a key, no call made; a 429 stops the run without further calls", async () => {
  const none = await run({});
  for (const id of ["dolwhd", "dolosha"]) {
    const s = none.summary.sources.find((x) => x.source_id === id);
    assert.ok(s.failed.length > 0 && s.failed.every((f) => f.kind === "missing_key"), JSON.stringify(s.failed.slice(0, 2)));
  }
  assert.equal(none.fetchImpl.calls.filter((c) => /apiprod\.dol\.gov/.test(c.url || c)).length, 0);

  const base = makeFetch(catalog, { now: NOW });
  let dolCalls = 0;
  const limited = async (url, init) => {
    if (/apiprod\.dol\.gov/.test(url)) {
      dolCalls++;
      return { status: 429, ok: false, text: '{"error":"rate limited"}', contentType: "application/json" };
    }
    return base(url, init);
  };
  limited.calls = [];
  const r = await run(KEY, limited);
  const whd = r.summary.sources.find((x) => x.source_id === "dolwhd");
  assert.equal(whd.failed.length, 52, "every company's series is marked failed");
  assert.ok(dolCalls <= 2 * 2, `one call per source (and its retry), not one per company: ${dolCalls}`);
});

test("dol: after a 429 the next run starts with the first company not reached", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-b61r-"));
  const db = dbLib.open({ dataDir: dir });
  const base = makeFetch(catalog, { now: NOW });
  const seen = [];
  let budget = 3; // three companies answer, then the API rate-limits the key
  const fetchImpl = async (url, init) => {
    if (/apiprod\.dol\.gov\/v4\/get\/osha/.test(url)) {
      const f = JSON.parse(new URL(url).searchParams.get("filter_object"));
      seen.push(f.and[0].or[0].value);
      if (budget-- <= 0) return { status: 429, ok: false, text: "{}", contentType: "application/json" };
    }
    return base(url, init);
  };
  fetchImpl.calls = [];
  const first = await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: KEY, fetchImpl, sources: ["dolosha"] });
  const failed = first.sources[0].failed;
  assert.equal(failed.length, 23);
  assert.match(failed[0].message, /next one starts with/);
  const firstPatterns = seen.splice(0);
  budget = 100;
  await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: KEY, fetchImpl, sources: ["dolosha"], force: true });
  assert.equal(seen[0], firstPatterns[3], "resumes with the company the 429 stopped on");
  assert.equal(seen.length, 26);
  seen.length = 0;
  await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: KEY, fetchImpl, sources: ["dolosha"], force: true });
  assert.equal(seen[0], firstPatterns[0], "a full pass starts again from the top");
});

test("correlate: layoffs and labor enforcement are domains of their own", () => {
  assert.ok(correlate.DOMAINS.layoff && correlate.DOMAINS.labor_enforcement);
  assert.equal(correlate.EVENT_DOMAIN.layoff_notice, "layoff");
  assert.equal(correlate.EVENT_DOMAIN.wage_violation, "labor_enforcement");
  assert.equal(correlate.EVENT_DOMAIN.workplace_accident, "labor_enforcement");
});
