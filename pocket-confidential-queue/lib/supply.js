// Wider witness (v2.1 A6): Crypto Signals' on-chain stablecoin supply, re-read by the Liskov job.
//
// pmic-crypto-signals reads each stablecoin's totalSupply() from its token contract at the first
// block of each week (Monday 00:00 UTC) through the Pocket public RPC. Every 12 hours the queue asks
// the pack (internal Docker network, POST /v1/signals) for those weekly values and queues one task
// set of total_supply claims per week; the job re-reads totalSupply() at the same time and signs it
// (witness 0.3.0). The result is kept like any task set and served on the peer API
// (GET /peer/witness/latest?source=pmic-crypto-signals[-beta]).
//
// Only the series the pack reads with history (Ethereum, Base, Arbitrum, Polygon) are claims: the
// Avalanche, Optimism, Tron and Solana values are read at the latest block once a week, so there is
// no fixed block to re-read, and Tron and Solana have no witness gateway. Public data only.
"use strict";

const REFRESH_MS = 12 * 3600_000;
const TIMEOUT_MS = 15_000;
const MAX_AGE_MS = 14 * 86400_000;
// Pack chain names -> witness chain names (src/witness.ts WITNESS_RPC in the worker).
const CHAINS = { eth: "ethereum", base: "base", "arb-one": "arbitrum", poly: "polygon" };
const SERIES = /^chainrpc:([a-z0-9]+)_supply:([a-z-]+)$/;
const CONTRACT = /\/address\/(0x[0-9a-fA-F]{40})(?:$|[/?#])/;

// Claims from a /v1/signals answer (exported for tests).
function supplyClaims(signals, now) {
  const out = [];
  for (const s of signals || []) {
    const m = SERIES.exec(String(s && s.series_id));
    if (!m || !CHAINS[m[2]] || s.status !== "ok") continue;
    const token = (CONTRACT.exec(String((s.provenance || {}).citation_url || "")) || [])[1];
    const v = s.value || {};
    const t = Date.parse(`${v.as_of}T00:00:00Z`);
    if (!token || typeof v.current !== "number" || !(v.current > 0) || !Number.isFinite(t) || now - t > MAX_AGE_MS || t > now) continue;
    out.push({ ref: s.series_id, entity_id: "crypto-stablecoins", chain: CHAINS[m[2]], kind: "total_supply", holder: null, token: token.toLowerCase(),
      quantity: v.current, value_usd: v.current, observed_at: new Date(t).toISOString() });
  }
  return out.sort((a, b) => a.ref.localeCompare(b.ref));
}

function createSupply({ network = "main", base, fetchImpl = fetch, now = () => Date.now(), add, log = (o) => console.log(JSON.stringify(o)) }) {
  const suffix = network === "beta" ? "-beta" : "";
  const url = base || process.env.CQ_SIGNAL_CRYPTO_URL || `http://pmic-crypto-signals${suffix}-backend:8080`;
  const source = `pmic-crypto-signals${suffix}`;
  let timer = null;

  async function refresh() {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const r = await fetchImpl(`${url}/v1/signals`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source_id: "chainrpc", entity_id: "crypto-stablecoins", limit: 50 }), signal: ctl.signal });
      if (!r.ok) throw new Error(`signals HTTP ${r.status}`);
      const claims = supplyClaims((await r.json()).signals, now());
      if (!claims.length) { log({ supply_witness: "no_claims" }); return null; }
      // One task set per week of values: the id carries the newest week, so a repeat is a no-op.
      const week = claims.map((c) => c.observed_at).sort().pop().slice(0, 10).replace(/-/g, "");
      const task_set = { task_set_id: `pmic-crypto-${network}-${week}`, network, source, claims };
      const res = add(task_set);
      log({ supply_witness: res.already ? "already" : res.ok ? "queued" : "refused", task_set_id: task_set.task_set_id, claims: claims.length });
      return task_set;
    } catch (e) {
      log({ supply_witness: "error", error: String(e.message).slice(0, 120) });
      return null;
    } finally { clearTimeout(t); }
  }

  function start() {
    if (timer) return;
    setTimeout(() => refresh(), 60_000).unref?.();
    timer = setInterval(() => refresh(), REFRESH_MS);
    timer.unref?.();
  }
  return { refresh, start, source };
}

module.exports = { createSupply, supplyClaims, CHAINS };
