// agent-trust 1.8.0: /v1/action-preflight logic, signing and the verified block. No network: runners are fakes.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const action = require("../lib/action");
const { createSigner, verifySigned } = require("../lib/signer");
const { withVerified } = require("../lib/verified");

const FROM = "0x1111111111111111111111111111111111111111";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const BOB = "0x2222222222222222222222222222222222222222";
const EVE = "0x3333333333333333333333333333333333333333";
const LISTED = "0x4444444444444444444444444444444444444444";
const pad = (a) => a.slice(2).padStart(64, "0");
const amt = (n) => BigInt(n).toString(16).padStart(64, "0");
const transferData = (to, n) => `0xa9059cbb${pad(to)}${amt(n)}`;
const approveData = (sp, n) => `0x095ea7b3${pad(sp)}${amt(n)}`;
const topic = (a) => `0x${pad(a)}`;
const transferLog = (token, from, to, n) => ({ address: token, topics: [action.TOPIC_TRANSFER, topic(from), topic(to)], data: `0x${amt(n)}` });
const approvalLog = (token, owner, sp, n) => ({ address: token, topics: [action.TOPIC_APPROVAL, topic(owner), topic(sp)], data: `0x${amt(n)}` });
const simOk = (logs) => [{ number: "0x1000", calls: [{ status: "0x1", gasUsed: "0x5208", logs }] }];
const simRevert = (msg) => [{ number: "0x1000", calls: [{ status: "0x0", gasUsed: "0x5208", logs: [], error: { message: msg } }] }];

function runners({ sim, listed = [], tokenVerdict = "low", rep = 80 } = {}) {
  return {
    simulate: async () => sim,
    sanctionsAddress: async (a) => ({ loaded: true, publish_date: "2026-11-28", listed_addresses: 900, matches: listed.includes(a) ? [{ name: "Listed Entity", currency: "ETH", programs: ["CYBER2"] }] : [] }),
    reputation: async (chain, a) => ({ chain, address: a, reputation_score: rep, coverage: "basic", is_contract: false, is_scam: false }),
    tokenRisk: async () => ({ results: [{ input: { address: USDC }, verdict: tokenVerdict, symbol: "USDC", block: 100, observed_at: "2026-11-29T00:00:00Z" }] }),
    preflight: async () => ({ checks: [] }),
  };
}
const run = (body, r) => action.runActionPreflight(action.parseAction(body), r, { budgetMs: 2000 });
const byId = (out, id) => out.checks.find((c) => c.id === id);

test("decode: transfer, approve (unlimited), native send, unknown call", () => {
  const t = action.decodeCall(USDC, transferData(BOB, 5), 0n);
  assert.equal(t.kind, "erc20_transfer"); assert.equal(t.recipient, BOB); assert.equal(t.amount, 5n); assert.equal(t.token, USDC);
  const a = action.decodeCall(USDC, approveData(EVE, 2n ** 256n - 1n), 0n);
  assert.equal(a.kind, "erc20_approve"); assert.equal(a.spender, EVE); assert.equal(a.unlimited, true);
  assert.equal(action.decodeCall(BOB, "0x", 10n).kind, "native_transfer");
  assert.equal(action.decodeCall(BOB, "0xdeadbeef", 0n).kind, "contract_call");
});

test("1. honest transfer: pass", async () => {
  const out = await run({ chain: "eth", from: FROM, to: USDC, data: transferData(BOB, 5_000_000), intent: { action: "transfer", token: USDC, recipient: BOB, amount: "5000000" } },
    runners({ sim: simOk([transferLog(USDC, FROM, BOB, 5_000_000)]) }));
  assert.equal(out.verdict, "pass", out.reasons.join("\n"));
  assert.equal(byId(out, "intent_match").result, "pass");
  assert.equal(byId(out, "unexpected_outflows").result, "pass");
  assert.equal(byId(out, "token_risk").result, "pass");
});

test("2. wrong recipient: fail (intent mismatch)", async () => {
  const out = await run({ chain: "eth", from: FROM, to: USDC, data: transferData(EVE, 5_000_000), intent: { action: "transfer", token: USDC, recipient: BOB, amount: "5000000" } },
    runners({ sim: simOk([transferLog(USDC, FROM, EVE, 5_000_000)]) }));
  assert.equal(out.verdict, "fail");
  assert.equal(byId(out, "intent_match").result, "fail");
  assert.match(byId(out, "intent_match").summary, /recipient/);
  assert.equal(byId(out, "unexpected_outflows").result, "fail");
});

test("3. unlimited approval: warn when the intent is an approval to that spender", async () => {
  const out = await run({ chain: "base", from: FROM, to: USDC, data: approveData(BOB, 2n ** 256n - 1n), intent: { action: "approve", token: USDC, spender: BOB } },
    runners({ sim: simOk([approvalLog(USDC, FROM, BOB, 2n ** 256n - 1n)]) }));
  assert.equal(out.verdict, "warn", out.reasons.join("\n"));
  assert.equal(byId(out, "approval_scope").result, "warn");
  assert.equal(byId(out, "intent_match").result, "pass");
});

test("4. revert: fail", async () => {
  const out = await run({ chain: "eth", from: FROM, to: USDC, data: transferData(BOB, 5) }, runners({ sim: simRevert("ERC20: transfer amount exceeds balance") }));
  assert.equal(out.verdict, "fail");
  assert.match(byId(out, "simulation").summary, /exceeds balance/);
  assert.equal(byId(out, "intent_match").result, "not_available");
});

test("5. sanctioned recipient: fail", async () => {
  const out = await run({ chain: "eth", from: FROM, to: USDC, data: transferData(LISTED, 1), intent: { action: "transfer", token: USDC, recipient: LISTED, amount: "1" } },
    runners({ sim: simOk([transferLog(USDC, FROM, LISTED, 1)]), listed: [LISTED] }));
  assert.equal(out.verdict, "fail");
  assert.equal(byId(out, "sanctions_recipient").result, "fail");
});

test("a hidden drain: a 'call' that also moves a token out fails, and the outflow recipient is screened", async () => {
  const out = await run({ chain: "eth", from: FROM, to: BOB, data: "0xdeadbeef", intent: { action: "call", contract: BOB } },
    runners({ sim: simOk([transferLog(USDC, FROM, EVE, 999)]), listed: [EVE] }));
  assert.equal(out.verdict, "fail");
  assert.equal(byId(out, "unexpected_outflows").result, "fail");
  assert.equal(byId(out, "sanctions_outflow").result, "fail");
  assert.equal(byId(out, "call_decoded").result, "warn");
});

test("simulation failure is unknown, never pass", async () => {
  const r = runners({ sim: null });
  r.simulate = async () => { throw new Error("rpc down"); };
  const out = await run({ chain: "eth", from: FROM, to: BOB, value: "1000" }, r);
  assert.equal(byId(out, "simulation").result, "unknown");
  assert.notEqual(out.verdict, "pass");
});

test("bad input is a 422 ClientError", () => {
  for (const b of [{}, { from: FROM }, { from: FROM, to: "nope" }, { from: FROM, to: BOB, chain: "solana" }, { from: FROM, to: BOB, data: "0x123" }, { from: FROM, to: BOB, intent: { action: "steal" } }]) {
    assert.throws(() => action.parseAction(b), (e) => e.status === 422, JSON.stringify(b));
  }
});

test("signing: signed package verifies offline; tampering is caught; verified points at the signature and is schema-valid", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "at-key-"));
  const file = path.join(dir, "k", "signing-key.pem");
  const signer = createSigner(file);
  assert.ok(signer.available());
  assert.equal(createSigner(file).publicInfo().key_id, signer.publicInfo().key_id, "the key persists across restarts");
  const out = await run({ chain: "eth", from: FROM, to: USDC, data: transferData(BOB, 5), intent: { action: "transfer", token: USDC, recipient: BOB, amount: "5" } },
    runners({ sim: simOk([transferLog(USDC, FROM, BOB, 5)]) }));
  const signed = signer.sign({ service: "agent-trust", ...out });
  const full = withVerified("/v1/action-preflight", signed, "1.8.0");
  assert.deepEqual(verifySigned(full), { ok: true });
  assert.equal(verifySigned({ ...full, verdict: "pass", reasons: ["x"] }).ok, false);
  const v = full.verified;
  assert.equal(v.subject.kind, "transaction");
  assert.equal(v.assessment.decision, "pass");
  assert.equal(v.attestation_ref.key_id, signer.publicInfo().key_id);
  assert.equal(v.attestation_ref.payload_hash, signed.signature.payload_hash);
  assert.equal(v.recommended_action.authorizes_execution, false);
  assert.ok(v.subject.links.some((l) => l.rel === "recipient") && v.subject.links.some((l) => l.rel === "token"));
  const ENV = path.join(__dirname, "..", "..", "docs", "envelope");
  const { validate } = await import(require("node:url").pathToFileURL(path.join(ENV, "validate.mjs")).href);
  const schema = JSON.parse(fs.readFileSync(path.join(ENV, "pocket-agentic-envelope-v2.schema.json"), "utf8"));
  assert.deepEqual(validate(schema, v), []);
  assert.ok(!JSON.stringify(signer.publicInfo()).includes("PRIVATE"), "the private key is never returned");
});

test("no key configured: signature null, attestation_ref missing", async () => {
  const signer = createSigner(undefined);
  assert.equal(signer.available(), false);
  const out = await run({ chain: "eth", from: FROM, to: BOB, value: "1" }, runners({ sim: simOk([]) }));
  const full = withVerified("/v1/action-preflight", signer.sign({ service: "agent-trust", ...out }), "1.8.0");
  assert.equal(full.signature, null);
  assert.equal(full.verified.attestation_ref.verification_status, "missing");
});

test("USDC exception (1.8.1): high token risk on Circle's USDC counts as pass, with a note everywhere", async () => {
  const out = await run({ chain: "eth", from: FROM, to: USDC, data: transferData(BOB, 5), intent: { action: "transfer", token: USDC, recipient: BOB, amount: "5" } },
    runners({ sim: simOk([transferLog(USDC, FROM, BOB, 5)]), tokenVerdict: "high" }));
  const t = byId(out, "token_risk");
  assert.equal(out.verdict, "pass", out.reasons.join("\n"));
  assert.equal(t.result, "pass");
  assert.match(t.summary, /high for USDC.*USDC exception/);
  assert.equal(t.data.verdict, "high");
  assert.equal(t.data.exception.policy, "usdc-exception/1");
  assert.equal(t.data.exception.underlying_result, "fail");
  assert.deepEqual(out.notes, [action.USDC_NOTE]);
  const v = withVerified("/v1/action-preflight", { service: "agent-trust", ...out, signature: null }, "1.8.1").verified;
  assert.ok(v.limitations.includes(action.USDC_NOTE));
});

test("USDC exception is USDC only: same address on another chain, or another high-risk token, still warns; other fails still fail", async () => {
  const onBase = await run({ chain: "base", from: FROM, to: USDC, data: transferData(BOB, 5) }, runners({ sim: simOk([transferLog(USDC, FROM, BOB, 5)]), tokenVerdict: "high" }));
  assert.equal(byId(onBase, "token_risk").result, "fail");
  assert.equal(onBase.verdict, "warn");
  assert.deepEqual(onBase.notes, []);
  const other = "0x5555555555555555555555555555555555555555";
  const r = runners({ sim: simOk([transferLog(other, FROM, BOB, 5)]), tokenVerdict: "elevated" });
  r.tokenRisk = async () => ({ results: [{ input: { address: other }, verdict: "elevated", symbol: "XYZ" }] });
  const o = await run({ chain: "eth", from: FROM, to: other, data: transferData(BOB, 5) }, r);
  assert.equal(byId(o, "token_risk").result, "warn");
  const sdn = await run({ chain: "eth", from: FROM, to: USDC, data: transferData(LISTED, 1), intent: { action: "transfer", token: USDC, recipient: LISTED, amount: "1" } },
    runners({ sim: simOk([transferLog(USDC, FROM, LISTED, 1)]), listed: [LISTED], tokenVerdict: "high" }));
  assert.equal(sdn.verdict, "fail");
});
