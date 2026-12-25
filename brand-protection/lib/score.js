// Deterministic risk score for one lookalike domain: same inputs, same score,
// on every supplier. Findings are signals, never accusations: the labels say
// what was observed ("copies the brand, wallet prompt"), not "fraud".
"use strict";

const METHOD = "bp-risk/6";

// bp-risk/6 (2026-12-25): the password field on Shopify's "store not open yet" page isn't a login, so it no longer
// counts (connectpocket.fr scored 100 on it). Only when Shopify's own network serves the page: lib/fingerprint.js.
// Everything else about such a site still counts, so a copied icon or a wallet prompt can still make it high.
// Also: a new domain, a fresh certificate and an ordinary brand word in the title can't make a finding high by
// themselves, however the name was found (pocket-pickleball.com, found in a certificate log, scored 75). bp-risk/3
// already held added-word names this way. A distinctive brand in the title or a bank claim still counts as evidence.
// Of 19 high findings for 12 brands on Beta, this moves the 4 with nothing on the page, all of them other businesses.

// bp-risk/5 (2026-11-07) stops ordinary-word brands ("badger", "chime") flagging other
// businesses, from a rescore of all 2,494 stored MainNet findings (invoicebadger.com, a UK
// invoicing site, read as copying Badger DAO):
//  - An ordinary brand word in the title of a site more than 60 days old needs a copied icon or
//    title, or a wallet prompt. Youth alone (up to 180 days) used to be enough.
//  - The name's shape (pay-, invoice-, -app) doesn't count for an ordinary-word brand when the
//    site is over 60 days old, shows a real title of its own (not a placeholder, an error page or
//    its hostname) and nothing points at the brand: no wallet prompt, branded login, host
//    warning, bank claim, or copied icon or title.
//  Distinctive brands (aave, robinhood) are unchanged.

// bp-risk/4 (2026-11-05) reads pages the way non-crypto phishing works, from a hand check of
// 10 fintech and login brands on Beta:
//  - A password field under the brand's name is +30, not +10, and counts as page evidence.
//    transferwises.com (a "TransferWise" bank login) scored only 50.
//  - A page claiming to be a bank or regulated service is +15 when something else supports it.
//  - A host's own phishing warning is +40 and counts as page evidence: an independent party flagged it.
//  - A site the host has pulled is at most low (taken_down), unless its page still asks for
//    a password or a wallet. A dead site shouldn't outrank a live fake.
//  - The name's shape no longer counts on a domain over 3 years old (connectwise.com, 28 years).

// bp-risk/3 (2026-11-05) adds the shape of the name. A live site built from the brand
// plus a word like -wallet or -airdrop is +15, whatever its page says, unless it
// is parked or the brand's own. Picked from 143 such names on Beta: +10 misses most
// of them and +20 sweeps in far too many. The name alone can't make a finding high:
// that needs page evidence too (a wallet prompt, or a copied icon or title).

// bp-risk/2 (2026-11-04), tuned on 1,446 real Beta findings:
//  - A title that only repeats the site's own hostname ("alchemix.me",
//    "synthetix.click | 523: Origin is unreachable") doesn't name the brand.
//  - A brand name that is an ordinary word ("curve", "pocket") turns up on
//    unrelated sites. In a title it needs something else pointing at the brand.
//    A distinctive name ("pancakeswap") scores as it did in bp-risk/1.
//  - A fresh certificate on an established domain is a routine renewal, and any
//    shop has a password field. Both need support: a young domain, an unknown
//    age, a copied icon or title, a wallet prompt, or a distinctive name in the title.
// A word missing from this list is treated as distinctive, so the list can only
// ever miss a false alarm, never hide a finding by accident.
const COMMON_BRAND_WORDS = new Set([
  "curve", "pocket", "compound", "silo", "badger", "gearbox", "euler", "morpho", "sky", "origin", "cow", "lido", "yearn",
  "balancer", "threshold", "stargate", "inverse", "shapeshift", "brand", "anchor", "apex", "atlas", "beacon", "bolt",
  "bridge", "chain", "circle", "coin", "core", "cross", "delta", "echo", "edge", "flow", "forge", "frame", "gate",
  "harbor", "horizon", "hub", "iron", "key", "layer", "lens", "link", "maker", "market", "matrix", "mint", "moon",
  "nexus", "nova", "oasis", "orbit", "peak", "pilot", "pine", "pivot", "pulse", "quest", "radar", "rain", "ridge",
  "river", "rocket", "safe", "scale", "shield", "signal", "solid", "spark", "spring", "stream", "summit", "sun", "swap",
  "terra", "tide", "token", "trust", "union", "unity", "vault", "venture", "wallet", "wave", "zero",
  "wise", "chime", "square", "stripe", "chase", "gap",
]);
const YOUNG_DOMAIN_DAYS = 180;
const ADDED_WORD_POINTS = 15;
const SHAPE_MAX_AGE_DAYS = 1095;
const COMMON_FRESH_DAYS = 60;

// What the page title says about the brand, once the site's own hostname is taken
// out: "none", "common" (only ordinary words) or "distinctive". A page without
// term detail counts as distinctive, the same as a word missing from the list.
function titleSignal(page) {
  if (!page || !page.brand_in_title) return { kind: "none", word: null };
  const terms = page.brand_terms_in_title;
  if (!Array.isArray(terms)) return { kind: "distinctive", word: null };
  let title = String(page.title || "").toLowerCase();
  const host = String(page.final_host || "").toLowerCase();
  for (const h of [host, host.replace(/^www\./, "")]) if (h) title = title.split(h).join(" ");
  const left = terms.map((t) => String(t).toLowerCase()).filter((t) => title.includes(t));
  if (left.length === 0) return { kind: "none", word: null };
  return { kind: left.every((t) => COMMON_BRAND_WORDS.has(t)) ? "common" : "distinctive", word: left[0] };
}

// A title that says who runs the site: not empty, not just the site's own hostname, not a
// hosting placeholder, a browser check, an error page or a bare action ("Connect", "Sign in",
// what a phishing page shows). Only such a title can show that the site belongs to some other
// business.
const PLACEHOLDER_TITLE = /^(home|index|welcome|untitled|loading|default|zoho|fastpanel|just a moment|attention required|access denied|site not found|page not found|not found|forbidden|error|coming soon|under construction|connect|log ?in|sign ?in|sign ?up|verify|verification|account|wallet|claim|support|dashboard|app)\b/i;
function hasOwnTitle(page) {
  let t = String((page && page.title) || "").toLowerCase();
  const host = String((page && page.final_host) || "").toLowerCase();
  for (const h of [host, host.replace(/^www\./, "")]) if (h) t = t.split(h).join(" ");
  t = t.replace(/[|·\-—:,.]+/g, " ").replace(/\s+/g, " ").trim();
  if (t.length < 4) return false;
  if (/\b[45]\d\d\b/.test(t)) return false;
  return !PLACEHOLDER_TITLE.test(t);
}

// Nameservers that millions of unrelated domains share (registrar defaults,
// parking, shared hosting). An identical set there says nothing about owner.
const SHARED_NS = [
  "domaincontrol.com", "registrar-servers.com", "dnsowl.com", "googledomains.com", "name-services.com",
  "parkingcrew.net", "sedoparking.com", "bodis.com", "above.com", "dan.com", "afternic.com", "hostinger.com",
  "dns-parking.com", "namebrightdns.com", "porkbun.com", "dynadot.com", "ui-dns.com", "ui-dns.de", "ui-dns.org",
  "ui-dns.biz", "hichina.com", "dnspod.net", "nsone.net", "wixdns.net", "squarespacedns.com", "vercel-dns.com",
  "digitalocean.com", "linode.com", "hover.com", "gandi.net", "ovh.net", "1and1.com", "secureserver.net",
];

// Same nameserver set as an official domain, on a provider that hands out
// per-account sets (e.g. a Cloudflare pair): very likely the same owner.
function sharesOfficialDns(dnsNs, officialNsSets) {
  if (!Array.isArray(dnsNs) || dnsNs.length === 0 || !Array.isArray(officialNsSets)) return false;
  const set = [...dnsNs].map((n) => n.toLowerCase().replace(/\.$/, "")).sort();
  if (set.some((n) => SHARED_NS.some((g) => n === g || n.endsWith(`.${g}`)))) return false;
  const key = set.join(",");
  return officialNsSets.includes(key);
}

function riskScore({ dns, rdap, cert, page, official, ct, fuzzer }) {
  const reasons = [];
  let score = 0;
  const add = (pts, why) => { score += pts; reasons.push(`${why} (${pts >= 0 ? "+" : ""}${pts})`); };

  if (!dns || !dns.exists) return { score: 0, level: "none", status: "not_registered", reasons: ["name does not exist in DNS"], method: METHOD };

  if (dns.resolves) add(15, "resolves to an address");
  else add(5, "registered (has DNS) but no web address");
  if (dns.mx && dns.mx.length > 0) add(5, "can receive email (MX)");

  if (rdap && rdap.registered && rdap.age_days != null) {
    if (rdap.age_days <= 30) add(25, `registered ${rdap.age_days} days ago`);
    else if (rdap.age_days <= 180) add(10, `registered ${rdap.age_days} days ago`);
    else if (rdap.age_days > 1825) add(-10, `registered ${Math.floor(rdap.age_days / 365)} years ago`);
  }
  const young = !!(rdap && rdap.registered && rdap.age_days != null && rdap.age_days <= YOUNG_DOMAIN_DAYS);
  const ageKnown = !!(rdap && rdap.registered && rdap.age_days != null);
  const pageRead = !!(page && page.reachable && !page.skipped);
  const sameIcon = !!(pageRead && official && official.icon_sha256 && page.icon_sha256 === official.icon_sha256);
  const sameTitle = !!(pageRead && official && official.title && page.title && page.title === official.title);
  const walletPrompt = !!(pageRead && page.wallet_prompt);
  const supported = young || sameIcon || sameTitle || walletPrompt;
  const title = pageRead ? titleSignal(page) : { kind: "none", word: null };
  const renewalNeedsNoSupport = !ageKnown || supported || title.kind === "distinctive";
  const freshCert = !!(cert && cert.currently_valid && cert.issued_days_ago != null && cert.issued_days_ago <= 30);
  if (freshCert && renewalNeedsNoSupport) add(10, `TLS certificate issued ${cert.issued_days_ago} days ago`);
  if (ct && ct.seen) add(5, "new certificate seen in Certificate Transparency logs");

  const fresh = ageKnown && rdap.age_days <= COMMON_FRESH_DAYS;
  const commonTitleSupported = (supported && (!ageKnown || fresh)) || sameIcon || sameTitle || walletPrompt;
  const passwordField = !!(pageRead && page.has_password_form && !page.store_not_open);
  const brandedLogin = !!(passwordField && (title.kind === "distinctive" || (title.kind === "common" && supported)));
  const hostWarning = !!(pageRead && page.host_phishing_warning);
  let copiesBrand = false;
  let bankClaim = false;
  let toOfficial = false;
  const sameOwner = !!(official && sharesOfficialDns(dns.ns, official.ns_sets));
  if (sameOwner) add(-40, `uses the same nameservers as the official site (${dns.ns.slice(0, 2).join(", ")}), likely the brand's own`);
  if (page && page.final_host && official && Array.isArray(official.domains)) {
    toOfficial = official.domains.some((d) => page.final_host === d || page.final_host.endsWith(`.${d}`));
  }
  if (toOfficial) {
    add(-40, `redirects to the official site (${page.final_host}), likely the brand's own defensive registration`);
  } else if (page && page.reachable && !page.skipped) {
    if (page.parked) add(-20, "page looks parked or for sale");
    if (title.kind === "distinctive" || (title.kind === "common" && commonTitleSupported)) { add(15, "page title names the brand"); copiesBrand = true; }
    else if (title.kind === "common") add(5, `page title contains the common word "${title.word}", with nothing else pointing at the brand`);
    else if (page.brand_in_page) add(5, "page text names the brand");
    if (sameIcon) {
      add(20, "site icon is byte-identical to the official site's");
      copiesBrand = true;
    }
    if (sameTitle) {
      add(10, "page title is identical to the official site's");
      copiesBrand = true;
    }
    if (brandedLogin) add(30, "page asks for a password under the brand's name");
    else if (page.store_not_open) reasons.push("the password field is Shopify's own page for a shop that hasn't opened, so it isn't counted");
    else if (passwordField && renewalNeedsNoSupport) add(10, "page has a password field");
    if (walletPrompt) add(20, "page asks to connect a wallet or enter a recovery phrase");
    if (page.bank_claim && (title.kind !== "none" || page.brand_in_page) && supported) { bankClaim = true; add(15, "page presents itself as a bank or regulated service"); }
    if (hostWarning) add(40, "the site's host shows a suspected-phishing or misleading-site warning");
  }

  const oldDomain = !!(rdap && rdap.registered && rdap.age_days != null && rdap.age_days > SHAPE_MAX_AGE_DAYS);
  const brandLabels = official && Array.isArray(official.domains) ? official.domains.map((d) => String(d).split(".")[0].toLowerCase()) : [];
  const commonBrand = brandLabels.length > 0 && brandLabels.every((l) => COMMON_BRAND_WORDS.has(l));
  const nothingPoints = !walletPrompt && !brandedLogin && !hostWarning && !sameIcon && !sameTitle && !(page && page.bank_claim);
  const unrelatedSite = commonBrand && ageKnown && !fresh && pageRead && !copiesBrand && hasOwnTitle(page) && nothingPoints;
  const shapeCounts = fuzzer === "added-word" && dns.resolves && !toOfficial && !sameOwner && !(page && page.parked) && !oldDomain && !unrelatedSite;
  if (shapeCounts) add(ADDED_WORD_POINTS, "name adds a phishing-style word to the brand");

  score = Math.max(0, Math.min(100, score));
  const pageEvidence = walletPrompt || sameIcon || sameTitle || brandedLogin || hostWarning || (!shapeCounts && (title.kind === "distinctive" || bankClaim));
  if (score > 69 && !pageEvidence) {
    score = 69;
    reasons.push("held at 69: the page itself shows no wallet prompt, branded login or copied icon or title");
  }
  const takenDown = !!(pageRead && page.taken_down && !walletPrompt && !page.has_password_form && !hostWarning);
  if (takenDown && !toOfficial && !sameOwner) {
    score = Math.min(score, 30);
    reasons.push("the site's host has taken it down");
  }
  // The brand's own site never reads as a medium or high risk, however much it "copies the brand".
  if (toOfficial || sameOwner) score = Math.min(score, 20);
  const level = score >= 70 ? "high" : score >= 40 ? "medium" : "low";
  let status;
  if (toOfficial) status = "redirects_to_official";
  else if (sameOwner) status = "likely_brand_owned";
  else if (takenDown) status = "taken_down";
  else if (page && page.parked) status = "parked";
  else if (copiesBrand) status = "copies_brand";
  else if (dns.resolves) status = page && page.reachable ? "live" : "resolves";
  else status = "registered_not_live";
  return { score, level, status, reasons, method: METHOD };
}

module.exports = { riskScore, sharesOfficialDns, titleSignal, hasOwnTitle, METHOD };
