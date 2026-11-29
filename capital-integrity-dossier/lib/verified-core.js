// pocket-agentic-envelope/2: the shared builder for the `verified` block (docs/envelope/README.md).
// v2 = every v1 field unchanged, plus request_id, method, assessment.decision, freshness, coverage, limitations and
// recommended_action. Risk, confidence, coverage, freshness and attestation validity stay separate fields.
// This file is the canonical copy. Each service vendors it unchanged as lib/verified-core.js (a test in each
// service checks the copy is byte-identical) and keeps its own field mapping in lib/verified.js.
// No dependencies, no network. Every value comes from the response the service already built.
"use strict";

const { domainToASCII } = require("node:url");
const { randomUUID } = require("node:crypto");

const SCHEMA = "pocket-agentic-envelope/2";
const MAX_LIMITATIONS = 10;
const DECISIONS = new Set(["pass", "warn", "fail", "unknown"]);
const ACTIONS = new Set(["no_action", "review", "recheck_later", "escalate"]);
// Every answer in the family says this; services add their own lines after it.
const BASE_LIMITATION = "Informational only: not authorization to sign, pay or execute anything (a wallet or policy engine decides), and not investment, legal or compliance advice.";
const MAX_EVIDENCE = 50;
const MAX_LINKS = 50;
const STATUSES = new Set(["ok", "provisional", "insufficient_data", "ineligible", "not_scored"]);
const RIGHTS = new Set(["permitted_for_derived_output", "licensed_for_display", "internal_only", "pending_review"]);
const VERIFICATION = new Set(["valid", "invalid", "missing", "stale"]);
const TS = /^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]+)?)?(Z|[+-][0-9]{2}:[0-9]{2}))?$/;

const ts = (x) => (typeof x === "string" && TS.test(x) ? x : null);
const num = (x) => (typeof x === "number" && Number.isFinite(x) ? x : null);
const pct = (x) => (num(x) === null ? null : Math.max(0, Math.min(100, x)));

// The newest valid timestamp of a list (dates and date-times compare by their UTC instant).
function newest(list) {
  let best = null;
  let bestMs = -Infinity;
  for (const x of list) {
    const t = ts(x);
    if (!t) continue;
    const ms = Date.parse(t.length === 10 ? `${t}T00:00:00Z` : t);
    if (Number.isFinite(ms) && ms > bestMs) {
      best = t;
      bestMs = ms;
    }
  }
  return best;
}

// The oldest valid timestamp of a list.
function oldest(list) {
  let best = null;
  let bestMs = Infinity;
  for (const x of list) {
    const t = ts(x);
    if (!t) continue;
    const ms = Date.parse(t.length === 10 ? `${t}T00:00:00Z` : t);
    if (Number.isFinite(ms) && ms < bestMs) {
      best = t;
      bestMs = ms;
    }
  }
  return best;
}

// Subject ids: <kind>:<namespace>:<value>; the value may not contain white space.
const clean = (v) => String(v).trim().replace(/\s+/g, "_");
const id = (kind, ns, value) => `${kind}:${ns}:${clean(value)}`;
function domainId(domain) {
  const d = String(domain || "").trim().toLowerCase().replace(/\.$/, "");
  return id("domain", "dns", domainToASCII(d) || d);
}
const caip10 = (chainId, address) => id("wallet", "caip10", `eip155:${chainId}:${address}`);
const link = (rel, subjectId, service = null) => ({ rel, id: subjectId, service });

function evidence({ source_ref, title, publisher, url = null, retrieved_at = null, observation_time = null, source_tier = null, rights_status = "pending_review" }) {
  return {
    source_ref: String(source_ref),
    title: String(title || source_ref),
    publisher: String(publisher || "unknown"),
    url: typeof url === "string" && /^https?:\/\//.test(url) ? url : null,
    retrieved_at: ts(retrieved_at),
    observation_time: ts(observation_time),
    source_tier: [1, 2, 3, 4, 5].includes(source_tier) ? source_tier : null,
    rights_status: RIGHTS.has(rights_status) ? rights_status : "pending_review",
  };
}

const gap = (field, reason, impact, remediation) => ({
  field: String(field), reason: String(reason), impact: String(impact), ...(remediation ? { remediation: String(remediation) } : {}),
});

const SCALE_0_100 = Object.freeze({ min: 0, max: 100, higher_is: "better" });
function assessment({ status, native_status = null, score = null, scale = null, label = null, confidence = null, coverage_pct = null, decision = null }) {
  const c = confidence && (num(confidence.score) !== null || confidence.label)
    ? { score: pct(confidence.score), label: ["high", "medium", "low"].includes(confidence.label) ? confidence.label : null }
    : null;
  return {
    status: STATUSES.has(status) ? status : "not_scored",
    native_status: native_status === null || native_status === undefined ? null : String(native_status),
    score: num(score),
    scale: scale ? { min: scale.min, max: scale.max, higher_is: scale.higher_is } : null,
    label: label === null || label === undefined ? null : String(label),
    confidence: c,
    coverage_pct: pct(coverage_pct),
    decision: DECISIONS.has(decision) ? decision : null,
  };
}
const notScored = (label = null) => assessment({ status: "not_scored", label });

function attestationRef(a) {
  if (!a) return null;
  return {
    attestation_id: a.attestation_id || null,
    key_id: a.key_id || null,
    payload_hash: a.payload_hash || null,
    verification_status: VERIFICATION.has(a.verification_status) ? a.verification_status : "missing",
  };
}

// An informational next step. Never an authorization: authorizes_execution is always false.
const action = (code, text) => (ACTIONS.has(code) && text ? { code, text: String(text), authorizes_execution: false } : null);

/**
 * The whole block. Evidence over 50 items is cut to 50; evidence_more then points to moreRoute (or is null when
 * the service has no fuller list). Links are de-duplicated (case-insensitive) and capped at 50. as_of falls back
 * to generated_at only when the service has no observation time at all.
 */
function build({ service, version, route, subject, as_of, assessment: a, evidence: ev = [], evidence_more = null, moreRoute = null, gaps = [], attestation_ref = null,
  method = null, freshness = {}, coverage = {}, limitations = [], recommended_action = null, request_id = null, nowMs = Date.now() }) {
  const generated = new Date(nowMs).toISOString();
  const seenRefs = new Set();
  const items = ev.filter((e) => e && e.source_ref && !seenRefs.has(e.source_ref) && seenRefs.add(e.source_ref) && e.rights_status !== "internal_only");
  const seenLinks = new Set();
  const links = (subject.links || []).filter((l) => !seenLinks.has(l.id.toLowerCase()) && seenLinks.add(l.id.toLowerCase())).slice(0, MAX_LINKS);
  const seenGaps = new Set();
  const gs = gaps.filter((g) => !seenGaps.has(`${g.field}|${g.reason}`) && seenGaps.add(`${g.field}|${g.reason}`));
  const obs = items.map((e) => e.observation_time);
  const newestObs = newest(obs) || ts(as_of);
  const maxAge = num(freshness.max_age_seconds);
  const refresh = ts(freshness.refresh_after) || (maxAge !== null && maxAge > 0 ? new Date(nowMs + maxAge * 1000).toISOString() : null);
  const lims = [BASE_LIMITATION, ...limitations.filter((l) => typeof l === "string" && l.trim()).map((l) => l.trim())];
  const unavailable = num(coverage.sources_unavailable);
  return {
    schema: SCHEMA,
    request_id: typeof request_id === "string" && /^req_[0-9a-f-]{36}$/.test(request_id) ? request_id : `req_${randomUUID()}`,
    service,
    service_version: String(version),
    route,
    method: { id: method && method.id ? String(method.id) : null, version: method && method.version ? String(method.version) : null },
    subject: { kind: subject.kind, id: subject.id, name: subject.name ?? null, identifiers: subject.identifiers || {}, links },
    as_of: ts(as_of) || generated,
    generated_at: generated,
    assessment: a || notScored(),
    freshness: {
      oldest_observation: oldest(obs) || newestObs,
      newest_observation: newestObs,
      refresh_after: refresh,
      stale: typeof freshness.stale === "boolean" ? freshness.stale : null,
    },
    coverage: {
      sources_cited: items.length,
      sources_unavailable: unavailable === null ? null : Math.max(0, Math.round(unavailable)),
      scope: coverage.scope ? String(coverage.scope) : null,
    },
    evidence: items.slice(0, MAX_EVIDENCE),
    evidence_more: evidence_more || (items.length > MAX_EVIDENCE ? { route: moreRoute || route, count: items.length } : null),
    gaps: gs,
    limitations: [...new Set(lims)].slice(0, MAX_LIMITATIONS),
    recommended_action: recommended_action && recommended_action.authorizes_execution === false ? recommended_action : null,
    attestation_ref: attestationRef(attestation_ref),
  };
}

// Shared error fields (envelope v2 release): every error answer keeps its code, message and HTTP status, and gains
// request_id and retryable. Retryable = the caller may get a different answer by asking again later (rate limit,
// an upstream that did not answer, a full queue, no worker online), never for bad input.
const RETRYABLE_CODES = new Set(["upstream_unavailable", "request_not_served", "queue_full", "no_key", "rate_limited", "unavailable", "timeout"]);
function errorFields(status, code) {
  return { request_id: `req_${randomUUID()}`, retryable: status === 429 || status >= 500 || RETRYABLE_CODES.has(code) };
}
// Adds the shared error fields to an {error: {...}} body; any other body is returned unchanged.
function withErrorFields(status, obj) {
  if (!obj || !obj.error || typeof obj.error !== "object" || obj.error.request_id) return obj;
  return { ...obj, error: { ...obj.error, ...errorFields(status, obj.error.code) } };
}

module.exports = { SCHEMA, BASE_LIMITATION, SCALE_0_100, ts, num, newest, oldest, id, domainId, caip10, link, evidence, gap, assessment, notScored, attestationRef, action, build, errorFields, withErrorFields };
