# Agent Trust and Compliance

A standalone [Pocket Network](https://pocket.network) service: five
endpoints an autonomous agent can call before it trusts a counterparty
domain or address — domain-registration trust, a live TLS certificate
check, a composite seller-trust score for a resource-server URL, a U.S.
government sanctions-list lookup, and EVM address reputation. Built for
Pocket's [Agentic Portal builder
contest](https://docs.pocket.network/services/) (announced 2026-09-18,
submissions due 2026-10-12).

Every check here is a real live protocol call or documented external API —
nothing is simulated, bundled as a static list, or fabricated. See
"Verification" below for exactly what was and wasn't independently
confirmed against a live endpoint during this build, and why.

## Origin and disclosure

New, standalone repository — not part of, and not dependent on, the
`alpha1` x402 API marketplace project. `alpha1` already exposes
`/v1/brand-verify`, `/v1/domain-trust`, `/v1/x402/seller-trust`,
`/v1/compliance/sanctions-check`, and `/v1/agent/reputation` as
x402-metered endpoints, some backed by paid third-party data providers
(the SEC/uprock-style integrations described in alpha1's own README). This
package covers the same conceptual ground for Pocket Network's Agentic
Portal marketplace, but is a from-scratch reimplementation deliberately
built against **free, keyless-where-possible, official or well-established
public data sources** rather than alpha1's paid providers, so it can be
staked and run by any Pocket supplier without alpha1's dependencies. No
code, credentials, or runtime is shared with alpha1. `lib/http.js` is the
same vendored request-handling shell used across this repo's other
packages, adapted from the `pocket-service-builder` toolkit's own
`templates/backends/node/server.js` reference skeleton.

## Endpoints and data sources

| Endpoint | Source | Requires a key? |
|---|---|---|
| `/v1/domain-trust` | [RDAP](https://rdap.org) (IETF-standard domain registration data, via a public bootstrap proxy) + live DNS (MX/SPF/DMARC/DNSSEC) | No |
| `/v1/brand-verify` | A live TLS handshake to the domain (Node's built-in `tls` module) + RDAP | No |
| `/v1/seller-trust` | Composite of the above two, for a resource-server URL | No |
| `/v1/sanctions-check` | [U.S. Consolidated Screening List](https://www.trade.gov/consolidated-screening-list) (International Trade Administration, `data.trade.gov`) — aggregates OFAC's SDN list and 10+ other U.S. restricted-party lists | **Yes** — free signup at https://developer.trade.gov |
| `/v1/reputation` | `eth`: the public [Blockscout](https://www.blockscout.com) explorer, falling back to Pocket Network's public RPC when it does not answer. `base`, `arbitrum`, `polygon`: Pocket Network's public RPC (`*.api.pocket.network`; their explorers' free APIs sit behind a bot check), plus [Sourcify](https://sourcify.dev) for verified contract source and the address's Ethereum ENS name (read on chain, accepted only when it resolves forward to the same address); returned with `coverage: "basic"`, `score_max_possible: 60` (1.3.0) | No |
| `/v1/ownership` (1.11.0) | [GLEIF](https://www.gleif.org/en/lei-data/gleif-api) LEI records and Level 2 relationship data (CC0 1.0): the legal entity, its direct and ultimate parents; their names screened on the Consolidated Screening List. See "Ownership" below | No (screening uses the `/v1/sanctions-check` key) |
| `/v1/preflight` (1.4.0) | Every check above that applies to one subject (`url`, `domain`, `address`, `name`), plus the [OFAC SDN list](https://ofac.treasury.gov/specially-designated-nationals-and-blocked-persons-list-sdn-human-readable-lists)'s sanctioned wallet addresses (downloaded once a day, exact match) and the lookalike findings of the brands the `brand-protection` service watches (its internal lookup, `BP_LOOKUP_URL`). One verdict; see "Preflight" below | Only the name check (same key as `/v1/sanctions-check`) |
| `/v1/code-trust` (1.13.0) | npm's public registry and download counts, GitHub's REST API and [Advisory Database](https://github.com/advisories) (CC BY 4.0). See "Code trust" below | No; `GITHUB_TOKEN` raises GitHub's limit from 60 to 5,000 requests an hour |
| `hosting` on `/v1/domain-trust` and `/v1/seller-trust` (1.13.0) | [IPinfo Lite](https://ipinfo.io): the network and country of the site's address. Never scored. CC BY-SA 4.0: **IP address data is powered by [IPinfo](https://ipinfo.io)** | `IPINFO_TOKEN` (free); without it the field says `not_configured` |

## Code trust (`POST /v1/code-trust`, 1.13.0)

`{"package": "express"}`, `{"repo": "owner/name"}`, or both, with an optional exact `version`. With only a package,
the repository it names is checked too. Same check format and verdict rule as preflight.

| Check | Result |
|---|---|
| `package_exists` | fail if npm has no such package or version, or npm removed it for security |
| `package_advisories` | fail on a malware report; warn on a high or critical vulnerability |
| `package_age` | warn if the package is under 30 days old or the version under 3 |
| `package_install_scripts` | warn if installing it runs its own code (many honest packages do) |
| `package_deprecated`, `package_downloads` | warn if deprecated, or under 100 downloads a week |
| `package_provenance` | pass if npm lists a build provenance statement (its signature is not verified here) |
| `package_repo_link` | warn if the package names a different repository from `repo`, or none |
| `repo_exists`, `repo_status`, `repo_age`, `repo_activity` | fail if missing or disabled; warn if moved, archived, a fork, under 30 days old, or no push in 2 years |

`reasons` lists the most serious first (1.13.1), so a malware report leads, ahead of a warning about a new package.

Nothing is downloaded, installed or run, no source code is read, and dependencies are not checked: a pass is not a
security audit. Maintainers' names and e-mail addresses are never returned. An answer with an unanswered check is not
cached. Terms checked 2026-12-25: GitHub's API terms bar selling users' personal information and going around rate
limits, so use one token.

## Preflight (`POST /v1/preflight`, 1.4.0)

One call runs every check that applies to one counterparty and returns one verdict.

| Check | Runs when | Source | Method |
|---|---|---|---|
| `domain_registration` | `domain` or `url` | RDAP of the registered name (a subdomain is looked up as the name above it) | definitive (heuristic for a warn) |
| `dns_posture` | `domain` or `url` | DNS: a domain that receives mail without SPF or DMARC is a warn | heuristic |
| `tls_certificate` | `domain` or `url` | Live TLS handshake: expired, wrong name or untrusted issuer is a fail | definitive |
| `brand_impersonation` | `domain` or `url` | brand-protection's stored findings: a high-risk lookalike is a fail, medium a warn; a domain outside the watch list is `not_available` | heuristic |
| `seller_trust` | `url` | The `/v1/seller-trust` composite | heuristic |
| `sanctions_name` | `name` | Consolidated Screening List: an exact name match is a fail, a similar name a warn | definitive / heuristic |
| `sanctions_address` | `address` | OFAC SDN digital currency addresses, exact match (EVM addresses ignore case). Unlisted is a pass for that list only: no wallet clustering | definitive |
| `address_reputation` | EVM `address` (`chain` defaults to `eth`) | The `/v1/reputation` check: a scam flag is a fail, little or no history a warn | heuristic |
| `payment_quote` (1.12.0) | `payment` | One unpaid request to `url`: does it answer with a readable x402 payment request | heuristic |
| `payment_terms` (1.12.0) | `payment` | The quote against the wallet, network, asset and top price you expect | definitive |
| `payment_payee_sanctions` (1.12.0) | `payment` | Every wallet the quote would pay, on the OFAC SDN list | definitive |
| `payment_payee_reputation` (1.12.0) | `payment` | Those wallets' on-chain history (Ethereum, Base, Arbitrum, Polygon) | heuristic |

Each check answers `pass`, `warn`, `fail`, `unknown` or `not_available`, with its `method`, a `summary`, an
`evidence_hash` and `changed_at`. Verdict: `fail` if a definitive check fails; `warn` if a heuristic check
fails or any check warns; `unknown` if any check could not answer (unknown never counts as a pass);
otherwise `pass`. `not_available` checks are left out. All checks run in parallel under an 8 s budget
(`PREFLIGHT_BUDGET_MS`). With `since`, only checks whose result changed after that time come back
(tracked in memory, so after a restart every check counts as changed once). If no check can answer, the
route returns 422.

Environment: `BP_LOOKUP_URL` (for example `http://brand-protection-backend:8091`; unset, the brand check is
`not_available`), `OFAC_SDN_URL` (default `https://www.treasury.gov/ofac/downloads/sdn.xml`, about 30 MB,
loaded at start and refreshed every 24 h; the last good copy is kept if a refresh fails).

1.4.0 also fixes RDAP for subdomains on every route: rdap.org answers 400 or 404 for `app.example.com`, so the
lookup now walks up (at most two labels) to the registered name and says so in `looked_up_as`.

1.5.0: a domain with no address records in DNS is an answer, not an outage. `/v1/domain-trust` still runs its
registry and DNS checks and returns `resolves: false` (plus `checked`, the checks it ran); `/v1/seller-trust` and
`/v1/brand-verify` need a server, so they return 422 `domain_not_resolvable` instead of `upstream_unavailable`.

1.6.0: a registry with no RDAP service is unknown, not unregistered. rdap.org answers 404 both for a name that
isn't registered and for a TLD whose registry publishes no RDAP (for example `.co`), so `theblock.co` and
`blockworks.co` read as "not registered" and failed `/v1/preflight`. The lookup now checks IANA's RDAP bootstrap
(`https://data.iana.org/rdap/dns.json`, cached a day): for an uncovered TLD, `registration` is
`{registered: null, rdap_available: false, reason}`, `/v1/domain-trust` returns `trust_score: null`,
`/v1/seller-trust` scores the certificate alone (`score_basis: "certificate_only"`), and the preflight
`domain_registration` check is `unknown` (so the verdict is `unknown`, never a pass). A 404 for a covered TLD is
still "not registered".

## Payment check (`payment` on `/v1/preflight`, 1.12.0)

Is this seller safe to pay right now? Send the paid endpoint as `url`, with `payment: true` or the terms you expect:

```json
{"url": "https://seller.example/v1/data",
 "payment": {"method": "POST", "expected_pay_to": "0x…", "network": "eip155:8453",
             "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "max_amount": "10000"}}
```

The service sends that endpoint one request without paying (GET by default; POST sends `{}`), and reads the x402
payment request it answers with (v2 `PAYMENT-REQUIRED` header or v1 body). It never pays or signs anything.

- **Terms:** `pass` if every payment option matches, `warn` if only some do (`matching_options` lists them), `fail` if
  none does. With no terms given the check is `not_available`. `max_amount` is in the asset's smallest unit.
- **Payees:** a wallet on the OFAC SDN list is a `fail`. A payee that can't be screened (not an address, or more than
  10 of them) is `unknown`, never a pass.
- **History:** a wallet that only receives x402 payments sends no transactions of its own, so a thin history is shown
  but not counted. A scam flag still fails.
- **Other answers:** no payment asked for is `not_available`; a redirect, 4xx or no answer is `unknown`; 5xx or an
  unreadable 402 is `warn`.

Limits: https on the default port only, redirects not followed, 5 s, 256 KB. The connection goes to the address that
passed the SSRF guard. Seller text is repeated only where it fits a strict pattern; descriptions never are. The answer
is never cached. It describes one moment: a seller can quote other terms on the next request, so compare the quote you
are about to pay. `response_ms` is one sample, not an uptime or speed measurement. Nothing here says whether the
seller delivers what was paid for.

No marketplace catalog is used: Coinbase's developer terms (section 9, read 2026-12-23) forbid sharing data obtained
through its APIs with third parties without written permission.

## Ownership (`POST /v1/ownership`, 1.11.0)

Who a company is and who owns it, from GLEIF, the global LEI system's public data (CC0 1.0, no key).

Give `lei` (ISO 17442, check digits verified), or `name`, the exact legal name, with an optional `country` (ISO 3166
alpha-2). A name resolves only when exactly one active entity has exactly that legal name (case, accents and
punctuation ignored); GLEIF's own name filter also matches near names, so the exact comparison is ours. Otherwise the
answer is `resolved: false` with `status` `ambiguous` or `not_found` and up to 10 `candidates`: call again with the
`lei` you mean. No guess is ever made.

For a resolved entity:

| Field | From GLEIF |
|---|---|
| `entity` | Legal name, jurisdiction, legal address, registration authority and number (`registered_at`, `registered_as`), `entity_status`, LEI `registration` (status, next renewal, corroboration) |
| `direct_parent`, `ultimate_parent` | `reported` (the parent's record and the relationship), `exception` (the reason the entity gives for naming none: `NATURAL_PERSONS`, `NON_CONSOLIDATING`, `NO_KNOWN_PERSON`, `NON_PUBLIC`, `NO_LEI`, ...) or `not_reported` |
| `children` | How many entities name it as their direct and ultimate parent |

Three checks, with a verdict by the `/v1/preflight` rule:

| Check | Method | Result |
|---|---|---|
| `legal_entity` | definitive | fail if the entity is inactive or its LEI annulled; warn if the LEI lapsed, retired, merged or is otherwise not issued (with the successor LEI when GLEIF gives one) |
| `ownership` | heuristic | warn if an owner is withheld (`NON_PUBLIC` and the other non-disclosure reasons), nothing is reported, or a parent or the relationship is no longer active; a top entity with no controlling owner passes |
| `sanctions_owner` | definitive / heuristic | The entity's and each distinct parent's legal name on the U.S. Consolidated Screening List: an exact match fails, a similar name warns; `not_available` without `TRADE_GOV_SUBSCRIPTION_KEY` |

`/v1/preflight` takes `lei` as a subject too and runs the same three checks; an LEI that GLEIF does not know is a
definitive fail there (a 404 on `/v1/ownership`). GLEIF parents are the accounting-consolidation parents the entity
reports, not beneficial owners, and GLEIF never names people. Answers are cached 6 hours (GLEIF publishes three times
a day); `source.content_hash` is the sha256 of every record the lookup read. OpenSanctions ownership data is not
used: its licence (CC BY-NC) does not allow this service's use without a paid licence.

**History (1.11.1).** With `PMIC_HUB_URL` and `PMIC_API_TOKEN` set, each resolved answer is also sent to the PMIC hub's
entity snapshot history (`POST /v1/snapshots/record`, kind `ownership`). The hub stores a new row only when the answer
changed (fetch time, cache state and GLEIF's publication time are left out), so a new parent, status or screening
result is on record with when it was first seen; read it back with the hub's `POST /v1/history`. Only entities in the
hub's registry are kept; other LEIs are refused there and ignored here. It never delays or changes the answer.

1.11.0 also moves every answer's `verified` block to `pocket-agentic-envelope/3`: each evidence item says what kind of
authority published it, and `findings` lists the headline (citing every source read) and each check that did not
pass (fail high, warn medium, unknown low materiality, citing the source that check read).

## Action preflight (`POST /v1/action-preflight`, 1.8.0; USDC exception 1.8.1; mandate 1.9.0; on-chain mandate and treasury context 1.10.0)

Check a transaction an agent is about to sign, against what the agent says it is doing. One call:

1. **Decode** the call: native send, ERC-20 `transfer` / `transferFrom` / `approve` / `increaseAllowance`, EIP-2612
   `permit`, `setApprovalForAll`, or an unrecognized contract call (judged by its simulated effects only).
2. **Simulate** it with `eth_simulateV1` on Pocket's own RPC for the chain (`eth`, `base`, `arbitrum`, `polygon`),
   latest block, transfer tracing on: does it revert, which assets leave or reach `from`, which approvals it grants.
3. **Compare** the optional `intent` (`action`: `native_transfer`, `transfer`, `approve`, `call`; `token`,
   `recipient`, `spender`, `amount`, `contract`) with the decoded call **and** with what the simulation moved. An
   outflow or approval the intent does not cover fails.
4. **Screen** every counterparty (target, recipient, spender, owner, and up to 5 simulated outflow recipients)
   against the OFAC SDN list (exact address), the main counterparty's on-chain reputation, the token's control and
   exit risk (pmic-crypto-signals `/v1/token-risk`, when `TOKEN_RISK_URL` is set) and the seller `url` if given (the
   `/v1/preflight` domain checks, prefixed `seller_`).
5. One **verdict** with the `/v1/preflight` rule, and a **signature**.

**USDC exception (1.8.1, owner decision 2026-11-30).** Circle's USDC is upgradeable and freezable through a single
admin key with no delay, so its token risk is high and every USDC action would otherwise come back `warn`. For
USDC only, matched by Circle's native contract address per chain (eth `0xa0b8…eb48`, base `0x8335…2913`, arbitrum
`0xaf88…5831`, polygon `0x3c49…3359`), a high or elevated token risk is still shown in full but counts as a pass.
Every answer that uses it says so: the `token_risk` summary, `token_risk.data.exception` (`usdc-exception/1`, with
the result it would otherwise have had), a top-level `notes` entry and an added `verified.limitations` line. Any
other token, the same address on another chain, and every other check (sanctions, intent, simulation) are unchanged.

```json
{"chain": "eth", "from": "0x…signer", "to": "0xa0b8…eb48", "data": "0xa9059cbb…",
 "intent": {"action": "transfer", "token": "0xa0b8…eb48", "recipient": "0x…bob", "amount": "1000000"}}
```

**Mandate (1.9.0).** Add an optional `mandate`: what the agent is allowed to do. The answer gets a `mandate`
object (`status` inside / outside / not_evaluated, `rules[]` one per rule, `violations[]` with the ERC-8196 error
name, `mandate_hash`) and a `mandate` check; outside is a definitive fail. Field names follow
[ERC-8196](https://eips.ethereum.org/EIPS/eip-8196) (Final, CC0), camelCase or snake_case:

| Field | Rule |
|---|---|
| `validAfter`, `validUntil` (unix s) | valid now (`PolicyExpired` after) |
| `agentAddress` | equals `from` |
| `allowedActions` | `native_transfer`, `transfer` (ERC-20 or native), `transfer_from`, `approve`, `set_approval_for_all`, `call` |
| `allowedContracts`, `blockedContracts` | target allowed; target, recipient and spender not blocked |
| `maxValuePerTx` (wei) | native value sent or simulated (`ValueExceedsLimit`) |
| `chains`, `allowed_methods` (selectors) | extensions |
| `allowed_tokens`, `allowed_recipients` | extensions; also checked on every simulated outflow and approval, so a hidden drain is caught |
| `max_token_amount` `{token: base units}` | extension; per transaction, also caps approval size |
| `allow_unlimited_approval` | extension; without it an unlimited approval is outside |
| `maxValuePerDay`, `minVerificationScore` | accepted, reported `not_evaluated` (need spend history / an ERC-8126 score) |

**Read on chain (1.10.0).** Name the contracts and the answer reads them on the transaction's chain through Pocket
RPC: `policy_wallet` + `policy_id` (bytes32) reads the ERC-8196 `getPolicy` (active, agent, `maxValuePerTx`,
`validUntil`; the chain's values win), and `erc8126_registry` + `agent_id` + `min_verification_score` reads the
ERC-8126 `getLatestRiskScore` (0 = lowest risk). `max_value_per_day` is checked against a `spent_last_24h` the caller
declares, and the rule says it was declared, not verified. A read that fails is `not_evaluated`, never inside.

**Treasury context (1.10.0).** When the target, recipient, spender or a simulated outflow is a DAO treasury in the
TCS-6 registry (103 addresses on eth, base, arbitrum and polygon, `lib/treasuries.json`, rebuilt with
`node tools/build-treasuries.js`), a `treasury_context` check names it and carries its TCS-6 score, status and
coverage. Context only: it never changes the verdict. Upstream services' own `verified` blocks (token risk, TCS-6)
are returned unchanged under `components`.

Absent or empty lists do not restrict. The mandate is **checked, not enforced**: the wallet or a policy contract
enforces it, and every answer with a mandate says so in `notes` and `verified.limitations`.

```json
"mandate": {"policyId": "0xab…", "agentAddress": "0x…signer", "allowedActions": ["transfer"],
            "allowedContracts": ["0xa0b8…eb48"], "allowed_recipients": ["0x…bob"],
            "max_token_amount": {"0xa0b8…eb48": "10000000"}, "validUntil": 1798675200}
```

**Signed.** Every answer carries `signature` (`agent-trust-signature/1`): Ed25519 over the canonical JSON (keys
sorted at every level, no whitespace) of the response without `signature` and `verified`, with `payload_hash`,
`key_id` and `public_key_hex`. `GET /v1/signing-key` returns the public key; both networks' public keys are also
published in [`signing-keys.json`](signing-keys.json) (MainNet `agent-trust-c071c8caf370ca56`, Beta
`agent-trust-4d357cb7360fbd36`), so check that `signature.key_id` matches it. The key is created on first start in
the service's data volume (`AT_SIGNING_KEY_FILE`, mode 600) and never leaves it. To verify offline: drop
`signature` and `verified`, canonicalize, compare SHA-256 with `payload_hash`, check the signature.

**Limits.** An assessment, never an authorization: a wallet or policy engine decides whether to sign. The simulation
runs on the latest block; state can change before the transaction lands, and a clean simulation does not guarantee
safety. Sanctions screening is exact-address, with no wallet clustering.

## Operator setup: the sanctions-check API key

`/v1/sanctions-check` requires `TRADE_GOV_SUBSCRIPTION_KEY` in the
backend's environment. Without it, the endpoint returns
`422 {"error":{"code":"not_configured", ...}}` rather than a false "clean"
result — a missing key is a configuration error, never silently treated as
"nothing found." Get a free key at https://developer.trade.gov (standard
government-API developer signup, no cost) before staking this service.

`IPINFO_TOKEN` and `GITHUB_TOKEN` are optional. `ops/psm/settings.json` declares both for Pocket Service Manager
(copy it to the package's `deploy/settings.json`, and list `../settings.env` under `env_file` in the compose file with
`required: false`), so the owner sets them in Services, Settings and they stay on the server.

## SSRF guard

`/v1/domain-trust`, `/v1/brand-verify`, `/v1/seller-trust` and `/v1/preflight` make live
outbound DNS and TLS connections (and, with `payment`, one HTTPS request) to whatever domain the caller names.
Before connecting, `lib/checks.js`'s `resolveSafely()` resolves the domain
and refuses to proceed if any resolved address is private, loopback,
link-local, or otherwise non-public (RFC 1918, RFC 3927, `::1`, ULA, etc.),
returning `422 {"error":{"code":"refused_target", ...}}`. This stops the
service from being used to probe the supplier's own internal
infrastructure via a crafted domain.

## Verification

**Independently confirmed live during this build**, via a browser (the
build sandbox's own outbound network is restricted and could not reach
most of these directly): the RDAP response shape at `rdap.org` (tested
against `pocket.network` itself), the `data.trade.gov` Consolidated
Screening List endpoint's existence and its Azure-API-Management-style auth
error format (`401` with `{"statusCode":401,"message":"...subscription
key..."}`, confirming the header-based auth mechanism this backend uses),
and the Blockscout v2 API's exact response shape (`/api/v2/addresses/{addr}`
and `.../counters`) against a real address on four chains (`eth`, `base`,
`arbitrum`, `polygon`). Node's own `tls.getPeerCertificate()` and
`dns.promises` APIs were sanity-checked against a reachable host from
within the sandbox and behave exactly as documented (both are long-stable
core Node APIs, not third-party schemas).

**Not independently confirmed**, and flagged rather than guessed: the
exact JSON field names inside a real, *authenticated*
`data.trade.gov/consolidated_screening_list/v1/search` response (`results[]`
item shape — `name`, `type`, `programs`, `source`, etc. in `lib/checks.js`'s
`screeningSearch()`) could not be tested, because obtaining a real API key
requires an account signup this build could not perform, and OFAC's own
bulk SDN export (`sanctionslistservice.ofac.treas.gov/entities`) turned out
to be a 112MB "historic/preview" export explicitly marked "not considered
an official OFAC sanctions list" — not the right source for this endpoint,
and correctly avoided rather than used anyway. **Before relying on
`/v1/sanctions-check` in production, get a real key and run one query
against a name from a public sanctions-list news story to confirm the
response actually parses as expected**; the code degrades gracefully
(reports `total`/`match_count` from whatever shape comes back, falls back
to an empty match list rather than crashing) if a field name is off, but a
silent false-negative on this specific endpoint is a compliance risk worth
one real check.

## Testing

```
node -r ./test/stub-network.js test/smoke.js    # in-process smoke test, no network needed
node -r ./test/stub-network.js server.js        # run the server against canned fixtures
npm start                                       # POCKET_NETWORK n/a here; needs real network + (for sanctions-check) a real key
```

## Deploying

See `../docs/registration-runbook.md` — service id `agent-trust`,
confirmed conflict-free against both Pocket networks' live catalogs on
2026-09-19. Because this backend needs broad outbound access (any domain a
caller names, plus `rdap.org`, `data.trade.gov`, `www.treasury.gov` (the OFAC SDN list), `eth.blockscout.com`, `sourcify.dev`,
`registry.npmjs.org`, `api.npmjs.org`, `api.github.com`, `api.ipinfo.io`, and the
`*.api.pocket.network` RPC hosts)
rather than a fixed allowlist, review your hosting environment's egress
policy before staking.
