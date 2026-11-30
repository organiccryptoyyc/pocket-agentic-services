// The shared `verified` block (pocket-agentic-envelope/2, docs/envelope/ in the repo) for agent-trust.
// Additive: built from the response each route already returns. Each live lookup the route made (RDAP, DNS, the
// TLS handshake, the screening list, the explorer or RPC) becomes one evidence item, retrieved when the answer was
// computed (the cache time, not the response time).
"use strict";

const C = require("./verified-core");
const { POCKET_RPC_HOSTS, BLOCKSCOUT_HOSTS } = require("./checks");

const SERVICE = "agent-trust";
const CHAIN_IDS = { eth: 1, base: 8453, arbitrum: 42161, polygon: 137 };
const OK = "permitted_for_derived_output";

const rdap = (d, at) => C.evidence({ source_ref: `rdap:${d}`, title: `RDAP registration record for ${d}`, publisher: "RDAP (rdap.org bootstrap to the registry)", url: `https://rdap.org/domain/${encodeURIComponent(d)}`, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK });
const dns = (d, at) => C.evidence({ source_ref: `dns:${d}`, title: `DNS records for ${d} (MX, TXT, A, _dmarc)`, publisher: "Public DNS (live lookup)", retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK });
const tls = (d, at) => C.evidence({ source_ref: `tls:${d}:443`, title: `TLS certificate presented by ${d}:443`, publisher: "TLS handshake (live)", url: `https://${d}/`, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK });

// v2 per route: the method, how long the answer is cached (refresh_after = as_of + cache time), scope and
// limitations. Cache times are the ones server.js passes to cached().
const NOT_PROOF = "A low score or a warning describes public signals; it is not proof of fraud or wrongdoing, and a high score is not a guarantee.";
const V2 = {
  "/v1/domain-trust": { cache_s: 3600, scope: "One domain: registration (RDAP) and DNS records. No connection to the site.", lim: [NOT_PROOF] },
  "/v1/brand-verify": { cache_s: 900, scope: "One domain: the TLS certificate it presents and its registration, compared with the brand name given.", lim: [NOT_PROOF] },
  "/v1/seller-trust": { cache_s: 900, scope: "One seller URL: registration, DNS and TLS of its host.", lim: [NOT_PROOF] },
  "/v1/sanctions-check": { cache_s: 21600, scope: "One name or address searched as text in the U.S. Consolidated Screening List.", lim: ["No match is not a clearance: names are matched as text and wallets are not clustered."] },
  "/v1/reputation": { cache_s: 300, scope: "One EVM address on one chain: on-chain history, verified source and ENS name.", lim: [NOT_PROOF] },
  "/v1/action-preflight": { cache_s: null, scope: "One proposed EVM transaction: its decoded call, a simulation on the latest block, the stated intent, and screening of every counterparty and the token.", lim: ["A simulation runs on the latest block: state can change before the transaction lands, and a clean simulation does not guarantee safety.", "Sanctions screening is an exact-address match on the OFAC SDN list; no wallet clustering.", NOT_PROOF] },
  "/v1/preflight": { cache_s: null, scope: "Every check that applies to the one counterparty given (domain or URL, address and chain, name).", lim: [NOT_PROOF, "unknown never counts as pass; not_available checks are left out of the verdict."] },
};
const ACTION = {
  pass: ["no_action", "No check failed or warned. Apply your own policy before acting."],
  warn: ["review", "At least one check warned. Read the warning checks before acting."],
  fail: ["escalate", "A check failed. Do not rely on this counterparty without a human review."],
  unknown: ["review", "At least one check could not be completed, so this is not a pass. Retry or review."],
};
const SELLER = { trusted: "pass", proceed_with_caution: "warn", high_risk: "fail" };

function v2Extras(route, out, at, version) {
  const x = V2[route];
  const decision = route === "/v1/preflight" || route === "/v1/action-preflight" ? out.verdict : route === "/v1/seller-trust" ? SELLER[out.recommendation] || null : null;
  const a = decision && ACTION[decision];
  const refresh = x.cache_s ? new Date(Date.parse(at) + x.cache_s * 1000).toISOString() : null;
  const unavailable = route === "/v1/preflight" || route === "/v1/action-preflight" ? (out.checks || []).filter((c) => c.result === "unknown").length : null;
  return {
    decision,
    extras: {
      method: { id: `agent-trust${route.replace("/v1/", "-")}`, version },
      freshness: { refresh_after: refresh, stale: out.cache ? !!out.cache.stale : null },
      coverage: { scope: x.scope, sources_unavailable: unavailable },
      limitations: route === "/v1/action-preflight" && out.notes && out.notes.length ? [...x.lim, ...out.notes] : x.lim,
      recommended_action: a ? C.action(a[0], a[1]) : null,
    },
  };
}

function domainSubject(d) {
  return { kind: "domain", id: C.domainId(d), name: d, identifiers: { domain: d } };
}

function domainGaps(r) {
  const out = [];
  if (r && r.registration && r.registration.registered === false) out.push(C.gap("registration", "RDAP has no record for this domain", "the score is 0"));
  if (r && r.certificate && r.certificate.error) out.push(C.gap("certificate", String(r.certificate.error), "certificate signals are missing"));
  return out;
}

// out: the response the route already built (withMeta applied). Returns out plus `verified`.
function withVerified(route, out, version, nowMs = Date.now()) {
  const at = new Date(nowMs - ((out.cache && out.cache.age_ms) || 0)).toISOString();
  if (!V2[route]) return out;
  const { decision, extras } = v2Extras(route, out, (route === "/v1/preflight" || route === "/v1/action-preflight") && out.as_of ? out.as_of : at, version);
  const base = { service: SERVICE, version, route, as_of: at, nowMs, ...extras };
  let v;
  if (route === "/v1/domain-trust") {
    v = C.build({ ...base, subject: domainSubject(out.domain),
      assessment: C.assessment({ status: "ok", score: out.trust_score, scale: C.SCALE_0_100 }),
      evidence: [rdap(out.domain, at), dns(out.domain, at)], gaps: domainGaps(out) });
  } else if (route === "/v1/brand-verify") {
    v = C.build({ ...base, subject: domainSubject(out.domain),
      assessment: C.assessment({ status: "ok", score: out.brand_verify_score, scale: C.SCALE_0_100, label: out.brand_name ? (out.brand_name_match ? "brand name matches" : "brand name does not match") : null }),
      evidence: [tls(out.domain, at), rdap(out.domain, at)], gaps: domainGaps(out) });
  } else if (route === "/v1/seller-trust") {
    const h = out.hostname;
    v = C.build({ ...base, subject: { ...domainSubject(h), identifiers: { domain: h, url: out.url } },
      assessment: C.assessment({ status: "ok", native_status: out.recommendation, score: out.seller_trust_score, scale: C.SCALE_0_100, label: out.recommendation, decision }),
      evidence: [rdap(h, at), dns(h, at), tls(h, at)],
      gaps: domainGaps({ certificate: out.certificate_trust && out.certificate_trust.certificate }) });
  } else if (route === "/v1/sanctions-check") {
    // A screening query is an address or a name, with no chain: an EVM address is keyed chain-free.
    const q = String(out.query);
    const subject = /^0x[0-9a-fA-F]{40}$/.test(q)
      ? { kind: "wallet", id: C.id("wallet", "evm-address", q.toLowerCase()), name: null, identifiers: { address: q } }
      : { kind: "topic", id: C.id("topic", "csl-name", encodeURIComponent(q.toLowerCase())), name: q, identifiers: { query: q } };
    v = C.build({ ...base, subject,
      assessment: C.notScored(out.sanctioned ? `${out.match_count} screening list match${out.match_count === 1 ? "" : "es"}` : "no screening list match"),
      evidence: [C.evidence({ source_ref: "csl", title: "U.S. Consolidated Screening List search (OFAC SDN and 10+ other U.S. lists)", publisher: "International Trade Administration (data.trade.gov)", url: "https://www.trade.gov/consolidated-screening-list", retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK })],
      gaps: [C.gap("match_scope", "the list is searched by name or address text, not by wallet clustering", "an address that is not listed verbatim returns no match", "screen the owner's name as well")] });
  } else if (route === "/v1/reputation") {
    const cid = CHAIN_IDS[out.chain];
    const explorer = out.coverage === "full" && BLOCKSCOUT_HOSTS[out.chain];
    const host = explorer || POCKET_RPC_HOSTS[out.chain];
    v = C.build({ ...base,
      subject: { kind: "wallet", id: cid ? C.caip10(cid, out.address) : C.id("wallet", "evm-address", String(out.address).toLowerCase()), name: out.ens_name || null, identifiers: { chain: out.chain, address: out.address } },
      assessment: C.assessment({ status: "ok", native_status: out.coverage, score: out.reputation_score, scale: C.SCALE_0_100, coverage_pct: out.score_max_possible }),
      evidence: [explorer
        ? C.evidence({ source_ref: `blockscout:${out.chain}:${out.address}`, title: `Block explorer record for ${out.address}`, publisher: "Blockscout", url: `https://${host}/address/${out.address}`, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK })
        : C.evidence({ source_ref: `rpc:${out.chain}:${out.address}`, title: `On-chain code, nonce and balance of ${out.address}`, publisher: "Pocket Network public RPC", url: `https://${host}`, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK }),
      ...(!explorer && out.is_contract && out.is_verified !== null
        ? [C.evidence({ source_ref: `sourcify:${cid}:${out.address}`, title: `Sourcify verified-source record for ${out.address}`, publisher: "Sourcify", url: `https://sourcify.dev/server/v2/contract/${cid}/${out.address}`, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK })]
        : []),
      ...(!explorer && out.ens_name
        ? [C.evidence({ source_ref: `ens:${out.ens_name}`, title: `Ethereum ENS reverse record ${out.ens_name}, resolved forward to ${out.address}`, publisher: "ENS registry (Ethereum), via Pocket Network public RPC", url: `https://${POCKET_RPC_HOSTS.eth}`, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK })]
        : [])],
      gaps: out.coverage === "full" ? [] : [C.gap("explorer_signals", "explorer signals (reputation flag, scam flag, public tags) are not available for this chain or the explorer did not answer; verified source comes from Sourcify and the name from ENS", `basic score, at most ${out.score_max_possible}`)] });
  } else if (route === "/v1/action-preflight") {
    const t = out.transaction || {};
    const d = out.decoded || {};
    const cid = t.chain_id;
    const w = (a) => C.caip10(cid, a);
    const links = [C.link("sender", w(t.from), SERVICE), C.link("target_contract", w(t.to), SERVICE)];
    if (d.recipient && d.recipient !== t.to) links.push(C.link("recipient", w(d.recipient), SERVICE));
    if (d.spender) links.push(C.link("spender", w(d.spender), SERVICE));
    if (d.token) links.push(C.link("token", C.id("asset", "caip19", `eip155:${cid}/erc20:${d.token}`), "pmic-crypto-signals"));
    const ev = [];
    if (out.simulation) ev.push(C.evidence({ source_ref: `rpc:${t.chain}:eth_simulateV1@${out.simulation.block}`, title: `Simulation of the call on ${t.chain} at block ${out.simulation.block} (eth_simulateV1, transfer tracing)`, publisher: "Pocket Network public RPC", url: `https://${POCKET_RPC_HOSTS[t.chain]}`, retrieved_at: out.as_of, observation_time: out.as_of, source_tier: 1, rights_status: OK }));
    ev.push(C.evidence({ source_ref: "ofac-sdn", title: "OFAC Specially Designated Nationals list, digital currency address ids", publisher: "U.S. Treasury, Office of Foreign Assets Control", url: "https://ofac.treasury.gov/specially-designated-nationals-and-blocked-persons-list-sdn-human-readable-lists", retrieved_at: out.as_of, observation_time: out.as_of, source_tier: 1, rights_status: OK }));
    ev.push(C.evidence({ source_ref: `rpc:${t.chain}:reputation`, title: "On-chain activity of the main counterparty", publisher: t.chain === "eth" ? "Blockscout, or Pocket Network public RPC as fallback" : "Pocket Network public RPC", url: `https://${POCKET_RPC_HOSTS[t.chain]}`, retrieved_at: out.as_of, observation_time: out.as_of, source_tier: 1, rights_status: OK }));
    if ((out.checks || []).some((c) => c.id === "token_risk" && c.result !== "not_available")) ev.push(C.evidence({ source_ref: `pmic-crypto-signals:token-risk:${d.token}`, title: "Token control and exit risk (on-chain reads on the operator's collector)", publisher: "pmic-crypto-signals (Pocket service, same operator)", retrieved_at: out.as_of, observation_time: out.as_of, source_tier: 2, rights_status: OK }));
    const gaps = (out.checks || []).filter((c) => c.result === "unknown" || c.result === "not_available")
      .map((c) => C.gap(c.id, c.summary, c.result === "unknown" ? "the verdict cannot be pass while this check is unknown" : "left out of the verdict"));
    const sig = out.signature;
    v = C.build({ ...base, as_of: out.as_of,
      subject: { kind: "transaction", id: C.id("transaction", `eip155`, `${cid}:${String(t.call_hash || "").replace(/^sha256:/, "")}`), name: d.kind ? String(d.kind).replace(/_/g, " ") : null, identifiers: { chain: t.chain, from: t.from, to: t.to, call_hash: t.call_hash }, links },
      assessment: C.assessment({ status: out.verdict === "unknown" ? "insufficient_data" : "ok", native_status: out.verdict, label: out.verdict, decision }),
      evidence: ev, gaps,
      attestation_ref: { attestation_id: t.call_hash || null, key_id: sig ? sig.key_id : null, payload_hash: sig ? sig.payload_hash : null, verification_status: sig ? "valid" : "missing" } });
  } else if (route === "/v1/preflight") {
    const s = out.subject || {};
    const cid = CHAIN_IDS[s.chain];
    const ids = { ...(s.domain ? { domain: s.domain } : {}), ...(s.url ? { url: s.url } : {}), ...(s.address ? { address: s.address } : {}), ...(s.chain ? { chain: s.chain } : {}), ...(s.name ? { name: s.name } : {}) };
    const subject = s.domain ? { ...domainSubject(s.domain), identifiers: ids }
      : s.address ? { kind: "wallet", id: cid ? C.caip10(cid, s.address) : C.id("wallet", "address", s.address), name: s.name || null, identifiers: ids }
      : { kind: "topic", id: C.id("topic", "csl-name", encodeURIComponent(String(s.name).toLowerCase())), name: s.name, identifiers: ids };
    // Evidence covers every source the call read, including checks left out under `since`.
    const ev = [];
    if (s.domain) {
      ev.push(rdap(s.domain, at), dns(s.domain, at), tls(s.domain, at));
      ev.push(C.evidence({ source_ref: `brand-protection:${s.domain}`, title: `Brand Protection stored lookalike findings for ${s.domain}`, publisher: "brand-protection (Pocket service, same operator)", retrieved_at: at, observation_time: at, source_tier: 2, rights_status: OK }));
    }
    if (s.name) ev.push(C.evidence({ source_ref: "csl", title: "U.S. Consolidated Screening List search (OFAC SDN and 10+ other U.S. lists)", publisher: "International Trade Administration (data.trade.gov)", url: "https://www.trade.gov/consolidated-screening-list", retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK }));
    if (s.address) ev.push(C.evidence({ source_ref: "ofac-sdn", title: "OFAC Specially Designated Nationals list, digital currency address ids", publisher: "U.S. Treasury, Office of Foreign Assets Control", url: "https://ofac.treasury.gov/specially-designated-nationals-and-blocked-persons-list-sdn-human-readable-lists", retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK }));
    if (s.address && cid) ev.push(C.evidence({ source_ref: `rpc:${s.chain}:${s.address}`, title: `On-chain activity of ${s.address}`, publisher: s.chain === "eth" ? "Blockscout, or Pocket Network public RPC as fallback" : "Pocket Network public RPC", url: `https://${POCKET_RPC_HOSTS[s.chain]}`, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK }));
    const gaps = (out.checks || []).filter((c) => c.result === "unknown" || c.result === "not_available")
      .map((c) => C.gap(c.id, c.summary, c.result === "unknown" ? "the verdict cannot be pass while this check is unknown" : "left out of the verdict"));
    if (s.address) gaps.push(C.gap("sanctions_address_scope", "exact-address match on the OFAC SDN list; no wallet clustering", "funds one hop away from a listed wallet are not flagged"));
    v = C.build({ ...base, as_of: out.as_of, subject,
      assessment: C.assessment({ status: out.verdict === "unknown" ? "insufficient_data" : "ok", native_status: out.verdict, label: out.verdict, decision }),
      evidence: ev, gaps });
  } else {
    return out;
  }
  return { ...out, verified: v };
}

module.exports = { withVerified, CHAIN_IDS };
