// The shared `verified` block (pocket-agentic-envelope/3 since plan Batch 1.3, 2026-12-06; docs/envelope/ in the repo)
// for the PMIC packs. v3 adds, per evidence item, the publisher's authority type, the publish date where the record
// is itself a publication, the SHA-256 of the raw payload the collector parsed and the series' signed cross-check
// status; and `findings`: a brief's headline and each of its inputs (materiality from the input's share of the
// weight), an overview's briefs, an event feed's or packet's medium and high severity events, token verdicts.
// Additive: built from the answer the route already returns, plus two hub lookups the pack already caches
// (entities for the company's SEC CIK, sources for publisher names and tiers).
//   brief:    a company brief is about the company (company:sec-cik:<cik>, else company:pmic:<id>); every other
//             brief is about its topic (topic:pmic-<pack>:<vertical>), linked to the countries asked for.
//   overview: the company or the pack's topic overview; facts and scores of several briefs, so not_scored.
//   events:   the company or the pack's event feed; not_scored.
//   tools/address (crypto): the address, not_scored.
// PMIC scores read against each vertical's own labels (a high score can mean "calm" or "heating"), so the
// shared scale is null and the label carries the meaning. Signed input attestations stay in `attestation`;
// attestation_ref is null because a brief cites many series, each with its own envelope.
"use strict";

const C = require("./verified-core");

// Data-quality flags that say something is missing or unverified (the rest describe the data, e.g. sharp_move).
const GAP_FLAGS = {
  insufficient_data: ["too few inputs have a current reading", "no score"],
  inputs_pending: ["some inputs have not been collected yet", "left out of the score"],
  partial_coverage: ["under 75% of the input weight has a reading", "confidence reduced"],
  stale_data: ["at least one input is older than its usual release cycle", "may not reflect the latest release"],
  cross_source_mismatch: ["an input disagrees with its cross-check source", "read that input with care"],
  single_source: ["no second source to cross-check", "not independently confirmed"],
};

// method, scope, limitations (v2 fields); stale only from the brief's own stale_data flags (null where nothing is checked).
const SIGNAL = "A PMIC score summarizes public data series against the vertical's own labels; it is not a forecast, and a high score can mean calm or heating depending on the vertical.";
const FACTS = "Lists dated public records as published; it does not judge them.";
const v2 = (ctx, route, method, scope, lims, stale = null) => ({
  method: { id: method, version: ctx.version },
  freshness: { stale },
  coverage: { scope },
  limitations: lims,
});
const briefStale = (out) => {
  if ((out.risk_flags || []).includes("stale_data")) return true;
  if ((out.inputs || []).some((m) => (m.risk_flags || []).includes("stale_data"))) return true;
  return (out.inputs || []).length ? false : null;
};

// What kind of authority each hub source is (v3 evidence.authority_type). A test checks every source in
// config/sources.json has a line here.
const AUTHORITY = {
  fred: "aggregator", bls: "statistical_agency", bea: "statistical_agency", sec: "issuer_disclosure", openfda: "regulator",
  worldbank: "aggregator", ecb: "central_bank", fdic: "regulator", cfpb: "regulator", wikimedia: "secondary", ctgov: "registry",
  cpsc: "regulator", nhtsa: "regulator", fec: "regulator", lda: "legislature", usaspending: "government", sam: "government", canadabuys: "government", pinksheet: "aggregator",
  treasury: "government", fema: "government", usgs: "government", nws: "government", cisa: "government", nvd: "government",
  cdc: "government", eia: "statistical_agency", census: "statistical_agency", pokt: "onchain_record", nifc: "government",
  noaa: "government", tsa: "government", imf: "aggregator", fedreg: "government", cms: "government", secftd: "regulator",
  releases: "statistical_agency", polymarket: "market_venue", oecd: "aggregator", fdawl: "regulator", fdamfg: "regulator", supplychain: "regulator", congress: "legislature",
  echo: "regulator", irs990: "statistical_agency", sec13f: "regulator", chainrpc: "onchain_record", sectreasury: "issuer_disclosure", cftc: "regulator",
  nfip: "government", stormev: "government", warn: "government", dolwhd: "regulator", dolosha: "regulator", doj: "government", ftc: "regulator", eiaapi: "statistical_agency", eqcanada: "government", eccc: "government", cwfis: "government",
  ukgov: "government", ted: "government", austender: "government", eurostat: "statistical_agency", asic: "regulator",
};
// Sources whose event date is the day the record was published (a filing, a rule, a warning letter, a bill, a
// release); for the others (a recall's start, a disaster declaration) the date is when it happened, not when it
// was published, so published_at stays null.
const PUBLISHED_ON_EVENT_DATE = new Set(["sec", "fedreg", "fdawl", "congress", "releases", "sec13f", "sam", "canadabuys", "doj", "ftc", "ukgov", "ted", "austender"]);
// A finding's materiality from an input's share of the brief's weight: a quarter or more is high, a tenth medium.
const materialityOf = (share) => (share >= 0.25 ? "high" : share >= 0.1 ? "medium" : "low");
const SEVERITY_MATERIALITY = { high: "high", medium: "medium" };
const MAX_FINDINGS = 20;

const packTopic = (pack) => `pmic-${String(pack.service_id).replace(/^pmic-/, "").replace(/-signals$/, "")}`;
const rights = (tier) => (tier === 1 || tier === 2 ? "permitted_for_derived_output" : "pending_review");

function companySubject(entity, cik) {
  const e = entity || {};
  // A US state or territory or Canadian province or territory (us-tx, ca-bc): ISO 3166-2 (US-TX, CA-BC).
  if (e.entity_type === "geography" && /^[a-z]{2}-[a-z]{2}$/.test(String(e.entity_id))) {
    const iso = String(e.entity_id).toUpperCase();
    return { kind: "jurisdiction", id: C.id("jurisdiction", "iso-3166-2", iso), name: e.name || null, identifiers: { pmic_entity_id: e.entity_id, iso_3166_2: iso } };
  }
  // An EIA-930 grid region (grid-tex, Batch 7.1): an electricity market area, eia-930:<region code>.
  if (e.entity_type === "geography" && /^grid-[a-z0-9]+$/.test(String(e.entity_id))) {
    const code = String(e.entity_id).slice(5).toUpperCase();
    return { kind: "market", id: C.id("market", "eia-930", code), name: e.name || null, identifiers: { pmic_entity_id: e.entity_id, eia_930_region: code } };
  }
  return {
    kind: "company",
    id: cik ? C.id("company", "sec-cik", String(cik).padStart(10, "0")) : C.id("company", "pmic", e.entity_id),
    name: e.name || null,
    identifiers: { pmic_entity_id: e.entity_id, ...(e.ticker ? { ticker: e.ticker } : {}), ...(e.industry ? { industry: e.industry } : {}), ...(cik ? { sec_cik: String(cik).padStart(10, "0") } : {}),
      ...(e.identifiers && e.identifiers.lei ? { lei: e.identifiers.lei } : {}), ...(e.identifiers && e.identifiers.isin ? { isin: e.identifiers.isin } : {}) },
  };
}

function topicSubject(pack, name, title, countries) {
  return {
    kind: "topic",
    id: C.id("topic", packTopic(pack), name),
    name: title || name,
    identifiers: { pack: pack.service_id, ...(name !== "overview" && name !== "events" ? { vertical: name } : {}) },
    links: (countries || []).filter((c) => /^[a-z]{2}$/.test(c)).map((c) => C.link("covers", C.id("jurisdiction", "iso3166", c), null)),
  };
}

// sources: Map source_id -> {name, tier} from the hub's /v1/sources (empty when the hub didn't answer).
// prov: Map series_id -> {fetch_time, raw_sha256} from the hub's /v1/explain answers; verify: Map series_id ->
// verification_status from the answer's own `attestation` block.
function seriesEvidence(m, sources, prov = new Map(), verify = new Map()) {
  const s = sources.get(m.source) || {};
  const p = (m.series_id && prov.get(m.series_id)) || {};
  return C.evidence({
    source_ref: m.series_id || m.url,
    title: m.label || m.series_id,
    publisher: s.name || m.source || "unknown",
    url: m.citation_url || m.url,
    observation_time: m.value ? m.value.as_of : m.as_of,
    source_tier: s.tier ?? null,
    rights_status: rights(s.tier),
    retrieved_at: p.fetch_time || null,
    content_hash: p.raw_sha256 || null,
    authority_type: AUTHORITY[m.source] || null,
    verification_status: (m.series_id && verify.get(m.series_id)) || null,
  });
}

const verifyMap = (out) => new Map(((out.attestation && out.attestation.series) || []).map((x) => [x.series_id, x.verification_status]));

function briefEvidence(out, sources, prov) {
  const members = [...(out.inputs || []), ...(out.watch || [])].filter((m) => m && m.series_id);
  const cites = (out.citations || []).filter((c) => c && (c.series_id || c.url));
  const verify = verifyMap(out);
  return [...members, ...cites].map((m) => seriesEvidence(m, sources, prov, verify));
}

// A brief's findings: the headline (the score and label, citing every input) and each input that has a reading,
// heaviest first; an input's materiality is its share of the scored weight. Watch items are context (low).
function briefFindings(out, ev) {
  const refs = ev.map((e) => e.source_ref);
  const inputs = (out.inputs || []).filter((m) => m && m.series_id);
  const pending = (out.pending_inputs || []).length;
  const scored = inputs.filter((m) => m.score !== null && m.score !== undefined);
  const total = scored.reduce((a, m) => a + (m.weight || 1), 0);
  const head = {
    finding_id: "headline",
    statement: out.summary || `${out.title || out.vertical}: ${out.label || out.status}`,
    field: null,
    materiality: "high",
    confidence: out.confidence || null,
    evidence_refs: refs,
    sources_expected: inputs.length ? inputs.length + pending : refs.length,
  };
  const per = [...scored].sort((a, b) => (b.weight || 1) - (a.weight || 1)).map((m) => ({
    finding_id: `input:${m.series_id}`,
    statement: m.summary || `${m.label}: ${m.score}`,
    field: `inputs[${m.series_id}]`,
    materiality: materialityOf(total ? (m.weight || 1) / total : 0),
    confidence: m.confidence || null,
    evidence_refs: [m.series_id],
    sources_expected: 1,
  }));
  const watch = (out.watch || []).filter((m) => m && m.series_id && m.summary).map((m) => ({
    finding_id: `watch:${m.series_id}`, statement: m.summary, field: `watch[${m.series_id}]`, materiality: "low", confidence: m.confidence || null, evidence_refs: [m.series_id], sources_expected: 1,
  }));
  return [head, ...per, ...watch].slice(0, MAX_FINDINGS);
}

// Event-shaped findings: one per cited record (events that share a source URL share it) with a medium or high
// severity event, at the highest severity it carries; most severe first, then in the answer's own order.
function eventFindings(list, prefix) {
  const best = new Map();
  for (const x of list) {
    if (!SEVERITY_MATERIALITY[x.severity] || !x.ref) continue;
    const had = best.get(x.ref);
    if (!had || (x.severity === "high" && had.severity !== "high")) best.set(x.ref, had ? { ...had, severity: "high" } : x);
  }
  return [...best.values()]
    .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "high" ? -1 : 1))
    .slice(0, MAX_FINDINGS)
    .map((x) => ({ finding_id: `${prefix}:${x.ref}`, statement: x.title, field: x.field, materiality: SEVERITY_MATERIALITY[x.severity], confidence: null, evidence_refs: [x.ref], sources_expected: 1 }));
}

function briefGaps(out) {
  const g = [];
  for (const f of out.risk_flags || []) if (GAP_FLAGS[f]) g.push(C.gap("brief", `${f}: ${GAP_FLAGS[f][0]}`, GAP_FLAGS[f][1]));
  for (const m of out.inputs || []) for (const f of m.risk_flags || []) if (GAP_FLAGS[f]) g.push(C.gap(`inputs.${m.series_id}`, `${f}: ${GAP_FLAGS[f][0]}`, GAP_FLAGS[f][1]));
  for (const p of out.pending_inputs || []) g.push(C.gap(`inputs.${p.series_id}`, "not collected yet", "excluded from the score", "fills in after the collector's next backfill"));
  const a = out.attestation && out.attestation.summary;
  if (a && a.series) {
    const unchecked = (a.missing || 0) + (a.stale || 0) + (a.invalid || 0);
    if (unchecked) g.push(C.gap("attestation", `${unchecked} of ${a.series} cited series have no current signed cross-check (${a.missing || 0} none, ${a.stale || 0} stale, ${a.invalid || 0} invalid)`, "those inputs are not independently confirmed", "see attestation.series"));
  }
  return g;
}

function briefAssessment(out) {
  const status = out.status === "ok" ? "ok" : out.status === "insufficient_data" ? "insufficient_data" : "not_scored";
  const share = out.coverage && typeof out.coverage.weight_share === "number" ? out.coverage.weight_share * 100 : null;
  return C.assessment({ status, native_status: out.status, score: out.score, scale: null, label: out.label, confidence: out.confidence, coverage_pct: share });
}

function asOfBrief(out) {
  return C.newest([
    ...(out.inputs || []).map((m) => m.value && m.value.as_of),
    ...(out.citations || []).map((c) => c.as_of),
    ...(out.drivers || []).map((d) => d.as_of || d.event_time),
  ]);
}

/**
 * ctx: { pack, version, cik (company CIK or null), sources (Map), countries (requested, or null) }
 */
function forBrief(out, ctx, nowMs = Date.now()) {
  const subject = out.entity && out.entity.entity_id ? companySubject(out.entity, ctx.cik) : topicSubject(ctx.pack, out.vertical, out.title, ctx.countries);
  const ev = briefEvidence(out, ctx.sources, ctx.provenance);
  return C.build({
    service: ctx.pack.service_id, version: ctx.version, route: "/v1/brief", nowMs,
    ...v2(ctx, "/v1/brief", `${ctx.pack.service_id}:${out.vertical}`, `One brief (${out.vertical}${out.horizon ? `, ${out.horizon}` : ""}) of ${ctx.pack.service_id}.`, [SIGNAL], briefStale(out)),
    subject, as_of: asOfBrief(out),
    assessment: briefAssessment(out),
    evidence: ev, moreRoute: "/v1/catalog",
    findings: briefFindings(out, ev),
    gaps: briefGaps(out),
  });
}

function forOverview(out, ctx, nowMs = Date.now()) {
  const subject = out.entity && out.entity.entity_id ? companySubject(out.entity, ctx.cik) : topicSubject(ctx.pack, "overview", `${ctx.pack.service_id} overview`, null);
  const thin = (out.briefs || []).filter((b) => b.status !== "ok").map((b) => C.gap(`briefs.${b.vertical}`, `${b.status}: not enough current data to score this brief`, "no score for it in this overview"));
  return C.build({
    service: ctx.pack.service_id, version: ctx.version, route: "/v1/overview", nowMs,
    ...v2(ctx, "/v1/overview", null, `Every brief of ${ctx.pack.service_id} at once, without their inputs.`, [SIGNAL]),
    subject, as_of: null,
    assessment: C.notScored(`${out.count} brief${out.count === 1 ? "" : "s"}`),
    evidence: [],
    evidence_more: out.count ? { route: "/v1/brief", count: out.count, note: "Each brief lists its own inputs and sources; ask for one with {vertical}." } : null,
    // One finding per scored brief; its sources are behind /v1/brief, so none are cited here.
    findings: (out.briefs || []).filter((b) => b.status === "ok").slice(0, MAX_FINDINGS).map((b) => ({
      finding_id: `brief:${b.vertical}`, statement: b.summary || `${b.title}: ${b.label}`, field: `briefs[${b.vertical}]`, materiality: "medium", confidence: b.confidence || null, evidence_refs: [], sources_expected: null,
    })),
    gaps: thin,
  });
}

function forEvents(out, ctx, nowMs = Date.now()) {
  const events = out.events || [];
  const subject = ctx.entity ? companySubject(ctx.entity, ctx.cik) : topicSubject(ctx.pack, "events", `${ctx.pack.service_id} events`, null);
  return C.build({
    service: ctx.pack.service_id, version: ctx.version, route: "/v1/events", nowMs,
    ...v2(ctx, "/v1/events", null, `Dated events from ${ctx.pack.service_id}'s public sources.`, [FACTS]),
    subject, as_of: C.newest(events.map((e) => e.event_time)),
    assessment: C.notScored(`${events.length} event${events.length === 1 ? "" : "s"}`),
    evidence: events.filter((e) => e.source_url).map((e) => {
      const s = ctx.sources.get(e.source_id) || {};
      return C.evidence({ source_ref: e.source_url, title: e.title || e.event_type, publisher: s.name || e.source_id, url: e.source_url, retrieved_at: e.fetch_time, observation_time: e.event_time, source_tier: s.tier ?? null, rights_status: rights(s.tier),
        authority_type: AUTHORITY[e.source_id] || null, published_at: PUBLISHED_ON_EVENT_DATE.has(e.source_id) ? e.event_time : null, content_hash: e.raw_sha256 || null });
    }),
    findings: eventFindings(events.map((e, i) => ({ severity: e.severity, ref: e.source_url, title: e.title || e.event_type, field: `events[${i}]` })), "event"),
    moreRoute: "/v1/events",
  });
}

function forAddress(out, ctx, nowMs = Date.now()) {
  const a = String(out.address);
  const evm = out.type === "evm" && /^0x[0-9a-fA-F]{40}$/.test(a);
  return C.build({
    service: ctx.pack.service_id, version: ctx.version, route: "/v1/tools/address", nowMs,
    ...v2(ctx, "/v1/tools/address", null, "The format of one address string; no on-chain read.", ["A valid format says nothing about who controls the address or whether it is safe."]),
    subject: { kind: "wallet", id: evm ? C.id("wallet", "evm-address", a.toLowerCase()) : C.id("wallet", String(out.type || "unknown").replace(/_/g, "-"), a), name: null, identifiers: { address: a, format: String(out.type || "unknown") } },
    as_of: null,
    assessment: C.notScored(out.valid ? "valid format" : "invalid format"),
    evidence: [],
    findings: [],
  });
}

// evidence packet: about the company when the entity is one (ticker), else the pack's topic for that entity;
// one evidence item per cited event on the page; a gap per source that is stale or failed, and for truncation.
const packetRef = (i) => `${i.source_id}:${i.evidence_hash.slice(0, 16)}`;
function forEvidencePacket(out, ctx, nowMs = Date.now()) {
  const s = out.subject || {};
  const subject = s.ticker && ctx.entity
    ? companySubject(ctx.entity, ctx.cik)
    : { ...topicSubject(ctx.pack, `evidence-${s.entity_id}`, `${s.name || s.entity_id} evidence packet`, null), identifiers: { pack: ctx.pack.service_id, pmic_entity_id: s.entity_id } };
  const items = out.items || [];
  const gaps = (out.coverage || []).filter((c) => c.status === "stale" || c.status === "failed")
    .map((c) => C.gap(`source:${c.source_id}`, c.note || c.status, "items from this source may be missing"));
  if (out.complete === false && !gaps.length) gaps.push(C.gap("window", "the hub list limit was reached before the start of the window", "older items may be missing", "narrow the window or pass kinds"));
  return C.build({
    service: ctx.pack.service_id, version: ctx.version, route: "/v1/evidence-packet", nowMs,
    ...v2(ctx, "/v1/evidence-packet", null, "Dated, cited regulatory and public events for one entity in one window.", [FACTS]),
    coverage: { scope: "Dated, cited regulatory and public events for one entity in one window.", sources_unavailable: (out.coverage || []).filter((c) => c.status === "stale" || c.status === "failed").length },
    subject, as_of: C.newest(items.map((i) => i.date)),
    assessment: C.notScored(`${out.items_total} item${out.items_total === 1 ? "" : "s"}${out.window ? `, ${out.window.from} to ${out.window.to}` : ""}`),
    evidence: items.filter((i) => i.url).map((i) => {
      const src = ctx.sources.get(i.source_id) || {};
      return C.evidence({ source_ref: packetRef(i), title: i.title || i.kind, publisher: src.name || i.source_name, url: i.url, retrieved_at: i.fetched_at, observation_time: i.date, source_tier: src.tier ?? null, rights_status: rights(src.tier),
        authority_type: AUTHORITY[i.source_id] || null, published_at: PUBLISHED_ON_EVENT_DATE.has(i.source_id) ? i.date : null, content_hash: i.raw_sha256 || null });
    }),
    findings: eventFindings(items.filter((i) => i.url).map((i, n) => ({ severity: i.severity, ref: packetRef(i), title: i.title || i.kind, field: `items[${n}]` })), "item"),
    gaps,
    moreRoute: "/v1/evidence-packet",
  });
}

// changes (Batch 2.4): about the company when the entity is one, else the pack's topic for that entity. Evidence: each
// cited row (new value, revised value, event, award); findings: events and awards by severity, then revisions.
function forChanges(out, ctx, nowMs = Date.now()) {
  const e = out.entity || {};
  const subject = ctx.entity && ctx.entity.ticker
    ? companySubject(ctx.entity, ctx.cik)
    : { ...topicSubject(ctx.pack, `changes-${e.entity_id}`, `${e.name || e.entity_id} changes`, null), identifiers: { pack: ctx.pack.service_id, pmic_entity_id: e.entity_id } };
  const ev = [];
  const seen = new Set();
  const add = (x) => { if (x.url && !seen.has(x.source_ref)) { seen.add(x.source_ref); ev.push(x); } };
  const src = (id) => ctx.sources.get(id) || {};
  for (const d of out.data_changes || []) add({ source_ref: d.latest.source_url, title: `${d.label}: ${d.latest.period || d.latest.observation_time}`, source_id: d.source_id, url: d.latest.source_url, retrieved_at: d.latest.fetched_at, observation_time: d.latest.observation_time });
  for (const r of out.revisions || []) add({ source_ref: r.source_url, title: `${r.label}: ${r.period || r.observation_time} revised`, source_id: r.source_id, url: r.source_url, retrieved_at: r.revised_at, observation_time: r.observation_time });
  for (const x of [...(out.events || []), ...(out.awards || [])]) add({ source_ref: x.source_url, title: x.title || x.event_type, source_id: x.source_id, url: x.source_url, retrieved_at: x.fetch_time, observation_time: x.event_time });
  const s = out.summary || {};
  const parts = [`${s.data_changes || 0} new data`, `${s.revisions || 0} revised`, `${s.events || 0} events`, ...(s.awards !== undefined ? [`${s.awards} awards`] : []), ...(s.answer_changes !== undefined ? [`${s.answer_changes} changed answers`] : [])];
  const findings = [
    ...eventFindings([...(out.events || []), ...(out.awards || [])].map((x, i) => ({ severity: x.severity, ref: x.source_url, title: x.title || x.event_type, field: i < (out.events || []).length ? `events[${i}]` : `awards[${i - (out.events || []).length}]` })), "change"),
    ...(out.revisions || []).filter((r) => r.source_url).slice(0, 5).map((r, i) => ({ finding_id: `revision:${r.series_id}:${r.observation_time}`, statement: `${r.label} for ${r.period || r.observation_time} revised from ${r.previous_value} to ${r.value}${r.change_pct === null ? "" : ` (${r.change_pct}%)`}`, field: `revisions[${i}]`, materiality: "medium", confidence: null, evidence_refs: [r.source_url], sources_expected: 1 })),
  ].slice(0, MAX_FINDINGS);
  const gaps = (out.notes || []).filter((n) => /shown|not visible|not included/.test(n)).map((n, i) => C.gap(`changes:${i}`, n, "some changes in the window may be missing from this answer"));
  return C.build({
    service: ctx.pack.service_id, version: ctx.version, route: "/v1/changes", nowMs,
    ...v2(ctx, "/v1/changes", null, "What changed about one entity in one window: new periods, revised values, dated events, awards and changed service answers, each from a row the hub holds.", [FACTS, "A change is reported when the hub first held it; a source that publishes late moves its change later, never earlier."]),
    subject, as_of: out.window ? out.window.until : null,
    assessment: C.notScored(`${parts.join(", ")}${out.window ? ` since ${out.window.since.slice(0, 10)}` : ""}`),
    evidence: ev.map((x) => {
      const so = src(x.source_id);
      return C.evidence({ source_ref: x.source_ref, title: x.title, publisher: so.name || x.source_id, url: x.url, retrieved_at: x.retrieved_at, observation_time: x.observation_time, source_tier: so.tier ?? null, rights_status: rights(so.tier),
        authority_type: AUTHORITY[x.source_id] || null, published_at: null, content_hash: null });
    }),
    findings,
    gaps,
    moreRoute: "/v1/changes",
  });
}

// correlation (Batch 4.1): one finding per cluster (its statement, which says it is a correlation), citing each member
// record that has a URL; the early-warning level is the assessment's summary, never a score.
function forCorrelation(out, ctx, nowMs = Date.now()) {
  const e = out.entity || {};
  const subject = ctx.entity && ctx.entity.ticker
    ? companySubject(ctx.entity, ctx.cik)
    : { ...topicSubject(ctx.pack, `correlate-${e.entity_id}`, `${e.name || e.entity_id} correlation`, null), identifiers: { pack: ctx.pack.service_id, pmic_entity_id: e.entity_id } };
  const ev = [];
  const seen = new Set();
  const src = (id) => ctx.sources.get(id) || {};
  for (const c of out.clusters || []) {
    for (const m of c.members || []) {
      if (!m.source_url || seen.has(m.source_url)) continue;
      seen.add(m.source_url);
      const so = src(m.source_id);
      ev.push(C.evidence({ source_ref: m.source_url, title: m.title, publisher: so.name || m.source_id, url: m.source_url, retrieved_at: null, observation_time: m.date,
        source_tier: so.tier ?? null, rights_status: rights(so.tier), authority_type: AUTHORITY[m.source_id] || null, published_at: null, content_hash: null }));
    }
  }
  const findings = (out.clusters || []).slice(0, MAX_FINDINGS).map((c, i) => ({
    finding_id: `cluster:${c.cluster_id}`, statement: c.statement, field: `clusters[${i}]`, materiality: SEVERITY_MATERIALITY[c.severity] || "low",
    confidence: null, evidence_refs: (c.members || []).map((m) => m.source_url).filter(Boolean), sources_expected: (c.members || []).length,
  }));
  const s = out.summary || {};
  const w = s.early_warning || {};
  return C.build({
    service: ctx.pack.service_id, version: ctx.version, route: "/v1/correlate", nowMs,
    ...v2(ctx, "/v1/correlate", null, "Which records from different domains fell close together in time for one company, and how unusual each pairing is across the registry.",
      [FACTS, "Correlation, not causation: a cluster never says one record caused another or that anything will follow."]),
    subject, as_of: out.window ? out.window.until : null,
    assessment: C.notScored(`early warning ${w.level || "none"}: ${s.clusters || 0} clusters, ${s.recent_clusters || 0} in the last ${w.looks_back_days || 30} days, from ${s.signals || 0} signals`),
    evidence: ev,
    findings,
    gaps: (out.notes || []).map((n, i) => C.gap(`correlate:${i}`, n, "some signals may be missing, so a cluster may be missing too")),
    moreRoute: "/v1/correlate",
  });
}

// token risk: one token is about that token (asset:caip19), several about the pack's token-risk topic; one evidence
// item per covered token (its on-chain reads at the stated block); a gap per token that was not covered or had gaps.
const CHAIN_IDS = { ethereum: 1, arbitrum: 42161, base: 8453, optimism: 10, polygon: 137 };
function forTokenRisk(out, ctx, nowMs = Date.now()) {
  const rows = out.results || [];
  const covered = rows.filter((r) => r.verdict);
  const one = rows.length === 1 && covered.length === 1 ? covered[0] : null;
  const subject = one
    ? { kind: "asset", id: C.id("asset", "caip19", `eip155:${CHAIN_IDS[one.chain]}/erc20:${one.token}`), name: one.symbol || null, identifiers: { chain: one.chain, address: one.token } }
    : topicSubject(ctx.pack, "token-risk", "Token control and exit risk", null);
  const gaps = [];
  for (const r of rows) {
    if (!r.verdict) gaps.push(C.gap(`token:${r.asset || r.input.address}`, r.status, r.status === "not_covered" ? "queued for the next run" : "outside this route's chains"));
    else for (const g of r.gaps || []) gaps.push(C.gap(`${r.asset}:${g}`, "the check could not be read", "confidence is partial"));
  }
  return C.build({
    service: ctx.pack.service_id, version: ctx.version, route: "/v1/token-risk", nowMs,
    ...v2(ctx, "/v1/token-risk", "pmic-crypto-token-risk", "Control and exit risk of the tokens asked for, from on-chain reads at a stated block.", ["Control facts (admin, owner, mint rights) describe what a key can do, not what it will do."]),
    subject, as_of: C.newest(covered.map((r) => r.observed_at)),
    assessment: one ? C.assessment({ status: "ok", native_status: one.verdict, label: one.verdict }) : C.notScored(`${covered.length} of ${rows.length} tokens covered`),
    evidence: covered.map((r) => C.evidence({ source_ref: `onchain:${r.asset}@${r.block}`, title: `${r.symbol || r.asset}: on-chain reads at block ${r.block}`,
      publisher: "Pocket Network public RPC (on-chain reads on the operator's collector)", retrieved_at: r.observed_at, observation_time: r.observed_at, source_tier: 1, rights_status: "permitted_for_derived_output",
      authority_type: "onchain_record" })),
    // One finding per covered token: high and elevated verdicts are material, low and unknown are context.
    findings: covered.slice(0, MAX_FINDINGS).map((r) => ({ finding_id: `token:${r.asset}`, statement: `${r.symbol || r.asset}: ${r.verdict} control and exit risk`, field: `results[${r.asset}]`,
      materiality: r.verdict === "high" ? "high" : r.verdict === "elevated" ? "medium" : "low", confidence: typeof r.confidence === "object" ? r.confidence : null, evidence_refs: [`onchain:${r.asset}@${r.block}`], sources_expected: 1 })),
    gaps,
  });
}

module.exports = { forBrief, forOverview, forEvents, forAddress, forEvidencePacket, forTokenRisk, forChanges, forCorrelation, packTopic, AUTHORITY };
