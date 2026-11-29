// The shared `verified` block (pocket-agentic-envelope/2, docs/envelope/ in the repo) for treasury-capital-score.
// Owner decision 2026-11-29: TCS-6 joins the envelope through an additive revision of the paid schema (optional
// `verified`, like attestation and wallet_exit before it); scores and stored reports do not change. The block is
// added when a report is served, never stored, so golden fixtures and report hashes are untouched.
// Same mapping as capital-integrity-dossier's plan block (test/verified.test.js checks they agree): subject
// protocol:tcs6:<entity_id> linked to its included EVM treasury wallets; evidence from source_manifest (internal_only
// dropped, max 50); gaps from data_gaps; attestation_ref from attestation.
"use strict";

const C = require("./verified-core");

const SERVICE = "treasury-capital-score";
const RESCORE_S = 12 * 3600; // the pipeline re-scores every 12 hours (collector runs 07:07 and 19:07 UTC)
const CHAIN_IDS = {
  ethereum: 1, optimism: 10, bnb: 56, gnosis: 100, polygon: 137, sonic: 146, monad: 143, mantle: 5000,
  base: 8453, plasma: 9745, arbitrum: 42161, avalanche: 43114, linea: 59144,
};
const STATUS = { eligible: "ok", provisional: "provisional", insufficient_data: "insufficient_data", ineligible: "ineligible" };

function subject(report, bundle) {
  const e = report.entity || {};
  const links = [];
  for (const c of (((bundle || {}).governance || {}).wallet_controls || [])) {
    const cid = CHAIN_IDS[String(c.chain || "").toLowerCase()];
    if (!cid || c.perimeter !== "include" || !/^0x[0-9a-fA-F]{40}$/.test(c.address || "")) continue;
    links.push(C.link("treasury_wallet", C.caip10(cid, c.address), null));
  }
  return {
    kind: "protocol", id: C.id("protocol", "tcs6", e.entity_id), name: e.name || null,
    identifiers: { tcs6_entity_id: e.entity_id, ...(e.entity_type ? { entity_type: e.entity_type } : {}), ...(e.peer_cohort ? { peer_cohort: e.peer_cohort } : {}) },
    links,
  };
}

function attestationRef(report) {
  const a = report.attestation;
  if (!a) return null;
  const p = a.payload || {};
  const key = (a.verification_detail || "").match(/key (\S+)/);
  return { attestation_id: p.attestation_id || null, key_id: key ? key[1] : null, payload_hash: p.evidence_manifest_hash || a.payload_hash || null, verification_status: a.verification_status };
}

// report: the served report (after stampEntitlement); bundle: its evidence bundle or null.
function withVerified(report, bundle, version, nowMs = Date.now()) {
  const o = report.overall_score || {};
  const c = report.confidence || {};
  const manifest = Array.isArray(report.source_manifest) && report.source_manifest.length ? report.source_manifest : ((bundle || {}).sources || []);
  const lims = [];
  if (typeof report.disclaimer === "string" && report.disclaimer.trim()) lims.push(report.disclaimer.trim());
  if (o.status === "provisional") lims.push("Provisional: some inputs are partial; read data_gaps before relying on the score.");
  if (o.status === "insufficient_data") lims.push("No score: too little verified evidence for this entity.");
  const asOfMs = Date.parse(String(report.as_of || ""));
  const v = C.build({
    service: SERVICE, version, route: "/v1/tcs6/score", nowMs,
    method: { id: "tcs-6", version: o.method_version || null },
    subject: subject(report, bundle),
    as_of: report.as_of,
    assessment: C.assessment({
      status: STATUS[o.status] || "not_scored", native_status: o.status || null, score: o.score,
      scale: o.score === null || o.score === undefined ? null : C.SCALE_0_100, label: o.decision_band || null,
      confidence: c, coverage_pct: o.coverage_pct,
    }),
    evidence: manifest.filter((s) => s && s.source_ref).map((s) => C.evidence(s)),
    moreRoute: "/v1/tcs6/score",
    evidence_more: null,
    gaps: (report.data_gaps || []).filter((g) => g && g.field).map((g) => C.gap(g.field, g.reason || "not stated", g.impact || "not stated", g.remediation)),
    attestation_ref: attestationRef(report),
    freshness: { refresh_after: Number.isFinite(asOfMs) ? new Date(asOfMs + RESCORE_S * 1000).toISOString() : null },
    coverage: { scope: "One protocol's treasury: holdings, obligations, governance, flows and exit liquidity, scored on six dimensions with hard gates." },
    limitations: lims,
  });
  if (v.evidence_more) v.evidence_more = { route: "/v1/tcs6/score", count: v.evidence_more.count, note: "source_manifest in this response lists every source." };
  return { ...report, verified: v };
}

module.exports = { withVerified, subject };
