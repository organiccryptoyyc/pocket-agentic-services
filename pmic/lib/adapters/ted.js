// TED, Tenders Electronic Daily (Publications Office of the EU), plan Batch 8.1 (2026-12-12): the Search API
// (api.ted.europa.eu/v3/notices/search), anonymous, no key. Reuse of TED data is free, commercial reuse included
// (Commission Decision 2011/833/EU), with the source acknowledged.
//   counts:  contract award notices (eForms can-standard) and contract notices (cn-standard) published per month,
//            EU-wide and for the five largest buyer countries, and award notices of EUR 100M or more (EUR-valued
//            only, since the value filter ignores the currency): each the totalNoticeCount of one search, no paging.
//            A month is final 60 days after it ends and is not searched again.
//   events:  award notices of EUR 250M or more published since the event window, on eu-procurement.
"use strict";

const { SchemaError, completeMonths, ymd } = require("./common");

const SEARCH = "https://api.ted.europa.eu/v3/notices/search";
const PAGE = "https://ted.europa.eu/en/";
const NOTICE = (pn) => `https://ted.europa.eu/en/notice/-/detail/${encodeURIComponent(pn)}`;
const UA = "PMIC-collector/1.0 (open-data reader)";
const LARGE_EUR = 100e6;
const EVENT_MIN_EUR = 250e6;
const FINAL_AFTER_DAYS = 60;
const DAY = 86400000;
const compact = (d) => d.replace(/-/g, "");
const lastDay = (m) => ymd(new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)));
const money = (eur) => (eur >= 1e9 ? `EUR ${(eur / 1e9).toFixed(2)}B` : `EUR ${Math.round(eur / 1e6)}M`);
const severityOf = (eur) => (eur >= 1e9 ? "high" : eur >= 500e6 ? "medium" : "low");

// The query for one series and month (TED expert query syntax).
function queryOf(params, from, to) {
  const q = [`publication-date>=${compact(from)}`, `publication-date<=${compact(to)}`];
  q.push(params.kind === "contract_notices" ? "notice-type=cn-standard" : "notice-type=can-standard");
  if (params.country) q.push(`buyer-country=${params.country}`);
  if (params.kind === "large_awards") q.push(`total-value>=${LARGE_EUR}`, "total-value-cur=EUR");
  return q.join(" AND ");
}

async function search(ctx, key, body) {
  const r = await ctx.get(key, SEARCH, { method: "POST", headers: { "User-Agent": UA, "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) });
  let d;
  try { d = JSON.parse(r.text); } catch { throw new SchemaError("ted: answer is not JSON"); }
  if (!d || typeof d.totalNoticeCount !== "number" || !Array.isArray(d.notices)) throw new SchemaError(`ted: no totalNoticeCount/notices${d && d.message ? ` (${String(d.message).slice(0, 120)})` : ""}`);
  if (d.timedOut) throw new SchemaError("ted: search timed out");
  return { d, sha: r.sha256 };
}

// TED multilingual fields ({eng: [...], fra: [...]} or {hun: "..."}): English when there is one, else the first.
function pickLang(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.length ? pickLang(v[0]) : null;
  if (typeof v === "object") {
    const k = "eng" in v ? "eng" : Object.keys(v)[0];
    return k ? pickLang(v[k]) : null;
  }
  return String(v);
}

function tedEvent(n, sha) {
  const eur = Number(n["total-value"]) || 0;
  const pn = n["publication-number"];
  const buyer = pickLang(n["buyer-name"]) || "an EU public buyer";
  const winner = pickLang(n["winner-name"]) || "an undisclosed winner";
  const title = String(pickLang(n["notice-title"]) || "").replace(/^[^–]{1,60}–[^–]{1,80}– /, "");
  const country = Array.isArray(n["buyer-country"]) ? n["buyer-country"][0] : n["buyer-country"] || null;
  return {
    external_id: `ted:${pn}`,
    entity_id: "eu-procurement",
    event_type: "contract_award",
    event_time: String(n["publication-date"] || "").slice(0, 10),
    title: `${buyer}${country ? ` (${country})` : ""}: contract award to ${winner}, ${money(eur)} (${title})`.slice(0, 300),
    severity: severityOf(eur),
    detail: { publication_number: pn, buyer, buyer_country: country, winner, total_value_eur: eur, title: title || null },
    source_url: NOTICE(pn),
    raw_sha256: sha,
  };
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  const today = ymd(ctx.now);
  const counts = series.filter((s) => s.params.kind);
  if (counts.length) {
    try {
      const since = counts.map((s) => ctx.since(s)).sort()[0];
      const months = completeMonths(since, ctx.now);
      const cache = ctx.kvGet("months") || {};
      for (const m of months) {
        const c = cache[m] || {};
        if (c.final && counts.every((s) => c[s.series_id] !== undefined)) continue;
        const to = lastDay(m);
        const row = { ...c };
        for (const s of counts) {
          if (c.final && c[s.series_id] !== undefined) continue;
          row[s.series_id] = (await search(ctx, `ted:${s.series_id}:${m}`, { query: queryOf(s.params, m, to), fields: ["publication-number"], limit: 1 })).d.totalNoticeCount;
        }
        row.final = ctx.now.getTime() >= Date.parse(`${to}T00:00:00Z`) + FINAL_AFTER_DAYS * DAY;
        row.read_on = today;
        cache[m] = row;
      }
      ctx.kvSet("months", cache);
      for (const s of counts) {
        for (const m of months) {
          const v = cache[m] && cache[m][s.series_id];
          if (typeof v === "number") out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: v, source_url: PAGE, raw_sha256: null });
        }
      }
    } catch (e) {
      ctx.fail(counts.map((s) => s.series_id), e);
    }
  }
  // Events: EUR award notices of EUR 250M or more since the event window, newest first, at most 250 a run.
  try {
    const floor = ctx.eventSince();
    const query = `publication-date>=${compact(floor)} AND publication-date<=${compact(today)} AND notice-type=can-standard AND total-value>=${EVENT_MIN_EUR} AND total-value-cur=EUR SORT BY publication-date DESC`;
    const { d, sha } = await search(ctx, "ted:events", { query, fields: ["publication-number", "publication-date", "total-value", "total-value-cur", "buyer-country", "buyer-name", "winner-name", "notice-title"], limit: 250 });
    for (const n of d.notices) {
      const cur = Array.isArray(n["total-value-cur"]) ? n["total-value-cur"][0] : n["total-value-cur"];
      if (!n["publication-number"] || cur !== "EUR" || !(Number(n["total-value"]) >= EVENT_MIN_EUR) || !/^\d{4}-\d{2}-\d{2}/.test(String(n["publication-date"] || ""))) continue;
      out.events.push(tedEvent(n, sha));
    }
  } catch (e) {
    ctx.notes.push(`ted events: ${String(e.message).slice(0, 160)}`);
  }
  return out;
}

module.exports = { collect, queryOf, pickLang, tedEvent };
