// Federal Trade Commission documents in the Federal Register (Batch 6.2, plan R5), no key: the Federal Register API
// (https://www.federalregister.gov/api/v1/documents.json), agency federal-trade-commission, full-text search for each
// company's terms (config/distress.json `ftc`). ftc.gov itself answers automated requests with an access-denied
// page, so FTC actions come from here: consent orders and merger agreements are published for public comment under
// a title that starts with the respondent ("Exxon Mobil Corporation/Pioneer Natural Resources Company; Analysis of
// Agreement Containing Consent Order To Aid Public Comment"). A document counts when its title starts with the company
// name; rules and notices that only mention the company are left out.
//
// Feed per company: actions (count by publication month). Events: ftc_action on the company, medium severity for a
// consent order or agreement, low otherwise.
"use strict";

const { SchemaError, parseJson, monthlyCounts } = require("./common");

const BASE = "https://www.federalregister.gov/api/v1/documents.json";
const CITE = "https://www.federalregister.gov/agencies/federal-trade-commission";
const PER_PAGE = 100;
const MAX_PAGES = 3;
const FIELDS = ["document_number", "title", "publication_date", "type", "html_url"];

const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();

function documentsOf(body) {
  if (!body || (body.count > 0 && !Array.isArray(body.results))) throw new SchemaError("federal register: no results array");
  return (body.results || []).map((x) => ({ id: x.document_number, title: clean(x.title), date: x.publication_date, type: x.type || null, url: x.html_url || null }))
    .filter((x) => x.id && x.title && /^\d{4}-\d{2}-\d{2}$/.test(x.date || ""));
}

const leads = (title, nameRe) => new RegExp(`^(?:the\\s+)?(?:${nameRe.source})\\b`, "i").test(clean(title));
const severityOf = (title) => (/consent (?:order|agreement)|agreement containing|decision and order/i.test(title) ? "medium" : "low");

async function fetchTerm(ctx, term, since) {
  const out = [];
  let sha = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const qs = new URLSearchParams({ per_page: String(PER_PAGE), page: String(page), order: "newest", "conditions[agencies][]": "federal-trade-commission", "conditions[term]": `"${term}"`, "conditions[publication_date][gte]": since });
    for (const f of FIELDS) qs.append("fields[]", f);
    const r = await ctx.get(`ftc:${term}:${page}`, `${BASE}?${qs}`, { headers: { Accept: "application/json" } });
    sha = sha || r.sha256;
    const body = parseJson(r.text, "federal register");
    const list = documentsOf(body);
    out.push(...list);
    if (list.length < PER_PAGE || !body.next_page_url) break;
  }
  return { list: out, sha };
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  const byCompany = new Map();
  for (const s of series) (byCompany.get(s.params.company) || byCompany.set(s.params.company, []).get(s.params.company)).push(s);
  const eventSince = ctx.eventSince();
  for (const [company, list] of byCompany) {
    try {
      const p = list[0].params;
      const nameRe = new RegExp(p.name, "i");
      const since = list.map((s) => ctx.since(s)).concat(eventSince).sort()[0];
      const docs = new Map();
      let sha = null;
      for (const term of p.ftc) {
        const r = await fetchTerm(ctx, term, since);
        sha = sha || r.sha;
        for (const d of r.list) if (leads(d.title, nameRe)) docs.set(d.id, d);
      }
      const actions = [...docs.values()].sort((a, b) => a.date.localeCompare(b.date));
      for (const s of list) {
        for (const [m, v] of monthlyCounts(actions.map((d) => [d.date, 1]), ctx.since(s), ctx.now)) {
          out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: v, source_url: CITE, raw_sha256: sha });
        }
      }
      for (const d of actions) {
        if (d.date < eventSince) continue;
        out.events.push({
          external_id: `ftc:${d.id}:${company}`, entity_id: company, event_type: "ftc_action", event_time: d.date,
          title: `FTC (Federal Register): ${d.title}`.slice(0, 300), severity: severityOf(d.title),
          detail: { document_number: d.id, document_type: d.type }, source_url: d.url || CITE, raw_sha256: sha,
        });
      }
    } catch (e) {
      ctx.fail(list.map((s) => s.series_id), e);
    }
  }
  return out;
}

module.exports = { collect, documentsOf, leads, severityOf };
