// AusTender OCDS API (Department of Finance, Australia), plan Batch 8.1 (2026-12-12): Commonwealth contract
// notices by publication date, api.tenders.gov.au/ocds/findByDates/contractPublished/<from>/<to>, 100 releases a
// page with a cursor link to the next. No key. Creative Commons Attribution 3.0 Australia.
//   counts:  contract notices (releases tagged "contract", not amendments) and their AUD value, per month, built
//            (a day with nothing published answers HTTP 400, errorCode 100, and counts as zero)
//            from per-day summaries. A day is read once it is over and re-read for 3 days; a month is reported once
//            every day of it has been read. Each run reads at most AUSTENDER_PAGES pages (default 250), newest
//            days first, so the first backfill spreads over a few runs.
//   events:  contract notices of AUD 50M or more, on au-procurement (supplier, agency, value, a link to the notice).
// Contact names, emails and phones in the releases are never read into a stored field.
"use strict";

const { SchemaError, ymd, completeMonths } = require("./common");

const API = "https://api.tenders.gov.au/ocds/findByDates/contractPublished";
const PAGE = "https://www.tenders.gov.au/cn/search";
const NOTICE = (cn) => `https://api.tenders.gov.au/ocds/findById/${encodeURIComponent(cn)}`;
const UA = "PMIC-collector/1.0 (open-data reader)";
const EVENT_MIN_AUD = 50e6;
const REREAD_DAYS = 3;
const MAX_PAGES_PER_DAY = 60;
const DAY = 86400000;
const money = (aud) => (aud >= 1e9 ? `AUD ${(aud / 1e9).toFixed(2)}B` : `AUD ${Math.round(aud / 1e6)}M`);
const severityOf = (aud) => (aud >= 1e9 ? "high" : aud >= 250e6 ? "medium" : "low");

function contractEvent(rel, c, aud, sha) {
  const parties = Array.isArray(rel.parties) ? rel.parties : [];
  const role = (r) => parties.find((p) => Array.isArray(p.roles) && p.roles.includes(r));
  const agency = (role("procuringEntity") || {}).name || "an Australian Government agency";
  const award = (rel.awards || []).find((a) => a.id === c.awardID) || (rel.awards || [])[0] || {};
  const supplier = ((award.suppliers || [])[0] || role("supplier") || {}).name || "an undisclosed supplier";
  return {
    external_id: `austender:${c.id}`,
    entity_id: "au-procurement",
    event_type: "contract_award",
    event_time: String(c.dateSigned || rel.date).slice(0, 10),
    title: `${agency}: contract ${c.id} to ${supplier}, ${money(aud)} (${String(c.description || "").trim()})`.slice(0, 300),
    severity: severityOf(aud),
    detail: { contract_id: c.id, description: c.description || null, agency, supplier, value_aud: aud, start: c.period && c.period.startDate ? String(c.period.startDate).slice(0, 10) : null, end: c.period && c.period.endDate ? String(c.period.endDate).slice(0, 10) : null, unspsc: c.items && c.items[0] && c.items[0].classification ? c.items[0].classification.id : null },
    source_url: NOTICE(c.id),
    raw_sha256: sha,
  };
}

// One page: {count, value} of contract notices and the large ones.
function summarisePage(d, sha, floor) {
  if (!d || !Array.isArray(d.releases)) throw new SchemaError("austender: no releases array");
  let count = 0;
  let value = 0;
  const events = [];
  for (const rel of d.releases) {
    if (!Array.isArray(rel.tag) || !rel.tag.includes("contract")) continue;
    for (const c of rel.contracts || []) {
      count += 1;
      const v = c.value || {};
      const aud = String(v.currency || "AUD").toUpperCase() === "AUD" ? Number(v.amount) : NaN;
      if (!Number.isFinite(aud)) continue;
      value += aud;
      if (aud >= EVENT_MIN_AUD && c.id && String(c.dateSigned || rel.date).slice(0, 10) >= floor) events.push(contractEvent(rel, c, aud, sha));
    }
  }
  return { count, value, events };
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  const budget = Math.max(1, Number(ctx.env.AUSTENDER_PAGES) || 250);
  const since = series.map((s) => ctx.since(s)).sort()[0];
  const months = completeMonths(since, ctx.now);
  const today = ymd(ctx.now);
  const floor = ctx.eventSince();
  const days = ctx.kvGet("days") || {};
  // Days to read: every day from the first month's start to yesterday not yet final, newest first.
  const todo = [];
  for (let t = Date.parse(`${today}T00:00:00Z`) - DAY; months.length && ymd(new Date(t)) >= months[0]; t -= DAY) {
    const d = ymd(new Date(t));
    if (!days[d] || !days[d].final) todo.push(d);
  }
  let pages = 0;
  let error = null;
  for (const d of todo) {
    if (pages >= budget) break;
    let url = `${API}/${d}T00:00:00Z/${d}T23:59:59Z`;
    let count = 0;
    let value = 0;
    let done = false;
    try {
      for (let p = 0; p < MAX_PAGES_PER_DAY && pages < budget; p++) {
        const r = await ctx.get(`austender:${d}:${p}`, url, { headers: { "User-Agent": UA, Accept: "application/json" } }, { allowStatus: [400] });
        pages += 1;
        let j;
        try { j = JSON.parse(r.text); } catch { throw new SchemaError("austender: page is not JSON"); }
        // A day (or a cursor page) with nothing published answers 400 with errorCode 100, "No Records found".
        if (r.status === 400) {
          if (j && j.errorCode === 100) { done = true; break; }
          throw new SchemaError(`austender: HTTP 400 ${String((j && j.message) || "").slice(0, 120)}`);
        }
        const s = summarisePage(j, r.sha256, floor);
        count += s.count;
        value += s.value;
        out.events.push(...s.events);
        const next = j.links && j.links.next;
        if (!j.releases.length || !next || next === url || !/^https:\/\/api\.tenders\.gov\.au\//.test(next)) { done = true; break; }
        url = next;
      }
    } catch (e) {
      error = e;
      break;
    }
    if (!done) break; // budget ran out inside the day: read it again next run
    days[d] = { count, value: Math.round(value * 100) / 100, final: Date.parse(`${d}T00:00:00Z`) <= ctx.now.getTime() - REREAD_DAYS * DAY };
  }
  // Keep only the days the retention window needs.
  for (const d of Object.keys(days)) if (!months.length || d < months[0]) delete days[d];
  ctx.kvSet("days", days);
  if (error) ctx.fail(series.map((s) => s.series_id), error);

  for (const m of months) {
    const [y, mo] = [Number(m.slice(0, 4)), Number(m.slice(5, 7))];
    const n = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    let count = 0;
    let value = 0;
    let complete = true;
    for (let i = 1; i <= n; i++) {
      const d = `${m.slice(0, 8)}${String(i).padStart(2, "0")}`;
      if (!days[d]) { complete = false; break; }
      count += days[d].count;
      value += days[d].value;
    }
    if (!complete) continue;
    for (const s of series) out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: s.params.field === "value" ? Math.round(value * 100) / 100 : count, source_url: PAGE, raw_sha256: null });
  }
  if (todo.length > 0 && pages >= budget) ctx.notes.push(`austender: page budget (${budget}) reached; ${todo.length} day(s) were due, the rest are read next run`);
  return out;
}

module.exports = { collect, summarisePage, contractEvent };
