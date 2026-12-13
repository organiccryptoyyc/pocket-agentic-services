// x402 payment with spend limits checked BEFORE anything is signed.
// The key comes from POCKET_PRIVATE_KEY (the user's own Base wallet, holding USDC). It is used only in this process
// to sign each payment authorization; it is never logged, returned or sent anywhere.
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { ExactEvmScheme, toClientEvmSigner } from "@x402/evm";
import { privateKeyToAccount } from "viem/accounts";
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";

export const BASE_NETWORK = "eip155:8453";
export const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const usdToAtomic = (usd) => BigInt(Math.round(Number(usd) * 1e6)); // USDC has 6 decimals

export function readConfig(env = process.env) {
  const key = env.POCKET_PRIVATE_KEY || "";
  const perCall = env.POCKET_MAX_PER_CALL_USD || "0.03"; // above the highest portal price ($0.025, 2026-12-13)
  const total = env.POCKET_MAX_TOTAL_USD || "";
  const problems = [];
  if (key && !/^0x[0-9a-fA-F]{64}$/.test(key)) problems.push("POCKET_PRIVATE_KEY must be 0x + 64 hex characters");
  if (!(Number(perCall) > 0)) problems.push("POCKET_MAX_PER_CALL_USD must be a positive number");
  if (key && !(Number(total) > 0)) problems.push("POCKET_MAX_TOTAL_USD is required to pay (the most this server may spend before it restarts)");
  const canPay = !!key && problems.length === 0 && env.POCKET_QUOTE_ONLY !== "1";
  return {
    portal: env.POCKET_PORTAL_URL || "https://agent.pocket.network",
    canPay,
    perCallAtomic: usdToAtomic(perCall),
    totalAtomic: total ? usdToAtomic(total) : 0n,
    problems,
    key: canPay ? key : null,
  };
}

// Filters the seller's payment options to USDC on Base within both limits; tracks what this process has spent.
export function makeBudget(perCallAtomic, totalAtomic) {
  let spent = 0n;
  return {
    get spent() { return spent; },
    policy(_version, reqs) {
      return reqs.filter((r) => r.network === BASE_NETWORK && String(r.asset).toLowerCase() === BASE_USDC
        && BigInt(r.amount ?? r.maxAmountRequired ?? "0") <= perCallAtomic
        && spent + BigInt(r.amount ?? r.maxAmountRequired ?? "0") <= totalAtomic);
    },
    record(amount) { spent += BigInt(amount); },
  };
}

export function makePayingFetch(cfg, fetchImpl = globalThis.fetch) {
  const budget = makeBudget(cfg.perCallAtomic, cfg.totalAtomic);
  const account = privateKeyToAccount(cfg.key);
  const publicClient = createPublicClient({ chain: base, transport: http() });
  const client = new x402Client()
    .register(BASE_NETWORK, new ExactEvmScheme(toClientEvmSigner(account, publicClient)))
    .registerPolicy((v, reqs) => budget.policy(v, reqs))
    .setSpendControls({ maxAmountPerPayment: `$${Number(cfg.perCallAtomic) / 1e6}` });
  client.onAfterPaymentCreation(async (ctx) => {
    const req = ctx && (ctx.selectedRequirements || ctx.paymentRequirements || (ctx.paymentPayload && ctx.paymentPayload.accepted));
    if (req) budget.record(req.amount ?? req.maxAmountRequired ?? "0");
  });
  return { fetch: wrapFetchWithPayment(fetchImpl, client), budget, payer: account.address };
}
