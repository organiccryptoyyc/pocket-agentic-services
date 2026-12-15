# Listing refresh for portal@pokt.foundation (C.1, 2026-12-13)

> **Status 2026-12-14:** sent to Jinx (PNF). Health checks **withdrawn**: Jinx noted that none of the
> gateway's REST services run active checks; with one supplier on one host a failed check cannot steer traffic,
> and each probe is a paid relay (about 3,000 POKT a day at the 30-second interval, paid from PNF's app stake and
> earned by our supplier). Do not send section 2 again unless we run more than one supplier or host. Jinx also
> asked for `pmic-energy-signals` and `pmic-supplier-signals` on Beta: registered there 2026-12-14.

Why: on 2026-12-13 the Agentic Portal's catalogue (https://agent.pocket.network/services.json) listed 12 of the 15
services our supplier serves on MainNet, and the 5 listed PMIC packs were missing 15 briefs added since their last
descriptor. PNF's `pocket-health-checks.yaml` had entries for only 2 of the 15 (`treasury-capital-score`, PR #8;
`prediction-market-intel`, PR #9). [`docs/services.md`](../../services.md) marks what is and is not on the portal;
re-run `node docs/tools/build-catalog.mjs --refresh` after PNF updates the listing.

Send from the owner's own account, in this order: open the health-check PR (section 2), put its link into the email,
then send the email (section 1) with the attachments.

**Attachments:** `C:\Users\genoc\Downloads\pnf-listing-2026-12.zip` (15 files), which holds `portal-descriptor.json` and `sage-service.yaml` for each
of the 7 PMIC packs (the same files are in `pmic/packs/ops/<service_id>/`).

Left out on purpose:
- `sourceproof`: maintained in its own repository; its listing waits for v0.2.1 (Batch 4.3).
- `pocket-confidential`: no service card in this repository to copy health checks from.

## 1. Email

**To:** portal@pokt.foundation
**Subject:** Two new PMIC services for the Agentic Portal, and refreshed descriptors for five listed ones

```
Hi PNF team,

Three requests for services on our MainNet supplier
(pokt1a0e9xlhmrpsw44upzmxqj7ct6eh7enqr7tzysx, endpoint https://agentic.organiccryptoyyc.com, REST,
owner pokt16cqt2tjzec6gsxdncl0v6k2aa7awya0wghevlw). All are 100,000 CU per relay.

1. Please list two new services on the Agentic Portal and the public gateways:

   - pmic-energy-signals, "PMIC Energy and Infrastructure Risk" (energy)
     Registered: tx AFE0DCF61FA22F66CA380A5349A3CE12AED95F583EA8862B97CA0D0379244867
     Electricity grid stress for each US grid region from daily EIA-930 data, US electricity,
     power costs and fuel supply. Callers can ask by state.
     Example: POST /v1/brief {"vertical":"grid-stress","entity_id":"TX"} -> the Texas grid region,
     75/100 "easy", 3 of 3 inputs, each cited (MainNet relay, 2026-12-12).

   - pmic-supplier-signals, "PMIC Supplier Intelligence" (government)
     Registered: tx 03AD2C9BFB5F5CD76EB55031D00D8C56A91DD84B4DC87D88FB2FAC508DB04E38
     Federal supplier intelligence from public records for any US federal contractor (by UEI, LEI,
     ticker, CIK or exact name): profile, contracts, relationships, sanctions and export screening,
     financial risk, a 0-100 score with an evidence packet, and a supply chain check of a company's
     subsidiaries against the US screening lists and the UFLPA forced-labor list.
     Example: POST /v1/supplier/score {"supplier":"caci"} -> 100/100 "low", decision pass, from
     4 of 4 record sets, each cited (MainNet relay, 2026-12-13). POST /v1/supplier/supply-chain
     {"supplier":"pfe"} -> low: 148 subsidiaries in 26 countries screened against 12 US lists and
     the UFLPA list. Its POST /v1/brief also sells two briefs: trade-dependency and
     trade-restrictions.

2. Please refresh the descriptors of five services you already list. Each now sells briefs that
   are not in its inputSchema on the portal:

   - pmic-crypto-signals: bridge-flows, defi-leverage, dao-treasuries, corporate-treasuries
   - pmic-pharma-signals: manufacturing-concentration, api-supply, company-manufacturing
   - pmic-public-sector-signals: hazard-exposure, international-procurement,
     international-business-health
   - pmic-company-signals: workforce, distress
   - pmic-macro-signals: electricity

3. Health checks: PR {{PR_LINK}} adds pocket-health-checks.yaml entries for 11 of our services
   (the 7 PMIC services plus agent-trust, brand-protection, capital-integrity-dossier and
   pokt-network-intel). Each mirrors the service card's serving.healthcheck: GET /v1/version,
   GET /v1/health and one functional check.

Attached: portal-descriptor.json and sage-service.yaml for each of the 7 PMIC services.
Every service, its routes and its briefs:
https://github.com/organiccryptoyyc/pocket-agentic-services/blob/main/docs/services.md

Happy to adjust anything. Thanks!

organic (organiccryptoyyc)
```

## 2. Health-check pull request (withdrawn 2026-12-14, kept for reference)

Target: `pocket-health-checks.yaml` in https://github.com/pokt-network/pocket-network-resources (the same file as
PR #8 and PR #9, both merged).

1. Open https://github.com/pokt-network/pocket-network-resources/edit/main/pocket-health-checks.yaml
2. Press Ctrl+End, add one empty line, and paste all of
   [`pocket-health-checks-entry.yaml`](pocket-health-checks-entry.yaml).
3. Click **Commit changes…**, then **Propose changes**, then **Create pull request** with:

**Title:** `Add health checks for 11 organiccryptoyyc agentic services`

**Description:**
```
Adds gateway health checks for 11 agentic REST services on supplier
pokt1a0e9xlhmrpsw44upzmxqj7ct6eh7enqr7tzysx, endpoint https://agentic.organiccryptoyyc.com:
agent-trust, brand-protection, capital-integrity-dossier, pokt-network-intel and the PMIC services
pmic-company-signals, pmic-crypto-signals, pmic-energy-signals, pmic-macro-signals,
pmic-pharma-signals, pmic-public-sector-signals, pmic-supplier-signals.

- Not blockchain services, so no sync_check / sync_allowance
- Each mirrors the service card's serving.healthcheck: GET /v1/version (identity),
  GET /v1/health (readiness) and one functional check
- Functional checks answered as expected through relays on 2026-12-12/13
- Same format as PR #8 (treasury-capital-score) and PR #9 (prediction-market-intel)
```

Then put the PR link into the email above before sending it.
