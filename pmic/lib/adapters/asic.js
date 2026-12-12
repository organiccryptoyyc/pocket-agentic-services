// ASIC company register (Australian Securities and Investments Commission), plan Batch 8.1 (2026-12-12): the
// "Company Dataset" on data.gov.au, a monthly snapshot of every company on the register (about 3.9 million rows,
// a 80 MB zip of a 400 MB tab-separated file). No key; Creative Commons Attribution (data.gov.au, licence cc-by).
//   registrations_monthly:   companies registered in each month (Date of Registration), all companies on the file;
//   deregistrations_monthly: companies deregistered in each month (Date of Deregistration);
//   external_admin / strike_off: companies whose status is external administration (EXAD) or strike-off action in
//            progress (SOFF) at the snapshot, one value per monthly file.
// The file is read only when data.gov.au lists a new one; the summary is kept, the file is not. History is
// rebuilt from each snapshot, so a company that left the file since no longer counts in its registration month.
// Only one row per company is read (the current-name row, "Current Name Indicator" = Y). No names are stored.
"use strict";

const { SchemaError, ymd } = require("./common");
const { unzip } = require("../xlsx");

const PACKAGE = "https://data.gov.au/data/api/3/action/package_show?id=asic-companies";
const PAGE = "https://data.gov.au/data/dataset/asic-companies";
const UA = "PMIC-collector/1.0 (open-data reader)";
const COLS = ["ACN", "Status", "Date of Registration", "Date of Deregistration", "Current Name Indicator"];

const monthOf = (s) => {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(s || "").trim());
  return m ? `${m[3]}-${m[2]}-01` : null;
};

// Folds the register's lines into {registrations: {month: n}, deregistrations: {month: n}, status: {code: n}, rows}.
function summarise() {
  const reg = {};
  const dereg = {};
  const status = {};
  let idx = null;
  let rows = 0;
  return {
    line(line) {
      if (!line) return;
      const r = line.split("\t");
      if (!idx) {
        idx = {};
        r.forEach((h, i) => { idx[h.replace(/^﻿/, "").trim()] = i; });
        const missing = COLS.filter((c) => !(c in idx));
        if (missing.length) throw new SchemaError(`asic: missing column(s) ${missing.join(", ")}`);
        return;
      }
      if (r[idx["Current Name Indicator"]] !== "Y") return;
      rows += 1;
      const st = r[idx.Status] || "";
      status[st] = (status[st] || 0) + 1;
      const m = monthOf(r[idx["Date of Registration"]]);
      if (m) reg[m] = (reg[m] || 0) + 1;
      const d = monthOf(r[idx["Date of Deregistration"]]);
      if (d) dereg[d] = (dereg[d] || 0) + 1;
    },
    result() {
      if (!idx) throw new SchemaError("asic: empty file");
      if (rows < 1000) throw new SchemaError(`asic: only ${rows} companies read`);
      return { registrations: reg, deregistrations: dereg, status, rows };
    },
  };
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  const ids = series.map((s) => s.series_id);
  try {
    const p = await ctx.get("asic:package", PACKAGE, { headers: { "User-Agent": UA, Accept: "application/json" } });
    let pkg;
    try { pkg = JSON.parse(p.text).result; } catch { throw new SchemaError("asic: package_show is not JSON"); }
    const res = ((pkg && pkg.resources) || []).find((r) => /current/i.test(r.name || "") && /zip/i.test(r.format || "") && /^https:\/\/data\.gov\.au\//.test(r.url || ""));
    if (!res) throw new SchemaError("asic: no current ZIP resource");
    const fm = /company_(\d{4})(\d{2})\.zip$/i.exec(res.url);
    const snapshot = fm ? `${fm[1]}-${fm[2]}-01` : `${String(res.last_modified || ymd(ctx.now)).slice(0, 7)}-01`;
    let sum = ctx.kvGet("summary");
    if (!sum || sum.url !== res.url) {
      const r = await ctx.get("asic:zip", res.url, { headers: { "User-Agent": UA }, binary: true, bulk: true });
      const z = unzip(Buffer.from(r.text, "base64"));
      const name = z.names.find((n) => /\.csv$/i.test(n));
      if (!name) throw new SchemaError("asic: no .csv in the zip");
      const s = summarise();
      await z.eachLine(name, (l) => s.line(l));
      sum = { url: res.url, snapshot, sha256: r.sha256, read_on: ymd(ctx.now), ...s.result() };
      // Snapshot status counts accumulate, one per file.
      const hist = ctx.kvGet("status_history") || {};
      hist[snapshot] = sum.status;
      ctx.kvSet("status_history", hist);
      ctx.kvSet("summary", sum);
    }
    const hist = ctx.kvGet("status_history") || {};
    // The snapshot month itself is incomplete for registrations/deregistrations.
    for (const s of series) {
      const since = ctx.since(s);
      if (s.params.metric === "status") {
        for (const [m, st] of Object.entries(hist)) if (m >= since) out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: st[s.params.code] || 0, source_url: PAGE, raw_sha256: null });
        continue;
      }
      const counts = sum[s.params.metric];
      if (!counts) throw new SchemaError(`asic: unknown metric ${s.params.metric}`);
      for (let m = since.slice(0, 7) + "-01"; m < sum.snapshot; m = ymd(new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 1)))) {
        if (m < since) continue;
        out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: counts[m] || 0, source_url: PAGE, raw_sha256: sum.sha256 });
      }
    }
  } catch (e) {
    ctx.fail(ids, e);
  }
  return out;
}

module.exports = { collect, summarise, monthOf };
