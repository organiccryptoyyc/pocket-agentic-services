// CanadaBuys open data (plan Batch 2.1, 2026-12-06): Government of Canada tender and contract award notices, one
// CSV per fiscal year (April to March) on canadabuys.canada.ca/opendata/pub. No key. The server answers 403
// without a User-Agent, so the collector names itself.
//   tenders: distinct notices (the file has one row per notice, at its latest amendment) by first publication month;
//   awards:  original award notices, counted and valued (contract amount, CAD only) by contract award month;
//   events:  award notices and award amendments of CAD 10M or more since the event window, for ca-procurement.
// A fiscal year's file is 20-40 MB: it is read whole (not kept in the raw store, only its hash), folded into a
// small monthly summary, and dropped. The current year is read every run; a past year is read until 90 days after
// it ended, then its summary is final and never fetched again. Contact names, emails and phones are never read
// into a stored field. Open Government Licence - Canada: attribution travels in the source notes.
"use strict";

const { SchemaError, eachCsvRow, completeMonths, ymd } = require("./common");

const BASE = "https://canadabuys.canada.ca/opendata/pub";
const UA = "PMIC-collector/1.0 (open-data reader)";
const FIRST_FY = 2022; // the per-year files start with 2022-2023; earlier years are one historical file
const FINAL_AFTER_DAYS = 90;
const EVENT_MIN_CAD = 10e6;
const DAY = 86400000;
const severityOf = (cad) => (cad >= 1e9 ? "high" : cad >= 250e6 ? "medium" : "low");
const money = (cad) => (cad >= 1e9 ? `CAD ${(cad / 1e9).toFixed(2)}B` : `CAD ${Math.round(cad / 1e6)}M`);
const fyName = (y) => `${y}-${y + 1}`;
const fyOf = (iso) => (Number(iso.slice(5, 7)) >= 4 ? Number(iso.slice(0, 4)) : Number(iso.slice(0, 4)) - 1);
const dateOf = (s) => (/^\d{4}-\d{2}-\d{2}/.test(s || "") ? s.slice(0, 10) : null);
const FILES = {
  tenders: (y) => `${BASE}/${fyName(y)}-TenderNotice-AvisAppelOffres.csv`,
  awards: (y) => `${BASE}/${fyName(y)}-awardNotice-avisAttribution.csv`,
};

// Column index by the English half of the header ("referenceNumber-numeroReference" -> referenceNumber); the
// first column of a name wins, which is the English one where there are two.
function columns(header, need, what) {
  const idx = {};
  header.forEach((h, i) => {
    const k = String(h).replace(/^﻿/, "").split("-")[0];
    if (!(k in idx)) idx[k] = i;
  });
  const missing = need.filter((k) => !(k in idx));
  if (missing.length) throw new SchemaError(`canadabuys ${what}: missing column(s) ${missing.join(", ")}`);
  return idx;
}

const TENDER_COLS = ["referenceNumber", "publicationDate"];
const AWARD_COLS = ["title", "referenceNumber", "amendmentNumber", "contractNumber", "publicationDate", "contractAwardDate", "contractAmount",
  "totalContractValue", "contractCurrency", "supplierLegalName", "contractingEntityName", "limitedTenderingReason", "procurementMethod"];

function summariseTenders(text) {
  const months = {};
  const seen = new Set();
  let idx = null;
  eachCsvRow(text, (r) => {
    if (!idx) { idx = columns(r, TENDER_COLS, "tenders"); return; }
    const ref = r[idx.referenceNumber];
    const d = dateOf(r[idx.publicationDate]);
    if (!ref || !d || seen.has(ref)) return;
    seen.add(ref);
    const m = `${d.slice(0, 7)}-01`;
    months[m] = (months[m] || 0) + 1;
  });
  if (!idx) throw new SchemaError("canadabuys tenders: empty file");
  return months;
}

function awardEvent(r, idx, sha) {
  const amount = Number(r[idx.contractAmount]);
  const ref = r[idx.referenceNumber];
  const amendment = r[idx.amendmentNumber];
  const original = amendment === "000";
  const supplier = String(r[idx.supplierLegalName] || "").trim() || "an undisclosed supplier";
  const buyer = String(r[idx.contractingEntityName] || "").trim() || "Government of Canada";
  const url = idx.noticeURL != null && /^https:\/\/canadabuys\.canada\.ca\//.test(r[idx.noticeURL]) ? r[idx.noticeURL] : "https://canadabuys.canada.ca/en/tender-opportunities/open-data";
  return {
    external_id: `canadabuys:${ref}:${amendment}`,
    entity_id: "ca-procurement",
    event_type: original ? "contract_award" : "contract_modification",
    event_time: dateOf(r[idx.publicationDate]),
    title: `${buyer}: ${original ? "contract award" : `award amendment ${amendment}`} to ${supplier}, ${money(amount)} (${String(r[idx.title] || "").trim()})`.slice(0, 300),
    severity: severityOf(amount),
    detail: {
      reference_number: ref, amendment_number: amendment, contract_number: r[idx.contractNumber] || null, title: r[idx.title] || null,
      award_date: dateOf(r[idx.contractAwardDate]), amount_cad: amount, total_contract_value_cad: Number(r[idx.totalContractValue]) || null,
      supplier: r[idx.supplierLegalName] || null, contracting_entity: r[idx.contractingEntityName] || null,
      procurement_method: r[idx.procurementMethod] || null, limited_tendering_reason: r[idx.limitedTenderingReason] || null,
    },
    source_url: url,
    raw_sha256: sha,
  };
}

// {months: {m: {count, value}}, events: [...]}: original awards by award month; events since eventFloor.
function summariseAwards(text, sha, eventFloor) {
  const months = {};
  const events = [];
  let idx = null;
  eachCsvRow(text, (r) => {
    if (!idx) { idx = columns(r, AWARD_COLS, "awards"); idx.noticeURL = columns(r, [], "awards").noticeURL; return; }
    const cad = String(r[idx.contractCurrency] || "CAD").toUpperCase() === "CAD";
    const amount = Number(r[idx.contractAmount]);
    const pub = dateOf(r[idx.publicationDate]);
    if (r[idx.amendmentNumber] === "000") {
      const d = dateOf(r[idx.contractAwardDate]) || pub;
      if (d) {
        const m = `${d.slice(0, 7)}-01`;
        const row = months[m] || (months[m] = { count: 0, value: 0 });
        row.count += 1;
        if (cad && Number.isFinite(amount)) row.value += amount;
      }
    }
    if (cad && Number.isFinite(amount) && amount >= EVENT_MIN_CAD && pub && pub >= eventFloor && r[idx.referenceNumber]) events.push(awardEvent(r, idx, sha));
  });
  if (!idx) throw new SchemaError("canadabuys awards: empty file");
  for (const m of Object.keys(months)) months[m].value = Math.round(months[m].value * 100) / 100;
  return { months, events };
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  const today = ymd(ctx.now);
  const since = series.map((s) => ctx.since(s)).sort()[0];
  const firstFy = Math.max(FIRST_FY, fyOf(since));
  const lastFy = fyOf(today);
  const eventFloor = ctx.eventSince();
  const feeds = new Set(series.map((s) => s.params.feed));
  const failed = new Set();

  for (const feed of ["tenders", "awards"]) {
    if (!feeds.has(feed)) continue;
    const ids = series.filter((s) => s.params.feed === feed).map((s) => s.series_id);
    for (let y = firstFy; y <= lastFy; y++) {
      const key = `${feed}:${fyName(y)}`;
      const cached = ctx.kvGet(key);
      if (cached && cached.final) continue;
      try {
        const r = await ctx.get(`canadabuys:${key}`, FILES[feed](y), { headers: { "User-Agent": UA, Accept: "text/csv" }, bulk: true }, { allowStatus: [404] });
        if (r.status === 404) continue; // a fiscal year not published yet
        const endOfFy = Date.parse(`${y + 1}-04-01T00:00:00Z`);
        const final = ctx.now.getTime() >= endOfFy + FINAL_AFTER_DAYS * DAY;
        if (feed === "tenders") {
          ctx.kvSet(key, { months: summariseTenders(r.text), final, read_on: today });
        } else {
          const { months, events } = summariseAwards(r.text, r.sha256, eventFloor);
          ctx.kvSet(key, { months, final, read_on: today });
          out.events.push(...events);
        }
      } catch (e) {
        ctx.fail(ids, e);
        failed.add(feed);
        break;
      }
    }
  }

  // Monthly observations from the fiscal-year summaries; a month is reported only once the year file that holds
  // it has been read (zeros inside a read year are real zeros).
  const months = completeMonths(since, ctx.now);
  const merged = { tenders: {}, awards: {} };
  const covered = { tenders: new Set(), awards: new Set() };
  for (const feed of ["tenders", "awards"]) {
    for (let y = firstFy; y <= lastFy; y++) {
      const s = ctx.kvGet(`${feed}:${fyName(y)}`);
      if (!s) continue;
      for (const m of months) if (fyOf(m) === y) covered[feed].add(m);
      for (const [m, v] of Object.entries(s.months || {})) {
        if (feed === "tenders") merged.tenders[m] = (merged.tenders[m] || 0) + v;
        else {
          const row = merged.awards[m] || (merged.awards[m] = { count: 0, value: 0 });
          row.count += v.count;
          row.value += v.value;
        }
      }
    }
  }
  for (const s of series) {
    const feed = s.params.feed;
    if (failed.has(feed) && !covered[feed].size) continue;
    for (const m of months) {
      if (!covered[feed].has(m)) continue;
      const value = feed === "tenders" ? merged.tenders[m] || 0 : s.params.field === "value" ? Math.round(((merged.awards[m] && merged.awards[m].value) || 0) * 100) / 100 : (merged.awards[m] && merged.awards[m].count) || 0;
      out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value, source_url: "https://canadabuys.canada.ca/en/tender-opportunities/open-data", raw_sha256: null });
    }
  }
  return out;
}

module.exports = { collect, summariseTenders, summariseAwards, columns, fyOf };
