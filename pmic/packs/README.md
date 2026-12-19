# PMIC service packs

Paid Pocket services that sell scored briefs built on the PMIC hub. Related verticals are bundled
into one service, so each bundle costs one registration fee and runs one container. Batches 1 to
4 have 59 verticals in 4 services (batch 2 added 13 to the existing services and 3 in one new
service; batch 3 added 9 and batch 4 added 24 to the existing four, so no new registration fee):

| Service ID | Verticals | Needs `entity_id` |
|---|---|---|
| `pmic-macro-signals` | macro-regime, inflation, labor, rates, credit-stress, commodities, global-compare, housing, consumer, country-risk, health-systems, education, yield-curve, bank-health, global-rates-fx, treasury-demand, energy-supply, electricity (Batch 7.1), trade-flows, business-formation, pokt-network-health, supply-chain-pressure, food-inflation, state-labor, economic-calendar, leading-indicators (+ CPI inflation calculator) | no |
| `pmic-company-signals` | fundamentals, filing-risk, insider-activity, balance-sheet, peer-ranking, public-attention, earnings-quality, shareholder-returns, interest-coverage, investment-cycle, settlement-fails, institutional-ownership | yes: aapl, msft, nvda, amzn, wmt, jpm, bac, xom, pfe, lly, jnj, unh, nflx, dis |
| `pmic-pharma-signals` | drug-market, company-safety, clinical-pipeline, drug-shortages, device-safety, drug-prices, fda-enforcement, manufacturing-concentration, api-supply, company-manufacturing | company-safety, clinical-pipeline and company-manufacturing: pfe, lly, jnj |
| `pmic-public-sector-signals` | product-recalls, political-money, federal-spending, natural-hazards, cyber-threat, disease-activity, hazard-exposure (per state or province: `entity_id` us-tx, ca-bc or a name), wildfire-activity, climate-anomaly, travel-demand, rulemaking, medicare-providers, legislation, environmental-compliance, nonprofit-finance | no |
| `pmic-energy-signals` (Batch 7.1) | grid-stress (per EIA-930 grid region: `entity_id` grid-tex ... grid-us48, or a state such as TX or Texas), us-electricity, power-costs, fuel-supply | grid-stress only |
| `pmic-crypto-signals` | stablecoin-supply, crypto-liquidity, futures-positioning, crypto-prices, network-fees, pokt-network-health, pokt-staking (+ address check and unit conversion tools) | no |
| `pmic-supplier-signals` | none: `POST /v1/supplier/profile`, `/v1/supplier/contracts`, `/v1/supplier/relationships` (Batch 3.1), `/v1/supplier/compliance`, `/v1/supplier/financial-risk` (Batch 3.2), `/v1/supplier/score` (Batch 3.3), `/v1/supplier/monitor` and its status, refresh, feed, renew and delete routes (Batch 3.4), `/v1/supplier/supply-chain` (Batch 7.3), live from public records; briefs `trade-dependency` and `trade-restrictions` (Batch 7.3) | `supplier`: a UEI, LEI, CIK, ticker or exact name |

The Macro `fed-consensus` brief shows odds from Polymarket. This is an independent service: not affiliated with,
endorsed by or sponsored by Polymarket. The odds are market prices, not forecasts; they never change the score, and no
other route serves them.

All data is free and public (FRED, BLS, BEA, SEC EDGAR, openFDA, World Bank, ECB, FDIC, CFPB, Wikimedia,
ClinicalTrials.gov, CPSC, NHTSA, FEC, Senate LDA, USAspending, Treasury, FEMA, USGS, NWS, CISA, NVD, CDC,
EIA, Census, OECD, the Pocket Network indexer, NIFC, NOAA NCEI, TSA, Federal Register,
Congress.gov, EPA ECHO, CMS, IRS Form 990 extracts, SEC fails-to-deliver and 13F data sets, FDA warning
letters, BLS and BEA release calendars). Paid or
subscription sources are skipped for now; see `pmic/CHANGELOG.md`.

## What an agent buys

`POST /v1/brief {"vertical":"rates"}` returns one JSON object:

- `score` 0-100 with a `label` from the vertical's scale (for rates: easy / neutral / tight), and
  `trend` with `trend_basis`
- `summary`: one or two template sentences, no language model
- `drivers`: the inputs furthest from ordinary, with their own summaries and citations
- `risk_flags`, `confidence`, `coverage`
- `inputs`: every series with its score, how it was scored, value, changes, confidence and source
- `watch`: neutral series reported for how unusual they are, not averaged
- `citations`: a source URL for every input

`POST /v1/overview {}` returns every brief at once, in compact form (add `entity_id` for the company
bundle). `POST /v1/verticals {}` lists what the service sells. The raw scored series stay
available inside each bundle's scope: `/v1/signals`, `/v1/signal`, `/v1/explain`, `/v1/catalog`,
plus `/v1/events` for the company and pharma bundles.

`POST /v1/evidence-packet {entity_id, from?, to?, kinds?, q?, max_items?, cursor?}` (company 0.8.0, pharma 0.8.0,
public-sector 0.6.0) returns every dated, cited regulatory event for one entity in a window of up to 366 days
(default: the last 366 days), newest first, 50 per page. Each item has its date, kind, source, title, severity,
URL, the source's own fields and an `evidence_hash`; `packet_hash` covers every matching item across pages.
`coverage` has one line per source that applies to the entity (`checked_ok`, `empty`, `stale`, `failed`), so an
empty source is reported, never dropped. The bundle's `evidence_packet` block lists the entities and which hub
sources apply to each; the route reads only the hub's `/v1/events` and `/v1/sources` (code: `lib/evidence.js`).

`POST /v1/changes {entity_id, since, until?, limit?}` (company 0.15.0, public-sector 0.12.0; Batch 2.4) says what
changed about one entity since a date (`since` also takes `7d`, `30d`, `90d`, `365d`): series that got a new period,
with the newest value against the value before the window and how many periods arrived; values their source revised;
dated events in the window (`reported_late` when older than `since` but new to the hub); on the company bundle, federal
award notices naming the company and service answers about it that changed (which fields, old and new values). The
public-sector bundle answers for its own topics, and for any company the registry knows with the awards naming it.
`summary.changed` is false when nothing did. The bundle's `changes` block sets the scope; the route reads only the
hub's `POST /v1/changes`. Both cards list it (re-registered 2026-12-09); pharma has it from 0.14.0 (Batch 4.2).

`POST /v1/correlate {entity_id, since?, until?, window_days?, limit?}` (company 0.16.0; supplier 0.5.0 takes `supplier`
instead of `entity_id`; Batch 4.1, plan R16) puts one registry company's dated records from every side on one timeline:
SEC 8-K, Form 4 and 13D/13G filings, FDA recalls, shortages, warning letters and approvals, stopped clinical trials,
product and vehicle recalls, federal contract awards naming it, supplier score moves (5+ points or a band) and weeks of
Wikipedia pageviews at 3x their 12-week median. A cluster is the records within `window_days` (default 14, 1-60) of its
first record; it is reported when it spans two or more domains. Each pair of domains in a cluster carries its base
rate: how many such clusters all registry companies had in the 365 days before `until`, per company-year (under 0.2
rare, under 1 uncommon, else common). Rarer, more severe clusters rank first. `summary.early_warning` looks at clusters
that end in the last 30 days: `elevated` for a rare pairing with a high-severity record, `watch` for any rare or
uncommon pairing or high-severity record, else `none`. 10-K and 10-Q filings (scheduled) and the services' own briefs
(computed from these same records) are not counted. Every cluster says it is a correlation, not evidence that one record
caused another; every member cites its row. Companies outside the registry answer 400 `not_covered` with the list.
Code: the hub's `lib/correlate.js` (base rates cached for 6 hours); the packs only resolve the company and add `verified`.

`POST /v1/watch {targets, webhook_url?, label?, alert_on?}` (Batch 4.2, plan R18; company 0.17.0, pharma 0.14.0,
public-sector 0.13.0, crypto 0.10.0, macro 0.13.0) watches up to 25 targets for 30 days. A target is a brief,
`{vertical, entity_id?}` (entity_id when the vertical needs one, by any identifier the registry resolves), or, on the
packs with `/v1/changes` (company, pharma, public-sector), an entity's new dated events, `{entity_id}`. Each target is
re-checked every 6 hours; a target several watches share is checked once. A brief alerts (`target.changed`) when its
score moves by `alert_on.score_move` points or more (default 10, up or down), its label changes (`label_change`), or a
risk flag is raised or cleared (`flags`); a brief whose status is not `ok` reports only new flags and is never the
baseline for the next score. An events target's first check reads the last 7 days as its baseline; later checks alert
(`target.events`) on events not seen before at or above `alert_on.min_event_severity` (default `medium`; `low` adds
Form 4s and other routine filings), with awards naming a registry company on company and public-sector. Create returns
`watch_id`, `manage_token` and `webhook_secret` once. Then `/v1/watch/status`, `/refresh` (re-check up to 5 now, one
relay), `/feed` (poll instead of a webhook), `/renew` (another 30 days) and `/delete`, each with
`{watch_id, manage_token}`. Webhooks are those of the supplier monitor: https on 443 to public hosts only, no redirects,
`X-PMIC-Signature: t=<unix>,v1=<HMAC-SHA256 of "<t>.<body>">`, retried after 1 min, 5 min, 30 min, 2 h and 6 h.
Watches live in one JSON file on a named volume (`/var/lib/pmic-watch`, `WATCH_DIR`); `WATCH=0` stops the scheduler.
Code: `lib/watch.js` (it reuses the supplier monitor's webhook code). The supplier pack keeps `/v1/supplier/monitor`.
Pharma gains `POST /v1/changes` (openFDA, ClinicalTrials.gov and FDA warning-letter data and events) for this.

## Hazard exposure for locations, portfolios and suppliers (Batch 5.2)

`POST /v1/exposure` on `pmic-public-sector-signals` takes `{location}` or `{locations: [...]}` (up to 100) and an
optional `horizon`. A location is exactly one of `{address, country?}`, `{lat, lon}` or `{region}` (us-tx, ca-bc, or a
state or province name), with an optional `id` and `value` (for every location or none).

- **Placing it** (`packs/lib/geocode.js`, no key): US addresses and points go to the US Census Geocoder (state and
  county FIPS); Canadian addresses and postal codes to the Natural Resources Canada geolocator, Canadian points to NRCan
  geographical names (province). With no street match, a state or province named in the address still places it
  (`precision: region`). Geocodes are cached a day in memory and not stored.
- **Scoring it** (`packs/lib/exposure.js`): the location takes its region's `hazard-exposure` brief (score, label,
  trend, drivers, risk flags). Evidence: the region's dated loss events in the horizon, its own county's first
  (`county_events`), then the rest of the region's, highest severity first.
- **A portfolio** adds `portfolio`: the value-weighted mean score (equal weights without values), `most_exposed`
  (lowest scores first), and `by_region` with each region's share of value. A location that cannot be placed is
  `unresolved` (or `unavailable` when a geocoder is down) and is left out of the score, never failing the call.
- **Suppliers**: `/v1/supplier/profile` and `/v1/supplier/score` on `pmic-supplier-signals` carry `hazard_exposure`,
  the same brief for the state on the supplier's USAspending record. It never changes the supplier score and is added
  after the snapshot, so it never makes a new history row. The supplier bundle borrows the vertical
  (`exposure.vertical_from`); `ops/package-psm.js` ships it inlined.

## Workforce signals (Batch 6.1)

`POST /v1/brief {"vertical": "workforce", "entity_id": "wmt"}` on `pmic-company-signals` scores a company's workforce
stress against its own history: workers and notices in state WARN layoff notices (California EDD from July 2026, Texas
Workforce Commission since 2019), Wage and Hour Division cases with violations and the back wages found owed, and OSHA
inspections at its establishments. Labels: stable / normal / stressed. `recent_events` lists each WARN notice, wage
cases with $10,000+ back wages or penalties or any H-1B violation, and OSHA accident and fatality inspections.

- Companies are matched by name (`config/workforce.json`); a notice filed under an unlisted subsidiary is missed.
  Add spellings there, not in code.
- The same events feed the company's evidence packet, `/v1/changes` and `/v1/correlate` (domains `layoff` and
  `labor_enforcement`).
- State totals (`warn:us-ca:*`, `warn:us-tx:*`) are served by `pmic-public-sector-signals` through `/v1/signal` and
  `/v1/signals`; they are kept out of `hazard-exposure` and `/v1/exposure`.
- The DOL sources need `DOL_API_KEY` on the collector (the Pi's `.env`); without it they are skipped.

## Distress early warning (Batch 6.2)

`POST /v1/brief {"vertical": "distress", "entity_id": "wmt"}` on `pmic-company-signals` weighs dated events against a
company: SEC 8-Ks with a high-severity item (bankruptcy, delisting notice, restatement, impairment, auditor change),
Justice Department actions naming it as subject or target, FTC consent orders in the Federal Register, FDA warning
letters and drug recalls, CPSC recalls with it as recalling firm, WARN layoff notices, wage-and-hour cases and OSHA
accident inspections. Each event's points halve every 90 days; score = 100 minus the points. Labels: calm / watch /
distressed. The trend reads `escalating` when the last 90 days carry 10+ points and 1.5 times the 90-day average
before them; `timeline`, `escalation`, `drivers` (each dated and cited) and `risk_flags` show why.

- Companies are matched by name (`config/distress.json`); add spellings there, not in code. A DOJ release counts only
  when the company is its subject or target, so frauds on the company are not read as its own conduct.
- DOJ and FTC count announced actions only; PACER dockets are not included (paid).
- The events also feed the company's evidence packet, `/v1/changes` and `/v1/correlate` (domain `legal_enforcement`).

## Energy and grid (Batch 7.1)

Hub source `eiaapi` (EIA API v2, free key `EIA_API_KEY`) adds daily EIA-930 data for 13 grid regions and the Lower 48
(demand, net generation, demand against the day-ahead forecast, net imports as a share of demand), Lower 48
generation by fuel, nuclear capacity out of service, monthly retail electricity prices and weekly natural gas storage.
FRED's index of electric and gas utility output (`fred:IPG2211S`) is a watch item.

- `pmic-macro-signals` gains the `electricity` brief: easy / normal / strained, from Lower 48 demand, nuclear outages,
  gas storage and retail prices, with generation by fuel and the forecast miss as watch items.
- `pmic-energy-signals` (new service) sells `grid-stress` for one region (`entity_id` grid-tex, or a state: TX,
  us-tx, Texas; NE is New England, us-ne Nebraska), `us-electricity`, `power-costs` (retail prices, Henry Hub gas,
  storage) and `fuel-supply` (crude and gasoline stocks, pump prices). Regions and state aliases come from
  `config/energy.json`; the bundle's `entity_aliases` must be kept in step with it.
- EIA-930 days are Eastern-time days and preliminary for a few weeks; each pass re-reads the last 21 days.

## Drug manufacturing (Batch 7.2)

Hub source `fdamfg` (no key) reads three FDA files: the Drug Establishments Current Registration Site (DECRS, every
registered drug establishment with its FEI, country and operations; contact fields are never read), the import alert
66-40 red list (firms whose drugs are held at the border for drug GMP failures) and the quarterly Drug Master File
list, plus openFDA NDC ingredient counts per company. Company patterns live in `config/manufacturing.json`.

- `manufacturing-concentration`: diversified / normal / concentrated, from the share of registered active-ingredient
  (API) sites in China and India, their country concentration (HHI), API site count and the red list (in all, China
  and India, monthly additions). Red-list firms are events.
- `api-supply`: deep / normal / thin, from Type II DMFs filed per quarter (full history: the list keeps closed DMFs)
  and API site count; active Type II DMFs by submission quarter are a watch item (closed ones drop out).
- `company-manufacturing` (pfe, lly, jnj): resilient / normal / exposed, from the share of the company's active
  ingredients with only 1-2 outside suppliers (other holders of an active Type II DMF), the median outside suppliers
  per ingredient, and the countries and country concentration of its registered sites (matched on firm or registrant,
  so subsidiaries count). A site added or no longer registered is an event.
- DECRS and red-list totals are weekly snapshots with no history before the first pass. Their members carry
  `pending_until_scored`: until the hub has the four readings a percentile needs, they are listed under
  `pending_inputs` and left out of coverage, so the brief scores on the inputs that have history.
- The DMF workbook (about 500 MB of sheet XML) is streamed (`lib/xlsx.js` `eachSheetRow`) and read once per quarter.

## Supply chain (Batch 7.3)

Hub source `supplychain` (public domain, no key) feeds two market briefs on `pmic-supplier-signals`; the pack's new
route `POST /v1/supplier/supply-chain` builds a dependency graph live.

- `trade-dependency`: diversified / normal / concentrated, from Census goods imports (FRED copies: world and eight
  named partners, trailing 12 months): China's share (weight 2), the partner concentration (HHI across the eight)
  and the Mexico + Canada share; the share from Japan, Taiwan, Vietnam and India is a watch item.
- `trade-restrictions`: calm / normal / tightening, from monthly additions to the UFLPA Entity List (DHS, forced
  labor; weight 2) and the BIS Entity List (trade.gov Consolidated Screening List, by start date), plus weekly
  totals of those lists, the Entity List's China + Hong Kong share, OFAC SDN entities, CMIC and MEU. The weekly
  totals carry `pending_until_scored` (no history before the first pass). New UFLPA and Entity List entries are
  `uflpa_listing` and `entity_list` events on `us-supply-chain`.
- `POST /v1/supplier/supply-chain {supplier, max_subsidiaries?}`: any company with an LEI (registry id, LEI or an
  exact GLEIF legal name). GLEIF Level 2 parents and ultimate children (up to 1000 read, 300 listed as nodes,
  flagged first) as nodes and edges; every node's legal name and GLEIF other names screened against the
  Consolidated Screening List and the UFLPA Entity List (company and parents exact and partial, subsidiaries exact);
  subsidiary countries, HHI, share abroad and in China or Hong Kong; and a level: high (an exact match, or a
  subsidiary in Cuba, Iran, North Korea or Syria), elevated (similar names, a subsidiary in Russia, Belarus,
  Venezuela or Myanmar, 25% or more of subsidiaries in China or Hong Kong, HHI 5000+ with 5+ subsidiaries, or an
  undisclosed parent) or low. Adds `market_context` (both briefs) and, for pfe, lly and jnj, `fda_manufacturing`
  (Batch 7.2 site and ingredient figures). Name screening is not a clearance.
- The pack's selftest runs the supplier profile and the two briefs.
- DHS refuses data-centre addresses, so the collector pushes the parsed UFLPA list to the hub (`POST /v1/reflist
  {name: "uflpa"}` on the hub) and the pack screens against that copy (DHS directly when the hub has none). A list
  that could not be read makes the level `incomplete`, never `low`.

## UK, EU and Australia (Batch 8.1)

Five hub sources, no keys, feed two briefs on `pmic-public-sector-signals` (0.17.0):

- `international-procurement`: busy / normal / quiet. EU contract award notices on TED (weight 2), TED contract
  notices and EUR awards of EUR 100M or more, UK award notices on Contracts Finder (weight 2) and Australian
  Government contract notices on AusTender (weight 2), each month against its own history. Watch items: UK
  opportunity notices (they step down in February 2025, when most above-threshold UK tenders moved to Find a Tender
  under the Procurement Act 2023), Australian contract value and TED award notices by buyer country (Germany, France,
  Italy, Spain, Poland). Awards of GBP 50M, EUR 250M or AUD 50M or more are `contract_award` events on
  `uk-procurement`, `eu-procurement` and `au-procurement`, and the three entities are in `/v1/evidence-packet` and
  `/v1/changes`.
- `international-business-health`: healthy / normal / stressed. Company insolvencies in England and Wales (Insolvency
  Service, seasonally adjusted: all (weight 2), creditors' voluntary liquidations, compulsory liquidations,
  administrations), EU, German, French and Italian declarations of bankruptcy (EU weight 2) and business
  registrations (Eurostat `sts_rb_q`, quarterly), UK incorporations (Companies House) and Australian company
  registrations (ASIC register). Australian companies in external administration or with strike-off in progress are
  register snapshots (`pending_until_scored`). Watch items: UK companies struck off, UK register size, Australian
  deregistrations.
- Source notes:
  - `ukgov`: Contracts Finder counts are one search each, at most `CF_SEARCHES` (default 40) a run, newest months
    first; a month is final 60 days after it ends. The insolvency CSV and the Companies House CSVs are found through
    the GOV.UK search and content APIs, so a new release is picked up without a code change. Companies House releases
    before mid-2026 are quarterly and are skipped, so UK incorporations start in April 2026.
  - `ted`: one count search per series and month; eForms notices start in late 2023.
  - `austender`: per-day summaries from the OCDS API (100 releases a page), at most `AUSTENDER_PAGES` (default 250)
    pages a run, every 6 hours until the backfill is done; a day with nothing published answers HTTP 400 (errorCode
    100) and counts as zero.
  - `asic`: the monthly register file (80 MB zip) is read only when data.gov.au lists a new one; monthly registrations
    and deregistrations come from that one file, so a company that left the register since no longer counts.

## Crypto depth (Batch 8.2)

Four briefs on `pmic-crypto-signals` (0.11.0), all from public chain state through Pocket's own RPC endpoints
(`chainrpc`) and SEC filings (`sectreasury`); no aggregator or exchange data:

- `bridge-flows`: inflows / steady / outflows. ETH held on Ethereum by the Arbitrum bridge, Base's OptimismPortal, the
  OP Mainnet ETH lockbox and Polygon's Ether predicate (total, weight 2), USDC and USDT held by the OP Mainnet, Base
  and Polygon bridges, and bitcoin bridged to Ethereum as WBTC and cbBTC (total, weight 2), at the start of each week.
  Per-bridge ETH and the two BTC tokens are watch items.
- `defi-leverage`: elevated / normal / low. Aave v3 Ethereum utilization (variable debt token supply / aToken supply)
  for USDC and USDT (weight 2) and WETH, and the amounts borrowed. Amounts supplied and Lido stETH supply are watch
  items.
- `dao-treasuries`: holding / normal / drawing down. UNI, ARB, LDO and ENS balances of the Uniswap, Arbitrum, Lido and
  ENS DAO treasuries (token units). A week where a balance falls 5% or more is a `treasury_outflow` event on
  `crypto-dao-treasuries` (high severity at 15% or more), listed under `recent_events`.
- `corporate-treasuries`: accumulating / steady / reducing. Crypto at fair value at quarter end (ASU 2023-08 XBRL
  tags) for Strategy, Coinbase, MARA, Riot, Tesla and Block (their total, weight 3, counts quarters all six
  reported), with GameStop, CleanSpark, Trump Media, SharpLink, BitMine and Hut 8 as watch items. Per quarter the
  value is the larger of `CryptoAssetFairValue` and the sum of its current and noncurrent split.
- Source notes:
  - `chainrpc` gains `native_balance`, `erc20_balance` (with `outflow_event_pct`) and `ratio` series kinds. Pocket's public
    RPC allows 60 calls a minute, so each `<chain>.api.pocket.network` host is spaced 1.1 s and the Pi caps a pass at
    `CHAINRPC_MAX_CALLS` (1500, in docker-compose.yaml); values read are kept, so a first backfill finishes over two
    or three passes.
  - `sectreasury`: one company facts pull per company a week (PMIC_SEC_USER_AGENT, as for `sec`).
- Not included: scheduled token unlock calendars (Tokenomist, formerly TokenUnlocks, and Messari are paid) and
  wallet-labelling services (Arkham, Nansen: paid); both are on the paid-sources review list.

## Dossiers (Batch C.2)

Four dossiers modelled on Capital Integrity Dossier, sold by the packs that already hold the data. Each is a
disclosed multi-call product: `POST /v1/dossier/plan {kind, <input>}` resolves the subject, lists the sections it can
support (with the reason for any it cannot) and says `calls_required` before you commit: the plan call plus one call
per available section, each billed at the price of the marketplace you call through. `POST /v1/dossier/section
{dossier_id, section}` returns one section in any order, with `calls_used` and `calls_remaining`. `POST
/v1/dossier/kinds` lists them. A dossier_id is valid for 24 hours and still works after a service restart.

| Pack | Kind | Input | Sections (calls up to) |
|---|---|---|---|
| `pmic-supplier-signals` | `supplier` | `supplier` (UEI, LEI, ticker, CIK or exact name) | identity, federal_business, relationships, compliance, financial_risk, supply_chain, score (8) |
| `pmic-supplier-signals` | `counterparty` | `counterparty` (LEI, ticker or exact legal name; any company) | ownership_screening, federal_footprint, compliance, financial_risk, trade_context (6) |
| `pmic-company-signals` | `distress` | `entity_id` (26 registry companies) | distress_events, filing_risk, balance_sheet, earnings, market_signals, workforce (7) |
| `pmic-public-sector-signals` | `insurance` | `region` (US state or territory, Canadian province) | hazard_exposure, loss_events, national_hazards, public_health, cyber (6) |

A section is the same answer the pack's own route or briefs give (the supplier routes, `/v1/brief`, or the region's
dated events), read when it is called, so each carries its own `as_of`. Sections a subject cannot support are left
out of `calls_required`: a counterparty that is not a US federal recipient has no federal, compliance or
financial-risk section; a supplier with no LEI GLEIF can find has no supply chain section. Called anyway, they answer
200 with `available: false`. Kinds and sections live in each bundle's `dossiers` (engine: `lib/dossier.js`).

## How a brief is scored (`pmic-vertical/1.0`)

1. **Inputs.** Each input is a hub series with its own 0-100 composite (see `pmic/docs/SCORING.md`).
   When the vertical reads a series in the hub's direction, the hub's composite is used as is.
   When the vertical gives a different `direction`, the pack scores it from the hub's percentile
   in that direction. Examples are oil read as cost pressure, or policy rates read as tightness.
   Neutral series without a direction are `watch` items. A neutral series marked
   `score_unusualness` is an input scored 100 minus the hub's unusualness, so near normal reads
   high and extreme in either direction reads low (climate-anomaly's temperature and precipitation
   departures).
2. **Score.** The weighted mean of the input scores (weights are in the bundle file). If inputs
   holding less than half the weight have a reading, the status is `insufficient_data` and the
   score is null.
3. **Label.** 60 or more is the high label, 40 or less the low one, and anything between is mid.
4. **Trend.** Once the hub has stored scores from the start of the horizon, the trend compares the
   score then and now, using the same inputs: a change of 5 points or more is a move
   (`trend_basis: score_history`). Until then, it is the weighted vote of each input's latest
   direction, signed toward a higher score: a net share of 25% or more is a move
   (`trend_basis: input_trends`).
5. **Flags.** `inputs_pending` (an input the hub has never collected yet; it is listed in `pending_inputs` and left out of coverage), `insufficient_data`, `partial_coverage` (under 75% of weight), `mixed_signals`
   (input scores spread with a standard deviation over 20), plus inputs' stale, mismatch, outlier,
   sharp-move, extreme-level and high-severity-event flags.
6. **Confidence.** The weighted mean of input confidence, scaled down when coverage is under 75%.

**Filing risk** starts at 100. Each 8-K with a high-severity item (1.03 bankruptcy,
2.04 triggering events, 2.06 impairment, 3.01 delisting, 4.01 auditor change, 4.02 non-reliance)
costs 25 points. Each medium-severity 8-K or 13D costs 8, and any other 8-K costs 1. Routine 10-K,
10-Q and 13G filings don't count. Insider Form 4 activity is a watch item.

**Peer ranking** ranks the 26 companies on the latest value of each metric (year-over-year growth
for revenue, operating income and operating cash flow; levels for operating margin, net margin and
current ratio). Each metric gives first place 100 and last place 0, and a company's score is the mean
of its positions. It compares companies with each other, unlike every other vertical.

**Country comparison** (global-compare, country-risk, health-systems, education,
leading-indicators) ranks the 8 countries on each World Bank or OECD indicator. It gives each country
the mean of its directional scores, which compare the country with its own history.
**state-labor** is the same table for the 12 largest US states (`unit_word: "states"`); pass
`countries` as state ids such as `["us-ca","us-tx"]`.

**Economic calendar** scores how ordinary the latest headline prints were (each input is 100 minus
the hub's unusualness) and adds `upcoming_events`: the next major BLS and BEA releases, soonest
first, with UTC times.

**Inflation calculator.** `POST /v1/inflation/adjust {"amount":100,"from":"2025-03"}` works for the
months the hub holds (the first backfill is about a year, and it grows with retention).

## Supplier Intelligence (`pmic-supplier-signals`, Batches 3.1 to 3.4)

A pack with no verticals. Each route takes `supplier`: a SAM.gov UEI, an LEI, CIK, ticker or entity_id the hub
registry knows, or a company's exact name (legal suffixes ignored; no nearest-name guesses: an unmatched name is a
400 `supplier_not_found` with candidates and their UEIs). Code: `lib/supplier.js`; GLEIF reads use `lib/gleif.js`
(a copy of agent-trust's).

- `POST /v1/supplier/profile {supplier}`: name, UEI, record level (parent, child, standalone), alternate names,
  business types, small-business status, location and congressional district, parent record, obligations over the
  latest 12 months, the registry entry and the GLEIF record with its accounting parents.
- `POST /v1/supplier/contracts {supplier, from?, to?, sort?, limit?, family?}`: prime contracts with actions in the
  window (default 365 days, at most five years). Totals by agency and NAICS use the parent record, which covers the
  whole family; the award list searches the parent and up to 15 children (USAspending refuses 25 UEIs at once).
- `POST /v1/supplier/relationships {supplier, from?, to?}`: the SAM.gov family hierarchy, GLEIF parents, customer
  agencies, the primes it subcontracts to (FFATA reports naming it) and the subcontractors under its five largest
  prime contracts in the window, its own family listed apart.
- `POST /v1/supplier/compliance {supplier, from?, to?}` (Batch 3.2, `lib/supplier-risk.js`; default window five
  years): the supplier's names screened against trade.gov's Consolidated Screening List (12 sanctions and export
  lists, read once a day; exact and partial name matches), EPA ECHO facilities whose name contains the supplier's
  (significant violators, current violations, formal actions, penalties), and OSHA inspections opened in the window
  with serious, willful and repeat violations and current penalties.
- `POST /v1/supplier/financial-risk {supplier, from?, to?}` (default three years): for SEC filers (registry CIK, or
  one exact name in SEC's ticker file), indicators from the annual XBRL frames, 8-K items 1.03, 2.04, 2.06, 3.01,
  4.01 and 4.02 and late-filing notices in the window, going-concern mentions (EDGAR full-text search), and federal
  obligations as a share of revenue. Others get the federal figures and `sec_filer.status: not_a_filer`.
  Both answer `summary.flags` ({severity info, watch, warn or severe; source; text}) and list what they do not cover;
  the score is `/v1/supplier/score`.
- `POST /v1/supplier/score {supplier, from?, to?, verify?}` (Batch 3.3, `lib/supplier-score.js`): one score from
  those flags. 100, minus 40 per severe, 15 per warn and 5 per watch flag; compliance (screening, EPA, OSHA) and
  financial (SEC) each take off at most 50; an exact screening-list match caps it at 20. Bands 80-100 low, 60-79
  moderate, 40-59 elevated, 0-39 high (higher is less risk found). Coverage counts the four record sets (screening
  list, EPA, OSHA, SEC): no screening list or under two sets means no score (`insufficient_data`); under three, or a
  set that did not answer this time, means `provisional`. A private company's missing SEC filings lower confidence,
  never the score. The answer carries the evidence packet: the shared `verified` block in envelope v3, with each
  record as evidence (authority, retrieval and observation time) and each flag as a finding citing the records
  behind it (subject `company:sec-cik:<cik>`, else `company:sam-uei:<uei>`).
  SourceProof: every finding whose record is a web page gets a ready `POST /v1/verify {claim, sources}` request in
  `sourceproof.requests`. With `verify: true` the pack sends up to three (high materiality first) to SourceProof on
  the same Docker network (`SOURCEPROOF_URL`, set to `http://sourceproof-backend:8080` by `ops/package-psm.js`) and
  grades that evidence: supported is `valid`, contradicted `invalid`. SourceProof matches keywords; the result is a
  hint, and ECHO's facility pages are drawn by script, so they rarely confirm.
- `POST /v1/supplier/monitor {suppliers, webhook_url?, label?, alert_on?}` (Batch 3.4, `lib/supplier-monitor.js`): a
  watch on 1-25 suppliers for 30 days. The server re-scores each one every 12 hours (the score route above, one
  supplier at a time 5 s apart) and compares it with what the watch last saw: a fall of `alert_on.score_drop` points
  (default 10), a worse band or decision, or a flag at or above `alert_on.min_severity` (default warn) that is new,
  escalated or changed is a `supplier.changed` event. Improvements and cleared flags count only from a full read; a
  provisional read (a record set did not answer) only ever reports what got worse, and the watch keeps the old values
  otherwise. Events go to the watch's feed (newest 200) and, with `webhook_url`, to the webhook: https on port 443 to
  a public host only (checked when set and again on each delivery, against the address actually connected to; no
  redirects), signed `X-PMIC-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` with the watch's
  `webhook_secret`, retried after 1 min, 5 min, 30 min, 2 h and 6 h, then dropped (the feed keeps it).
  The answer gives `watch_id`, `manage_token` and `webhook_secret` once (the server keeps only the token's SHA-256)
  and each supplier's last score with `scored_at`, `age_hours` and `next_check_at`. A supplier another watch already
  follows starts from that score, with its own time.
  - `/monitor/status {watch_id, manage_token}`: the same view, plus webhook delivery state.
  - `/monitor/refresh {watch_id, manage_token, suppliers?}`: re-scores up to 3 now (one relay) instead of waiting;
    sources read in the last hour are reused, and a supplier scored in the last 10 minutes is not re-read.
  - `/monitor/feed {watch_id, manage_token, after_seq?, limit?}`: the events, for callers without a webhook.
  - `/monitor/renew {watch_id, manage_token, webhook_url?}`: another 30 days from now (three days before expiry the
    feed and webhook get `watch.expiring`); `/monitor/delete` removes it. Expired watches are kept a week, unchecked.
  Pricing (plan R21) rides on relays: each create, renew, refresh, status or feed call is one relay at the service's
  price. Watches live in `/var/lib/pmic-supplier/supplier-monitor.json` on the `pmic-supplier-signals-data` volume
  (`ops/package-psm.js` adds it); `SUPPLIER_MONITOR=0` stops the scheduler. Limits: 200 active watches and 300
  distinct suppliers per server. `GET /v1/health` reports `supplier_monitor` counts.

Sources: USAspending.gov API (U.S. Treasury, public domain) and GLEIF (CC0), both free with no key, read live with a
1-hour cache, so the container needs outbound HTTPS. DUNS numbers (Dun & Bradstreet data) are never returned. Every
answer carries citations and an `evidence_hash`; answers about a registry company are recorded in the hub's snapshot
history (kind `supplier:<route>`), so `/v1/changes` on the company pack sees them change. `GET /v1/selftest` runs a
live profile of the bundle's `selftest_supplier`.

Batch 3.2 sources: the Consolidated Screening List download, EPA ECHO (both free, no key), the U.S. Department of
Labor API for OSHA (free key, `DOL_API_KEY`) and SEC EDGAR (no key, but SEC fair access needs a User-Agent naming a
contact, `PMIC_SEC_USER_AGENT`). Put either line in `pmic\.secrets\hub.env`; `ops/package-psm.js` copies it into
the supplier pack's compose file (never printed). Without one, that section answers `not_checked` with the reason
and everything else works. SAM.gov exclusions (needs a SAM key) and PACER (paid) are not used.

## Files

- `bundles/<service_id>.json`: what each service sells. Edit this to add a vertical.
- `server.js`, `lib/verticals.js`: the shared engine. `lib/http.js` is the hub's copy and
  `lib/net.js` the template's.
- `ops/build-listings.js`: writes `ops/<service_id>/` with `card.json`, `portal-descriptor.json`,
  `sage-service.yaml` and `openapi.json`. Re-run after editing a bundle.
- `ops/package-psm.js`: builds `~/Downloads/<service_id>/` for PSM (card.json, service.json,
  backend/, deploy/docker-compose.yaml). It reads the hub's API token from `pmic/.secrets/hub.env`.
- Tests: `pmic/test/packs.test.js` runs all three bundles against a real hub.

## Deploy (owner steps)

1. On the PC: `git pull`, then `node pmic/packs/ops/package-psm.js`.
2. In PSM (MainNet, hetzner-mainnet), **Deploy service** each of the three. This builds and starts
   them and spends no POKT.
3. Registering each service (1,000 POKT each, check the live fee in PSM) and re-staking the
   supplier with every service listed are separate steps that spend POKT. They are the owner's
   decision. `pmic-hub` is never registered or staked.
