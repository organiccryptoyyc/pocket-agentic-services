# Pilot: federal supplier risk scores and change alerts

**PMIC Supplier Intelligence** (`pmic-supplier-signals`) scores U.S. federal contractors from public records and
watches the ones you depend on. We are looking for 3 to 5 teams to use it on their own supplier list for 30 days and
tell us what is useful and what it should cost.

**To join:** reply to the person who sent you this page. A 20-minute call is enough to set it up.

## What you get

- **A score for any federal supplier**, by UEI, CIK, ticker or exact name: 0-100, higher is less risk found, with a
  band (low, moderate, elevated, high) and a decision (pass, warn, fail).
- **Every point explained.** Each point taken off is a flag that cites the records behind it: 12 U.S. sanctions and
  export screening lists, EPA and OSHA enforcement, SEC filings and federal obligations (USAspending.gov).
- **A monitor.** Up to 25 suppliers per watch, re-scored every 12 hours for 30 days. When a score falls, a band or
  decision gets worse, or a new warning appears, you get a signed webhook, or you can poll a feed.
- **Fresh when you need it.** Every answer says how old each score is; one call re-scores up to 3 suppliers now.

Not covered: SAM.gov exclusions, court dockets, credit ratings and private-company financials. Every answer lists
what it did not cover. Scores are not a credit, legal or investment opinion.

## Who it is for

- Supply chain and subcontract management teams at prime contractors
- Government-contracting compliance consultants
- Procurement analytics vendors
- Lenders and insurers with federal-contractor exposure

## What it costs during the pilot

You pay per call, a fraction of a cent each at today's price, through Pocket Network. A 30-day watch on 25
suppliers is a single call; the 12-hour checks and alerts cost nothing more. No account, no subscription.

## What we ask in return

At the end of 30 days, a short call: which scores surprised you, whether an alert led to an action, what is missing,
and what you would pay for it.

## The first calls

Every call is `POST` with a JSON body, and every answer is one JSON object.

```json
POST /v1/supplier/score
{"supplier": "lmt"}

POST /v1/supplier/monitor
{"suppliers": ["lmt", "saic", "Q1LKV3JKDLA9"], "webhook_url": "https://hooks.yourcompany.com/pmic"}
```

Full request and answer formats: [OpenAPI description](https://raw.githubusercontent.com/organiccryptoyyc/pocket-agentic-services/main/pmic/packs/ops/pmic-supplier-signals/openapi.json)
and the [service documentation](../README.md#supplier-intelligence-pmic-supplier-signals-batches-31-to-34).
