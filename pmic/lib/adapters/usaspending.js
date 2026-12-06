// USAspending.gov API v2. Total award obligations by month from spending_over_time (one POST for
// the whole window; months come back as fiscal year + fiscal month, October = 1), and obligations
// by awarding agency from spending_by_category, one POST per month. Agency months already read are
// kept; the latest four are re-read, since agencies (Defense especially) report late.
// Large actions (plan Batch 2.1, 2026-12-06): per month, the contract actions of $25M or more and the grant
// actions of $100M or more (new awards and modifications), from spending_by_transaction sorted by amount and
// paged until the amounts fall below the threshold. Monthly count and value series, and one event per action
// (recipient, UEI, agency, award link) for the procurement entity. Months read are kept; the latest four are
// re-read (late reporting). Grants are reported about two months late, so months after the last one with any
// grant action are left out rather than counted as zero.
"use strict";

const { SchemaError, parseJson, pad, ymd, completeMonths, addMonths } = require("./common");

const BASE = "https://api.usaspending.gov/api/v2";
const REFRESH_MONTHS = 4;
const LARGE = {
  contracts: { codes: ["A", "B", "C", "D"], min: 25e6, award: "contract_award", mod: "contract_modification" },
  grants: { codes: ["02", "03", "04", "05"], min: 100e6, award: "grant_award", mod: "grant_modification" },
};
const MAX_PAGES = 10;
const TX_FIELDS = ["Award ID", "Mod", "Recipient Name", "Recipient UEI", "Action Date", "Transaction Amount", "Awarding Agency", "Transaction Description", "generated_internal_id"];
const severityOf = (usd) => (usd >= 1e9 ? "high" : usd >= 250e6 ? "medium" : "low");
const millions = (usd) => (usd >= 1e9 ? `$${(usd / 1e9).toFixed(2)}B` : `$${Math.round(usd / 1e6)}M`);

// Fiscal year 2026, fiscal month 1 -> 2025-10-01.
function fiscalToMonth(fy, fm) {
  const f = Number(fy);
  const m = Number(fm);
  if (!Number.isInteger(f) || !(m >= 1 && m <= 12)) return null;
  const cal = ((m + 8) % 12) + 1;
  return `${cal >= 10 ? f - 1 : f}-${pad(cal)}-01`;
}

function lastDay(m) {
  return new Date(Date.parse(`${addMonths(m, 1)}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
}

const post = (body) => ({ method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) });

// One month of large actions: [{award_id, mod, recipient, uei, date, amount, agency, description, award_key}].
async function largeMonth(ctx, kind, m) {
  const cfg = LARGE[kind];
  const actions = [];
  let sha = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await ctx.get(`usaspending:large:${kind}:${m}:${page}`, `${BASE}/search/spending_by_transaction/`, post({
      filters: { award_type_codes: cfg.codes, time_period: [{ start_date: m, end_date: lastDay(m) }] },
      fields: TX_FIELDS, sort: "Transaction Amount", order: "desc", limit: 100, page,
    }));
    sha = r.sha256;
    const body = parseJson(r.text, `usaspending transactions ${kind} ${m}`);
    if (!Array.isArray(body.results)) throw new SchemaError(`usaspending spending_by_transaction: ${body.detail || "no results array"}`);
    let below = false;
    for (const x of body.results) {
      const amount = Number(x["Transaction Amount"]);
      if (!Number.isFinite(amount) || amount < cfg.min) { below = true; continue; }
      actions.push({
        award_id: String(x["Award ID"] || ""), mod: String(x.Mod ?? ""), recipient: String(x["Recipient Name"] || "").trim(), uei: x["Recipient UEI"] || null,
        date: String(x["Action Date"] || m).slice(0, 10), amount: Math.round(amount * 100) / 100, agency: String(x["Awarding Agency"] || "").trim(),
        description: String(x["Transaction Description"] || "").replace(/\s+/g, " ").trim().slice(0, 300), award_key: x.generated_internal_id || null,
      });
    }
    if (below || !(body.page_metadata && body.page_metadata.hasNext)) break;
  }
  return { actions, sha };
}

function largeEvent(kind, a, sha) {
  const cfg = LARGE[kind];
  const isNew = a.mod === "0" || a.mod === "" || a.mod === "00";
  const what = isNew ? "new award" : `modification ${a.mod}`;
  return {
    external_id: `usaspending:${a.award_key || a.award_id}:${a.mod}:${a.date}`,
    entity_id: "us-procurement",
    event_type: isNew ? cfg.award : cfg.mod,
    event_time: a.date,
    title: `${a.agency}: ${what} to ${a.recipient}, ${millions(a.amount)}${a.description ? ` (${a.description})` : ""}`.slice(0, 300),
    severity: severityOf(a.amount),
    detail: { kind, award_id: a.award_id, modification: a.mod, recipient: a.recipient, recipient_uei: a.uei, amount_usd: a.amount, awarding_agency: a.agency, description: a.description },
    source_url: a.award_key ? `https://www.usaspending.gov/award/${a.award_key}` : "https://www.usaspending.gov/search",
    raw_sha256: sha,
  };
}

async function collectLarge(series, ctx, out) {
  for (const kind of Object.keys(LARGE)) {
    const mine = series.filter((s) => s.params.feed === "large_actions" && s.params.kind === kind);
    if (!mine.length) continue;
    try {
      const months = completeMonths(mine.map((s) => ctx.since(s)).sort()[0], ctx.now);
      const cache = ctx.kvGet(`large_${kind}`) || {};
      const refresh = new Set(months.slice(-REFRESH_MONTHS));
      const evSince = ctx.eventSince();
      const shas = {};
      for (const m of months) {
        if (cache[m] && !refresh.has(m)) continue;
        const { actions, sha } = await largeMonth(ctx, kind, m);
        cache[m] = { count: actions.length, value: Math.round(actions.reduce((a, x) => a + x.amount, 0)) };
        shas[m] = sha;
        for (const a of actions) if (a.date >= evSince) out.events.push(largeEvent(kind, a, sha));
        ctx.kvSet(`large_${kind}`, cache);
      }
      for (const k of Object.keys(cache)) if (!months.includes(k)) delete cache[k];
      ctx.kvSet(`large_${kind}`, cache);
      // Grants: the trailing months with nothing reported yet are left out, not zero.
      let last = months.length - 1;
      if (kind === "grants") while (last >= 0 && (!cache[months[last]] || cache[months[last]].count === 0)) last--;
      for (const s of mine) {
        for (const m of months.slice(0, last + 1)) {
          if (!cache[m]) continue;
          out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: cache[m][s.params.field], source_url: "https://www.usaspending.gov/search", raw_sha256: shas[m] || null });
        }
      }
    } catch (e) {
      ctx.fail(mine.map((s) => s.series_id), e);
    }
  }
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  await collectLarge(series, ctx, out);
  const total = series.find((s) => s.params.feed === "total");
  const agencies = series.filter((s) => s.params.feed === "agency");
  const cite = "https://www.usaspending.gov/search";

  if (total) {
    try {
      const since = ctx.since(total);
      const months = new Set(completeMonths(since, ctx.now));
      const r = await ctx.get("usaspending:over_time", `${BASE}/search/spending_over_time/`, post({ group: "month", filters: { time_period: [{ start_date: since, end_date: ymd(ctx.now) }] } }));
      const body = parseJson(r.text, "usaspending spending_over_time");
      if (!Array.isArray(body.results)) throw new SchemaError(`usaspending spending_over_time: ${body.detail || "no results array"}`);
      for (const x of body.results) {
        const m = x.time_period && fiscalToMonth(x.time_period.fiscal_year, x.time_period.month);
        const v = Number(x.aggregated_amount);
        if (!m || !months.has(m) || !Number.isFinite(v)) continue;
        out.observations.push({ series_id: total.series_id, observation_time: m, period: m.slice(0, 7), value: Math.round(v), source_url: cite, raw_sha256: r.sha256 });
      }
    } catch (e) {
      ctx.fail([total.series_id], e);
    }
  }

  if (agencies.length) {
    try {
      const months = completeMonths(agencies.map((s) => ctx.since(s)).sort()[0], ctx.now);
      const cache = ctx.kvGet("agency_months") || {};
      const refresh = new Set(months.slice(-REFRESH_MONTHS));
      let sha = null;
      for (const m of months) {
        if (cache[m] && !refresh.has(m)) continue;
        const r = await ctx.get(`usaspending:agencies:${m}`, `${BASE}/search/spending_by_category/awarding_agency/`, post({ filters: { time_period: [{ start_date: m, end_date: lastDay(m) }] }, limit: 50, page: 1 }));
        const body = parseJson(r.text, `usaspending agencies ${m}`);
        if (!Array.isArray(body.results)) throw new SchemaError(`usaspending spending_by_category: ${body.detail || "no results array"}`);
        cache[m] = Object.fromEntries(body.results.filter((x) => x && x.name).map((x) => [x.name, Math.round(Number(x.amount) || 0)]));
        sha = r.sha256;
        ctx.kvSet("agency_months", cache);
      }
      for (const k of Object.keys(cache)) if (!months.includes(k)) delete cache[k];
      ctx.kvSet("agency_months", cache);
      for (const s of agencies) {
        const want = s.params.agency.toLowerCase();
        if (!months.some((m) => cache[m] && Object.keys(cache[m]).some((k) => k.toLowerCase() === want))) {
          ctx.fail([s.series_id], new SchemaError(`usaspending: agency '${s.params.agency}' not among the top 50 awarding agencies`), { kind: "empty_response" });
          continue;
        }
        for (const m of months) {
          if (!cache[m]) continue;
          const hit = Object.entries(cache[m]).find(([k]) => k.toLowerCase() === want);
          out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: hit ? hit[1] : 0, source_url: cite, raw_sha256: sha });
        }
      }
    } catch (e) {
      ctx.fail(agencies.map((s) => s.series_id), e);
    }
  }
  return out;
}

module.exports = { collect, fiscalToMonth, largeEvent, LARGE };
