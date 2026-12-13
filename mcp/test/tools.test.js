import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { portalUrl, callService } from "../src/portal.js";
import { readConfig, makeBudget, BASE_NETWORK, BASE_USDC } from "../src/pay.js";
import { TOOLS, FREE_TOOLS, MAX_PRICE_USD, PRICES_USD } from "../src/tools.js";
import { verifyAnswer } from "../src/verify.js";

const signed = JSON.parse(fs.readFileSync(new URL("./fixtures/beta-action-preflight-signed.json", import.meta.url), "utf8"));
const tool = (n) => TOOLS.find((t) => t.name === n);

test("portal URL: service id in the path, then the service's own route; anything else refused", () => {
  assert.equal(portalUrl(undefined, "agent-trust", "/v1/preflight"), "https://agent.pocket.network/v1/agent-trust/v1/preflight");
  assert.throws(() => portalUrl(undefined, "../x", "/v1/preflight"));
  assert.throws(() => portalUrl(undefined, "agent-trust", "/admin"));
  assert.throws(() => portalUrl(undefined, "agent-trust", "/v1/x?y=1"));
});

test("a 402 becomes a quote; nothing is paid", async () => {
  const body = { x402Version: 2, resource: { url: "https://agent.pocket.network/v1/agent-trust" }, accepts: [{ scheme: "exact", network: BASE_NETWORK, asset: BASE_USDC, amount: "5000", payTo: "0xF732" }] };
  const fake = async () => new Response(JSON.stringify(body), { status: 402, headers: { "content-type": "application/json" } });
  const r = await callService({ fetchImpl: fake, serviceId: "agent-trust", path: "/v1/preflight", body: { domain: "example.com" } });
  assert.equal(r.status, 402);
  assert.equal(r.quote.accepts[0].amount, "5000");
  const out = await tool("counterparty_preflight").run(async () => r, { domain: "example.com" });
  assert.equal(out.status, 402);
  assert.match(out.note, /Nothing was signed/);
});

test("portal envelope is unwrapped to data", async () => {
  const fake = async () => new Response(JSON.stringify({ portal: { serviceId: "agent-trust" }, data: { verdict: "pass", reasons: [] } }), { status: 200 });
  const r = await callService({ fetchImpl: fake, serviceId: "agent-trust", path: "/v1/preflight", body: {} });
  assert.equal(r.data.verdict, "pass");
  assert.equal(r.portal.serviceId, "agent-trust");
});

test("spend limits: only USDC on Base, within the per-call cap and the running total", () => {
  const b = makeBudget(10_000n, 12_000n);
  const req = (amount, network = BASE_NETWORK, asset = BASE_USDC) => ({ scheme: "exact", network, asset, amount: String(amount) });
  assert.equal(b.policy(2, [req(5000)]).length, 1);
  assert.equal(b.policy(2, [req(20_000)]).length, 0, "over the per-call cap");
  assert.equal(b.policy(2, [req(5000, "eip155:1")]).length, 0, "wrong network");
  assert.equal(b.policy(2, [req(5000, BASE_NETWORK, "0xdead")]).length, 0, "wrong asset");
  b.record(5000);
  b.record(5000);
  assert.equal(b.policy(2, [req(5000)]).length, 0, "would pass the total");
  assert.equal(b.spent, 10_000n);
});

test("config: no key is quote-only; a key needs a total; bad values are reported, never echoed", () => {
  assert.equal(readConfig({}).canPay, false);
  const noTotal = readConfig({ POCKET_PRIVATE_KEY: "0x" + "11".repeat(32) });
  assert.equal(noTotal.canPay, false);
  assert.match(noTotal.problems.join(), /POCKET_MAX_TOTAL_USD/);
  const ok = readConfig({ POCKET_PRIVATE_KEY: "0x" + "11".repeat(32), POCKET_MAX_TOTAL_USD: "1" });
  assert.equal(ok.canPay, true);
  assert.equal(ok.perCallAtomic, 30_000n); // default cap $0.03, above the highest portal price ($0.025)
  assert.ok(Number(ok.perCallAtomic) / 1e6 >= MAX_PRICE_USD, "the default cap lets every tool's call through");
  const bad = readConfig({ POCKET_PRIVATE_KEY: "nope" });
  assert.equal(JSON.stringify(bad.problems).includes("nope"), false);
  assert.equal(readConfig({ POCKET_PRIVATE_KEY: "0x" + "11".repeat(32), POCKET_MAX_TOTAL_USD: "1", POCKET_QUOTE_ONLY: "1" }).canPay, false);
});

test("action_preflight: the answer's signature is checked against the published keys", async () => {
  const ok = await tool("action_preflight").run(async (sid, path) => {
    assert.equal(sid, "agent-trust");
    assert.equal(path, "/v1/action-preflight");
    return { status: 200, data: signed };
  }, { chain: "eth", from: signed.transaction.from, to: signed.transaction.to });
  assert.equal(ok.signature_check.ok, true);
  assert.equal(ok.signature_check.network, "beta");
  assert.equal(ok.verdict, "fail");
  const tampered = await tool("action_preflight").run(async () => ({ status: 200, data: { ...signed, verdict: "pass" } }), {});
  assert.equal(tampered.signature_check.ok, false);
});

test("verify_action_signature is free and offline; unknown keys are refused", async () => {
  assert.equal((await FREE_TOOLS[0].run({ answer: signed })).ok, true);
  assert.equal(verifyAnswer({ ...signed, signature: { ...signed.signature, key_id: "agent-trust-unknown" } }).ok, false);
});

test("protocol_due_diligence makes exactly its two calls and summarises the report", async () => {
  const seen = [];
  const call = async (sid, path, body) => {
    seen.push(`${sid} ${path} ${body.entity_id}`);
    return sid === "treasury-capital-score"
      ? { status: 200, data: { entity: { entity_id: "aave", name: "Aave" }, analysis_status: "provisional", overall_score: { score: 53 }, dimensions: [{ id: "D1", name: "x", score: 40, primary_metrics: [1, 2, 3] }], source_manifest: ["big"] } }
      : { status: 200, data: { usable_now_usd: 1 } };
  };
  const out = await tool("protocol_due_diligence").run(call, { entity_id: "aave" });
  assert.deepEqual(seen, ["treasury-capital-score /v1/tcs6/score aave", "capital-integrity-dossier /v1/dossier/availability aave"]);
  assert.equal(out.score.overall_score.score, 53);
  assert.equal(out.score.source_manifest, undefined);
  assert.equal(out.score.dimensions[0].primary_metrics, undefined);
});

test("treasury_watch reports what changed since the previous answer", async () => {
  const call = async (sid) => (sid === "treasury-capital-score" ? { status: 200, data: { analysis_status: "provisional", overall_score: { score: 55 }, as_of: "x" } } : { status: 200, data: {} });
  const out = await tool("treasury_watch").run(call, { entity_id: "aave", previous: { score: 53, status: "provisional" } });
  assert.deepEqual(out.changes, [{ field: "score", before: 53, after: 55 }]);
});

test("stdio server: starts quote-only and lists every tool with its price", async () => {
  const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));
  const child = spawn(process.execPath, [bin], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot || "" }, stdio: ["pipe", "pipe", "pipe"] });
  const lines = [];
  let buf = "";
  child.stdout.on("data", (b) => {
    buf += b.toString();
    const parts = buf.split("\n");
    buf = parts.pop();
    lines.push(...parts.filter(Boolean));
  });
  const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const deadline = Date.now() + 20000;
  while (!lines.some((l) => l.includes('"id":2')) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  child.kill();
  const line = lines.find((l) => l.includes('"id":2'));
  assert.ok(line, "tools/list answered");
  const list = JSON.parse(line).result.tools;
  assert.deepEqual(list.map((t) => t.name).sort(), ["action_preflight", "counterparty_preflight", "issuer_diligence", "list_treasuries", "market_brief", "market_risk_brief", "protocol_due_diligence", "treasury_watch", "verify_action_signature"]);
  assert.match(list.find((t) => t.name === "market_risk_brief").description, /3 calls: pmic-crypto-signals \$0.005 \+ pmic-macro-signals \$0.005 \+ prediction-market-intel \$0.005 = \$0.015.*Quote-only/);
  assert.match(list.find((t) => t.name === "protocol_due_diligence").description, /= \$0.030/);
  assert.match(list.find((t) => t.name === "action_preflight").description, /1 call: agent-trust \$0.025 in USDC/);
});

test("prices: every paid tool's services have a portal price", () => {
  for (const t of TOOLS) {
    assert.ok(Array.isArray(t.services) && t.services.length > 0, t.name);
    for (const id of t.services) assert.equal(typeof PRICES_USD[id], "number", `${t.name}: ${id}`);
  }
});

test("market_brief: refuses other services, lists briefs, and passes vertical, entity_id and horizon", async () => {
  const seen = [];
  const call = async (id, path, body) => { seen.push({ id, path, body }); return { status: 200, data: { ok: true, path } }; };
  const mb = TOOLS.find((t) => t.name === "market_brief");
  const bad = await mb.run(call, { service: "agent-trust", vertical: "x" });
  assert.equal(bad.error.code, "invalid_input");
  assert.equal(seen.length, 0, "nothing called for a refused service");
  await mb.run(call, { service: "pmic-pharma-signals", vertical: "list" });
  assert.deepEqual(seen.pop(), { id: "pmic-pharma-signals", path: "/v1/verticals", body: {} });
  await mb.run(call, { service: "pmic-company-signals", vertical: "distress", entity_id: "wmt", horizon: "365d" });
  assert.deepEqual(seen.pop(), { id: "pmic-company-signals", path: "/v1/brief", body: { vertical: "distress", entity_id: "wmt", horizon: "365d" } });
});
