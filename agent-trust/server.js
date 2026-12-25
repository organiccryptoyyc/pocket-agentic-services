// Agent Trust and Compliance — a Pocket Network service.
//
// Five endpoints an autonomous agent can call before it trusts a
// counterparty domain or address: domain registration/DNS trust signals
// (RDAP + DNS), a live TLS certificate check, a composite "should I pay
// this resource server" seller-trust score, a U.S. Consolidated Screening
// List sanctions lookup, and an EVM address reputation check backed by
// public Blockscout explorer instances. Every check is a real live protocol
// call or documented external API — nothing here is simulated or looked up
// from a bundled static list. See README.md "Verification" for exactly
// which pieces were interactively confirmed against live endpoints during
// this build and which (the Consolidated Screening List response shape)
// still need an operator spot-check before production use, and why.
"use strict";

const { createServer, ClientError } = require("./lib/http");
const checks = require("./lib/checks");
const hosting = require("./lib/hosting");
const { cached, fetchJSON: fetchJSONNet, withRetry: withRetryNet } = require("./lib/net");

const SERVICE = "agent-trust";
const VERSION = "1.13.1";
const VERSION_PATH = "/v1/version";
const HEALTH_PATH = "/v1/health";

function requireDomain(body, field = "domain") {
  const v = body?.[field];
  if (typeof v !== "string" || !checks.isValidDomain(v.trim().toLowerCase())) {
    throw new ClientError(422, "invalid_input", `field '${field}' must be a valid domain name (e.g. "example.com")`);
  }
  return v.trim().toLowerCase();
}

function requireNonEmptyString(body, field) {
  const v = body?.[field];
  if (typeof v !== "string" || v.trim() === "") {
    throw new ClientError(422, "invalid_input", `field '${field}' is required and must be a non-empty string`);
  }
  return v.trim();
}

function withMeta(payload, cacheInfo) {
  return {
    service: SERVICE,
    fetched_at: new Date().toISOString(),
    cache: { stale: !!cacheInfo.stale, age_ms: cacheInfo.ageMs },
    ...payload,
  };
}

function toClientError(e) {
  if (e.isSsrfGuard) return new ClientError(422, "refused_target", e.message);
  // 1.5.0: a domain with no address records was reported as upstream_unavailable, which read like our outage.
  if (e.notFound) return new ClientError(422, "domain_not_resolvable", `${e.message}. The domain has no address records in DNS (checked ${new Date().toISOString()}), so there is no server to check. This is an answer about the domain, not an outage; /v1/domain-trust still reports its registration.`);
  if (e.notConfigured) return new ClientError(422, "not_configured", e.message);
  if (e.isClientError) return new ClientError(422, "invalid_input", e.message);
  return e; // let http.js's catch-all turn any other UpstreamError into a sanitized 422
}

// --- scoring (deterministic: same live inputs -> same score everywhere) ----

function scoreDomainTrust(rdap, dns) {
  // 1.6.0: a registry we can't read is unknown, not unregistered, so there is no score to give.
  if (rdap.registered === null) return { score: null, reasons: [rdap.reason] };
  if (!rdap.registered) return { score: 0, reasons: ["domain is not registered (RDAP has no record for it)"] };
  const reasons = [];
  let score = 0;
  if (rdap.age_days != null) {
    const agePts = Math.min(40, Math.log10(1 + Math.max(0, rdap.age_days)) * 13);
    score += agePts;
    reasons.push(`registered ${rdap.age_days}d ago (+${agePts.toFixed(1)})`);
  }
  if (dns.has_mx) { score += 10; reasons.push("has MX records (+10)"); }
  if (dns.has_spf) { score += 5; reasons.push("has SPF record (+5)"); }
  if (dns.has_dmarc) { score += 5; reasons.push("has DMARC record (+5)"); }
  if (rdap.has_secure_dns) { score += 10; reasons.push("DNSSEC signed (+10)"); }
  if ((rdap.status || []).some((s) => /prohibited/i.test(s))) { score += 10; reasons.push("registrar transfer/update lock present (+10)"); }
  if (rdap.nameserver_count >= 2) { score += 10; reasons.push("2+ nameservers (+10)"); }
  if (rdap.days_until_expiration != null) {
    if (rdap.days_until_expiration < 0) { score -= 30; reasons.push("registration has EXPIRED (-30)"); }
    else if (rdap.days_until_expiration < 7) { score -= 20; reasons.push(`expires in ${rdap.days_until_expiration}d (-20)`); }
    else if (rdap.days_until_expiration > 30) { score += 10; reasons.push("not expiring soon (+10)"); }
  }
  return { score: Math.max(0, Math.min(100, Math.round(score * 10) / 10)), reasons };
}

function scoreBrandVerify(cert, rdap, brandName) {
  const reasons = [];
  let score = 0;
  if (cert.currently_valid) { score += 40; reasons.push("TLS certificate is currently valid (+40)"); }
  else reasons.push("TLS certificate is NOT currently valid (+0)");
  if (cert.organization_validated) { score += 25; reasons.push("certificate is organization-validated, not just domain-validated (+25)"); }
  if (cert.san_covers_domain) { score += 15; reasons.push("certificate SAN covers the requested domain (+15)"); }
  if (rdap.registered && rdap.age_days != null) {
    const agePts = Math.min(20, Math.log10(1 + Math.max(0, rdap.age_days)) * 6.5);
    score += agePts;
    reasons.push(`domain registered ${rdap.age_days}d ago (+${agePts.toFixed(1)})`);
  }
  let brandMatch = null;
  if (brandName) {
    const needle = brandName.trim().toLowerCase();
    const haystack = `${cert.subject_org || ""} ${cert.subject_cn || ""}`.toLowerCase();
    brandMatch = haystack.includes(needle);
    reasons.push(brandMatch ? `certificate identity mentions '${brandName}'` : `certificate identity does NOT mention '${brandName}' — verify before trusting this is the claimed brand`);
  }
  return { score: Math.max(0, Math.min(100, Math.round(score * 10) / 10)), reasons, brand_name_match: brandMatch };
}

// --- /v1/domain-trust --------------------------------------------------------

async function handleDomainTrust(body) {
  const domain = requireDomain(body);
  const cacheKey = `domain-trust:${domain}`;
  const { value, stale, ageMs } = await cached(cacheKey, 3_600_000, async () => {
    // This route never connects to the domain (registry and DNS only), so a domain with no address
    // records still gets an answer (1.5.0); before, it was a 422 upstream_unavailable.
    let resolves = true;
    let ips = [];
    try {
      ips = await checks.resolveSafely(domain);
    } catch (e) {
      if (!e.notFound) throw toClientError(e);
      resolves = false;
    }
    const [rdap, dns, host] = await Promise.all([checks.rdapLookup(domain), checks.dnsSignals(domain), hosting.hostingOf(ips)]);
    const { score, reasons } = scoreDomainTrust(rdap, dns);
    if (!resolves) reasons.unshift("the domain has no address records in DNS (it does not resolve), so it serves no website");
    return {
      domain,
      trust_score: score,
      trust_score_scale: "0-100, higher is more trustworthy",
      resolves,
      registration: rdap,
      dns,
      hosting: host, // 1.13.0: evidence only, never scored
      reasons,
      checked: ["DNS address lookup (A/AAAA)", "registration via RDAP (rdap.org)", "DNS MX, SPF and DMARC records", ...(host.status === "ok" ? ["network and country of the site's address (IPinfo Lite; not scored)"] : [])],
    };
  });
  return withMeta(value, { stale, ageMs });
}

// --- /v1/brand-verify --------------------------------------------------------

async function handleBrandVerify(body) {
  const domain = requireDomain(body);
  const brandName = body?.brand_name != null ? requireNonEmptyString(body, "brand_name") : null;
  const cacheKey = `brand-verify:${domain}:${brandName || ""}`;
  const { value, stale, ageMs } = await cached(cacheKey, 900_000, async () => {
    let ips;
    try {
      ips = await checks.resolveSafely(domain);
    } catch (e) {
      throw toClientError(e);
    }
    const [cert, rdap] = await Promise.all([checks.tlsCertInfo(domain, ips[0]), checks.rdapLookup(domain)]);
    const { score, reasons, brand_name_match } = scoreBrandVerify(cert, rdap, brandName);
    return { domain, brand_name: brandName, brand_verify_score: score, brand_verify_score_scale: "0-100, higher is more trustworthy", brand_name_match, certificate: cert, reasons };
  });
  return withMeta(value, { stale, ageMs });
}

// --- /v1/seller-trust: composite over a resource-server URL -----------------

async function handleSellerTrust(body) {
  const rawUrl = requireNonEmptyString(body, "url");
  let hostname;
  try {
    hostname = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    throw new ClientError(422, "invalid_input", `field 'url' must be a valid absolute URL, got ${JSON.stringify(rawUrl)}`);
  }
  if (!checks.isValidDomain(hostname)) {
    throw new ClientError(422, "invalid_input", `could not extract a valid domain from 'url' (got hostname '${hostname}')`);
  }
  const cacheKey = `seller-trust:${hostname}`;
  const { value, stale, ageMs } = await cached(cacheKey, 900_000, async () => {
    let ips;
    try {
      ips = await checks.resolveSafely(hostname);
    } catch (e) {
      throw toClientError(e);
    }
    const [rdap, dns, cert, host] = await Promise.all([checks.rdapLookup(hostname), checks.dnsSignals(hostname), checks.tlsCertInfo(hostname, ips[0]), hosting.hostingOf(ips)]);
    const domainTrust = scoreDomainTrust(rdap, dns);
    const brand = scoreBrandVerify(cert, rdap, null);
    // 1.6.0: when the registry can't be read, the score rests on the certificate alone and says so.
    const certOnly = domainTrust.score === null;
    const composite = certOnly ? brand.score : Math.round((domainTrust.score * 0.4 + brand.score * 0.6) * 10) / 10;
    const recommendation = composite >= 70 ? "trusted" : composite >= 40 ? "proceed_with_caution" : "high_risk";
    return {
      url: rawUrl,
      hostname,
      seller_trust_score: composite,
      seller_trust_score_scale: "0-100, higher is more trustworthy",
      recommendation,
      domain_trust: { score: domainTrust.score, reasons: domainTrust.reasons },
      certificate_trust: { score: brand.score, reasons: brand.reasons, certificate: cert },
      hosting: host, // 1.13.0: evidence only, never scored
      score_basis: certOnly ? "certificate_only" : "registration_and_certificate",
      methodology: (certOnly
        ? "The domain's registry publishes no RDAP, so this score is the live TLS certificate trust alone (registration age, locks and expiry can't be read). "
        : "40% domain-registration/DNS trust + 60% live TLS certificate trust, both computed fresh from the domain's real current state. ") +
        "Deterministic for the same live state; not a guarantee of business legitimacy.",
    };
  });
  return withMeta(value, { stale, ageMs });
}

// --- /v1/sanctions-check ------------------------------------------------------

async function handleSanctionsCheck(body) {
  const query = requireNonEmptyString(body, "address");
  const cacheKey = `sanctions-check:${query.toLowerCase()}`;
  const { value, stale, ageMs } = await cached(cacheKey, 21_600_000, async () => {
    let result;
    try {
      result = await checks.screeningSearch(query);
    } catch (e) {
      throw toClientError(e);
    }
    return {
      query,
      sanctioned: result.total > 0,
      match_count: result.total,
      matches: result.matches,
      source: "U.S. Consolidated Screening List (International Trade Administration, data.trade.gov) — " +
        "aggregates OFAC SDN and 10+ other U.S. restricted-party lists.",
    };
  });
  return withMeta(value, { stale, ageMs });
}

// --- /v1/reputation: EVM address (eth via Blockscout, others via Pocket RPC) --

function txActivityPoints(count) {
  return count != null ? Math.min(35, Math.log10(1 + count) * 8) : 0;
}

// On-chain facts plus two free identity signals: base / arbitrum / polygon always
// (their explorers' free APIs sit behind a bot check), eth when its explorer does not
// answer. Code, nonce and balance from Pocket's public RPC; verified source from
// Sourcify (contracts); the address's Ethereum ENS name, read on chain and accepted
// only when it resolves forward to the same address. Explorer-only signals
// (reputation flag, scam flag, public tags) stay null; the score can reach 60.
const BASIC_MAX = 60;

async function rpcReputation(chain, address, explorerError = null) {
  let r;
  try {
    r = await checks.rpcAddress(chain, address);
  } catch (e) {
    throw toClientError(e);
  }
  if (!r.found) throw new ClientError(404, "not_found", `no on-chain activity found for '${address}' on '${chain}'`);
  const [src, ens] = await Promise.allSettled([
    r.is_contract ? checks.sourcifyVerified(chain, address) : Promise.resolve(null),
    checks.ensReverse(address),
  ]);
  const reasons = [];
  const txPts = txActivityPoints(r.nonce);
  let score = txPts;
  if (txPts > 0) reasons.push(`${r.nonce} outgoing transaction${r.nonce === 1 ? "" : "s"} (account nonce) (+${txPts.toFixed(1)})`);
  if (r.is_delegated) reasons.push(`EIP-7702 delegated account (wallet code delegated to ${r.delegate_address}); not a standalone contract (+0)`);
  let isVerified = null; // null: not a contract, or Sourcify did not answer
  if (r.is_contract) {
    if (src.status === "fulfilled") {
      isVerified = src.value.verified;
      if (isVerified) { score += 15; reasons.push(`contract source is verified on Sourcify (${src.value.match}) (+15)`); }
      else reasons.push("contract source is not verified on Sourcify (+0)");
    } else reasons.push(`Sourcify did not answer (${String(src.reason && src.reason.message).slice(0, 120)}); verified source unknown`);
  }
  let ensName = null;
  if (ens.status === "fulfilled") {
    if (ens.value.name && ens.value.verified) { ensName = ens.value.name; score += 10; reasons.push(`has Ethereum ENS name '${ensName}', confirmed forward (+10)`); }
    else if (ens.value.name) reasons.push(`Ethereum ENS reverse record '${ens.value.name}' does not resolve back to this address; ignored (+0)`);
  } else reasons.push(`the ENS lookup failed (${String(ens.reason && ens.reason.message).slice(0, 120)}); ENS name unknown`);
  reasons.push(explorerError
    ? `the ${chain} block explorer did not answer (${explorerError}); fell back to on-chain data, Sourcify and ENS, so the explorer's reputation flag, scam flag and public tags are missing and this is a basic score (max ${BASIC_MAX})`
    : `the ${chain} block explorer's reputation flag, scam flag and public tags are not available in this version (on-chain data, Sourcify and ENS only), so this is a basic score (max ${BASIC_MAX})`);
  return {
    chain, address,
    reputation_score: Math.max(0, Math.min(100, Math.round(score * 10) / 10)),
    reputation_score_scale: "0-100, higher is more trustworthy",
    coverage: "basic",
    score_max_possible: BASIC_MAX,
    is_contract: r.is_contract, is_delegated: r.is_delegated, delegate_address: r.delegate_address,
    is_verified: isVerified, is_scam: null,
    transactions_count: null, outgoing_transactions_count: r.nonce, token_transfers_count: null,
    coin_balance_wei: r.coin_balance_wei,
    public_tags: null, ens_name: ensName,
    reasons,
    note: `On-chain facts (code, nonce, balance) read from Pocket Network's public RPC (${r.source_host}); ` +
      "verified source from Sourcify; ENS name from the Ethereum ENS registry via Pocket's public Ethereum RPC. " +
      "Not a proprietary reputation database; a low score here means little activity, not a confirmed risk.",
  };
}

async function handleReputation(body) {
  const chain = requireNonEmptyString(body, "chain").toLowerCase();
  const address = requireNonEmptyString(body, "address");
  const cacheKey = `reputation:${chain}:${address.toLowerCase()}`;
  const { value, stale, ageMs } = await cached(cacheKey, 300_000, async () => {
    if (!checks.BLOCKSCOUT_HOSTS[chain]) return rpcReputation(chain, address);
    let r;
    try {
      r = await checks.blockscoutAddress(chain, address);
    } catch (e) {
      if (e.isClientError) throw toClientError(e);
      return rpcReputation(chain, address, e.message);
    }
    if (!r.found) throw new ClientError(404, "not_found", `no on-chain activity found for '${address}' on '${chain}'`);
    let score = 0;
    const reasons = [];
    if (r.is_scam) { score = 0; reasons.push("flagged as scam by the block explorer (score forced to 0)"); }
    else {
      if (r.reputation === "ok") { score += 30; reasons.push("explorer reputation flag is 'ok' (+30)"); }
      if (r.is_verified) { score += 15; reasons.push("contract source is verified (+15)"); }
      const txPts = txActivityPoints(r.transactions_count);
      score += txPts;
      if (txPts > 0) reasons.push(`${r.transactions_count} transactions observed (+${txPts.toFixed(1)})`);
      if (r.public_tags.length > 0) { score += 10; reasons.push(`has public tag(s): ${r.public_tags.join(", ")} (+10)`); }
      if (r.ens_name) { score += 10; reasons.push(`has ENS name '${r.ens_name}' (+10)`); }
    }
    return {
      chain, address,
      reputation_score: Math.max(0, Math.min(100, Math.round(score * 10) / 10)),
      reputation_score_scale: "0-100, higher is more trustworthy",
      coverage: "full",
      score_max_possible: 100,
      is_contract: r.is_contract, is_verified: r.is_verified, is_scam: r.is_scam,
      transactions_count: r.transactions_count, token_transfers_count: r.token_transfers_count,
      public_tags: r.public_tags, ens_name: r.ens_name,
      reasons,
      note: "Supported chains: " + checks.SUPPORTED_CHAINS.join(", ") + ". " +
        "This one is sourced from the chain's public Blockscout instance, not a proprietary reputation database.",
    };
  });
  return withMeta(value, { stale, ageMs });
}

// --- /v1/ownership: GLEIF legal entity and parents (1.11.0, plan Batch 2.3) -----------------------------------

const gleif = require("./lib/gleif");
const SCREENING_ON = () => !!process.env.TRADE_GOV_SUBSCRIPTION_KEY;
const gleifGet = (p) => withRetryNet(() => fetchJSONNet(`${gleif.API}${p}`, { headers: { Accept: "application/vnd.api+json" } }));
const COUNTRY_RE = /^[A-Za-z]{2}$/;

// One LEI: the record and its parents (cached 6 h: GLEIF publishes its golden copy three times a day), then the
// entity's and parents' names screened (each screen cached 6 h by /v1/sanctions-check).
async function ownershipOf(lei) {
  const { value, stale, ageMs } = await cached(`ownership:${lei}`, 21_600_000, async () => {
    try {
      return await gleif.lookup(lei, gleifGet);
    } catch (e) {
      if (e.notFound) throw new ClientError(404, "not_found", `${e.message}; check the code at https://search.gleif.org`);
      throw e;
    }
  });
  let screened = null;
  if (SCREENING_ON()) {
    screened = await Promise.all(gleif.screenTargets(value).map(async (t) => {
      try {
        return { ...t, result: await handleSanctionsCheck({ address: t.name }) };
      } catch (e) {
        return { ...t, result: null, error: String(e.message || e).slice(0, 160) };
      }
    }));
  }
  const checksOut = [gleif.legalEntityCheck(value), gleif.ownershipCheck(value), gleif.sanctionsOwnerCheck(screened)];
  return { value, checks: checksOut, screened, stale, ageMs };
}

async function handleOwnership(body) {
  const b = body && typeof body === "object" ? body : {};
  let lei = typeof b.lei === "string" ? b.lei.trim().toUpperCase() : null;
  const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : null;
  const country = typeof b.country === "string" && b.country.trim() ? b.country.trim().toUpperCase() : null;
  if (b.lei !== undefined && b.lei !== null && !gleif.isValidLei(lei)) throw new ClientError(422, "invalid_input", "field 'lei' must be a 20-character ISO 17442 LEI with valid check digits (e.g. \"DPRBOZP0K5RM2YE8UU08\")");
  if (!lei && !name) throw new ClientError(422, "invalid_input", "give 'lei', or 'name' (the exact legal name) with optional 'country' (ISO 3166 alpha-2)");
  if (name && name.length > 200) throw new ClientError(422, "invalid_input", "field 'name' must be at most 200 characters");
  if (country && !COUNTRY_RE.test(country)) throw new ClientError(422, "invalid_input", "field 'country' must be an ISO 3166 alpha-2 code, e.g. \"US\"");
  const query = lei ? { lei } : { name, country };
  let match = null;
  if (!lei) {
    const { value: s } = await cached(`gleif-search:${name.toLowerCase()}|${country || ""}`, 21_600_000, () => gleif.search(name, country, gleifGet));
    if (s.status !== "resolved") {
      return {
        service: SERVICE, fetched_at: new Date().toISOString(), cache: { stale: false, age_ms: 0 },
        query, resolved: false, status: s.status, candidates: s.candidates,
        hint: s.status === "ambiguous"
          ? "no single active entity has exactly this legal name; call again with the 'lei' of the one you mean"
          : "GLEIF has no entity with exactly this legal name; the candidates are a loose text match",
        source: SOURCE_GLEIF,
      };
    }
    lei = s.lei;
    match = "exact_legal_name";
  }
  const o = await ownershipOf(lei);
  const verdict = preflight.verdictOf(o.checks);
  const out = {
    service: SERVICE, fetched_at: new Date().toISOString(), cache: { stale: !!o.stale, age_ms: o.ageMs },
    query, resolved: true, ...(match ? { matched_by: match } : {}),
    entity: o.value.entity,
    direct_parent: o.value.direct_parent,
    ultimate_parent: o.value.ultimate_parent,
    children: o.value.children,
    verdict,
    checks: o.checks,
    reasons: preflight.reasonsOf(o.checks),
    source: { ...SOURCE_GLEIF, golden_copy_published: o.value.golden_copy_published, content_hash: `sha256:${o.value.content_hash}` },
  };
  recordOwnership(lei, out);
  return out;
}

// 1.11.1: each resolved ownership answer goes into the PMIC hub's entity snapshot history (Batch 1.2), so a change of
// parent, status or screening result is on record with when it was first seen. The hub keeps a row only when the
// answer changed and accepts only entities in its registry; any other LEI is refused there and ignored here. Fire and
// forget: never awaited, never changes or delays the answer. Off unless PMIC_HUB_URL and PMIC_API_TOKEN are set.
const PMIC_HUB_URL = (process.env.PMIC_HUB_URL || "").replace(/\/$/, "");
let snapshotErrors = 0;
function recordOwnership(lei, out) {
  const token = process.env.PMIC_API_TOKEN;
  if (!PMIC_HUB_URL || !token) return;
  // Fields that move without the answer changing: fetch time, cache state, GLEIF's publication time.
  const { fetched_at, cache, matched_by, query, ...rest } = out;
  const { golden_copy_published, ...source } = rest.source || {};
  const payload = { ...rest, source };
  fetchJSONNet(`${PMIC_HUB_URL}/v1/snapshots/record`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ service_id: SERVICE, entity_id: lei, kind: "ownership", as_of: golden_copy_published || null, payload }),
  }).then((r) => {
    if (!r.ok && !(r.status === 400 && r.body && /unknown|not_found|ambiguous/.test(String((r.body.error && r.body.error.code) || ""))) && snapshotErrors++ < 5) console.error(JSON.stringify({ snapshot_error: r.status, lei }));
  }).catch((e) => {
    if (snapshotErrors++ < 5) console.error(JSON.stringify({ snapshot_error: String(e && e.message), lei }));
  });
}
const SOURCE_GLEIF = { name: "GLEIF (Global Legal Entity Identifier Foundation) API, LEI records and Level 2 relationship data", url: "https://api.gleif.org/api/v1", licence: "CC0 1.0", screening: "U.S. Consolidated Screening List (data.trade.gov) for the entity's and its parents' legal names" };

// --- /v1/preflight: every check on one counterparty, one verdict (1.4.0) -------

const preflight = require("./lib/preflight");
const sdn = require("./lib/sdn");
const payment = require("./lib/payment");
const { fetchJSON } = require("./lib/net");

// brand-protection's internal lookup (its :8091 listener on the pocket-supplier network).
// Unset: the brand_impersonation check reports not_available.
const BP_LOOKUP_URL = (process.env.BP_LOOKUP_URL || "").replace(/\/$/, "");

async function brandLookup(domain) {
  const res = await fetchJSON(`${BP_LOOKUP_URL}/internal/domain?domain=${encodeURIComponent(domain)}`, undefined, 3000);
  if (!res.ok) throw new Error(`brand-protection lookup answered HTTP ${res.status}`);
  return res.body;
}

const preflightRunners = {
  domainTrust: (domain) => handleDomainTrust({ domain }),
  // The certificate alone, so an RDAP outage or rate limit can't take the TLS check down with it.
  brandVerify: async (domain) => (await cached(`preflight-tls:${domain}`, 900_000, async () => {
    let ips;
    try {
      ips = await checks.resolveSafely(domain);
    } catch (e) {
      throw toClientError(e);
    }
    return { domain, certificate: await checks.tlsCertInfo(domain, ips[0]) };
  })).value,
  sellerTrust: (url) => handleSellerTrust({ url }),
  sanctionsName: (name) => handleSanctionsCheck({ address: name }),
  sanctionsAddress: async (address, waitMs) => {
    await sdn.ensure(waitMs);
    return sdn.lookup(address);
  },
  reputation: async (chain, address) => {
    try {
      return await handleReputation({ chain, address });
    } catch (e) {
      if (e instanceof ClientError && e.status === 404) return { not_found: true, chain };
      throw e;
    }
  },
  brandLookup: BP_LOOKUP_URL ? brandLookup : null,
  ownership: (lei) => ownershipOf(lei),
  // 1.12.0: one unpaid request to the seller. Never cached: a payment request is only good for now.
  paymentQuote: async (url, method, waitMs) => {
    const ips = await checks.resolveSafely(new URL(url).hostname);
    return payment.fetchQuote(url, ips.find((ip) => !ip.includes(":")) || ips[0], method, { waitMs });
  },
};

async function handlePreflight(body) {
  const input = preflight.parseInput(body, checks.isValidDomain);
  const out = await preflight.runPreflight(input, preflightRunners);
  if (out.checks_total && out.counts.unknown === out.checks_total) {
    throw new ClientError(422, "upstream_unavailable", "none of the checks could answer just now; try again shortly");
  }
  return { service: SERVICE, fetched_at: new Date().toISOString(), ...out };
}

// Load the OFAC SDN address list in the background at start, so the first preflight has it.
if (process.env.OFAC_SDN_WARM !== "0") sdn.ensure(0);


// --- /v1/action-preflight (1.8.0): a proposed transaction, simulated and compared with its intent ------------

const action = require("./lib/action");
const { createSigner } = require("./lib/signer");
const { withRetry } = require("./lib/net");
const signer = createSigner();
// pmic-crypto-signals' token-risk route on the internal network. Unset: token_risk reports not_available.
const TOKEN_RISK_URL = (process.env.TOKEN_RISK_URL || "").replace(/\/$/, "");
const TOKEN_RISK_CHAIN = { eth: "ethereum", base: "base", arbitrum: "arbitrum", polygon: "polygon" };
// 1.10.0: TCS-6 on the internal network, for treasury context. Unset: treasury_context reports not_available.
const TCS6_URL = (process.env.TCS6_URL || "").replace(/\/$/, "");

async function simulate(chain, call) {
  const host = checks.POCKET_RPC_HOSTS[chain];
  const res = await withRetry(() => fetchJSON(`https://${host}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_simulateV1", params: [{ blockStateCalls: [{ calls: [call] }], traceTransfers: true, validation: false }, "latest"] }),
  }));
  if (!res.ok || res.body.error || !Array.isArray(res.body.result)) {
    const detail = res.body && res.body.error ? JSON.stringify(res.body.error).slice(0, 160) : `HTTP ${res.status}`;
    throw new Error(`Pocket RPC (${host}) eth_simulateV1 failed: ${detail}`);
  }
  return res.body.result;
}

async function tokenRisk(chain, token) {
  const res = await fetchJSON(`${TOKEN_RISK_URL}/v1/token-risk`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tokens: [{ chain: TOKEN_RISK_CHAIN[chain], address: token }] }) }, 4000);
  if (!res.ok) throw new Error(`token-risk answered HTTP ${res.status}`);
  return res.body;
}

async function treasuryScore(entityId) {
  const res = await fetchJSON(`${TCS6_URL}/v1/tcs6/score`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ entity_id: entityId }) }, 6000);
  if (!res.ok) throw new Error(`TCS-6 answered HTTP ${res.status}`);
  return res.body;
}

// 1.10.0: plain eth_call on Pocket RPC for the mandate's on-chain reads (ERC-8196 policy, ERC-8126 score).
const ethCall = (chain, to, data) => checks.rpcCall(checks.POCKET_RPC_HOSTS[chain], "eth_call", [{ to, data }, "latest"]);

const actionRunners = {
  simulate,
  sanctionsAddress: preflightRunners.sanctionsAddress,
  reputation: preflightRunners.reputation,
  tokenRisk: TOKEN_RISK_URL ? tokenRisk : null,
  treasuryScore: TCS6_URL ? treasuryScore : null,
  ethCall,
  preflight: (body) => preflight.runPreflight(preflight.parseInput(body, checks.isValidDomain), preflightRunners),
};

async function handleActionPreflight(body) {
  const input = action.parseAction(body);
  const out = await action.runActionPreflight(input, actionRunners);
  return { service: SERVICE, fetched_at: new Date().toISOString(), ...out };
}

// --- /v1/code-trust (1.13.0): a GitHub repository or an npm package, from public registry facts --------------

const code = require("./lib/code");
const MAX_REGISTRY_BYTES = 80 * 1024 * 1024; // a popular package's full npm record runs to tens of MB

// One GET to a fixed host (npm or GitHub). GITHUB_TOKEN is optional: without it GitHub allows 60 requests an hour.
async function registryGet(url, kind) {
  const headers = { Accept: kind === "github" ? "application/vnd.github+json" : "application/json", "User-Agent": "agent-trust/1.0 (+https://github.com/organiccryptoyyc/pocket-agentic-services)" };
  if (kind === "github") {
    headers["X-GitHub-Api-Version"] = "2022-11-28";
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.body || typeof res.body[Symbol.asyncIterator] !== "function") return { status: res.status, body: parseOrNull(await res.text()) };
    const chunks = [];
    let size = 0;
    for await (const c of res.body) {
      size += c.length;
      if (size > MAX_REGISTRY_BYTES) throw new Error("the answer is too large");
      chunks.push(c);
    }
    return { status: res.status, body: parseOrNull(Buffer.concat(chunks).toString("utf8")) };
  } finally {
    clearTimeout(t);
  }
}
const parseOrNull = (s) => { try { return JSON.parse(s); } catch { return null; } };

// Full npm records are large, so at most this many run at once, whatever the number of callers.
const MAX_CODE_RUNS = 4;
let codeRuns = 0;
const codeWaiting = [];
async function codeSlot(fn) {
  if (codeRuns >= MAX_CODE_RUNS) await new Promise((r) => codeWaiting.push(r));
  else codeRuns++;
  try {
    return await fn();
  } finally {
    const next = codeWaiting.shift();
    if (next) next(); else codeRuns--;
  }
}

async function handleCodeTrust(body) {
  const input = code.parseInput(body);
  const key = `code-trust:${JSON.stringify([input.repo && input.repo.toLowerCase(), input.package, input.version])}`;
  let partial = null; // an answer with an unanswered check is returned but not cached
  let r;
  try {
    r = await cached(key, 900_000, async () => {
      const v = await codeSlot(() => code.runCodeTrust(input, registryGet));
      if (v.checks.some((c) => c.result === "unknown")) { partial = v; throw new Error("incomplete"); }
      return v;
    });
  } catch (e) {
    if (!partial) throw e;
    r = { value: partial, stale: false, ageMs: 0 };
  }
  const { value, stale, ageMs } = r;
  if (value.checks.every((c) => c.result === "unknown" || c.result === "not_available")) {
    throw new ClientError(422, "upstream_unavailable", `none of the checks could answer just now: ${value.checks[0].summary}`);
  }
  const { sources, ...rest } = value;
  return withMeta({
    ...rest,
    verdict: preflight.verdictOf(value.checks),
    reasons: preflight.reasonsOf(value.checks),
    sources: { npm: "npm public registry", github: "GitHub REST API", ...(sources.includes("advisories") ? { advisories: "GitHub Advisory Database (CC BY 4.0)" } : {}) },
    note: "Public registry facts only. Nothing was downloaded, installed or run, no source code was read, and the package's own dependencies were not checked. A pass is not a security audit.",
  }, { stale, ageMs });
}

async function handleSigningKey() {
  return { service: SERVICE, ...signer.publicInfo() };
}

// --- wiring ------------------------------------------------------------------

// 1.13.1: code-trust and entity-ownership list the most serious reason first, as preflight does.
// 1.13.0: POST /v1/code-trust (lib/code.js): a GitHub repository or npm package; domain-trust and seller-trust add
// `hosting`, the network and country behind the site's address (lib/hosting.js, IPinfo Lite; never scored).
// 1.12.0: preflight takes `payment`: the seller's x402 payment request, read unpaid and checked (lib/payment.js).
// 1.4.0: POST /v1/preflight (lib/preflight.js): all checks on one counterparty, one verdict; adds the
// OFAC SDN wallet-address list (lib/sdn.js) and brand-protection's lookalike findings (BP_LOOKUP_URL).
// 1.3.0: the RPC path (base, arbitrum, polygon; eth fallback) adds Sourcify verified source and the
// forward-confirmed Ethereum ENS name; basic score max 35 -> 60.
// 1.2.0: every successful answer also carries the shared `verified` block (lib/verified.js).
const { withVerified } = require("./lib/verified");
const routes = new Map([
  ["POST /v1/domain-trust", handleDomainTrust],
  ["POST /v1/brand-verify", handleBrandVerify],
  ["POST /v1/seller-trust", handleSellerTrust],
  ["POST /v1/sanctions-check", handleSanctionsCheck],
  ["POST /v1/reputation", handleReputation],
  ["POST /v1/preflight", handlePreflight],
  ["POST /v1/action-preflight", handleActionPreflight],
  ["POST /v1/ownership", handleOwnership],
  ["POST /v1/code-trust", handleCodeTrust],
  ["GET /v1/signing-key", handleSigningKey],
].map(([key, handler]) => [key, async (body) => {
  const route = key.split(" ")[1];
  // 1.8.0: action-preflight answers are signed (lib/signer.js); `verified` points at the signature.
  if (route === "/v1/action-preflight") return withVerified(route, signer.sign(await handler(body)), VERSION);
  return withVerified(route, await handler(body), VERSION);
}]));

const server = createServer({ service: SERVICE, version: VERSION, versionPath: VERSION_PATH, healthPath: HEALTH_PATH, routes });
const PORT = Number(process.env.PORT || 8080);
server.listen(PORT, "0.0.0.0", () => {
  console.log(`${SERVICE} v${VERSION} listening on :${PORT}`);
});
