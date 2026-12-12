// Crypto sources (Pocket public RPC, CFTC) and the crypto bundle's tools, against stubs.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dbLib = require("../lib/db");
const catalogLib = require("../lib/catalog");
const { collectOnce } = require("../lib/collect");
const { makeFetch } = require("./stub-upstream");

const NOW = new Date("2026-10-06T06:00:00Z");
const catalog = catalogLib.load();
const obs = (db, id) => db.prepare("SELECT observation_time t, metric_value v FROM observations WHERE series_id = ? ORDER BY observation_time").all(id);

async function run(sources, now = NOW, dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-crypto-")), db = null) {
  db = db || dbLib.open({ dataDir: dir });
  const fetchImpl = makeFetch(catalog, { now });
  const summary = await collectOnce(db, catalog, { now, dataDir: dir, env: { CHAINRPC_MAX_CALLS: "100000" }, fetchImpl, sources, force: true });
  return { db, dir, summary };
}

test("on-chain reads: weekly stablecoin supply with history, snapshots, totals, daily prices and fees", async () => {
  const { db, summary } = await run(["chainrpc", "cftc", "pokt"]);
  for (const s of summary.sources) assert.equal(s.failed.length, 0, `${s.source_id}: ${JSON.stringify(s.failed[0])}`);
  const eth = obs(db, "chainrpc:usdt_supply:eth");
  assert.ok(eth.length >= 55, `weekly history ${eth.length}`);
  assert.ok(eth.every((o) => new Date(`${o.t}T00:00:00Z`).getUTCDay() === 1), "weeks start on Monday");
  assert.ok(eth.every((o) => o.v > 1e11 && o.v < 2e11), "USDT in whole dollars (raw 6-decimal supply scaled)");
  assert.equal(obs(db, "chainrpc:usdt_supply:tron").length, 1, "Tron: this week only (no history through the public RPC)");
  assert.equal(obs(db, "chainrpc:usdc_supply:solana")[0].v, 8156262777, "getTokenSupply with decimals");
  const evm = obs(db, "chainrpc:stablecoins_evm_total");
  assert.equal(evm.length, eth.length);
  assert.equal(obs(db, "chainrpc:stablecoins_total").length, 1, "the 8-chain total starts with the first week every chain has");
  const ethUsd = obs(db, "chainrpc:eth_usd");
  assert.ok(ethUsd.length >= 100 && ethUsd.every((o) => o.v > 2000 && o.v < 3100), "ETH price from slot0, inverted");
  assert.ok(obs(db, "chainrpc:btc_usd").every((o) => o.v > 70000 && o.v < 100000), "BTC price from slot0");
  const fee = obs(db, "chainrpc:base_fee:eth");
  assert.ok(fee.length >= 85 && fee.every((o) => o.v > 0.1 && o.v < 1), "median base fee in gwei");
  assert.ok(obs(db, "chainrpc:block_fullness:eth").every((o) => o.v > 0.3 && o.v < 0.7));
  const am = obs(db, "cftc:btc:asset_mgr_net");
  assert.ok(am.length >= 50 && am.every((o) => o.v > 3000), "asset managers long minus short");
  assert.ok(obs(db, "pokt:supplier_stake").every((o) => o.v > 2e8 && o.v < 3e8), "upokt to POKT");
  assert.ok(obs(db, "pokt:validators").length >= 20);
});

test("crypto depth (Batch 8.2): bridges, Aave, DAO treasuries with outflow events, corporate holdings", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-crypto82-"));
  const db = dbLib.open({ dataDir: dir });
  const fetchImpl = makeFetch(catalog, { now: NOW });
  const summary = await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: { PMIC_SEC_USER_AGENT: "pmic-test test@example.org", CHAINRPC_MAX_CALLS: "100000" }, fetchImpl, sources: ["chainrpc", "sectreasury"], force: true });
  for (const s of summary.sources) assert.equal(s.failed.length, 0, `${s.source_id}: ${JSON.stringify(s.failed[0])}`);
  const arb = obs(db, "chainrpc:eth_locked:arbitrum");
  assert.ok(arb.length >= 55 && arb.every((o) => o.v > 6.5e5 && o.v < 8e5), "ETH balance in whole ETH, weekly with history");
  const total = obs(db, "chainrpc:eth_locked_total");
  assert.equal(total.length, arb.length);
  assert.ok(Math.abs(total[0].v - 4 * arb[0].v) < 4, "total of the four bridges");
  assert.ok(obs(db, "chainrpc:usdc_locked:op").every((o) => o.v > 1.8e8 && o.v < 2.2e8), "balanceOf scaled by 6 decimals");
  const util = obs(db, "chainrpc:aave_utilization:usdc");
  assert.ok(util.length >= 55 && util.every((o) => Math.abs(o.v - 100) < 0.01), "borrowed / supplied in percent");
  assert.ok(obs(db, "chainrpc:btc_on_eth_total").length >= 55);
  const uni = obs(db, "chainrpc:treasury:uniswap");
  assert.ok(uni.every((o) => o.v > 1.6e8 && o.v < 2.2e8), "UNI balance in whole tokens");
  const ev = db.prepare("SELECT event_type, event_time, title, entity_id FROM events WHERE event_type = 'treasury_outflow'").all();
  assert.equal(ev.length, 1, JSON.stringify(ev));
  assert.equal(ev[0].event_time, "2026-08-10");
  assert.equal(ev[0].entity_id, "crypto-dao-treasuries");
  assert.match(ev[0].title, /^Uniswap DAO treasury \(governance timelock\): UNI balance down 1\d\.\d% in the week to 2026-08-10/);
  const mstr = obs(db, "sectreasury:mstr:crypto_fair_value");
  assert.ok(mstr.length >= 4 && mstr.every((o) => o.v > 4e9 && o.v < 6e9), "quarter-end fair value");
  assert.ok(obs(db, "sectreasury:clsk:crypto_fair_value").every((o) => o.v > 5e8), "split tags win over a small total tag");
  const core = obs(db, "sectreasury:core_total");
  assert.equal(core.length, mstr.length);
  assert.ok(core.every((o) => o.v > 2.4e10 && o.v < 3.6e10), "six companies summed");
});

test("chainrpc call budget: a pass stops without failing and the next pass resumes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-crypto-budget-"));
  const db = dbLib.open({ dataDir: dir });
  const pass = (now) => collectOnce(db, catalog, { now, dataDir: dir, env: { CHAINRPC_MAX_CALLS: "400" }, fetchImpl: makeFetch(catalog, { now }), sources: ["chainrpc"], force: true });
  const first = await pass(NOW);
  assert.equal(first.sources[0].failed.length, 0, JSON.stringify(first.sources[0].failed[0]));
  assert.ok(first.sources[0].notes.some((n) => /call budget/.test(n)));
  const n1 = obs(db, "chainrpc:treasury:ens").length;
  for (let i = 0; i < 12; i++) await pass(NOW);
  const n2 = obs(db, "chainrpc:treasury:ens").length;
  assert.ok(n2 > n1 && n2 >= 55, `resumed: ${n1} -> ${n2}`);
});

test("chainrpc HTTP 429: waits and retries; a long limit stops the pass without failing, the next resumes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-crypto-429-"));
  const db = dbLib.open({ dataDir: dir });
  const base = makeFetch(catalog, { now: NOW });
  let n = 0;
  const limited = (from, to) => async (url, init, o) => {
    if (/\.api\.pocket\.network/.test(url)) {
      n++;
      if (n >= from && n < to) return { status: 429, ok: false, text: '{"error":"rate limited"}' };
    }
    return base(url, init, o);
  };
  const env = { CHAINRPC_429_WAIT_MS: "1", CHAINRPC_MAX_CALLS: "100000" };
  // a short burst of 429s (3 answers) is waited out: nothing fails
  const short = await collectOnce(db, catalog, { now: NOW, dataDir: dir, env, fetchImpl: limited(200, 203), sources: ["chainrpc"], force: true });
  assert.equal(short.sources[0].failed.length, 0, JSON.stringify(short.sources[0].failed[0]));
  assert.ok(obs(db, "chainrpc:treasury:ens").length >= 55);
  // a long limit: the pass stops reading, with a note and no failures; the next pass completes
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-crypto-429b-"));
  const db2 = dbLib.open({ dataDir: dir2 });
  n = 0;
  const long = await collectOnce(db2, catalog, { now: NOW, dataDir: dir2, env, fetchImpl: limited(300, 100000), sources: ["chainrpc"], force: true });
  assert.equal(long.sources[0].failed.length, 0, JSON.stringify(long.sources[0].failed[0]));
  assert.ok(long.sources[0].notes.some((x) => /rate-limited \(HTTP 429\)/.test(x)));
  await collectOnce(db2, catalog, { now: NOW, dataDir: dir2, env, fetchImpl: base, sources: ["chainrpc"], force: true });
  assert.ok(obs(db2, "chainrpc:treasury:ens").length >= 55);
});

test("a second pass reads only new days and weeks", async () => {
  const first = await run(["chainrpc"]);
  const calls = () => first.db.prepare("SELECT COUNT(*) n FROM fetch_logs WHERE source_id = 'chainrpc'").get().n;
  const before = calls();
  await run(["chainrpc"], new Date(NOW.getTime() + 86400000), first.dir, first.db);
  const added = calls() - before;
  assert.ok(added < 60, `second pass made ${added} calls`);
  assert.equal(obs(first.db, "chainrpc:eth_usd").slice(-1)[0].t, "2026-10-07");
});

test("tools: addresses and units", () => {
  const T = require("../packs/lib/cryptotools");
  assert.equal(T.keccak256(Buffer.from("")).toString("hex"), "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  assert.equal(T.addressCheck({ address: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed" }).valid, true);
  assert.equal(T.addressCheck({ address: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD" }).valid, false, "one case flipped");
  assert.equal(T.addressCheck({ address: "pokt16cqt2tjzec6gsxdncl0v6k2aa7awya0wghevlw" }).network, "Pocket Network account");
  assert.equal(T.addressCheck({ address: "pokt16cqt2tjzec6gsxdncl0v6k2aa7awya0wghevlq" }).valid, false);
  assert.equal(T.addressCheck({ address: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t" }).valid, true);
  assert.equal(T.addressCheck({ address: "bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297" }).valid, true);
  assert.equal(T.unitConvert({ amount: "1.5", from: "eth", to: "gwei" }).result, "1500000000");
  assert.equal(T.unitConvert({ amount: "1", from: "wei", to: "eth" }).result, "0.000000000000000001");
  assert.equal(T.unitConvert({ amount: "123456789", from: "raw", to: "token", decimals: 6 }).result, "123.456789");
  assert.ok(T.unitConvert({ amount: "1", from: "btc", to: "eth" }).error);
  assert.ok(T.unitConvert({ amount: "0.0000000001", from: "btc", to: "sat" }).error, "below one satoshi");
});
