// agent-trust 1.10.0: treasury context (TCS-6), upstream component blocks, on-chain ERC-8196 policy and ERC-8126
// score reads, declared per-day spend. No network: runners are fakes.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const action = require("../lib/action");
const mandate = require("../lib/mandate");
const { withVerified } = require("../lib/verified");

const FROM = "0x1111111111111111111111111111111111111111";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const BOB = "0x2222222222222222222222222222222222222222";
const AAVE_COLLECTOR = "0x464c71f6c2f760dda6093dcb91c24c39e5d6e18c";
const POLICY_WALLET = "0x7777777777777777777777777777777777777777";
const REGISTRY = "0x8888888888888888888888888888888888888888";
const PID = "0x" + "ab".repeat(32);
const pad = (a) => a.slice(2).padStart(64, "0");
const amt = (n) => BigInt(n).toString(16).padStart(64, "0");
const transferData = (to, n) => `0xa9059cbb${pad(to)}${amt(n)}`;
const topic = (a) => `0x${pad(a)}`;
const transferLog = (token, from, to, n) => ({ address: token, topics: [action.TOPIC_TRANSFER, topic(from), topic(to)], data: `0x${amt(n)}` });
const simOk = (logs) => [{ number: "0x1000", calls: [{ status: "0x1", gasUsed: "0x5208", logs }] }];
const NOW = Date.parse("2026-12-01T00:00:00Z");
const T = (iso) => Math.floor(Date.parse(iso) / 1000);
const V_BLOCK = { schema: "pocket-agentic-envelope/2", note: "upstream block, passed through" };

const policyWord = ({ agent = FROM, owner = BOB, max = 10n ** 18n, until = T("2026-12-31T00:00:00Z"), active = true }) =>
  `0x${pad(agent)}${pad(owner)}${amt(max)}${amt(until)}${amt(active ? 1 : 0)}`;

function runners({ sim, ethCall, tcs6 = true } = {}) {
  return {
    simulate: async () => sim,
    sanctionsAddress: async () => ({ loaded: true, matches: [] }),
    reputation: async (chain, a) => ({ chain, address: a, reputation_score: 80, coverage: "basic", is_contract: true, is_scam: false }),
    tokenRisk: async () => ({ results: [{ input: { address: USDC }, verdict: "low", symbol: "USDC" }], verified: V_BLOCK }),
    treasuryScore: tcs6 ? async (id) => ({ report_id: `r_${id}`, analysis_status: "provisional", as_of: "2026-11-30T00:00:00Z", overall_score: { score: 39, coverage_pct: 85, status: "provisional" }, verified: V_BLOCK }) : null,
    preflight: async () => ({ checks: [] }),
    ethCall: ethCall || (async () => { throw new Error("no chain"); }),
  };
}
const run = (body, r) => action.runActionPreflight(action.parseAction(body), r, { budgetMs: 2000, now: () => NOW });
const byId = (out, id) => out.checks.find((c) => c.id === id);
const usdcTo = (to, n, extra = {}, r) => run({ chain: "eth", from: FROM, to: USDC, data: transferData(to, n), ...extra }, r || runners({ sim: simOk([transferLog(USDC, FROM, to, n)]) }));

test("treasury context: paying a registered DAO treasury attaches its TCS-6 score and never changes the verdict", async () => {
  const out = await usdcTo(AAVE_COLLECTOR, 1_000_000);
  const t = byId(out, "treasury_context");
  assert.equal(t.result, "pass");
  assert.equal(t.data.entity_id, "aave");
  assert.equal(t.data.score, 39);
  assert.match(t.summary, /Aave.*TCS-6 39\/100.*does not change the verdict/);
  assert.equal(out.verdict, "pass", out.reasons.join("\n"));
  assert.ok(out.components.some((c) => c.component === "treasury_context" && c.entity_id === "aave" && c.verified === V_BLOCK));
});

test("treasury context: TCS-6 not configured is not_available, not a failure", async () => {
  const out = await usdcTo(AAVE_COLLECTOR, 1, {}, runners({ sim: simOk([transferLog(USDC, FROM, AAVE_COLLECTOR, 1)]), tcs6: false }));
  assert.equal(byId(out, "treasury_context").result, "not_available");
  assert.equal(out.verdict, "pass");
});

test("no treasury involved: no treasury_context check; token risk block still passed through as a component", async () => {
  const out = await usdcTo(BOB, 1);
  assert.equal(byId(out, "treasury_context"), undefined);
  assert.deepEqual(out.components.map((c) => c.component), ["token_risk"]);
});

test("ERC-8196 on-chain policy: active and matching is inside; revoked, wrong agent, expired, or over the limit is outside", async () => {
  const body = (extra = {}) => ({ chain: "eth", from: FROM, to: BOB, value: "1000", mandate: { policy_id: PID, policy_wallet: POLICY_WALLET, ...extra } });
  const call = (word) => runners({ sim: simOk([]), ethCall: async (chain, to, data) => { assert.equal(to, POLICY_WALLET); assert.ok(data.startsWith(mandate.SEL_GET_POLICY + "ab")); return word; } });
  const ok = await run(body(), call(policyWord({})));
  assert.equal(ok.mandate.status, "inside", JSON.stringify(ok.mandate.rules));
  assert.equal(ok.mandate.onchain.policy.is_active, true);
  const revoked = await run(body(), call(policyWord({ active: false })));
  assert.match(revoked.mandate.violations[0].detail, /not active/);
  const other = await run(body(), call(policyWord({ agent: BOB })));
  assert.match(other.mandate.violations[0].detail, /agent/);
  const expired = await run(body(), call(policyWord({ until: T("2026-11-01T00:00:00Z") })));
  assert.equal(expired.mandate.violations[0].erc8196_error, "PolicyExpired");
  const over = await run(body(), call(policyWord({ max: 10n })));
  assert.equal(over.mandate.violations[0].erc8196_error, "ValueExceedsLimit");
  assert.equal(over.verdict, "fail");
});

test("ERC-8196 policy read failure is not_evaluated, never inside", async () => {
  const out = await run({ chain: "eth", from: FROM, to: BOB, value: "1", mandate: { policy_id: PID, policy_wallet: POLICY_WALLET } }, runners({ sim: simOk([]) }));
  assert.equal(out.mandate.status, "not_evaluated");
  assert.match(out.mandate.rules[0].detail, /could not be read/);
});

test("ERC-8126 score: read when a registry is named; 0 is lowest risk; above the mandate's maximum is outside", async () => {
  const body = { chain: "eth", from: FROM, to: BOB, value: "1", mandate: { agent_id: "42", erc8126_registry: REGISTRY, min_verification_score: 20 } };
  const score = (n) => runners({ sim: simOk([]), ethCall: async (chain, to, data) => { assert.equal(data, mandate.SEL_RISK_SCORE + amt(42)); return `0x${amt(n)}`; } });
  assert.equal((await run(body, score(15))).mandate.status, "inside");
  const bad = await run(body, score(45));
  assert.equal(bad.mandate.status, "outside");
  assert.match(bad.mandate.violations[0].detail, /45 is above/);
  const noReg = await run({ ...body, mandate: { min_verification_score: 20 } }, runners({ sim: simOk([]) }));
  assert.equal(noReg.mandate.rules[0].result, "not_evaluated");
});

test("per-day limit: checked only against a declared spend, and the answer says it was declared", async () => {
  const send = (spent) => run({ chain: "eth", from: FROM, to: BOB, value: "300", mandate: { max_value_per_day: "1000", ...(spent ? { spent_last_24h: spent } : {}) } }, runners({ sim: simOk([]) }));
  const inside = await send("600");
  assert.equal(inside.mandate.status, "inside");
  assert.match(inside.mandate.rules[0].detail, /declared by the caller, not verified/);
  assert.equal((await send("800")).mandate.violations[0].erc8196_error, "ValueExceedsLimit");
  assert.equal((await send(null)).mandate.rules[0].result, "not_evaluated");
});

test("bad on-chain mandate input is a 422", () => {
  const base = { chain: "eth", from: FROM, to: BOB };
  for (const m of [{ policy_wallet: POLICY_WALLET }, { policy_wallet: POLICY_WALLET, policy_id: "abc" }, { erc8126_registry: REGISTRY, min_verification_score: 1 }, { erc8126_registry: "0x12" }, { spent_last_24h: "-5" }]) {
    assert.throws(() => action.parseAction({ ...base, mandate: m }), (e) => e.status === 422, JSON.stringify(m));
  }
});

test("components sit outside the verified block, which stays schema-valid", async () => {
  const out = await usdcTo(AAVE_COLLECTOR, 1);
  const v = withVerified("/v1/action-preflight", { service: "agent-trust", ...out, signature: null }, "1.10.0").verified;
  const ENV = path.join(__dirname, "..", "..", "docs", "envelope");
  const { validate } = await import(require("node:url").pathToFileURL(path.join(ENV, "validate.mjs")).href);
  const schema = JSON.parse(fs.readFileSync(path.join(ENV, "pocket-agentic-envelope-v2.schema.json"), "utf8"));
  assert.deepEqual(validate(schema, v), []);
  assert.equal(JSON.stringify(v).includes("upstream block"), false);
});
