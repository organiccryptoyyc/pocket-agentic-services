# pocket-agentic-envelope/1 — one entity and evidence schema for every service

Status: **step 1 done (spec and mapping, owner decisions 2026-11-11); step 2 (dossier pilot, 1.7.0) built, Beta next.** Nothing here is deployed, and no service response
changes until a service's own Beta release adds the field (see [Rollout](#rollout)).

## Version 3 (`pocket-agentic-envelope/3`, built 2026-12-06, plan Batch 1.3)

Every v2 field stays as it is. v3 adds what a reader needs to weigh each claim on its own. Schema:
[`pocket-agentic-envelope-v3.schema.json`](pocket-agentic-envelope-v3.schema.json). `validate.mjs` checks v1, v2
or v3, picked by the block's `schema` value.

| Field | What |
|---|---|
| `evidence[].authority_type` | What kind of authority the publisher is for this record: `regulator`, `statistical_agency`, `central_bank`, `government`, `legislature`, `court`, `issuer_disclosure`, `registry`, `onchain_record`, `market_venue`, `standards_body`, `academic`, `aggregator`, `secondary`, `self_reported`; null = not classified |
| `evidence[].published_at` | When the publisher released the record. `observation_time` is the period it describes and `retrieved_at` is when the service read it. null = unknown |
| `evidence[].content_hash` | `sha256:<hex>` of the raw payload the service read; null = not hashed |
| `evidence[].verification_status` | `valid` / `invalid` / `missing` / `stale` (the attestation vocabulary); null = not graded |
| `findings[]` | At most 20 material findings, each with `finding_id`, `statement`, `field` (where it sits in the service's answer), `materiality` (high, medium, low), `confidence`, `coverage {sources_cited, sources_expected, coverage_pct}`, `verification_status` (verified, partially_verified, unverified, conflicted, unknown; rolled up from the cited evidence unless the service states it) and `evidence_refs` (source_refs) |

**Opt-in.** `build()` emits v3 only when the service passes `findings` (an array, possibly empty). Without it the
block is exactly v2, so one shared core serves both. Each service moves to v3 in its own release.

| Service | Envelope |
|---|---|
| pmic-company/pharma/macro/public-sector/crypto-signals | v3 since company 0.13.0, pharma 0.13.0, macro 0.12.0, public-sector 0.10.0, crypto 0.9.0 |
| agent-trust | v3 since 1.11.0 (plan Batch 2.3): every route; findings are the headline plus each check that did not pass |
| brand-protection, capital-integrity-dossier, treasury-capital-score, pokt-network-intel, prediction-market-intel, pocket-confidential | v2 (the v3 core is vendored, so their output is unchanged) |

## Version 2 (`pocket-agentic-envelope/2`, built 2026-11-29, not deployed)

From the 2026-11-29 project review: every v1 field stays as it is, and seven fields are added so an agent can tell
**risk, confidence, coverage, freshness and attestation validity apart** (they are never combined into one number)
and can never mistake an assessment for permission. Schema: [`pocket-agentic-envelope-v2.schema.json`](pocket-agentic-envelope-v2.schema.json);
the shared builder [`verified-core.js`](verified-core.js) now emits v2; `validate.mjs` checks either version by the
block's `schema` value.

| Field | What | Who fills it |
|---|---|---|
| `request_id` | `req_<uuid v4>`, new on every response (a cached answer gets a new one) | core |
| `method` | `{id, version}` of the methodology behind the assessment (null on fact-only routes) | service |
| `assessment.decision` | `pass` / `warn` / `fail` / `unknown` / null. Only where the service decides (agent-trust preflight, seller-trust); unknown never counts as pass | service |
| `freshness` | `oldest_observation`, `newest_observation` (from the evidence times), `refresh_after` (from the service's update cycle), `stale` (true only when the service itself flags an input) | core + service |
| `coverage` | `sources_cited` (evidence items before the 50 cap), `sources_unavailable` (null when not counted), `scope` | core + service |
| `limitations` | At least one line. The first is always the family line: informational only, not authorization to sign, pay or execute, not advice | core + service |
| `recommended_action` | `{code: no_action|review|recheck_later|escalate, text, authorizes_execution: false}` or null; `authorizes_execution` is `false` by schema | service |

v2 also adds the subject kind `transaction` (`transaction:<caip2>:<sha256 of the canonical call>`) and the link
relations `target_contract`, `token`, `sender`, `recipient`, `spender`, for the action-preflight Gateway.

**Rollout:** all services in one batch (Beta, owner review, MainNet), because each vendors the same core and the
portal descriptors change their schema enum from `/1` to `/2` (PNF note). Plan:
`Downloads/PMIC-verified-layer-deployment/Agent-intelligence-30-day-plan.md`.

## What it is

Every service in this repo answers a different question, but every answer has the same four parts:
**who** it is about, **when** that was true, **what** it concluded, and **which evidence** backs it. Today each
service spells those parts differently (`entity`, `domain`, `brand_id`, `address`; `citations`, `sources`,
`source_manifest`, `reasons`). The envelope is one shared spelling, added to each response as **one new optional
top-level field, `verified`**:

```json
{
  "...the service's own fields, unchanged...": "...",
  "verified": {
    "schema": "pocket-agentic-envelope/1",
    "service": "pmic-company-signals", "service_version": "0.6.0", "route": "/v1/brief",
    "subject":    { "kind": "company", "id": "company:sec-cik:0000070858", "name": "Bank of America Corp.", "identifiers": { "ticker": "BAC" } },
    "as_of": "2026-10-12", "generated_at": "2026-10-20T15:02:11Z",
    "assessment": { "status": "ok", "native_status": "ok", "score": 15, "scale": { "min": 0, "max": 100, "higher_is": "riskier" },
                    "label": "insider activity", "confidence": { "score": 98, "label": "high" }, "coverage_pct": null },
    "evidence":   [ { "source_ref": "sec:BAC:insider_form4_weekly", "publisher": "SEC EDGAR", "url": "https://www.sec.gov/...",
                      "title": "...", "retrieved_at": null, "observation_time": "2026-10-12", "source_tier": 1,
                      "rights_status": "permitted_for_derived_output" } ],
    "gaps":       [ { "field": "inputs[...]", "reason": "single_source", "impact": "no cross-source check" } ],
    "attestation_ref": null
  }
}
```

Files:

| File | What |
|---|---|
| [`pocket-agentic-envelope-v1.schema.json`](pocket-agentic-envelope-v1.schema.json) | The JSON Schema (2020-12); v2 and v3 beside it |
| [`examples/`](examples/) | One envelope per subject kind: protocol (TCS-6), company (PMIC), brand, domain (agent-trust), topic (PMIC macro) |
| [`validate.mjs`](validate.mjs) | Dependency-free validator: `node docs/envelope/validate.mjs [file ...]` |
| [`validate.test.mjs`](validate.test.mjs) | `node --test docs/envelope/validate.test.mjs` (examples pass; 13 malformed cases are rejected) |

## Rules

1. **Additive only.** The envelope never replaces, renames or reorders a service's own fields. A buyer who ignores
   it sees exactly today's response.
2. **Derived, never authoritative.** Every envelope value is copied or mapped from the service's own response. Where
   the two could disagree, the service's own field wins, and the envelope carries `native_status` so nothing is lost
   in normalization.
3. **Unknown is null, never a guess.** A service that cannot know `source_tier`, `retrieved_at` or `confidence`
   sets null. `gaps: []` means none detected, not none possible.
4. **Rights travel with evidence.** `rights_status` uses the TCS-6 vocabulary. Raw vendor payloads never go into
   `evidence`; only the citation does (`internal_only` sources are omitted from the envelope entirely).
5. **Bounded size.** At most 50 `evidence` items and 50 `links`; longer lists go behind `evidence_more`.
6. **No secrets, no personal data.** Same secret scan as every release.

## Vocabulary

**Subject IDs** are `<kind>:<namespace>:<value>`:

| kind | namespace and example | Used by |
|---|---|---|
| `protocol` | `tcs6` → `protocol:tcs6:aave` (the TCS-6 registry `entity_id`) | treasury-capital-score, capital-integrity-dossier |
| `company` | `sec-cik` → `company:sec-cik:0000070858` (canonical, owner 2026-11-11); fallback `pmic` → `company:pmic:bac` when there is no CIK; for a federal supplier with no CIK, `sam-uei` → `company:sam-uei:HGF7H89MA3D9` (the SAM.gov UEI) | pmic-company-signals, pmic-pharma-signals, pmic-supplier-signals |
| `drug` | `pmic` → `drug:pmic:<entity_id>` (an FDA application number when the hub has one: `drug:fda-appl:NDA021457`) | pmic-pharma-signals |
| `brand` | `bp` → `brand:bp:<brand_id>` | brand-protection |
| `domain` | `dns` → `domain:dns:example.com` (lowercase, IDNA/punycode) | agent-trust, brand-protection |
| `wallet` | `caip10` → `wallet:caip10:eip155:1:0xabc…` ([CAIP-10](https://github.com/ChainAgnostic/CAIPs/blob/main/CAIPs/caip-10.md)) | agent-trust, pmic-crypto-signals, TCS-6 links |
| `market` | `polymarket` → `market:polymarket:<slug>` | prediction-market-intel |
| `topic` | `pmic-<pack>` → `topic:pmic-macro:inflation` | pmic-macro, pmic-public-sector, pmic-crypto |
| `jurisdiction` | `iso3166` → `jurisdiction:iso3166:us` | pmic-macro (`countries`), pmic-public-sector |
| `network_actor` | `pokt` → `network_actor:pokt:pokt1…` | pokt-network-intel `supplier-trust` |

**Links** (`subject.links[]`) are what makes this one layer instead of ten services: a TCS-6 protocol links its
treasury wallets (`treasury_wallet` → agent-trust can answer about them), a brand links its official domains
(`official_domain` → agent-trust domain trust), a lookalike domain links back to the brand it imitates
(`lookalike_of`), and a topic links the jurisdictions it covers (`covers`, added 2026-11-11 for the PMIC country
tables).

**Assessment status** is normalized; the service's own value is kept in `native_status`:

| `status` | TCS-6 `overall_score.status` | PMIC `status` | Others |
|---|---|---|---|
| `ok` | `eligible` | `ok` | a score was produced |
| `provisional` | `provisional` | — | — |
| `insufficient_data` | `insufficient_data` | `insufficient_data` | too little evidence to score |
| `ineligible` | `ineligible` | — | — |
| `not_scored` | — | — | the route returns facts, not a judgement (lists, evidence lookups, brand findings) |

**Evidence** and **gaps** reuse the TCS-6 `source` and `data_gap` definitions field for field (TCS-6 already has the
strictest model; the others map into it). **attestation_ref** reuses the dossier's `AttestationRef`
(`evidence_manifest_hash` is renamed `payload_hash` so TCS-6's `payload_hash` maps without loss).

## Per-service mapping

Phase in brackets: the [rollout](#rollout) step in which the service gets the field.

### capital-integrity-dossier [pilot: 1.7.0, `lib/verified.js`]
`plan`, `section` and `availability` (not `entities`, which lists many protocols). Best fit: it already has
`entity {entity_id, name}` and `attestation_ref`, and it is how protocols get the block (TCS-6 stays frozen).
- `subject`: `protocol:tcs6:<entity.entity_id>`, name `entity.name`, identifiers `entity_type`, `peer_cohort`. Links:
  the snapshot's `governance.wallet_controls` with `perimeter: "include"` on an EVM chain the collector knows, as
  `treasury_wallet` CAIP-10 ids (`service: null` until agent-trust confirms coverage per chain).
- `as_of`: the TCS-6 report's `as_of`. `generated_at`: response time.
- `assessment`: **plan** carries the TCS-6 judgement the dossier is pinned to (status per the table, `score`,
  `decision_band` as `label`, `confidence`, `coverage_pct`); **section** and **availability** are `not_scored`
  (`available_share_pct` is a share, not a score).
- `evidence`: the report's `source_manifest` (first 50, `internal_only` dropped); older snapshots fall back to the
  bundle's `sources` with null tier and times. A section that cites sources lists only those; a section that cites
  none lists no evidence and points to the plan (`evidence_more` → `/v1/dossier/plan`), so the same list is not
  repeated on every paid call. `evidence_more` → `/v1/dossier/section` when the plan has more than 50.
- `gaps`: the report's `data_gaps`; availability adds each `not_valued` line as a `not_valued` gap unless the report
  already states the same reason.
- `attestation_ref`: the dossier's `attestation_ref` (`evidence_manifest_hash` → `payload_hash`; a status outside
  valid/invalid/missing/stale becomes `missing`; no attestation → null).

Phase 2 (built 2026-11-11): every service builds the block with the same vendored helper,
[`verified-core.js`](verified-core.js) (copied unchanged to each service's `lib/`; a test in each service checks the
copy is byte-identical), and keeps its own field mapping in `lib/verified.js`. The block is additive and only on
successful answers; errors carry none.

### pmic-company-signals, pmic-pharma-signals, pmic-macro-signals, pmic-public-sector-signals, pmic-crypto-signals [phase 2: company 0.7.0, pharma 0.7.0, macro 0.8.0, public-sector 0.5.0, crypto 0.4.0; `packs/lib/verified.js`]
`/v1/brief`, `/v1/overview`, `/v1/events`, crypto `/v1/tools/address`.
- `subject`: a company brief, overview or event feed is about the company: `company:sec-cik:<10-digit CIK>` from the
  hub's entity row, else `company:pmic:<entity_id>`; identifiers `pmic_entity_id`, `ticker`, `industry`, `sec_cik`.
  Every other answer is about the pack's topic: `topic:pmic-<pack>:<vertical>` (`overview`, `events` for those
  routes). A country table links each country asked for as `covers` → `jurisdiction:iso3166:<cc>`.
  `/v1/tools/address`: `wallet:evm-address:<lowercase>` for an EVM address (no chain is given), else
  `wallet:<format>:<address>`; `not_scored`.
- `as_of`: the newest `inputs[].value.as_of` / `citations[].as_of` (events: the newest `event_time`).
- `assessment`: brief `status` (`ok` / `insufficient_data`), `score`, `label`, `confidence` copied;
  `coverage_pct` = `coverage.weight_share` × 100. **`scale` is null:** a PMIC score reads against its vertical's own
  labels (a high score can mean "calm", "heating" or "spiking"), so neither "better" nor "riskier" is true across
  verticals; the label carries the meaning. Overview and events are `not_scored`.
- `evidence`: one item per input and watch series (`series_id` → `source_ref`, `label` → `title`, the hub source's
  name → `publisher`, `citation_url` → `url`, `value.as_of` → `observation_time`, the hub source tier → `source_tier`;
  tiers 1-2 are `permitted_for_derived_output`, others `pending_review`), plus citations not already listed (filing
  risk and peer tables cite by URL). Events: one item per event with a source URL (`fetch_time` → `retrieved_at`).
  Overview lists none and points to `/v1/brief`.
- `gaps`: data-quality flags only (`insufficient_data`, `inputs_pending`, `partial_coverage`, `stale_data`,
  `cross_source_mismatch`, `single_source`), on the brief or an input; each pending input; and one line when cited
  series lack a current signed cross-check (from `attestation.summary`).
- `attestation_ref`: null. A brief cites many series, each with its own signed envelope, which stay in `attestation`.

### brand-protection [phase 2: 0.1.9, `lib/verified.js`]
- `/v1/brand/scan`, `/v1/brand/lookalikes`: `subject` `brand:bp:<brand_id>`, links `official_domain` →
  `domain:dns:<d>` per `official_domains[]` with `service: "agent-trust"`; `as_of` the scan time; `not_scored`, label
  `"<findings_total> findings[, <n> high risk in this page]"`; `evidence: []` and `evidence_more` →
  `/v1/brand/evidence` with `count = findings_total`; gaps for a quick scan, a partial scan, DNS errors and
  `collector_warnings`.
- `/v1/brand/evidence`: `subject` `domain:dns:<domain>` linked `lookalike_of` the brand; `as_of` `collected_at`;
  one evidence item per lookup that answered (DNS, RDAP, CT tier 1; TLS tier 1; homepage tier 2), each failed lookup
  a gap.

### agent-trust [phase 2: 1.2.0, `lib/verified.js`]
- `domain-trust`, `brand-verify`, `seller-trust`: `subject` `domain:dns:<domain or hostname>`; score copied, scale 0-100
  `better`; seller-trust's `recommendation` is the label and `native_status`.
- `reputation`: `subject` `wallet:caip10:eip155:<1|8453|42161|137>:<address>`; `reputation_score`; `native_status` the
  route's `coverage` (`full` / `basic`) and `coverage_pct` its `score_max_possible` (100 / 35), with a gap when
  explorer signals are missing.
- `sanctions-check`: `wallet:evm-address:<lowercase>` for an address (the screening list has no chain), else
  `topic:csl-name:<url-encoded query>`; `not_scored`, label the match count.
- **Sources itemized:** each live lookup the route made is one evidence item (RDAP via rdap.org, DNS, the TLS
  handshake, the Consolidated Screening List, Blockscout or the Pocket RPC host), retrieved when the answer was
  computed (`as_of` = cache time, so a cached answer shows its real age).

### treasury-capital-score [not planned: the dossier carries protocols (owner, 2026-11-11)]
- `subject`: `protocol:tcs6:<entity.entity_id>`; identifiers `entity_type`, `peer_cohort`; links: registry wallets.
- `assessment`: status per the table; `score`, `coverage_pct` from `overall_score`; `label` `decision_band`; `confidence {score, label}` from `confidence` (0–100 already).
- `evidence`: `source_manifest` (first 50, `internal_only` dropped); `gaps`: `data_gaps`; `attestation_ref`: from `attestation` (`payload_hash`, `verification_status`).
- **Blocker:** the frozen v1 paid response schema (`methodology/tcs6_paid_response_schema_v1.json`) has
  `additionalProperties: false` at the top level, so adding `verified` is a contract change: a schema revision,
  golden-test update and owner Beta review (CLAUDE_1 §9). **Owner decision 2026-11-11: not now.** The dossier's
  `verified` block describes the same protocols with the same subject IDs. The mapping below is kept for later.

### prediction-market-intel, pokt-network-intel [optional, phase 3]
Outside the PMIC/trust/treasury/brand scope but cheap once the library exists: `market:polymarket:<slug>`;
`network_actor:pokt:<operator_id>` for `supplier-trust`, `topic:pokt:network` for the rest.

## Rollout

Every step follows the owner rules: Beta first, an owner-reviewed Beta response, then MainNet through PSM.

1. **Spec and mapping** (this folder). No deploys.
2. **Pilot: capital-integrity-dossier.** Add a small shared helper (`docs/envelope/` stays the spec; each service
   vendors a ~100-line `envelope.js` like it vendors other shared code) → minor version bump → `openapi.json` gains
   an optional `verified` property → Beta via PSM → relay test → owner review → MainNet. One card update in PSM
   (spec hash changes).
3. **Phase 2** (built 2026-11-11 as one batch): the five PMIC packs (one shared change in the pack server),
   brand-protection, agent-trust (with source capture). Beta → review → MainNet. No card update is needed: the
   cards' spec links track `main` (brand-protection and agent-trust cards pin a commit and can be refreshed later).
4. **Phase 3:** the optional services, and cross-service link checks (every `links[].service` must answer for that
   `id`). TCS-6 keeps its frozen v1 contract; protocols get the shared block through the dossier.

**PNF / portal:** the gateway outputSchemas built from our portal descriptors do not set
`additionalProperties: false` (checked 2026-11-11 on all PMIC packs, TCS-6, dossier, brand-protection and
prediction-market-intel), so an extra optional field does not break them. Send PNF a short note with each release
anyway, as for the 2026-10 typed-fields change.

## Owner decisions (2026-11-11)

1. **Field name:** `verified`. (The schema keeps its id, `pocket-agentic-envelope/1`; "envelope" is only the spec's name.)
2. **TCS-6:** no contract revision for now. Protocols get the `verified` block through capital-integrity-dossier.
3. **Company IDs:** SEC CIK is canonical (`company:sec-cik:`), with `company:pmic:` for companies without one.
