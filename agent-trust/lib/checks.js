// Real, live checks this backend performs. No fabricated or simulated data:
// every signal here comes from a real protocol call (RDAP, DNS, a live TLS
// handshake, or a documented external API) made at request time.
"use strict";

const dns = require("dns").promises;
const tls = require("tls");
const net = require("net");
const { fetchJSON, withRetry, UpstreamError } = require("./net");

const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;

function isValidDomain(domain) {
  return typeof domain === "string" && DOMAIN_RE.test(domain);
}

// --- SSRF guard ------------------------------------------------------------
// This backend makes outbound DNS/TLS connections to a caller-supplied
// hostname (domain-trust, brand-verify, seller-trust). Refuse to connect to
// anything that resolves to a private, loopback, link-local, or otherwise
// non-public address, so the service cannot be used to probe internal
// infrastructure from wherever the supplier happens to run it.
function isPrivateOrReservedIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 127) return true; // loopback
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 0) return true; // "this network"
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 shared (CGNAT)
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
    if (a === 192 && b === 0 && Number(ip.split(".")[2]) === 0) return true; // 192.0.0.0/24
    if (a >= 224) return true; // multicast/reserved
    return false;
  }
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    if (low === "::1" || low === "::") return true; // loopback, unspecified
    if (low.startsWith("ff") || low.startsWith("64:ff9b:")) return true; // multicast; NAT64 (wraps any IPv4)
    if (low.startsWith("::ffff:") && !net.isIPv4(low.slice(7))) return true; // IPv4-mapped in hex form
    if (low.startsWith("fe80:") || low.startsWith("fe8") || low.startsWith("fe9") || low.startsWith("fea") || low.startsWith("feb")) return true; // link-local
    if (low.startsWith("fc") || low.startsWith("fd")) return true; // unique local
    if (low.startsWith("::ffff:")) return isPrivateOrReservedIp(low.slice(7)); // IPv4-mapped
    return false;
  }
  return true; // unrecognized: refuse rather than risk it
}

async function resolveSafely(domain) {
  let addresses;
  try {
    addresses = await dns.lookup(domain, { all: true, verbatim: true });
  } catch (e) {
    const err = new UpstreamError(`could not resolve '${domain}': ${e.code || e.message}`);
    // ENOTFOUND is an answer about the domain (no address records), not an outage: callers report it as such.
    // EAI_AGAIN and other codes stay upstream failures.
    if (e.code === "ENOTFOUND") err.notFound = true;
    throw err;
  }
  if (addresses.length === 0) throw new UpstreamError(`no addresses for '${domain}'`);
  const bad = addresses.find((a) => isPrivateOrReservedIp(a.address));
  if (bad) {
    const err = new UpstreamError(`'${domain}' resolves to a private/reserved address (${bad.address}); refusing to probe`);
    err.isSsrfGuard = true;
    throw err;
  }
  return addresses.map((a) => a.address);
}

// --- RDAP (domain registration data) ---------------------------------------

// RDAP holds registered names, not subdomains: rdap.org answers 404 or 400 for
// app.example.com. Then walk up (at most two labels) to the registered name; the
// record says which name it describes (ldh_name, looked_up_as). 1.4.0.
// Which top-level domains publish RDAP at all (IANA's bootstrap file, cached a day). rdap.org
// answers 404 both for a name that isn't registered and for a TLD whose registry runs no RDAP
// service (for example .co), so a 404 alone can't say "not registered" (1.6.0).
const RDAP_BOOTSTRAP_URL = "https://data.iana.org/rdap/dns.json";
const BOOTSTRAP_TTL_MS = 86_400_000;
let rdapBootstrap = { tlds: null, at: 0 };

async function rdapTlds() {
  if (rdapBootstrap.tlds && Date.now() - rdapBootstrap.at < BOOTSTRAP_TTL_MS) return rdapBootstrap.tlds;
  try {
    const r = await withRetry(() => fetchJSON(RDAP_BOOTSTRAP_URL));
    if (r.ok && Array.isArray(r.body.services)) {
      const tlds = new Set(r.body.services.flatMap((s) => s[0] || []).map((t) => String(t).toLowerCase()));
      if (tlds.size) rdapBootstrap = { tlds, at: Date.now() };
    }
  } catch { /* keep the last good copy, if any */ }
  return rdapBootstrap.tlds;
}

// The registration can't be read: the registry publishes no RDAP, or we couldn't confirm it does.
function registryUnreadable(domain, tlds) {
  const tld = domain.split(".").pop().toLowerCase();
  return {
    registered: null,
    rdap_available: tlds ? false : null,
    tld,
    reason: tlds
      ? `the .${tld} registry publishes no RDAP service, so registration age, locks and expiry can't be read`
      : "RDAP returned no record and the IANA RDAP directory could not be read, so whether this name is registered is unknown",
  };
}

const tldOf = (d) => d.split(".").pop().toLowerCase();

async function rdapLookup(domain, depth = 0) {
  if (depth === 0) {
    const tlds = await rdapTlds();
    if (tlds && !tlds.has(tldOf(domain))) return registryUnreadable(domain, tlds);
  }
  const url = `https://rdap.org/domain/${encodeURIComponent(domain)}`;
  const res = await withRetry(() => fetchJSON(url));
  if (!res.ok) {
    const parent = domain.split(".").slice(1).join(".");
    if ((res.status === 404 || res.status === 400) && depth < 2 && parent.split(".").length >= 2) {
      const up = await rdapLookup(parent, depth + 1);
      return { ...up, looked_up_as: up.looked_up_as || parent };
    }
    if (res.status === 404) {
      const tlds = await rdapTlds();
      if (!tlds || !tlds.has(tldOf(domain))) return registryUnreadable(domain, tlds);
      return { registered: false };
    }
    throw new UpstreamError(`RDAP lookup for '${domain}' failed: HTTP ${res.status}`);
  }
  const j = res.body;
  const events = Object.fromEntries((j.events || []).map((e) => [e.eventAction, e.eventDate]));
  const now = Date.now();
  const registrationDate = events.registration ? new Date(events.registration) : null;
  const expirationDate = events.expiration ? new Date(events.expiration) : null;
  return {
    registered: true,
    ldh_name: j.ldhName || domain,
    status: j.status || [],
    nameserver_count: (j.nameservers || []).length,
    has_secure_dns: !!(j.secureDNS && j.secureDNS.delegationSigned),
    registered_at: events.registration || null,
    expires_at: events.expiration || null,
    last_changed_at: events["last changed"] || null,
    age_days: registrationDate ? Math.floor((now - registrationDate.getTime()) / 86_400_000) : null,
    days_until_expiration: expirationDate ? Math.floor((expirationDate.getTime() - now) / 86_400_000) : null,
  };
}

// --- DNS signals -------------------------------------------------------------

async function dnsSignals(domain) {
  const [mx, txt, a] = await Promise.all([
    dns.resolveMx(domain).catch(() => []),
    dns.resolveTxt(domain).catch(() => []),
    dns.resolve4(domain).catch(() => []),
  ]);
  const txtFlat = txt.map((parts) => parts.join(""));
  return {
    has_mx: mx.length > 0,
    mx_count: mx.length,
    has_spf: txtFlat.some((t) => t.toUpperCase().startsWith("V=SPF1")),
    has_dmarc: await dns.resolveTxt(`_dmarc.${domain}`).then((r) => r.length > 0).catch(() => false),
    a_record_count: a.length,
  };
}

// --- Live TLS certificate -----------------------------------------------------

function tlsCertInfo(domain, resolvedIp) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      { host: resolvedIp, servername: domain, port: 443, timeout: 8000, rejectUnauthorized: false },
      () => {
        const cert = socket.getPeerCertificate();
        socket.end();
        if (!cert || Object.keys(cert).length === 0) {
          return reject(new UpstreamError(`no certificate presented by '${domain}'`));
        }
        const now = Date.now();
        const validFrom = cert.valid_from ? new Date(cert.valid_from) : null;
        const validTo = cert.valid_to ? new Date(cert.valid_to) : null;
        const sans = (cert.subjectaltname || "").split(",").map((s) => s.trim().replace(/^DNS:/, ""));
        resolve({
          subject_cn: cert.subject?.CN || null,
          subject_org: cert.subject?.O || null,
          issuer_cn: cert.issuer?.CN || null,
          issuer_org: cert.issuer?.O || null,
          valid_from: cert.valid_from || null,
          valid_to: cert.valid_to || null,
          currently_valid: !!(validFrom && validTo && now >= validFrom.getTime() && now <= validTo.getTime()),
          days_until_expiry: validTo ? Math.floor((validTo.getTime() - now) / 86_400_000) : null,
          san_covers_domain: sans.includes(domain) || sans.some((s) => s.startsWith("*.") && domain.endsWith(s.slice(1))),
          organization_validated: !!(cert.subject?.O && cert.subject.O.trim() !== ""),
          chain_authorized_by_node: !!socket.authorized,
        });
      }
    );
    socket.on("error", (e) => reject(new UpstreamError(`TLS handshake with '${domain}' failed: ${e.message}`)));
    socket.setTimeout(8000, () => {
      socket.destroy();
      reject(new UpstreamError(`TLS handshake with '${domain}' timed out`));
    });
  });
}

// --- U.S. Consolidated Screening List (OFAC SDN + other restricted-party lists) --
//
// Official API: https://developer.trade.gov (International Trade Administration).
// Requires a free operator-supplied subscription key (TRADE_GOV_SUBSCRIPTION_KEY);
// this backend never ships or assumes one. The exact response field names below
// were not independently re-verified against a live authenticated call during
// this build (the sandbox this was built in has no way to obtain a key), so an
// operator should spot-check one known-sanctioned query against the live API
// before relying on this in production — see README.md "Verification".

async function screeningSearch(query) {
  const key = process.env.TRADE_GOV_SUBSCRIPTION_KEY;
  if (!key) {
    const e = new UpstreamError("TRADE_GOV_SUBSCRIPTION_KEY is not configured on this backend");
    e.notConfigured = true;
    throw e;
  }
  // The live API rejects the old generic `q` (HTTP 400: one of name, sources,
  // countries, address, full_address is required), so search by name.
  const url = `https://data.trade.gov/consolidated_screening_list/v1/search?name=${encodeURIComponent(query)}`;
  const res = await withRetry(() => fetchJSON(url, { headers: { "Subscription-Key": key, "Ocp-Apim-Subscription-Key": key } }));
  if (!res.ok) {
    throw new UpstreamError(`Consolidated Screening List query failed: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
  }
  const body = res.body || {};
  const results = Array.isArray(body.results) ? body.results : [];
  return {
    total: typeof body.total === "number" ? body.total : results.length,
    matches: results.slice(0, 10).map((r) => ({
      name: r.name ?? null,
      type: r.type ?? null,
      programs: r.programs ?? null,
      source: r.source ?? r.source_list_url ?? null,
      raw: r,
    })),
  };
}

// --- EVM address reputation --------------------------------------------------
// eth: the public Blockscout instance (full explorer signals). base, arbitrum,
// polygon: their public Blockscout instances now sit behind a bot check and no
// free explorer API covers them, so those chains read basic on-chain facts
// (code, nonce, balance) from Pocket Network's public RPC instead. eth falls
// back to the same RPC when its explorer does not answer.

const BLOCKSCOUT_HOSTS = {
  eth: "eth.blockscout.com",
};

const POCKET_RPC_HOSTS = {
  eth: "eth.api.pocket.network",
  base: "base.api.pocket.network",
  arbitrum: "arb-one.api.pocket.network",
  polygon: "poly.api.pocket.network",
};

const SUPPORTED_CHAINS = Object.keys(POCKET_RPC_HOSTS);

const EVM_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

// EIP-7702: an EOA that delegates to contract code carries 0xef0100 || 20-byte address.
const EIP7702_PREFIX = "0xef0100";

function validateChainAndAddress(chain, address) {
  if (!SUPPORTED_CHAINS.includes(chain)) {
    const e = new UpstreamError(`unsupported chain '${chain}'; supported: ${SUPPORTED_CHAINS.join(", ")}`);
    e.isClientError = true;
    throw e;
  }
  if (!EVM_ADDRESS_RE.test(address)) {
    const e = new UpstreamError(`'${address}' is not a well-formed EVM address`);
    e.isClientError = true;
    throw e;
  }
}

async function rpcCall(host, method, params) {
  const res = await withRetry(() => fetchJSON(`https://${host}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));
  if (!res.ok || res.body.error || typeof res.body.result !== "string") {
    const detail = res.body.error ? JSON.stringify(res.body.error).slice(0, 200) : `HTTP ${res.status}`;
    throw new UpstreamError(`Pocket RPC (${host}) ${method} failed: ${detail}`);
  }
  return res.body.result;
}

async function rpcAddress(chain, address) {
  validateChainAndAddress(chain, address);
  const host = POCKET_RPC_HOSTS[chain];
  const [code, nonceHex, balanceHex] = await Promise.all([
    rpcCall(host, "eth_getCode", [address, "latest"]),
    rpcCall(host, "eth_getTransactionCount", [address, "latest"]),
    rpcCall(host, "eth_getBalance", [address, "latest"]),
  ]);
  const codeLc = code.toLowerCase();
  const isDelegated = codeLc.startsWith(EIP7702_PREFIX) && codeLc.length === EIP7702_PREFIX.length + 40;
  const isContract = codeLc !== "0x" && !isDelegated;
  const nonce = Number(BigInt(nonceHex));
  const balanceWei = BigInt(balanceHex).toString();
  if (!isContract && !isDelegated && nonce === 0 && balanceWei === "0") return { found: false, chain, address };
  return {
    found: true,
    chain,
    address,
    source_host: host,
    is_contract: isContract,
    is_delegated: isDelegated,
    delegate_address: isDelegated ? "0x" + codeLc.slice(EIP7702_PREFIX.length) : null,
    nonce,
    coin_balance_wei: balanceWei,
  };
}

// --- free identity signals for the RPC path (1.3.0) ------------------------
// Sourcify: open verified-source repository (also used by TCS-6), keyed by chain id.
// ENS: the address's Ethereum reverse record, read on chain through Pocket's public
// Ethereum RPC and accepted only when the name resolves forward to the same address.

const CHAIN_IDS = { eth: 1, base: 8453, arbitrum: 42161, polygon: 137 };
const ENS_REGISTRY = "0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e";
const { namehash } = require("./keccak");

async function sourcifyVerified(chain, address) {
  const url = `https://sourcify.dev/server/v2/contract/${CHAIN_IDS[chain]}/${address}`;
  const res = await withRetry(() => fetchJSON(url), 1);
  if (res.status === 404) return { verified: false, match: null, url };
  if (!res.ok) throw new UpstreamError(`Sourcify lookup failed: HTTP ${res.status}`);
  const m = res.body && res.body.match;
  return { verified: m === "match" || m === "exact_match", match: m || null, url };
}

const asAddress = (ret) => "0x" + ret.replace(/^0x/, "").padStart(64, "0").slice(24).toLowerCase();

function decodeString(ret) {
  const h = ret.replace(/^0x/, "");
  if (h.length < 128) return null;
  const off = Number.parseInt(h.slice(0, 64), 16) * 2;
  const len = Number.parseInt(h.slice(off, off + 64), 16);
  if (!Number.isSafeInteger(len) || len === 0 || len > 255) return null;
  return Buffer.from(h.slice(off + 64, off + 64 + len * 2), "hex").toString("utf8");
}

async function ethCall(to, data) {
  return rpcCall(POCKET_RPC_HOSTS.eth, "eth_call", [{ to, data }, "latest"]);
}

const ZERO = "0x" + "0".repeat(40);

async function resolverOf(node) {
  return asAddress(await ethCall(ENS_REGISTRY, "0x0178b8bf" + node.toString("hex")));
}

// { name, verified } or { name: null } when the address has no reverse record.
async function ensReverse(address) {
  const node = namehash(`${address.toLowerCase().slice(2)}.addr.reverse`);
  const rev = await resolverOf(node);
  if (rev === ZERO) return { name: null };
  const name = decodeString(await ethCall(rev, "0x691f3431" + node.toString("hex")));
  if (!name || !/^[a-z0-9.-]+$/.test(name)) return { name: null };
  const fwdNode = namehash(name);
  const fwd = await resolverOf(fwdNode);
  if (fwd === ZERO) return { name, verified: false };
  const resolved = asAddress(await ethCall(fwd, "0x3b3b57de" + fwdNode.toString("hex")));
  return { name, verified: resolved === address.toLowerCase() };
}

async function blockscoutAddress(chain, address) {
  validateChainAndAddress(chain, address);
  const host = BLOCKSCOUT_HOSTS[chain];
  if (!host) {
    const e = new UpstreamError(`chain '${chain}' is not served by Blockscout here`);
    e.isClientError = true;
    throw e;
  }
  // One attempt only: a slow explorer falls back to Pocket RPC instead of retrying.
  const [addrRes, countersRes] = await Promise.all([
    withRetry(() => fetchJSON(`https://${host}/api/v2/addresses/${address}`), 1),
    withRetry(() => fetchJSON(`https://${host}/api/v2/addresses/${address}/counters`), 1),
  ]);
  if (!addrRes.ok) {
    if (addrRes.status === 404) return { found: false, chain, address };
    throw new UpstreamError(`Blockscout (${host}) address lookup failed: HTTP ${addrRes.status}`);
  }
  const a = addrRes.body;
  const c = countersRes.ok ? countersRes.body : {};
  return {
    found: true,
    chain,
    address,
    is_contract: !!a.is_contract,
    is_verified: !!a.is_verified,
    is_scam: !!a.is_scam,
    reputation: a.reputation ?? null,
    public_tags: (a.public_tags || []).map((t) => t.display_name || t.label || t),
    ens_name: a.ens_domain_name || null,
    coin_balance_wei: a.coin_balance ?? null,
    transactions_count: c.transactions_count != null ? Number(c.transactions_count) : null,
    token_transfers_count: c.token_transfers_count != null ? Number(c.token_transfers_count) : null,
  };
}

module.exports = {
  isValidDomain,
  isPrivateOrReservedIp,
  resolveSafely,
  rdapLookup,
  dnsSignals,
  tlsCertInfo,
  screeningSearch,
  blockscoutAddress,
  rpcAddress,
  sourcifyVerified,
  ensReverse,
  decodeString,
  CHAIN_IDS,
  BLOCKSCOUT_HOSTS,
  POCKET_RPC_HOSTS,
  rpcCall,
  SUPPORTED_CHAINS,
  EVM_ADDRESS_RE,
};
