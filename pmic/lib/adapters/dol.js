// U.S. Department of Labor enforcement data through the DOL API v4 (Batch 6.1, plan R6), key DOL_API_KEY.
//
//   dolwhd  whd/enforcement: concluded Wage and Hour Division cases (FLSA, SCA, H-1B, FMLA, ...). Per company:
//           feed "cases"     cases with at least one violation, by month the findings period ends
//           feed "backwages" back wages found owed (USD), same months
//           events wage_violation: a case with $10,000+ back wages or civil penalties, or any H-1B violation
//   dolosha osha/inspection: inspections opened at the company's establishments.
//           feed "inspections" by month opened; events workplace_accident for accident (A) and
//           fatality/catastrophe (M) inspections.
//
// The DOL API allows a key only a few calls in a window of several minutes (about nine per dataset in the live
// check, 2026-12-11). A 429 stops the run: the companies not reached are marked failed without another call, and the
// next run (every 6 hours) starts with the first of them, so every company is read within about a day.
//
// A company is matched by its name patterns in config/workforce.json (SQL LIKE, case-sensitive), one request per
// company and dataset (patterns joined with "or"). The key rides in the query string, the DOL API's documented form;
// the collector redacts X-API-KEY from every logged or cited URL.
"use strict";

const { SchemaError, parseJson, monthlyCounts } = require("./common");

const BASE = "https://apiprod.dol.gov/v4/get";
const WHD_CITE = "https://enforcedata.dol.gov/views/data_summary.php";
const OSHA_CITE = (nr) => `https://www.osha.gov/ords/imis/establishment.inspection_detail?id=${nr}`;
const LIMIT = 10000;
const WHD_FIELDS = "case_id,legal_name,trade_nm,cty_nm,st_cd,findings_start_date,findings_end_date,case_violtn_cnt,bw_atp_amt,ee_atp_cnt,cmp_assd,h1b_violtn_cnt,h1b_bw_atp_amt,flsa_repeat_violator";
const OSHA_FIELDS = "activity_nr,estab_name,site_city,site_state,open_date,close_case_date,insp_type";
const INSP_TYPE = { A: "accident", M: "fatality or catastrophe" };
const WAGE_EVENT_USD = 10000;

const day = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const money = (n) => (n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : `$${Math.round(n).toLocaleString("en-US")}`);

function filterOf(field, patterns, dateField, since) {
  return JSON.stringify({ and: [{ or: patterns.map((value) => ({ field, operator: "like", value })) }, { field: dateField, operator: "gt", value: since }] });
}

const limited = (e) => e && (e.status === 429 || /HTTP 429/.test(String(e.message)));

// Companies in order, starting where the last run stopped (kv "cursor"); returns [ordered, save(stopAt | null)].
function rotation(ctx, ids) {
  const at = ids.indexOf(ctx.kvGet("cursor"));
  const ordered = at > 0 ? ids.slice(at).concat(ids.slice(0, at)) : ids;
  return [ordered, (id) => ctx.kvSet("cursor", id || "")];
}
const resumeError = (e, id) => Object.assign(new Error(`DOL API rate limit (HTTP 429); this run stopped, and the next one starts with ${id}`), { status: e.status || 429 });

async function query(ctx, key, jobKey, dataset, params) {
  const qs = new URLSearchParams({ ...params, limit: String(LIMIT), "X-API-KEY": key });
  const r = await ctx.get(jobKey, `${BASE}/${dataset}/json?${qs}`, { headers: { Accept: "application/json" } }, { allowStatus: [204] });
  if (r.status === 204 || !String(r.text || "").trim()) return { rows: [], sha: r.sha256 };
  const body = parseJson(r.text, `dol ${dataset}`);
  if (!Array.isArray(body.data)) throw new SchemaError(`dol ${dataset}: no data array`);
  return { rows: body.data, sha: r.sha256 };
}

// Cases with their dated findings; dates after today (a few rows carry typos such as 3021) are dropped.
function casesOf(rows, today) {
  return rows.map((x) => ({ ...x, date: day(x.findings_end_date) })).filter((x) => x.date && x.date <= today);
}

function wageEvent(c, company) {
  const bw = Number(c.bw_atp_amt) || 0;
  const cmp = Number(c.cmp_assd) || 0;
  const h1b = Number(c.h1b_violtn_cnt) || 0;
  if (bw < WAGE_EVENT_USD && cmp < WAGE_EVENT_USD && !h1b) return null;
  const where = [c.cty_nm, c.st_cd].filter(Boolean).join(", ");
  const parts = [bw ? `${money(bw)} back wages for ${Number(c.ee_atp_cnt) || 0} employee${Number(c.ee_atp_cnt) === 1 ? "" : "s"}` : null, cmp ? `${money(cmp)} civil penalties` : null, h1b ? `${h1b} H-1B violation${h1b === 1 ? "" : "s"}` : null].filter(Boolean);
  return {
    external_id: `dolwhd:${c.case_id}`, entity_id: company, event_type: "wage_violation", event_time: c.date,
    title: `Wage and Hour case: ${parts.join(", ")} (${c.legal_name}${where ? `, ${where}` : ""})`.slice(0, 300),
    severity: bw >= 1e6 || cmp >= 1e5 ? "high" : bw >= 1e5 || cmp >= 2.5e4 || h1b ? "medium" : "low",
    detail: { case_id: c.case_id, legal_name: c.legal_name, trade_name: c.trade_nm, state: c.st_cd || null, findings_start: day(c.findings_start_date), findings_end: c.date, violations: Number(c.case_violtn_cnt) || 0, back_wages_usd: bw, employees: Number(c.ee_atp_cnt) || 0, civil_penalties_usd: cmp, h1b_violations: h1b, h1b_back_wages_usd: Number(c.h1b_bw_atp_amt) || 0, repeat_violator: c.flsa_repeat_violator || null },
    source_url: WHD_CITE,
  };
}

async function collectWhd(series, ctx, key) {
  const out = { observations: [], events: [] };
  const today = ctx.now.toISOString().slice(0, 10);
  const byCompany = new Map();
  for (const s of series) (byCompany.get(s.params.company) || byCompany.set(s.params.company, []).get(s.params.company)).push(s);
  const [order, save] = rotation(ctx, [...byCompany.keys()]);
  let stop = null;
  for (const company of order) {
    const list = byCompany.get(company);
    if (stop) {
      ctx.fail(list.map((s) => s.series_id), stop);
      continue;
    }
    try {
      const since = list.map((s) => ctx.since(s)).concat(ctx.eventSince()).sort()[0];
      const { rows, sha } = await query(ctx, key, `dolwhd:${company}`, "whd/enforcement", { filter_object: filterOf("legal_name", list[0].params.whd, "findings_end_date", since), fields: WHD_FIELDS });
      const cases = casesOf(rows, today);
      for (const s of list) {
        const f = s.params.feed;
        if (f !== "cases" && f !== "backwages") throw new SchemaError(`dolwhd: unknown feed '${f}'`);
        const pairs = cases.filter((c) => (Number(c.case_violtn_cnt) || 0) > 0).map((c) => [c.date, f === "cases" ? 1 : Number(c.bw_atp_amt) || 0]);
        for (const [m, v] of monthlyCounts(pairs, ctx.since(s), ctx.now)) {
          out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: Math.round(v), source_url: WHD_CITE, raw_sha256: sha });
        }
      }
      const eventSince = ctx.eventSince();
      for (const c of cases) {
        if (c.date < eventSince) continue;
        const e = wageEvent(c, company);
        if (e) out.events.push({ ...e, raw_sha256: sha });
      }
    } catch (e) {
      if (limited(e)) {
        stop = resumeError(e, company);
        save(company);
      }
      ctx.fail(list.map((s) => s.series_id), stop || e);
    }
  }
  if (!stop) save(null);
  return out;
}

async function collectOsha(series, ctx, key) {
  const out = { observations: [], events: [] };
  const bySeries = new Map(series.map((s) => [s.params.company, s]));
  const [order, save] = rotation(ctx, [...bySeries.keys()]);
  let stop = null;
  for (const company of order) {
    const s = bySeries.get(company);
    if (stop) {
      ctx.fail([s.series_id], stop);
      continue;
    }
    try {
      if (s.params.feed !== "inspections") throw new SchemaError(`dolosha: unknown feed '${s.params.feed}'`);
      const since = [ctx.since(s), ctx.eventSince()].sort()[0];
      const { rows, sha } = await query(ctx, key, `dolosha:${s.params.company}`, "osha/inspection", { filter_object: filterOf("estab_name", s.params.osha, "open_date", since), fields: OSHA_FIELDS });
      const today = ctx.now.toISOString().slice(0, 10);
      const insp = rows.map((x) => ({ ...x, date: day(x.open_date) })).filter((x) => x.date && x.date <= today);
      for (const [m, v] of monthlyCounts(insp.map((x) => [x.date, 1]), ctx.since(s), ctx.now)) {
        out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: v, source_url: "https://www.osha.gov/ords/imis/establishment.html", raw_sha256: sha });
      }
      const eventSince = ctx.eventSince();
      for (const x of insp) {
        if (x.date < eventSince || !INSP_TYPE[x.insp_type]) continue;
        const where = [x.site_city, x.site_state].filter(Boolean).join(", ");
        out.events.push({
          external_id: `dolosha:${x.activity_nr}`, entity_id: s.params.company, event_type: "workplace_accident", event_time: x.date,
          title: `OSHA ${INSP_TYPE[x.insp_type]} inspection at ${x.estab_name}${where ? `, ${where}` : ""}`.slice(0, 300),
          severity: x.insp_type === "M" ? "high" : "medium",
          detail: { activity_nr: x.activity_nr, establishment: x.estab_name, city: x.site_city || null, state: x.site_state || null, inspection_type: INSP_TYPE[x.insp_type], opened: x.date, closed: day(x.close_case_date) },
          source_url: OSHA_CITE(x.activity_nr), raw_sha256: sha,
        });
      }
    } catch (e) {
      if (limited(e)) {
        stop = resumeError(e, company);
        save(company);
      }
      ctx.fail([s.series_id], stop || e);
    }
  }
  if (!stop) save(null);
  return out;
}

async function collect(series, ctx) {
  const key = ctx.env.DOL_API_KEY;
  const src = series[0] && series[0].source_id;
  if (!key) {
    ctx.missingKey(src, "DOL_API_KEY", series.map((s) => s.series_id));
    return { observations: [], events: [] };
  }
  return src === "dolosha" ? collectOsha(series, ctx, key) : collectWhd(series, ctx, key);
}

module.exports = { collect, casesOf, wageEvent, filterOf };
