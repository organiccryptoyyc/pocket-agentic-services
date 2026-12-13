# Quickstart: call our services from an agent

Fifteen services on Pocket Network MainNet, from one operator (organiccryptoyyc). Every service, its routes, its price
and an example call: the [service catalogue](services.md). Every answer is a JSON object. Every successful answer
carries a `verified` block in the shared format
([`pocket-agentic-envelope/2`](envelope/pocket-agentic-envelope-v2.schema.json); the PMIC packs use
[`/3`](envelope/pocket-agentic-envelope-v3.schema.json)): what was assessed, the decision
(pass / warn / fail / unknown where the service decides), freshness, coverage, limitations, and a recommended action
that never authorizes execution.

## 1. Pick a way in

| Way | Who it suits | Pays with |
|---|---|---|
| [`pocket-agent-intel-mcp`](../mcp/README.md) | An MCP agent (Claude, Cursor, any MCP client) that wants named tools: action preflight, counterparty preflight, the workflow recipes | USDC on Base, x402, your own wallet, with spend caps |
| PNF's [`@pocket-network/agentic-portal-mcp`](https://agent.pocket.network) | An MCP agent that wants every Pocket service through one generic `call_service` tool | USDC on Base, x402 |
| HTTP + any x402 client | Your own code | USDC on Base (x402) or MPP |
| A Pocket gateway with a staked application | Pocket-native apps | POKT, through relays |

There is no account, no API key and no subscription. Each call through the portal costs $0.005, or $0.025 for
agent-trust, capital-integrity-dossier and pocket-confidential (the portal's catalogue, 2026-12-13; every service's
price is in the [catalogue](services.md)). The portal's 402 answer states the price, and the client pays it, then
retries.

## 2. One call by hand (HTTP + x402)

The URL is `https://agent.pocket.network/v1/{service_id}{route}`. The body is the service's own JSON input.

```js
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";   // 2.31.0
import { ExactEvmScheme, toClientEvmSigner } from "@x402/evm";     // 2.31.0
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.POCKET_PRIVATE_KEY); // a Base wallet with a little USDC
const client = new x402Client().register("eip155:8453", new ExactEvmScheme(toClientEvmSigner(account)))
  .setSpendControls({ maxAmountPerPayment: "$0.01" });
const payFetch = wrapFetchWithPayment(fetch, client);

const res = await payFetch("https://agent.pocket.network/v1/agent-trust/v1/preflight", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ url: "https://seller.example/api" }),
});
const { portal, data } = await res.json(); // `data` is the service's answer
```

Without payment the same request returns HTTP 402, with the terms in the body (`accepts[0].amount` `"25000"` = $0.025
for agent-trust on 2026-12-13; USDC has 6 decimals,
network `eip155:8453`, asset USDC).

## 3. Before an agent signs: action preflight

`agent-trust` `POST /v1/action-preflight`. Send the transaction it is about to sign, what it means to do, and
optionally a mandate. Mandate field names follow ERC-8196; the full field list is in the
[agent-trust README](../agent-trust/README.md#action-preflight-post-v1action-preflight-180-usdc-exception-181-mandate-190-on-chain-mandate-and-treasury-context-1100).

```json
{
  "chain": "eth",
  "from": "0x000000000000000000000000000000000000dead",
  "to": "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  "data": "0xa9059cbb000000000000000000000000464c71f6c2f760dda6093dcb91c24c39e5d6e18c00000000000000000000000000000000000000000000000000000000000f4240",
  "intent": { "action": "transfer", "token": "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
              "recipient": "0x464c71f6c2f760dda6093dcb91c24c39e5d6e18c", "amount": "1000000" },
  "mandate": { "allowedActions": ["transfer"], "allowedContracts": ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"],
               "max_token_amount": { "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": "5000000" }, "validUntil": 1798675200 }
}
```

Answer (a real Beta answer without the mandate, trimmed: 5 of 9 checks shown; simulation, decoded call and
components left out):

```json
{
  "service": "agent-trust",
  "verdict": "pass",
  "reasons": ["every check that applies passed"],
  "counts": { "pass": 9, "warn": 0, "fail": 0, "unknown": 0, "not_available": 0 },
  "checks": [
    { "id": "simulation", "result": "pass", "method": "definitive", "summary": "succeeds at block 26525786 (latest), using 45148 gas; state can change before it lands" },
    { "id": "intent_match", "result": "pass", "method": "definitive", "summary": "the decoded call matches the stated intent" },
    { "id": "sanctions_recipient", "result": "pass", "method": "definitive", "summary": "not listed on the OFAC SDN list of 2026-11-23. This is an exact-address match only: no wallet clustering, so funds one hop away are not covered" },
    { "id": "token_risk", "result": "pass", "method": "heuristic", "summary": "token control or exit risk is high for USDC: an upgradeable proxy; upgrades go through a single key (EOA), with no delay; counted as a pass under the USDC exception (see notes)" },
    { "id": "treasury_context", "result": "pass", "method": "heuristic", "summary": "0x464c...e18c is Aave Protocol / Aave DAO's treasury (collector, TCS-6 registry); TCS-6 53/100, provisional, coverage 100%, as of 2026-11-29T19:16:41Z. Context only: does not change the verdict" }
  ],
  "signature": { "scheme": "agent-trust-signature/1", "alg": "Ed25519", "key_id": "agent-trust-4d357cb7360fbd36", "payload_hash": "sha256:dfbd3668...cb9f", "value": "..." },
  "verified": { "schema": "pocket-agentic-envelope/2", "method": { "id": "agent-trust-action-preflight", "version": "1.10.0" },
                "assessment": { "decision": "pass" },
                "recommended_action": { "code": "no_action", "text": "No check failed or warned. Apply your own policy before acting.", "authorizes_execution": false } }
}
```

How to read it:
- `verdict` follows one rule: `fail` if a definitive check fails (simulation reverts, intent mismatch, sanctioned
  counterparty, outside the mandate); `warn` if a heuristic check fails or any check warns; `unknown` if a check could
  not answer (never counted as a pass); otherwise `pass`.
- The verdict is an assessment, not an authorization. The wallet or policy engine decides.

**Check the signature yourself.** Drop `signature` and `verified`, then canonicalize the rest as JSON with keys
sorted at every level and no whitespace. SHA-256 of those bytes must equal `payload_hash`, and the Ed25519 signature
must verify over the same bytes with the key published in
[`agent-trust/signing-keys.json`](../agent-trust/signing-keys.json). The MCP tool `verify_action_signature` does this
offline for free.

The portal lists `/v1/action-preflight` for agent-trust (checked 2026-12-13).

## 4. Recipes

The [workflow pack](workflows/README.md) chains the services for seven jobs: protocol due diligence, agent
counterparty preflight, market risk brief, issuer diligence, treasury monitoring, federal supplier screening and
grid and energy exposure. Each step lists the call and
when to stop, so an agent pays only for what it needs. The MCP server wraps the non-sealed steps as tools.

## 5. Error catalogue

Every error is `{"error": {"code", "message", "request_id", "retryable"}}` with a 4xx or 5xx status. The status
codes do not change between releases, because gateway health checks match them. **Retry only when `retryable` is
`true`.** It is true for 429, every 5xx, and the codes marked below. Bad input is never retryable: fix the request.

| HTTP | `code` | Meaning | Retry? |
|---|---|---|---|
| 400 / 422 | `invalid_input` | A field is missing or malformed; the message names it | no |
| 400 | `invalid_json` | The body is not JSON | no |
| 400 | `read_error` | The body could not be read | no |
| 413 | `payload_too_large` | The body is over the service's limit (1 MiB for agent-trust) | no |
| 400 | `unknown_entity` | Not in the registry; list ids with the service's `entities` route | no |
| 400 | `unknown_dossier` | `dossier_id` unknown or expired; call `/v1/dossier/plan` again | no |
| 400 | `unknown_vertical`, `unknown_series` | Not a series this pack covers | no |
| 400 | `out_of_range`, `out_of_scope`, `too_many_results`, `too_many_bundles`, `bad_since` | Outside a documented limit | no |
| 400 | `no_data` | Nothing stored for that input yet | later, by hand |
| 404 | `not_found` | No such route | no |
| 422 | `refused_target` | A lookup of a private or loopback address was refused | no |
| 422 | `domain_not_resolvable` | The domain does not resolve | no |
| 422 | `not_configured` | The backend lacks an optional data source (e.g. sanctions-check without its key); never a false clean result | no |
| 422 / 502 | `upstream_unavailable` | A source the service reads did not answer | **yes** |
| 429 / 503 | `rate_limited`, `queue_full`, `unavailable`, `timeout`, `request_not_served`, `no_key` | Busy, or the worker is not online | **yes**, after `Retry-After` if given |
| 402 | (portal) | Payment required; the body holds the x402 terms | pay, then retry |

## 6. Limits

- Answers describe public data and their own gaps; nothing here is investment, legal or compliance advice.
- Freshness is in each answer (`verified.freshness`).
- Measured availability will be published from the outside probe once 30 days of data exist; there is no SLA before
  that.
