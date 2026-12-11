// State WARN Act notices (Batch 6.1, plan R6), no key.
//
//   California EDD: one spreadsheet of the current program year (July to June), sheet "Detailed WARN Report", one row
//     per site: county, notice / processed / effective dates (Excel serials), company, layoff or closure, employees.
//     Earlier years are PDFs only, so California months before the file's first month are never emitted: the hub
//     keeps what earlier runs stored, and history builds from the first run.
//   Texas Workforce Commission: the open dataset 8w53-c4f6 on data.texas.gov (Socrata), since 2019.
//
// Feeds: state_notices / state_workers (us-ca, us-tx: params.region), company_notices / company_workers (a registry
// company: params.company, matched by params.warn, a case-insensitive regex on the employer name). A company's
// notices are one per (state, company, notice date), its sites summed; company months start at the latest first
// month across the states, so every month counts the same states.
// Events: each company notice (layoff_notice on the company), and any notice of 250+ workers on its state.
"use strict";

const crypto = require("crypto");
const { SchemaError, parseJson, monthlyCounts, monthStart } = require("./common");
const { readSheet } = require("../xlsx");

const CA_URL = "https://edd.ca.gov/siteassets/files/jobs_and_training/warn/warn_report1.xlsx";
const CA_CITE = "https://edd.ca.gov/en/jobs_and_training/Layoff_Services_WARN";
const TX_URL = "https://data.texas.gov/resource/8w53-c4f6.json";
const TX_CITE = "https://data.texas.gov/dataset/8w53-c4f6";
const STATE_EVENT_MIN = 250;

const serialDate = (n) => (typeof n === "number" && n > 20000 && n < 80000 ? new Date(Math.round((n - 25569) * 86400000)).toISOString().slice(0, 10) : null);
const isoDate = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();

// California: rows of the detailed sheet, plus the first day the file covers (from its title, "07/01/26 to ...").
function californiaOf(buf) {
  const rows = [...readSheet(buf, "Detailed WARN Report").values()];
  const head = rows.findIndex((r) => r && r.some((c) => /^company$/i.test(clean(c))));
  if (head < 0) throw new SchemaError("ca warn: no header row with Company");
  const h = rows[head].map((c) => clean(c).toLowerCase());
  const col = (re) => h.findIndex((c) => re.test(c));
  const ix = { county: col(/county/), notice: col(/^notice/), company: col(/^company/), kind: col(/layoff|closure/), workers: col(/employees/), address: col(/address/) };
  for (const [k, v] of Object.entries(ix)) if (v < 0 && k !== "address") throw new SchemaError(`ca warn: no '${k}' column`);
  const title = rows.slice(0, head).map((r) => clean(r && r[0])).join(" ");
  const m = title.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+to\b/i);
  const from = m ? `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : null;
  const out = [];
  for (const r of rows.slice(head + 1)) {
    const date = serialDate(r[ix.notice]);
    const company = clean(r[ix.company]);
    if (!date || !company) continue;
    out.push({ state: "CA", date, company, workers: Number(r[ix.workers]) || 0, county: clean(r[ix.county]).replace(/ county$/i, ""), kind: clean(r[ix.kind]), site: ix.address >= 0 ? clean(r[ix.address]) : "" });
  }
  return { from, rows: out };
}

function texasOf(list) {
  if (!Array.isArray(list)) throw new SchemaError("tx warn: not a list");
  return list.map((x) => ({
    state: "TX", date: isoDate(x.notice_date), company: clean(x.job_site_name), workers: Number(x.total_layoff_number) || 0,
    county: clean(x.county_name), kind: "", site: clean(x.city_name), layoff_date: isoDate(x.layoff_date),
  })).filter((x) => x.date && x.company);
}

// "Apple, Inc. - Cupertino" -> "Apple, Inc.": a site after a spaced dash (never the dash inside Wal-Mart or Coca-Cola).
const siteless = (name) => name.replace(/\s+[-–]\s+.*$/, "").trim() || name;

// One notice per (state, company name, notice date): California lists each site of one notice on its own row.
function noticesOf(rows) {
  const by = new Map();
  for (const r of rows) {
    const base = siteless(r.company);
    const k = `${r.state}|${base.toLowerCase()}|${r.date}`;
    const n = by.get(k) || { state: r.state, date: r.date, company: base, workers: 0, sites: [], counties: new Set(), kinds: new Set() };
    n.workers += r.workers;
    if (r.site) n.sites.push(r.site);
    if (r.county) n.counties.add(r.county);
    if (r.kind) n.kinds.add(r.kind);
    by.set(k, n);
  }
  return [...by.values()].map((n) => ({ ...n, counties: [...n.counties], kinds: [...n.kinds] }));
}

// The same notice under two names (California lists RTX and its Collins Aerospace on one notice, same day, workers and
// address) counts once: for one company, the same state, date and workers; for a state, also the same first site.
function dedupe(list, withSite) {
  const by = new Map();
  for (const n of list) {
    const k = `${n.state}|${n.date}|${n.workers}${withSite ? `|${(n.sites[0] || n.company).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12)}` : ""}`;
    const have = by.get(k);
    const names = n.names || [n.company];
    if (have) { for (const x of names) if (!have.names.includes(x)) have.names.push(x); } else by.set(k, { ...n, names: [...names] });
  }
  return [...by.values()];
}

const idOf = (n) => crypto.createHash("sha256").update(`${n.state}|${n.company.toLowerCase()}|${n.date}`).digest("hex").slice(0, 16);
const severity = (w) => (w >= 500 ? "high" : w >= 100 ? "medium" : "low");
const later = (a, b) => (a > b ? a : b);

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  try {
    const since = series.map((s) => ctx.since(s)).concat(ctx.eventSince()).sort()[0];
    const ca = await ctx.get("warn:ca", CA_URL, { binary: true });
    const caData = californiaOf(Buffer.from(ca.text || "", "base64"));
    const tx = await ctx.get("warn:tx", `${TX_URL}?$where=${encodeURIComponent(`notice_date >= '${since}T00:00:00'`)}&$order=notice_date&$limit=50000`, { headers: { Accept: "application/json" } });
    const txRows = texasOf(parseJson(tx.text, "tx warn"));
    const sha = { CA: ca.sha256, TX: tx.sha256 };
    const cite = { CA: CA_CITE, TX: TX_CITE };
    const notices = dedupe(noticesOf([...caData.rows, ...txRows]), true);
    const forCompany = (re) => dedupe(notices.filter((n) => n.names.some((x) => re.test(x))), false);
    // First month each state's data covers: California's program year (or its earliest notice), Texas everything kept.
    const firstMonth = { CA: monthStart(caData.from || caData.rows.map((r) => r.date).sort()[0] || ctx.now.toISOString().slice(0, 10)), TX: monthStart(since) };
    const companyStart = later(firstMonth.CA, firstMonth.TX);

    for (const s of series) {
      const f = s.params.feed;
      let list;
      let start;
      if (f === "state_notices" || f === "state_workers") {
        list = notices.filter((n) => n.state === s.params.region);
        start = firstMonth[s.params.region];
        if (!start) throw new SchemaError(`warn: no data for state ${s.params.region}`);
      } else if (f === "company_notices" || f === "company_workers") {
        list = forCompany(new RegExp(s.params.warn, "i"));
        start = companyStart;
      } else throw new SchemaError(`warn: unknown feed '${f}'`);
      const workers = f.endsWith("_workers");
      const from = later(ctx.since(s), start);
      for (const [m, v] of monthlyCounts(list.map((n) => [n.date, workers ? n.workers : 1]), from, ctx.now)) {
        out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: v, source_url: cite[s.params.region || "TX"], raw_sha256: sha[s.params.region || "TX"] });
      }
    }

    const eventSince = ctx.eventSince();
    const companies = [...new Map(series.filter((s) => s.params.company).map((s) => [s.params.company, s.params.warn])).entries()].map(([id, re]) => [id, new RegExp(re, "i")]);
    const states = new Set(series.filter((s) => s.params.region).map((s) => s.params.region));
    const emit = (n, entity, extId, sev) => {
      const where = [n.counties.slice(0, 3).join(", "), n.state].filter(Boolean).join(", ");
      const title = (who) => `WARN notice: ${who} to lay off ${n.workers} worker${n.workers === 1 ? "" : "s"} in ${where}${n.kinds.length ? ` (${n.kinds.join("; ")})` : ""}`.slice(0, 300);
      const detail = { state: n.state, employer: n.company, names: n.names, workers: n.workers, counties: n.counties, sites: n.sites.slice(0, 10), kinds: n.kinds, notice_date: n.date };
      out.events.push({ external_id: extId, entity_id: entity, event_type: "layoff_notice", event_time: n.date, title: title(n.company), severity: sev, detail, source_url: cite[n.state], raw_sha256: sha[n.state] });
    };
    for (const [id, re] of companies) for (const n of forCompany(re)) if (n.date >= eventSince) emit(n, id, `warn:${id}:${idOf(n)}`, severity(n.workers));
    for (const n of notices) {
      if (n.date >= eventSince && states.has(n.state) && n.workers >= STATE_EVENT_MIN) emit(n, `us-${n.state.toLowerCase()}`, `warn:${n.state}:${idOf(n)}`, n.workers >= 1000 ? "high" : "medium");
    }
  } catch (e) {
    ctx.fail(series.map((s) => s.series_id), e);
  }
  return out;
}

module.exports = { collect, californiaOf, texasOf, noticesOf };
