// SEC EDGAR. Per company, two requests: XBRL company facts (financial metrics) and
// submissions (filing events + weekly Form 4 counts), plus each new Form 4's XML for insider
// purchase and sale values (read once, remembered). Needs PMIC_SEC_USER_AGENT
// ("Name contact@example.com") per SEC fair access; requests are spaced 150 ms apart in lib/net.js.
//
// Metric values come only from facts that carry an XBRL `frame` (CY2025Q2, CY2025, CY2025Q2I):
// SEC assigns a frame to the one fact that best represents that calendar period across all
// filings, which deduplicates restatements and repeated comparatives for us. Each value cites
// the filing (accession) it came from.
"use strict";

const { SchemaError, parseJson, weekStart, completeWeeks } = require("./common");

const Q_FRAME = /^CY(\d{4})Q([1-4])$/;
const FY_FRAME = /^CY(\d{4})$/;
const I_FRAME = /^CY(\d{4})Q([1-4])I$/;

function cikInt(cik) {
  return String(Number(cik));
}

function filingUrl(cik, accn, doc) {
  return `https://www.sec.gov/Archives/edgar/data/${cikInt(cik)}/${String(accn).replace(/-/g, "")}/${doc || ""}`;
}

// For one metric, merge its fallback concepts: per frame, the first concept (in priority order)
// that has a fact for that frame wins.
function framed(facts, concepts, frameRe) {
  const gaap = (facts && facts.facts && facts.facts["us-gaap"]) || {};
  const byFrame = new Map();
  for (const c of concepts) {
    const units = gaap[c] && gaap[c].units;
    const rows = units && (units.USD || units["USD/shares"] || units.shares);
    if (!Array.isArray(rows)) continue;
    for (const f of rows) {
      if (!f.frame || !frameRe.test(f.frame) || byFrame.has(f.frame) || typeof f.val !== "number") continue;
      byFrame.set(f.frame, { frame: f.frame, end: f.end, val: f.val, accn: f.accn, form: f.form, filed: f.filed, concept: c });
    }
  }
  return byFrame;
}

const DAY = 86400000;
const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const isQuarter = (n) => n >= 80 && n <= 100;

// The calendar quarter a fiscal period belongs to, as SEC frames it: the quarter holding the period's midpoint.
function quarterFrame(start, end) {
  const mid = new Date((Date.parse(start) + Date.parse(end)) / 2);
  return `CY${mid.getUTCFullYear()}Q${Math.floor(mid.getUTCMonth() / 3) + 1}`;
}

// Quarterly values for a duration metric. SEC frames only facts that cover about three months, and most
// companies file their cash flow statement year to date (6 and 9 months), so a cash flow item often has a
// framed value for Q1 and the full year only (Lockheed Martin's 2026 operating cash flow: CY2026Q1 and
// nothing after, found 2026-12-07). Framed quarters come first; each quarter still missing is filled from the
// company's own year-to-date facts: a three-month fact as it is, else this year-to-date value less the
// previous one in the same fiscal year (Q4 = full year less nine months). Per concept, in priority order.
function quarterly(facts, concepts) {
  const byFrame = framed(facts, concepts, Q_FRAME);
  const gaap = (facts && facts.facts && facts.facts["us-gaap"]) || {};
  for (const c of concepts) {
    const units = gaap[c] && gaap[c].units;
    const rows = units && (units.USD || units["USD/shares"] || units.shares);
    if (!Array.isArray(rows)) continue;
    // Latest-filed fact per (start, end): restated values replace the originals.
    const latest = new Map();
    for (const f of rows) {
      if (!f.start || !f.end || typeof f.val !== "number") continue;
      const k = `${f.start}|${f.end}`;
      const prev = latest.get(k);
      if (!prev || String(f.filed) > String(prev.filed)) latest.set(k, f);
    }
    const byStart = new Map();
    for (const f of latest.values()) {
      if (!byStart.has(f.start)) byStart.set(f.start, []);
      byStart.get(f.start).push(f);
    }
    for (const [start, list] of byStart) {
      list.sort((a, b) => (a.end < b.end ? -1 : 1));
      for (let i = 0; i < list.length; i++) {
        const f = list[i];
        let q = null;
        if (isQuarter(days(start, f.end))) q = { start, val: f.val, derived: null };
        else if (i > 0 && isQuarter(days(list[i - 1].end, f.end))) q = { start: list[i - 1].end, val: f.val - list[i - 1].val, derived: `${f.accn} less ${list[i - 1].accn}` };
        if (!q) continue;
        const frame = quarterFrame(q.start, f.end);
        if (byFrame.has(frame)) continue;
        byFrame.set(frame, { frame, end: f.end, val: q.val, accn: f.accn, form: f.form, filed: f.filed, concept: c, derived: q.derived ? `year-to-date difference (${q.derived})` : "three-month fact without an SEC frame" });
      }
    }
  }
  return byFrame;
}

const INSIDER_METRICS = ["insider_buy_value_weekly", "insider_sell_value_weekly"];
// Form 4 documents read per pass across all companies (about 0.2 s each at SEC's pace). The first
// pass backfills about 400 days; weeks whose filings aren't all read yet are left out until they are.
const MAX_FORM4_PER_PASS = Number(process.env.PMIC_FORM4_PER_PASS || 2500);

// <name><value>x</value><footnoteId/></name> or <name>x</name>
const tag = (xml, name) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  if (!m) return null;
  const v = /<value>\s*([^<]*?)\s*<\/value>/.exec(m[1]);
  return v ? v[1] : m[1].replace(/<[^>]*>/g, "").trim();
};

// Open-market purchases (P) and sales (S) in a Form 4's non-derivative table, as dollar values, and the
// issuer's CIK: a company's filing list also holds Form 4s it filed as a holder of OTHER issuers' securities
// (Bank of America's stakes in municipal funds, found by the SEC insider data set check 2026-10-20); only
// Form 4s whose issuer is the company itself are insider activity in it.
function form4Values(xml) {
  if (!/<ownershipDocument[\s>]/.test(xml)) throw new SchemaError("form 4: not an ownershipDocument");
  let buy = 0;
  let sell = 0;
  for (const m of xml.matchAll(/<nonDerivativeTransaction>([\s\S]*?)<\/nonDerivativeTransaction>/g)) {
    const t = m[1];
    const code = tag(t, "transactionCode");
    const shares = Number(tag(t, "transactionShares"));
    const price = Number(tag(t, "transactionPricePerShare"));
    if (!Number.isFinite(shares) || !Number.isFinite(price)) continue;
    if (code === "P") buy += shares * price;
    else if (code === "S") sell += shares * price;
  }
  const issuer = String(tag(xml, "issuerCik") || "").replace(/\D/g, "");
  return { buy: Math.round(buy), sell: Math.round(sell), issuer: issuer ? String(Number(issuer)) : null };
}

// Raw Form 4 XML sits next to the rendered copy: "xslF345X05/doc.xml" -> "doc.xml".
function form4XmlUrl(cik, accn, primaryDocument) {
  const doc = String(primaryDocument || "").replace(/^xsl[^/]*\//, "");
  return /\.xml$/i.test(doc) ? filingUrl(cik, accn, doc) : null;
}

// One filing list (filings.recent, or an older paged file) as rows.
function filingsOf(block) {
  if (!block || !Array.isArray(block.accessionNumber)) throw new SchemaError("sec submissions: no filing list");
  return block.accessionNumber.map((accn, i) => ({
    accn,
    form: block.form[i],
    filingDate: block.filingDate[i],
    reportDate: block.reportDate ? block.reportDate[i] : null,
    items: block.items ? block.items[i] : null,
    primaryDocument: block.primaryDocument ? block.primaryDocument[i] : null,
  }));
}

// Weekly Form 4 count, purchase value and sale value from each Form 4's XML (read once, remembered).
// Only the company's own Form 4s count (issuer = this CIK); a filing whose XML can't be read counts as
// the company's with no open-market trade. Entries read before the issuer was recorded are read again.
async function insiderValues(ctx, { cik, ticker, filings, series, headers, budget, countFrom }) {
  const since = series.map((s) => ctx.since(s)).sort()[0];
  const own = String(Number(cik));
  const cache = ctx.kvGet(`form4:${ticker}`) || {};
  const form4s = filings.filter((f) => f.form === "4" && f.filingDate && f.filingDate >= since);
  const known = (e) => e && (e.skipped || e.i !== undefined);
  for (const f of form4s) {
    if (known(cache[f.accn]) || budget.left <= 0) continue;
    const url = form4XmlUrl(cik, f.accn, f.primaryDocument);
    budget.left--;
    if (!url) { cache[f.accn] = { d: f.filingDate, b: 0, s: 0, i: null, skipped: "no xml document" }; continue; }
    try {
      const r = await ctx.get(`sec:form4:${ticker}`, url, { headers: { ...headers, Accept: "application/xml" } });
      const v = form4Values(r.text);
      cache[f.accn] = { d: f.filingDate, b: v.buy, s: v.sell, i: v.issuer };
    } catch (e) {
      // A missing or malformed document counts as no open-market trade rather than blocking the week.
      if (e.status === 404 || e instanceof SchemaError) cache[f.accn] = { d: f.filingDate, b: 0, s: 0, i: null, skipped: String(e.message).slice(0, 100) };
      else throw e;
    }
  }
  for (const [k, v] of Object.entries(cache)) if (v.d < since) delete cache[k];
  ctx.kvSet(`form4:${ticker}`, cache);
  // Weeks are complete only when every Form 4 filed in them has been read.
  const unread = new Set(form4s.filter((f) => !known(cache[f.accn])).map((f) => weekStart(f.filingDate)));
  const ours = (v) => v.i === null || v.i === undefined || v.i === own;
  const obs = [];
  for (const s of series) {
    const count = s.metric_name === "insider_form4_weekly";
    const key = s.metric_name === "insider_buy_value_weekly" ? "b" : "s";
    const from = count && countFrom && countFrom > ctx.since(s) ? countFrom : ctx.since(s);
    const totals = new Map(completeWeeks(from, ctx.now).map((w) => [w, 0]));
    for (const v of Object.values(cache)) {
      const w = weekStart(v.d);
      if (totals.has(w) && known(v) && ours(v)) totals.set(w, totals.get(w) + (count ? 1 : v[key]));
    }
    for (const [w, n] of totals) {
      if (unread.has(w)) continue;
      obs.push({ series_id: s.series_id, observation_time: w, period: `week of ${w}`, value: n, source_url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${cik}&type=4&dateb=&owner=include&count=40`, raw_sha256: null });
    }
  }
  return obs;
}

function eventFor(cfg, cik, entity_id, f) {
  const form = f.form;
  let type = null;
  let severity = "low";
  if (form === "10-K") type = "filing_10k";
  else if (form === "10-Q") type = "filing_10q";
  else if (form === "8-K") {
    type = "filing_8k";
    const items = String(f.items || "").split(",").map((x) => x.trim()).filter(Boolean);
    if (items.some((i) => cfg.high_severity_8k_items.includes(i))) severity = "high";
    else if (items.some((i) => cfg.medium_severity_8k_items.includes(i))) severity = "medium";
  } else if (form === "4") type = "insider_form4";
  else if (/13D/.test(form)) { type = "ownership_13d"; severity = "medium"; }
  else if (/13G/.test(form)) type = "ownership_13g";
  if (!type) return null;
  return {
    external_id: f.accn,
    entity_id,
    event_type: type,
    event_time: f.filingDate,
    title: `${form}${f.items ? ` (items ${f.items})` : ""} filed ${f.filingDate}${f.reportDate ? ` for period ${f.reportDate}` : ""}`,
    severity,
    detail: { form, items: f.items || null, report_date: f.reportDate || null, primary_document: f.primaryDocument || null, cik },
    source_url: filingUrl(cik, f.accn, f.primaryDocument),
  };
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  const ua = ctx.env.PMIC_SEC_USER_AGENT;
  if (!ua) {
    ctx.missingKey("sec", "PMIC_SEC_USER_AGENT", series.map((s) => s.series_id));
    return out;
  }
  const cfg = ctx.catalog.sec;
  const headers = { "User-Agent": ua, Accept: "application/json" };
  const budget = { left: MAX_FORM4_PER_PASS };
  const byCik = new Map();
  for (const s of series) {
    if (!byCik.has(s.params.cik)) byCik.set(s.params.cik, []);
    byCik.get(s.params.cik).push(s);
  }

  for (const [cik, group] of byCik) {
    const ticker = group[0].params.ticker;
    const entity_id = group[0].entity_id;
    const want = new Map(group.map((s) => [s.metric_name, s]));
    const factSeries = group.filter((s) => s.metric_name !== "insider_form4_weekly" && !INSIDER_METRICS.includes(s.metric_name));

    if (factSeries.length) {
      try {
        const r = await ctx.get(`sec:facts:${ticker}`, `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, { headers });
        const facts = parseJson(r.text, `sec facts ${ticker}`);
        if (!facts.facts || typeof facts.facts !== "object") throw new SchemaError(`sec facts ${ticker}: no facts object`);
        const values = new Map(); // metric_name -> Map(frame -> fact)
        for (const m of cfg.metrics) {
          if (m.kind === "duration") {
            values.set(`${m.metric_name}_q`, quarterly(facts, m.concepts));
            values.set(`${m.metric_name}_fy`, framed(facts, m.concepts, FY_FRAME));
          } else {
            values.set(m.metric_name, framed(facts, m.concepts, I_FRAME));
          }
        }
        for (const ratio of cfg.ratios) {
          const instant = cfg.metrics.find((m) => m.metric_name === ratio.numerator).kind === "instant";
          const num = values.get(instant ? ratio.numerator : `${ratio.numerator}_q`);
          const den = values.get(instant ? ratio.denominator : `${ratio.denominator}_q`);
          const map = new Map();
          for (const [frame, n] of num) {
            const d = den.get(frame);
            if (!d || !(d.val > 0)) continue;
            map.set(frame, { frame, end: n.end, val: n.val / d.val, accn: n.accn, form: n.form, filed: n.filed, concept: `${n.concept}/${d.concept}` });
          }
          values.set(ratio.metric_name, map);
        }
        for (const s of factSeries) {
          const map = values.get(s.metric_name);
          if (!map) continue;
          const since = ctx.since(s);
          if (!map.size) {
            ctx.fail([s.series_id], new SchemaError(`sec ${ticker}: no framed facts for ${s.metric_name} (concept not reported)`), { kind: "empty_response" });
            continue;
          }
          for (const f of map.values()) {
            if (!f.end || f.end < since) continue;
            out.observations.push({
              series_id: s.series_id,
              observation_time: f.end,
              period: f.frame,
              value: f.val,
              source_url: filingUrl(cik, f.accn, ""),
              raw_sha256: r.sha256,
              detail: { concept: f.concept, form: f.form, filed: f.filed, accn: f.accn, ...(f.derived ? { derived: f.derived } : {}) },
            });
          }
        }
      } catch (e) {
        ctx.fail(factSeries.map((s) => s.series_id), e);
      }
    }

    try {
      const r = await ctx.get(`sec:submissions:${ticker}`, `https://data.sec.gov/submissions/CIK${cik}.json`, { headers });
      const body = parseJson(r.text, `sec submissions ${ticker}`);
      const recent = body.filings && body.filings.recent;
      if (!recent || !Array.isArray(recent.accessionNumber)) throw new SchemaError(`sec submissions ${ticker}: no filings.recent`);
      const filings = filingsOf(recent);
      const eventSince = ctx.eventSince();
      for (const f of filings) {
        if (!cfg.event_forms.includes(f.form) || !f.filingDate || f.filingDate < eventSince) continue;
        const ev = eventFor(cfg, cik, entity_id, f);
        if (ev) out.events.push({ ...ev, raw_sha256: r.sha256 });
      }
      // Form 4 counts and purchase/sale values all come from the Form 4 XML, the company's own only.
      const valueSeries = group.filter((s) => s.metric_name === "insider_form4_weekly" || INSIDER_METRICS.includes(s.metric_name));
      if (valueSeries.length) {
        try {
          // filings.recent holds about the last 1,000 filings. A heavy filer's older Form 4s are in the paged files
          // (newest first); read them back to the retention window. Weeks older than what was read are unknown, not zero.
          const since = valueSeries.map((s) => ctx.since(s)).sort()[0];
          let covered = filings.length >= 1000 ? filings.map((f) => f.filingDate).filter(Boolean).sort()[0] || null : null;
          const form4s = filings.filter((f) => f.form === "4");
          for (const p of (body.filings.files || [])) {
            if (!covered || covered <= since || !p.name || !p.filingFrom) break;
            try {
              const pr = await ctx.get(`sec:submissions:${ticker}`, `https://data.sec.gov/submissions/${p.name}`, { headers });
              form4s.push(...filingsOf(parseJson(pr.text, `sec submissions ${p.name}`)).filter((f) => f.form === "4"));
              covered = p.filingFrom;
            } catch (e) {
              ctx.notes.push(`sec ${ticker}: older filings page ${p.name} not read (${String(e.message).slice(0, 80)})`);
              break;
            }
          }
          const countFrom = covered && covered > since ? covered : null;
          out.observations.push(...(await insiderValues(ctx, { cik, ticker, filings: form4s, series: valueSeries, headers, budget, countFrom })));
        } catch (e) {
          ctx.fail(valueSeries.map((s) => s.series_id), e);
        }
      }
    } catch (e) {
      ctx.fail(group.filter((s) => s.metric_name === "insider_form4_weekly" || INSIDER_METRICS.includes(s.metric_name)).map((s) => s.series_id), e, { source_level: true });
    }
  }
  return out;
}

module.exports = { collect, framed, quarterly, quarterFrame, eventFor, filingUrl, form4Values, form4XmlUrl };
