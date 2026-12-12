// UK government open data (plan Batch 8.1, 2026-12-12). No key; Open Government Licence v3.0 (commercial reuse
// allowed with attribution: "Contains public sector information licensed under the Open Government Licence v3.0").
//   cf:      Contracts Finder (Crown Commercial Service) search API: award notices and opportunity notices published
//            per month (hitCount of one search each; no paging). A month is final 60 days after it ends and is not
//            searched again. The service answers a search in about 6 seconds, so a run makes at most CF_SEARCHES
//            count searches (default 40) and the first backfill spreads over two runs. Award notices of GBP 50M or
//            more since the event window are events on uk-procurement (one more search).
//   insolv:  the Insolvency Service's monthly company insolvency statistics: the long-run CSV attached to the
//            newest "Company insolvencies, <month>" release (found through the GOV.UK search and content APIs).
//   incorp:  Companies House's "Incorporated companies in the UK" quarterly releases (CSV, six months each):
//            incorporations, companies struck off and register size per month, UK total; the newest release
//            wins where two cover a month. Releases before mid-2026 use an older quarterly layout and are skipped,
//            so this history starts in April 2026.
"use strict";

const { SchemaError, completeMonths, ymd, csvObjects } = require("./common");

const UA = "PMIC-collector/1.0 (open-data reader)";
const CF_SEARCH = "https://www.contractsfinder.service.gov.uk/api/rest/2/search_notices/json";
const CF_PAGE = "https://www.contractsfinder.service.gov.uk/Search";
const CF_NOTICE = (id) => `https://www.contractsfinder.service.gov.uk/Notice/${id}`;
const GOVUK_SEARCH = "https://www.gov.uk/api/search.json";
const GOVUK_CONTENT = "https://www.gov.uk/api/content";
const INSOLV_PAGE = "https://www.gov.uk/government/collections/company-insolvency-statistics-releases";
const INCORP_PAGE = "https://www.gov.uk/government/collections/incorporated-companies-in-the-uk";
const EVENT_MIN_GBP = 50e6;
const FINAL_AFTER_DAYS = 60;
const INCORP_RELEASES = 8;
const CF_SEARCHES = 40;
const DAY = 86400000;
const money = (gbp) => (gbp >= 1e9 ? `GBP ${(gbp / 1e9).toFixed(2)}B` : `GBP ${Math.round(gbp / 1e6)}M`);
const severityOf = (gbp) => (gbp >= 1e9 ? "high" : gbp >= 250e6 ? "medium" : "low");
const lastDay = (m) => ymd(new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)));
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

const cfBody = (statuses, from, to, extra = {}, size = 1) => JSON.stringify({ searchCriteria: { statuses, publishedFrom: from, publishedTo: to, ...extra }, size });
const STATUS = { awards: ["Awarded"], opportunities: ["Open", "Closed", "Withdrawn"] };

async function cfSearch(ctx, key, body) {
  const r = await ctx.get(key, CF_SEARCH, { method: "POST", headers: { "User-Agent": UA, "Content-Type": "application/json", Accept: "application/json" }, body });
  let d;
  try { d = JSON.parse(r.text); } catch { throw new SchemaError("contracts finder: answer is not JSON"); }
  if (!d || typeof d.hitCount !== "number" || !Array.isArray(d.noticeList)) throw new SchemaError("contracts finder: no hitCount/noticeList");
  return { d, sha: r.sha256 };
}

function cfEvent(item, sha) {
  const gbp = Number(item.awardedValue) || Number(item.valueHigh) || 0;
  const buyer = String(item.organisationName || "").trim() || "a UK public body";
  const supplier = String(item.awardedSupplier || "").split(",").map((s) => s.trim()).filter(Boolean);
  const who = supplier.length ? `${supplier[0]}${supplier.length > 1 ? ` and ${supplier.length - 1} other(s)` : ""}` : "an undisclosed supplier";
  return {
    external_id: `ukgov:cf:${item.id}`,
    entity_id: "uk-procurement",
    event_type: "contract_award",
    event_time: String(item.publishedDate).slice(0, 10),
    title: `${buyer}: contract award to ${who}, ${money(gbp)} (${String(item.title || "").trim()})`.slice(0, 300),
    severity: severityOf(gbp),
    detail: { notice_id: item.id, notice_identifier: item.noticeIdentifier || null, title: item.title || null, buyer: item.organisationName || null, suppliers: supplier.slice(0, 10), awarded_value_gbp: gbp, awarded_date: item.awardedDate ? String(item.awardedDate).slice(0, 10) : null, cpv: item.cpvDescription || null },
    source_url: CF_NOTICE(item.id),
    raw_sha256: sha,
  };
}

// The newest GOV.UK statistics release whose title starts with `prefix`, with its attachments.
async function latestRelease(ctx, key, q, prefix, count = 10) {
  const url = `${GOVUK_SEARCH}?q=${encodeURIComponent(`"${q}"`)}&count=${count}&order=-public_timestamp&fields=title,link,public_timestamp`;
  const r = await ctx.get(`${key}:search`, url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  let d;
  try { d = JSON.parse(r.text); } catch { throw new SchemaError(`${key}: GOV.UK search is not JSON`); }
  const hits = (d.results || []).filter((x) => typeof x.title === "string" && x.title.startsWith(prefix) && typeof x.link === "string" && x.link.startsWith("/government/statistics/") && !x.link.startsWith("/government/statistics/announcements/"));
  if (!hits.length) throw new SchemaError(`${key}: no "${prefix}" release found`);
  return hits;
}

async function attachments(ctx, key, link) {
  const r = await ctx.get(`${key}:content:${link}`, `${GOVUK_CONTENT}${link}`, { headers: { "User-Agent": UA, Accept: "application/json" } });
  let d;
  try { d = JSON.parse(r.text); } catch { throw new SchemaError(`${key}: GOV.UK content is not JSON`); }
  return ((d.details && d.details.attachments) || []).filter((a) => typeof a.url === "string");
}

// Insolvency Service long-run CSV: period (YYYY-MM), seasonally adjusted counts for England and Wales.
function parseInsolv(text) {
  const rows = csvObjects(text.replace(/^﻿/, ""));
  if (!rows.length || !("period" in rows[0]) || !("total_ew_sa" in rows[0])) throw new SchemaError("insolvency csv: no period/total_ew_sa columns");
  const out = {};
  for (const r of rows) {
    if (!/^\d{4}-\d{2}$/.test(r.period || "")) continue;
    out[`${r.period}-01`] = r;
  }
  if (Object.keys(out).length < 24) throw new SchemaError("insolvency csv: fewer than 24 months");
  return out;
}

// Companies House incorporations CSV: Geography, Period (Sep-26), Attribute, Route, Value; UK rows.
function parseIncorp(text) {
  const rows = csvObjects(text.replace(/^﻿/, ""));
  if (!rows.length || !("Attribute" in rows[0]) || !("Value" in rows[0])) throw new SchemaError("incorporations csv: missing Attribute/Value");
  if (!("Period" in rows[0])) return {}; // the older quarterly layout (Date, Region, ...): not monthly
  const out = {};
  for (const r of rows) {
    if (r.Geography !== "UK" || ("Corporate Bodies" in r && r["Corporate Bodies"] !== "All Companies")) continue;
    const m = /^([A-Za-z]{3})-(\d{2})$/.exec(r.Period || "");
    if (!m || !MONTHS[m[1].toLowerCase()]) continue;
    const month = `20${m[2]}-${String(MONTHS[m[1].toLowerCase()]).padStart(2, "0")}-01`;
    const key = r.Attribute === "Incorporations" && r.Route === "Total" ? "incorporations"
      : r.Attribute === "Struck off" && r.Route === "Total" ? "struck_off"
        : r.Attribute === "Total register size at end of month" ? "register_size" : null;
    const v = Number(String(r.Value).replace(/,/g, ""));
    if (!key || !Number.isFinite(v)) continue;
    (out[month] || (out[month] = {}))[key] = v;
  }
  return out;
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  const feed = (f) => series.filter((s) => s.params.feed === f);
  const today = ymd(ctx.now);
  const push = (s, m, value, url, sha) => {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return;
    out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: Number(value), source_url: url, raw_sha256: sha || null });
  };

  // Contracts Finder
  const cf = feed("cf");
  if (cf.length) {
    const since = cf.map((x) => ctx.since(x)).sort()[0];
    const months = completeMonths(since, ctx.now);
    const cache = ctx.kvGet("cf_months") || {};
    const budget = Math.max(2, Number(ctx.env.CF_SEARCHES) || CF_SEARCHES);
    let used = 0;
    try {
      // Newest months first, so the recent ones are there after the first run.
      for (const m of months.slice().reverse()) {
        const c = cache[m];
        if (c && c.final) continue;
        if (used + 2 > budget) { ctx.notes.push(`ukgov: Contracts Finder search budget (${budget}) reached; older months are read next run`); break; }
        const to = lastDay(m);
        const row = {};
        for (const kind of ["awards", "opportunities"]) {
          row[kind] = (await cfSearch(ctx, `ukgov:cf:${kind}:${m}`, cfBody(STATUS[kind], m, to))).d.hitCount;
          used += 1;
        }
        cache[m] = { ...row, final: ctx.now.getTime() >= Date.parse(`${to}T00:00:00Z`) + FINAL_AFTER_DAYS * DAY, read_on: today };
        ctx.kvSet("cf_months", cache);
      }
    } catch (e) {
      ctx.fail(cf.map((x) => x.series_id), e);
    }
    for (const x of cf) for (const m of months) if (cache[m] && cache[m][x.params.kind] !== undefined) push(x, m, cache[m][x.params.kind], CF_PAGE, null);
    // Events: award notices of GBP 50M or more published since the event window. The value filter loosens the
    // date filter, so dates are checked here.
    try {
      const floor = ctx.eventSince();
      const { d, sha } = await cfSearch(ctx, "ukgov:cf:events", cfBody(STATUS.awards, floor, today, { valueFrom: EVENT_MIN_GBP }, 50));
      for (const n of d.noticeList) {
        const it = n.item || {};
        const pub = String(it.publishedDate || "").slice(0, 10);
        const gbp = Number(it.awardedValue) || Number(it.valueHigh) || 0;
        if (!it.id || !/^\d{4}-\d{2}-\d{2}$/.test(pub) || pub < floor || gbp < EVENT_MIN_GBP) continue;
        out.events.push(cfEvent(it, sha));
      }
    } catch (e) {
      ctx.notes.push(`ukgov: Contracts Finder events: ${String(e.message).slice(0, 160)}`);
    }
  }

  // Insolvency Service
  const ins = feed("insolv");
  if (ins.length) {
    try {
      const [rel] = await latestRelease(ctx, "ukgov:insolv", "Company insolvencies", "Company insolvencies, ");
      const att = (await attachments(ctx, "ukgov:insolv", rel.link)).find((a) => /long.?run/i.test(`${a.title || ""} ${a.url}`) && !/metadata/i.test(`${a.title || ""} ${a.url}`) && /\.csv$/i.test(a.url));
      if (!att) throw new SchemaError("insolvency: no long-run CSV in the newest release");
      const r = await ctx.get("ukgov:insolv:csv", att.url, { headers: { "User-Agent": UA, Accept: "text/csv" } });
      const rows = parseInsolv(r.text);
      for (const s of ins) {
        const since = ctx.since(s);
        for (const [m, row] of Object.entries(rows)) if (m >= since) push(s, m, row[s.params.column] === "" ? null : row[s.params.column], `https://www.gov.uk${rel.link}`, r.sha256);
      }
    } catch (e) {
      ctx.fail(ins.map((s) => s.series_id), e);
    }
  }

  // Companies House incorporations
  const inc = feed("incorp");
  if (inc.length) {
    try {
      const rels = (await latestRelease(ctx, "ukgov:incorp", "Incorporated companies in the UK", "Incorporated companies in the UK ", 20)).slice(0, INCORP_RELEASES);
      const merged = {};
      let newest = null;
      // Oldest first, so the newest release's figures win.
      for (const rel of rels.slice().reverse()) {
        const att = (await attachments(ctx, "ukgov:incorp", rel.link)).find((a) => /\.csv$/i.test(a.url));
        if (!att) continue;
        const r = await ctx.get(`ukgov:incorp:csv:${rel.link}`, att.url, { headers: { "User-Agent": UA, Accept: "text/csv" } });
        const months = parseIncorp(r.text);
        for (const [m, v] of Object.entries(months)) merged[m] = { ...(merged[m] || {}), ...v, sha: r.sha256, link: rel.link };
        if (Object.keys(months).length) newest = rel;
      }
      if (!newest) throw new SchemaError("incorporations: no release had a monthly CSV");
      for (const s of inc) {
        const since = ctx.since(s);
        for (const [m, v] of Object.entries(merged)) if (m >= since) push(s, m, v[s.params.metric], `https://www.gov.uk${v.link}`, v.sha);
      }
    } catch (e) {
      ctx.fail(inc.map((s) => s.series_id), e);
    }
  }
  return out;
}

module.exports = { collect, parseInsolv, parseIncorp, cfEvent, INSOLV_PAGE, INCORP_PAGE };
