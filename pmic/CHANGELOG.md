# PMIC version notes

## Standing rules (carry into every version)

- **Never use Register service, Suppliers or staking for `pmic-hub`.** The hub is private: it is the
  data layer under the PMIC service packs, not a paid service. It is only ever deployed through PSM's
  **Deploy service** page. Only the individual service packs are registered and staked.
- The hub push token (`PMIC_INGEST_TOKEN`) lives only in `pmic\.secrets\hub.env` on the packaging
  PC, in the generated PSM compose file, and in the Pi's `.env`. Never paste it into chat or commit it.
  If it leaks, delete `hub.env`, re-run `node pmic/ops/package-psm.js`, redeploy `pmic-hub` and update the Pi.
- Skip any data source that needs a subscription or a paid license for now (owner's rule, 2026-10-04).
  Skipped items stay listed with the reason, so we know why they weren't chosen.
  Every source skipped for cost or licence also goes on the review list in the plan doc (Source registry tab,
  "Paid or licensed sources (review list)"), so it can be reconsidered later.
- Never merge to `main` without the owner's go-ahead.

## Supplier portal descriptor: summary and score take both shapes (2026-12-21, branch pmic/supplier-descriptor-types)

- **Why:** the portal reported that `/v1/brief` on `pmic-supplier-signals` answers `summary` as text and `score` as a
  number or null, while the descriptor's one shared schema allowed objects only. The portal widened its own copy.
- **Fix:** `portal-descriptor.json` now allows object or text for `summary`, and object, number or null for `score`.
  Listing file only: no service change, no deploy, card unchanged. Test: listings.test.js +1.
- **Open:** the portal saw one uncached Boeing `/v1/supplier/compliance` call fail at about 15 s. The same call direct to
  the Beta relay miner took 13.1 s and succeeded; PSM's miner template allows 30 s. Where the 15 s limit sits is unknown.

## Macro 0.16.0: Polymarket odds only in the Fed brief, with a not-affiliated statement (2026-12-19, merged to main as 81b267e)

- **Why:** the licensing request sent to Polymarket describes the odds as part of the `fed-consensus` brief only, and says
  every service states it is not affiliated with Polymarket. A check on 2026-12-19 found neither was true for Macro:
  `/v1/signals`, `/v1/signal`, `/v1/explain` and `/v1/catalog` also served the four `polymarket:*` series, and no
  public text carried the statement.
- **Scope:** `polymarket` is out of the Macro bundle's `hub_scope`. The raw routes now answer 400 (`out_of_scope` or
  `unknown_series`). The brief still reads the series, as watch items; they never change its score.
- **Statement:** in the card, OpenAPI and portal descriptor descriptions, the packs README, and the new
  `fed_consensus.prediction_market.attribution` field (credit, not affiliated, market prices not forecasts, not advice).
- **Card changed:** re-register `pmic-macro-signals` after the deploy (3,961 bytes).
- **Deployed to MainNet 2026-12-19** and checked over MainNet relays: `/v1/version` 0.16.0; `/v1/signals` and `/v1/signal`
  refuse the Polymarket series with 400; `fed-consensus` still shows the odds, with the attribution line. Card
  re-registered by the owner: tx 8DA8E5D3734690DFF80B391F03A30A679470B4C4EE65AD6C94DB28135082F277, block 1,058,337;
  the card on chain is 3,961 bytes, dated 2026-12-19, with the not-affiliated statement.
- **Tests:** a new test covers the statement and all four raw routes. 303 of 304 pass. The one failure, "macro batch 2"
  (`bank.recent_events` is empty), also fails on main without this change.

## Beta relayer points at the current PMIC backends (2026-12-15)

- **Found:** Beta was serving months-old builds (public-sector 0.7.0, crypto 0.6.0, macro 0.9.0, company 0.10.0,
  pharma 0.10.0). The Beta relayer still routed these five to the old `<id>-beta-backend` containers, so a Beta
  `hazard-exposure` call failed with an unknown vertical.
- **Fixed:** `psm_supplier_run` add-service (network beta) now routes each to the shared MainNet backend
  `http://<id>-backend:8080`, health path `/v1/health`, the same as energy and supplier. Beta-only; no chain change.
  To undo, run add-service again with the old URL.
- **Checked over Beta relays:** public-sector 0.18.0, crypto 0.11.0, macro 0.15.0, company 0.20.0, pharma 0.15.0.
  `hazard-exposure` us-ca 54 "normal" (9/9 inputs, confidence 89); us-fl 41 "normal" (8/8, confidence 89), with
  1,157 NFIP claims in November 2026, the 12-month high.
- The old `-beta-backend` containers still run but get no traffic; remove them once Beta has run cleanly for a while.

## Energy and supplier services on Beta; health checks withdrawn (2026-12-14)

- Jinx (PNF) asked for `pmic-energy-signals` and `pmic-supplier-signals` on Beta before listing them.
  Registered on Beta (100000 CU): energy tx 858283053B3C92746A787CFE184D2BDF0DABAF6565B791C4782EC9E0933922BC,
  supplier tx 30B0062E03D7975C32D4C46A36FD5DFA250E505D8E3024AAA66BC997958752E0 (block 906,875).
  Beta relayer routes both to the shared backends. Beta supplier re-staked for 14 services at the same
  59,999.999977 POKT: tx F7E029C8E187C538172A240BE972157A8DF76E39F36A33F2B681C42A41AC94B2 (block 906,956).
  Test apps (1,100 POKT each): `test-app-agent-trust` for supplier (tx
  188C0B6638B73DED9C73721AF174FC67FFE929ACB65481DC319218E897B6154C); `pmic-energy-app` funded (tx
  471E677E744EF7C3A62D4FE1A4CFC78DDFA0E8064BDAA1B417543D2C27F5E890) and staked for energy.
- Beta relays passed: supplier `/v1/version` 0.8.0 and `trade-restrictions` 55 "normal"; energy
  `grid-stress` for Texas 79 "easy", 3 of 3 inputs, confidence 98.
- Health checks withdrawn: none of the gateway's REST services run active checks, our services have one
  supplier on one host (a failed check can't steer traffic), and each probe is a paid relay (about 3,000 POKT
  a day at the proposed 30-second interval, paid from PNF's app stake). See docs/catalog/pnf/LISTING_REQUEST.md.

## IMF data replaced by World Bank data (2026-12-13, merged to main as eea7819)

The IMF's terms need written permission for commercial reuse. The owner emailed copyright@imf.org on
2026-12-13; the auto-reply sends reuse requests to the Copyright Clearance Center, which is a paid
licence. Per the standing rule (skip paid sources), IMF data comes out and World Bank data
(CC BY 4.0, commercial use allowed) replaces it. The owner chose this on 2026-12-13.

- **`imf` source retired and purged.** Its 32 series (WEO growth, inflation, unemployment and debt for 8
  countries) are removed, `lib/adapters/imf.js` is deleted, and `imf` is on `purged_sources`, so the Pi
  and the hub delete every stored IMF row and raw file on their next start. The World Bank vs IMF
  cross-check in `lib/verify.js` goes with it.
- **`imf-outlook` brief retired (Macro 0.15.0, 27 briefs).** A call for it now gets a 400
  `retired_vertical` that names `global-compare` as the replacement.
- **`global-compare` gains central government debt (% of GDP)**, World Bank `GC.DOD.TOTL.GD.ZS`. The
  World Bank reports it for the US, UK, Brazil and Canada (2024: 115.8%, 130.7%, 81.9%, 64.1%); China,
  Japan and Germany have none and India's stops in 2018, so those four are skipped. Growth, inflation
  and unemployment were already in this brief. What is lost: the IMF's projections for future years.
- **IMF metal prices on FRED replaced too.** Copper, aluminum, nickel, zinc and iron ore on FRED
  (`PCOPPUSDM` and four others) are IMF Primary Commodity Prices, so IMF terms apply. They are replaced
  by the same five from the World Bank Pink Sheet (`pinksheet:copper`, `:aluminum`, `:nickel`, `:zinc`,
  `:iron_ore`), which the hub already reads for gold, silver and platinum. The `commodities` brief now
  uses them. A new `purged_series` list in `config/sources.json` deletes the five FRED series' stored
  rows while keeping the rest of FRED.
- **Live check from this PC (2026-12-13):** Pink Sheet, 8 series, 200 values, no failures (November
  2026: copper $13,109/t, aluminum $3,093, nickel $15,646, zinc $3,735, iron ore $90.6/dmt). World Bank,
  146 series, 1,160 values, no failures. No new alerts.
- **Tests:** 296 pass. New: a purged series is deleted while its source's other series stay. The IMF
  adapter and cross-check tests are removed.
- **Card:** the Macro card changes (IMF is no longer named), 3,879 bytes; it needs re-registering.
- **After merge:** deploy the hub and Macro 0.15.0; owner updates the Pi (pull, rebuild) and runs
  forced passes for `pinksheet` and `worldbank`; owner re-registers the Macro card.
- **Done 2026-12-13:** hub and Macro 0.15.0 deployed on hetzner-mainnet, both healthy. Pi updated;
  forced passes: `pinksheet` 8 series, 0 failed; `worldbank` 146 series, 128 values inserted, 0 failed.
  Macro card re-registered: tx F6D1C350FA8751EDDDAF08C341E96E49F9EFC8759D73436CBE3E3B83F54017B3,
  block 1,049,799; card_diff identical (3,879 bytes). MainNet relays: `imf-outlook` returns 400
  `retired_vertical` pointing to `global-compare`; `global-compare` scores 8 countries on 8
  indicators, debt for UK 130.7, US 115.8, Brazil 81.9, Canada 64.1 (% of GDP, 2024);
  `commodities` 50 "normal", 9 of 9 inputs, confidence 94, Pink Sheet metals in place of the FRED
  IMF series.

## Fixes after the batches: supplier time budget, alerts triage, sources retried (2026-12-13, merged to main as 9e0bb6e)

- Supplier compliance (and so /score and the supplier dossier): each record set (screening list, EPA ECHO, OSHA)
  now has a 22 s budget (SUPPLIER_BUDGET_MS). A set that runs past it answers "unavailable" with the reason, the
  score drops its confidence as for any unread set, and the relay returns inside Pocket's 30 s limit. The read keeps
  going and fills the cache, so the next call is fast. Lockheed (ZFN2JJXBLZT3) /score answered on MainNet in 6.6 s
  and Northrop in 11.8 s on 2026-12-13; the earlier timeouts matched a cold screening-list load after a restart.
  Test: supplier-risk.test.js +1 (293/293).
  Deployed 2026-12-13 (pmic-hub, supplier 0.8.0, both healthy). Lockheed /compliance over MainNet straight after the
  restart, with the screening list loading cold (read at 13:58:29Z): HTTP 200 in 12.0 s, all three record sets read.
- `bin/alerts.js`: read-only triage of open data-quality alerts (by kind, by kind and source, noisiest series).
  Pi: `curl -s https://raw.githubusercontent.com/organiccryptoyyc/pocket-agentic-services/main/pmic/bin/alerts.js | docker exec -i -w /app pmic-collector node -`
- `docs/licensing/permission-requests.md`: Polymarket commercial-use request (ToS 4.2 and 10.6), draft, owner sends;
  IMF listed as owner to decide.
- Sources retried: NRC reactor status still refuses automated requests (HTTP 403); we respect that. Its national
  figure is already covered by EIA's daily nuclear outages (eiaapi nuclear_outage_pct_daily / _mw_daily); per-plant
  status is not. Customer outages: EAGLE-I's site did not answer, OE-417 is a browser-only form site with no data
  file, and poweroutage.us refuses automated requests and is commercial. Both stay skipped (free, not paid).
- Alert triage (Pi, 231 open on 2026-12-13): 128 were World Bank governance estimates (WGI, scale -2.5 to 2.5)
  rejected because their unit was "index", which must be positive; every negative country score was being dropped.
  Unit is now "score"; the next World Bank pass re-reads them (the window is retention-based). 4 FAERS series were
  stale only because FDA publishes adverse-event reports about a quarter late: they now carry fresh_allowance_days 130.
  One-off alerts (outlier, impossible_value, gap, cross_source_mismatch) now close after 30 days without recurring;
  api_failure and stale still close only when the source recovers. Left open on purpose: SEC tags a company stopped
  reporting (Apple interest expense since 2023, Amazon and Pfizer buybacks), CWFIS 502s (Canada's fire server, 2 days),
  EIA's 2025 holiday gaps, and EIA's own bad forecast value (152,410%, rightly rejected). OECD leading indicators: the Pi's log shows OECD's own "HTTP 500: Internal server error", not a fault in our
  request; the 13:52Z pass on 2026-12-13 succeeded and closed the 8 alerts. Left as is (hourly retry after a failure). Tests 296/296 (collector.test.js +3).

## Pricing tests and buyer interviews (Batch C.4, built 2026-12-13)

Branch `pmic/pricing-interviews`. Plan R21 (test $0.01 lookups up to $25-$250/month monitoring) and R23
(willingness to pay before large ingestion work).

- **[`packs/docs/pricing-and-interviews.md`](packs/docs/pricing-and-interviews.md):** usage baseline, three pricing
  tests, a buyer interview kit (segments mapped to the Phase 5-7 gates, invitation, 20-minute guide with price
  questions, tracker) and a go / no-go rule per phase.
- **Usage, 2026-12-06 15:08 to 2026-12-13 02:00 UTC (indexer, MainNet):** 359 outside relays (9.90 POKT) from 12
  outside apps, one per listed service, all the gateway's; 118 relays from our own test apps. Supplier and energy:
  no outside relays (not on the portal yet). No paying customer can be named.
- **Finding:** a 30-day watch is one call, so monitoring costs $0.005-$0.025 a month on the portal against R21's
  $25-$250. Pocket prices per service, so a monthly price needs its own service (test B, 1,000 POKT registration).
- **Gate note:** the first Phase 5-7 products were built before this check, so each gate is now keep investing or
  pause, decided on the interview evidence.
- No deploy or card change.

## Data coverage summary (Batch C.3, done 2026-12-13)

Branch `pmic/coverage`, merged to main as 7a541ef. Owner request (2026-12-12): new data points, total, scoring
mechanisms and triggers, combinations possible.

- **`bin/coverage.js`:** fixed counts from `config/` and `packs/bundles/`, live counts from the collector's SQLite
  store. On the Pi it runs piped into the collector container (the image has no `packs/`, so pack counts are left
  out there instead of reading 0). `--no-db` gives fixed counts only.
- **[`docs/coverage.md`](../docs/coverage.md):** the summary. Live from the Pi at 2026-12-13 02:36 UTC: 89,244 data
  points back to 2016-12-31 (63,494 new in 30 days), 2,234 of 2,269 series with data, 8,029 revisions, 7,387 events
  (35 event types), 231 open quality alerts. Since 2026-12-06 (before Batch 1.1): +21 sources, +1,366 series, +98
  entities, +2 packs, +20 briefs, 4 dossiers. 87 briefs from 6 scoring methods, 15 risk flags, 9 quality checks;
  2,096 brief answers and 9,076 series-score answers possible.
- No deploy or card change.

## Dossier products: supplier 0.8.0, company 0.20.0, public-sector 0.18.0 (Batch C.2, built 2026-12-13, done 2026-12-13)

Branch `pmic/dossiers`, merged to main as 5f178a7. Plan R20: sell three layers (single APIs, dossiers, monitoring); this adds the dossier layer.

- **Four dossiers on packs already registered**, so no new service registrations or stakes: `supplier` and
  `counterparty` on pmic-supplier-signals, `distress` on pmic-company-signals, `insurance` (a US state or Canadian
  province) on pmic-public-sector-signals. Same disclosed multi-call model as Capital Integrity Dossier: `POST
  /v1/dossier/plan` says calls_required up front, `POST /v1/dossier/section` returns one section in any order with
  calls_used and calls_remaining, `POST /v1/dossier/kinds` lists them. No dollar amounts in answers.
- **Engine:** `packs/lib/dossier.js`; kinds and sections in each bundle's `dossiers`. A section is one of the pack's
  own answers (a supplier route, a set of briefs, or the region's dated events), read when called. The dossier_id
  carries the kind, the resolved subject and the sections left out, with a checksum, so it survives a restart for
  its 24 hours; only the calls_used count is in memory.
- **Subjects:** a supplier with no LEI from the registry gets one from GLEIF's exact legal name, so its supply chain
  section applies. A counterparty that is not a US federal recipient has its federal, compliance and financial-risk
  sections left out of calls_required.
- **Live check from the PC (2026-12-13, real USAspending and GLEIF, no hub):** a CACI supplier dossier by UEI
  planned in 0.8 s with all 7 sections, LEI SYRPI2D1O9WRTS2WX210 found through GLEIF; identity and federal_business
  sections answered in 0.2 s and 1.9 s. A Pfizer counterparty by LEI found its UEI (6 calls). Zijin Mining by LEI
  has no federal record, so 3 calls.
- **Cards changed (re-register after deploy):** the three cards name the dossier routes. The supplier card's route
  list is written more compactly to stay under 4,096 bytes (4,084).
- **Tests:** `test/dossier.test.js` (engine) and three pack tests (distress and insurance against the stub hub, the
  supplier pack's kinds). 292 pass.
- **Known limit:** a section built on a slow upstream inherits it: supplier `/score` and `/compliance` for Lockheed
  Martin timed out at the 30 s relay deadline on 2026-12-13 (see C.1).
- **Deployed and re-registered on MainNet (2026-12-13):** all three packs deployed to hetzner-mainnet, healthy.
  Cards re-registered by the owner: pmic-supplier-signals tx
  6B4B41D8472D4435038653F02118B359C1B7ABAE8AC7518D671792AC0002020F (block 1,048,996), pmic-company-signals tx
  1F34C65FAF5B135194410AA5DE311F5A4E8B0322B53235E32751A705A10E70DC (block 1,048,997), pmic-public-sector-signals tx
  93AD8457B49FACDE5CD25756EFDB834E4306863E62344FF143E0E0421F89EAED (block 1,048,999). card_diff: each on-chain card
  has the same content as its file (1 byte longer, the file's trailing newline).
- **MainNet relays (2026-12-13):** supplier dossier plan for caci: 8 calls, all 7 sections available, LEI found.
  Distress plan for pfe: 7 calls; its balance_sheet section returned balance-sheet 73/100 strong and
  interest-coverage 61/100 comfortable, calls_used 2, calls_remaining 5. Insurance plan for us-fl: 6 calls, all 5
  sections available.

## Agent discovery and integration docs (Batch C.1, built 2026-12-13)

Branch `docs/agent-discovery`. Repo-wide docs, not a pack release: no deploy or card change.

- **Service catalogue:** `docs/services.md` and `llms.txt` (repo root) are generated by
  `node docs/tools/build-catalog.mjs` from each service's openapi.json, card, bundle and portal descriptor, plus a
  snapshot of the Agentic Portal's services.json (`docs/catalog/portal-listing.json`; `--refresh` re-reads it,
  `--check` fails if either output is stale). It covers all 15 MainNet services: what each answers, its routes,
  briefs, portal price, and whether the portal lists it.
- **Portal gaps found (2026-12-13):** 12 of 15 listed; `pmic-energy-signals`, `pmic-supplier-signals` and
  `sourceproof` are not. 15 briefs are missing from 5 listed packs' portal descriptors. PNF's health-check file
  has only 2 of our 15 services.
- **PNF request:** `docs/catalog/pnf/LISTING_REQUEST.md` holds the email draft and the health-check PR steps, for
  the owner to send. `docs/catalog/pnf/pocket-health-checks-entry.yaml` has entries for 11 services: the 7 PMIC
  packs plus agent-trust, brand-protection, capital-integrity-dossier and pokt-network-intel. Each mirrors
  its card's healthcheck, and every functional check answered as expected over relay (brand-protection on Beta,
  because its MainNet test app isn't staked). Attachments are in `Downloads\pnf-listing-2026-12.zip`.
  `pmic/packs/ops/PARTNER_REQUEST.md` is marked superseded; its PR was never opened.
- **Quickstart, workflows, README:** fifteen services; per-service prices ($0.005, or $0.025 for agent-trust,
  dossier and confidential); two new recipes (6. federal supplier screening, 7. grid and energy exposure).
- **MCP server 0.2.0:** per-service prices in tool descriptions; new `market_brief` tool (any PMIC pack's
  briefs); issuer_diligence covers all 26 registry companies. Fix: the default per-call cap was $0.01, which
  refused every $0.025 call. It is now $0.03.
- **Follow-up:** supplier `/score` and `/compliance` for `lmt` timed out at the 30 s relay deadline twice
  (2026-12-13); `/profile` for lmt and `/score` for caci answer in 4-9 s. The recipe uses caci.

## Crypto depth: crypto 0.11.0 (Batch 8.2, built 2026-12-12)

- Plan R11 (cross-chain flows, DeFi exposure, bridges, unlocks, treasuries), with no aggregator or exchange data:
  public chain state through Pocket's own RPC endpoints, and SEC filings.
- `chainrpc` (41 new series, 4 new entities):
  - `crypto-bridges`: ETH held on Ethereum by the Arbitrum bridge, Base's OptimismPortal, the OP Mainnet ETH lockbox
    and Polygon's Ether predicate (`native_balance`); USDC and USDT held by the OP Mainnet, Base and Polygon bridges
    (`erc20_balance`); WBTC and cbBTC supply; totals for ETH, stablecoins and BTC.
  - `crypto-defi`: Aave v3 Ethereum USDC, USDT and WETH supplied (aToken supply) and borrowed (variable debt token
    supply), utilization (`ratio`), Lido stETH supply.
  - `crypto-dao-treasuries`: UNI, ARB, LDO and ENS balances of the Uniswap, Arbitrum, Lido and ENS DAO treasuries. A
    week where a balance falls 5% or more is a `treasury_outflow` event (high at 15%).
  - New kinds: `native_balance`, `erc20_balance` (with `outflow_event_pct`), `ratio`.
- New source `sectreasury`: crypto at fair value at quarter end (ASU 2023-08 XBRL tags; the larger of the total tag
  and the current + noncurrent split) for Strategy, Coinbase, MARA, Riot, Tesla, Block, GameStop, CleanSpark, Trump
  Media, SharpLink, BitMine and Hut 8, plus a six-company core total. Public domain; uses PMIC_SEC_USER_AGENT.
- Crypto pack 0.11.0: briefs `bridge-flows`, `defi-leverage`, `dao-treasuries` (lists treasury outflow events) and
  `corporate-treasuries`. Card changed (3,298 bytes): re-register.
- Rate limit: Pocket's public RPC answers `x-ratelimit-limit: 60` (a minute) and returns HTTP 429 above it; a PC
  backfill without spacing failed on most series. Each `<chain>.api.pocket.network` host is now spaced 1.1 s
  (lib/net.js), and the Pi's collector caps a chainrpc pass at `CHAINRPC_MAX_CALLS` = 1500 calls (docker-compose.yaml;
  unset means no cap). Values read are kept, so the first backfill of the new series (about 2,500 calls) finishes over
  two or three passes; stopping at the cap is a note, not a failure.
- Live check from the PC (2026-12-12, scratch DB):
  - sectreasury: 13 series, 129 values, 0 failed. Strategy USD 70.8B at 2026-09-30; six-company total USD 77.8B
    (6 quarters all six reported); BitMine USD 14.6B (2026-08-31); GameStop reports USD 0 since 2026-01-31.
  - chainrpc paced run: 28 series, 657 values, 0 failed. ETH locked in the four bridges 2.08M ETH (2026-12-07):
    Base 1.05M, Arbitrum 0.78M, OP Mainnet 0.17M, Polygon 0.08M.
  - Second paced run (9 series, 401 values, 0 failed): Aave v3 Ethereum utilization USDC 85.3% (USD 2.63B borrowed
    of 3.08B), WETH 90.1%; WBTC supply 117,481 BTC; 57 weeks of history each.
- Skipped (paid, on the review list): scheduled unlock calendars (Tokenomist, formerly TokenUnlocks; Messari) and
  wallet labels (Arkham, Nansen). Unlocks are covered only as on-chain treasury outflows.
- Tests: 282 pass (new: Batch 8.2 collection with an outflow event and the split-tag rule; the call budget resumes).
- Fix after the first Pi pass (2026-12-12): the forced chainrpc pass ran while the collector's own loop was reading
  too, so the Pi went over 60 calls a minute and every HTTP 429 failed a whole series (28 failed). chainrpc now waits
  `CHAINRPC_429_WAIT_MS` (30 s) and retries on a 429, up to 6 waits a call; past that the pass stops reading new
  dates with a note, like the call cap, and the next pass resumes. Nothing already read is lost. Tests: 283 pass.
- Done 2026-12-12 on MainNet:
  - Merged (2d0dcb0) and the 429 fix (3752b9e); hub and crypto 0.11.0 deployed on hetzner-mainnet.
  - Crypto card re-registered: tx F7E3D8890F5E697B1C18B8BCEE7C1E0632A0D73C502E6A71862A525719AA0C25, block 1,048,819
    (100,000 CU per relay); card_diff: same content as the file (3,298 bytes on chain, 3,297 without the newline).
  - Pi passes: sectreasury 13 series, 0 failed (129 values pushed); chainrpc after the fix 50 series, 1,596 values,
    0 failed, the full year of the new series in one pass.
  - Relay checks (wallet pmic-crypto-beta-app): /v1/verticals lists 11 briefs at 0.11.0. `bridge-flows` 80 inflows
    (3 of 3; ETH locked 2.08M, up 13.5% in 30 days, Base 1.05M at the top of its year); `defi-leverage` 38 low
    (6 of 6; USDT borrowed down 25.8% in 30 days, WETH utilization 90%); `dao-treasuries` 46 normal (4 of 4; no
    5% outflow week in the year); `corporate-treasuries` 81 accumulating (7 of 7; six-company total USD 77.8B).

## UK, EU and Australia: public-sector 0.17.0 (Batch 8.1, built 2026-12-12)

R19 (international coverage after Canada). Branch `pmic/international`.

- Five hub sources, no keys, 31 series on six new sector entities (`uk-procurement`, `eu-procurement`,
  `au-procurement`, `uk-business`, `eu-business`, `au-business`):
  - `ukgov` (Open Government Licence v3.0, daily): Contracts Finder award and opportunity notices per month (one
    count search each, at most `CF_SEARCHES`, default 40, a run, newest months first; the service takes about
    6 s a search), award notices of GBP 50M or more as events; Insolvency Service company insolvencies for England
    and Wales (seasonally adjusted: all, CVL, compulsory liquidations, administrations) from the newest release's
    long-run CSV; Companies House incorporations, companies struck off and register size per month (monthly
    releases from April 2026; the older quarterly layout is skipped). Releases are found through the GOV.UK search
    and content APIs. Live: award notices 2,198 and opportunities 194 (2026-11), insolvencies 1,757 (2026-10),
    incorporations 67,933 and register 5,485,994 (2026-09), 43 award events (newest: London Borough of Merton to
    Commensura, GBP 95M).
  - `ted` (EU free reuse, daily): TED Search API counts per month: award notices EU-wide (29,937 in 2026-11) and for
    Germany, France, Italy, Spain and Poland, contract notices (36,365) and EUR awards of EUR 100M or more (111); EUR
    awards of EUR 250M or more as events, newest first (249 in the live window; DSB to Siemens Mobility, EUR 3.70B).
  - `austender` (CC BY 3.0 AU, every 6 h): Commonwealth contract notices and AUD value per month from per-day OCDS
    summaries, at most `AUSTENDER_PAGES` (default 250) pages a run, so the backfill takes a few runs on the Pi;
    contracts of AUD 50M or more as events. Live: 4,208 contracts, AUD 5.83B in 2026-11 (Department of Defence
    missiles, AUD 293M). A day with nothing published answers HTTP 400 errorCode 100 and counts as zero.
  - `eurostat` (free reuse, weekly): `sts_rb_q` business registrations and declarations of bankruptcy, index
    2021=100, seasonally adjusted, for the EU, Germany, France and Italy, quarterly from 2017 (EU bankruptcies 193.7,
    registrations 114.1 in 2026-Q3).
  - `asic` (CC BY, weekly check): the ASIC company register file on data.gov.au (80 MB zip) read when a new month's
    file is listed: monthly registrations and deregistrations, and snapshot counts of companies in external
    administration (32,684) or with strike-off in progress (41,530). Only the current-name row of each company is
    read; no names are stored.
- Public-sector pack 0.17.0: briefs `international-procurement` and `international-business-health` (see
  packs/README.md); `uk-procurement`, `eu-procurement` and `au-procurement` added to `/v1/evidence-packet` and
  `/v1/changes`. `public-procurement` is now on the card too (it was served but `card_pending`).
- Card: the lead is shorter (sources named by country instead of by agency) to stay under 2,048 characters with the
  three procurement briefs and the business-health brief: 1,920 characters, 3,776 bytes. The card changed, so it
  needs re-registering.
- Caveats:
  - UK opportunity notices step down in February 2025 (Procurement Act 2023 moved most above-threshold tenders to
    Find a Tender), so they are a watch item.
  - Australian monthly registrations are rebuilt from one register file, so a company that left the register since
    no longer counts in its registration month.
  - UK incorporations start in April 2026 (earlier releases are quarterly); the brief scores them once four months
    are stored.
- Skipped:
  - ASIC insolvency statistics (series 1 and 2 workbook): ASIC's copyright page grants CC BY 4.0 for listed document
    classes that do not clearly include statistics. Licence unclear: added to the review list. The ASIC register on
    data.gov.au (CC BY) is used instead.
  - UK Find a Tender (OCDS): open (OGL) but has no count endpoint, about 490 releases a day; a backfill would need
    tens of thousands of pages (not paid). Contracts Finder and TED cover the counts.
  - Companies House API (company profiles and officers): free, but needs an API key. Not built in this batch; the
    published Companies House statistics are used. Available as a follow-up once a key is registered.
- Tests: 280, all pass (12 in `test/international.test.js`, one more in `test/packs.test.js`).
- Local brief check on live data (all five sources collected from this PC): `international-procurement` 22 quiet
  (UK award notices 2,198 in 2026-11, the lowest in the series; AusTender pending its backfill);
  `international-business-health` 57 normal (14 of 14 inputs; the two ASIC snapshots pending).
- Done 2026-12-12 on MainNet:
  - Merged (6c1e2bd); hub and public-sector 0.17.0 deployed on hetzner-mainnet.
  - Pi forced passes: ukgov, ted, eurostat, asic and austender, all `failed: 0` (the collector had already run them
    after the rebuild; the ukgov push carried 722 observations and 320 events; austender continues its backfill
    every 6 hours).
  - Public-sector card re-registered: tx 062264C8A531F5727986C10A4AC6E9CA595FA71716D1F197BCB3AF838FC40E29, block
    1,048,619 (100,000 CU per relay); card_diff: same content as the file (3,776 bytes on chain, 3,775 in the
    file, its trailing newline).
  - Relay checks (wallet pmic-public-beta-app): /v1/verticals lists 18 briefs at 0.17.0;
    `international-procurement` 23 quiet (5 of 5 inputs); `international-business-health` 57 normal (14 of 14).

## Supply chain: supplier 0.7.0 (Batch 7.3, built 2026-12-12)

R3 (supply chain dependency graph). Branch `pmic/supply-chain`.

- Hub source `supplychain` (public domain, no key, cadence daily), 12 series on the new sector entity
  `us-supply-chain`:
  - Census goods imports via FRED (IMP0004 world; IMPCH, IMPMX, IMPCA, IMPJP, IMPGE, IMP5330 India, IMP5520
    Vietnam, IMP5830 Taiwan): trailing-12-month China share, nearshore (Mexico + Canada) share, Asia ex-China share
    and partner HHI. Live run: China 7.83%, nearshore 27.99%, Asia ex-China 22.14%, HHI 1637 (to 2026-10).
  - trade.gov Consolidated Screening List CSV (daily): Entity List additions per month by start date, weekly
    totals of Entity List entries (3,426 live, 34.59% China + Hong Kong), OFAC SDN entities (10,146), CMIC (68) and
    MEU (70). New Entity List entries are `entity_list` events.
  - DHS UFLPA Entity List page: 189 entities after de-duplication (aliases merged), monthly additions and a weekly
    total; each listing is a `uflpa_listing` event (48 in the live window; newest BGI Genomics, MGI Tech and
    Shenzhen BGI, 2026-10-29).
  - Live collection from this PC: 152 rows, 0 rejected, about 108 s.
- Supplier pack 0.7.0:
  - New route `POST /v1/supplier/supply-chain`: GLEIF parents and ultimate children as a graph, each node screened
    against the CSL and the UFLPA list (legal names and GLEIF other names), subsidiary country exposure and a
    rule-based level (high, elevated, low) with reasons; `market_context` and `fda_manufacturing` (pfe, lly, jnj).
    Live checks: Pfizer low (148 subsidiaries, 26 countries, HHI 1150); Apple low (20 subsidiaries, 15 countries);
    Zijin Mining high (exact UFLPA match); Hangzhou Hikvision high (exact CMIC and Entity List matches, found via its
    English name in GLEIF other names) and an undisclosed parent.
  - Two briefs: `trade-dependency` and `trade-restrictions` (see packs/README.md). The supplier pack now has
    `/v1/brief`, `/v1/overview`, `/v1/verticals`, `/v1/signals`, `/v1/signal`, `/v1/explain`, `/v1/catalog` and
    `/v1/watch`; no `/v1/events`.
  - Selftest runs the supplier profile and both briefs.
  - The UFLPA list is loaded daily by the pack (`packs/lib/uflpa.js`, same parser as the hub), keeping the last
    good copy on failure.
- Listings: the supplier listing builder now carries the brief and watch routes; the card is stored minified
  (4,094 bytes, description 1,953 characters). The card changed, so it needs re-registering.
- Caveat: the CSL start date is when a party was listed; a few Entity List rows have none and are not counted in
  monthly additions.
- Skipped:
  - IMF PortWatch (port calls and chokepoint transits): IMF terms need written permission for commercial reuse and
    bar automated bulk download. Licence: added to the review list.
  - OpenSanctions: CC BY-NC; commercial use needs a paid licence. Added to the review list.
  - CBP Withhold Release Orders and Findings: now only a dashboard, no file or table (not paid).
  - Port TEU datasets (BTS / data.gov): last updated 2016-2022 (not paid).
  - Korea imports: not on FRED.
- Flag: the hub's existing `imf` source (WEO in Macro) falls under the same IMF terms; to be reviewed by the owner.
- Tests: 266, all pass (11 in `test/supplychain.test.js`).
- Deploy check (2026-12-12, MainNet): DHS answers HTTP 403 to the hub's server, so the pack could not read the UFLPA
  list there. Fixes:
  - A partial screen is now `incomplete`, never `low` (`assessment.complete: false`, a reason naming the list), and
    the unavailable reason carries the error (commit fa96052 on main).
  - The collector keeps the parsed UFLPA list (kv `supplychain:uflpa_list`) and pushes it whole with the last request
    of a sync when it changes (`reflists` in the body; `lib/sync.js`). The hub stores it as kv `reflist:uflpa` and
    serves it on the private route `POST /v1/reflist {name}`. The pack reads the hub's copy first, then the DHS page,
    and a copy older than 8 days only when neither answers; `screening.uflpa_entity_list.copy` says which.
  - Tests: 267, all pass.
- Done 2026-12-12 on MainNet:
  - Merged (700a1e6, fa96052, 5fa4155); hub and supplier 0.7.0 deployed on hetzner-mainnet.
  - Pi forced `supplychain` pass: 12 series, 152 inserted, 48 events, 0 failed; push carried `reflists: ["uflpa"]`.
  - Supplier card re-registered: tx CDFA20E3A1CC16FF906906334C59545E8870444135127373AEC685743C185989, block 1,048,538
    (100,000 CU per relay); card_diff: on chain identical to the file (4,094 bytes).
  - Relay checks (wallet test-app-agent-trust): supply-chain for Pfizer low (148 subsidiaries, 26 countries); Zijin
    Mining high (exact UFLPA match from the hub copy, 189 entities, complete); selftest pass (profile, trade-dependency
    56 normal, trade-restrictions 55 normal).

## Drug manufacturing: pharma 0.15.0 (Batch 7.2, built 2026-12-12)

R9 (manufacturing dependencies, ingredients, facility concentration). Branch `pmic/pharma-mfg`.

- Hub source `fdamfg` (public domain, no key, cadence daily), 34 series:
  - DECRS (accessdata.fda.gov/cder/drls_reg.zip, daily): weekly snapshots of registered establishments, API sites,
    API share in China and India, API site country HHI, US share; per company (pfe, lly, jnj) sites, countries,
    country HHI, foreign share, API sites. Matched on firm or registrant name, deduplicated by FEI (Pfizer's
    Wyeth and Hospira registrations count). Contact names and emails in the file are never read. A company site
    added or no longer registered becomes a `facility_registration` event (from the second pass).
  - Import alert 66-40 red list: weekly totals (all, China and India), monthly additions by published date
    (backfilled; firms removed since are not on the page), each listing in the event window an `import_alert` event.
  - DMF list (quarterly xlsx linked from the DMF page; read once per list): Type II DMFs filed per quarter (10
    years) and active Type II by submission quarter (watch: closed DMFs drop out). Per company, for each active
    ingredient in its openFDA NDC listings, the outside holders of an active Type II DMF: share with only 1-2
    (thin), median per ingredient, share with none (mostly in-house biologics), 20 quarters.
- New entity `us-drug-supply`. `lib/xlsx.js` gains `eachChunk` and `eachSheetRow` (streams the 500 MB DMF sheet in
  about 4 s and 150 MB of memory). Per-company config metrics may now set `frequency`.
- Pharma 0.15.0: `manufacturing-concentration`, `api-supply`, `company-manufacturing`. A vertical member may set
  `pending_until_scored` (packs/lib/verticals.js): while its series has fewer readings than a percentile needs it is
  listed under `pending_inputs` and left out of coverage, so new weekly snapshots don't blank the brief. Set only on
  the new DECRS and red-list members; other packs unchanged. Pharma card changed (3,463 bytes): re-register.
- Live run against FDA (PC, 2026-12-12): 307 observations, 0 rejected, 49 red-list events. 2,405 API sites, 44.1%
  in China and India; 467 red-list firms (268 China and India); 15,811 active Type II DMFs, 321 filed in 2026-Q3.
  Pfizer 28 sites in 13 countries, Lilly 10 in 5, J&J 21 in 10; thin-supply ingredients Pfizer 14.6%, Lilly 20%,
  J&J 4.7%.
- Skipped: FDA Data Dashboard inspection and citation datasets (the download is generated in the browser through a
  Qlik session; the dashboard API needs an authorization key request, free). Not a paid source.
- Tests: 254/254 (manufacturing.test.js 7, packs.test.js +1).
- Done 2026-12-12: merged (f18deba), plus a /v1/verticals fix listing series-template inputs instead of null (996f625,
  pharma and energy redeployed). Hub, pharma 0.15.0 deployed on hetzner-mainnet; Pi pass fdamfg 34 series, 0 failed.
  Pharma card re-registered on MainNet (tx F6101967662158BB848C64E7D8FBA60ADE296C9D930113E8B1150067F2D4DA3C, block
  1,048,490; same content as the file). MainNet relay: selftest passes all 10 briefs (manufacturing-concentration 68,
  api-supply 74); company-manufacturing pfe 85 resilient, with the weekly site inputs pending until four weeks of history.

## Energy and grid: macro 0.14.0, new pmic-energy-signals 0.1.0 (Batch 7.1, built 2026-12-12)

- Hub source `eiaapi` (EIA API v2; free key `EIA_API_KEY`, email registration; `required_key`, so missing_key until
  set): 68 series. EIA-930 daily demand, net generation, demand above the day-ahead forecast (%) and net imports as a
  share of demand (%) for 13 grid regions and the Lower 48 (`grid-cal` ... `grid-us48`, from `config/energy.json`);
  Lower 48 generation by fuel (gas, coal, nuclear, wind, solar, hydro); nuclear capacity out of service (MW, %);
  monthly retail electricity prices (all sectors, residential, industrial); weekly Lower 48 gas storage. About 10
  requests a pass; later passes re-read the last 21 days (EIA-930 revises). Plus `fred:IPG2211S` (utility output).
- Checked live 2026-12-12 with EIA's DEMO_KEY: every endpoint and facet answers (US48 demand 11,590,099 MWh on
  2026-12-11; nuclear outage 6.83%; retail 14.62 c/kWh for 2026-09; storage 3,811 Bcf week of 2026-12-04). DEMO_KEY
  hit its hourly limit after a few calls, so the full adapter run waits for the owner's key.
- Macro 0.14.0: `electricity` brief (easy / normal / strained). Card text changed (verticals list): re-register.
- New service `pmic-energy-signals` 0.1.0 (PMIC Energy and Infrastructure Risk): `grid-stress` per region (also by
  state: TX, us-tx, Texas; `entity_aliases`, NE = New England, us-ne = Nebraska), `us-electricity`, `power-costs`,
  `fuel-supply`. Grid regions are `market:eia-930:<code>` subjects in the evidence envelope. Card 2,997 bytes, valid;
  service ID free on Beta and MainNet. Needs registration, supplier staking and deploy (owner).
- Skipped: customer power outages (DOE EAGLE-I is annual bulk files only; OE-417 disturbance reports timed out from
  the PC) and NRC reactor status (HTTP 403 to automated requests). Not paid, so not on the review list; revisit later.
- Tests: 246/246 (energy.test.js 5, packs.test.js +1 and the energy pack in every generic check).
- Merged to main at 7d79beb (owner go-ahead) and deployed on MainNet 2026-12-12 (pmic-hub, macro 0.14.0, energy 0.1.0,
  all healthy). The Pi already had EIA_API_KEY; the restarted collector loaded all 68 series at 16:01Z (a forced pass
  after it found nothing new). MainNet relay: Macro `electricity` 55 normal, easing (US48 demand 11.59M MWh on
  2026-12-11, nuclear outage 6.83%, gas storage 3,811 Bcf at the 92nd percentile, wind generation at a one-year high).
- Macro card re-registered: tx D0CF7563386F7CEB7C82DB3AB542C3C07349A1CA5EFAC7CA75F06ADBE8F77DBE, block 1,048,388
  (3,897 bytes, lists `electricity`). `pmic-energy-signals` registered: tx
  AFE0DCF61FA22F66CA380A5349A3CE12AED95F583EA8862B97CA0D0379244867, block 1,048,390, 100,000 CU per relay (card
  byte-identical, 2,997 bytes). Supplier re-staked with it (60,000 POKT): tx
  9999104C21D8130929D7876EB98D555D603362409A9915B5899AB6E13BFF3F37, block 1,048,393, active from block 1,048,401.
  Relayer route added (pmic-energy-signals-backend:8080).
- Test app `pmic-energy-app` (pokt1lyq2p95h5y6vehrlv7zmeejas64rw65xd6f5pn) funded 1,105 POKT (tx 74F5D6C7...AC90B) and
  staked 1,100 POKT for pmic-energy-signals (tx 1AC44411...AA96A), 100 above the minimum. MainNet relay
  POST /v1/overview {"entity_id":"TX"}: resolved by alias to grid-tex (subject market:eia-930:TEX), grid-stress 75 easy,
  steady, 3 of 3 inputs, confidence 98. Batch 7.1 done.

## Distress early warning: company 0.19.0, public-sector 0.16.1 (2026-12-11)

Batch 6.2 of the vertical build-out plan (R5). Phase 6 is done when a company returns an escalating distress signal
built from dated events; this batch adds the free event sources and that score.

- Hub sources `doj` and `ftc` (`lib/adapters/doj.js`, `lib/adapters/ftc.js`), both free with no key, and company feeds
  on the existing `cpsc` source:
  - `doj`: the Justice Department press release API, searched by title for each company's names. A release counts
    only when the company is its subject ("Walmart Agrees to Pay $50 Million...") or the target of the action
    ("Justice Department Sues Apple...", "Challenge to UnitedHealth's Acquisition..."). Crimes against the company
    (thefts, frauds on it, robberies of its trucks), its former employees and look-alike names (Apple Valley) are left
    out. DOJ posts one action two or three times, so a company's releases on one day are one action, with every URL
    kept. The amount is read from the title. Severity: high for a criminal step against the company or $100M+;
    medium for $1M+ or a lawsuit or merger challenge; low otherwise.
  - `ftc`: FTC documents in the Federal Register API whose title starts with the company (consent orders and merger
    agreements published for comment). ftc.gov answers automated requests with an access-denied page; FTC civil
    penalties settled in court arrive through DOJ (Microsoft, Amazon and Disney children's-privacy cases).
  - `cpsc`: recalls whose recalling firm (manufacturer, importer or distributor, not retailer) matches the company,
    monthly, and a `product_recall` event on the company. The national weekly series are unchanged.
- `config/distress.json`: names per registry company and four series each: `doj:<co>:actions_monthly`,
  `doj:<co>:amounts_monthly`, `ftc:<co>:actions_monthly`, `cpsc:<co>:recalls_monthly` (104 series). The per-company
  expansion in `lib/catalog.js` now serves both workforce.json and distress.json.
- Events `doj_action`, `ftc_action` (new correlation domain `legal_enforcement`) and company `product_recall`.
- Company 0.19.0: `distress` brief (calm / watch / distressed), kind `entity_distress`. Each dated event is worth
  points by severity (12 / 5 / 1) times its type's weight, halved every 90 days; score = 100 minus the points.
  Counted: 8-Ks with a high-severity item (bankruptcy 1.03 = 60 points on its own, delisting notice 3.01 and
  restatement 4.02 = 25), DOJ and FTC actions, FDA warning letters and drug recalls, CPSC recalls, WARN notices, wage
  cases and OSHA accident inspections. Trend `escalating` when the last 90 days carry 10+ points and 1.5 times the
  average 90 days before them, `easing` in reverse; `previous_score` is the score 90 days ago; `timeline` gives the
  points per 90-day window; flags include `bankruptcy_filing`, `criminal_action`, `government_lawsuit` and
  `fatality_inspection`. DOJ, FTC and CPSC join the evidence packet and `/v1/changes`.
- Public-sector 0.16.1: its `cpsc` scope is pinned to `us-consumer-products`, so the company recall series stay out.
- Skipped, with reasons: **PACER** bankruptcy and litigation dockets (paid per page). **CourtListener** (RECAP copies
  of PACER dockets): its APIs are a Free Law Project membership benefit or commercial agreement, so paid (owner,
  2026-12-11). **ftc.gov** cases and press
  releases (access denied to automated requests from the PC; Federal Register and DOJ cover the formal actions).
- Live check (2026-12-11, scratch hub): DOJ 52 series and 7 events in the last year (Walmart $50M opioid settlement,
  Amazon $2.25M FCRA settlement, Disney $10M children's privacy penalty, Lockheed $29.5M, AmerisourceBergen $1M, GD-OTS,
  UnitedHealth/Amedisys settlement); no Apple release in that year counted (they were about crimes against Apple or about
  Apple Valley), nor any fraud on Walmart or Amazon. FTC: the Boeing/Spirit AeroSystems consent agreement. CPSC: Walmart 10 and Amazon 7 recalls as
  recalling firm since 2022. With the 6.1 WARN and DOL events, Walmart scores 74 (calm, steady; an OSHA fatality
  inspection flagged), Amazon 84 (easing).
- The company card changes (it lists `distress`): re-register after deploy. No Pi `.env` change; the Pi needs a pull
  and rebuild for the new sources.
- Merged to main at 7f9c739 (branch pmic/distress, 6b1b27a). Deployed on MainNet 2026-12-11: `pmic-hub`, company
  0.19.0 and public-sector 0.16.1, all healthy. MainNet relay (company, 03:46Z): Walmart's distress brief 83/100,
  calm, steady, flag fatality_inspection, from the OSHA and wage events already on the hub; DOJ, FTC and CPSC events
  arrive after the Pi pulls and rebuilds. Company card re-registered by the owner on MainNet 2026-12-11: tx
  DD1632FBC4124C004C2D056AEEED31022035FB06A7FCD2FC59AB44BC20D6A42C, block 1,047,660; the on-chain card matches the file
  (3,552 bytes).
- Fix (Pi check, 2026-12-12): company recall events did not arrive because `cpsc` already had an events watermark
  from its national recalls, so only newer recalls were read as events (the monthly company counts were fine).
  `cpsc` now has `events_version: 2`, so the next run reads the full event window once. Collector-only: Pi pull and
  rebuild.
- Merged at 995a3bb; Pi updated and one forced pass (`docker exec pmic-collector node bin/collect.js --force --source
  cpsc`) sent 8 company recall events. MainNet relay (2026-12-12): Walmart has 5 recall events in the year (the 4.4M
  grill brushes high), the DOJ $50M settlement is a distress driver, and the DOL sources are current again. Batch 6.2
  done.

## Workforce signals: company 0.18.0, public-sector 0.16.0, supplier 0.6.1 (2026-12-11)

Batch 6.1 of the vertical build-out plan (R6, R8). Owner's choice (2026-12-11, "proceed as recommended"): WARN for
California and Texas first; DOL wage-and-hour and OSHA with the existing DOL key; H-1B/LCA tested from the Pi.

- Hub sources `warn`, `dolwhd`, `dolosha` (`lib/adapters/warn.js`, `lib/adapters/dol.js`), all free:
  - `warn`: California EDD's weekly WARN workbook (current program year only; earlier years are PDFs, so California
    history builds from the first run) and the Texas Workforce Commission dataset on data.texas.gov (since 2019).
    Sites of one notice are summed; the same notice under two names (RTX and Collins Aerospace) counts once.
  - `dolwhd`: Wage and Hour Division cases (DOL API v4, `DOL_API_KEY`), dated by the end of the findings period;
    dates in the future (a 3021 typo) are dropped. `dolosha`: OSHA inspections opened at the company's establishments.
  - The key rides in the query string (`X-API-KEY`), now redacted from every logged and cited URL. Without the key the
    DOL series are skipped as `missing_key`; a 429 marks the rest of that run failed without more calls.
- `config/workforce.json`: name patterns per registry company (WARN regex; DOL LIKE patterns, which are
  case-sensitive, so each spelling is listed) and five series per company: `warn:<co>:workers_monthly`,
  `warn:<co>:notices_monthly`, `dolwhd:<co>:backwages_monthly`, `dolwhd:<co>:cases_monthly`,
  `dolosha:<co>:inspections_monthly` (130 series). State totals `warn:us-ca|us-tx:notices_monthly|workers_monthly`
  come from `config/regions.json` through a new per-metric `codes` filter and `category`.
- Events: `layoff_notice` (each company notice; state notices of 250+ workers), `wage_violation` (cases with
  $10,000+ back wages or penalties, or any H-1B violation), `workplace_accident` (accident and fatality/catastrophe
  inspections).
- Company 0.18.0: `workforce` brief (stable / normal / stressed) with those events; WARN and DOL in the evidence
  packet, `/v1/changes` and `/v1/correlate` (new domains `layoff` and `labor_enforcement`).
- Public-sector 0.16.0: the state WARN series are in scope; `hazard-exposure` and `/v1/exposure` list hazard event
  types only, so layoff notices never read as hazards. Supplier 0.6.1 inherits that filter.
- Skipped, with reasons: **H-1B/LCA disclosure data** (DOL OFLC files return 403 from both the PC and the Pi; the USCIS
  employer hub is now a Tableau dashboard and its CSVs end at FY2023). Partial H-1B coverage comes through WHD cases
  (`h1b_violtn_cnt`). **New York and Washington WARN** (dashboard only, no file). PACER stays out (paid).
- Live check (2026-12-11, scratch hub): WARN 56 series, 320 observations, 53 events (Apple 147 workers, Netflix 553,
  Amazon 242, Disney 159, JPMorgan 244 in Texas, RTX). DOL: 450 wage-and-hour and 225 OSHA observations and 24 events
  (Walmart 259 OSHA inspections and 12 accident or fatality inspections since 2024-12, Amazon 150 and 10) before the
  API answered 429 after about nine companies per dataset; the limit lasted several minutes. Each DOL run therefore
  resumes with the first company the last one did not reach (kv `cursor`), and the DOL sources run every 6 hours.
- Pi: add `DOL_API_KEY` to `~/pmic-src/pmic/.env` (same value as `pmic\.secrets\hub.env`), then rebuild the collector.
- Merged to main at c807cf7 (branch pmic/workforce, f32db26). Deployed on MainNet 2026-12-11: `pmic-hub`, company
  0.18.0, public-sector 0.16.0 and supplier 0.6.1, all healthy. The company card changed (it lists `workforce`) and
  needs re-registration; the public-sector card is unchanged. Company card re-registered on MainNet 2026-12-11: tx
  666B0FCD1FC8E220FCFA8CD0EAFC416E8F2D4ED4BB7DA81040CCA1B023C0AD08, block 1,047,623 (3,542 bytes on chain, the file's
  exact content). Pi updated the same day (DOL_API_KEY added, rebuilt; collector loop started with 1,978 series). MainNet relay (company, 03:17Z): Walmart's workforce brief 57/100,
  normal, 5 of 5 inputs, 12 cited OSHA and wage events from the Pi's first pass.

## Exposure for locations, portfolios and suppliers: public-sector 0.15.0, supplier 0.6.0 (2026-12-11)

Batch 5.2 of the vertical build-out plan (R2). Owner's choices (2026-12-11, "proceed as recommended"): served by the
public-sector and supplier packs; state score with county evidence; portfolios of up to 100 locations, optionally
value-weighted.

- Public-sector 0.15.0: `POST /v1/exposure {location} | {locations}` (`packs/lib/exposure.js`). A location is an address,
  a point or a region; it is placed by `packs/lib/geocode.js` (US Census Geocoder: state and county; NRCan geolocator
  and geographical names: province; all free and keyless, cached a day, not stored) and scored with its region's
  `hazard-exposure` brief. Evidence lists its own county's dated losses first. A portfolio gets a value-weighted score,
  the most exposed locations and a breakdown by region. Unplaced locations are reported, never fail the call.
- Supplier 0.6.0: `/v1/supplier/profile` and `/v1/supplier/score` carry `hazard_exposure` for the state on the
  supplier's USAspending record; it never changes the supplier score or its snapshot history. The bundle borrows the
  public-sector vertical (`exposure.vertical_from`), inlined by `ops/package-psm.js`.
- NFIP events store counties as `{fips, claims}`; the county match reads both that and plain FIPS strings.
- Live geocoder checks (2026-12-11): Bethesda MD to Montgomery County, Houston and Puerto Rico points to their
  counties, Toronto, Winnipeg and a Kelowna postal code to their provinces. The NRCan geolocator answers HTTP 500 now
  and then: one retry, then the postal code alone.
- Cards: public-sector 3,899 bytes (description 2,043 of 2,048 characters), changed, needs re-registration; supplier
  unchanged (its OpenAPI describes the new block).
- Merged to main at 4c32b33 (branch pmic/exposure, b062327). Deployed on MainNet 2026-12-11: public-sector 0.15.0 and
  supplier 0.6.0, both healthy; no hub or Pi change. MainNet relay (supplier, 13:43Z): Lockheed Martin's profile carries
  hazard_exposure for Maryland (39, elevated, 7 dated storm-loss events). Public-sector card re-registered on MainNet
  2026-12-11: tx 8F2499704A7909E22A683EB8A57CD91F638C18CB7AA250A526AB7C12A3E40D15, block 1,046,825 (3,899 bytes on chain, the file's
  exact content).

## Hazard and loss by state and province: public-sector 0.14.0 (2026-12-11)

Batch 5.1 of the vertical build-out plan (R2). Owner's choices (2026-12-10): states with county detail plus every
Canadian province and territory; served by the public-sector pack; NOAA Storm Events for dated losses.

- `config/regions.json`: 56 US states and territories and 13 Canadian provinces and territories, expanded by
  `lib/catalog.js` into region entities (`us-tx`, `ca-bc`; the 12 states the macro pack already reads keep their
  entity) and 517 hazard series. Earthquake series only where quakes happen (20 states, 10 provinces).
- New sources, all free and keyless: `nfip` (OpenFEMA NFIP Redacted Claims v3: claims and paid amounts by state and
  month of loss; the two newest paid months are left out until claims close), `stormev` (NOAA NCEI Storm Events, one
  gzipped CSV per year read weekly: events, property and crop damage, deaths and injuries; months after NCEI's newest
  are left out, not zeroed), `eqcanada` (Earthquakes Canada, magnitude 3+ by province), `eccc` (Environment Canada
  warnings, daily snapshot of zones under a warning) and `cwfis` (CWFIS active fires and hectares, daily snapshot).
- Existing sources gain state detail: `fema` (declarations per state, an event per state with its county FIPS),
  `usgs` (magnitude 3+ per state from the place name; 4.5+ is an event), `nifc` (incidents and acres grouped by
  state; fires of 10,000+ acres are events with county FIPS).
- Dated loss events on each region: NFIP same-day clusters of 10+ claims (counties and FEMA's flood event name), storm
  episodes with $1M+ damage or a death, large fires, quakes, orange or red Canadian warnings. County FIPS ride on the
  events for Batch 5.2's location-to-entity link.
- Public-sector 0.14.0: brief `hazard-exposure` (`entity_composite`; `{vertical, entity_id}` with us-tx, ca-bc or a
  name such as Texas), `recent_events` as its evidence; regions in `/v1/evidence-packet`, `/v1/changes` and
  `/v1/watch`. Packs: a metric may carry its own series template (`{ENTITY}`); a region's `verified` subject is a
  jurisdiction (`jurisdiction:iso-3166-2:US-TX`). Card 3,748 bytes; needs re-registration.
- Skipped: the Canadian Disaster Database (open, but its last entry is from 2022) and insured-loss data for Canada
  (no public feed). CWFIS answered 502 on 2026-12-10; its adapter follows the layer's published fields and is
  unverified live until the service is back.
- Live run on a scratch database (2026-12-11): every source but CWFIS parsed real data; 189 NFIP clusters, 396 storm
  episodes (through 2026-08), 338 state declarations, 138 large fires, 238 state quakes and 45 Canadian quakes in the
  event window.
- Merged to main at f526a28 (branch pmic/hazards, d08cb80). Deployed on MainNet 2026-12-11: `pmic-hub` and
  `pmic-public-sector-signals` 0.14.0, both healthy. Card re-registered on MainNet 2026-12-11: tx
  5E791370F127570CE3CE94CB4A23DB94BF7FDD757D823E2E997F5771386DABB3, block 1,046,201 (read back on chain at 03:13Z,
  3,748 bytes, identical to the file). Waiting on the Pi update (`git pull`, rebuild) so the new series are collected
  and pushed. No MainNet app wallet for this pack, so no relay test.
- Backfill (2026-12-11): the Pi's first run stored per-state FEMA, USGS and NIFC events for only the last 14 days, because
  those sources already had an event watermark. Sources may now carry `events_version` in `sources.json`; a bump makes the
  next run read the full event window once (fema, usgs and nifc are at 2). Collector-only change: Pi `git pull` and rebuild.

## Watches and webhooks: company 0.17.0, pharma 0.14.0, public-sector 0.13.0, crypto 0.10.0, macro 0.13.0 (2026-12-10)

Batch 4.2 of the vertical build-out plan (R18).

- `POST /v1/watch` on every pack with briefs (`packs/lib/watch.js`), with `/status`, `/refresh`, `/feed`, `/renew` and
  `/delete`: up to 25 targets for 30 days, each re-checked every 6 hours (owner's choice, 2026-12-09: briefs and new
  events, one `/v1/watch` family, every 6 hours). A brief target (`{vertical, entity_id?}`) alerts on a score move of
  `alert_on.score_move` points (default 10, either way), a label change, or a risk flag raised or cleared; a brief whose
  status is not ok reports only new flags. An events target (`{entity_id}`, on packs with `/v1/changes`) alerts on new
  dated events at or above `alert_on.min_event_severity` (default medium), deduplicated across checks. Alerts go to the
  watch's feed and, signed, to its webhook, with the supplier monitor's address checks, signing and retries (reused,
  unchanged). The supplier pack keeps `/v1/supplier/monitor`.
- Pharma 0.14.0 gains `POST /v1/changes` (openFDA, ClinicalTrials.gov, FDA warning letters; its companies and the
  us-drug-market and us-fda-compliance topics), so its watches can follow events. `/v1/changes` entity resolution is
  now one function shared with the watch.
- Deploy: every brief pack mounts a named volume on `/var/lib/pmic-watch` (`package-psm.js`, `Dockerfile`); health
  answers carry `watches` (active watches, targets tracked, webhooks pending, checks due).
- Listings: OpenAPI paths and a `Watch` schema on the five brief packs; each card lists the watch family in one short
  form and one description sentence. Crypto and pharma cards are now stored minified with the short attestation note
  to stay under 4 KiB; pharma's card also lists `/v1/changes`. Card sizes: company 3,531, crypto 3,580, macro 3,884,
  pharma 3,665, public-sector 3,538 bytes; all valid. Re-registered on MainNet 2026-12-10 (each card read back on chain
  at 02:47Z, byte-identical to its file):
  - company: tx 67A042B0A7441FEDF76747B3EAAF20DA249AF6783C9F2DE574A314CA99D0C294, block 1,044,747
  - pharma: tx 58B5B1E22EF2C843478CA01F9DB2F173455152423B4A1EEB3189782B04311662, block 1,044,748
  - public-sector: tx 11A0F17576B3FFDF9A90DA8ECA9D4DA73967F642D442967987B60738481DBD30, block 1,044,750
  - crypto: tx 40DCD072694163CAF02D4452F58B26DE928399653B5AF502BB7A5F4519848675, block 1,044,751
  - macro: tx C0609504A66F5AE61DA5A1D17F598723498818C775BFCD876E71A73CB8D5178E, block 1,044,753
- Deployed on MainNet (merge fe21ae4); all five healthy. Relay test 02:37Z: a company watch (Pfizer filing-risk brief
  and events) and a pharma watch (Pfizer events, drug-shortages brief) created, refreshed and deleted, all 200.
- Tests: `test/watch.test.js` (6) and a pack test through a real hub; PMIC 212/212.

## Public-sector card: `/v1/changes` listed (2026-12-09)

- The public-sector card now lists `POST /v1/changes` (served since 0.12.0, Batch 2.4) in its route notes and a one-line
  description sentence: what is new since a date, for a topic or a registry company's federal awards (3,322 bytes,
  valid). No pack code changed and no redeploy is needed. Re-registered on MainNet 2026-12-09: tx
  9B106A6A8E084FC90D4CEF8A90236F9C46C216BCE273CB2A3CFEADAF72B26332, block 1,044,676 (card read back on chain: same
  content as the merged file, 4a0a559). No routes are pending on
  any card now (`CARD_PENDING_ROUTES` is empty).

## Event correlation: company 0.16.0, supplier 0.5.0 (2026-12-09)

Batch 4.1 of the vertical build-out plan (R16).

- Hub `POST /v1/correlate` (`lib/correlate.js`): one registry company's dated records across domains (SEC 8-K, Form 4,
  13D/13G; FDA recalls, shortages, warning letters, approvals; stopped trials; product recalls; federal awards; supplier
  score moves; Wikipedia attention spikes) grouped into clusters of two or more domains within `window_days`. Each
  pairing carries its base rate across all registry companies over the past year (rare, uncommon, common); recent
  clusters set an early-warning level (none, watch, elevated). Every cluster is labelled a correlation, not causation.
  Award matching is shared with `/v1/changes` (`awardMatcher`).
  Supplier score moves count only between full scores: provisional ones are skipped (found in the first live run,
  where an 80 -> 75 move during the DOL API outage raised Pfizer's early warning).
- Supplier pack: a UEI the registry does not hold (none of its companies has one yet) is looked up on USAspending and
  its recipient name resolved in the registry (`matched_on` ends `_via_usaspending`); found live with Lockheed's UEI.
- Packs: `POST /v1/correlate` on the company pack (`entity_id`) and the supplier pack (`supplier`), with a v3
  `verified` block (`forCorrelation`): one finding per cluster citing its records (owner's choice, 2026-12-09:
  company and supplier only; clusters with base rates).
- Cards: the company card now lists `/v1/changes` (pending since Batch 2.4) and `/v1/correlate` (3,315 bytes); the
  supplier card lists `/v1/correlate` (4,090 bytes, trimmed to stay under 4 KiB). Both valid. Re-registered on
  MainNet 2026-12-09: company tx 71FD102491C8EDB3C4FFEEBCE849D3A205DC7E17B7C7AE84B1E651D9C0ED6FA2, block 1,043,987;
  supplier tx 3A24EBF49CC8F0C319F25B331602E1AACB5DC14F16B980DC8D0D44C2D5FE32EC, block 1,043,988 (both cards read
  back on chain at 13:49Z). The public-sector card keeps `/v1/changes` pending.
- Deployed on MainNet (merges 410f84b and a5c2dca). Relay test 13:47Z: Pfizer 200 (early warning watch, 10 clusters);
  supplier `ZFN2JJXBLZT3` 200, resolved to `lmt`.
- Tests: `test/correlate.test.js` (4), a pack test through a real hub, and a supplier field check; PMIC 205/205.

## Supplier Intelligence pack 0.4.0: supplier monitor (2026-12-09)

Batch 3.4 of the vertical build-out plan (R1, R18, R21).

- `POST /v1/supplier/monitor` and `/monitor/status`, `/refresh`, `/feed`, `/renew`, `/delete`
  (`packs/lib/supplier-monitor.js`): watch up to 25 suppliers for 30 days; each is re-scored every 12 hours and a
  change past the watch's thresholds is a signed webhook (HMAC-SHA256) and a feed event. Every answer shows when each
  supplier was last scored; refresh re-scores up to 3 on demand (owner's choice, 2026-12-09: the monitor stays on
  this service, a watch lasts 30 days per create or renew relay, and a customer can pay for a fresher read).
- Webhooks: https, port 443, public addresses only, checked again at connect time; no redirects; retries 1 min to 6 h.
- Watches persist on a named volume (`pmic-supplier-signals-data`, added by `ops/package-psm.js`); the image makes
  `/var/lib/pmic-supplier` for it.
- Card changed (new routes in the description and notes; 4,059 bytes, valid). Re-registered on MainNet 2026-12-09:
  tx 12A0C41071B30195531E0EED85D2D129A4E605266A31577CAEDB3BB714D70975, block 1,043,338.
- Deployed on MainNet (merge 1f920d9). Relay test 02:47Z: create, status, refresh, feed and delete all 200.
- Tests: `test/supplier-monitor.test.js` (10); PMIC 200/200.

## Supplier scores through a source outage (2026-12-09, queue 0.10.1)

- Checked live after the 0.3.0 deploy: the Department of Labor API answered HTTP 502 to every request (every
  dataset, with or without a key), so 19 of the 24 scores in the queue's first supplier bundle were provisional.
  The pack handled it as designed (provisional, recheck_later, never a cleaner score); the queue then waited 12
  hours to ask again.
- pocket-confidential-queue 0.10.1: provisional scores are asked again every hour; a full score from the last 3
  days stands in for a provisional or failed one, labelled (`scored_at`, `carried_over`). The supplier-screen job
  (branch `supplier-screen`) shows both labels.
- Pack: an OSHA gap now says when the DOL API answered with an error (with its HTTP status) rather than "did not
  answer". No card change.

## Supplier Intelligence pack 0.3.0 (2026-12-08)

Batch 3.3 of the vertical build-out plan (R1, R17): the supplier score with evidence packets, and SourceProof and
Pocket Confidential connected.

- `POST /v1/supplier/score {supplier, from?, to?, verify?}` (`packs/lib/supplier-score.js`): 100 minus 40 per
  severe, 15 per warn and 5 per watch flag from compliance and financial-risk; each side capped at 50; an exact
  screening-list match caps it at 20. Bands low, moderate, elevated, high; decision, confidence and coverage of the
  four record sets (screening list, EPA, OSHA, SEC). No score without the screening list; `provisional` under three
  sets or when a set did not answer this time (an outage never reads as a cleaner score).
- Evidence packet: the shared `verified` block in envelope v3 (method `pmic-supplier-score/1`): each record as
  evidence (authority, retrieval and observation time) and each flag as a finding citing the records behind it.
  New subject namespace `company:sam-uei:<uei>` for suppliers with no SEC CIK (`docs/envelope/README.md`).
- SourceProof: a ready `POST /v1/verify` request for every finding whose record is a web page; with `verify: true`
  the pack checks up to three on `http://sourceproof-backend:8080` (`SOURCEPROOF_URL`, set by `ops/package-psm.js`)
  and grades their evidence (supported = valid, contradicted = invalid).
- Pocket Confidential: queue 0.10.0 adds a `suppliers` part to its reference bundle (the score of each federal
  supplier among the companies PMIC Company and Pharma follow; MainNet), and the worker's new `supplier-screen`
  job (branch `supplier-screen` in organiccryptoyyc/pocket-confidential) matches a buyer's sealed supplier list
  against it. The job needs a Liskov policy publish (the owner's step) before the queue lists it.
- Card: the score route, and "12 U.S. sanctions and export lists" (trade.gov's list has 12 since CAPTA). The card
  changed, so it needs re-registration (the owner's step in PSM).
- Tests: `test/supplier-score.test.js` (6), a queue test for the suppliers part, and the worker's
  `test/supplier-screen.test.ts` (2).

## Name lookup and /v1/changes summary (2026-12-08, PNF report)

- Hub registry: a company name no longer has to be the full legal name. "Holding" and "Holdings" are
  dropped like "Corporation", so "Booz Allen Hamilton" now matches "Booz Allen Hamilton Holding
  Corporation". When there's still no exact match, a name that starts with every word sent is used
  (`matched_on: "name_prefix"`; whole words, at least 4 letters). Two or more such entities answer
  `ambiguous_identifier` with candidates, never a guess. Needs a `pmic-hub` redeploy.
- Portal descriptors: `summary` is a string on briefs and an object of counts on `/v1/changes`; the
  one outputSchema now allows both. The schema test calls `/v1/changes` with a real entity (it failed
  on the old descriptor with PNF's exact error). PNF re-pulls the descriptors. 184/184.

## Supplier Intelligence pack 0.2.0 (2026-12-08)

Batch 3.2 of the vertical build-out plan (R1 with R5 data): two more routes on `pmic-supplier-signals`.

- `POST /v1/supplier/compliance` (`packs/lib/supplier-risk.js`): name screening against trade.gov's Consolidated
  Screening List (OFAC SDN and non-SDN lists, the BIS Entity, Denied Persons, Unverified and Military End User lists,
  State's ITAR debarred and nonproliferation lists; read daily, about 26,000 entries), EPA ECHO facility compliance
  and penalties, and OSHA inspections and violations through the Department of Labor API.
- `POST /v1/supplier/financial-risk`: SEC XBRL indicators, distress 8-K items and late-filing notices, going-concern
  mentions and federal dependence. No composite score yet (Batch 3.3).
- Checked live against the real sources: OSHA citations OSHA withdrew (`delete_flag`) are left out and counted as
  `withdrawn_citations` (15 of Lockheed Martin's 44 in the window were withdrawn, including both "repeat" ones); an
  8-K item 3.01 filing is read before it is flagged, so a voluntary move to another exchange (SAIC, NYSE to Nasdaq,
  2024) is `info`, a listing-rule deficiency stays `warn`, and an unreadable one stays `warn` and says so.
- Optional source credentials: `DOL_API_KEY` and `PMIC_SEC_USER_AGENT` from `pmic\.secrets\hub.env`, passed to
  the supplier pack's compose file by `ops/package-psm.js`. Missing ones make that section `not_checked`.
- Skipped, per the standing rule: SAM.gov exclusions (key) and PACER dockets (paid; Batch 6.2).
- Listings: the card lists the two new routes, so it changed and needs re-registration (the owner's step in PSM);
  OpenAPI and portal descriptor describe the new sections.
- Tests: `test/supplier-risk.test.js` (8) against fakes shaped like each source.

## Supplier Intelligence pack 0.1.0 (2026-12-08)

Batch 3.1 of the vertical build-out plan (R1): a new paid service, `pmic-supplier-signals`, with three routes.

- `POST /v1/supplier/profile`, `/v1/supplier/contracts` and `/v1/supplier/relationships` (`packs/lib/supplier.js`),
  answered live from USAspending.gov (recipient profiles and hierarchy, prime awards, spending by agency and NAICS,
  FFATA subawards) and GLEIF, with the hub registry (`POST /v1/resolve`) for identifiers. All free, no key.
- Packs server: a bundle with no verticals serves only its own routes; its selftest is a live profile.
- Listings: card, OpenAPI, portal descriptor, SAGE entry and health-check entry for the new service (other cards
  unchanged). The card is new, so it needs a registration on MainNet (the owner's step in PSM).
- Portal descriptor: one outputSchema for every route with nothing required, as the other packs since the portal
  schema fix (a health or version answer has no `supplier`).
- Tests: `test/supplier.test.js` (8) against a fake USAspending and GLEIF.

## Portal schema and CPI history (2026-12-07)

- **Portal descriptors (all 5 packs):** the Agentic Portal applies one `outputSchema` to every route of a
  service, so a `POST /v1/verticals` answer (also a PNF health check) and `/v1/overview` were refused for lacking
  the brief's `vertical`/`status`/`summary` (pmic-public-sector-signals `supplier-schema-violation`). The
  descriptor schema now requires nothing and leaves `status` open; field types are unchanged. The openapi spec
  keeps the strict Brief schema on `/v1/brief`. Cards unchanged (no on-chain update). New test: every route's
  answer and an error body pass the portal schema.
- **CPI history:** `fred:CPIAUCSL` moves to the `slow` retention class (10 years), so `POST /v1/inflation/adjust`
  accepts months back to late 2016 again, including its own published example (`from: "2020-01"`). It had a
  rolling 800 days (2024-10 onward). Scores are unaffected (they use a 365-day window).

## Change detection; company pack 0.15.0, public-sector pack 0.12.0 (2026-12-07)

Batch 2.4 of the vertical build-out plan: "what changed since?" for one entity, from what the hub already keeps.

- **Hub `POST /v1/changes`** (`lib/changes.js`) for one entity and a window of up to 400 days:
  - `data_changes`: each series that got a new period, by when the value first arrived (`fetch_time`), with the newest
    value, the value before the window, `change_pct` and `new_periods`; `period_before_window` marks a backfilled
    period older than `since`.
  - `revisions`: values the source changed inside the window (`observation_revisions`), old and new.
  - `events`: event time in the window, or first fetched in it (`reported_late`).
  - `awards` (`awards: true`): USAspending and SAM.gov award events naming the entity, matched on UEI when the
    registry has one, else on the exact name or legal name with suffixes dropped (a subsidiary under another name is
    not included, and the answer says so).
  - `answer_changes`: snapshot-history rows (Batch 1.2) that changed in the window, with the changed fields (up to 25
    paths, old and new values); the first recording is never a change, and history starting after `since` is noted.
- **Packs**: `POST /v1/changes {entity_id, since, until?, limit?}` on the company bundle (its four sources, awards,
  answers) and the public-sector bundle (its topics; any registry company's awards). `since` also takes 7d/30d/90d/365d.
  Envelope v3 with findings for high and medium events, awards and revisions.
- **Listings**: the route is in the OpenAPI and portal files; the cards are unchanged (`CARD_PENDING_ROUTES` in
  `build-listings.js`) until the next registration. 163/163 tests.
## SEC quarters from year-to-date filings (2026-12-07)

- Most companies file their cash flow statement year to date (6 and 9 months). SEC frames only three-month facts,
  so operating cash flow, capex, buybacks and dividends had a quarterly value for Q1 alone: Lockheed Martin's 2026
  operating cash flow stopped at March while its other inputs reached September.
- `quarterly()` in `lib/adapters/sec.js` keeps every SEC-framed quarter and fills each missing one from the
  company's own facts: an unframed three-month fact as it is, else the year-to-date value less the previous one in
  the same fiscal year (Q4 = full year less nine months). Restated values replace originals. Derived values carry
  `detail.derived` naming the two filings.
- Income statement items gain the Q4 quarters SEC leaves unframed. Collector-side only (the Pi); the hub and packs
  are unchanged. The next pass refills the whole retention window.

## Company coverage: 26 companies; company pack 0.14.0 (2026-12-06)

Batch 2.2 of the vertical build-out plan: the Company pack grows past 14 companies, starting with the suppliers found
in Batch 2.1.

- **Twelve federal contractors**: Lockheed Martin, RTX, General Dynamics, Boeing, Northrop Grumman, Huntington
  Ingalls, McKesson, Cencora, Humana, Booz Allen Hamilton, SAIC and CACI. These are the largest US-listed parents
  of federal contract recipients in USAspending from December 2025 to November 2026. Optum's parent, UnitedHealth,
  was already covered; private recipients (TriWest, Fisher Sand & Gravel, SpaceX, national laboratory operators)
  have no SEC filings.
- **Where each identifier comes from**:
  - CIK from SEC `company_tickers.json`.
  - CUSIP from the SEC Official List of Section 13(f) Securities, 2026 Q3. Microsoft's CUSIP in that list matches
    the one already configured.
  - LEI, legal name and register number from GLEIF, found by the ISIN built from the CUSIP (`gleif_isin_matches_cusip`;
    all 12 are active).
  - Wikipedia article titles checked as canonical (not redirects).
- **Skipped metrics**: `skip_metrics` comes from the XBRL frames each company reports since 2024. GD, NOC and
  Cencora report no interest expense, and Boeing no interest expense or buybacks. SAIC has no fiscal-year interest
  expense. CACI pays no dividends.
- **Industries**: aerospace_defense, government_services, health_care (Humana, as UnitedHealth) and
  pharma_distribution (McKesson, Cencora). The distributors are deliberately not `pharma`, so the FDA and
  ClinicalTrials.gov feeds stay with the drug makers, and the Pharma pack does not cover them.
- **Series**: 1,327 in the catalog (SEC 742, Wikipedia 52, fails-to-deliver 26, 13F 52). On the Pi's next run the
  13F windows are read once more, about 950 MB, to backfill the new CUSIPs.
- **Company pack 0.14.0**: the 26 entities, evidence packets and resolution by LEI, CIK, CUSIP, ISIN, register
  number or name; peer ranking now ranks all 26. The OpenAPI and portal descriptor list 26.
- **The on-chain card is unchanged**: the generator keeps the registered card's lead and peer-ranking question
  (14 companies) until the owner next re-registers it.
- **Tests**: new test "batch 2.2: twelve federal contractors..." in `test/packs.test.js`; the registry test checks
  every company's LEI, register number and ISIN.

## Procurement and awards; public-sector pack 0.11.0 (2026-12-06)

Batch 2.1 of the vertical build-out plan: large public contract and grant awards, US and Canada, as series, events
and a scored vertical.

- **USAspending** (no key): per month, the contract actions of $25M or more and the grant actions of $100M or more
  (new awards and modifications), from `spending_by_transaction` sorted by amount and paged until the amounts fall
  below the line. Four series (count and value of each) for the new entity `us-procurement`, and one event per
  action with recipient, UEI, agency and the award's usaspending.gov link (1B and up is high severity, 250M medium).
  The latest four months are re-read; grant months after the last one reported (about two months) are left out,
  not counted as zero. Live on 2026-12-06: 64 contract actions in October 2026 and about 200-450 a month before.
- **SAM.gov** (new source `sam`, needs `SAM_API_KEY`, a free public key): monthly counts of solicitations
  (types o and k) and of award notices, and an event for every award notice of $25M or more (awardee, UEI,
  department, link). The key allows about 10 requests a day, so each run spends at most `SAM_DAILY_CALLS`
  (default 10): new award notices first, then the months not yet final, then older months backfilled newest first.
  Points of contact are never stored. Without the key the series are skipped as missing_key.
- **CanadaBuys** (new source `canadabuys`, no key, Open Government Licence - Canada): tender notices by first
  publication month and original contract awards (count, and CAD value) by award month, for the new entity
  `ca-procurement`, from the fiscal-year CSVs since 2022-2023. Award notices and amendments of CAD 10M or more are
  events. A year's file (20-40 MB) is parsed by the new streaming `eachCsvRow` (the full parse took 525 MB of
  heap), folded into a monthly summary and dropped; a past year is final 90 days after it ends and is not fetched
  again. Contact columns are never read into a stored field.
- **Public-sector pack 0.11.0**: new vertical `public-procurement` (higher = more large awards than usual; Canadian
  award value is a watch item, since one award, the CAD 13B icebreaker contract of August 2026, outweighs a month).
  The evidence packet covers `us-procurement` and `ca-procurement`. Both new sources are `government` authorities
  whose event date is the publication date.
- **Listings**: the OpenAPI and portal descriptor list the new vertical and sources. The on-chain card is
  unchanged: a vertical marked `card_pending` is left off the card until the owner next re-registers it.
- **Tests**: `test/batch21.test.js` and `test/stub-batch21.js`; live check on the Pi: `sh ops/probe-batch21.sh`.

## Evidence schema (envelope v3); packs 0.13.0 / 0.13.0 / 0.12.0 / 0.10.0 / 0.9.0 (2026-12-06)

Batch 1.3 of the vertical build-out plan: every material finding carries its evidence's authority, publish date,
observation date, retrieval time, hash, verification status, coverage, confidence and materiality.

- **Shared envelope**: `pocket-agentic-envelope/3` ([schema](../docs/envelope/pocket-agentic-envelope-v3.schema.json)).
  Every v2 field is unchanged.
  - Each evidence item gains `authority_type`, `published_at`, `content_hash` (`sha256:` of the raw payload) and
    `verification_status` (valid, invalid, missing, stale; null when not graded).
  - New `findings` (at most 20), placed after `evidence`. Each finding has `finding_id`, `statement`, `field`,
    `materiality` (high, medium, low), `confidence`, `coverage {sources_cited, sources_expected, coverage_pct}`,
    `verification_status` and `evidence_refs`. Verification is rolled up from the cited evidence: any invalid makes
    it conflicted, all valid makes it verified, some valid makes it partially verified.
  - v3 is opt-in: `verified-core.js` emits v3 only when a service passes `findings`. The other seven services take
    the new core unchanged and still answer v2 byte for byte (their tests pass as before), so none of them needs a
    redeploy.
- **Packs** (all five): the block is now v3.
  - **Brief findings**: the headline (the summary, citing every input) and one finding per scored input, heaviest
    first. An input's materiality is its share of the scored weight: a quarter or more is high, a tenth or more is
    medium. Watch items are low.
  - **Other findings**: overviews have one finding per scored brief. Event feeds and evidence packets have one per
    cited record with a medium or high severity event. Token risk has one per covered token (high is high,
    elevated is medium).
  - **Evidence**: an authority type for every hub source (a test checks all 44 have one). The retrieval time and
    raw-payload SHA-256 come from the hub's `/v1/explain` provenance. Verification status is the series' signed
    cross-check from the answer's own `attestation` block. `published_at` is the event date only where that date
    is the publication (SEC filings, the Federal Register, FDA warning letters, Congress, release calendars, 13F);
    otherwise it is null.
  - **Subject**: a company's block now lists its `lei` and `isin` beside `sec_cik` (the gap left by Batch 1.1).
- **Hub**: `POST /v1/events` rows carry `raw_sha256`.
- **Evidence packet**: each item carries `raw_sha256` beside `evidence_hash`. Item hashes and `packet_hash` are
  unchanged.
- **Listings**: the openapi describes the v3 block. Cards are unchanged, so nothing needs re-registering.
- **Not done**: no publish date for series (the hub does not record release times). Findings for the other seven
  services come when each opts in.

## Entity snapshot history; packs 0.12.0 / 0.12.0 / 0.11.0 / 0.9.0 / 0.8.0 (2026-12-06)

Batch 1.2 of the vertical build-out plan: what each service said about each registry entity, kept over time.

- **Hub**: new table `entity_snapshots` (migration 010) and `lib/history.js`.
  - `POST /v1/snapshots/record {service_id, entity_id, kind, as_of?, payload}` stores an answer only when it differs
    from the same service's previous answer for that entity and kind. Otherwise the latest row's `last_seen_at` and
    `seen_count` move.
  - Per-call fields are dropped before hashing and storing: the `verified` envelope, `attestation`, request ids,
    generation times, cache flags, `entity_resolution` and version stamps. So a new row means the answer changed.
  - `POST /v1/history {entity_id, service_id?, kind?, from?, to?, at?, limit?, include_payload?}` lists versions
    newest first, with `coverage` per service and kind. `at` returns the answer in effect at that time.
  - Every read re-hashes the stored payload. A mismatch reads as `hash_mismatch` with no payload.
  - `entity_id` takes any identifier the registry resolves (Batch 1.1).
  - Both routes need the hub token. History is hub-only: the Pi never pushes it.
- **Retention**: new class `snapshots`, 1,095 days. The daily maintenance pass prunes by `last_seen_at` and always
  keeps the latest version per entity, service and kind.
- **Packs**: every answer about one entity is recorded after it is sent, without being awaited, so a failure never
  changes or delays the answer.
  - Recorded: entity briefs (`brief:<vertical>:<horizon>`), overviews (`overview:<horizon>`) and the default
    evidence packet (`evidence-packet:default`, no filters, first page).
  - Not recorded: filtered packets, raw routes and briefs without an entity.
  - `PMIC_SNAPSHOTS=0` turns recording off. Routes and cards are unchanged.
- Not covered yet: Agent Trust (domains, addresses), Prediction Market Intel (markets) and TCS-6 (protocols) feed
  entities that are not in the registry yet. They join through the same record route once their entities are
  registered (Batches 2.3, 2.4 and 8.2).
- Deploy: `pmic-hub` first (migration 010 runs on start), then the packs. Never register or stake `pmic-hub`.

## Master entity registry; packs 0.11.0 / 0.11.0 / 0.10.0 / 0.8.0 / 0.7.0 (2026-12-06)

Batch 1.1 of the vertical build-out plan: one entity_id for every identifier we hold.

- **Hub**: new `POST /v1/resolve {id, scheme?} | {ids: [...], scheme?}` (`lib/registry.js`). An LEI, SEC CIK
  (with or without leading zeros), CUSIP, US ISIN, ticker, company-register number
  (`registration:<GLEIF RA code>:<number>`), FDA firm or sponsor name, or company name resolves to one entity_id.
  A bare value is checked against each scheme's shape and check digits; `lei:`, `cik:` and the other prefixes pin the scheme.
  A name shared by two entities answers `ambiguous_identifier` with the candidates, never a guess. One id: the entity
  or a 400. A list (at most 100): resolved and unresolved side by side. Needs no database, so it answers before the
  first collect. `POST /v1/entities` now carries each entity's `identifiers`.
- **New config** `config/entity_ids.json`: for the 14 SEC companies, the LEI and the company-register number (GLEIF
  `registeredAt`/`registeredAs`) read from api.gleif.org on 2026-12-06. GLEIF LEI data is CC0 1.0, confirmed on GLEIF's
  LEI Data Terms of Use page. 13 of the 14 LEIs are cross-checked: GLEIF lists the ISIN built from our CUSIP under the
  LEI. Exxon has no common-stock ISIN in GLEIF's mapping, so it is matched on exact legal name and New Jersey
  incorporation (`lei_check` records which). The hub refuses to start if two entities claim one identifier or a
  check digit fails.
- **Packs** (all five; they share `packs/server.js`): `entity_id` takes the pack's own id or any identifier the
  registry resolves. When resolution was needed, the answer adds `entity_resolution {input, entity_id, matched_on}`.
  An identifier of a company the pack does not cover is now `entity_not_covered`, naming the company (was
  `unknown_entity`). An identifier nobody knows is still `unknown_entity`. The `entity` block on company briefs adds
  `identifiers {lei, cik, isin}`, so the Company and Pharma packs report the same LEI and CIK for Pfizer, Lilly and
  J&J. Against a hub without `/v1/resolve`, a pack answers exactly as before.
- **Listings**: openapi and portal descriptors describe the resolvable `entity_id` (the enum became a description
  that lists the ids) and the `entity_resolution` field. Cards are unchanged: nothing to re-register.
- Planned, not loaded: UEI (SAM.gov, Batch 2.1), FDA FEI and chain addresses are accepted schemes with no values yet.
- Deploy: `pmic-hub` first (new route and config file), then the packs. Never register or stake `pmic-hub`.

## Collector: three upstream changes (2026-12-04)

- **Pocket indexer** (`pokt:*`, 8 series): data.pocket.network dropped the generic `blocks { aggregates { sum } }`
  field (HTTP 400 since about 2026-11-30). Weekly relays now come from `getBlockStatsJson(bucket: "week")`
  (same totals: checked against a block-by-block sum for one hour, exact match); the last-block staking counts
  are unchanged. The indexer also caps query complexity at 150 now, so 12 weeks per request (20 scored 161);
  a live backfill from 2025-06 returned all 78 weeks.
- **BEA release calendar** (`releases:major_releases_next_30d`): the .ics moved from `/index.php/news/...` to
  `/news/schedule/ics/online-calendar-subscription.ics` (old path HTTP 404).
- **Senate lobbying filings** (`lda:*`): lda.senate.gov was retired after 2026-06-30, so `lda.gov` is now tried
  first. lda.gov currently answers HTTP 403 (Akamai "Access Denied") to our IP from both the Pi and the PC,
  although its docs allow anonymous calls; the two series stay `unavailable` (never guessed) until that clears
  or a free LDA key is registered.
- Not changed: OECD CLI (HTTP 500 on 2026-12-04 13:46Z, answers 200 from the Pi and the PC since) and five FRED
  series (HTTP 404 at 13:30Z, 200 since) were upstream blips; the collector's backoff retries them.

## Packs 0.9.2 / 0.5.2 / 0.8.2 / 0.6.2: errors say how to fix the call (2026-11-21)

The first 24 hours of route counts showed one automated caller walking the whole crypto API about
6 times an hour; about 10 of its calls failed (unit converter, brief without a vertical, explain
without a series id, signals list). A 400 already named the fix in prose; an agent needs it as
data. Every 4xx now adds, where known: `field`, `valid` (the accepted values), `see` (the route that
lists them), for series ids `valid_count` and `valid_sample` (12 real ids), for the unit converter
`valid_units`, and on every route an `example` body that works as sent. A 404 lists the routes the
service answers (and no longer echoes markup from the path). `code` and `message` are unchanged, so
existing callers are unaffected; the openapi `Error` schema documents the new fields. Cards unchanged.

## Packs 0.9.1 / 0.5.1 / 0.8.1 / 0.6.1: hourly route counts (2026-11-20)

The chain shows one outside app polling pmic-crypto-signals about every 11 minutes since 2026-11-09
(~125 relays a day, against ~2 a day on the other packs), but not which route or brief it asks for.
Every pack now counts its calls per UTC hour (`packs/lib/usage.js`): the route, plus the brief
`vertical` or signal `series_id` once validated against the pack's own lists, and the status class,
with a count and average handling time. Health and version probes count as `probe`; unknown paths as
`unmatched`, so no caller text reaches the log. Nothing about the caller is kept (no address, header,
body or app id). One JSON line per finished hour goes to stdout, plus the unfinished hour on shutdown:
`docker logs pmic-crypto-signals-backend 2>&1 | grep '"usage"'`. Responses are unchanged; patch bump on
all five packs (company 0.9.1, pharma 0.9.1, crypto 0.5.1, macro 0.8.1, public-sector 0.6.1); cards
unchanged (build-listings: card_changed false).

## Packs 0.9.0 (company and pharma): /v1/events says what it searched (2026-11-19)

A caller asked whether an empty lookup says what it checked. `/v1/events` returned `count: 0` with no
sources, so "nothing happened" and "we didn't look" read the same. Every `/v1/events` answer now carries
`searched`: the filters applied, and per source that can hold events for that entity (the bundle's
`evidence_packet.sources` rules) its `events_returned` and `status` (`checked_ok`, `empty`, `stale`,
`failed`, the same rule as the evidence packet), plus `complete` and notes. The route now refuses unknown
fields with a 400: `{entity: "pfe"}` used to be ignored on pharma, returning every event unfiltered.
Additive otherwise; cards unchanged. Crypto, macro and public-sector packs have no events route and stay
at their versions.

## Price bank replica on pmic-hub (TCS-6 Build B, 2026-10-10)

The Pi's shared price bank (`tcs6-pi-collector/pricebank`) is the canonical source of USD prices;
the hub keeps a read-only replica. The Pi pushes Ed25519-signed, checksummed, versioned batches to
`POST /ingest/pricebank` (through the existing `/pmic-ingest` route; the signature is the credential,
checked against `PRICEBANK_PUBLIC_KEY`). The hub refuses unsigned, tampered, older or stale batches
and keeps the last good version. Readers use `POST /v1/prices` (bearer as for every `/v1` route);
prices older than `max_age_s` (default 6h) come back as gaps, never served stale. Migration 005 adds
the `pricebank_rows` table. No card or registration change: `pmic-hub` stays deploy-only.

## openapi.json drops `nullable` again (2026-10-10)

85638f0 typed `score`, `label` and `trend_basis` in `openapi.json` as `{type, nullable: true}`. Plain JSON
Schema validators ignore `nullable`, so an `insufficient_data` brief (score null) fails a spec read that way,
which is what PNF's gateway did on 2026-10-06. Those three fields now carry no type in `openapi.json` again;
`portal-descriptor.json` keeps the typed `["integer","null"]` / `["string","null"]` lists PNF validates
against. The test no longer honours `nullable` and fails if any `openapi.json` contains it. Cards unchanged
(no on-chain update).

## Typed score, label and trend_basis (2026-10-07)

PNF rebuilt the gateway outputSchema for company, pharma and macro from `portal-descriptor.json` (minus its
top-level `required`, since the same schema also checks health and version answers); all three passed 10 of 10
paid calls. Their follow-up: `score`, `label` and `trend_basis` were untyped, so a non-null value of the wrong
type would also pass. Now:

- `score`: `["integer", "null"]`, minimum 0, maximum 100. `label` and `trend_basis`: `["string", "null"]`.
- `portal-descriptor.json` keeps JSON Schema type lists (what PNF validates). `openapi.json` is OpenAPI 3.0.3,
  which has no type lists, so it gets `{type, nullable: true}` (`oas30()` in `build-listings.js`).
- Every code path already emits whole-number scores (`Math.round`, or 100 minus whole-number filing penalties),
  so live answers are unchanged; the strict test checks every brief, company and horizon against both schemas.
- New test: wrong types (`"59"`, `59.5`, `101`, `-1`, a numeric label, a boolean trend_basis) are rejected.
- Cards are unchanged (no on-chain update). PNF re-reads `portal-descriptor.json` for the five packs.

## Portal response schema (2026-10-07)

- PNF's portal returned 502 UPSTREAM_ERROR on 10/10 company and pharma test calls after it added
  response schemas for those two services (2026-10-06 11:25 UTC). Macro, with no portal schema yet, passed.
- Likely cause: the portal descriptors' example `responseSummary` was a hand-condensed summary with the
  wrong types (entity, watch, citations and recent_events as strings; inputs and confidence as numbers).
  A schema built from it rejects every real answer.
- Fix: the portal descriptor's `outputSchema` is now the full Brief JSON Schema (same as openapi.json,
  no `nullable`), and every example keeps the real types. A test checks each example and every brief
  against it. No card change and no redeploy; PNF needs to rebuild their schema from the new descriptor.

## Declared response schema fix (2026-10-06)

- PNF forwarded a gateway alert: a `pmic-company-signals` response "failed its declared schema and
  was refused" (supplier-schema-violation). The declared schema is the OpenAPI spec the card links to
  on the `main` branch. Its Brief schema used OpenAPI 3.0 `"nullable": true` on `score`, `label` and
  `trend_basis`; a plain JSON Schema validator ignores that keyword, so any `insufficient_data` brief
  (score null; for example interest-coverage for Pfizer or investment-cycle for the banks) failed.
- Those three fields now carry no type constraint, only a description, in all five specs. A new test
  checks every brief for every company in every bundle against the Brief schema strictly.
- The specs are served from `main`, so the fix reaches the gateway when `main` is updated.

## Crypto service (2026-10-06): pmic-crypto-signals 0.1.0

- Owner's call: a full crypto service with no aggregator or exchange data. Sources:
  - `chainrpc`: public chain state through Pocket Network's own public RPC endpoints
    (`https://<chain>.api.pocket.network`, free, keyless, production use allowed). USDT and USDC
    `totalSupply()` on Ethereum, Base, Arbitrum, Polygon, Avalanche and Optimism at the start of each
    week (archive calls, so a year of history), Tron and Solana read weekly from now on (the public
    endpoints answer "latest" only), Uniswap v3 `slot0()` prices for ETH and BTC at 00:00 UTC daily,
    and `eth_feeHistory` base fees and block fullness for Ethereum, Base and Arbitrum. Native issuance
    only, so bridged copies are not counted twice. Values already read are kept (kv), so after the
    first pass (about 1,500 calls) each pass reads only new days and weeks.
  - `cftc`: Commitments of Traders, Traders in Financial Futures, CME Bitcoin and Ether (public domain).
  - `pokt`: the indexer query now also returns supplier stake, validators, validator stake and
    gateways at the end of each week.
- Verticals: stablecoin-supply, crypto-liquidity (rebuilt without DefiLlama), futures-positioning,
  crypto-prices, network-fees, pokt-network-health, pokt-staking. Tools: `POST /v1/tools/address`
  (EIP-55 with a built-in keccak-256, bech32/bech32m for Pocket, Cosmos and Bitcoin, base58check for
  Bitcoin and Tron, Solana) and `POST /v1/tools/units` (exact, BigInt).
- Held for a terms check: Snapshot governance and Pyth oracle feeds.
- PC probe (2026-10-06): Avalanche and Optimism public endpoints are not reliably archive nodes
  ("no block", "state is pruned"), and Arbitrum fee history is not kept, so those read the latest
  block weekly (supply) or daily (fees) from now on; the EVM total with history is Ethereum, Base,
  Arbitrum and Polygon. RPC error answers are retried (another node usually answers).
- Registered on MainNet 2026-10-06 (owner approved in PSM): add-service 689195FD...745D (1,000
  POKT), supplier stake update BD48077C...0F76 (same 60,000 POKT, 7 services).

## DefiLlama removed (2026-10-06)

- DefiLlama's terms forbid commercial use and republishing of its data without permission, so it
  should not have been used (caught by the owner). The `crypto-liquidity` vertical is removed from
  `pmic-macro-signals` (0.5.1, 26 verticals) and the source from the collector.
- New `purged_sources` list in `config/sources.json`: on the next start, the Pi and the hub delete
  every stored row of a purged source (observations, revisions, scores, derived values, fetch logs,
  series, source) and its raw payload folder, instead of letting it age out.
- Crypto liquidity returns in the planned crypto service, built on on-chain reads (token contract
  supply) through Pocket's public RPC endpoints.

## Packs batch 4 (2026-10-05): 24 verticals, 16 new sources, no new registration

- The owner's list (2026-10-05): the 14 suggested verticals plus crypto-liquidity, food-inflation,
  investment-cycle, climate-anomaly, travel-demand, imf-outlook, rulemaking, medicare-providers,
  settlement-fails (replaces short-interest) and nonprofit-finance, then economic-calendar,
  leading-indicators, institutional-ownership, fda-enforcement, legislation and
  environmental-compliance; public-safety dropped. 24 verticals, 60 in the four services.
- Probed live from the PC (2026-10-05), all free with no paid key: the Pocket Network indexer
  (data.pocket.network GraphQL), DefiLlama, NIFC WFIGS (ArcGIS), NOAA NCEI Climate at a Glance, TSA
  checkpoint numbers, IMF WEO (api.imf.org SDMX; imf.org and data.imf.org block scripts), Federal
  Register, CMS Medicare Monthly Enrollment, SEC fails-to-deliver zips, the BLS and BEA release
  calendars (iCalendar), OECD composite leading indicators (sdmx.oecd.org, CC BY 4.0), the FDA warning
  letter table, Congress.gov (laws with DEMO_KEY; bill counts need an api.data.gov key), EPA ECHO
  enforcement cases, and 17 new BLS series. The IRS Form 990 extracts (2018-2024) and the SEC 13F data
  sets were parsed from the real files on the PC. The FRED state series and ISRATIO are checked from
  the Pi (`ops/probe-batch4.sh`) because FRED times out from the PC.
- `pmic-macro-signals` 0.5.0 (+8): `pokt-network-health` (weekly estimated relays, staked suppliers
  and apps; claimed relays as a watch item), `crypto-liquidity` (stablecoin supply, DeFi TVL),
  `supply-chain-pressure` (BLS PPI truckload, deep sea, air freight, transportation services;
  inventories-to-sales and the freight index as watch items), `food-inflation` (CPI food at home,
  away from home, meats/poultry/fish/eggs, dairy), `state-labor` (12-state table: unemployment and
  payroll growth from FRED), `imf-outlook` (8-country table: WEO growth, inflation, unemployment,
  government debt including next year's projection), `economic-calendar` (how ordinary the latest
  CPI, payrolls, unemployment, GDP, consumer spending, PPI, job openings and retail sales prints
  were, plus `upcoming_events`: the next major BLS and BEA releases in UTC) and `leading-indicators`
  (8-country table of OECD composite leading indicators).
- `pmic-company-signals` 0.5.0 (+5): `shareholder-returns` (buybacks, dividends),
  `interest-coverage` (new ratio operating income / interest expense; banks leave interest expense
  out), `investment-cycle` (capex, new ratio capex / revenue), `settlement-fails` (SEC
  fails-to-deliver dollar value per month; a month is stored only when both half-month files are
  out) and `institutional-ownership` (13F filers holding the stock and the value they report, per
  quarter).
- `pmic-pharma-signals` 0.5.0 (+3): `device-safety` (openFDA device recalls, Class I recalls, MAUDE
  adverse events with the same lag rule as FAERS), `drug-prices` (CPI prescription drugs and medical
  care commodities, PPI pharmaceutical preparations) and `fda-enforcement` (FDA warning letters, all,
  drug and biologic, device; letters as events, tied to Pfizer, Lilly or J&J when named).
- `pmic-public-sector-signals` 0.3.0 (+8): `wildfire-activity`, `climate-anomaly` (departures from
  the 1991-2020 normal, scored as closeness to normal via the new `score_unusualness` member option),
  `travel-demand` (TSA weekly passengers, year over year, with 800 days of history),
  `rulemaking` (final, proposed and significant rules; significant rules as events),
  `medicare-providers` (Medicare enrollment in total and in Medicare Advantage; Original Medicare as
  a watch item), `legislation` (public laws enacted and bills introduced; new laws as events),
  `environmental-compliance` (EPA cases with a milestone each month, penalty and judicial cases;
  penalties settled as a watch item) and `nonprofit-finance` (Form 990 revenue, contributions,
  assets and returns by IRS processing year).
- Swapped sources, owner informed (2026-10-05): short-interest became `settlement-fails` because
  FINRA's free data is "not intended for commercial purposes"; the NY Fed GSCPI became BLS freight
  PPIs (federal data with an API); NADAC drug prices became BLS CPI/PPI; CMS provider enrollment
  became Medicare monthly enrollment (a time series, not a provider list). OECD business and consumer
  confidence are left out because some countries' series are built from licensed surveys.
- Dropped: `public-safety` (FBI Crime Data Explorer), owner's call (2026-10-05).
- Bulk files: the 13F windows (about 85 MB each, 11 on the first run, about 950 MB) and the Form
  990 extracts (about 50 MB each, 7 on the first run, about 360 MB) are streamed line by line, read
  once, and not kept: the raw store gets their size and hash only (`bulk: true` in `ctx.get`, 10
  minute timeout). After the first run, one new 13F window a quarter and one 990 year a year.
- New keys, both optional: `CONGRESS_API_KEY` (falls back to `FEC_API_KEY`; without either, only
  laws are counted). ECHO needs a browser-like User-Agent (Node's default gets a 503).
- Pi probe (2026-10-05): every batch 4 source passed except EPA ECHO, which answered 429 after
  about 15 requests. ECHO now reads newest month first, 3 seconds apart, keeps finished months
  between passes (only the last six are re-read), and on a 429 keeps what it has and carries on
  next pass, like FEC.
- First full collect on the Pi (2026-10-05): every source ok, including 13F and Form 990. 16 SEC
  series had no data: Amazon and Netflix pay no dividends, Disney pays twice a year (no quarterly
  dividends), banks report no capex (all now in skip_metrics), and Pfizer and J&J tag dividends as
  PaymentsOfOrdinaryDividends and Lilly tags capex as PaymentsToAcquireOtherPropertyPlantAndEquipment
  (both added as fallback concepts).
- MainNet deploy (2026-10-05): the hub skipped events for entities its old catalog did not have
  (release calendar, FDA warning letters, public laws), and the push cursor had moved past them. The
  hub now answers `unknown_entities` and the Pi resends those events once the hub knows them;
  `node bin/collect.js --push --resend-events` sends every stored event again, and
  `--resend-source echo` every observation of a source (one-off repairs).
- The company selftest tried Pfizer only, which has no interest coverage (no operating income tag).
  The selftest now tries up to three companies per company vertical (`selftest_entities`).
- TSA posts each day a day or two late, so the newest calendar-complete week read short (9.5M
  instead of about 17M) and travel-demand scored 0. Only weeks with all seven days are stored now;
  the short week is revised once its days are out.
- MainNet selftests (2026-10-05): macro 27/27, company 12/12, pharma 7/7, public sector 14/14.
- Live on MainNet (2026-10-05): packs deployed with `/v1/selftest`; card updates (gas only, owner
  confirmed in PSM): macro C69D2689...9EED (sent with a wrong display name) and D13DFA45...0318
  (name restored to "PMIC Macro and Markets Signals"), company 8AEA23B4...BFA8, pharma
  64EF2D8D...8423, public sector 916C0B1B...FC05.
- Card descriptions list verticals by id only when the list with questions would go over the
  2,048-character on-chain limit (macro now does). Public sector is 2,028 characters.

## Packs batch 3 (2026-10-04): 9 verticals, 9 new sources, no new registration

- Probed live from the PC before building (2026-10-04): TreasuryDirect, OpenFEMA, USGS, NWS, CISA
  KEV, NIST NVD, CDC NSSP (data.cdc.gov vutn-jzwm) and openFDA drug shortages all answer with no
  key. The Census trade API now needs a key and EIA does too, so trade and energy come from FRED,
  which republishes both.
- `pmic-macro-signals` 0.4.0: `treasury-demand` (bid-to-cover, indirect and dealer shares, high
  minus median yield; weak auctions as events), `energy-supply` (EIA crude and gasoline stocks,
  gasoline and diesel prices; refinery use as a watch item), `trade-flows` (balance, exports;
  imports in total and from China, Mexico and Canada as watch items), `business-formation`
  (Census BFS applications, high-propensity applications, projected formations).
- `pmic-company-signals` 0.4.0: `earnings-quality` (new SEC ratios `cash_conversion` = operating
  cash flow / net income, `cash_flow_margin` = operating cash flow / revenue).
- Dropped: `innovation` (patents). The PatentsView API was shut down when PatentsView moved into
  the USPTO Open Data Portal (2026), whose API key needs a USPTO.gov account with MFA and a
  driver's licence ID check. Owner's call (2026-10-05): skip it.
- `pmic-pharma-signals` 0.4.0: `drug-shortages` (new FDA shortage and discontinuation postings
  weekly; resolved is a watch item because the FDA keeps only about 19 resolved records).
- `pmic-public-sector-signals` 0.2.0: `natural-hazards` (FEMA declarations counted once per
  disaster, USGS M4+ US region and M6+ worldwide, NWS active severe alerts as a daily snapshot),
  `cyber-threat` (CISA KEV additions and ransomware use weekly, NVD critical CVEs monthly) and
  `disease-activity` (CDC emergency department share for COVID-19, flu and RSV).
- Composite verticals take `event_types` to narrow `events_entities` (drug-shortages lists
  shortages, not the market's recalls).
- Pi probe (2026-10-05): FRED answered 404 for the EIA weekly stock and refinery series (WCESTUS1,
  WGTSTUS1, WPULEUS3) and for the Census BFS ids, so those six now come straight from the
  publishers with no key: new `eia` adapter (dnav weekly history table) and `census` adapter (BFS
  monthly CSV, US total, seasonally adjusted). Gasoline and diesel prices and trade stay on FRED.
- Live on MainNet 2026-10-05: hub and the four packs deployed with /v1/selftest health (36/36 verticals pass; macro, company and pharma over paid MainNet relays, public sector via its Beta app). Macro's description was shortened so its card stays under the 2,048-character description limit. Card updates (gas only): macro C5897E5C0EE779FFE4D26886F365F8BF6B9527C7ECA8E7D99600811F10B08101, company BE232CF93F9BA6EA1C493ADDBDF37AF0DB49708071533FD3640948F251683E80, pharma B63DC1D4A3C772309E2DB1FC21E9B97D220A86ECF85FF1B05DE1E17B06D5EE61, public sector A95B345539E771156D4C3AEA322492C7A2095DDE6925A7E409A9E608DE49F547.
- Catalog 536 -> 597 series. Tests 55/55 (new `test/batch3.test.js`, stub `test/stub-batch3.js`).
- Pi check: `sh ops/probe-batch3.sh`. Deploy: Pi rebuild, PSM Deploy `pmic-hub` and the four
  packs, then gas-only card updates for all four. No new fee.

## Packs batch 2, phase 2 (2026-10-04): 8 verticals, 11 new sources, one new service

LIVE on MainNet 2026-10-04:
- Hub redeployed (316,416 bytes, 536 series). Pi first push after the upgrade: 8,059 observations, 790 events.
- macro, company and pharma packs redeployed at 0.3.0; paid self-tests pass 24/24 verticals.
- Card updates (gas only): macro 6CFE0E8F0D9BCA5D11359733572B00E2DEE2F8ED30648D85F006E2FD071D3687, company 86757EC32A559922760484598DAAE36DA5788B436E931A8B68FAB201675CD69C (block 950580), pharma E5B5A65FA30C1695E324BCD560884A34649AC97035C8318B54785049E08E674B (block 950582).
- pmic-public-sector-signals 0.1.0 deployed (server /v1/selftest passes 3/3), registered at 100,000 compute units per relay: 1D5981C858E740D2712F04D190E0E03F298BA1435268625B3FF8F84E71EB689B (fee 1,000 POKT).
- Supplier restake 8BC2F212971CA01BE632DE887B86C0FEACCD67A9CF54E8B9BA55B5683843AC9C (block 950585): 60,000 POKT, six services (prediction-market-intel, treasury-capital-score, pmic-macro-signals, pmic-company-signals, pmic-pharma-signals, pmic-public-sector-signals), active from block 950601. pmic-hub is not on chain.
- Owner wallet 5,053.6 -> 4,052.5 POKT.

Probe fixes (after the first live run on the Pi):
- ClinicalTrials.gov: ask for StartDateType and CompletionDateType, without which starts and completions were always 0.
- Wikipedia edits: stop at the last month Wikimedia has published (about a month behind) instead of counting unpublished weeks as 0.
- ECB: policy rates (deposit, main refi) list only change dates, so the rate in force is carried forward to every weekday.
- FEC: a 429 keeps the months already read and finishes on later passes. A free api.data.gov key in FEC_API_KEY avoids the shared DEMO_KEY limit.
- Fetch errors now include the underlying reason (DNS, refused, TLS), to diagnose the USAspending failures on the Pi.
- Second probe on the Pi: all 95 series ok (FEC with its api.data.gov key). The ECB moved HICP to a new HICP dataflow in 2026 (the old ICP one is frozen at 2025-12), so euro area inflation now reads ecb:HICP.M.U2.N.000000.4D0.ANR, plus core HICP ecb:HICP.M.U2.N.XEF000.4D0.ANR (headline 3.8% and core 2.5% for September 2026, checked live).

- New collectors, all free official data with no paid license: ECB Data Portal (policy rates, euro
  STR, HICP, five euro reference rates), FDIC BankFind (bank failures), CFPB complaint database,
  Wikimedia pageviews and edits, ClinicalTrials.gov v2, CPSC recalls, NHTSA recalls (DOT open
  data), OpenFEC (Schedule E; `FEC_API_KEY` optional, DEMO_KEY otherwise), Senate LDA (lobbying;
  `LDA_API_KEY` optional), USAspending, World Bank Pink Sheet (gold, silver, platinum; the .xlsx is
  read with a small zero-dependency reader, `lib/xlsx.js`). openFDA adds food recalls. SEC adds
  Form 4 open-market purchase and sale values (each Form 4 XML read once and remembered; up to
  2,500 per pass, so the first backfill can take two passes). FRED adds the full Treasury curve,
  IMF industrial metals and Monthly Treasury Statement outlays, receipts and deficit.
- `pmic-macro-signals`: `yield-curve` (10y-3m and 10y-2y slopes, every tenor and inversion flags in
  `term_structure`), `bank-health` (FDIC failures and CFPB complaints, recent failures listed),
  `global-rates-fx` (ECB rates, euro area inflation, euro FX as watch items). `commodities` now
  scores aluminum, nickel, zinc and iron ore and watches gold, silver and platinum.
- `pmic-company-signals`: `insider-activity` also scores the dollar value of open-market sales
  (weight 2) and purchases; new `public-attention` (Wikipedia pageviews and edits).
- `pmic-pharma-signals`: `clinical-pipeline` (trial starts, active trials, stopped trials;
  completions watched; stopped trials listed). The raw routes' scope is now pinned per entity, and an
  `entity_id` filter is no longer widened by a scope entry for another entity.
- New service `pmic-public-sector-signals` 0.1.0: `product-recalls` (CPSC, NHTSA, FDA food),
  `political-money` (FEC independent expenditures, lobbying registrations) and `federal-spending`
  (USAspending obligations, Treasury outlays; receipts, deficit and eight departments watched). It
  needs one registration (1,000 POKT, owner's approval) and the supplier re-stake listing all
  services.
- Skipped on licensing grounds: Freddie Mac mortgage rates (FRED copy is copyright Freddie Mac).
- `bin/probe.js` (on the Pi: `sh ops/probe-batch2.sh`) checks every new source live into a
  throwaway database before anything is deployed.
- Catalog 417 -> 535 series.

## Packs batch 2, phase 1 (2026-10-04): 8 verticals, no new registration

- `pmic-company-signals` 0.3.0: `insider-activity` (weekly Form 4 filings against the company's own
  year, plus its latest Form 4 and 13D filings), `balance-sheet` (cash, current ratio, current assets
  and liabilities, long-term debt, total assets, each against the company's own quarters) and
  `peer-ranking` (new `peer_table` kind: rank position among the 14 companies on growth, margins and
  liquidity).
- `pmic-macro-signals` 0.3.0: `housing` (starts, permits, new-home sales, months of supply, FHFA
  prices), `consumer` (real spending and income, retail sales, card delinquencies; saving rate and
  consumer credit as watch items), and three 8-country tables: `country-risk` (6 Worldwide
  Governance Indicators), `health-systems` (life expectancy, under-5 mortality, physicians, health
  spending) and `education` (secondary and tertiary enrollment, education spending).
- Catalog 321 -> 417 series: 9 FRED series (Census, FHFA, BEA, Federal Reserve; all public domain) and
  11 World Bank indicators (WGI is CC BY 4.0). Skipped for copyright: Case-Shiller, Freddie Mac
  mortgage rates, University of Michigan sentiment. China publishes no secondary enrollment
  (`cn:SE.SEC.ENRR` skipped).
- `clinical-pipeline` and the other new collectors followed in phase 2 (above); `fiscal-health` is
  covered by phase 2's `federal-spending` (Monthly Treasury Statement outlays, receipts, deficit).
- Deploy: Pi rebuild (collects the new series), PSM Deploy for `pmic-hub` and the macro and company
  packs, then a gas-only Register service update of the two cards. No new fee.

## 0.2.0 packs and collector (2026-10-04, from the first paid relay answers)

- Driver text now matches the driver score. When a vertical reads a series in the other direction
  from the hub (import prices as cost pressure, for example), the text used to quote the hub's
  composite. It now says "Scored N/100 in this brief".
- Pharma `company-safety` scores four per-company openFDA series instead of one: recalls naming the
  firm, FAERS adverse event reports for its products, original approvals (NDA, BLA, ANDA) and, as a
  watch item, label changes. The catalog grows from 312 to 321 series (`openfda.company_feeds`).
- FAERS lag: the FDA loads adverse event reports in batches, so the newest weeks read 0 and scored as
  "calm". FAERS series now stop at the last complete week with reports. Migration 004 deletes the
  zero weeks already stored on the Pi and the hub.
- Inputs the hub knows but has never collected are listed under `pending_inputs` (flag
  `inputs_pending`) and left out of coverage, so a newly added input doesn't blank a brief's score
  before the collector backfills it.
- J&J's FDA searches also match "Janssen" (`fda_aliases` in `config/series.json`), since openFDA
  lists most J&J drugs under Janssen. Before, J&J's adverse event and label series came back empty.
- Push fix: when the Pi pushes series the hub doesn't know yet (Pi upgraded before the hub), the hub
  now names them in `unknown_series` and the Pi resends their rows on every push until accepted.
  Before, the cursor moved past them and they never arrived (2026-10-04: fixed by hand by resetting
  `push_cursor`). Takes effect after the next Pi rebuild and hub deploy.
- Deploy: Pi rebuild (collector), then PSM Deploy for `pmic-hub` and the three packs. No
  re-registration and no POKT.
- Pharma card updated on MainNet to the 0.2.0 card (Register service, gas only, about 0.16 POKT):
  tx `7A5E7FC257DC1BAC931B86E736C1104E78577DE9CF6F85294B8373EF7094D62A` (block 950479).

## Packs batch 1 (2026-10-04)

- `packs/`: 10 verticals bundled into 3 paid services to save registration fees (3,000 POKT instead
  of 10,000): `pmic-macro-signals` (7 verticals and an inflation calculator), `pmic-company-signals`
  (fundamentals, filing risk), `pmic-pharma-signals` (drug market, company safety).
- Each answer is a scored brief: 0-100 score, label, trend, drivers, risk flags, confidence and a
  citation per input (method `pmic-vertical/1.0`, in `packs/README.md`).
- Listings are generated per service (card, portal descriptor, SAGE yaml, OpenAPI). PSM folders
  are built by `node pmic/packs/ops/package-psm.js`.
- Live on MainNet 2026-10-04. Deployed on `hetzner-mainnet` (containers `<id>-backend`, relayer
  health `/healthz`); server test passed for all three. Beta was skipped by the owner's choice.
- Registered at 1,000 POKT each, 100,000 compute units per relay:
  `pmic-macro-signals` tx `13C220122C7865E33430599E3EFCDE8CE1B76784A1CBCB5BC8915F8BF53B568C`,
  `pmic-company-signals` tx `76013FFEACCA53888EE67ACD08C2D26B4BA08CA1C649A0945975C8A2BD2F074F`,
  `pmic-pharma-signals` tx `F5ABC787554042422697E628E834592EA280E2D416B41B3794A1B440F276667E` (block 950342).
- Supplier re-staked (tx `8FD22819F5E842E567E47E009050A5012E7D0592771DAC9BCA6AA86AD8E37622`, block 950343),
  stake unchanged at 60,000 POKT, five REST services active from block 950361. `pmic-hub` is not on chain.
- Paid relay tests passed on MainNet 2026-10-04 (6 of 6 HTTP 200, about 2.5-2.9 s): `/v1/verticals` and
  `/v1/brief` on each pack. Test apps, 1,100 POKT each (returned about 3 sessions after unstaking):
  owner wallet for macro (tx `0F2FC67ED6291608D7D7698FC17BDE11300724288F8668EC4883F5B65B18047D`),
  `pmic-company-app` (tx `82281EE093DE55C0A420FABA4DEE9BF6B9F29A464F14C77372A5C1B99BF1174F`),
  `pmic-pharma-app` (tx `5E949A689D60135FC705E97B585B61E1F09DCC303D07BB9A0B9201B8067BEE04`).
- Beta TestNet (2026-10-04, test POKT): registered `pmic-macro-signals` tx
  `F98DEAF59FEDFD9403A0353853C9E237E2E394745BECFA5E6CDC7DA57E0F5469`, `pmic-company-signals` tx
  `DD16E7EF052CACF00C010867E7A245815FF2B509D449F521841D5668BA43A25E`, `pmic-pharma-signals` tx
  `B034A95AF7CFC17A3C61416704C4C9A6285E67F4B8EBD676852F9B9BCF809D1F`. Beta supplier re-staked at
  https://beta.organiccryptoyyc.com (tx `EA1CFACB7B5C694FEF6F292F267092F4F526BDA208588E4DB212CB97F5BA49DE`),
  test apps staked, live relays passed. PNF stakes MainNet apps for paid use, so MainNet test apps
  get unstaked; future relay tests run on Beta.
- Known data quirk: openFDA FAERS counts for the latest weeks read near 0 because of reporting lag,
  which lifts the drug-market score. Fixed in 0.2.0.

## 0.1.0 (2026-10-04, branch `market-intel-collector`, draft PR #1)

First build: FRED, BLS, BEA, SEC EDGAR, openFDA and World Bank on a Raspberry Pi 5 (`muttb`).

- Collector, scoring (`pmic-derive/1.0`), QC, retention and the query API, with zero npm dependencies.
- Verified live on the Pi: every source parses real responses. The catalog is now 312 series after
  switching off concepts the companies or countries don't report (JPM and XOM long-term debt, JNJ
  operating income, China government expense, and others listed in `config/series.json`).
- The outlier check now runs only on recent data. Migrations 002 and 003 cleared the false alarms
  from the first backfill. The Pi ran with zero open alerts on 2026-10-04.
- Hub: `node pmic/ops/package-psm.js` builds `Downloads\pmic-hub` for PSM. It deploys to
  `hetzner-mainnet` as container `pmic-hub-backend` (API 8080, ingest 8091 behind the route
  `/pmic-ingest`). Steps are in `docs/HUB_SETUP.md`. The packager doesn't print the token.
- The hub and the pack template answer `GET /healthz`, the path PSM probes after a deploy.
