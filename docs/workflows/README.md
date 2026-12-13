# Workflow pack: recipes that chain our Pocket services

Seven recipes for agent developers. Each step is one call through Pocket Network (the Agentic Portal or any
gateway) to the service ID shown, with the JSON body shown. Every response is a JSON object. Each step says
what to read from the answer and when to stop, so an agent pays only for the calls it needs.

Steps marked **sealed** go to `pocket-confidential`: the input is encrypted to the Liskov job's key on the
customer's side, Pocket only ever sees ciphertext, and the answer comes back signed (and, where shown, sealed
to the customer's `reply_key`). How to seal and verify: [pocket-confidential-queue](../../pocket-confidential-queue/README.md#flow-protocol-pocket-confidential01).
A sealed request is `POST /v1/submit {request}` then `POST /v1/result {request_id}` until `status` is `done`.

Ids used below: TCS-6 and Dossier take a registry `entity_id` (list them with
`POST /v1/tcs6/entities {}` or `POST /v1/dossier/entities {}`, e.g. `aave`, `compound`, `lido`);
PMIC Company covers 14 large US companies (`aapl`, `msft`, `nvda`, `amzn`, `wmt`, `jpm`, `bac`, `xom`, `pfe`,
`lly`, `jnj`, `unh`, `nflx`, `dis`). Nothing here is investment, legal or compliance advice.

---

## 1. Protocol due diligence

*Is this DAO's treasury strong, what is behind the number, and how would our own position fare?*

| Step | Service | Call | Read / decide |
|---|---|---|---|
| 1 | `treasury-capital-score` | `POST /v1/tcs6/score {"entity_id": "aave"}` | `score`, `status` (`ready`, `provisional`, `insufficient_data`), dimension scores and `gaps`. Stop here if the headline is enough. |
| 2 | `capital-integrity-dossier` | `POST /v1/dossier/availability {"entity_id": "aave"}` | One call: how much of the verified treasury could be used now, and why not the rest. |
| 3 | `capital-integrity-dossier` | `POST /v1/dossier/plan {"entity_id": "aave"}` | `dossier_id`, the sections available and `calls_required`, before you commit. |
| 4 | `capital-integrity-dossier` | `POST /v1/dossier/section {"dossier_id": "dos_…", "section": "obligations_register"}` | Only the sections step 1 or 2 raised: `holdings_map`, `authority_graph`, `obligations_register`, `exit_liquidity`, `reconciliation`, `unresolved_items`. |
| 5 | `pocket-confidential` **sealed** | `private-treasury` with your own positions | Your treasury run through the same TCS-6 method and ranked against the public reports, with an exit split. Sealed to your `reply_key`. |

Steps 1-4 describe what the public chain shows; step 5 is the part you would not publish.

## 2. Agent counterparty preflight

*Before an agent pays or trusts a seller: is the domain, certificate, wallet and name clean?*

| Step | Service | Call | Read / decide |
|---|---|---|---|
| 1 | `agent-trust` | `POST /v1/preflight {"url": "https://seller.example/api"}` (or `domain`, `address` + `chain`, `name`) | Every check that applies to that one item, with a verdict. |
| 2 | `brand-protection` | `POST /v1/brand/lookalikes {"domain": "yourbrand.com"}` | Lookalikes of *your* domain that exist now: is the seller's domain one of them? |
| 3 | `pocket-confidential` **sealed** | `counterparty-screen` with your whole vendor or payee list, `own_domains`, optional `live_checks` | Names, wallets and websites screened inside the job against the sanctions lists, plus lookalikes of your own domains. Only the flagged items come back, sealed to you. |

Use step 1 for one public counterparty; use step 3 when the list itself is confidential.

## 3. Market risk brief

*One compact view of crypto, macro and event-market conditions for an agent's daily check.*

| Step | Service | Call | Read / decide |
|---|---|---|---|
| 1 | `pmic-crypto-signals` | `POST /v1/overview {"horizon": "30d"}` | Every crypto brief at once: stablecoin supply, liquidity, futures positioning, prices, fees. |
| 2 | `pmic-macro-signals` | `POST /v1/brief {"vertical": "macro-regime", "horizon": "30d"}` | Then `credit-stress` or `rates` only if step 1 shows stress. |
| 3 | `prediction-market-intel` | `POST /v1/market-momentum {"window": "1w", "direction": "any", "limit": 10}` | The biggest consensus shifts in event markets over the week. |

Each brief cites its inputs; `POST /v1/explain {"series_id": "…"}` on the same service says why one series moved.

## 4. Issuer diligence

*What has this listed company filed and disclosed, and does a claim about it hold up?*

| Step | Service | Call | Read / decide |
|---|---|---|---|
| 1 | `pmic-company-signals` | `POST /v1/overview {"entity_id": "jpm", "horizon": "90d"}` | Every brief for one company: filing risk, insider activity, balance sheet, settlement fails and more. |
| 2 | `pmic-company-signals` | `POST /v1/evidence-packet {"entity_id": "jpm", "from": "2026-09-01"}` | Every dated, cited regulatory event in the window, newest first. |
| 3 | `pocket-confidential` **sealed** | `evidence-chain` with `sources` (up to 8 https URLs) and your `claims` | The job fetches each source itself and returns, per source, the exact bytes' SHA-256, status and which claims appear; agreement and disagreement are listed, never resolved. Sealed to you. |

For a whole watchlist rather than one company, use `watchlist-screen` (sealed) instead of step 1.

## 5. Treasury monitoring

*Keep watching a treasury's limits without publishing them.*

| Step | Service | Call | Read / decide |
|---|---|---|---|
| 1 | `treasury-capital-score` | `POST /v1/tcs6/score {"entity_id": "…"}` | Re-call on your own schedule; compare `score` and `status` with your last answer. |
| 2 | `capital-integrity-dossier` | `POST /v1/dossier/availability {"entity_id": "…"}` | Whether usable capital moved. |
| 3 | `pocket-confidential` **sealed** | `covenant-monitor` with your positions, `liquidity_floor_usd`, `limits` and `watch` | Submitted once; the job re-checks it each time the public signals refresh and keeps the first signed alert that crossed a limit. `POST /v1/result` shows `watching` with `alert` and `latest`. The watch ends when the job's key changes, so re-submit after that. |

## 6. Federal supplier screening

*Before awarding or renewing a contract: who is this supplier, is it on a list, and how risky is it?*

`pmic-supplier-signals` is live on MainNet and not on the portal yet (2026-12-13): call it through a Pocket gateway
until the portal lists it. `supplier` takes a UEI, LEI, CIK, ticker or exact legal name.

| Step | Service | Call | Read / decide |
|---|---|---|---|
| 1 | `pmic-supplier-signals` | `POST /v1/supplier/score {"supplier": "caci"}` | `score` (0-100, higher is less risk found), `band`, `decision` and the flags behind it, each cited. Stop here if nothing is flagged. |
| 2 | `pmic-supplier-signals` | `POST /v1/supplier/compliance {"supplier": "caci"}` | Which of the 12 US sanctions and export lists, EPA and OSHA records produced each flag. |
| 3 | `pmic-supplier-signals` | `POST /v1/supplier/supply-chain {"supplier": "caci"}` | GLEIF parents and subsidiaries, each screened against the same lists and the UFLPA forced-labor list, where they are registered, and a rule-based level. An unreadable list makes the answer `incomplete`, never a false `low`. |
| 4 | `pmic-company-signals` | `POST /v1/brief {"vertical": "distress", "entity_id": "caci"}` | For the 26 covered companies: dated distress events (bankruptcy, restatement, enforcement, recalls, layoffs). |
| 5 | `pocket-confidential` **sealed** | `supplier-screen` with your whole supplier list | The same checks for every supplier, the list never leaving your side in the clear (MainNet only). |

To keep watching instead of re-calling, `POST /v1/supplier/monitor {"suppliers": [...]}` re-checks up to 25 suppliers
for 30 days and sends a signed webhook when one changes.

## 7. Grid and energy exposure

*Is the grid where we operate under strain, and are power and fuel costs moving against us?*

`pmic-energy-signals` is live on MainNet and not on the portal yet (2026-12-13): call it through a Pocket gateway
until the portal lists it.

| Step | Service | Call | Read / decide |
|---|---|---|---|
| 1 | `pmic-energy-signals` | `POST /v1/brief {"vertical": "grid-stress", "entity_id": "TX"}` | Score and label for the grid region that mainly serves the state (`entity_resolution` says which), from demand against its own history, demand above the day-ahead forecast and reliance on imports. |
| 2 | `pmic-energy-signals` | `POST /v1/brief {"vertical": "power-costs"}` | Whether electricity and natural gas are getting more expensive. `fuel-supply` for gasoline and diesel. |
| 3 | `pmic-public-sector-signals` | `POST /v1/brief {"vertical": "hazard-exposure", "entity_id": "us-tx"}` | Natural-hazard exposure for the same state against its own history: FEMA disaster declarations, flood insurance claims, NOAA storm damage, wildfires and earthquakes. Higher means calmer than usual. |
| 4 | `pmic-macro-signals` | `POST /v1/brief {"vertical": "electricity"}` | The national picture: US electricity easy, normal or strained. |

---

### Sealed service inputs (short form)

| Service | Input |
|---|---|
| `treasury-stress` | `positions[]` (`class`: stable, major, alt, lp, own_token; `amount_usd`; `liquid`), `liquidity_floor_usd`, optional `limits`, `scenarios`, `disclosure` |
| `covenant-monitor` | the `treasury-stress` input without `scenarios`, plus `watch` (`current`, `mild`, `severe`) |
| `private-treasury` | `positions[]` (TCS-6 asset classes, `amount_usd`, optional `chain`, `address`, `flags`), optional `obligations_usd`, `obligations_visibility`, `flows_12m`, `governance`, `reply_key` |
| `counterparty-screen` | `items[]` (`name`, `wallet` or `domain`), `reply_key`, optional `own_domains`, `live_checks` (`domain_age`, `tls`) |
| `watchlist-screen` | `items[]` (`ticker`, `name` or `cik`), `reply_key`, optional `verticals` |
| `evidence-chain` | `sources[]` (`url`, optional `label`), optional `question`, `claims`, `reply_key` |
| `brand-prelaunch` | `name`, optional `planned_tlds`, `live_checks` (`registration`), `max_checks`, `reply_key` |
| `supplier-screen` | `items[]` (`uei`, `cik`, `ticker` or `name`; optional `ref`), `reply_key`, optional `review_below` (MainNet only) |

Live checks (`live_checks`, `registration`, and `evidence-chain`'s fetches) show the domains or URLs to the
outside servers named in the answer; they see the Acurast processor's address, never yours. Full field lists
and limits: [pocket-confidential-queue README](../../pocket-confidential-queue/README.md#services).
