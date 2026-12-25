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

// v3 (1.11.0): every evidence item says what kind of authority published it.
const rdap = (d, at) => C.evidence({ source_ref: `rdap:${d}`, title: `RDAP registration record for ${d}`, publisher: "RDAP (rdap.org bootstrap to the registry)", url: `https://rdap.org/domain/${encodeURIComponent(d)}`, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK, authority_type: "registry" });
const dns = (d, at) => C.evidence({ source_ref: `dns:${d}`, title: `DNS records for ${d} (MX, TXT, A, _dmarc)`, publisher: "Public DNS (live lookup)", retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK, authority_type: "self_reported" });
const tls = (d, at) => C.evidence({ source_ref: `tls:${d}:443`, title: `TLS certificate presented by ${d}:443`, publisher: "TLS handshake (live)", url: `https://${d}/`, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK, authority_type: "self_reported" });
const csl = (at) => C.evidence({ source_ref: "csl", title: "U.S. Consolidated Screening List search (OFAC SDN and 10+ other U.S. lists)", publisher: "International Trade Administration (data.trade.gov)", url: "https://www.trade.gov/consolidated-screening-list", retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK, authority_type: "government" });
const ofac = (at) => C.evidence({ source_ref: "ofac-sdn", title: "OFAC Specially Designated Nationals list, digital currency address ids", publisher: "U.S. Treasury, Office of Foreign Assets Control", url: "https://ofac.treasury.gov/specially-designated-nationals-and-blocked-persons-list-sdn-human-readable-lists", retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK, authority_type: "government" });
// 1.13.0: the network behind the site's address; only when IPinfo answered.
const ipinfo = (h, at) => (h && h.status === "ok" ? [C.evidence({ source_ref: `ipinfo:${h.ip}`, title: `Network and country of ${h.ip} (IP address data is powered by IPinfo)`, publisher: "IPinfo Lite (CC BY-SA 4.0)", url: "https://ipinfo.io", retrieved_at: h.looked_up_as_of || at, observation_time: h.looked_up_as_of || at, source_tier: 2, rights_status: OK, authority_type: "aggregator" })] : []);
// GLEIF: one item per LEI record read (the entity and each reported parent); the hash covers every record the
// lookup read (entity, parents, relationship and exception records), as one sha256.
const gleifRec = (e, at, published, hash) => C.evidence({ source_ref: `gleif:${e.lei}`, title: `GLEIF LEI record for ${e.legal_name} (${e.lei})`, publisher: "GLEIF (Global Legal Entity Identifier Foundation)", url: e.record_url, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK, authority_type: "registry", published_at: published, content_hash: hash || null });

// v2 per route: the method, how long the answer is cached (refresh_after = as_of + cache time), scope and
// limitations. Cache times are the ones server.js passes to cached().
const NOT_PROOF = "A low score or a warning describes public signals; it is not proof of fraud or wrongdoing, and a high score is not a guarantee.";
const V2 = {
  "/v1/domain-trust": { cache_s: 3600, scope: "One domain: registration (RDAP) and DNS records. No connection to the site.", lim: [NOT_PROOF] },
  "/v1/brand-verify": { cache_s: 900, scope: "One domain: the TLS certificate it presents and its registration, compared with the brand name given.", lim: [NOT_PROOF] },
  "/v1/seller-trust": { cache_s: 900, scope: "One seller URL: registration, DNS and TLS of its host.", lim: [NOT_PROOF] },
  "/v1/sanctions-check": { cache_s: 21600, scope: "One name or address searched as text in the U.S. Consolidated Screening List.", lim: ["No match is not a clearance: names are matched as text and wallets are not clustered."] },
  "/v1/reputation": { cache_s: 300, scope: "One EVM address on one chain: on-chain history, verified source and ENS name.", lim: [NOT_PROOF] },
  "/v1/code-trust": { cache_s: 900, scope: "One npm package version, one GitHub repository, or both: public registry facts and published security advisories. No source code is read.", lim: ["A pass is not a security audit: nothing was downloaded, installed or run, and the package's dependencies were not checked.", "Downloads and stars can be bought, and a package's repository link is written by its publisher.", NOT_PROOF] },
  "/v1/action-preflight": { cache_s: null, scope: "One proposed EVM transaction: its decoded call, a simulation on the latest block, the stated intent, and screening of every counterparty and the token.", lim: ["A simulation runs on the latest block: state can change before the transaction lands, and a clean simulation does not guarantee safety.", "Sanctions screening is an exact-address match on the OFAC SDN list; no wallet clustering.", NOT_PROOF] },
  "/v1/preflight": { cache_s: null, scope: "Every check that applies to the one counterparty given (domain or URL, address and chain, name, LEI, the payment request of a URL when asked).", lim: [NOT_PROOF, "unknown never counts as pass; not_available checks are left out of the verdict."] },
  "/v1/ownership": { cache_s: 21600, scope: "One legal entity by LEI: its GLEIF record, its direct and ultimate accounting parents (or the reason it gives for naming none), and the U.S. Consolidated Screening List for its and its parents' legal names.", lim: [NOT_PROOF, "GLEIF parents are accounting-consolidation parents reported by the entity; they are not beneficial owners, and people who own or control it are never named.", "Screening matches legal names as text; no match is not a clearance."] },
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
  const decision = route === "/v1/preflight" || route === "/v1/action-preflight" || route === "/v1/ownership" || route === "/v1/code-trust" ? out.verdict : route === "/v1/seller-trust" ? SELLER[out.recommendation] || null : null;
  const a = decision && ACTION[decision];
  const refresh = x.cache_s ? new Date(Date.parse(at) + x.cache_s * 1000).toISOString() : null;
  const unavailable = route === "/v1/preflight" || route === "/v1/action-preflight" || route === "/v1/ownership" || route === "/v1/code-trust" ? (out.checks || []).filter((c) => c.result === "unknown").length : null;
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

// --- v3 findings (1.11.0, plan Batch 2.3) ---------------------------------------------------------------------
// Every route: one headline finding (the score, verdict or match the answer gives) citing every source read. The
// check routes (/v1/preflight, /v1/action-preflight, /v1/ownership) add one finding per check that did not pass,
// citing the source that check read: fail is high materiality, warn medium, unknown low.
const MAT = { fail: "high", warn: "medium", unknown: "low" };
const ORDER = { fail: 0, warn: 1, unknown: 2 };

function checkRefs(route, c, out) {
  const s = out.subject || {};
  const t = out.transaction || {};
  const d = out.decoded || {};
  const dom = s.domain;
  const lei = route === "/v1/ownership" ? out.entity && out.entity.lei : s.lei;
  const gleifRefs = () => {
    const refs = lei ? [`gleif:${lei}`] : [];
    const data = c.data || {};
    for (const k of ["direct_parent", "ultimate_parent"]) if (data[k] && data[k].lei) refs.push(`gleif:${data[k].lei}`);
    for (const x of data.screened || []) if (x.lei) refs.push(`gleif:${x.lei}`);
    return [...new Set(refs)];
  };
  switch (c.id) {
    case "domain_registration": return [`rdap:${dom}`];
    case "dns_posture": return [`dns:${dom}`];
    case "tls_certificate": return [`tls:${dom}:443`];
    case "brand_impersonation": return [`brand-protection:${dom}`];
    case "seller_trust": return [`rdap:${dom}`, `dns:${dom}`, `tls:${dom}:443`];
    case "sanctions_name": case "sanctions_owner": return ["csl", ...(c.id === "sanctions_owner" ? gleifRefs() : [])];
    case "payment_quote": case "payment_terms": return [`x402:${dom}`];
    case "payment_payee_sanctions": return [`x402:${dom}`, "ofac-sdn"];
    case "payment_payee_reputation": return [`x402:${dom}`, ...(c.data ? ["rpc:payees"] : [])];
    case "sanctions_address": return ["ofac-sdn"];
    case "address_reputation": return [`rpc:${s.chain}:${s.address}`];
    case "counterparty_reputation": return [`rpc:${t.chain}:reputation`];
    case "token_risk": return [`pmic-crypto-signals:token-risk:${d.token}`];
    case "legal_entity": case "ownership": return gleifRefs();
    case "repo_exists": case "repo_status": case "repo_age": case "repo_activity": return [`github:${s.repo}`];
    case "package_downloads": return [`npm-downloads:${s.package}`];
    case "package_advisories": return [`github-advisories:${s.package}`];
    case "package_repo_link": case "package_exists": case "package_deprecated": case "package_age": case "package_install_scripts": case "package_provenance": return [`npm:${s.package}`];
    default: return out.simulation ? [`rpc:${t.chain}:eth_simulateV1@${out.simulation.block}`] : [];
  }
}

function checkFindings(route, out) {
  return (out.checks || []).filter((c) => MAT[c.result]).sort((a, b) => ORDER[a.result] - ORDER[b.result]).slice(0, 19)
    .map((c) => ({ finding_id: `check:${c.id}`, statement: `${c.id}: ${c.result} - ${c.summary}`, field: `checks[${c.id}]`, materiality: MAT[c.result],
      evidence_refs: checkRefs(route, c, out), verification_status: c.result === "unknown" ? "unknown" : null }));
}

function headline(route, out) {
  switch (route) {
    case "/v1/domain-trust": return out.trust_score === null ? `The registration of ${out.domain} cannot be read, so it has no trust score` : `${out.domain}: registration trust ${out.trust_score}/100 (${(out.reasons || []).slice(0, 3).join("; ")})`;
    case "/v1/brand-verify": return `${out.domain}: brand verification ${out.brand_verify_score}/100${out.brand_name ? `; the certificate ${out.brand_name_match ? "matches" : "does not match"} "${out.brand_name}"` : ""}`;
    case "/v1/seller-trust": return `${out.url}: seller trust ${out.seller_trust_score}/100, ${String(out.recommendation).replace(/_/g, " ")}`;
    case "/v1/sanctions-check": return out.sanctioned ? `"${out.query}": ${out.match_count} match${out.match_count === 1 ? "" : "es"} on the U.S. Consolidated Screening List` : `"${out.query}": no match on the U.S. Consolidated Screening List`;
    case "/v1/reputation": return `${out.address} on ${out.chain}: reputation ${out.reputation_score}/100 (${out.coverage} coverage${out.is_scam ? ", flagged as a scam" : ""})`;
    case "/v1/ownership": return out.resolved
      ? `${out.entity.legal_name} (LEI ${out.entity.lei}): ${out.verdict}; ${(out.checks || []).find((c) => c.id === "ownership").summary}`
      : `"${out.query.name}" does not resolve to one legal entity in GLEIF (${out.status}, ${out.candidates.length} candidate${out.candidates.length === 1 ? "" : "s"})`;
    case "/v1/code-trust": return `${[out.subject.package && `npm ${out.subject.package}${out.subject.version ? `@${out.subject.version}` : ""}`, out.subject.repo && `GitHub ${out.subject.repo}`].filter(Boolean).join(" and ")}: ${out.verdict}; ${out.reasons[0] || "every check that applies passed"}`;
    default: return `Verdict ${out.verdict}: ${(out.reasons || [])[0] || "every check that applies passed"}`;
  }
}

function findingsFor(route, out, evidence) {
  const head = { finding_id: "headline", statement: headline(route, out), field: null, materiality: "high", evidence_refs: evidence.map((e) => e.source_ref), sources_expected: evidence.length };
  return [head, ...checkFindings(route, out)];
}

const build3 = (route, out, args) => C.build({ ...args, findings: findingsFor(route, out, args.evidence) });

// out: the response the route already built (withMeta applied). Returns out plus `verified`.
function withVerified(route, out, version, nowMs = Date.now()) {
  const at = new Date(nowMs - ((out.cache && out.cache.age_ms) || 0)).toISOString();
  if (!V2[route]) return out;
  const { decision, extras } = v2Extras(route, out, (route === "/v1/preflight" || route === "/v1/action-preflight") && out.as_of ? out.as_of : at, version);
  const base = { service: SERVICE, version, route, as_of: at, nowMs, ...extras };
  let v;
  if (route === "/v1/domain-trust") {
    v = build3(route, out, { ...base, subject: domainSubject(out.domain),
      assessment: C.assessment({ status: "ok", score: out.trust_score, scale: C.SCALE_0_100 }),
      evidence: [rdap(out.domain, at), dns(out.domain, at), ...ipinfo(out.hosting, at)], gaps: domainGaps(out) });
  } else if (route === "/v1/brand-verify") {
    v = build3(route, out, { ...base, subject: domainSubject(out.domain),
      assessment: C.assessment({ status: "ok", score: out.brand_verify_score, scale: C.SCALE_0_100, label: out.brand_name ? (out.brand_name_match ? "brand name matches" : "brand name does not match") : null }),
      evidence: [tls(out.domain, at), rdap(out.domain, at)], gaps: domainGaps(out) });
  } else if (route === "/v1/seller-trust") {
    const h = out.hostname;
    v = build3(route, out, { ...base, subject: { ...domainSubject(h), identifiers: { domain: h, url: out.url } },
      assessment: C.assessment({ status: "ok", native_status: out.recommendation, score: out.seller_trust_score, scale: C.SCALE_0_100, label: out.recommendation, decision }),
      evidence: [rdap(h, at), dns(h, at), tls(h, at), ...ipinfo(out.hosting, at)],
      gaps: domainGaps({ certificate: out.certificate_trust && out.certificate_trust.certificate }) });
  } else if (route === "/v1/sanctions-check") {
    // A screening query is an address or a name, with no chain: an EVM address is keyed chain-free.
    const q = String(out.query);
    const subject = /^0x[0-9a-fA-F]{40}$/.test(q)
      ? { kind: "wallet", id: C.id("wallet", "evm-address", q.toLowerCase()), name: null, identifiers: { address: q } }
      : { kind: "topic", id: C.id("topic", "csl-name", encodeURIComponent(q.toLowerCase())), name: q, identifiers: { query: q } };
    v = build3(route, out, { ...base, subject,
      assessment: C.notScored(out.sanctioned ? `${out.match_count} screening list match${out.match_count === 1 ? "" : "es"}` : "no screening list match"),
      evidence: [csl(at)],
      gaps: [C.gap("match_scope", "the list is searched by name or address text, not by wallet clustering", "an address that is not listed verbatim returns no match", "screen the owner's name as well")] });
  } else if (route === "/v1/reputation") {
    const cid = CHAIN_IDS[out.chain];
    const explorer = out.coverage === "full" && BLOCKSCOUT_HOSTS[out.chain];
    const host = explorer || POCKET_RPC_HOSTS[out.chain];
    v = build3(route, out, { ...base,
      subject: { kind: "wallet", id: cid ? C.caip10(cid, out.address) : C.id("wallet", "evm-address", String(out.address).toLowerCase()), name: out.ens_name || null, identifiers: { chain: out.chain, address: out.address } },
      assessment: C.assessment({ status: "ok", native_status: out.coverage, score: out.reputation_score, scale: C.SCALE_0_100, coverage_pct: out.score_max_possible }),
      evidence: [explorer
        ? C.evidence({ source_ref: `blockscout:${out.chain}:${out.address}`, title: `Block explorer record for ${out.address}`, publisher: "Blockscout", url: `https://${host}/address/${out.address}`, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK, authority_type: "aggregator" })
        : C.evidence({ source_ref: `rpc:${out.chain}:${out.address}`, title: `On-chain code, nonce and balance of ${out.address}`, publisher: "Pocket Network public RPC", url: `https://${host}`, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK, authority_type: "onchain_record" }),
      ...(!explorer && out.is_contract && out.is_verified !== null
        ? [C.evidence({ source_ref: `sourcify:${cid}:${out.address}`, title: `Sourcify verified-source record for ${out.address}`, publisher: "Sourcify", url: `https://sourcify.dev/server/v2/contract/${cid}/${out.address}`, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK, authority_type: "aggregator" })]
        : []),
      ...(!explorer && out.ens_name
        ? [C.evidence({ source_ref: `ens:${out.ens_name}`, title: `Ethereum ENS reverse record ${out.ens_name}, resolved forward to ${out.address}`, publisher: "ENS registry (Ethereum), via Pocket Network public RPC", url: `https://${POCKET_RPC_HOSTS.eth}`, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK, authority_type: "onchain_record" })]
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
    if (out.simulation) ev.push(C.evidence({ source_ref: `rpc:${t.chain}:eth_simulateV1@${out.simulation.block}`, title: `Simulation of the call on ${t.chain} at block ${out.simulation.block} (eth_simulateV1, transfer tracing)`, publisher: "Pocket Network public RPC", url: `https://${POCKET_RPC_HOSTS[t.chain]}`, retrieved_at: out.as_of, observation_time: out.as_of, source_tier: 1, rights_status: OK, authority_type: "onchain_record" }));
    ev.push(ofac(out.as_of));
    ev.push(C.evidence({ source_ref: `rpc:${t.chain}:reputation`, title: "On-chain activity of the main counterparty", publisher: t.chain === "eth" ? "Blockscout, or Pocket Network public RPC as fallback" : "Pocket Network public RPC", url: `https://${POCKET_RPC_HOSTS[t.chain]}`, retrieved_at: out.as_of, observation_time: out.as_of, source_tier: 1, rights_status: OK, authority_type: "onchain_record" }));
    if ((out.checks || []).some((c) => c.id === "token_risk" && c.result !== "not_available")) ev.push(C.evidence({ source_ref: `pmic-crypto-signals:token-risk:${d.token}`, title: "Token control and exit risk (on-chain reads on the operator's collector)", publisher: "pmic-crypto-signals (Pocket service, same operator)", retrieved_at: out.as_of, observation_time: out.as_of, source_tier: 2, rights_status: OK, authority_type: "secondary" }));
    const gaps = (out.checks || []).filter((c) => c.result === "unknown" || c.result === "not_available")
      .map((c) => C.gap(c.id, c.summary, c.result === "unknown" ? "the verdict cannot be pass while this check is unknown" : "left out of the verdict"));
    const sig = out.signature;
    v = build3(route, out, { ...base, as_of: out.as_of,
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
      ev.push(C.evidence({ source_ref: `brand-protection:${s.domain}`, title: `Brand Protection stored lookalike findings for ${s.domain}`, publisher: "brand-protection (Pocket service, same operator)", retrieved_at: at, observation_time: at, source_tier: 2, rights_status: OK, authority_type: "secondary" }));
    }
    if (s.name) ev.push(csl(at));
    const payRan = (id) => (out.checks || []).some((c) => c.id === id && c.data);
    if (s.payment) ev.push(C.evidence({ source_ref: `x402:${s.domain}`, title: `Payment request (HTTP 402) answered by ${s.domain} to an unpaid ${s.payment.method}`, publisher: `${s.domain} (the seller)`, url: s.url, retrieved_at: out.as_of, observation_time: out.as_of, source_tier: 1, rights_status: OK, authority_type: "self_reported" }));
    if (payRan("payment_payee_reputation")) ev.push(C.evidence({ source_ref: "rpc:payees", title: "On-chain activity of the wallets the payment request names", publisher: "Pocket Network public RPC, or Blockscout for Ethereum", retrieved_at: out.as_of, observation_time: out.as_of, source_tier: 1, rights_status: OK, authority_type: "onchain_record" }));
    if (s.address || payRan("payment_payee_sanctions")) ev.push(ofac(at));
    if (s.lei) for (const c of (out.checks || []).filter((x) => x.id === "legal_entity" || x.id === "ownership")) {
      const dd = c.data || {};
      if (c.id === "legal_entity" && dd.lei) ev.push(gleifRec({ lei: dd.lei, legal_name: dd.legal_name || dd.lei, record_url: `https://search.gleif.org/#/record/${dd.lei}` }, at));
      if (c.id === "ownership") for (const k of ["direct_parent", "ultimate_parent"]) if (dd[k] && dd[k].lei && !ev.some((e) => e.source_ref === `gleif:${dd[k].lei}`)) ev.push(gleifRec({ lei: dd[k].lei, legal_name: dd[k].legal_name, record_url: `https://search.gleif.org/#/record/${dd[k].lei}` }, at));
    }
    if (s.lei && (out.checks || []).some((c) => c.id === "sanctions_owner" && c.result !== "not_available") && !s.name) ev.push(csl(at));
    if (s.address && cid) ev.push(C.evidence({ source_ref: `rpc:${s.chain}:${s.address}`, title: `On-chain activity of ${s.address}`, publisher: s.chain === "eth" ? "Blockscout, or Pocket Network public RPC as fallback" : "Pocket Network public RPC", url: `https://${POCKET_RPC_HOSTS[s.chain]}`, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK, authority_type: "onchain_record" }));
    const gaps = (out.checks || []).filter((c) => c.result === "unknown" || c.result === "not_available")
      .map((c) => C.gap(c.id, c.summary, c.result === "unknown" ? "the verdict cannot be pass while this check is unknown" : "left out of the verdict"));
    if (s.address || payRan("payment_payee_sanctions")) gaps.push(C.gap("sanctions_address_scope", "exact-address match on the OFAC SDN list; no wallet clustering", "funds one hop away from a listed wallet are not flagged"));
    v = build3(route, out, { ...base, as_of: out.as_of, subject,
      assessment: C.assessment({ status: out.verdict === "unknown" ? "insufficient_data" : "ok", native_status: out.verdict, label: out.verdict, decision }),
      evidence: ev, gaps });
  } else if (route === "/v1/ownership") {
    const e = out.entity;
    const ev = [];
    if (out.resolved) {
      const src = out.source || {};
      const hash = typeof src.content_hash === "string" ? src.content_hash.replace(/^sha256:/, "") : null;
      ev.push(gleifRec(e, at, src.golden_copy_published, hash));
      for (const p of [out.direct_parent, out.ultimate_parent]) if (p && p.status === "reported" && !ev.some((x) => x.source_ref === `gleif:${p.parent.lei}`)) ev.push(gleifRec(p.parent, at, src.golden_copy_published));
      if ((out.checks || []).some((c) => c.id === "sanctions_owner" && c.result !== "not_available")) ev.push(csl(at));
    } else {
      ev.push(C.evidence({ source_ref: "gleif:search", title: `GLEIF legal-name search for "${out.query.name}"`, publisher: "GLEIF (Global Legal Entity Identifier Foundation)", url: "https://search.gleif.org/", retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK, authority_type: "registry" }));
    }
    const links = [];
    // The envelope's one relation for an owner is "parent": the direct parent first, then the ultimate one.
    if (out.resolved) for (const p of [out.direct_parent, out.ultimate_parent]) if (p.status === "reported") links.push(C.link("parent", C.id("company", "lei", p.parent.lei), SERVICE));
    const gaps = [];
    if (out.resolved) {
      for (const [k, p] of [["direct_parent", out.direct_parent], ["ultimate_parent", out.ultimate_parent]]) {
        if (p.status === "exception") gaps.push(C.gap(k, `no parent named: ${p.meaning || p.reason}`, "the owner above this entity is not identified in GLEIF"));
        if (p.status === "not_reported") gaps.push(C.gap(k, "the entity reports no parent and no reason", "ownership is unknown"));
      }
      for (const c of (out.checks || []).filter((x) => x.result === "unknown" || x.result === "not_available")) gaps.push(C.gap(c.id, c.summary, c.result === "unknown" ? "the verdict cannot be pass while this check is unknown" : "left out of the verdict"));
    }
    v = build3(route, out, { ...base,
      subject: out.resolved
        ? { kind: "company", id: C.id("company", "lei", e.lei), name: e.legal_name, identifiers: { lei: e.lei, ...(e.registered_at ? { registration_authority: e.registered_at, registration_number: e.registered_as } : {}), jurisdiction: e.jurisdiction }, links }
        : { kind: "topic", id: C.id("topic", "gleif-name", encodeURIComponent(String(out.query.name).toLowerCase())), name: out.query.name, identifiers: { name: out.query.name, ...(out.query.country ? { country: out.query.country } : {}) } },
      assessment: out.resolved
        ? C.assessment({ status: out.verdict === "unknown" ? "insufficient_data" : "ok", native_status: out.verdict, label: out.verdict, decision })
        : C.assessment({ status: "insufficient_data", native_status: out.status, label: out.status }),
      evidence: ev, gaps });
  } else if (route === "/v1/code-trust") {
    const s = out.subject;
    const name = s.package ? `npm:${s.package}${s.version ? `@${s.version}` : ""}` : `github:${s.repo}`;
    const answered = (id) => (out.checks || []).some((c) => c.id === id && c.result !== "unknown" && c.result !== "not_available");
    const item = (source_ref, title, publisher, url, authority_type) => C.evidence({ source_ref, title, publisher, url, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: OK, authority_type });
    const ev = [];
    if (answered("package_exists")) ev.push(item(`npm:${s.package}`, `npm registry record for ${s.package}`, "npm public registry", `https://www.npmjs.com/package/${s.package}`, "registry"));
    if (answered("package_downloads")) ev.push(item(`npm-downloads:${s.package}`, `npm download count for ${s.package}, last week`, "npm public registry", `https://www.npmjs.com/package/${s.package}`, "registry"));
    if (answered("package_advisories")) ev.push(item(`github-advisories:${s.package}`, `Security advisories affecting ${s.package}@${s.version}`, "GitHub Advisory Database (CC BY 4.0)", `https://github.com/advisories?query=${encodeURIComponent(`ecosystem:npm ${s.package}`)}`, "aggregator"));
    if (answered("repo_exists")) ev.push(item(`github:${s.repo}`, `GitHub repository record for ${s.repo}`, "GitHub REST API", `https://github.com/${s.repo}`, "registry"));
    v = build3(route, out, { ...base,
      subject: { kind: "topic", id: C.id("topic", "code", name), name, identifiers: { ...(s.package ? { npm_package: s.package, ...(s.version ? { version: s.version } : {}) } : {}), ...(s.repo ? { github_repo: s.repo } : {}) } },
      assessment: C.assessment({ status: out.verdict === "unknown" ? "insufficient_data" : "ok", native_status: out.verdict, label: out.verdict, decision }),
      evidence: ev,
      gaps: (out.checks || []).filter((c) => c.result === "unknown" || c.result === "not_available").map((c) => C.gap(c.id, c.summary, c.result === "unknown" ? "the verdict cannot be pass while this check is unknown" : "left out of the verdict")) });
  } else {
    return out;
  }
  return { ...out, verified: v };
}

module.exports = { withVerified, CHAIN_IDS };
