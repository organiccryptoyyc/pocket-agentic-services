// Brand Protection Monitor: a Pocket Network service.
//
// Finds lookalike domains of a brand (typos, homoglyphs, TLD swaps, added
// words like "-claim" or "-airdrop", and names seen in Certificate
// Transparency logs), checks which ones exist, and for those reads the
// registry (RDAP), the TLS certificate and the homepage. Each finding gets a
// deterministic 0-100 risk score with reasons and an evidence record with
// fetch times and SHA-256 hashes. Detection and evidence only: no takedowns.
//
// The Raspberry Pi collector runs the full scans and pushes them through the
// private ingest listener (lib/ingest.js). This server answers from that
// store; for a brand nobody has watched yet it runs a quick, deadline-bounded
// DNS-only scan and queues the brand for the Pi's next full run.
"use strict";

const { createServer, ClientError } = require("./lib/http");
const { cached } = require("./lib/net");
const checks = require("./lib/checks");
const store = require("./lib/store");
const { scanBrand, brandIdFor } = require("./lib/scan");
const { startIngest } = require("./lib/ingest");
const photo = require("./lib/photo");
const { addHosting, evidenceHosting } = require("./lib/hosting-report");

const SERVICE = "brand-protection";
const VERSION = "0.3.2";
const QUICK = {
  deadlineMs: Number(process.env.BP_QUICK_DEADLINE_MS || 9000),
  maxCandidates: Number(process.env.BP_QUICK_MAX_CANDIDATES || 120),
  dnsConcurrency: 40,
  deepLimit: 0,
  skipOfficial: true,
};
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

// --- input ------------------------------------------------------------------

function domainList(body, field, max) {
  const v = body?.[field];
  if (!Array.isArray(v) || v.length < 1 || v.length > max) {
    throw new ClientError(422, "invalid_input", `field '${field}' must be an array of 1-${max} domain names`);
  }
  return v.map((d) => {
    const s = typeof d === "string" ? d.trim().toLowerCase().replace(/\.$/, "") : "";
    if (!checks.isValidDomain(s)) throw new ClientError(422, "invalid_input", `'${d}' in '${field}' is not a valid domain name (e.g. "uniswap.org")`);
    return s;
  });
}

function oneDomain(body, field) {
  return domainList({ [field]: [body?.[field]] }, field, 1)[0];
}

function brandRequest(body) {
  const official_domains = domainList(body, "official_domains", 5);
  const brand = typeof body?.brand === "string" && body.brand.trim() ? body.brand.trim().slice(0, 64) : official_domains[0];
  const kw = body?.keywords === undefined ? [] : body.keywords;
  if (!Array.isArray(kw) || kw.length > 10 || !kw.every((k) => typeof k === "string" && k.length <= 40)) {
    throw new ClientError(422, "invalid_input", "field 'keywords' must be an array of at most 10 strings (40 chars each)");
  }
  return { brand, official_domains, keywords: kw };
}

function sinceAndLimit(body) {
  let since = null;
  if (body?.since !== undefined) {
    since = Date.parse(body.since);
    if (!Number.isFinite(since)) throw new ClientError(422, "invalid_input", "field 'since' must be an RFC 3339 timestamp, e.g. 2026-11-01T00:00:00Z");
  }
  const limit = body?.limit === undefined ? DEFAULT_LIMIT : Number(body.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new ClientError(422, "invalid_input", `field 'limit' must be an integer 1-${MAX_LIMIT}`);
  return { since, limit };
}

// --- output -----------------------------------------------------------------

// What a scan read (0.1.15), so "no findings" says where we looked. Full scans run on the collector;
// quick scans run here, DNS only. Counts are in `coverage`; this names the sources behind them.
function searchedFor(doc) {
  const c = doc.coverage || {};
  const full = doc.scan_type === "full";
  const sources = [
    { check: "dns", what: "address records for every generated lookalike name", where: full ? "the collector's DNS resolver" : "this service's DNS resolver", names_checked: c.candidates_dns_checked ?? null, errors: c.dns_errors ?? null },
  ];
  if (full) {
    sources.push(
      { check: "registry", what: "registration date and registrar of each existing lookalike", where: "each TLD's RDAP server, found through IANA's bootstrap list (data.iana.org/rdap/dns.json)", names_checked: c.full_checks ?? null },
      { check: "certificate_and_homepage", what: "TLS certificate and homepage of each existing lookalike", where: "read directly from each lookalike domain", names_checked: c.full_checks ?? null },
      { check: "certificate_transparency", what: "names in new certificates that contain the brand", where: "Let's Encrypt and Google Certificate Transparency logs, followed continuously by the service", hits_used: c.ct_hits ?? null },
    );
  }
  return {
    scan_type: doc.scan_type,
    as_of: doc.as_of,
    lookalike_names_generated: c.candidates_generated ?? null,
    sources,
    complete: c.partial === false,
    ...(full ? {} : { not_checked: "registry, certificate, homepage and certificate-log checks (they run in the collector's full scan)" }),
  };
}

function report(doc, { since, limit }, extra = {}) {
  let findings = doc.findings;
  if (since !== null) findings = findings.filter((f) => Date.parse(f.changed_at || f.first_seen) > since);
  const ageHours = Math.round((Date.now() - Date.parse(doc.as_of)) / 360_000) / 10;
  return {
    service: SERVICE,
    version: VERSION,
    fetched_at: new Date().toISOString(),
    brand_id: doc.brand_id,
    brand: doc.brand,
    official_domains: doc.official_domains,
    as_of: doc.as_of,
    age_hours: ageHours,
    scan_type: doc.scan_type,
    ...extra,
    collector_warnings: doc.collector_warnings || [],
    method: doc.method,
    coverage: doc.coverage,
    searched: searchedFor(doc),
    since: since === null ? null : new Date(since).toISOString(),
    findings_total: findings.length,
    findings_returned: Math.min(limit, findings.length),
    findings: findings.slice(0, limit),
    risk_scale: "0-100, higher means more signs of impersonation; 70+ high, 40-69 medium; unchecked means only DNS was read, so the page and registry have not been assessed and the number is a floor, not a verdict",
    note: "Findings are observed signals (lookalike name, recent registration, fresh certificate, page copies the brand, " +
      "wallet or password prompt), not a finding of fraud. Detection and evidence only. Fetch /v1/brand/evidence " +
      "with a finding's evidence_id for fetch times and SHA-256 hashes.",
  };
}

// One quick scan per brand at a time, however many callers ask at once.
const inFlight = new Map();

async function quickScan(req) {
  const id = brandIdFor(req.official_domains);
  if (!inFlight.has(id)) {
    inFlight.set(id, (async () => {
      try {
        const result = await scanBrand(req, QUICK);
        return store.saveResult({ ...result, scan_type: "quick" });
      } finally {
        inFlight.delete(id);
      }
    })());
  }
  return inFlight.get(id);
}

// --- routes -----------------------------------------------------------------

async function handleScan(body) {
  const req = brandRequest(body);
  const opts = sinceAndLimit(body);
  const brand_id = brandIdFor(req.official_domains);
  const watch = store.touchWatch({ brand_id, ...req });
  let doc = store.loadBrand(brand_id);
  let queued = false;
  if (!doc) {
    doc = await quickScan(req);
    queued = true;
  }
  const full = doc.scan_type === "full";
  return addHosting(report(doc, opts, {
    full_scan: full ? "done" : (watch.added === false && watch.reason ? "not_queued_watch_list_full" : "queued"),
    ...(queued || !full ? { next_step: "A full scan (registry, certificate and homepage checks) runs on the collector's next cycle; call again later." } : {}),
  }), store.loadEvidence);
}

async function handleLookalikes(body) {
  const domain = oneDomain(body, "domain");
  const opts = sinceAndLimit(body);
  const brand_id = brandIdFor([domain]);
  const stored = store.loadBrand(brand_id);
  if (stored) return addHosting(report(stored, opts, { source: "watch_list" }), store.loadEvidence);
  const { value } = await cached(`lookalikes:${brand_id}`, 3_600_000, () => scanBrand({ brand: domain, official_domains: [domain] }, QUICK));
  const byId = new Map((value.evidence || []).map((e) => [e.evidence_id, e]));
  return addHosting(report({ ...value, scan_type: "quick" }, opts, {
    source: "live_dns_only",
    next_step: "Call POST /v1/brand/scan to add this brand to the watch list for full checks.",
  }), (id) => byId.get(id) || null);
}

async function handleEvidence(body) {
  const id = body?.evidence_id;
  if (typeof id !== "string" || !store.EVIDENCE_ID_RE.test(id)) {
    throw new ClientError(422, "invalid_input", "field 'evidence_id' must be the 24-hex id from a finding");
  }
  const e = store.loadEvidence(id);
  if (!e) throw new ClientError(404, "not_found", `no evidence record '${id}' (records are kept while their finding is current, and 30 days after)`);
  return { service: SERVICE, version: VERSION, fetched_at: new Date().toISOString(), ...e, hosting: await evidenceHosting(e) };
}

async function handleWatched() {
  const w = store.loadWatch();
  const brands = Object.entries(w.brands).map(([brand_id, b]) => {
    const doc = store.loadBrand(brand_id);
    return {
      brand_id,
      brand: b.brand,
      official_domains: b.official_domains,
      watched_since: b.added_at,
      last_scan_at: doc ? doc.as_of : null,
      scan_type: doc ? doc.scan_type : null,
      high_risk_findings: doc ? doc.findings.filter((f) => f.risk_level === "high").length : 0,
    };
  }).sort((a, b) => a.brand_id.localeCompare(b.brand_id));
  return { service: SERVICE, version: VERSION, fetched_at: new Date().toISOString(), count: brands.length, max_watched: store.MAX_WATCHED, brands };
}

// POST /v1/brand/photo (0.1.14): photo provenance check (lib/photo.js, bp-photo/1). Was this photo signed,
// by which address, and is it anchored on-chain? Never returns coordinates.
async function handlePhoto(body) {
  const q = body && typeof body === "object" ? body : {};
  const unknown = Object.keys(q).filter((k) => !["image_url", "sha256", "address", "tx_hash"].includes(k));
  if (unknown.length) throw new ClientError(422, "invalid_input", `unknown field(s): ${unknown.join(", ")}; use image_url, sha256, address, tx_hash`);
  try {
    const out = await photo.verify(q);
    return { service: SERVICE, version: VERSION, fetched_at: new Date().toISOString(), ...out };
  } catch (e) {
    if (e instanceof ClientError) throw e;
    if (e instanceof photo.InputError) throw new ClientError(422, "invalid_input", e.message);
    throw new ClientError(502, "upstream_unavailable", `photo check could not finish: ${String(e.message || e).slice(0, 200)}`);
  }
}

// 0.3.2: bp-risk/6 also holds a finding at 69 when only its age, certificate and an ordinary brand word point at it.
// 0.3.1: bp-risk/6, Shopify's "store not open yet" password page isn't read as a login.
// 0.3.0: scan, lookalikes and evidence add `hosting`: the network and country behind each lookalike's address
// (lib/hosting.js, IPinfo Lite; never scored). Off without IPINFO_TOKEN.
// 0.1.11: no paid-API change; a third, internal-only listener (lib/lookup.js, :8091) answers
// GET /internal/domain for agent-trust's /v1/preflight (never routed by Caddy or the RelayMiner).
// 0.1.10: no API change; the image also runs ct-follow.js (certificate-log follower, own container,
// package-psm.js --ct) and the private ingest listener serves its hits at GET /ingest/ct-hits.
// 0.1.9: scan, lookalikes and evidence also carry the shared `verified` block (lib/verified.js).
const { withVerified } = require("./lib/verified");
const verifiedRoute = (route, handler) => async (body) => withVerified(route, await handler(body), VERSION);
const routes = new Map([
  ["POST /v1/brand/scan", verifiedRoute("/v1/brand/scan", handleScan)],
  ["POST /v1/brand/lookalikes", verifiedRoute("/v1/brand/lookalikes", handleLookalikes)],
  ["POST /v1/brand/evidence", verifiedRoute("/v1/brand/evidence", handleEvidence)],
  ["GET /v1/brand/watched", handleWatched],
  ["POST /v1/brand/photo", handlePhoto],
]);

const server = createServer({ service: SERVICE, version: VERSION, versionPath: "/v1/version", healthPath: "/v1/health", routes });
const PORT = Number(process.env.PORT || 8080);
server.listen(PORT, "0.0.0.0", () => console.log(`${SERVICE} v${VERSION} listening on :${PORT}`));
const ingest = startIngest();
const lookup = require("./lib/lookup").startLookup();

module.exports = { server, ingest, lookup };
