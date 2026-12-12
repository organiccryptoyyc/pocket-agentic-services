// Batch 6.2: distress events per registry company (Justice Department press releases, FTC documents in the Federal
// Register, CPSC recalls by recalling firm) and the distress score, against the stub upstream.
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
const DOJ = require("../lib/adapters/doj");
const FTC = require("../lib/adapters/ftc");
const V = require("../packs/lib/verticals");
const correlate = require("../lib/correlate");
const bundle = require("../packs/bundles/pmic-company-signals.json");

const NOW = new Date("2026-12-10T06:00:00Z");
const DAY = 86400000;
const catalog = catalogLib.load();
const vertical = bundle.verticals.find((v) => v.id === "distress");

let shared = null;
async function once() {
  if (shared) return shared;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-b62-"));
  const db = dbLib.open({ dataDir: dir });
  const summary = await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: {}, fetchImpl: makeFetch(catalog, { now: NOW }), sources: ["doj", "ftc", "cpsc"] });
  return (shared = { db, summary });
}
const obs = (db, id) => db.prepare("SELECT observation_time t, metric_value v FROM observations WHERE series_id = ? ORDER BY observation_time").all(id);
const events = (db, entity, type) => db.prepare("SELECT external_id, event_time, title, severity, source_url, detail_json FROM events WHERE entity_id = ? AND event_type = ? ORDER BY event_time").all(entity, type)
  .map((e) => ({ ...e, detail: JSON.parse(e.detail_json) }));
const sum = (rows) => rows.reduce((a, r) => a + r.v, 0);
const nameRe = (id) => new RegExp(catalog.distress.companies[id].name, "i");

test("catalog: four distress series per registry company", () => {
  const ids = catalog.series.filter((s) => s.category === "distress").map((s) => s.series_id);
  assert.equal(ids.length, 26 * 4);
  for (const id of ["doj:wmt:actions_monthly", "doj:ba:amounts_monthly", "ftc:xom:actions_monthly", "cpsc:amzn:recalls_monthly"]) assert.ok(ids.includes(id), id);
  const s = catalog.series.find((x) => x.series_id === "cpsc:wmt:recalls_monthly");
  assert.equal(s.params.feed, "company_recalls");
  assert.equal(s.polarity, -1);
});

test("doj: the company as subject or target counts; crimes against it, its employees and look-alike names do not", () => {
  const wmt = nameRe("wmt");
  assert.equal(DOJ.subjectOf("Walmart Agrees to Pay $50 Million for Illegally Filling Unlawful Opioid Prescriptions", wmt), "subject");
  assert.equal(DOJ.subjectOf("Department of Justice Files Nationwide Lawsuit Against Walmart Inc. for Controlled Substances Act Violations", wmt), "target");
  assert.equal(DOJ.subjectOf("Romanian National Charged with Wire Fraud in Scheme to Defraud Walmart", wmt), null);
  assert.equal(DOJ.subjectOf("Former Walmart Employee Sentenced for Gift Card Fraud", wmt), null);
  assert.equal(DOJ.subjectOf("Apple Valley Man Pleads Guilty to Possessing Fentanyl", nameRe("aapl")), null);
  assert.equal(DOJ.subjectOf("Amazon Fraud Defendant Sentenced to More than 16 Years", nameRe("amzn")), null);
  assert.equal(DOJ.subjectOf("Raytheon Companies and Nightwing Group to Pay $8.4 Million to Resolve False Claims Act Allegations", nameRe("rtx")), "subject");
  assert.equal(DOJ.subjectOf("Justice Department Requires Broad Divestitures to Resolve Challenge to UnitedHealth’s Acquisition of Amedisys", nameRe("unh")), "target");
  assert.equal(DOJ.amountOf("Raytheon Agrees to Pay Over $950 Million"), 950e6);
  assert.equal(DOJ.amountOf("Lockheed Martin Agrees to Pay $29.5M to Resolve"), 29.5e6);
  assert.equal(DOJ.amountOf("Raytheon Technologies and Subsidiary Pay $515K to Settle"), 515e3);
  assert.equal(DOJ.amountOf("Pfizer Agrees to Pay Nearly 60M to Resolve"), 60e6);
  assert.equal(DOJ.amountOf("General Dynamics Ordnance and Tactical Systems Agrees To Pay $838,125"), 838125);
  assert.equal(DOJ.amountOf("Boeing Charged with 737 Max Fraud Conspiracy and Agrees to Pay over $2.5 Billion"), 2.5e9);
  assert.equal(DOJ.dayOf("1796990400"), "2026-12-11");
});

test("doj: one action per company and day, severity from the action and amount, every release kept", async () => {
  const { db, summary } = await once();
  const s = summary.sources.find((x) => x.source_id === "doj");
  assert.equal(s.failed.length, 0, JSON.stringify(s.failed));
  const wmt = events(db, "wmt", "doj_action");
  assert.equal(wmt.length, 1, "the two copies of the settlement are one action; the fraud on Walmart and the former employee are left out");
  assert.equal(wmt[0].severity, "medium");
  assert.equal(wmt[0].detail.amount_usd, 50e6);
  assert.equal(wmt[0].detail.role, "subject");
  assert.equal(wmt[0].detail.releases.length, 2);
  assert.match(wmt[0].source_url, /^https:\/\/www\.justice\.gov\//);
  assert.equal(sum(obs(db, "doj:wmt:actions_monthly")), 1);
  assert.equal(sum(obs(db, "doj:wmt:amounts_monthly")), 50e6);
  const ba = events(db, "ba", "doj_action");
  assert.equal(ba[0].severity, "high", "a criminal charge");
  assert.equal(events(db, "aapl", "doj_action").length, 1, "the lawsuit counts; Apple Valley does not");
  assert.equal(events(db, "aapl", "doj_action")[0].detail.role, "target");
  const rtx = events(db, "rtx", "doj_action");
  assert.equal(rtx[0].severity, "low", "a $515K settlement");
  assert.equal(rtx[0].detail.amount_usd, 515e3);
  assert.equal(sum(obs(db, "doj:rtx:actions_monthly")), 1);
});

test("ftc: Federal Register documents whose title starts with the company; mentions do not count", async () => {
  const { db, summary } = await once();
  const s = summary.sources.find((x) => x.source_id === "ftc");
  assert.equal(s.failed.length, 0, JSON.stringify(s.failed));
  const xom = events(db, "xom", "ftc_action");
  assert.equal(xom.length, 1);
  assert.equal(xom[0].severity, "medium");
  assert.match(xom[0].source_url, /^https:\/\/www\.federalregister\.gov\/documents\//);
  assert.equal(sum(obs(db, "ftc:xom:actions_monthly")), 1);
  assert.equal(events(db, "amzn", "ftc_action").length, 0, "a rule that mentions Amazon is not an action against it");
  assert.ok(FTC.leads("The Boeing Company and Spirit AeroSystems Holdings, Inc.; Analysis of Proposed Agreement", nameRe("ba")));
});

test("cpsc: recalls with the company as recalling firm, not as retailer, on top of the national counts", async () => {
  const { db, summary } = await once();
  const s = summary.sources.find((x) => x.source_id === "cpsc");
  assert.equal(s.failed.length, 0, JSON.stringify(s.failed));
  const wmt = events(db, "wmt", "product_recall");
  assert.equal(wmt.length, 1, "the importer recall counts, the retailer listing does not");
  assert.match(wmt[0].title, /^CPSC recall by Walmart Inc\.: /);
  assert.equal(wmt[0].detail.recalling_firm, "Walmart Inc., of Bentonville, Arkansas");
  const amzn = events(db, "amzn", "product_recall");
  assert.equal(amzn[0].severity, "high", "a death reported");
  assert.equal(sum(obs(db, "cpsc:wmt:recalls_monthly")), 1);
  assert.ok(events(db, "us-consumer-products", "product_recall").length > 100, "national recall events unchanged");
});

const ev = (days, event_type, severity, extra = {}) => ({ source_id: "x", external_id: `${event_type}-${days}`, event_type, severity, event_time: new Date(NOW.getTime() - days * DAY).toISOString().slice(0, 10), title: `${event_type} ${days}`, source_url: "https://example.gov", detail: {}, ...extra });
const score = (list) => V.distress(vertical, list, { horizon: "365d", entity: { entity_id: "x", name: "X Corp" }, now: NOW.getTime() });

test("distress score: no counted event is calm and quiet; routine 8-Ks and other types do not count", () => {
  const r = score([ev(10, "filing_8k", "medium"), ev(10, "filing_8k", "low"), ev(5, "insider_form4", "low")]);
  assert.equal(r.score, 100);
  assert.equal(r.label, "calm");
  assert.equal(r.trend, "quiet");
  assert.deepEqual(r.drivers, []);
  assert.equal(r.timeline.length, 4);
  assert.equal(r.timeline[3].window, "270-365 days ago");
});

test("distress score: a bankruptcy 8-K with a criminal charge is distressed and escalating, with flags and citations", () => {
  const r = score([ev(5, "filing_8k", "high", { detail: { items: "1.03,9.01" } }), ev(20, "doj_action", "high", { detail: { role: "subject" } }), ev(300, "workplace_accident", "medium")]);
  assert.equal(r.label, "distressed");
  assert.ok(r.score <= 40, String(r.score));
  assert.equal(r.trend, "escalating");
  assert.ok(r.previous_score > r.score && r.change < 0);
  for (const f of ["escalating", "bankruptcy_filing", "criminal_action"]) assert.ok(r.risk_flags.includes(f), r.risk_flags.join(","));
  assert.equal(r.drivers[0].event_type, "filing_8k");
  assert.equal(r.drivers[0].points, 60);
  assert.ok(r.citations.every((c) => c.url && c.as_of));
  assert.match(r.summary, /^Distress early warning for X Corp: \d+\/100, distressed, escalating\. In the last 365 days: /);
});

test("distress score: old events weigh less and an older cluster reads as easing", () => {
  const recent = score([ev(10, "doj_action", "medium")]);
  const old = score([ev(300, "doj_action", "medium")]);
  assert.ok(recent.score < old.score, `${recent.score} < ${old.score}`);
  const easing = score([ev(200, "doj_action", "high"), ev(210, "layoff_notice", "high"), ev(220, "ftc_action", "medium"), ev(230, "doj_action", "medium")]);
  assert.equal(easing.trend, "easing");
  const one = score([ev(10, "doj_action", "medium")]);
  assert.equal(one.trend, "steady", "one $1M+ settlement alone is below the escalation floor");
});

test("correlate: Justice Department and FTC actions are a domain of their own", () => {
  assert.ok(correlate.DOMAINS.legal_enforcement);
  assert.equal(correlate.EVENT_DOMAIN.doj_action, "legal_enforcement");
  assert.equal(correlate.EVENT_DOMAIN.ftc_action, "legal_enforcement");
});

test("cpsc events_version is bumped so company recalls before the old watermark are read once (Batch 6.2)", () => {
  const src = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config", "sources.json"), "utf8")).sources
    .find((s) => s.source_id === "cpsc");
  assert.ok((src.events_version || 1) >= 2, "cpsc needs events_version >= 2 for the company recall backfill");
});
