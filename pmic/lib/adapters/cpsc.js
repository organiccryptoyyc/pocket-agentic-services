// CPSC Recalls API (SaferProducts.gov): every recall announced in the window, one request.
// Counted by recall date into complete weeks, with the units covered (parsed from each product's
// NumberOfUnits text, "About 12,000", so approximate). Each recall is also an event.
// Batch 6.2: company_recalls feeds (config/distress.json) count, by month, the recalls whose recalling firm (manufacturer,
// importer or distributor; not a retailer, since big retailers sell most recalled goods) matches params.cpsc, a
// case-insensitive regex; each such recall is also a product_recall event on the company.
"use strict";

const { SchemaError, parseJson, anyDate, ymd, weeklyCounts, monthlyCounts } = require("./common");

const BASE = "https://www.saferproducts.gov/RestWebServices/Recall";

// "About 1.2 million", "About 12,000 (in addition, about 500 were sold in Canada)" -> US units.
function units(text) {
  const s = String(text || "").toLowerCase().split(/\(|;/)[0];
  const m = /([\d.,]+)\s*(million|thousand)?/.exec(s);
  if (!m) return 0;
  const n = Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * (m[2] === "million" ? 1e6 : m[2] === "thousand" ? 1e3 : 1));
}

function recallsOf(body) {
  if (!Array.isArray(body)) throw new SchemaError("cpsc recalls: answer is not a JSON array");
  return body.map((x) => ({
    id: x.RecallNumber || x.RecallID,
    date: anyDate(x.RecallDate),
    title: x.Title || (x.Products && x.Products[0] && x.Products[0].Name) || "recall",
    url: x.URL || null,
    units: (x.Products || []).reduce((a, p) => a + units(p.NumberOfUnits), 0),
    hazards: (x.Hazards || []).map((h) => h.Name).filter(Boolean),
    injuries: (x.Injuries || []).map((h) => h.Name).filter(Boolean),
    firms: ["Manufacturers", "Importers", "Distributors"].flatMap((k) => (x[k] || []).map((f) => String(f.Name || "").replace(/\s+/g, " ").trim())).filter(Boolean),
  })).filter((x) => x.id && x.date);
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  try {
    const since = series.map((s) => ctx.since(s)).sort()[0];
    const url = `${BASE}?format=json&RecallDateStart=${since}&RecallDateEnd=${ymd(ctx.now)}`;
    const r = await ctx.get("cpsc:recalls", url, { headers: { Accept: "application/json" } });
    const recalls = recallsOf(parseJson(r.text, "cpsc recalls"));
    const cite = "https://www.cpsc.gov/Recalls";
    const firmOf = (x, re) => x.firms.find((f) => re.test(f)) || null;
    for (const s of series.filter((x) => x.params.feed === "company_recalls")) {
      const re = new RegExp(s.params.cpsc, "i");
      for (const [m, n] of monthlyCounts(recalls.filter((x) => firmOf(x, re)).map((x) => [x.date, 1]), ctx.since(s), ctx.now)) {
        out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: n, source_url: cite, raw_sha256: r.sha256 });
      }
    }
    const companies = [...new Map(series.filter((x) => x.params.feed === "company_recalls").map((x) => [x.params.company, new RegExp(x.params.cpsc, "i")])).entries()];
    for (const s of series.filter((x) => x.params.feed !== "company_recalls")) {
      const pairs = recalls.map((x) => [x.date, s.params.feed === "units" ? x.units : 1]);
      for (const [w, n] of weeklyCounts(pairs, ctx.since(s), ctx.now)) {
        out.observations.push({ series_id: s.series_id, observation_time: w, period: `week of ${w}`, value: n, source_url: cite, raw_sha256: r.sha256 });
      }
    }
    const eventSince = ctx.eventSince();
    for (const x of recalls) {
      if (x.date < eventSince) continue;
      const serious = x.injuries.some((i) => /death|died|fatal/i.test(i)) || x.units >= 1e6;
      out.events.push({
        external_id: `cpsc:${x.id}`,
        entity_id: "us-consumer-products",
        event_type: "product_recall",
        event_time: x.date,
        title: `${String(x.title).slice(0, 200)}${x.units ? ` (about ${x.units.toLocaleString("en-US")} units)` : ""}`,
        severity: serious ? "high" : "medium",
        detail: { recall_number: x.id, units: x.units, hazards: x.hazards.slice(0, 5), injuries: x.injuries.slice(0, 3).map((i) => String(i).slice(0, 300)) },
        source_url: x.url || cite,
        raw_sha256: r.sha256,
      });
      for (const [company, re] of companies) {
        const firm = firmOf(x, re);
        if (!firm) continue;
        out.events.push({
          external_id: `cpsc:${x.id}:${company}`, entity_id: company, event_type: "product_recall", event_time: x.date,
          title: `CPSC recall by ${firm.split(/,? of /i)[0].slice(0, 80)}: ${String(x.title).slice(0, 180)}${x.units ? ` (about ${x.units.toLocaleString("en-US")} units)` : ""}`,
          severity: serious ? "high" : "medium",
          detail: { recall_number: x.id, recalling_firm: firm.slice(0, 200), units: x.units, hazards: x.hazards.slice(0, 5) },
          source_url: x.url || cite, raw_sha256: r.sha256,
        });
      }
    }
  } catch (e) {
    ctx.fail(series.map((s) => s.series_id), e);
  }
  return out;
}

module.exports = { collect, units, recallsOf };
