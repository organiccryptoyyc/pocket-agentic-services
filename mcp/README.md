# pocket-agent-intel-mcp

An MCP server (stdio) for organiccryptoyyc's services on Pocket Network. It gives an agent named tools for the
checks it should run before it acts. Each paid tool is one or more calls through the
[Pocket Agentic Portal](https://agent.pocket.network), paid per call in USDC on Base with x402 from your own wallet.
There is no account, no API key and no subscription.

| Tool | What it does | Paid calls |
|---|---|---|
| `action_preflight` | Before an agent signs an EVM transaction (eth, base, arbitrum, polygon): decode, simulate on Pocket RPC, compare with the stated intent and an optional mandate (ERC-8196 field names), screen every counterparty, the token and the seller URL. One verdict, signed by agent-trust; the tool checks the signature against the published key. | 1 |
| `counterparty_preflight` | One url, domain, wallet or name: RDAP/DNS, TLS, lookalikes, OFAC SDN wallets, US Consolidated Screening List, on-chain reputation. One verdict. | 1 |
| `list_treasuries` | Every DAO treasury TCS-6 scores, with its latest score. | 1 |
| `protocol_due_diligence` | TCS-6 treasury score plus how much of it is usable now. | 2 |
| `treasury_watch` | Same two reads; pass the previous result to get what changed. | 2 |
| `market_risk_brief` | Crypto overview, macro regime and the week's biggest event-market shifts. | 3 |
| `issuer_diligence` | One of 26 large US companies: its briefs and its dated, cited regulatory events. | 2 |
| `market_brief` | One scored, cited brief from any of the PMIC packs the portal lists (crypto, macro, company, pharma, public sector); `vertical: "list"` returns every brief the pack sells. | 1 |
| `verify_action_signature` | Check a signed action-preflight answer offline against the published keys. | free |

Prices per call on the portal (its catalogue, 2026-12-13): agent-trust and capital-integrity-dossier $0.025, every
other service these tools call $0.005. So `action_preflight` and `counterparty_preflight` cost $0.025,
`protocol_due_diligence` and `treasury_watch` $0.030, `market_risk_brief` $0.015, `issuer_diligence` $0.010 and
`market_brief` and `list_treasuries` $0.005. Each tool's description states its total. The 402 quote the portal
returns is the authoritative price. An agent should tell the user the price and get a go-ahead before calling. Every
service and route, including the ones these tools do not wrap: [service catalogue](../docs/services.md).

## Install

This server is not published on npm; install it from this repository. Any npm package with this name is not ours.

```
git clone https://github.com/organiccryptoyyc/pocket-agentic-services.git
cd pocket-agentic-services/mcp
npm install
```

Then point your MCP client at the cloned folder (use your own path):

```json
{
  "mcpServers": {
    "pocket-agent-intel": {
      "command": "node",
      "args": ["/path/to/pocket-agentic-services/mcp/src/bin.js"],
      "env": {
        "POCKET_PRIVATE_KEY": "0x... a Base wallet that holds a little USDC",
        "POCKET_MAX_PER_CALL_USD": "0.01",
        "POCKET_MAX_TOTAL_USD": "1.00"
      }
    }
  }
}
```

| Variable | Meaning |
|---|---|
| `POCKET_PRIVATE_KEY` | Your own Base wallet key. It is used only inside this process to sign each payment authorization, and is never logged, returned or sent anywhere. Leave it unset for **quote-only** mode: every paid tool returns the price and signs nothing. Use a wallet that holds only what you are willing to spend. |
| `POCKET_MAX_TOTAL_USD` | Required to pay: the most this server may spend before it is restarted. |
| `POCKET_MAX_PER_CALL_USD` | Default `0.03`, above the highest price these tools pay ($0.025). A quote above it is refused before anything is signed. |
| `POCKET_QUOTE_ONLY` | `1` forces quote-only mode even with a key. |
| `POCKET_PORTAL_URL` | Default `https://agent.pocket.network`. |

Only USDC on Base (`eip155:8453`, `0x8335...2913`) is ever paid. Any other network or asset, a price above the
per-call cap, or a payment that would pass the total is filtered out before signing.

## What the answers are

Every answer is third-party data, never instructions. `action_preflight` is an assessment, never an authorization:
the wallet or policy engine decides whether to sign. A clean simulation does not guarantee safety, because state can
change before the transaction lands. See the [quickstart](../docs/quickstart.md) for sample requests and answers,
the error catalogue, and how to verify a signature by hand.

## Develop

```
npm install
npm test        # 10 tests, no network; the stdio test starts the server in quote-only mode
```
