// Justice Department press releases (Batch 6.2, plan R5), no key: https://www.justice.gov/api/v1/press_releases.json,
// searched by title for each company's terms (config/distress.json `doj`), newest first, 50 a page.
//
// A release counts only when the company is its subject or its target (subjectOf below): most releases that name a
// large company are about crimes against it (thefts, frauds on it, robberies of its trucks), which say nothing about
// its own conduct. DOJ often posts one action two or three times (Main Justice and a U.S. Attorney's office, once
// more in Spanish), so a company's releases on one day are one action, with every URL kept in the detail.
//
// Feeds per company: actions (count by month) and amounts (USD the company agreed or was ordered to pay, by month).
// Events: doj_action on the company. Severity: high for a criminal step against the company (guilty plea, charge,
// indictment, conviction, sentence, deferred prosecution) or $100M+; medium for $1M+ or a lawsuit or merger
// challenge; low otherwise.
"use strict";

const { SchemaError, parseJson, monthlyCounts } = require("./common");

const BASE = "https://www.justice.gov/api/v1/press_releases.json";
const PAGE = 50;
const MAX_PAGES = 6;

const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
// DOJ dates are epoch seconds at noon UTC of the release day.
const dayOf = (secs) => {
  const n = Number(secs);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString().slice(0, 10) : null;
};

const ACTION = "agrees?|agreed|to pay|pays?|paid|pleads?|pleaded|settles?|settled|resolves?|resolved|abandons?|admits?|enters?|reaches|sentenced|charged|indicted|convicted|fined|ordered|found (?:liable|guilty)|to divest|will (?:pay|divest)";
const AGAINST = "sues|lawsuit against|suit against|complaint against|files .{0,40}against|charges against|challenge to|to block|blocks?|settlement with|settlement in|agreement with|consent decree with|secures .{0,40}(?:from|with)|requires";
// Words between the name and the action that mean the release is about someone else (an employee, a fraud on the
// company, its goods or premises).
const NOT_SUBJECT = /\b(?:former|employees?|workers?|executives?|directors?|officers?|managers?|sellers?|marketplace|vendors?|consultants?|contractors?|fraud|defendants?|delivery|devices?|products?|gift|trucks?|robber(?:y|ies)|thefts?|customers?|drivers?|stores?|warehouse|aircraft|planes?|jets?|accounts?|card|insider|shooting|victims?)\b/i;

// The company as subject ("Walmart Agrees to Pay...") or as target ("Justice Department Sues ... UnitedHealth").
function subjectOf(title, nameRe) {
  const t = clean(title);
  if (/^(?:former|ex-)\b/i.test(t)) return null;
  const name = nameRe.source;
  const lead = new RegExp(`^(?:the\\s+)?(?:${name})\\b([\\w.,&'’()\\s/-]{0,60}?)\\s(?:${ACTION})\\b`, "i").exec(t);
  if (lead && !NOT_SUBJECT.test(lead[1])) return "subject";
  if (new RegExp(`\\b(?:${AGAINST})\\b[^.;:]{0,60}?\\b(?:the\\s+)?(?:${name})\\b`, "i").test(t)) return "target";
  return null;
}

// "$950 Million", "$29.5M", "$515K", "Nearly 60M", "$838,125" -> USD; the largest amount in the title.
function amountOf(title) {
  let best = 0;
  const re = /(?:\$\s?|\bnearly\s|\bover\s)?([\d][\d,]*(?:\.\d+)?)\s*(billion|million|thousand|b\b|m\b|k\b)?/gi;
  for (const m of clean(title).matchAll(re)) {
    if (!m[0].includes("$") && !m[2]) continue;
    const n = Number(m[1].replace(/,/g, ""));
    if (!Number.isFinite(n)) continue;
    const u = (m[2] || "").toLowerCase();
    const mult = u[0] === "b" ? 1e9 : u[0] === "m" ? 1e6 : u[0] === "k" || u === "thousand" ? 1e3 : 1;
    best = Math.max(best, Math.round(n * mult));
  }
  return best;
}

const CRIMINAL = /\bplead(?:s|ed)? guilty|\bindict|\bcharged\b|\bconvict|\bsentenced\b|\bcriminal\b|deferred prosecution/i;
const SUIT = /\bsues\b|lawsuit|\bsuit\b|complaint|challenge|\bblock/i;

function severityOf(a) {
  if (CRIMINAL.test(a.title) || a.amount >= 1e8) return "high";
  if (a.amount >= 1e6 || SUIT.test(a.title)) return "medium";
  return "low";
}

function releasesOf(body) {
  if (!body || !Array.isArray(body.results)) throw new SchemaError("doj press releases: no results array");
  return body.results.map((x) => ({ uuid: x.uuid, date: dayOf(x.date), title: clean(x.title), url: x.url || null, component: (x.component || []).map((c) => c.name).filter(Boolean) }))
    .filter((x) => x.uuid && x.date && x.title);
}

// One action per (company, day): the subject title is preferred, the largest amount kept, every URL listed.
function actionsOf(releases, nameRe) {
  const byDay = new Map();
  const seen = new Set();
  for (const r of releases) {
    if (seen.has(r.uuid)) continue;
    seen.add(r.uuid);
    const role = subjectOf(r.title, nameRe);
    if (!role) continue;
    const a = byDay.get(r.date) || byDay.set(r.date, { date: r.date, title: r.title, role, url: r.url, urls: [], components: new Set(), amount: 0 }).get(r.date);
    if (role === "subject" && a.role !== "subject") Object.assign(a, { title: r.title, role, url: r.url });
    if (r.url) a.urls.push(r.url);
    for (const c of r.component) a.components.add(c);
    a.amount = Math.max(a.amount, amountOf(r.title));
  }
  return [...byDay.values()].map((a) => ({ ...a, components: [...a.components], severity: severityOf(a) })).sort((x, y) => x.date.localeCompare(y.date));
}

async function fetchTerm(ctx, term, since) {
  const out = [];
  let sha = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const qs = new URLSearchParams({ pagesize: String(PAGE), page: String(page), sort: "date", direction: "DESC", "parameters[title]": term });
    const r = await ctx.get(`doj:${term}:${page}`, `${BASE}?${qs}`, { headers: { Accept: "application/json" } });
    sha = sha || r.sha256;
    const list = releasesOf(parseJson(r.text, "doj press releases"));
    out.push(...list);
    if (list.length < PAGE || list[list.length - 1].date < since) break;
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
      const releases = [];
      let sha = null;
      for (const term of p.doj) {
        const r = await fetchTerm(ctx, term, since);
        releases.push(...r.list);
        sha = sha || r.sha;
      }
      const actions = actionsOf(releases, nameRe);
      const cite = "https://www.justice.gov/news";
      for (const s of list) {
        const pairs = actions.map((a) => [a.date, s.params.feed === "amounts" ? a.amount : 1]);
        for (const [m, v] of monthlyCounts(pairs, ctx.since(s), ctx.now)) {
          out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: v, source_url: cite, raw_sha256: sha });
        }
      }
      for (const a of actions) {
        if (a.date < eventSince) continue;
        out.events.push({
          external_id: `doj:${company}:${a.date}`, entity_id: company, event_type: "doj_action", event_time: a.date,
          title: `Justice Department: ${a.title}`.slice(0, 300), severity: a.severity,
          detail: { role: a.role, amount_usd: a.amount || null, components: a.components.slice(0, 5), releases: a.urls.slice(0, 5) },
          source_url: a.url || cite, raw_sha256: sha,
        });
      }
    } catch (e) {
      ctx.fail(list.map((s) => s.series_id), e);
    }
  }
  return out;
}

module.exports = { collect, subjectOf, amountOf, actionsOf, releasesOf, dayOf };
