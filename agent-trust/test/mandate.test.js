// agent-trust 1.9.0: mandate context on /v1/action-preflight. No network: runners are fakes.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const action = require("../lib/action");
const { withVerified } = require("../lib/verified");

const FROM = "0x1111111111111111111111111111111111111111";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const BOB = "0x2222222222222222222222222222222222222222";
const EVE = "0x3333333333333333333333333333333333333333";
const ROUTER = "0x5555555555555555555555555555555555555555";
const pad = (a) => a.slice(2).padStart(64, "0");
const amt = (n) => BigInt(n).toString(16).padStart(64, "0");
const transferData = (to, n) => `0xa9059cbb${pad(to)}${amt(n)}`;
const approveData = (sp, n) => `0x095ea7b3${pad(sp)}${amt(n)}`;
const topic = (a) => `0x${pad(a)}`;
const transferLog = (token, from, to, n) => ({ address: token, topics: [action.TOPIC_TRANSFER, topic(from), topic(to)], data: `0x${amt(n)}` });
const approvalLog = (token, owner, sp, n) => ({ address: token, topics: [action.TOPIC_APPROVAL, topic(owner), topic(sp)], data: `0x${amt(n)}` });
const simOk = (logs) => [{ number: "0x1000", calls: [{ status: "0x1", gasUsed: "0x5208", logs }] }];
const NOW = Date.parse("2026-12-01T00:00:00Z");
const T = (iso) => Math.floor(Date.parse(iso) / 1000);

function runners(sim) {
  return {
    simulate: async () => sim,
    sanctionsAddress: async () => ({ loaded: true, matches: [] }),
    reputation: async (chain, a) => ({ chain, address: a, reputation_score: 80, coverage: "basic", is_contract: false, is_scam: false }),
    tokenRisk: async () => ({ results: [{ input: { address: USDC }, verdict: "low", symbol: "USDC" }] }),
    preflight: async () => ({ checks: [] }),
  };
}
const run = (body, sim) => action.runActionPreflight(action.parseAction(body), runners(sim), { budgetMs: 2000, now: () => NOW });
const mcheck = (out) => out.checks.find((c) => c.id === "mandate");
const usdcTo = (to, n, mandate, logs) => run({ chain: "eth", from: FROM, to: USDC, data: transferData(to, n), intent: { action: "transfer", token: USDC, recipient: to, amount: String(n) }, mandate }, simOk(logs || [transferLog(USDC, FROM, to, n)]));

const MANDATE = {
  policy_id: "0x" + "ab".repeat(32), agent_address: FROM, chains: ["eth", "base"],
  allowed_actions: ["transfer"], allowed_contracts: [USDC], allowed_tokens: [USDC], allowed_recipients: [BOB],
  max_token_amount: { [USDC]: "10000000" }, valid_after: T("2026-11-01T00:00:00Z"), valid_until: T("2026-12-31T00:00:00Z"),
};

test("inside: an allowed USDC payment to an allowed recipient within the limit", async () => {
  const out = await usdcTo(BOB, 5_000_000, MANDATE);
  assert.equal(out.mandate.status, "inside", JSON.stringify(out.mandate.rules));
  assert.equal(mcheck(out).result, "pass");
  assert.equal(out.verdict, "pass", out.reasons.join("\n"));
  assert.deepEqual(out.mandate.violations, []);
  assert.match(out.mandate.mandate_hash, /^sha256:[0-9a-f]{64}$/);
  assert.ok(out.notes.includes(out.mandate.enforcement));
});

test("outside: recipient not allowed (PolicyViolation), verdict fails even though the intent matches", async () => {
  const out = await usdcTo(EVE, 5_000_000, MANDATE);
  assert.equal(out.mandate.status, "outside");
  assert.equal(out.verdict, "fail");
  assert.equal(mcheck(out).method, "definitive");
  const v = out.mandate.violations.find((x) => x.rule === "allowed_recipients");
  assert.equal(v.erc8196_error, "PolicyViolation");
  assert.equal(out.checks.find((c) => c.id === "intent_match").result, "pass");
});

test("outside: over the token limit (ValueExceedsLimit)", async () => {
  const out = await usdcTo(BOB, 20_000_000, MANDATE);
  const v = out.mandate.violations.find((x) => x.rule === `max_token_amount:${USDC}`);
  assert.equal(v.erc8196_error, "ValueExceedsLimit");
  assert.equal(out.verdict, "fail");
});

test("outside: expired (PolicyExpired) and not yet valid", async () => {
  const exp = await usdcTo(BOB, 1, { ...MANDATE, valid_until: T("2026-11-15T00:00:00Z") });
  assert.equal(exp.mandate.violations.find((x) => x.rule === "valid_window").erc8196_error, "PolicyExpired");
  const early = await usdcTo(BOB, 1, { ...MANDATE, valid_after: T("2026-12-15T00:00:00Z") });
  assert.equal(early.mandate.status, "outside");
});

test("outside: the sender is not the mandated agent; the chain is not allowed", async () => {
  const out = await usdcTo(BOB, 1, { ...MANDATE, agent_address: EVE });
  assert.ok(out.mandate.violations.some((x) => x.rule === "agent"));
  const c = await run({ chain: "polygon", from: FROM, to: USDC, data: transferData(BOB, 1), mandate: { chains: ["eth"] } }, simOk([transferLog(USDC, FROM, BOB, 1)]));
  assert.ok(c.mandate.violations.some((x) => x.rule === "chain"));
});

test("ERC-8196 camelCase field names give the same evaluation and the same mandate hash", async () => {
  const camel = {
    policyId: MANDATE.policy_id, agentAddress: FROM, chains: ["eth", "base"], allowedActions: ["transfer"], allowedContracts: [USDC],
    allowedTokens: [USDC], allowedRecipients: [BOB], maxTokenAmount: { [USDC]: "10000000" }, validAfter: MANDATE.valid_after, validUntil: MANDATE.valid_until,
  };
  const a = await usdcTo(BOB, 5_000_000, MANDATE);
  const b = await usdcTo(BOB, 5_000_000, camel);
  assert.equal(b.mandate.status, "inside");
  assert.equal(a.mandate.mandate_hash, b.mandate.mandate_hash);
});

test("unlimited approval is outside unless allowed; the action and spender rules still apply", async () => {
  const body = (mandate) => ({ chain: "eth", from: FROM, to: USDC, data: approveData(ROUTER, 2n ** 256n - 1n), intent: { action: "approve", token: USDC, spender: ROUTER }, mandate });
  const sim = simOk([approvalLog(USDC, FROM, ROUTER, 2n ** 256n - 1n)]);
  const no = await run(body({ allowed_actions: ["approve"], allowed_recipients: [ROUTER] }), sim);
  assert.ok(no.mandate.violations.some((x) => x.rule === "unlimited_approval"));
  const yes = await run(body({ allowed_actions: ["approve"], allowed_recipients: [ROUTER], allow_unlimited_approval: true }), sim);
  assert.equal(yes.mandate.status, "inside", JSON.stringify(yes.mandate.rules));
  const wrongAction = await run(body({ allowed_actions: ["transfer"], allow_unlimited_approval: true }), sim);
  assert.ok(wrongAction.mandate.violations.some((x) => x.rule === "action"));
});

test("a hidden drain: an allowed contract call that moves a token the mandate does not allow is outside", async () => {
  const out = await run({ chain: "eth", from: FROM, to: ROUTER, data: "0xdeadbeef", mandate: { allowed_contracts: [ROUTER], allowed_tokens: ["native"], allowed_actions: ["call"] } },
    simOk([transferLog(DAI, FROM, EVE, 999)]));
  assert.equal(out.mandate.status, "outside");
  assert.ok(out.mandate.violations.some((x) => x.rule === "allowed_tokens"));
  assert.ok(out.mandate.rules.some((r) => r.rule === "allowed_contracts" && r.result === "inside"));
});

test("native value limit; per-day limit and ERC-8126 score are accepted but never counted as inside", async () => {
  const send = (value, mandate) => run({ chain: "eth", from: FROM, to: BOB, value, mandate }, simOk([]));
  assert.ok((await send("2000", { max_value_per_tx: "1000" })).mandate.violations.some((x) => x.erc8196_error === "ValueExceedsLimit"));
  assert.equal((await send("500", { maxValuePerTx: "1000" })).mandate.status, "inside");
  const only = await send("500", { maxValuePerDay: "1000", minVerificationScore: 20 });
  assert.equal(only.mandate.status, "not_evaluated");
  assert.equal(mcheck(only).result, "not_available");
  assert.ok(only.mandate.rules.every((r) => r.result === "not_evaluated"));
});

test("no mandate: no mandate check and mandate null (1.8 behaviour)", async () => {
  const out = await usdcTo(BOB, 1, undefined);
  assert.equal(out.mandate, null);
  assert.equal(mcheck(out), undefined);
});

test("bad mandate input is a 422", () => {
  const base = { chain: "eth", from: FROM, to: USDC };
  for (const m of [[], "x", { allowed_contracts: ["nope"] }, { allowed_methods: ["0x123"] }, { chains: ["solana"] }, { max_value_per_tx: "-1" },
    { valid_after: 200, valid_until: 100 }, { max_token_amount: { nope: "1" } }, { agent_address: "0x12" }, { min_verification_score: 101 }]) {
    assert.throws(() => action.parseAction({ ...base, mandate: m }), (e) => e.status === 422, JSON.stringify(m));
  }
});

test("verified block stays schema-valid with a mandate and carries the enforcement limitation", async () => {
  const out = await usdcTo(EVE, 5_000_000, MANDATE);
  const v = withVerified("/v1/action-preflight", { service: "agent-trust", ...out, signature: null }, "1.9.0").verified;
  assert.equal(v.assessment.decision, "fail");
  assert.ok(v.limitations.includes(out.mandate.enforcement));
  const ENV = path.join(__dirname, "..", "..", "docs", "envelope");
  const { validate } = await import(require("node:url").pathToFileURL(path.join(ENV, "validate.mjs")).href);
  const schema = JSON.parse(fs.readFileSync(path.join(ENV, "pocket-agentic-envelope-v2.schema.json"), "utf8"));
  assert.deepEqual(validate(schema, v), []);
});
