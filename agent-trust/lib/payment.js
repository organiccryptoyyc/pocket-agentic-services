// x402 payment check for /v1/preflight (agent-trust 1.12.0): what a seller's URL asks to be paid, and to whom.
//
// One unpaid request goes to the URL. Nothing is ever paid or signed. The answer's payment request (x402 v2: the
// PAYMENT-REQUIRED header; v1: the JSON body) is reduced to scheme, network, asset, amount and payTo. Everything in
// it is the seller's own text, so each field must match a strict pattern before it is repeated, and descriptions
// are never repeated.
"use strict";

const https = require("https");
const { ClientError } = require("./http");

const QUOTE_WAIT_MS = 5000;
const MAX_BODY = 256 * 1024;
const MAX_OPTIONS = 50;
const MAX_PAYEES = 10;
const USER_AGENT = "agent-trust/1.0 (+https://github.com/organiccryptoyyc/pocket-agentic-services)";

// Chains the address reputation check covers. x402 v1 uses plain names, v2 CAIP-2 ids.
const REPUTATION_CHAIN = { "eip155:1": "eth", "eip155:8453": "base", "eip155:42161": "arbitrum", "eip155:137": "polygon" };
const NETWORK_ALIAS = {
  ethereum: "eip155:1", base: "eip155:8453", "base-sepolia": "eip155:84532", arbitrum: "eip155:42161", polygon: "eip155:137",
  avalanche: "eip155:43114", solana: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "solana-devnet": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
};
const normNetwork = (n) => NETWORK_ALIAS[n.toLowerCase()] || n;

const EVM_RE = /^0x[0-9a-fA-F]{40}$/;
const ADDRESS_RE = /^[A-Za-z0-9]{20,128}$/;
const RE = { scheme: /^[A-Za-z0-9_-]{1,32}$/, network: /^[A-Za-z0-9:_-]{1,72}$/, asset: /^[A-Za-z0-9:._/-]{1,140}$/, payTo: /^[A-Za-z0-9:._-]{1,128}$/, amount: /^[0-9]{1,78}$/ };

// EVM addresses ignore case; other chains' addresses don't.
const sameAddress = (a, b) => (EVM_RE.test(a) && EVM_RE.test(b) ? a.toLowerCase() === b.toLowerCase() : a === b);

// --- input -------------------------------------------------------------------

const bad = (m) => new ClientError(422, "invalid_input", m);

// payment: true, or {method?, expected_pay_to?, network?, asset?, max_amount?}. Needs an https url.
function parsePayment(v, url) {
  if (v === undefined || v === null || v === false) return null;
  const p = v === true ? {} : v;
  if (typeof p !== "object" || Array.isArray(p)) throw bad("field 'payment' must be true or an object");
  if (!url) throw bad("'payment' needs 'url', the paid endpoint to ask");
  const u = new URL(url);
  if (u.protocol !== "https:" || u.port || u.username || u.password) throw bad("'payment' needs an https URL on the default port, with no user name or password in it");
  const known = ["method", "expected_pay_to", "network", "asset", "max_amount"];
  const extra = Object.keys(p).find((k) => !known.includes(k));
  // A misspelt expectation must not be dropped silently: the caller would think it had been checked.
  if (extra) throw bad(`unknown field 'payment.${extra.slice(0, 40)}'; known: ${known.join(", ")}`);
  const str = (k, re, what) => {
    if (p[k] === undefined || p[k] === null) return null;
    if (typeof p[k] !== "string" || !re.test(p[k])) throw bad(`field 'payment.${k}' must be ${what}`);
    return p[k];
  };
  const method = (str("method", /^(get|post)$/i, "GET or POST") || "GET").toUpperCase();
  const expected_pay_to = str("expected_pay_to", ADDRESS_RE, "a wallet address (letters and digits, 20-128 characters)");
  const network = str("network", RE.network, "a network id, e.g. \"eip155:8453\" or \"base\"");
  const asset = str("asset", RE.asset, "a token address");
  const max_amount = str("max_amount", RE.amount, "a string of digits, in the asset's smallest unit (e.g. \"10000\" is 0.01 USDC)");
  if (max_amount !== null && !asset) throw bad("'payment.max_amount' needs 'payment.asset', because the amount is in that token's smallest unit");
  return { method, expected_pay_to, network: network && normNetwork(network), asset, max_amount };
}

// --- the unpaid request --------------------------------------------------------

// Connects to the already-vetted address, so a second DNS answer can't redirect the request to an internal host.
// Redirects are reported, never followed. POST sends an empty JSON object: caller content is never relayed.
function fetchQuote(url, ip, method, { waitMs = QUOTE_WAIT_MS, request = https.request, port } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const body = method === "POST" ? "{}" : null;
    const started = Date.now();
    let timer = null;
    let settled = false;
    const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
    const req = request({
      host: ip, servername: u.hostname, port: port || 443, method, path: u.pathname + u.search, agent: false,
      headers: { Host: u.host, Accept: "application/json", "Accept-Encoding": "identity", "User-Agent": USER_AGENT, ...(body ? { "Content-Type": "application/json", "Content-Length": body.length } : {}) },
    }, (res) => {
      const response_ms = Date.now() - started;
      const chunks = [];
      let size = 0;
      const finish = (truncated) => done(resolve, { status: res.statusCode, header: res.headers["payment-required"] || null, body: truncated ? null : Buffer.concat(chunks).toString("utf8"), response_ms });
      // Only a 402 body can hold a quote; nothing else is read.
      if (res.statusCode !== 402) { finish(true); req.destroy(); return; }
      res.on("data", (c) => {
        size += c.length;
        if (size > MAX_BODY) { finish(true); req.destroy(); } else chunks.push(c);
      });
      res.on("end", () => finish(false));
      res.on("error", (e) => done(reject, e));
      res.on("aborted", () => done(reject, new Error("the connection closed before the answer was complete")));
    });
    timer = setTimeout(() => { done(reject, new Error(`no complete answer within ${waitMs / 1000} s`)); req.destroy(); }, waitMs);
    req.on("error", (e) => done(reject, e));
    req.end(body || undefined);
  });
}

// --- the quote -------------------------------------------------------------------

function parseQuote({ header, body }) {
  const tries = [];
  if (header) tries.push(() => JSON.parse(Buffer.from(String(header), "base64").toString("utf8")));
  if (body) tries.push(() => JSON.parse(body));
  for (const t of tries) {
    let q;
    try { q = t(); } catch { continue; }
    if (!q || !Array.isArray(q.accepts) || !q.accepts.length) continue;
    const options = [];
    let malformed = Math.max(0, q.accepts.length - MAX_OPTIONS);
    for (const a of q.accepts.slice(0, MAX_OPTIONS)) {
      const o = a && typeof a === "object" ? { scheme: a.scheme, network: a.network, asset: a.asset, amount: a.amount !== undefined ? a.amount : a.maxAmountRequired, payTo: a.payTo } : {};
      if (Object.keys(RE).every((k) => typeof o[k] === "string" && RE[k].test(o[k]))) options.push({ scheme: o.scheme, network: normNetwork(o.network), asset: o.asset, amount: o.amount, pay_to: o.payTo });
      else malformed++;
    }
    return { x402_version: Number.isInteger(q.x402Version) ? q.x402Version : null, options, malformed };
  }
  return null;
}

// --- checks ----------------------------------------------------------------------

const check = (id, result, method, summary, extra = {}) => ({ id, result, method, summary, ...extra });

// Returns {check, quote}; quote is null when there is nothing to screen.
function quoteCheck(r, method) {
  const id = "payment_quote";
  const none = (result, summary) => ({ check: check(id, result, "heuristic", summary, { data: { http_status: r.status, method }, response_ms: r.response_ms }), quote: null });
  if (r.status >= 200 && r.status < 300) return none("not_available", `answered HTTP ${r.status} without asking for payment, so there is no payment request to check`);
  if (r.status >= 300 && r.status < 400) return none("unknown", `redirects (HTTP ${r.status}); redirects are not followed, so check the final URL`);
  if (r.status >= 500) return none("warn", `the endpoint is failing (HTTP ${r.status})`);
  if (r.status !== 402) return none("unknown", `answered HTTP ${r.status}, not a payment request; check the URL${method === "GET" ? ", or set payment.method to POST if it takes POST" : ""}`);
  const q = parseQuote(r);
  if (!q || !q.options.length) return none("warn", "asks for payment (HTTP 402), but its payment request can't be read as x402");
  const data = { http_status: 402, method, x402_version: q.x402_version, options: q.options, unreadable_options: q.malformed };
  const n = q.options.length;
  const what = `asks for payment with ${n} readable option${n === 1 ? "" : "s"}`;
  return { check: check(id, q.malformed ? "warn" : "pass", "heuristic", q.malformed ? `${what}; ${q.malformed} more can't be read and were not checked` : what, { data, response_ms: r.response_ms }), quote: q };
}

// pass: every option meets the caller's terms. warn: only some do. fail: none does.
function termsCheck(options, p) {
  const id = "payment_terms";
  if (!p.expected_pay_to && !p.network && !p.asset && p.max_amount === null) return check(id, "not_available", "definitive", "no expected terms given (payment.expected_pay_to, network, asset, max_amount), so the quote is not compared with anything");
  const misses = (o) => [
    p.network && o.network !== p.network ? "network" : null,
    p.asset && !sameAddress(o.asset, p.asset) ? "asset" : null,
    p.expected_pay_to && !sameAddress(o.pay_to, p.expected_pay_to) ? "pay_to" : null,
    p.max_amount !== null && BigInt(o.amount) > BigInt(p.max_amount) ? "amount" : null,
  ].filter(Boolean);
  const results = options.map((o, i) => ({ option: i, mismatches: misses(o) }));
  const ok = results.filter((r) => !r.mismatches.length).map((r) => r.option);
  const data = { matching_options: ok, mismatched_options: results.filter((r) => r.mismatches.length) };
  if (ok.length === options.length) return check(id, "pass", "definitive", "every payment option matches the terms you expect", { data });
  if (ok.length) return check(id, "warn", "definitive", `only option${ok.length === 1 ? "" : "s"} ${ok.join(", ")} of ${options.length} (counted from 0) match${ok.length === 1 ? "es" : ""} the terms you expect; pay with no other`, { data });
  const fields = [...new Set(results.flatMap((r) => r.mismatches))];
  return check(id, "fail", "definitive", `no payment option matches the terms you expect (differs on ${fields.join(", ")})`, { data });
}

// The distinct wallets a quote pays, each with the chain its reputation can be read on (or null).
function payeesOf(options) {
  const out = [];
  for (const o of options) {
    const chain = EVM_RE.test(o.pay_to) ? REPUTATION_CHAIN[o.network] || null : null;
    if (!out.some((p) => sameAddress(p.address, o.pay_to) && p.chain === chain)) out.push({ address: o.pay_to, chain, is_address: ADDRESS_RE.test(o.pay_to) });
  }
  return out;
}

const RANK = { fail: 0, unknown: 1, warn: 2, pass: 3, not_available: 4 };

// results: [{address, check}] with check from preflight's sanctionsAddressCheck.
function payeeSanctionsCheck(results, unscreened) {
  const id = "payment_payee_sanctions";
  const worst = [...results].sort((a, b) => RANK[a.check.result] - RANK[b.check.result])[0];
  const data = { payees: results.map((r) => ({ address: r.address, result: r.check.result, ...(r.check.data && r.check.data.matches ? { matches: r.check.data.matches } : {}) })), unscreened, list_publish_date: (worst && worst.check.data && worst.check.data.publish_date) || null };
  if (worst && worst.check.result === "fail") return check(id, "fail", "definitive", `payee ${worst.address}: ${worst.check.summary}`, { data });
  if (unscreened) return check(id, "unknown", "definitive", `${unscreened} payee${unscreened === 1 ? "" : "s"} could not be screened (not a wallet address, or more than ${MAX_PAYEES} payees)`, { data });
  if (worst.check.result !== "pass") return check(id, "unknown", "definitive", worst.check.summary, { data });
  return check(id, "pass", "definitive", `no payee is on the OFAC SDN list of ${data.list_publish_date}. Exact-address match only: no wallet clustering`, { data });
}

// A wallet that only receives x402 payments sends no transactions of its own (a facilitator settles them), so a thin
// history says nothing against a seller: it is shown and left out of the verdict. A scam flag still fails.
function payeeReputationCheck(results) {
  const id = "payment_payee_reputation";
  if (!results.length) return check(id, "not_available", "heuristic", "payee history is read on Ethereum, Base, Arbitrum and Polygon only");
  const data = { payees: results.map((r) => ({ address: r.address, chain: r.chain, reputation_score: (r.check.data && r.check.data.reputation_score) ?? null, is_contract: (r.check.data && r.check.data.is_contract) ?? null })) };
  const scam = results.find((r) => r.check.result === "fail");
  if (scam) return check(id, "fail", "heuristic", `payee ${scam.address}: ${scam.check.summary}`, { data });
  const unread = results.find((r) => r.check.result === "unknown");
  if (unread) return check(id, "unknown", "heuristic", `payee ${unread.address}: ${unread.check.summary}`, { data });
  if (results.some((r) => r.check.result === "warn")) return check(id, "not_available", "heuristic", "at least one payee wallet has little or no history of its own; common for wallets that only receive payments, so it is not counted", { data });
  return check(id, "pass", "heuristic", "every payee wallet that can be read has on-chain history", { data });
}

module.exports = { QUOTE_WAIT_MS, MAX_PAYEES, parsePayment, fetchQuote, parseQuote, quoteCheck, termsCheck, payeesOf, payeeSanctionsCheck, payeeReputationCheck };
