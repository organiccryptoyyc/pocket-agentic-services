# Pocket Confidential (queue)

The Pocket side of the confidential decision layer. Customers and agents call this API through Pocket
Network (service ID `pocket-confidential`); the work runs in a PROOF Liskov job on Acurast that holds the
only decryption key. This server never sees plaintext input.

**Calling it from an agent? Start with [`docs/AGENT-GUIDE.md`](docs/AGENT-GUIDE.md)**: the input for each job, a full
submit example, a runnable client ([`examples/client.mjs`](examples/client.mjs)) and how to check the answer.

Status: live on Pocket MainNet and Beta TestNet (queue 0.12.0). All ten services below are released.

## Flow (protocol `pocket-confidential/0.1`)

1. `GET /v1/key` (or `POST`, since 0.12.0): the job's signed key announcement. Check the Ed25519 signature over the canonical
   (sorted-key) JSON of `announcement` with `job_ed25519_public_key`, and check `artifact_digest` and
   `policy_digest` against the published Liskov policy for application `app-de6e28366b387125fe2d51512a0d2b32`.
2. Seal the input to `encryption_public_key`: ephemeral X25519, HKDF-SHA256, AES-256-GCM. Add
   `input_commitment` = sha256(canonical(input) + salt). Keep the salt.
3. `POST /v1/submit {request}` returns `202 queued`. Since 0.12.0 an optional `wait` (0-25 seconds) holds the call
   open and returns the answer itself when it is ready in time.
4. `POST /v1/result {request_id}` until `status` is `done`. Verify the result: signed by the same job key,
   `evidence.input_commitment` equals yours, `evidence.output_hash` = sha256(canonical(result)).

Reference client: [`examples/client.mjs`](examples/client.mjs) (Node.js 20+, no packages). The worker's source is in a
private repository.

## Services

| `service` | Version | What it returns |
|---|---|---|
| `treasury-stress` | 0.2.0 | Mild and severe 30-day shocks against the customer's liquidity floor and limits, plus a `current` scenario: the mild set scaled by today's conditions from public Pocket signals (PMIC macro-regime and credit-stress; PMIC crypto-liquidity, stablecoin-supply and crypto-prices). Ranges, not exact figures, by default. |
| `covenant-monitor` | 0.2.0 | A watch on the same engine (Service 2). Nothing but `within_limits` while every limit holds; when one is crossed, only which limit, by how much (a band unless `exact`) and the weak public signals that drove it. Never positions, ids, amounts or the floor. 0.2.0: with `wallets` + `reserve_usd` instead of positions, every check reads the wallets' stablecoin balances on chain. |
| `counterparty-screen` | 0.2.0 | Service 3: screens names, wallets and domains against public U.S. screening lists inside the job; the answer is sealed to the customer's `reply_key`, so the queue sees neither the items nor the result. 0.2.0 (v2.1 A4) adds lookalike domains and, only when asked, domain age and TLS checks. |
| `brand-prelaunch` | 0.1.0 | v2.1 A5: a sealed, not-yet-public name; the job lists the lookalike domains a phishing kit would use (Brand Protection's fuzzers) and any that collide with SDN-listed websites. Only with `live_checks.registration` does it look the first `max_checks` up over RDAP, which shows them (and so the name) to rdap.org and the registries; the answer says so. Sealed to `reply_key`. |
| `watchlist-screen` | 0.1.0 | v2.1 A3: a sealed watchlist (tickers, names or CIKs) matched inside the job against the public PMIC Company and Pharma per-company briefs; the briefs whose own label is unusual are marked "needs a look". Sealed to `reply_key`. |
| `private-treasury` | 0.1.0 | v2.1: the TCS-6 method (its scoring core, byte-identical) run inside the job on a treasury you will not publish, ranked against the public TCS-6 reports, plus an exit split (available now, own token, loan collateral, restricted, illiquid now, unresolved) priced with token-risk sale quotes. Sealed to `reply_key`; customer-reported basis, so the score is indicative, never `ready`. |
| `supplier-screen` | 0.1.0 | Plan Batch 3.3: a sealed supplier list (1-500, by UEI, CIK, ticker or name) matched inside the job against the public PMIC Supplier Intelligence scores in the reference bundle (`suppliers`: the federal suppliers among the companies PMIC Company and Pharma follow). Per supplier: score, band, decision, confidence and flags, and "needs a review" when the score is under `review_below` (default 60), the decision is warn or fail, or the score is not final. Others are listed as not covered, never guessed. MainNet only. Sealed to `reply_key`. |
| `evidence-chain` | 0.1.0 | Service 4: the job fetches up to 8 https sources from the processor's own network (robots.txt honoured, honest user-agent, no private addresses) and returns an evidence packet sealed to `reply_key`: per source the redirect chain, HTTP status, retrieval time, SHA-256 of the exact bytes, title, and which of your claims appear (200-character excerpts); per claim, which sources agree and which differ, never resolved. The target sites see the requests; Pocket sees only ciphertext. |
| `reserve-proof` | 0.1.0 | Demo 3: proves that stablecoins held in wallets the customer controls are at least `reserve_usd`, without showing the wallets or balances. Each wallet signs a message naming the verifier's challenge; the job reads the balances on chain itself and signs `covered`, `not_covered` or `not_checked` with the blocks it read. Signed, not sealed: the customer hands it to the verifier. |
| `payment-check` | 0.1.0 | Demo 4: one sealed call before paying a vendor: the vendor screened against the same lists as `counterparty-screen`, and the reserve checked after the payment (on chain from `wallets`, or on the `treasury-stress` engine from `positions`). Verdict `clear_to_pay`, `review` or `not_checked`. Sealed to `reply_key`. |

### Live signals

The queue fetches those five scored briefs from our own PMIC services on the internal network (cached 30
minutes) and attaches the same bundle to every batch of sealed requests, so the signals reveal nothing about a
customer. The job lists each signal it used in the evidence (`signals_used`: id, as-of date, fetch time and the
brief's sha256). If fewer than two signals are fresh, the `current` scenario is left out and a gap says so.
Dossier exit liquidity and TCS-6 peer data would need the customer's tokens or entity, so `treasury-stress` does
not use them; `private-treasury` gets them from a public reference bundle instead (below).
`GET /v1/health` shows how many signals were usable at the last fetch.

`treasury-stress` input: `positions[]` (1-500; `class`: stable, major, alt, lp, own_token; `amount_usd`;
`liquid`; optional `lockup_days`), `liquidity_floor_usd`, optional `horizon_days` (default 30), `limits`
(`min_stable_share`, `max_single_share`), `scenarios` (custom shocks, -1 to 1 per class) and
`disclosure` (`range`, the default, or `exact`).

### Private treasury check (sealed answer)

`private-treasury` input: `positions[]` (1-500; `class`: a TCS-6 asset class such as `fiat_stablecoin`,
`major_crypto`, `liquid_alt`, `lp_position`, `native_token`; `amount_usd`; optional `chain` + `address` (the
token contract), `flags` (TCS-6 haircut flags such as `lockup`, `thin_depth`), `correlation_group`,
`own_token`, `collateral`, `lockup_days`, `ref`), optional `obligations_usd` + `obligations_visibility`
(`adequate`, `partial` or `unknown`; none given = unknown, never zero), `cash_uses_12m_usd`,
`flows_12m` (`inflows_usd`, `uses_usd`, `repeatable`), `governance` (`multisig {threshold, signers}`,
`timelock`, `treasury_policy`, `transparent`), `reply_key` and `disclosure` (`range`, the default, or
`exact`). The queue builds one public reference bundle every 12 hours, the same for every customer: the public
TCS-6 reports (net realizable treasury, D1-D6 and overall scores) and token-risk sale quotes ($10k, $100k,
$1M) for the tokens the TCS-6 treasuries hold. The queue never asks any server about your tokens: the job
looks them up in that bundle, and a token outside it is `unresolved`, never guessed. The answer is sealed to
`reply_key`; ranges and quarters by default. Research analysis on the figures you supplied, not investment
advice.

### Counterparty screening (sealed answer)

`counterparty-screen` input: `items[]` (1-500; `type`: name, wallet or domain; `value`; optional `chain`,
`ref`), `reply_key` (a base64url X25519 public key you hold the private half of) and `match` (`standard`, the
default, or `broad`). The queue downloads the U.S. Consolidated Screening List (data.trade.gov) and the OFAC
SDN list (treasury.gov) every 12 hours, keeps only names, wallet addresses and websites, and gives the same
bundle to the job; `GET /v1/health` shows its date and fingerprint. The job matches your items inside itself
and encrypts the answer to `reply_key` (protocol `reply` envelope, AAD `reply|<request_id>`) before signing
it, so `POST /v1/result` returns `result.status: "sealed_for_customer"` and ciphertext only. Open it with
`open` in [`examples/client.mjs`](examples/client.mjs). The answer lists flagged items only (with the list
entry matched and why) and unflagged items as a count. Names match by their words (legal suffixes and word
order ignored); wallets and websites match exactly as OFAC lists them. Since 0.2.0, domains are also compared
for lookalikes (another ending, lookalike letters, one or two typos, the name plus a word such as "billing")
with your own domains (`own_domains`, up to 20) and with the SDN-listed websites, without any network call.
By default nothing is sent to any other server. With `live_checks: {domain_age: true, tls: true}` the job also
reads each domain's registration date over RDAP (rdap.org) and its TLS certificate (a connection to the
domain on port 443), at most 50 domains per request; those servers see the domain and the Acurast
processor's address, never you or the rest of your list, and the answer says so (`live_checks_disclosure`).
A domain registered under 90 days ago, with no RDAP record, or with an untrusted certificate is flagged. A
match is a lead for review, not a legal determination.

### Supplier scores for supplier-screen (since queue 0.10.0)

Plan Batch 3.3. On MainNet the queue adds a `suppliers` part to the public reference bundle every 12 hours: the
PMIC Supplier Intelligence score (`POST /v1/supplier/score` on `pmic-supplier-signals`, method
`pmic-supplier-score/1`) of every company PMIC Company and Pharma follow that is a U.S. federal supplier, one at a
time with a 4-second gap. Each row keeps the score, band, decision, confidence, coverage, up to 12 flags, the
record's UEI and the UEIs of other parent records of the same name, the SEC CIK, the windows and the answer's
evidence hash. Only companies the packs list are ever sent; nothing depends on a customer. The `supplier-screen`
job (released 2026-12-09) matches a buyer's sealed supplier list against it. Beta has no supplier pack, so a Beta bundle has no `suppliers` part.

Queue 0.11.0 (2026-12-14): lists `reserve-proof` and `payment-check` and documents covenant-monitor's wallet mode;
no change to the queue's behaviour (the services run in the job).

Queue 0.10.2: lists `supplier-screen` (worker policy v25, build `6953e09`) in the services the bare URL and the
OpenAPI describe; no change to the queue's behaviour.

Queue 0.10.1: a score that is not final (a public record set, such as the Department of Labor's OSHA API, did not
answer) is asked again every hour until the next full build, and the bundle is republished (same `built_at`, new
`sha256`, `suppliers.rechecked_at`) when a row changes. Meanwhile a full score from the last 3 days stands in for a
provisional or failed one, with its own `scored_at` and `carried_over: {newest_status, newest_score, newest_at}`;
a full score is never replaced by a provisional one, and nothing older than 3 days is kept.

### Watchlist screen (sealed answer)

`watchlist-screen` input: `items[]` (1-200; each a `ticker`, `name` or `cik`, optional `ref`), `reply_key` and
optional `verticals` (a subset of `filing-risk`, `insider-activity`, `public-attention`, `settlement-fails`,
`company-safety`, `clinical-pipeline`). The queue adds the per-company briefs of PMIC Company (14 large US
companies) and PMIC Pharma (its 3 drug makers) to the public reference bundle every 12 hours, the same for
every customer, and never asks about your names. The job matches by exact ticker, CIK or the same words in the
company name; names outside the coverage are listed as not covered, never guessed. A brief whose label is the
pack's own unusual label (for example insider activity "unusually active") marks the company "needs a look".
Recalls, FDA warning letters and federal enforcement are tracked market-wide, not per company, so they are not
in this screen. Not investment advice.

### Supplier screen (sealed answer)

`supplier-screen` input: `items` (1-500, each with at least one of `uei` (12-character SAM.gov UEI), `cik`,
`ticker` or `name`, plus an optional `ref` of up to 80 characters that comes back unchanged), `reply_key`, and
optional `review_below` (1-100, default 60). The job matches by UEI (including the record's other parent UEIs),
CIK, ticker or the same words in the company name against the `suppliers` part of the reference bundle, which the
queue builds every 12 hours (and rechecks hourly where a score is not final) from POST /v1/supplier/score of
`pmic-supplier-signals`. The bundle is the same for every customer, so the queue never learns your suppliers.
A supplier "needs a review" when its score is under `review_below`, its decision is warn or fail, or its score is
provisional; a full score the queue kept through a source outage is shown with its own `scored_at` and
`carried_over`. Suppliers outside the coverage are listed as not covered, never guessed. MainNet only (the Beta
queue has no `suppliers` part). A summary of public records for review; not a credit, legal or compliance
opinion.

### Pre-launch brand watch (sealed answer)

`brand-prelaunch` input: `name` (the label you will launch, 3-40 of a-z, 0-9 and hyphens), optional
`planned_tlds` (1-5 endings you intend to register, default `["com"]`), `reply_key`, optional
`live_checks: {registration: true}` and `max_checks` (1-60, default 40). Without live checks nothing leaves
the job: the answer lists the same name on the common endings and the lookalikes on your planned endings (added
words, lookalike letters, IDN homographs, typos), most likely first, plus any that are or look like a website
on the OFAC SDN list. With `registration` the job looks the first `max_checks` up over RDAP from the Acurast
processor's network: `registered` (with date and registrar), `no_record` (the registry's RDAP server says
not found: usually free), `not_checkable` (the ending's registry publishes no RDAP, for example `.io`, `.co`,
`.me`, `.us`: registration not known; the answer lists those endings) or `unknown`. Those lookups reveal the name to rdap.org and the registries, which see the
processor's address, not yours; the answer says so (`live_checks_disclosure`). No DNS resolver is used. A
registered lookalike is not proof of bad intent; this is a watch list, not a trademark opinion.

### Reserve proof (signed, shareable)

`reserve-proof` input: `wallets` (1-20, each `{chain, address, signature}`; chain one of ethereum, base, arbitrum,
optimism, polygon), `reserve_usd`, `challenge` (8-128 characters, one line, chosen by the verifier), `salt` (16-128
characters you keep), optional `label` (up to 80 characters, for example who the proof is for) and `disclosure`
(`threshold`, the default, or `band` to add the headroom band). Each wallet signs exactly this text (EIP-191
personal_sign), with its address in lower case:

```
pocket-confidential reserve-proof
I control <address>
challenge: <challenge>
```

A Safe or other contract wallet passes when its `isValidSignature` (EIP-1271) accepts the same message hash, checked
on chain. The job reads USDC, USDT/USDT0 and DAI of the wallets that proved control, at face value ($1), at the
latest block of each chain, through fixed Pocket Network public gateways the queue cannot change, and signs:
`covered` (at least `reserve_usd`), `not_covered` (every wallet proved control, every balance was read, and the
total is below), or `not_checked`. The result names the blocks read and a `wallets_commitment` (sha256 of the sorted
wallet list plus your salt), never the wallets, balances or total; revealing the list and salt to an auditor lets
them repeat every read. It is signed, not sealed: hand the `request_id` or the signed result to the verifier, who
checks the signature, their challenge and, on chain, the job key. Other tokens, native coins and protocol positions
are not counted, a depegged stablecoin still counts at $1, and control does not show what is owed against the funds.
Not an audit or a solvency opinion.

### Payment check (sealed answer)

`payment-check` input: `vendor` (at least one of `name`, `wallet`, `domain`; optional `chain`), `payment_usd`,
`reply_key`, the optional `counterparty-screen` settings (`match`, `own_domains`, `live_checks`), and one
affordability basis: `wallets` (as above, no signatures) + `reserve_usd` (the job reads the stablecoins on chain and
checks they still cover the reserve after the payment), or `positions` + `liquidity_floor_usd` (+ optional `limits`)
(the `treasury-stress` engine with the payment taken from liquid stablecoins first). The verdict is `review` when
the vendor screening flags anything, or when the reserve or floor would be crossed today or in a mild month after
paying; `not_checked` when the lists or the balances could not be read; otherwise `clear_to_pay`. It never says "do
not pay": a match is a lead for a person to review. Sealed to `reply_key`.


### Covenant monitor (watch)

`covenant-monitor` takes the `treasury-stress` input without `scenarios`, plus `watch` (one or more of
`current`, `mild`, `severe`; default `current`). Submit it once with `POST /v1/submit`. The queue keeps the
sealed request (it still cannot read it) and hands it back to the job each time the public signals refresh,
about every 30 minutes. `POST /v1/result` then returns `status: "watching"` and a `watch` object: number of
checks, last check time, `alert` (the first signed result that crossed a limit, kept even if the limit later
recovers) and `latest` (the newest signed check). Both verify like any result. The watch ends when the job key
it was sealed to changes (Liskov replaces the job every 6 hours, and on every release) or 24 hours
after submission: the status becomes `ended`; seal again to the current `GET /v1/key` to keep watching. Each
submit and each read is one paid relay; there is no subscription. If the signals are stale, a check says
`not_checked`, never `within_limits`.

Wallet mode (0.2.0): send `wallets` (1-20, `{chain, address}`, no signatures) and `reserve_usd` instead of
positions; each check reads the wallets' stablecoin balances on chain itself, so the watch follows what the treasury
actually holds. Below the reserve is `limit_crossed` with limit `reserve` and a band; a read that is incomplete and
does not show the reserve covered is `not_checked`. Nothing calls you: read `POST /v1/result`, and seal again to the
current key when the watch ends (the demo client in the worker repository does both).

## How to verify a result

The full offline procedure, with a `node:crypto`-only script, is in [`docs/VERIFY.md`](docs/VERIFY.md); the threat
model, data flow, keys and what is not claimed are in [`docs/SECURITY.md`](docs/SECURITY.md).

1. **Signature.** Check the Ed25519 signature over `{result, evidence}` with
   `evidence.job_ed25519_public_key`, and that `evidence.input_commitment` matches the request you sealed.
2. **The key on chain.** Without a Liskov account, run PROOF's public recipe
   (<https://docs.proof.computer/liskov/operate/verify-job-keys>, script
   `examples/liskov-v1/verify-job-key` in <https://github.com/proof-computer/docs>) with
   `evidence.acurast_origin`, `evidence.acurast_job_id`, `evidence.job_ed25519_public_key` and
   `evidence.artifact_digest`. It checks on the Acurast chain that this job published that key, that the job
   ran that artifact, and that the processor presented a Google-rooted attestation when it joined Acurast.
   Acurast deletes a job's records about an hour after the job ends, so use an archive node (the script's
   default, `wss://archive.mainnet.acurast.com`); it finds the blocks from the job id.
3. **The build.** `artifact_digest` names the exact attested build; the signed key announcement from
   `GET /v1/key` carries the same digest. A new build means a new key.

## Witness re-check (TCS-6, phase 1, Beta)

A second, independent read of the chain for TCS-6 treasury reports. TCS-6 posts its verified on-chain holdings
as public claims (entity, chain, holder, token, quantity, observed time) to the internal peer API. The Liskov
job then, on its own:

- draws the sample: per entity, the 3 largest claims by value and 3 at random from the rest;
- finds the block at each claim's observed time and reads the balance there (`eth_getBalance`, or
  `balanceOf` and `decimals()` by `eth_call`) from **keyless Pocket public gateways fixed in the job's code**,
  so neither the queue nor TCS-6 can choose the node;
- labels each read `match` (within 0.5% at that block), `match_in_window` (within 0.5% ten minutes before or
  twenty after), `differs` or `unavailable` (never a guessed value), and gives each entity a verdict;
- signs the witness (schema `pocket-confidential-witness/0.1`) with the job key; it commits to the whole claim
  set by `claims_sha256`.

Witness 0.3.0 (v2.1 A6) adds claims of kind `total_supply` (holder `null`): the job re-reads the token's
`totalSupply()`. Every 12 hours the queue itself asks Crypto Signals (internal Docker network) for its weekly
stablecoin supply (USDT, USDC, USDS, DAI, GHO, read at the first block of each Monday on Ethereum, Base,
Arbitrum and Polygon) and queues one task set per week; `GET /peer/witness/latest?source=pmic-crypto-signals`
(`-beta` on Beta) returns the newest signed result. Supplies the pack reads only at the latest block (Avalanche,
Optimism, Tron, Solana) have no fixed block to re-read and are not claims.

The queue accepts a witness only if it answers that task set, commits to exactly those claims and is signed by a
job key it holds a current announcement for. To check one yourself:

```
node tools/verify-witness.mjs witness.json --rpc ethereum=https://<your archive node>
```

It checks the signature, then repeats every read at the recorded block and requires the same block hash and the
same raw value. Then check the job key on chain as in step 2 above. A witness confirms that the sampled holdings
existed at those blocks; it does not confirm prices, control of the addresses, obligations or the score. The job
and the TCS-6 collector both read through Pocket gateways, so a gateway fault could affect both; `--rpc` with
your own node removes that.

## Limits and honesty

- The safe claim: a result is signed by the key that the attested Acurast processor published on chain for
  this job. The key is held by Acurast's processor app; it is **not hardware-attested**. The processor
  attestation covers the processor's account, not the job key.
- One key serves every job of the same release on the same processor. A new release is the rotation; nothing on
  chain revokes an old key.
- The policy digest is not on chain; today only Liskov can vouch for it.
- Confidentiality rests on the platform under its threat model; it is not an absolute guarantee.
- `treasury-stress`, `covenant-monitor` and `reserve-proof` results are signed, not encrypted: anyone holding a `request_id` can
  read the result for 24 hours, so keep it private (for `reserve-proof` that is how you share it). The other services
  seal their answer to your `reply_key`.
- Requests up to 128 KiB; at most 1,000 pending; results kept 24 hours.
- Analysis only: not a recommendation to buy, sell or move assets.

## Ports

- `:8080` public API (behind the RelayMiner).
- `:8090` job API (`/job/keys`, `/job/requests`, `/job/results`, `/job/witness`), bearer token, private Caddy
  route only.
- `:8091` peer API (`POST /peer/witness/tasks`, `GET /peer/witness/result?task_set_id=`,
  `GET /peer/witness/latest?source=`), internal Docker
  network only: no Caddy route, no host port. Task sets are kept 7 days; at most 20 open.

Tests: `node --test test/queue.test.js test/agent-docs.test.mjs`.
