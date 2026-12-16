# Pricing tests and buyer interviews (Batch C.4)

Plan items R21 ("test pricing: $0.01 lookups up to $25–$250/month monitoring") and R23 ("check willingness to pay
before large ingestion projects"). This kit is for the owner: what the evidence says today, three pricing tests to
choose from, and a buyer interview kit whose results decide the Phase 5–7 gates.

## 1. Where we stand (2026-12-13)

**Usage.** Settled relays on our supplier `pokt1a0e9…zysx`, MainNet, from the Pocket indexer
(`data.pocket.network`), sessions ending after block 1,039,800 (2026-12-06 15:08 UTC) up to block 1,048,940
(2026-12-13 02:00 UTC):

| Service | Outside relays | Outside POKT | Own test relays |
|---|---:|---:|---:|
| pmic-company-signals | 68 | 1.36 | 38 |
| pmic-macro-signals | 63 | 1.26 | 4 |
| pmic-public-sector-signals | 52 | 1.04 | 5 |
| pmic-crypto-signals | 39 | 0.78 | 6 |
| pmic-pharma-signals | 37 | 0.74 | 10 |
| agent-trust | 20 | 1.68 | 9 |
| treasury-capital-score | 16 | 0.32 | 1 |
| capital-integrity-dossier | 14 | 0.92 | 3 |
| prediction-market-intel | 14 | 0.28 | 1 |
| pocket-confidential | 13 | 1.06 | 6 |
| pokt-network-intel | 12 | 0.24 | 2 |
| brand-protection | 11 | 0.22 | 0 |
| pmic-supplier-signals | 0 | 0 | 32 |
| pmic-energy-signals | 0 | 0 | 1 |
| **Total** | **359** | **9.90** | **118** |

- About 55 outside relays a day, from 12 outside apps: one per listed service, all the gateway's. As in Phase 0,
  the chain cannot show how many agents or buyers are behind them, or whether they are the gateway's own checks.
- Supplier and energy have no outside relays because they are not on the Agentic Portal yet (request with Jinx).
- **No paying customer can be named yet.** Volume this low cannot test a price change by itself; the interviews
  are the main evidence, and the chain numbers are the check afterwards.

**Prices today.**

| Where | Price | Set by |
|---|---|---|
| Agentic Portal, PMIC briefs, brand-protection, TCS, PNI, prediction markets | $0.005 per call | PNF, at listing |
| Agentic Portal, agent-trust, capital-integrity-dossier, pocket-confidential | $0.025 per call | PNF, at listing |
| On chain, PMIC services | 100,000 compute units = 0.02 POKT per relay | owner, in PSM |

On-chain price per relay = compute units × 200,000 / 1,000,000 uPOKT (MainNet parameters, fetched 2026-12-13
02:44 UTC). Compute units can be 1 to 2,097,152 per relay and change at the next session.

**The monitoring gap.** A 30-day watch on 25 suppliers (or 25 briefs) is one call to create and one to renew, so
today it costs $0.005–$0.025 a month on the portal, against R21's $25–$250 a month. Pocket prices a service per
relay, not per route, so monitoring cannot cost more than a lookup inside the same service.

**The gates.** Phases 5 (insurance), 6 (distress and workforce) and 7 (supply chain and energy) were to open only
after this check. Their first products were built anyway (Batches 6.x, 7.x and the C.2 dossiers). So the gate
decision is now: **keep investing** (paid data sources, more entities, pilots) **or pause** each phase, written under
its phase heading in the plan with the interview evidence as the reason.

## 2. Pricing tests (owner chooses)

| Test | What changes | Cost to run | What it tells us |
|---|---|---|---|
| **A. Lookup price point** | Ask PNF to list the supplier routes and dossier sections at $0.01 (R21's lookup price) instead of $0.005/$0.025 | An email to Jinx; no chain change | Whether outside volume holds at $0.01, once supplier is listed |
| **B. Monitoring as its own service** | Register `pmic-supplier-monitor` at a higher price per relay; a watch create or renew is one relay | 1,000 POKT registration fee (live, 2026-12-13) + a code split | Whether anyone pays a monthly-level price for alerts |
| **C. Dossier as one price** | In interviews and on the pilot page, quote a full dossier as one price (supplier: 8 calls) instead of per call | None | Whether buyers think per dossier or per call |

**Recommended order:** C and A now; B only if at least 3 interviewees in one segment pick a monthly price of $25 or
more for monitoring (section 3). B costs 1,000 POKT and work, so it should follow evidence, not lead it.

**How to read a test.** Compare outside relays per service for 14 days before and 14 days after, using the query in
section 5. Fewer than about 10 outside relays a week for a service is too few to tell anything; say so rather than
call a result.

## 3. Buyer interviews

**Who.** Five to eight conversations per segment, roles not names. Each segment maps to a phase gate:

| Segment | Example roles | Products to show | Gate |
|---|---|---|---|
| Insurance and reinsurance | catastrophe or exposure analyst, underwriting data lead, MGA product lead | insurance dossier, hazard-exposure brief, /v1/exposure | Phase 5 |
| Credit, distress and workforce | credit analyst, restructuring adviser, lender's portfolio monitoring, HR-risk vendor | distress dossier, distress and workforce briefs, watches | Phase 6 |
| Supply chain and procurement | federal prime's subcontract manager, GovCon compliance consultant, procurement analytics vendor | supplier and counterparty dossiers, supplier monitor, supply-chain screening | Phase 7 |
| Energy | utility or industrial energy buyer, power trader's analyst, grid-risk consultant | grid-stress, power-costs and fuel-supply briefs | Phase 7 |
| Agent builders | teams building AI agents that call paid APIs (x402 / MPP) | any brief through the portal, agent-trust | all (distribution) |

Existing contacts first, then LinkedIn and community channels where those roles gather. A first list of 15 candidate organizations and an invitation per segment are in [c4-outreach.md](c4-outreach.md). The supplier pilot kit
([supplier-pilot-kit.md](supplier-pilot-kit.md)) already covers the supply chain invitation and one-pager.

**Invitation (draft for the owner to edit and send):**

```
Subject: 20 minutes on <insurance exposure / company distress / supplier risk> data?

Hi <name>,

We run a set of data services that score public records (government, regulator and SEC data) into 0-100
risk briefs, each traced to the records behind it. One of them covers <segment problem in one line>.

I'm talking to a few people who do <role> to learn how you get this information today and what it is
worth to you. No sales pitch: 20 minutes, and you get free access for a month if it looks useful.

Would <day> or <day> work?

<owner name>
```

**Interview guide (20–25 minutes).** Take notes in the tracker below during the call.

1. **The job (5 min).** What decision do you make that needs this kind of data? How often? What happens when it is
   late or wrong?
2. **Today (5 min).** Where do you get it now (vendor, analyst, spreadsheets, nothing)? Roughly what does that cost
   a year, in money or hours? What do you dislike about it?
3. **Show one answer (5 min).** Run one live brief or dossier section for something they care about (their state,
   a supplier, a company). Ask: is this useful? What is missing? Would you trust it, and why or why not?
4. **Price (5 min).** Ask in this order, for the product they found most useful:
   - At what price would this be so cheap you'd doubt the quality?
   - At what price is it a bargain?
   - At what price does it start to feel expensive, but you'd still consider it?
   - At what price is it too expensive to consider?
   - Which do you prefer: pay per lookup, per full dossier, or a monthly plan for monitoring? Of $25, $100 and
     $250 a month for 25 watched names, which fits, and what would make the top one worth it?
5. **Commitment (2 min).** Would you use it for 30 days on your own list? Who else at your company would need to
   say yes to pay for it?

Don't argue with a price or explain it away; write down the number and the reason.

**Tracker.** One row per conversation:

| Date | Segment | Role | Today's source and yearly cost | Most useful product | Too cheap | Bargain | Getting expensive | Too expensive | Prefers | Monthly pick | Pilot? | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | | | | |

**Go / no-go rule per phase** (write the result under the phase heading in the plan):

- **Go (keep investing):** at least 5 interviews in the segment, at least 3 of them name a "bargain" price at or
  above our current price for the product they liked, and at least 2 agree to a 30-day pilot.
- **Pause:** fewer than 2 people in the segment would pay anything, or nobody agrees to a pilot. Keep the service
  running as it is (it costs little to serve), but add no paid sources or new entities for that phase.
- **Unclear:** fewer than 5 interviews. Keep going; do not decide on two or three conversations.

## 4. Ask for the gateway operator

The Phase 0 note says the gateway operator is the one source that can say how many agents are behind our relays.
Add this to the next message to Jinx:

```
• Could you share, for each of our services, how many distinct portal callers (wallets or API keys) made calls in the
  last 30 days, and how much of our relay volume is the gateway's own health checks? It tells us whether our
  per-call prices are being tested by real agents.
```

## 5. Re-running the usage numbers

Settled relays for our supplier since a block height, from the Pocket indexer (public, no key):

```
{ eventClaimSettleds(first: 1000, filter: { supplierId: { equalTo: "pokt1a0e9xlhmrpsw44upzmxqj7ct6eh7enqr7tzysx" },
    sessionEndHeight: { greaterThan: "1039800" } }, orderBy: SESSION_END_HEIGHT_ASC) {
    pageInfo { hasNextPage endCursor } nodes { serviceId applicationId sessionEndHeight numRelays claimedAmount } } }
```

POST it as `{"query": "..."}` to `https://data.pocket.network/graphql` and page with `after: endCursor`. Our own test
apps are the application wallets PSM lists; every other application is outside traffic.
