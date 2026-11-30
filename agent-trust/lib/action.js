// /v1/action-preflight (agent-trust 1.8.0): check a proposed on-chain action before an agent signs it.
//
// The caller sends the transaction it is about to sign ({chain, from, to, data?, value?}) and, optionally, what it
// means to do (intent) and the seller URL it came from. One call then:
//   1. decodes the call (native send, ERC-20 transfer / transferFrom / approve / increaseAllowance, EIP-2612 permit,
//      setApprovalForAll, or an unknown contract call);
//   2. simulates it with eth_simulateV1 on Pocket's own RPC for that chain (transfer tracing on), reading whether it
//      reverts and every asset that leaves or reaches `from`, and every approval it grants;
//   3. compares the stated intent with the decoded call AND with what the simulation actually moved;
//   4. screens every counterparty address (OFAC SDN exact match), the main counterparty's on-chain reputation, the
//      token's control and exit risk (pmic-crypto-signals token-risk, when configured) and the seller URL (the
//      existing /v1/preflight domain checks);
//   5. returns one verdict with the same rule as /v1/preflight.
// The answer describes; it never authorizes. Simulation runs against the latest block: state can change before the
// transaction lands, and a simulation that succeeds is not a guarantee of safety.
// This module has no network code: the server passes in runners.
"use strict";

const crypto = require("crypto");
const { ClientError } = require("./http");
const preflight = require("./preflight");
const mandateLib = require("./mandate");
// 1.10.0: registered DAO treasuries (built from the TCS-6 registry by tools/build-treasuries.js).
const TREASURIES = require("./treasuries.json");

const CHAIN_IDS = { eth: 1, base: 8453, arbitrum: 42161, polygon: 137 };
const EVM_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_RE = /^0x([0-9a-fA-F]{2})*$/;
const MAX_DATA_BYTES = 64 * 1024;
const UNLIMITED = 2n ** 255n; // an allowance at or above this is treated as unlimited
const ETH_PSEUDO = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"; // eth_simulateV1 traceTransfers logs native moves here
const TOPIC_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const TOPIC_APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const TOPIC_APPROVAL_ALL = "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31";

const SELECTORS = {
  "0xa9059cbb": { kind: "erc20_transfer", args: ["address", "uint256"], names: ["recipient", "amount"] },
  "0x23b872dd": { kind: "erc20_transfer_from", args: ["address", "address", "uint256"], names: ["owner", "recipient", "amount"] },
  "0x095ea7b3": { kind: "erc20_approve", args: ["address", "uint256"], names: ["spender", "amount"] },
  "0x39509351": { kind: "erc20_increase_allowance", args: ["address", "uint256"], names: ["spender", "amount"] },
  "0xd505accf": { kind: "erc20_permit", args: ["address", "address", "uint256", "uint256", "uint8", "bytes32", "bytes32"], names: ["owner", "spender", "amount", "deadline"] },
  "0xa22cb465": { kind: "set_approval_for_all", args: ["address", "bool"], names: ["spender", "approved"] },
};
const INTENT_ACTIONS = ["native_transfer", "transfer", "approve", "call"];

const lower = (a) => (typeof a === "string" ? a.toLowerCase() : a);
const word = (hex, i) => hex.slice(10 + i * 64, 10 + (i + 1) * 64);
const wordAddress = (w) => `0x${w.slice(24)}`.toLowerCase();
const topicAddress = (t) => `0x${String(t).slice(26)}`.toLowerCase();
const big = (hex) => BigInt(`0x${hex || "0"}`);

// --- input -----------------------------------------------------------------------

function parseAmount(v, field) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (/^0x[0-9a-fA-F]{1,64}$/.test(s)) return BigInt(s);
  if (/^[0-9]{1,78}$/.test(s)) return BigInt(s);
  throw new ClientError(422, "invalid_input", `field '${field}' must be an integer amount in base units (decimal string or 0x hex), e.g. "1000000"`);
}

function addr(v, field, required = false) {
  if (v === undefined || v === null || v === "") {
    if (required) throw new ClientError(422, "invalid_input", `field '${field}' is required (a 0x address)`);
    return null;
  }
  if (typeof v !== "string" || !EVM_RE.test(v)) throw new ClientError(422, "invalid_input", `field '${field}' must be a 0x address (40 hex characters)`);
  return v.toLowerCase();
}

function parseAction(body) {
  const b = body && typeof body === "object" ? body : {};
  const chain = typeof b.chain === "string" ? b.chain.toLowerCase() : "eth";
  if (!CHAIN_IDS[chain]) throw new ClientError(422, "invalid_input", `field 'chain' must be one of ${Object.keys(CHAIN_IDS).join(", ")}`);
  const from = addr(b.from, "from", true);
  const to = addr(b.to, "to", true);
  const data = b.data === undefined || b.data === null || b.data === "" ? "0x" : String(b.data);
  if (!HEX_RE.test(data)) throw new ClientError(422, "invalid_input", "field 'data' must be 0x-prefixed hex calldata with whole bytes");
  if ((data.length - 2) / 2 > MAX_DATA_BYTES) throw new ClientError(422, "invalid_input", `field 'data' is longer than ${MAX_DATA_BYTES} bytes`);
  const value = parseAmount(b.value, "value") ?? 0n;
  let intent = null;
  if (b.intent !== undefined && b.intent !== null) {
    const i = b.intent;
    if (typeof i !== "object" || Array.isArray(i)) throw new ClientError(422, "invalid_input", "field 'intent' must be an object");
    if (!INTENT_ACTIONS.includes(i.action)) throw new ClientError(422, "invalid_input", `intent.action must be one of ${INTENT_ACTIONS.join(", ")}`);
    intent = {
      action: i.action,
      token: addr(i.token, "intent.token"),
      recipient: addr(i.recipient, "intent.recipient"),
      spender: addr(i.spender, "intent.spender"),
      amount: parseAmount(i.amount, "intent.amount"),
      contract: addr(i.contract, "intent.contract"),
    };
  }
  let url = null;
  if (b.url !== undefined && b.url !== null) {
    if (typeof b.url !== "string" || b.url.length > 2048) throw new ClientError(422, "invalid_input", "field 'url' must be an absolute http(s) URL");
    url = b.url.trim();
  }
  const mandate = mandateLib.parseMandate(b.mandate, CHAIN_IDS);
  return { chain, chain_id: CHAIN_IDS[chain], from, to, data: data.toLowerCase(), value, intent, url, mandate };
}

// --- decode -----------------------------------------------------------------------

function decodeCall(to, data, value) {
  if (data === "0x") {
    return value > 0n ? { kind: "native_transfer", selector: null, token: null, recipient: to, amount: value }
      : { kind: "empty_call", selector: null, token: null, recipient: to, amount: 0n };
  }
  const selector = data.slice(0, 10);
  const s = SELECTORS[selector];
  if (!s) return { kind: "contract_call", selector, token: null, contract: to, recognized: false };
  const words = (data.length - 10) / 64;
  if (words < s.args.length) return { kind: "contract_call", selector, token: null, contract: to, recognized: false, note: `calldata too short for ${s.kind}` };
  const out = { kind: s.kind, selector, token: to, recognized: true };
  s.names.forEach((name, i) => {
    const t = s.args[i];
    const w = word(data, i);
    out[name] = t === "address" ? wordAddress(w) : t === "bool" ? big(w) !== 0n : big(w);
  });
  if (out.amount !== undefined && typeof out.amount === "bigint") out.unlimited = out.amount >= UNLIMITED;
  if (s.kind === "set_approval_for_all") out.unlimited = out.approved === true;
  return out;
}

// --- simulation --------------------------------------------------------------------

// sim: the eth_simulateV1 result (array of blocks). Returns what the one call did to `from`.
function readSimulation(sim, from) {
  const call = Array.isArray(sim) && sim[0] && Array.isArray(sim[0].calls) ? sim[0].calls[0] : null;
  if (!call) return { status: "unreadable" };
  const ok = call.status === "0x1" || call.status === 1;
  const out = {
    status: ok ? "success" : "reverted",
    revert_reason: ok ? null : String((call.error && call.error.message) || "reverted").slice(0, 200),
    gas_used: call.gasUsed ? Number(BigInt(call.gasUsed)) : null,
    block: sim[0].number ? Number(BigInt(sim[0].number)) : null,
    outflows: [], inflows: [], approvals: [],
  };
  for (const log of call.logs || []) {
    const t = (log.topics || []).map(lower);
    const asset = lower(log.address);
    if (t[0] === TOPIC_TRANSFER && t.length === 3) {
      const src = topicAddress(t[1]);
      const dst = topicAddress(t[2]);
      const amount = big(String(log.data || "0x").slice(2) || "0");
      const row = { asset: asset === ETH_PSEUDO ? "native" : asset, from: src, to: dst, amount: amount.toString() };
      if (src === from) out.outflows.push(row);
      if (dst === from) out.inflows.push(row);
    } else if (t[0] === TOPIC_TRANSFER && t.length === 4) {
      const src = topicAddress(t[1]);
      const dst = topicAddress(t[2]);
      const row = { asset, from: src, to: dst, token_id: big(t[3].slice(2)).toString(), amount: "1" };
      if (src === from) out.outflows.push(row);
      if (dst === from) out.inflows.push(row);
    } else if (t[0] === TOPIC_APPROVAL && t.length === 3 && topicAddress(t[1]) === from) {
      const amount = big(String(log.data || "0x").slice(2) || "0");
      out.approvals.push({ asset, spender: topicAddress(t[2]), amount: amount.toString(), unlimited: amount >= UNLIMITED });
    } else if (t[0] === TOPIC_APPROVAL_ALL && t.length === 3 && topicAddress(t[1]) === from) {
      const approved = big(String(log.data || "0x").slice(2) || "0") !== 0n;
      if (approved) out.approvals.push({ asset, spender: topicAddress(t[2]), amount: "all", unlimited: true });
    }
  }
  return out;
}

// --- checks ------------------------------------------------------------------------

const check = (id, result, method, summary, extra = {}) => ({ id, result, method, summary, ...extra });
const short = (a) => (a ? `${a.slice(0, 6)}...${a.slice(-4)}` : "?");

function decodeCheck(d) {
  const data = { kind: d.kind, selector: d.selector };
  if (d.kind === "contract_call") return check("call_decoded", "warn", "heuristic", `an unrecognized contract call (selector ${d.selector}); judged by its simulated effects only`, { data });
  if (d.kind === "empty_call") return check("call_decoded", "warn", "heuristic", "the call sends no value and no data; it does nothing visible", { data });
  return check("call_decoded", "pass", "definitive", `decoded as ${d.kind.replace(/_/g, " ")}`, { data });
}

function simulationCheck(s, err) {
  if (err) return check("simulation", "unknown", "definitive", `the simulation could not run: ${err}`);
  if (s.status === "unreadable") return check("simulation", "unknown", "definitive", "the simulation answer could not be read");
  const data = { block: s.block, gas_used: s.gas_used };
  if (s.status === "reverted") return check("simulation", "fail", "definitive", `the transaction reverts if sent now: ${s.revert_reason}`, { data: { ...data, revert_reason: s.revert_reason } });
  return check("simulation", "pass", "definitive", `succeeds at block ${s.block} (latest), using ${s.gas_used} gas; state can change before it lands`, { data });
}

const KIND_FOR = {
  native_transfer: ["native_transfer"],
  transfer: ["erc20_transfer", "erc20_transfer_from"],
  approve: ["erc20_approve", "erc20_increase_allowance", "erc20_permit", "set_approval_for_all"],
  call: null,
};

// Compares the stated intent with the decoded call and with what the simulation moved.
function intentChecks(intent, d, s, input) {
  if (!intent) {
    return [check("intent_match", "not_available", "definitive", "no intent was given, so the call can only be judged on its own")];
  }
  const problems = [];
  const kinds = KIND_FOR[intent.action];
  if (kinds && !kinds.includes(d.kind)) problems.push(`intent is ${intent.action}, but the call is ${d.kind.replace(/_/g, " ")}`);
  if (intent.action === "call" && intent.contract && intent.contract !== input.to) problems.push(`intent names contract ${short(intent.contract)}, the call goes to ${short(input.to)}`);
  if (intent.token && d.token && intent.token !== d.token) problems.push(`intent token ${short(intent.token)}, call token ${short(d.token)}`);
  if (intent.recipient && d.recipient && intent.recipient !== d.recipient) problems.push(`intent recipient ${short(intent.recipient)}, call recipient ${short(d.recipient)}`);
  if (intent.spender && d.spender && intent.spender !== d.spender) problems.push(`intent spender ${short(intent.spender)}, call spender ${short(d.spender)}`);
  if (intent.amount !== null && typeof d.amount === "bigint" && intent.amount !== d.amount) problems.push(`intent amount ${intent.amount}, call amount ${d.amount}`);
  const out = [];
  out.push(problems.length
    ? check("intent_match", "fail", "definitive", `the call does not match the stated intent: ${problems.join("; ")}`, { data: { problems } })
    : check("intent_match", "pass", "definitive", "the decoded call matches the stated intent"));

  // What actually left `from` in the simulation, against what the intent allows to leave.
  if (s && s.status === "success") {
    const allowed = (row) => {
      if (intent.action === "native_transfer") return row.asset === "native" && (!intent.recipient || row.to === intent.recipient) && (intent.amount === null || BigInt(row.amount) <= intent.amount);
      if (intent.action === "transfer") return row.asset === (intent.token || d.token) && (!intent.recipient || row.to === intent.recipient) && (intent.amount === null || BigInt(row.amount) <= intent.amount);
      if (intent.action === "approve") return false; // an approval moves nothing by itself
      return row.asset === "native" && input.value > 0n && row.to === input.to && BigInt(row.amount) <= input.value; // a call may spend the value it sends
    };
    const extra = s.outflows.filter((r) => !allowed(r));
    out.push(extra.length
      ? check("unexpected_outflows", "fail", "definitive", `the simulation moves assets the intent does not cover: ${extra.slice(0, 3).map((r) => `${r.amount} of ${r.asset === "native" ? "the native coin" : short(r.asset)} to ${short(r.to)}`).join("; ")}${extra.length > 3 ? ` and ${extra.length - 3} more` : ""}`, { data: { outflows: extra } })
      : check("unexpected_outflows", "pass", "definitive", s.outflows.length ? `${s.outflows.length} simulated outflow${s.outflows.length === 1 ? "" : "s"}, all covered by the intent` : "nothing leaves the sender in the simulation"));
    const grants = s.approvals.filter((a) => !(intent.action === "approve" && (!intent.spender || a.spender === intent.spender) && (!intent.token || a.asset === intent.token)));
    if (grants.length) out.push(check("unexpected_approvals", "fail", "definitive", `the simulation grants approvals the intent does not cover: ${grants.slice(0, 3).map((a) => `${short(a.spender)} on ${short(a.asset)}`).join("; ")}`, { data: { approvals: grants } }));
  }
  return out;
}

function approvalScopeCheck(d, s) {
  const grants = [...(s && s.approvals ? s.approvals : [])];
  const unlimited = d.unlimited || grants.some((a) => a.unlimited);
  if (!["erc20_approve", "erc20_increase_allowance", "erc20_permit", "set_approval_for_all"].includes(d.kind) && !grants.length) return null;
  return unlimited
    ? check("approval_scope", "warn", "heuristic", d.kind === "set_approval_for_all" ? "grants the spender every NFT in this collection" : "grants an unlimited allowance; the spender can move the whole balance now and later", { data: { spender: d.spender || (grants[0] && grants[0].spender) || null } })
    : check("approval_scope", "pass", "definitive", "the allowance is limited to the stated amount", { data: { spender: d.spender || null, amount: d.amount !== undefined ? String(d.amount) : null } });
}

// USDC exception (owner decision 2026-11-30): Circle's native USDC is upgradeable through a single admin key with no
// delay, so its token-risk verdict is high. For USDC only, matched by contract address per chain, a high or elevated
// token risk is shown in full but does not lower the action verdict, and every answer that uses the exception says so
// (check summary, data.exception, top-level notes and the verified block's limitations). Nothing else is exempt.
const USDC_EXCEPTION = {
  eth: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  base: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  arbitrum: "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
  polygon: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",
};
const USDC_NOTE = "USDC exception: Circle's USDC can be upgraded or frozen by its issuer through a single admin key with no delay, and its token-risk verdict says so. For USDC only (Circle's native contract on eth, base, arbitrum and polygon) that risk is reported but does not lower the verdict. It is a stated policy choice, not a finding that the issuer risk is absent.";
const isUsdcException = (chain, token) => !!chain && USDC_EXCEPTION[chain] === token;

function tokenRiskCheck(tr, token, chain) {
  if (!tr) return check("token_risk", "not_available", "heuristic", "the token-risk lookup is not configured on this backend");
  const row = (tr.results || []).find((r) => lower((r.input && r.input.address) || r.token) === token) || (tr.results || [])[0];
  if (!row || !row.verdict) return check("token_risk", "not_available", "heuristic", `this token is not covered yet${row && row.status === "not_covered" ? " (queued for the next run)" : ""}`);
  const data = { verdict: row.verdict, symbol: row.symbol || null, block: row.block || null, observed_at: row.observed_at || null, flags: row.flags || [] };
  // The first failing (else warning) check of the token-risk answer says why.
  const worst = (row.checks || []).find((c) => c.result === "fail") || (row.checks || []).find((c) => c.result === "warn");
  const why = worst && worst.summary ? `: ${String(worst.summary).slice(0, 140)}` : "";
  if ((row.verdict === "high" || row.verdict === "elevated") && isUsdcException(chain, token)) {
    return check("token_risk", "pass", "heuristic", `token control or exit risk is ${row.verdict} for ${row.symbol || "USDC"}${why}; counted as a pass under the USDC exception (see notes)`, { data: { ...data, exception: { policy: "usdc-exception/1", decided: "2026-11-30", underlying_result: row.verdict === "high" ? "fail" : "warn", note: USDC_NOTE } } });
  }
  if (row.verdict === "high") return check("token_risk", "fail", "heuristic", `token control or exit risk is high${row.symbol ? ` for ${row.symbol}` : ""}${why}`, { data });
  if (row.verdict === "elevated") return check("token_risk", "warn", "heuristic", `token control or exit risk is elevated${row.symbol ? ` for ${row.symbol}` : ""}${why}`, { data });
  if (row.verdict === "unknown") return check("token_risk", "unknown", "heuristic", "token control and exit could not be read", { data });
  return check("token_risk", "pass", "heuristic", `token control and exit risk is low${row.symbol ? ` for ${row.symbol}` : ""}`, { data });
}

// 1.10.0: when the call touches a registered DAO treasury, attach its TCS-6 score as context. It never changes the
// verdict: a weak treasury is not a reason to block a transfer, but an agent dealing with one should know.
function treasuryMatches(chain, addresses) {
  const table = (TREASURIES.chains || {})[chain] || {};
  const seen = new Map();
  for (const a of addresses) {
    const t = a && table[a];
    if (t && !seen.has(t.entity_id)) seen.set(t.entity_id, { ...t, address: a });
  }
  return [...seen.values()].slice(0, 2);
}

function treasuryCheck(t, r) {
  const who = `${short(t.address)} is ${t.name}'s treasury (${t.role || t.perimeter}, TCS-6 registry)`;
  const data = { entity_id: t.entity_id, address: t.address, role: t.role, perimeter: t.perimeter };
  if (!t.scoreable) return check("treasury_context", "pass", "heuristic", `${who}; it is listed but not scored. Context only: does not change the verdict`, { data });
  if (!r || r.e) return check("treasury_context", "not_available", "heuristic", `${who}; its TCS-6 score could not be read${r && r.e ? `: ${String(r.e.message || r.e).slice(0, 100)}` : ""}`, { data });
  const o = r.v.overall_score || {};
  const score = o.score === null || o.score === undefined ? "no score" : `${o.score}/100`;
  return check("treasury_context", "pass", "heuristic", `${who}; TCS-6 ${score}, ${r.v.analysis_status || o.status || "status unknown"}, coverage ${o.coverage_pct ?? "?"}%, as of ${r.v.as_of || "?"}. Context only: does not change the verdict`,
    { data: { ...data, score: o.score ?? null, status: r.v.analysis_status || o.status || null, coverage_pct: o.coverage_pct ?? null, as_of: r.v.as_of || null, report_id: r.v.report_id || null } });
}

// --- run ---------------------------------------------------------------------------

const sha256hex = (s) => crypto.createHash("sha256").update(s).digest("hex");

function canonicalCall(input) {
  return JSON.stringify({ chain_id: input.chain_id, data: input.data, from: input.from, to: input.to, value: input.value.toString() });
}

// runners: { simulate(chain, call), sanctionsAddress(address, waitMs), reputation(chain, address),
//            tokenRisk(chain, token) | null, preflight(body) (the /v1/preflight handler) }
async function runActionPreflight(input, runners, { budgetMs = 10_000, now = () => Date.now() } = {}) {
  const started = now();
  const timed = (p) => {
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ e: new Error(`no answer within ${budgetMs / 1000} s`) }), budgetMs); });
    return Promise.race([Promise.resolve().then(p).then((v) => ({ v }), (e) => ({ e })), timeout]).finally(() => clearTimeout(timer));
  };
  const d = decodeCall(input.to, input.data, input.value);
  const callObj = { from: input.from, to: input.to, data: input.data, value: `0x${input.value.toString(16)}` };

  const primary = d.recipient || d.spender || (d.kind === "contract_call" || d.kind === "empty_call" ? input.to : null) || input.to;
  const token = d.token || null;
  const parties = [...new Set([input.to, d.recipient, d.spender, d.owner].filter(Boolean))];

  const mandateReads = input.mandate && runners.ethCall ? timed(() => mandateLib.readMandateChain(input.mandate, input.chain, runners.ethCall)) : Promise.resolve(null);
  const [sim, rep, trk, sellerOut, mreads, ...sdn] = await Promise.all([
    timed(() => runners.simulate(input.chain, callObj)),
    timed(() => runners.reputation(input.chain, primary)),
    token && runners.tokenRisk ? timed(() => runners.tokenRisk(input.chain, token)) : Promise.resolve(null),
    input.url ? timed(() => runners.preflight({ url: input.url })) : Promise.resolve(null),
    mandateReads,
    ...parties.map((a) => timed(() => runners.sanctionsAddress(a, Math.max(0, budgetMs - 500)))),
  ]);

  const s = sim.v ? readSimulation(sim.v, input.from) : null;
  // Outflow recipients the call did not name are screened too (one extra round, bounded).
  const extraParties = s ? [...new Set(s.outflows.map((r) => r.to).filter((a) => !parties.includes(a)))].slice(0, 5) : [];
  const treasuries = treasuryMatches(input.chain, [input.to, d.recipient, d.spender, d.owner, ...extraParties]);
  const [sdn2, tres] = await Promise.all([
    Promise.all(extraParties.map((a) => timed(() => runners.sanctionsAddress(a, 2000)))),
    Promise.all(treasuries.map((t) => (t.scoreable && runners.treasuryScore ? timed(() => runners.treasuryScore(t.entity_id)) : Promise.resolve(null)))),
  ]);

  const checks = [decodeCheck(d), simulationCheck(s || {}, sim.e ? String(sim.e.message || sim.e).slice(0, 160) : null)];
  checks.push(...intentChecks(input.intent, d, s, input));
  // Mandate (1.9.0): inside or outside, rule by rule; an outside mandate is a definitive fail.
  const chainReads = mreads ? (mreads.v || { error: String((mreads.e && mreads.e.message) || mreads.e).slice(0, 160) }) : null;
  const mandateEval = input.mandate ? mandateLib.evaluateMandate(input.mandate, input, d, s, now(), chainReads) : null;
  if (mandateEval) checks.push(mandateLib.mandateCheck(mandateEval));
  const scope = approvalScopeCheck(d, s);
  if (scope) checks.push(scope);
  [...parties, ...extraParties].forEach((a, i) => {
    const r = i < parties.length ? sdn[i] : sdn2[i - parties.length];
    const c = r.v ? preflight.sanctionsAddressCheck(r.v) : check("sanctions_address", "unknown", "definitive", `the OFAC SDN list did not answer: ${String(r.e && r.e.message).slice(0, 120)}`);
    c.id = `sanctions_${a === input.to ? "target" : a === d.recipient ? "recipient" : a === d.spender ? "spender" : a === d.owner ? "owner" : "outflow"}`;
    c.data = { ...(c.data || {}), address: a };
    checks.push(c);
  });
  if (rep.v) {
    const c = rep.v.not_found ? check("counterparty_reputation", "warn", "heuristic", `no on-chain activity for ${short(primary)} on ${input.chain}`) : preflight.reputationCheck(rep.v);
    c.id = "counterparty_reputation";
    c.data = { ...(c.data || {}), address: primary };
    checks.push(c);
  } else checks.push(check("counterparty_reputation", "unknown", "heuristic", `the reputation lookup failed: ${String(rep.e && rep.e.message).slice(0, 120)}`, { data: { address: primary } }));
  if (token) checks.push(trk === null ? tokenRiskCheck(null, token) : trk.v ? tokenRiskCheck(trk.v, token, input.chain) : check("token_risk", "unknown", "heuristic", `the token-risk lookup failed: ${String(trk.e && trk.e.message).slice(0, 120)}`));
  treasuries.forEach((t, i) => checks.push(treasuryCheck(t, tres[i])));
  if (sellerOut) {
    if (sellerOut.v) for (const c of sellerOut.v.checks || []) checks.push({ ...c, id: `seller_${c.id}` });
    else checks.push(check("seller", "unknown", "heuristic", `the seller URL checks failed: ${String(sellerOut.e && sellerOut.e.message).slice(0, 120)}`));
  }

  // 1.10.0: each upstream service's own verified block, as it answered (not re-signed, not altered).
  const components = [];
  if (trk && trk.v && trk.v.verified) components.push({ component: "token_risk", service: "pmic-crypto-signals", route: "/v1/token-risk", verified: trk.v.verified });
  treasuries.forEach((t, i) => { if (tres[i] && tres[i].v && tres[i].v.verified) components.push({ component: "treasury_context", service: "treasury-capital-score", route: "/v1/tcs6/score", entity_id: t.entity_id, verified: tres[i].v.verified }); });
  const verdict = preflight.verdictOf(checks);
  const order = { fail: 0, warn: 1, unknown: 2, pass: 3, not_available: 4 };
  const reasons = checks.filter((c) => c.result !== "pass" && c.result !== "not_available").sort((a, b) => order[a.result] - order[b.result]).map((c) => `${c.id}: ${c.result} - ${c.summary}`);
  const callHash = sha256hex(canonicalCall(input));
  return {
    transaction: { chain: input.chain, chain_id: input.chain_id, from: input.from, to: input.to, value: input.value.toString(), data_bytes: (input.data.length - 2) / 2, call_hash: `sha256:${callHash}` },
    decoded: Object.fromEntries(Object.entries(d).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
    intent: input.intent ? Object.fromEntries(Object.entries(input.intent).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])) : null,
    mandate: mandateEval,
    components,
    simulation: s ? { status: s.status, block: s.block, gas_used: s.gas_used, revert_reason: s.revert_reason, outflows: s.outflows, inflows: s.inflows, approvals: s.approvals } : null,
    verdict,
    notes: [...(checks.some((c) => c.data && c.data.exception) ? [USDC_NOTE] : []), ...(mandateEval ? [mandateEval.enforcement] : [])],
    verdict_rule: "fail if any definitive check fails; warn if a heuristic check fails or any check warns; unknown if any check could not answer (unknown never counts as a pass); otherwise pass. not_available checks are left out.",
    reasons: reasons.length ? reasons : ["every check that applies passed"],
    counts: Object.fromEntries(["pass", "warn", "fail", "unknown", "not_available"].map((k) => [k, checks.filter((c) => c.result === k).length])),
    checks,
    as_of: new Date(now()).toISOString(),
    duration_ms: now() - started,
    disclaimer: "An assessment, not an authorization: a wallet or policy engine decides whether to sign. The simulation runs on the latest block; state can change before the transaction lands, and a clean simulation does not guarantee safety. Sanctions screening is exact-address on the OFAC SDN list. Not legal, financial or compliance advice.",
  };
}

module.exports = { parseAction, decodeCall, readSimulation, intentChecks, approvalScopeCheck, tokenRiskCheck, runActionPreflight, canonicalCall, USDC_EXCEPTION, USDC_NOTE, CHAIN_IDS, UNLIMITED, ETH_PSEUDO, TOPIC_TRANSFER, TOPIC_APPROVAL };
