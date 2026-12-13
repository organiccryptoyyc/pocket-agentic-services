#!/usr/bin/env node
// Open data-quality alerts, grouped for triage: by kind, by source, and the busiest series, each with a sample.
// Read-only. On the Pi:
//   curl -s <raw URL of this file> | docker exec -i -w /app pmic-collector node -
"use strict";

const fs = require("fs");
const path = require("path");
const ROOT = fs.existsSync(path.join(__dirname, "..", "lib", "db.js")) ? path.join(__dirname, "..") : process.cwd();
const db = require(path.join(ROOT, "lib", "db")).open({ readOnly: true });

const rows = db.prepare(`SELECT kind, source_id, series_id, detail, first_seen, last_seen, count
  FROM alerts WHERE resolved_at IS NULL ORDER BY last_seen DESC`).all();
const now = Date.now();
const age = (t) => Math.round((now - Date.parse(t)) / 86400000);
const group = (key) => {
  const m = new Map();
  for (const r of rows) {
    const k = key(r);
    const g = m.get(k) || { open: 0, repeats: 0, newest_days: Infinity, oldest_days: 0, sample: null };
    g.open += 1;
    g.repeats += r.count;
    g.newest_days = Math.min(g.newest_days, age(r.last_seen));
    g.oldest_days = Math.max(g.oldest_days, age(r.first_seen));
    if (!g.sample) g.sample = `${r.series_id || r.source_id || ""}: ${String(r.detail).slice(0, 160)}`;
    m.set(k, g);
  }
  return [...m.entries()].sort((a, b) => b[1].open - a[1].open).map(([k, g]) => ({ key: k, ...g }));
};

const out = {
  schema: "pmic-alerts/1",
  as_of: new Date().toISOString(),
  open: rows.length,
  not_seen_for_7_days: rows.filter((r) => age(r.last_seen) > 7).length,
  by_kind: group((r) => r.kind),
  by_kind_and_source: group((r) => `${r.kind} / ${r.source_id || "-"}`).slice(0, 40),
  noisiest_series: rows.filter((r) => r.series_id).sort((a, b) => b.count - a.count).slice(0, 15)
    .map((r) => ({ kind: r.kind, series_id: r.series_id, repeats: r.count, last_seen_days: age(r.last_seen), detail: String(r.detail).slice(0, 160) })),
};
db.close();
process.stdout.write(JSON.stringify(out, null, 2) + "\n");
