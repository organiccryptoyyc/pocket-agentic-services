// Mandate context for /v1/action-preflight (agent-trust 1.9.0, 30-day plan item M).
//
// An optional `mandate` says what the agent is allowed to do. The answer says whether this one transaction is
// inside or outside it, rule by rule, and why. It never enforces anything: the wallet or a policy contract does.
//
// Field names follow ERC-8196 (AI Agent Authenticated Wallet, Final, CC0) where it has one, accepted in either its
// camelCase or snake_case: policyId, agentAddress, ownerAddress, agentId, allowedActions, allowedContracts,
// blockedContracts, maxValuePerTx, maxValuePerDay, validAfter, validUntil, minVerificationScore. Extensions that
// ERC-8196 does not have: chains, allowed_methods (4-byte selectors), allowed_tokens, allowed_recipients,
// max_token_amount ({token: base units}), allow_unlimited_approval. A list that is absent or empty does not restrict.
// 1.10.0, read on chain when the caller names the contracts (Pocket RPC eth_call, the same chain as the transaction):
//   policy_wallet + policy_id (bytes32)      -> ERC-8196 getPolicy(policyHash): active, agent, maxValuePerTx, validUntil
//   erc8126_registry + agent_id + min_verification_score -> ERC-8126 getLatestRiskScore(agentId) (0 = lowest risk;
//                                               ERC-8196 rejects above minVerificationScore)
// maxValuePerDay is checked only against a spent_last_24h the caller declares, and the answer says it was declared,
// not verified (a wallet's native spend over a day is not readable from a plain RPC). Without those inputs both are
// reported as not evaluated, never as inside.
// Violations carry the ERC-8196 error name (PolicyExpired, ValueExceedsLimit, PolicyViolation) so a policy wallet
// can map them.
"use strict";

const crypto = require("crypto");
const { ClientError } = require("./http");
const { canonicalJson } = require("./signer");

const EVM_RE = /^0x[0-9a-fA-F]{40}$/;
const SELECTOR_RE = /^0x[0-9a-fA-F]{8}$/;
const MAX_LIST = 200;
const ACTIONS = ["native_transfer", "transfer", "transfer_from", "approve", "set_approval_for_all", "call"];
// What each allowed action covers. "transfer" is ERC-8196's generic word: an ERC-20 transfer or a native send.
const KINDS = {
  native_transfer: ["native_transfer"],
  transfer: ["erc20_transfer", "native_transfer"],
  transfer_from: ["erc20_transfer_from"],
  approve: ["erc20_approve", "erc20_increase_allowance", "erc20_permit"],
  set_approval_for_all: ["set_approval_for_all"],
  call: ["contract_call", "empty_call"],
};
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
// Selectors: keccak256("getPolicy(bytes32)") and keccak256("getLatestRiskScore(uint256)"), first 4 bytes.
const SEL_GET_POLICY = "0xa3f685f9";
const SEL_RISK_SCORE = "0xc17a77b8";
const ERC8196_ACTION = { native_transfer: "transfer", erc20_transfer: "transfer", erc20_transfer_from: "transfer_from", erc20_approve: "approve", erc20_increase_allowance: "approve", erc20_permit: "approve", set_approval_for_all: "set_approval_for_all", contract_call: "call", empty_call: "call" };

const bad = (msg) => new ClientError(422, "invalid_input", msg);
const pick = (m, snake, camel) => (m[snake] !== undefined ? m[snake] : m[camel]);
const short = (a) => (a && a.length > 12 ? `${a.slice(0, 6)}...${a.slice(-4)}` : a || "?");

function addrList(v, field, { allowNative = false } = {}) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_LIST) throw bad(`mandate.${field} must be a list of at most ${MAX_LIST} 0x addresses`);
  return [...new Set(v.map((a) => {
    if (allowNative && a === "native") return "native";
    if (typeof a !== "string" || !EVM_RE.test(a)) throw bad(`mandate.${field} must contain 0x addresses${allowNative ? ' (or "native")' : ""}`);
    return a.toLowerCase();
  }))];
}

function amount(v, field) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (/^[0-9]{1,78}$/.test(s) || /^0x[0-9a-fA-F]{1,64}$/.test(s)) return BigInt(s);
  throw bad(`mandate.${field} must be an integer in base units (decimal string or 0x hex)`);
}

function unixTime(v, field) {
  if (v === undefined || v === null) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 2 ** 40) throw bad(`mandate.${field} must be a unix time in seconds`);
  return n;
}

// Returns the normalized mandate (amounts as decimal strings) or null. Throws a 422 ClientError on bad input.
function parseMandate(m, chainIds) {
  if (m === undefined || m === null) return null;
  if (typeof m !== "object" || Array.isArray(m)) throw bad("field 'mandate' must be an object");
  const actions = pick(m, "allowed_actions", "allowedActions");
  if (actions !== undefined && actions !== null && (!Array.isArray(actions) || actions.length > 50 || actions.some((a) => typeof a !== "string" || a.length > 64))) {
    throw bad("mandate.allowed_actions must be a list of action names");
  }
  const methods = m.allowed_methods ?? m.allowedMethods;
  if (methods !== undefined && methods !== null && (!Array.isArray(methods) || methods.length > MAX_LIST || methods.some((s) => typeof s !== "string" || !SELECTOR_RE.test(s)))) {
    throw bad("mandate.allowed_methods must be a list of 4-byte selectors like 0xa9059cbb");
  }
  const chains = m.chains;
  if (chains !== undefined && chains !== null && (!Array.isArray(chains) || chains.some((c) => typeof c !== "string" || !chainIds[c.toLowerCase()]))) {
    throw bad(`mandate.chains must be a list of: ${Object.keys(chainIds).join(", ")}`);
  }
  const maxTok = m.max_token_amount ?? m.maxTokenAmount;
  if (maxTok !== undefined && maxTok !== null && (typeof maxTok !== "object" || Array.isArray(maxTok) || Object.keys(maxTok).length > MAX_LIST)) {
    throw bad("mandate.max_token_amount must be an object {token address or \"native\": max base units}");
  }
  const policyId = pick(m, "policy_id", "policyId");
  if (policyId !== undefined && policyId !== null && (typeof policyId !== "string" || policyId.length > 128)) throw bad("mandate.policy_id must be a string (e.g. the ERC-8196 bytes32 policyId)");
  const agentAddress = pick(m, "agent_address", "agentAddress");
  const ownerAddress = pick(m, "owner_address", "ownerAddress");
  for (const [f, v] of [["agent_address", agentAddress], ["owner_address", ownerAddress]]) {
    if (v !== undefined && v !== null && (typeof v !== "string" || !EVM_RE.test(v))) throw bad(`mandate.${f} must be a 0x address`);
  }
  const agentId = pick(m, "agent_id", "agentId");
  const minScore = pick(m, "min_verification_score", "minVerificationScore");
  if (minScore !== undefined && minScore !== null && !(Number.isInteger(Number(minScore)) && Number(minScore) >= 0 && Number(minScore) <= 100)) throw bad("mandate.min_verification_score must be 0-100 (ERC-8126 risk score)");
  const out = {
    policy_id: policyId ?? null,
    agent_address: agentAddress ? agentAddress.toLowerCase() : null,
    owner_address: ownerAddress ? ownerAddress.toLowerCase() : null,
    agent_id: agentId === undefined || agentId === null ? null : String(agentId).slice(0, 80),
    chains: chains ? [...new Set(chains.map((c) => c.toLowerCase()))] : [],
    allowed_actions: actions ? [...new Set(actions.map((a) => a.toLowerCase()))] : [],
    allowed_contracts: addrList(pick(m, "allowed_contracts", "allowedContracts"), "allowed_contracts"),
    blocked_contracts: addrList(pick(m, "blocked_contracts", "blockedContracts"), "blocked_contracts"),
    allowed_methods: methods ? [...new Set(methods.map((s) => s.toLowerCase()))] : [],
    allowed_tokens: addrList(m.allowed_tokens ?? m.allowedTokens, "allowed_tokens", { allowNative: true }),
    allowed_recipients: addrList(m.allowed_recipients ?? m.allowedRecipients, "allowed_recipients"),
    max_value_per_tx: amount(pick(m, "max_value_per_tx", "maxValuePerTx"), "max_value_per_tx"),
    max_value_per_day: amount(pick(m, "max_value_per_day", "maxValuePerDay"), "max_value_per_day"),
    max_token_amount: maxTok ? Object.fromEntries(Object.entries(maxTok).map(([k, v]) => {
      const key = k === "native" ? "native" : (EVM_RE.test(k) ? k.toLowerCase() : null);
      if (!key) throw bad("mandate.max_token_amount keys must be 0x token addresses or \"native\"");
      return [key, amount(v, `max_token_amount.${k}`)];
    })) : {},
    allow_unlimited_approval: (m.allow_unlimited_approval ?? m.allowUnlimitedApproval) === true,
    valid_after: unixTime(pick(m, "valid_after", "validAfter"), "valid_after"),
    valid_until: unixTime(pick(m, "valid_until", "validUntil"), "valid_until"),
    min_verification_score: minScore === undefined || minScore === null ? null : Number(minScore),
  };
  const policyWallet = pick(m, "policy_wallet", "policyWallet");
  const registry = pick(m, "erc8126_registry", "erc8126Registry");
  for (const [f, v] of [["policy_wallet", policyWallet], ["erc8126_registry", registry]]) {
    if (v !== undefined && v !== null && (typeof v !== "string" || !EVM_RE.test(v))) throw bad(`mandate.${f} must be a 0x contract address`);
  }
  out.policy_wallet = policyWallet ? policyWallet.toLowerCase() : null;
  out.erc8126_registry = registry ? registry.toLowerCase() : null;
  if (out.policy_wallet && !(out.policy_id && BYTES32_RE.test(out.policy_id))) throw bad("mandate.policy_wallet needs policy_id as the bytes32 ERC-8196 policy hash (0x + 64 hex)");
  if (out.erc8126_registry && !(out.agent_id && /^[0-9]{1,78}$/.test(out.agent_id))) throw bad("mandate.erc8126_registry needs agent_id as the decimal ERC-8004 agent id");
  out.spent_last_24h = amount(pick(m, "spent_last_24h", "spentLast24h"), "spent_last_24h");
  if (out.valid_after !== null && out.valid_until !== null && out.valid_until < out.valid_after) throw bad("mandate.valid_until is before mandate.valid_after");
  return out;
}

const word = (hex, i) => hex.slice(2 + i * 64, 2 + (i + 1) * 64);

// Reads what the mandate names on chain. ethCall(chain, to, data) -> 0x result. Each read fails on its own.
async function readMandateChain(m, chain, ethCall) {
  const out = {};
  const jobs = [];
  if (m.policy_wallet) {
    jobs.push(ethCall(chain, m.policy_wallet, SEL_GET_POLICY + m.policy_id.slice(2).toLowerCase()).then((r) => {
      if (typeof r !== "string" || r.length < 2 + 5 * 64) throw new Error("getPolicy returned no policy");
      out.policy = { ok: true, contract: m.policy_wallet, agent: `0x${word(r, 0).slice(24)}`, owner: `0x${word(r, 1).slice(24)}`,
        max_value_per_tx: BigInt(`0x${word(r, 2)}`), valid_until: Number(BigInt(`0x${word(r, 3)}`)), is_active: BigInt(`0x${word(r, 4)}`) !== 0n };
    }).catch((e) => { out.policy = { ok: false, contract: m.policy_wallet, error: String(e.message || e).slice(0, 160) }; }));
  }
  if (m.erc8126_registry && m.min_verification_score !== null) {
    jobs.push(ethCall(chain, m.erc8126_registry, SEL_RISK_SCORE + BigInt(m.agent_id).toString(16).padStart(64, "0")).then((r) => {
      if (typeof r !== "string" || r.length < 66) throw new Error("getLatestRiskScore returned nothing");
      out.score = { ok: true, contract: m.erc8126_registry, score: Number(BigInt(`0x${word(r, 0)}`)) };
    }).catch((e) => { out.score = { ok: false, contract: m.erc8126_registry, error: String(e.message || e).slice(0, 160) }; }));
  }
  await Promise.all(jobs);
  return out;
}

const forHash = (m) => JSON.parse(JSON.stringify(m, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
const mandateHash = (m) => `sha256:${crypto.createHash("sha256").update(canonicalJson(forHash(m))).digest("hex")}`;

// m: parseMandate output. input: parseAction output. d: decoded call. s: readSimulation output or null.
function evaluateMandate(m, input, d, s, nowMs = Date.now(), chainReads = null) {
  const rules = [];
  const rule = (id, result, detail, erc8196_error = null) => rules.push({ rule: id, result, detail, ...(result === "outside" ? { erc8196_error } : {}) });
  const now = Math.floor(nowMs / 1000);
  const simOk = !!(s && s.status === "success");
  const basis = simOk ? "the decoded call and the simulated flows" : "the decoded call only (no successful simulation)";

  // 1. Validity window.
  if (m.valid_after !== null || m.valid_until !== null) {
    if (m.valid_after !== null && now < m.valid_after) rule("valid_window", "outside", `the mandate is not valid until ${new Date(m.valid_after * 1000).toISOString()}`, "PolicyViolation");
    else if (m.valid_until !== null && now > m.valid_until) rule("valid_window", "outside", `the mandate expired at ${new Date(m.valid_until * 1000).toISOString()}`, "PolicyExpired");
    else rule("valid_window", "inside", "the mandate is valid now");
  }
  // 2. The sender is the mandated agent.
  if (m.agent_address) {
    m.agent_address === input.from ? rule("agent", "inside", "the sender is the mandated agent")
      : rule("agent", "outside", `the sender ${short(input.from)} is not the mandated agent ${short(m.agent_address)}`, "PolicyViolation");
  }
  // 3. Chain.
  if (m.chains.length) {
    m.chains.includes(input.chain) ? rule("chain", "inside", `${input.chain} is an allowed chain`)
      : rule("chain", "outside", `${input.chain} is not in the mandate's chains (${m.chains.join(", ")})`, "PolicyViolation");
  }
  // 4. Action.
  if (m.allowed_actions.length) {
    const ok = m.allowed_actions.some((a) => (KINDS[a] || []).includes(d.kind));
    const unknown = m.allowed_actions.filter((a) => !ACTIONS.includes(a));
    ok ? rule("action", "inside", `${d.kind.replace(/_/g, " ")} is an allowed action (${ERC8196_ACTION[d.kind]})`)
      : rule("action", "outside", `${d.kind.replace(/_/g, " ")} is not an allowed action (allowed: ${m.allowed_actions.join(", ")})${unknown.length ? `; ${unknown.join(", ")} cannot be recognized from calldata, only ${ACTIONS.join(", ")}` : ""}`, "PolicyViolation");
  }
  // 5. Blocked contracts: the target, and any recipient or spender the call names.
  if (m.blocked_contracts.length) {
    const hit = [input.to, d.recipient, d.spender].filter((a) => a && m.blocked_contracts.includes(a));
    hit.length ? rule("blocked_contracts", "outside", `the call involves a blocked address: ${[...new Set(hit)].map(short).join(", ")}`, "PolicyViolation")
      : rule("blocked_contracts", "inside", "no blocked address is involved");
  }
  // 6. Allowed contracts: the target.
  if (m.allowed_contracts.length) {
    m.allowed_contracts.includes(input.to) ? rule("allowed_contracts", "inside", `the target ${short(input.to)} is an allowed contract`)
      : rule("allowed_contracts", "outside", `the target ${short(input.to)} is not an allowed contract`, "PolicyViolation");
  }
  // 7. Methods (only calls with calldata have one).
  if (m.allowed_methods.length && d.selector) {
    m.allowed_methods.includes(d.selector) ? rule("allowed_methods", "inside", `method ${d.selector} is allowed`)
      : rule("allowed_methods", "outside", `method ${d.selector} is not an allowed method`, "PolicyViolation");
  }
  // 8. Tokens: the decoded token and every asset that leaves or is approved in the simulation.
  const outflows = simOk ? s.outflows : [];
  const approvals = simOk ? s.approvals : [];
  if (m.allowed_tokens.length) {
    const assets = new Set([d.token, d.kind === "native_transfer" ? "native" : null, ...outflows.map((r) => r.asset), ...approvals.map((a) => a.asset)].filter(Boolean));
    const off = [...assets].filter((a) => !m.allowed_tokens.includes(a));
    off.length ? rule("allowed_tokens", "outside", `moves or approves assets outside the mandate: ${off.map((a) => (a === "native" ? "the native coin" : short(a))).join(", ")} (judged on ${basis})`, "PolicyViolation")
      : rule("allowed_tokens", "inside", assets.size ? `every asset moved or approved is allowed (judged on ${basis})` : "no asset is moved or approved");
  }
  // 9. Recipients: the decoded recipient and spender, and every simulated outflow recipient and approved spender.
  if (m.allowed_recipients.length) {
    const parties = new Set([d.recipient, d.spender, ...outflows.map((r) => r.to), ...approvals.map((a) => a.spender)].filter(Boolean));
    const off = [...parties].filter((a) => !m.allowed_recipients.includes(a));
    off.length ? rule("allowed_recipients", "outside", `sends to or approves addresses outside the mandate: ${off.slice(0, 5).map(short).join(", ")}${off.length > 5 ? ` and ${off.length - 5} more` : ""} (judged on ${basis})`, "PolicyViolation")
      : rule("allowed_recipients", "inside", parties.size ? `every recipient and spender is allowed (judged on ${basis})` : "no recipient or spender");
  }
  // 10. Native value per transaction: the value sent, or the simulated native outflow if larger.
  if (m.max_value_per_tx !== null) {
    const simNative = outflows.filter((r) => r.asset === "native").reduce((t, r) => t + BigInt(r.amount), 0n);
    const v = input.value > simNative ? input.value : simNative;
    v <= m.max_value_per_tx ? rule("max_value_per_tx", "inside", `native value ${v} is within ${m.max_value_per_tx}`)
      : rule("max_value_per_tx", "outside", `native value ${v} exceeds the mandate's ${m.max_value_per_tx} per transaction`, "ValueExceedsLimit");
  }
  // 11. Token amounts: simulated outflows (else the decoded amount) and approval sizes, per token.
  for (const [token, max] of Object.entries(m.max_token_amount)) {
    let moved = outflows.filter((r) => r.asset === token).reduce((t, r) => t + BigInt(r.amount), 0n);
    if (!simOk && d.token === token && ["erc20_transfer", "erc20_transfer_from"].includes(d.kind) && typeof d.amount === "bigint") moved = d.amount;
    if (!simOk && token === "native" && d.kind === "native_transfer") moved = input.value;
    const approved = [...approvals.filter((a) => a.asset === token).map((a) => (a.amount === "all" ? null : BigInt(a.amount))),
      ...(!simOk && d.token === token && /approve|allowance|permit/.test(d.kind) && typeof d.amount === "bigint" ? [d.amount] : [])];
    const overApproval = approved.some((a) => a === null || a > max);
    if (moved > max) rule(`max_token_amount:${token}`, "outside", `moves ${moved} of ${token === "native" ? "the native coin" : short(token)}, over the mandate's ${max} (judged on ${basis})`, "ValueExceedsLimit");
    else if (overApproval) rule(`max_token_amount:${token}`, "outside", `approves more than the mandate's ${max} of ${short(token)}`, "ValueExceedsLimit");
    else rule(`max_token_amount:${token}`, "inside", `within ${max} of ${token === "native" ? "the native coin" : short(token)} (judged on ${basis})`);
  }
  // 12. Unlimited approvals are outside a mandate unless it allows them.
  const unlimited = d.unlimited === true || approvals.some((a) => a.unlimited);
  if (unlimited && !m.allow_unlimited_approval) rule("unlimited_approval", "outside", "grants an unlimited approval; the mandate does not set allow_unlimited_approval", "PolicyViolation");
  // 13. The on-chain ERC-8196 policy (1.10.0): the chain's values win over the mandate's own copy.
  const reads = chainReads || {};
  if (m.policy_wallet) {
    const p = reads.policy;
    if (!p || !p.ok) rule("onchain_policy", "not_evaluated", `the ERC-8196 policy at ${short(m.policy_wallet)} could not be read${p && p.error ? `: ${p.error}` : reads.error ? `: ${reads.error}` : ""}`);
    else {
      const problems = [];
      let err = "PolicyViolation";
      if (!p.is_active) problems.push("the on-chain policy is not active (revoked)");
      if (p.agent !== input.from) problems.push(`the on-chain policy's agent is ${short(p.agent)}, not the sender`);
      if (p.valid_until && now > p.valid_until) { problems.push(`the on-chain policy expired at ${new Date(p.valid_until * 1000).toISOString()}`); err = "PolicyExpired"; }
      const simNative = outflows.filter((r) => r.asset === "native").reduce((t, r) => t + BigInt(r.amount), 0n);
      const v = input.value > simNative ? input.value : simNative;
      if (p.max_value_per_tx > 0n && v > p.max_value_per_tx) { problems.push(`native value ${v} exceeds the on-chain maxValuePerTx ${p.max_value_per_tx}`); if (err === "PolicyViolation" && problems.length === 1) err = "ValueExceedsLimit"; }
      problems.length ? rule("onchain_policy", "outside", problems.join("; "), err)
        : rule("onchain_policy", "inside", `the ERC-8196 policy at ${short(m.policy_wallet)} is active, names the sender, and allows this value until ${p.valid_until ? new Date(p.valid_until * 1000).toISOString() : "no expiry"}`);
    }
  }
  // 14. ERC-8126 risk score (lower is safer); read on chain when a registry is named.
  if (m.min_verification_score !== null) {
    const sc = reads.score;
    if (!m.erc8126_registry) rule("min_verification_score", "not_evaluated", "no erc8126_registry was named, so the agent's ERC-8126 risk score was not read; the wallet must enforce it");
    else if (!sc || !sc.ok) rule("min_verification_score", "not_evaluated", `the ERC-8126 score at ${short(m.erc8126_registry)} could not be read${sc && sc.error ? `: ${sc.error}` : ""}`);
    else sc.score <= m.min_verification_score ? rule("min_verification_score", "inside", `ERC-8126 risk score ${sc.score} is within the mandate's ${m.min_verification_score} (0 = lowest risk)`)
      : rule("min_verification_score", "outside", `ERC-8126 risk score ${sc.score} is above the mandate's ${m.min_verification_score} (0 = lowest risk)`, "PolicyViolation");
  }
  // 15. Per-day native value: only against a spend the caller declares; labelled as declared.
  if (m.max_value_per_day !== null) {
    if (m.spent_last_24h === null) rule("max_value_per_day", "not_evaluated", "a per-day limit needs the wallet's spend over the last 24 h; send spent_last_24h, or the wallet must enforce it");
    else {
      const simNative = outflows.filter((r) => r.asset === "native").reduce((t, r) => t + BigInt(r.amount), 0n);
      const v = (input.value > simNative ? input.value : simNative) + m.spent_last_24h;
      v <= m.max_value_per_day ? rule("max_value_per_day", "inside", `${m.spent_last_24h} already spent (declared by the caller, not verified) plus this ${v - m.spent_last_24h} is within ${m.max_value_per_day} per day`)
        : rule("max_value_per_day", "outside", `${m.spent_last_24h} already spent (declared by the caller, not verified) plus this ${v - m.spent_last_24h} exceeds ${m.max_value_per_day} per day`, "ValueExceedsLimit");
    }
  }

  const outside = rules.filter((r) => r.result === "outside");
  const evaluated = rules.filter((r) => r.result !== "not_evaluated");
  const status = outside.length ? "outside" : evaluated.length ? "inside" : "not_evaluated";
  return {
    status,
    policy_id: m.policy_id,
    mandate_hash: mandateHash(m),
    basis,
    rules,
    onchain: chainReads && (chainReads.policy || chainReads.score) ? forHash({ policy: chainReads.policy || null, erc8126_score: chainReads.score || null }) : null,
    violations: outside.map((r) => ({ rule: r.rule, erc8196_error: r.erc8196_error, detail: r.detail })),
    enforcement: "Checked, not enforced: the wallet or a policy contract (e.g. ERC-8196) must enforce the mandate.",
  };
}

function mandateCheck(ev) {
  const data = { status: ev.status, mandate_hash: ev.mandate_hash, policy_id: ev.policy_id };
  if (ev.status === "outside") return { id: "mandate", result: "fail", method: "definitive", summary: `outside the mandate: ${ev.violations.map((v) => v.detail).join("; ").slice(0, 400)}`, data };
  if (ev.status === "inside") return { id: "mandate", result: "pass", method: "definitive", summary: `inside the mandate (${ev.rules.filter((r) => r.result === "inside").length} rules checked on ${ev.basis})`, data };
  return { id: "mandate", result: "not_available", method: "definitive", summary: "the mandate has no rule that can be checked here", data };
}

module.exports = { parseMandate, evaluateMandate, readMandateChain, mandateCheck, mandateHash, ACTIONS, SEL_GET_POLICY, SEL_RISK_SCORE };
