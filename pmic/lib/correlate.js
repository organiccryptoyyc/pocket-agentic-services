// Event correlation and early warning (Batch 4.1, plan R16, 2026-12-09).
//
//   POST /v1/correlate {entity_id, since?, until?, window_days?, limit?}
//
// For one registry company, every dated signal the hub holds from the Company, Pharma, Public Sector and Supplier
// sides, on one timeline:
//   material_filing    SEC 8-K current reports                       (events, source sec)
//   insider_trading    SEC Form 4                                    (events, source sec)
//   ownership_change   SEC 13D / 13G                                 (events, source sec)
//   fda_enforcement    FDA drug recalls, shortages, warning letters  (events, openfda / fdawl)
//   fda_approval       FDA approvals                                 (events, openfda)
//   clinical_setback   trials stopped                                (events, ctgov)
//   product_recall     CPSC and NHTSA recalls                        (events)
//   federal_award      contract awards naming the company            (USAspending / SAM.gov award notices)
//   supplier_risk      a change of 5+ points or of band between two full supplier scores (pmic-supplier-signals
//                      answers; provisional scores are skipped)
//   public_attention   a week of Wikipedia pageviews at 3x the median of the 12 weeks before (and at least 2,000)
// Routine periodic filings (10-K, 10-Q) are left out: they arrive on a calendar, not because something happened.
// Other services' own scored answers are left out too: they are computed from these same records, so counting them
// would correlate a record with itself.
//
// A cluster is the signals that fall within `window_days` (default 14) of its first signal; it is reported when it
// spans two or more domains. Each pair of domains in it is compared with how often that pair fell in one cluster
// across all registry companies in the 365 days before `until` (the base rate, per company-year): rare pairings rank
// higher. Early warning looks at clusters that end in the last 30 days.
//
// Nothing here says one record caused another. Every cluster says so, and every member cites the row it came from.
"use strict";

const { ClientError } = require("./http");
const registry = require("./registry");
const CH = require("./changes");

const DAY = 86400000;
const BASE_DAYS = 365;
const DEFAULT_DAYS = 180;
const MAX_SPAN_DAYS = 400;
const RECENT_DAYS = 30;
const BASE_TTL_MS = 6 * 3600000;
const MAX_MEMBERS = 20;
const SPIKE_FACTOR = 3;
const SPIKE_MIN = 2000;
const SUPPLIER_SERVICE = "pmic-supplier-signals";
const SUPPLIER_KIND = "supplier:score";

const DOMAINS = {
  material_filing: "SEC 8-K current report",
  insider_trading: "SEC Form 4 insider filing",
  ownership_change: "SEC 13D or 13G ownership filing",
  fda_enforcement: "FDA recall, shortage or warning letter",
  fda_approval: "FDA approval",
  clinical_setback: "clinical trial stopped",
  product_recall: "consumer product or vehicle recall",
  federal_award: "federal contract award",
  supplier_risk: "supplier risk score change",
  public_attention: "spike in Wikipedia pageviews",
  layoff: "WARN layoff or closure notice",
  labor_enforcement: "wage and hour case or OSHA accident inspection",
  legal_enforcement: "Justice Department or FTC action",
};
const EVENT_DOMAIN = {
  filing_8k: "material_filing",
  insider_form4: "insider_trading",
  ownership_13d: "ownership_change",
  ownership_13g: "ownership_change",
  drug_recall: "fda_enforcement",
  drug_shortage: "fda_enforcement",
  warning_letter: "fda_enforcement",
  drug_approval: "fda_approval",
  trial_stopped: "clinical_setback",
  product_recall: "product_recall",
  vehicle_recall: "product_recall",
  layoff_notice: "layoff",
  wage_violation: "labor_enforcement",
  workplace_accident: "labor_enforcement",
  doj_action: "legal_enforcement",
  ftc_action: "legal_enforcement",
};
const SEV = { low: 1, medium: 2, high: 3 };
const RARITY = { rare: 3, uncommon: 2, common: 0 };
const BAND_ORDER = ["low", "moderate", "elevated", "high"];

const dateOf = (iso) => iso.slice(0, 10);
const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const sevMax = (list) => list.reduce((m, p) => (SEV[p.severity] > SEV[m] ? p.severity : m), "low");

function companies(reg) {
  return [...reg.records.values()].filter((r) => r.entity_type === "company" && r.identifiers.ticker).map((r) => r.entity_id).sort();
}

// Award notices in a span, read once and matched per company (the same rule as /v1/changes).
function awardRows(db, from, until) {
  return db.prepare(`SELECT source_id, external_id, event_type, event_time, title, severity, detail_json, source_url FROM events
    WHERE entity_id = ? AND source_id IN (${CH.AWARD_SOURCES.map(() => "?").join(",")}) AND event_time >= ? AND event_time <= ?`)
    .all(CH.AWARD_ENTITY, ...CH.AWARD_SOURCES, dateOf(from), until)
    .map(({ detail_json, ...r }) => ({ ...r, detail: JSON.parse(detail_json) }));
}

// Only full scores count: a provisional one (a record set did not answer, e.g. the DOL API outage of December 2026)
// can move for reasons that are not about the company, so it is neither a signal nor the baseline for the next one.
function scoreOf(payload) {
  const s = payload && payload.score;
  if (!s || typeof s.value !== "number") return null;
  if (s.status && s.status !== "ok") return null;
  return { value: s.value, band: s.band || null };
}

// Every signal for one company in [from, until], each with its domain, date, severity and citation.
function points(db, reg, entity, from, until, awards) {
  const out = [];
  const evs = db.prepare(`SELECT source_id, external_id, event_type, event_time, title, severity, source_url FROM events
    WHERE entity_id = ? AND event_time >= ? AND event_time <= ? ORDER BY event_time`).all(entity, dateOf(from), until);
  for (const e of evs) {
    const domain = EVENT_DOMAIN[e.event_type];
    if (!domain) continue;
    out.push({ domain, date: dateOf(e.event_time), severity: SEV[e.severity] ? e.severity : "low", title: e.title, source_id: e.source_id, event_type: e.event_type,
      source_url: e.source_url, ref: `event:${e.source_id}:${e.external_id}` });
  }
  const m = CH.awardMatcher(reg, entity);
  if (m) {
    for (const a of awards) {
      const on = m.match(a);
      if (!on) continue;
      out.push({ domain: "federal_award", date: dateOf(a.event_time), severity: SEV[a.severity] ? a.severity : "low", title: a.title, source_id: a.source_id, event_type: a.event_type,
        source_url: a.source_url, ref: `award:${a.source_id}:${a.external_id}`, matched_on: on });
    }
  }
  // Supplier score: compare each recorded answer with the one before it (the first in the span needs one before it).
  const snaps = db.prepare(`SELECT id, payload_json, first_seen_at FROM entity_snapshots WHERE entity_id = ? AND service_id = ? AND kind = ? AND first_seen_at <= ? ORDER BY id`)
    .all(entity, SUPPLIER_SERVICE, SUPPLIER_KIND, until);
  let prev = null;
  for (const s of snaps) {
    let cur = null;
    try { cur = scoreOf(JSON.parse(s.payload_json)); } catch { cur = null; }
    if (!cur) continue;
    if (prev && s.first_seen_at >= from) {
      const delta = cur.value - prev.value;
      const worse = BAND_ORDER.indexOf(cur.band) > BAND_ORDER.indexOf(prev.band) && BAND_ORDER.indexOf(prev.band) >= 0;
      const better = BAND_ORDER.indexOf(cur.band) < BAND_ORDER.indexOf(prev.band) && BAND_ORDER.indexOf(cur.band) >= 0;
      if (Math.abs(delta) >= 5 || worse || better) {
        const severity = delta <= -15 || worse ? "high" : delta <= -5 ? "medium" : "low";
        out.push({ domain: "supplier_risk", date: dateOf(s.first_seen_at), severity, title: `Supplier score ${prev.value} -> ${cur.value}${cur.band ? ` (${cur.band})` : ""}`,
          source_id: SUPPLIER_SERVICE, event_type: delta < 0 || worse ? "score_down" : "score_up", source_url: null, ref: `snapshot:${s.id}` });
      }
    }
    prev = cur;
  }
  // Public attention: weekly pageviews against the median of the 12 weeks before.
  const look = new Date(Date.parse(from) - 13 * 7 * DAY).toISOString();
  const pv = db.prepare(`SELECT observation_time, metric_value, source_url FROM observations WHERE entity_id = ? AND metric_name = 'pageviews_weekly'
    AND observation_time >= ? AND observation_time <= ? ORDER BY observation_time`).all(entity, dateOf(look), until);
  for (let i = 8; i < pv.length; i++) {
    if (pv[i].observation_time < dateOf(from)) continue;
    const before = pv.slice(Math.max(0, i - 12), i).map((r) => r.metric_value).sort((a, b) => a - b);
    const med = before[Math.floor(before.length / 2)];
    const v = pv[i].metric_value;
    if (med > 0 && v >= SPIKE_FACTOR * med && v >= SPIKE_MIN) {
      out.push({ domain: "public_attention", date: dateOf(pv[i].observation_time), severity: v >= 5 * med ? "high" : "medium",
        title: `Wikipedia pageviews ${Math.round(v).toLocaleString("en-US")} in the week, ${Math.round((v / med) * 10) / 10}x the 12-week median`,
        source_id: "wikimedia", event_type: "pageview_spike", source_url: pv[i].source_url, ref: `observation:wikimedia:${entity}:${pv[i].observation_time}` });
    }
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0));
  return out;
}

// Signals within windowDays of the first signal of each cluster; only clusters with two or more domains are kept.
function cluster(pts, windowDays) {
  const out = [];
  let i = 0;
  while (i < pts.length) {
    const start = pts[i].date;
    let j = i;
    while (j < pts.length && days(start, pts[j].date) <= windowDays) j++;
    const members = pts.slice(i, j);
    const domains = [...new Set(members.map((p) => p.domain))].sort();
    if (domains.length >= 2) out.push({ start, end: members[members.length - 1].date, domains, members });
    i = j;
  }
  return out;
}

function pairsOf(domains) {
  const out = [];
  for (let a = 0; a < domains.length; a++) for (let b = a + 1; b < domains.length; b++) out.push(`${domains[a]}+${domains[b]}`);
  return out;
}

const rarityOf = (rate) => (rate < 0.2 ? "rare" : rate < 1 ? "uncommon" : "common");

// How often each pair of domains shared a cluster across the registry's companies in the year before `until`.
const baseCache = new Map();
function baseRates(db, reg, until, windowDays, nowMs = Date.now()) {
  const key = `${dateOf(until)}|${windowDays}`;
  const hit = baseCache.get(key);
  if (hit && nowMs - hit.at < BASE_TTL_MS) return hit.value;
  const from = new Date(Date.parse(until) - BASE_DAYS * DAY).toISOString();
  const ents = companies(reg);
  const awards = awardRows(db, from, until);
  const pairCounts = {};
  const domainCounts = {};
  const companiesWith = {};
  for (const e of ents) {
    const pts = points(db, reg, e, from, until, awards);
    const seen = new Set();
    for (const p of pts) {
      domainCounts[p.domain] = (domainCounts[p.domain] || 0) + 1;
      seen.add(p.domain);
    }
    for (const d of seen) companiesWith[d] = (companiesWith[d] || 0) + 1;
    for (const c of cluster(pts, windowDays)) for (const p of pairsOf(c.domains)) pairCounts[p] = (pairCounts[p] || 0) + 1;
  }
  const value = { from, until, window_days: windowDays, companies: ents.length, pair_counts: pairCounts, domain_counts: domainCounts, companies_with: companiesWith };
  baseCache.set(key, { at: nowMs, value });
  if (baseCache.size > 20) baseCache.delete(baseCache.keys().next().value);
  return value;
}

function intArg(body, k, def, lo, hi) {
  const v = body[k];
  if (v === undefined || v === null) return def;
  if (!Number.isInteger(v) || v < lo || v > hi) throw new ClientError(400, "invalid_input", `field '${k}' must be an integer from ${lo} to ${hi}`, { field: k });
  return v;
}

function query(db, reg, body, now = new Date()) {
  if (typeof body.entity_id !== "string" || !body.entity_id.trim()) throw new ClientError(400, "invalid_input", "field 'entity_id' is required (an entity_id or any identifier the registry resolves)", { field: "entity_id" });
  const r = registry.resolveOne(reg, body.entity_id);
  if (!r.entity_id) throw new ClientError(400, r.code, r.message, { field: "entity_id" });
  const entity = r.entity_id;
  const view = registry.view(reg, entity);
  if (view.entity_type !== "company" || !view.identifiers.ticker) {
    throw new ClientError(400, "not_a_company", `'${body.entity_id}' is ${view.name} (${view.entity_type}); correlation covers the registry's companies: ${companies(reg).join(", ")}`, { field: "entity_id", valid: companies(reg) });
  }
  const until = CH.isoArg(body, "until", false) || now.toISOString();
  const since = CH.isoArg(body, "since", false) || new Date(Date.parse(until) - DEFAULT_DAYS * DAY).toISOString();
  if (since >= until) throw new ClientError(400, "invalid_input", "field 'since' must be before 'until' (default now)", { field: "since" });
  if (Date.parse(until) - Date.parse(since) > MAX_SPAN_DAYS * DAY) throw new ClientError(400, "invalid_input", `the span from 'since' to 'until' is at most ${MAX_SPAN_DAYS} days`, { field: "since" });
  const windowDays = intArg(body, "window_days", 14, 1, 60);
  const limit = intArg(body, "limit", 20, 1, 50);

  const pts = points(db, reg, entity, since, until, awardRows(db, since, until));
  const base = baseRates(db, reg, until, windowDays, now.getTime());
  const recentFrom = dateOf(new Date(Date.parse(until) - RECENT_DAYS * DAY).toISOString());
  const clusters = cluster(pts, windowDays).map((c) => {
    const pairs = pairsOf(c.domains).map((p) => {
      const n = base.pair_counts[p] || 0;
      const rate = base.companies ? Math.round((n / base.companies) * 1000) / 1000 : 0;
      return { pair: p, clusters_in_base_year: n, per_company_year: rate, rarity: rarityOf(rate) };
    });
    const rarity = pairs.reduce((m, p) => (RARITY[p.rarity] > RARITY[m] ? p.rarity : m), "common");
    const severity = sevMax(c.members);
    const span = days(c.start, c.end);
    const labels = c.domains.map((d) => DOMAINS[d]);
    const rarest = pairs.slice().sort((a, b) => a.per_company_year - b.per_company_year)[0];
    return {
      cluster_id: `${entity}:${c.start}:${c.domains.join("+")}`,
      start: c.start, end: c.end, span_days: span, recent: c.end >= recentFrom,
      domains: c.domains, severity, rarity,
      notability: SEV[severity] + RARITY[rarity] + (c.domains.length - 2),
      pairs,
      statement: `${labels.slice(0, -1).join(", ")}${labels.length > 1 ? " and " : ""}${labels[labels.length - 1]} within ${span} day${span === 1 ? "" : "s"} (${c.start} to ${c.end}). `
        + `Across the ${base.companies} registry companies in the year before ${dateOf(until)}, ${rarest.pair.replace("+", " with ")} shared a ${windowDays}-day window ${rarest.clusters_in_base_year} time${rarest.clusters_in_base_year === 1 ? "" : "s"} (${rarest.per_company_year} per company-year): ${rarest.rarity}. `
        + "These records fall close together in time; that is a correlation, not evidence that one caused the other.",
      relation: "co-occurrence",
      members: c.members.slice(0, MAX_MEMBERS),
      members_total: c.members.length,
    };
  });
  clusters.sort((a, b) => b.notability - a.notability || (a.end < b.end ? 1 : a.end > b.end ? -1 : 0));
  const recent = clusters.filter((c) => c.recent);
  const reasons = [];
  let level = "none";
  for (const c of recent) {
    if (c.rarity === "rare" && c.severity === "high") { level = "elevated"; reasons.push(`${c.cluster_id}: a rare pairing with a high-severity record`); }
    else if (c.rarity !== "common" || c.severity === "high") {
      if (level === "none") level = "watch";
      reasons.push(`${c.cluster_id}: ${c.rarity !== "common" ? `${c.rarity} pairing` : "high-severity record"}`);
    }
  }
  const byDomain = {};
  for (const p of pts) byDomain[p.domain] = (byDomain[p.domain] || 0) + 1;
  const notes = [];
  const missing = Object.keys(DOMAINS).filter((d) => !base.companies_with[d]);
  if (missing.length) notes.push(`No registry company had a ${missing.map((d) => DOMAINS[d]).join(", ")} in the base year, so those domains cannot cluster yet.`);
  if (!db.prepare("SELECT 1 FROM entity_snapshots WHERE entity_id = ? AND service_id = ? AND kind = ? LIMIT 1").get(entity, SUPPLIER_SERVICE, SUPPLIER_KIND)) {
    notes.push("No supplier score has been recorded for this company yet (scores are recorded as they are asked for), so supplier_risk has no signals.");
  }
  if (clusters.length > limit) notes.push(`${limit} of ${clusters.length} clusters shown ('limit').`);
  return {
    entity: { entity_id: entity, name: view.name, entity_type: view.entity_type, identifiers: { ticker: view.identifiers.ticker, lei: view.identifiers.lei, cik: view.identifiers.cik, uei: view.identifiers.uei } },
    entity_resolution: { input: body.entity_id, entity_id: entity, matched_on: r.matched_on || null },
    window: { since, until },
    window_days: windowDays,
    interpretation: "Correlation, not causation: a cluster says records from different domains fell within a few days of each other, and how unusual that pairing is across the registry. It does not say one caused the other, or that anything will follow.",
    summary: {
      signals: pts.length, signals_by_domain: byDomain, clusters: clusters.length, recent_clusters: recent.length,
      early_warning: { level, looks_back_days: RECENT_DAYS, reasons: reasons.slice(0, 10) },
    },
    clusters: clusters.slice(0, limit),
    base_rates: {
      from: base.from, until: base.until, window_days: windowDays, companies: base.companies,
      rarity_rule: "per company-year: under 0.2 rare, under 1 uncommon, else common",
      pair_counts: base.pair_counts,
    },
    domains: DOMAINS,
    not_counted: "10-K and 10-Q filings (scheduled) and the services' own scored briefs (computed from these same records).",
    notes,
  };
}

module.exports = { query, points, cluster, pairsOf, baseRates, rarityOf, DOMAINS, EVENT_DOMAIN, _baseCache: baseCache };
