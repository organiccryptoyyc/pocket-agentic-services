// Which network an IP address belongs to (1.13.0), from IPinfo Lite: network name, ASN and country.
// The same file is vendored in brand-protection/lib/hosting.js (its test checks the copy is unchanged).
//
// Evidence only: it never changes a score or a verdict. A network or a country is not a sign of fraud, and most
// sites sit behind a CDN, so the answer says when the address is the CDN's and not the site's own server.
//
// Needs IPINFO_TOKEN (free account, https://ipinfo.io). The token goes in a header, never in a URL, so it can't
// reach a log or an error message. IPinfo Lite is CC BY-SA 4.0: every answer that carries it also carries the credit.
"use strict";

const net = require("net");

const API = "https://api.ipinfo.io/lite/";
const TTL_MS = 7 * 86_400_000;
const FAIL_TTL_MS = 60_000;
const MAX_ENTRIES = 20_000;
const TIMEOUT_MS = Number(process.env.IPINFO_TIMEOUT_MS || 2500);
const SOURCE = Object.freeze({
  name: "IPinfo Lite",
  url: "https://ipinfo.io",
  licence: "CC BY-SA 4.0",
  attribution: "IP address data is powered by IPinfo",
});
// Networks that only front other people's sites. Amazon, Google and Microsoft are left out on purpose: the same
// networks also hold customers' own servers, so their name says nothing either way.
const CDN_ASNS = new Set(["AS13335", "AS209242", "AS54113", "AS20940", "AS16625", "AS19551", "AS30148"]);
const CDN_NOTE = "this is a content delivery network that sits in front of the site; the site's own server is not visible";

const cache = new Map(); // ip -> { at, value } | { at, error }
const inFlight = new Map();

const configured = () => !!process.env.IPINFO_TOKEN;
const text = (v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : null);

function shape(ip, j) {
  const asn = typeof j.asn === "string" && /^AS\d+$/.test(j.asn) ? j.asn : null;
  const cdn = asn !== null && CDN_ASNS.has(asn);
  return { ip, asn, network: text(j.as_name), network_domain: text(j.as_domain), country: text(j.country), country_code: text(j.country_code), behind_cdn: cdn, ...(cdn ? { note: CDN_NOTE } : {}) };
}

function remember(ip, entry) {
  cache.delete(ip);
  if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
  cache.set(ip, entry);
}

async function fetchOne(ip) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${API}${encodeURIComponent(ip)}`, { signal: controller.signal, redirect: "error", headers: { Accept: "application/json", Authorization: `Bearer ${process.env.IPINFO_TOKEN}` } });
    if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? "IPinfo refused the operator's token" : `IPinfo answered HTTP ${res.status}`);
    const j = JSON.parse(await res.text());
    if (!j || typeof j !== "object" || (!j.asn && !j.country_code)) throw new Error("IPinfo has no record for this address");
    return shape(ip, j);
  } catch (e) {
    if (e.name === "AbortError") throw new Error("IPinfo did not answer in time");
    if (e instanceof SyntaxError) throw new Error("IPinfo's answer could not be read");
    if (/^IPinfo/.test(e.message)) throw e;
    throw new Error("IPinfo could not be reached");
  } finally {
    clearTimeout(t);
  }
}

// The network of one public IP. Throws an Error with a short, safe message; callers turn that into a status.
async function lookup(ip, now = Date.now()) {
  if (!net.isIP(ip)) throw new Error("not an IP address");
  const hit = cache.get(ip);
  if (hit && now - hit.at < (hit.error ? FAIL_TTL_MS : TTL_MS)) {
    if (hit.error) throw new Error(hit.error);
    return hit.value;
  }
  if (!inFlight.has(ip)) {
    inFlight.set(ip, fetchOne(ip).then(
      (value) => { remember(ip, { at: now, value }); return value; },
      (e) => { remember(ip, { at: now, error: e.message }); throw e; },
    ).finally(() => inFlight.delete(ip)));
  }
  return inFlight.get(ip);
}

// { status: "ok", ...record, source } | { status: "not_configured" | "no_address" | "unavailable", reason }. Never throws.
async function hostingOf(ips) {
  if (!configured()) return { status: "not_configured", reason: "this backend has no IPinfo token" };
  const list = (ips || []).filter((x) => net.isIP(x));
  const ip = list.find((x) => net.isIPv4(x)) || list[0];
  if (!ip) return { status: "no_address", reason: "the domain has no address records, so there is no host to look up" };
  try {
    return { status: "ok", ...(await lookup(ip)), looked_up_as_of: new Date(cache.get(ip) ? cache.get(ip).at : Date.now()).toISOString(), source: SOURCE };
  } catch (e) {
    return { status: "unavailable", ip, reason: e.message };
  }
}

function _reset() {
  cache.clear();
  inFlight.clear();
}

module.exports = { configured, lookup, hostingOf, SOURCE, CDN_ASNS, _reset };
