// SAM.gov Get Opportunities Public API v2 (plan Batch 2.1, 2026-12-06). Needs SAM_API_KEY, a free public key
// from a SAM.gov account; without it every sam series is skipped as missing_key. A key without a federal role
// allows about 10 requests a day, so each run spends at most SAM_DAILY_CALLS (default 10) and keeps a per-day
// count, in this order:
//   1. award notices posted since the last run (at most 30 days back, 1,000 a page): those of $25M or more
//      become award_notice events for us-procurement (awardee, UEI, department, link);
//   2. monthly counts (totalRecords of a one-row search) by notice type: solicitations (o) and combined
//      synopsis/solicitations (k), award notices (a). A month is read again until it has been read 5 days after
//      it ended; then it is final. Older months are backfilled newest first, a few a day.
// Only the public API: no scraping. Point-of-contact names, emails and phones are never stored, and the key is
// redacted from every logged URL (lib/net.js).
"use strict";

const { SchemaError, parseJson, completeMonths, addMonths, ymd } = require("./common");

const BASE = "https://api.sam.gov/opportunities/v2/search";
const AWARD_MIN = 25e6;
const AWARD_LOOKBACK_DAYS = 30;
const FINAL_AFTER_DAYS = 5;
const DAY = 86400000;
const severityOf = (usd) => (usd >= 1e9 ? "high" : usd >= 250e6 ? "medium" : "low");
const money = (usd) => (usd >= 1e9 ? `$${(usd / 1e9).toFixed(2)}B` : `$${Math.round(usd / 1e6)}M`);
// SAM wants MM/dd/yyyy.
const samDate = (iso) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;
const lastDay = (m) => new Date(Date.parse(`${addMonths(m, 1)}T00:00:00Z`) - DAY).toISOString().slice(0, 10);

class BudgetSpent extends Error {}

function awardEvent(o, sha) {
  const a = o.award || {};
  const who = (a.awardee && a.awardee.name) || "an undisclosed awardee";
  const amount = Number(a.amount);
  const dept = String(o.fullParentPathName || o.department || "").split(".")[0].trim() || "Federal agency";
  const posted = String(o.postedDate || "").slice(0, 10);
  return {
    external_id: `sam:${o.noticeId}`,
    entity_id: "us-procurement",
    event_type: "award_notice",
    event_time: posted,
    title: `${dept}: award notice to ${who}, ${money(amount)} (${String(o.title || "").trim()})`.slice(0, 300),
    severity: severityOf(amount),
    detail: {
      notice_id: o.noticeId, solicitation_number: o.solicitationNumber || null, title: o.title || null, department_path: o.fullParentPathName || null,
      naics: o.naicsCode || null, award_number: a.number || null, award_date: a.date || null, amount_usd: amount,
      awardee: (a.awardee && a.awardee.name) || null, awardee_uei: (a.awardee && a.awardee.ueiSAM) || null,
    },
    source_url: o.uiLink && /^https:\/\/sam\.gov\//.test(o.uiLink) ? o.uiLink : `https://sam.gov/opp/${o.noticeId}/view`,
    raw_sha256: sha,
  };
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  const key = ctx.env.SAM_API_KEY;
  if (!key) {
    ctx.missingKey("sam", "SAM_API_KEY", series.map((s) => s.series_id));
    return out;
  }
  const budget = Math.max(1, Number(ctx.env.SAM_DAILY_CALLS) || 10);
  const today = ymd(ctx.now);
  const used = ctx.kvGet("calls") || {};
  for (const d of Object.keys(used)) if (d !== today) delete used[d];
  const call = async (jobKey, params) => {
    if ((used[today] || 0) >= budget) throw new BudgetSpent();
    used[today] = (used[today] || 0) + 1;
    ctx.kvSet("calls", used);
    const q = new URLSearchParams({ api_key: key, ...params });
    const r = await ctx.get(jobKey, `${BASE}?${q}`, { headers: { Accept: "application/json" } });
    const body = parseJson(r.text, `sam ${jobKey}`);
    if (typeof body.totalRecords !== "number") throw new SchemaError(`sam ${jobKey}: no totalRecords (${String(body.error || body.message || "").slice(0, 120)})`);
    return { body, sha: r.sha256 };
  };
  const stopped = (e) => {
    if (e instanceof BudgetSpent) return true;
    if (e && (e.status === 429 || /exceeded|throttl/i.test(e.message || ""))) {
      ctx.note("sam", "the SAM.gov daily request limit was reached; the rest waits for tomorrow");
      return true;
    }
    return false;
  };

  // 1. Award notices since the last run.
  try {
    const floor = ymd(new Date(ctx.now.getTime() - AWARD_LOOKBACK_DAYS * DAY));
    const last = ctx.kvGet("awards_through");
    const from = last && last > floor ? last : floor;
    let offset = 0;
    for (;;) {
      const { body, sha } = await call(`sam:awards:${from}:${offset}`, { postedFrom: samDate(from), postedTo: samDate(today), ptype: "a", limit: "1000", offset: String(offset) });
      const list = Array.isArray(body.opportunitiesData) ? body.opportunitiesData : [];
      for (const o of list) {
        const amount = Number(o.award && o.award.amount);
        if (o.noticeId && Number.isFinite(amount) && amount >= AWARD_MIN && o.postedDate) out.events.push(awardEvent(o, sha));
      }
      offset += list.length;
      if (!list.length || offset >= body.totalRecords) break;
    }
    ctx.kvSet("awards_through", today);
  } catch (e) {
    if (!stopped(e)) ctx.fail([], e);
  }

  // 2. Monthly counts by notice type.
  const counts = series.filter((s) => s.params.feed === "count");
  if (counts.length) {
    const months = completeMonths(counts.map((s) => ctx.since(s)).sort()[0], ctx.now);
    const types = [...new Set(counts.flatMap((s) => s.params.ptypes))];
    const cache = ctx.kvGet("months") || {};
    for (const k of Object.keys(cache)) if (!months.includes(k)) delete cache[k];
    const finalAt = (m) => ymd(new Date(Date.parse(`${lastDay(m)}T00:00:00Z`) + FINAL_AFTER_DAYS * DAY));
    // Months not yet final first (newest first), then the backfill, newest first.
    const todo = [...months].reverse().filter((m) => !cache[m] || !cache[m].final);
    try {
      for (const m of todo) {
        const row = cache[m] || { counts: {} };
        for (const t of types) {
          const { body } = await call(`sam:count:${t}:${m}`, { postedFrom: samDate(m), postedTo: samDate(lastDay(m)), ptype: t, limit: "1", offset: "0" });
          row.counts[t] = body.totalRecords;
        }
        row.read_on = today;
        row.final = today >= finalAt(m);
        cache[m] = row;
        ctx.kvSet("months", cache);
      }
    } catch (e) {
      if (!stopped(e)) ctx.fail(counts.map((s) => s.series_id), e);
    }
    ctx.kvSet("months", cache);
    for (const s of counts) {
      for (const m of months) {
        const c = cache[m] && cache[m].counts;
        if (!c || !s.params.ptypes.every((t) => typeof c[t] === "number")) continue;
        out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: s.params.ptypes.reduce((a, t) => a + c[t], 0), source_url: "https://sam.gov/search/?index=opp", raw_sha256: null });
      }
    }
  }
  return out;
}

module.exports = { collect, awardEvent, samDate };
