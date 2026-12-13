#!/usr/bin/env node
// Data coverage summary (Batch C.3): what PMIC collects, how it scores it, and how many distinct answers the packs
// can give. Static counts come from config/ and packs/bundles/; live counts (observations, events, alerts) come from
// the collector's SQLite store when one is present (run it on the Pi, inside pmic-collector).
//   node bin/coverage.js            JSON to stdout
//   node bin/coverage.js --no-db    static counts only
//   On the Pi: curl -s <raw URL of this file> | docker exec -i -w /app pmic-collector node -
"use strict";

const fs = require("fs");
const path = require("path");
// Works from bin/ or piped in on stdin from the app root (docker exec -i -w /app pmic-collector node -).
const ROOT = fs.existsSync(path.join(__dirname, "..", "lib", "catalog.js")) ? path.join(__dirname, "..") : process.cwd();
const catalog = require(path.join(ROOT, "lib", "catalog"));

const HORIZONS = 4; // 7d, 30d, 90d, 365d
const BASELINE = { commit: "1b8a281^", date: "2026-12-06", series: 903, sources: 44, entities: 78, packs: 5, briefs: 67 };
// Series-level quality checks (lib/qc.js, lib/collect.js) and brief risk flags (lib/derive.js, lib/query.js).
const ALERT_KINDS = ["api_failure", "empty_response", "schema_change", "gap", "outlier", "impossible_value",
  "cross_source_mismatch", "stale", "missing_key"];
const RISK_FLAGS = ["cross_source_mismatch", "extreme_level", "high_severity_event", "high_severity_filing",
  "insufficient_history", "large_deviation", "outlier_current", "preliminary_value", "revised_by_source", "sharp_move",
  "single_source", "source_fetch_failures", "stale_data", "unusual_insider_activity", "no_data"];

function count(list, key) {
  const out = {};
  for (const x of list) out[x[key] || "?"] = (out[x[key] || "?"] || 0) + 1;
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
}

function packs() {
  const dir = path.join(ROOT, "packs", "bundles");
  const rows = [];
  if (!fs.existsSync(dir)) return rows; // the collector image has no packs/
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    const b = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    const ents = Array.isArray(b.entities) ? b.entities.length : 0;
    let answers = 0;
    const kinds = {};
    for (const v of b.verticals) {
      kinds[v.kind] = (kinds[v.kind] || 0) + 1;
      const perEntity = /^entity_|^peer_/.test(v.kind);
      const n = perEntity ? (Array.isArray(v.entities) ? v.entities.length : ents || 1) : 1;
      answers += n * HORIZONS;
    }
    const list = Array.isArray(b.dossiers) ? b.dossiers : Object.entries(b.dossiers || {}).map(([kind, d]) => ({ kind, ...d }));
    const dossiers = list.map((d) => {
      const sections = Array.isArray(d.sections) ? d.sections.length : Object.keys(d.sections || {}).length;
      return { kind: d.id || d.kind, sections, max_calls: sections + 1, section_sets: 2 ** sections - 1 };
    });
    rows.push({ service_id: b.service_id, version: b.version, briefs: b.verticals.length, brief_kinds: kinds,
      entities: ents, brief_answers: answers, dossiers });
  }
  return rows;
}

function live() {
  let db;
  try { db = require(path.join(ROOT, "lib", "db")).open({ readOnly: true }); } catch (e) { return { available: false, reason: e.message }; }
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const since = (days) => new Date(Date.now() - days * 864e5).toISOString();
  const out = {
    available: true,
    as_of: new Date().toISOString(),
    observations: one("SELECT COUNT(*) n FROM observations").n,
    observations_new: { "1d": one("SELECT COUNT(*) n FROM observations WHERE fetch_time >= ?", since(1)).n,
      "7d": one("SELECT COUNT(*) n FROM observations WHERE fetch_time >= ?", since(7)).n,
      "30d": one("SELECT COUNT(*) n FROM observations WHERE fetch_time >= ?", since(30)).n },
    series_with_data: one("SELECT COUNT(DISTINCT series_id) n FROM observations").n,
    revisions: one("SELECT COUNT(*) n FROM observation_revisions").n,
    events: one("SELECT COUNT(*) n FROM events").n,
    events_new: { "7d": one("SELECT COUNT(*) n FROM events WHERE fetch_time >= ?", since(7)).n,
      "30d": one("SELECT COUNT(*) n FROM events WHERE fetch_time >= ?", since(30)).n },
    event_types: all("SELECT event_type, COUNT(*) n FROM events GROUP BY event_type ORDER BY n DESC")
      .map((r) => [r.event_type, r.n]),
    scored_series: one("SELECT COUNT(DISTINCT series_id) n FROM scores").n,
    score_rows: one("SELECT COUNT(*) n FROM scores").n,
    alerts_open: one("SELECT COUNT(*) n FROM alerts WHERE resolved_at IS NULL").n,
    oldest_observation: one("SELECT MIN(observation_time) t FROM observations").t,
  };
  db.close();
  return out;
}

function main() {
  const c = catalog.load();
  const p = packs();
  const briefs = p.reduce((s, r) => s + r.briefs, 0);
  const kinds = {};
  for (const r of p) for (const [k, n] of Object.entries(r.brief_kinds)) kinds[k] = (kinds[k] || 0) + n;
  const dossiers = p.flatMap((r) => r.dossiers.map((d) => ({ service_id: r.service_id, ...d })));
  const noPacks = p.length === 0; // the collector image has no packs/: leave pack counts out instead of zeros
  const out = {
    schema: "pmic-coverage/1",
    generated_at: new Date().toISOString(),
    collected: {
      sources: c.sources.length, series: c.series.length, entities: c.entities.length,
      series_by_frequency: count(c.series, "frequency"), series_by_category: count(c.series, "category"),
      series_by_source: count(c.series, "source_id"),
    },
    since_baseline: { baseline: BASELINE, new_sources: c.sources.length - BASELINE.sources,
      new_series: c.series.length - BASELINE.series, new_briefs: noPacks ? null : briefs - BASELINE.briefs,
      new_packs: noPacks ? null : p.length - BASELINE.packs },
    scoring: {
      series_scores: c.series.length, series_score_answers: c.series.length * HORIZONS,
      brief_methods: kinds, briefs, packs: p.length,
      alert_checks: ALERT_KINDS.length, risk_flags: RISK_FLAGS.length,
      dossier_kinds: dossiers.length, dossier_sections: dossiers.reduce((s, d) => s + d.sections, 0),
    },
    combinations: {
      brief_answers: p.reduce((s, r) => s + r.brief_answers, 0),
      series_answers: c.series.length * HORIZONS,
      dossier_section_sets_per_subject: dossiers.map((d) => [d.kind, d.section_sets]),
    },
    packs: noPacks ? "not in this image; run from a source checkout for pack counts" : p,
    live: process.argv.includes("--no-db") ? { available: false, reason: "--no-db" } : live(),
  };
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}

main();
