// The shared `verified` block (pocket-agentic-envelope/2, docs/envelope/ in the repo) for the PMIC packs.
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

// v2: method, scope, limitations; stale only from the brief's own stale_data flags (null where nothing is checked).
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

const packTopic = (pack) => `pmic-${String(pack.service_id).replace(/^pmic-/, "").replace(/-signals$/, "")}`;
const rights = (tier) => (tier === 1 || tier === 2 ? "permitted_for_derived_output" : "pending_review");

function companySubject(entity, cik) {
  const e = entity || {};
  return {
    kind: "company",
    id: cik ? C.id("company", "sec-cik", String(cik).padStart(10, "0")) : C.id("company", "pmic", e.entity_id),
    name: e.name || null,
    identifiers: { pmic_entity_id: e.entity_id, ...(e.ticker ? { ticker: e.ticker } : {}), ...(e.industry ? { industry: e.industry } : {}), ...(cik ? { sec_cik: String(cik).padStart(10, "0") } : {}) },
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
function seriesEvidence(m, sources) {
  const s = sources.get(m.source) || {};
  return C.evidence({
    source_ref: m.series_id || m.url,
    title: m.label || m.series_id,
    publisher: s.name || m.source || "unknown",
    url: m.citation_url || m.url,
    observation_time: m.value ? m.value.as_of : m.as_of,
    source_tier: s.tier ?? null,
    rights_status: rights(s.tier),
  });
}

function briefEvidence(out, sources) {
  const members = [...(out.inputs || []), ...(out.watch || [])].filter((m) => m && m.series_id);
  const cites = (out.citations || []).filter((c) => c && (c.series_id || c.url));
  return [...members, ...cites].map((m) => seriesEvidence(m, sources));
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
  return C.build({
    service: ctx.pack.service_id, version: ctx.version, route: "/v1/brief", nowMs,
    ...v2(ctx, "/v1/brief", `${ctx.pack.service_id}:${out.vertical}`, `One brief (${out.vertical}${out.horizon ? `, ${out.horizon}` : ""}) of ${ctx.pack.service_id}.`, [SIGNAL], briefStale(out)),
    subject, as_of: asOfBrief(out),
    assessment: briefAssessment(out),
    evidence: briefEvidence(out, ctx.sources), moreRoute: "/v1/catalog",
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
      return C.evidence({ source_ref: e.source_url, title: e.title || e.event_type, publisher: s.name || e.source_id, url: e.source_url, retrieved_at: e.fetch_time, observation_time: e.event_time, source_tier: s.tier ?? null, rights_status: rights(s.tier) });
    }),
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
  });
}

// evidence packet: about the company when the entity is one (ticker), else the pack's topic for that entity;
// one evidence item per cited event on the page; a gap per source that is stale or failed, and for truncation.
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
      return C.evidence({ source_ref: `${i.source_id}:${i.evidence_hash.slice(0, 16)}`, title: i.title || i.kind, publisher: src.name || i.source_name, url: i.url, retrieved_at: i.fetched_at, observation_time: i.date, source_tier: src.tier ?? null, rights_status: rights(src.tier) });
    }),
    gaps,
    moreRoute: "/v1/evidence-packet",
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
      publisher: "Pocket Network public RPC (on-chain reads on the operator's collector)", retrieved_at: r.observed_at, observation_time: r.observed_at, source_tier: 1, rights_status: "permitted_for_derived_output" })),
    gaps,
  });
}

module.exports = { forBrief, forOverview, forEvents, forAddress, forEvidencePacket, forTokenRisk, packTopic };
