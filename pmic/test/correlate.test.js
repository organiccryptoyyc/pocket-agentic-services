// Batch 4.1 (2026-12-09): event correlation (lib/correlate.js): signals per domain, clusters, base rates, early warning.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dbLib = require("../lib/db");
const catalogLib = require("../lib/catalog");
const registry = require("../lib/registry");
const K = require("../lib/correlate");

const catalog = catalogLib.load();
const reg = registry.build(catalog);
const NOW = new Date("2026-12-09T12:00:00Z");

function fresh() {
  K._baseCache.clear();
  const db = dbLib.open({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "pmic-correlate-")) });
  dbLib.syncCatalog(db, catalog, "2026-01-01T00:00:00Z");
  return db;
}
let n = 0;
function event(db, entity_id, event_type, event_time, o = {}) {
  n += 1;
  db.prepare(`INSERT INTO events (source_id, external_id, entity_id, event_type, event_time, title, severity, detail_json, source_url, fetch_time, retention_class, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(o.source_id || "sec", `x${n}`, entity_id, event_type, event_time, o.title || `${event_type} ${event_time}`, o.severity || "low",
    JSON.stringify(o.detail || {}), `https://example.gov/${n}`, `${event_time}T12:00:00Z`, "event_standard", `${event_time}T12:00:00Z`);
}
function snap(db, entity_id, at, value, band, status = "ok") {
  db.prepare(`INSERT INTO entity_snapshots (entity_id, service_id, kind, as_of, content_sha256, previous_sha256, payload_json, first_seen_at, last_seen_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(entity_id, "pmic-supplier-signals", "supplier:score", at.slice(0, 10), `h${value}${at}`, null, JSON.stringify({ score: { value, band, status } }), at, at);
}
function pageviews(db, entity_id, weeks) {
  const s = db.prepare("SELECT * FROM series WHERE entity_id = ? AND metric_name = 'pageviews_weekly'").get(entity_id);
  assert.ok(s, `pageviews series for ${entity_id}`);
  for (const [t, v] of weeks) {
    db.prepare(`INSERT INTO observations (source_id, series_id, entity_id, metric_name, metric_value, unit, observation_time, period, fetch_time, source_url,
      raw_sha256, transform_version, retention_class, confidence_score, qc_flags, revision, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(s.source_id, s.series_id, entity_id, "pageviews_weekly", v, s.unit, t, null, `${t}T00:00:00Z`, `https://wikimedia.org/${t}`, null, "t1", s.retention_class, 0.9, "[]", 0, `${t}T00:00:00Z`);
  }
}

test("signals: 8-K, Form 4, FDA, awards, supplier score moves and pageview spikes each get a domain; 10-K/10-Q do not", () => {
  const db = fresh();
  event(db, "pfe", "filing_8k", "2026-11-03", { severity: "medium" });
  event(db, "pfe", "filing_10q", "2026-11-04");
  event(db, "pfe", "drug_recall", "2026-11-06", { source_id: "openfda", severity: "high" });
  event(db, "pfe", "insider_form4", "2026-11-10");
  snap(db, "pfe", "2026-10-01T00:00:00Z", 90, "low");
  snap(db, "pfe", "2026-11-08T00:00:00Z", 72, "moderate");
  snap(db, "pfe", "2026-11-20T00:00:00Z", 74, "moderate"); // 2 points: not a signal
  snap(db, "pfe", "2026-11-25T00:00:00Z", 55, "elevated", "provisional"); // provisional: skipped, and not the next baseline
  snap(db, "pfe", "2026-11-30T00:00:00Z", 75, "moderate"); // against 74: not a signal
  const weeks = [];
  for (let i = 0; i < 12; i++) weeks.push([new Date(Date.parse("2026-08-03") + i * 7 * 86400000).toISOString().slice(0, 10), 3000]);
  weeks.push(["2026-11-02", 16000]);
  pageviews(db, "pfe", weeks);
  const pts = K.points(db, reg, "pfe", "2026-10-01T00:00:00Z", NOW.toISOString(), []);
  assert.deepEqual(pts.map((p) => [p.date, p.domain, p.severity]), [
    ["2026-11-02", "public_attention", "high"],
    ["2026-11-03", "material_filing", "medium"],
    ["2026-11-06", "fda_enforcement", "high"],
    ["2026-11-08", "supplier_risk", "high"],
    ["2026-11-10", "insider_trading", "low"],
  ]);
  assert.match(pts[3].title, /90 -> 72 \(moderate\)/);
  assert.ok(pts.every((p) => p.ref), "every signal cites its row");
  db.close();
});

test("clusters: within window_days of the first signal, two or more domains, rarer pairings rank higher", () => {
  const P = (date, domain, severity = "low") => ({ date, domain, severity });
  const cs = K.cluster([P("2026-01-01", "insider_trading"), P("2026-01-02", "insider_trading"), P("2026-03-01", "material_filing"), P("2026-03-10", "fda_enforcement"), P("2026-03-20", "insider_trading")], 14);
  assert.equal(cs.length, 1, "Form 4s alone are one domain; the 03-20 Form 4 is 19 days after 03-01");
  assert.deepEqual(cs[0].domains, ["fda_enforcement", "material_filing"]);
  assert.deepEqual(K.pairsOf(["a", "b", "c"]), ["a+b", "a+c", "b+c"]);
  assert.deepEqual([K.rarityOf(0), K.rarityOf(0.19), K.rarityOf(0.5), K.rarityOf(3)], ["rare", "rare", "uncommon", "common"]);
});

test("the answer: base rates across the registry, a rare recent pairing raises the early warning, and it never claims causation", () => {
  const db = fresh();
  // 8-K with Form 4 is everywhere: common.
  const tickers = ["aapl", "msft", "nvda", "amzn", "wmt", "jpm", "bac", "xom", "jnj", "unh", "nflx", "dis", "lmt", "rtx", "gd", "ba", "noc", "hii", "mck", "cor", "hum", "bah", "saic", "caci", "lly", "pfe"];
  for (const t of tickers) {
    for (const m of ["2026-02", "2026-05", "2026-08"]) {
      event(db, t, "filing_8k", `${m}-03`);
      event(db, t, "insider_form4", `${m}-05`);
    }
  }
  // Pfizer, recent: an FDA recall (high) and an 8-K a week apart: the only such pairing in the registry, so rare.
  event(db, "pfe", "drug_recall", "2026-11-25", { source_id: "openfda", severity: "high", title: "Class I recall" });
  event(db, "pfe", "filing_8k", "2026-12-01", { severity: "medium" });
  const r = K.query(db, reg, { entity_id: "PFE" }, NOW);
  assert.equal(r.entity.entity_id, "pfe");
  assert.equal(r.window_days, 14);
  assert.equal(r.base_rates.companies, tickers.length);
  assert.match(r.interpretation, /not causation/);
  const top = r.clusters[0];
  assert.deepEqual(top.domains, ["fda_enforcement", "material_filing"]);
  assert.equal(top.rarity, "rare");
  assert.equal(top.severity, "high");
  assert.equal(top.recent, true);
  assert.match(top.statement, /not evidence that one caused the other/);
  assert.equal(top.relation, "co-occurrence");
  const common = r.clusters.find((c) => c.domains.join() === "insider_trading,material_filing");
  assert.equal(common.rarity, "common");
  assert.ok(common.pairs[0].per_company_year >= 1);
  assert.ok(top.notability > common.notability);
  assert.equal(r.summary.early_warning.level, "elevated");
  assert.match(r.summary.early_warning.reasons[0], /rare pairing with a high-severity record/);
  assert.ok(r.notes.some((x) => /No supplier score has been recorded/.test(x)));

  // A company with only common pairings: no early warning.
  const m = K.query(db, reg, { entity_id: "msft" }, NOW);
  assert.equal(m.summary.early_warning.level, "none");
  assert.ok(m.clusters.every((c) => c.rarity === "common"));
  db.close();
});

test("input checks: companies only, window_days and the span", () => {
  const db = fresh();
  const companyErr = (body, re) => assert.throws(() => K.query(db, reg, body, NOW), (e) => e.status === 400 && re.test(e.message));
  companyErr({}, /entity_id/);
  companyErr({ entity_id: "pfe", window_days: 0 }, /window_days/);
  companyErr({ entity_id: "pfe", window_days: 61 }, /window_days/);
  companyErr({ entity_id: "pfe", since: "2025-01-01" }, /at most 400 days/);
  companyErr({ entity_id: "pfe", since: "2026-12-10", until: "2026-12-01" }, /before 'until'/);
  const notCo = [...reg.records.values()].find((x) => x.entity_type !== "company");
  if (notCo) assert.throws(() => K.query(db, reg, { entity_id: notCo.entity_id }, NOW), (e) => e.code === "not_a_company");
  db.close();
});
