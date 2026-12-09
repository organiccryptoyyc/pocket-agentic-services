# Supplier Intelligence: pilot kit (plan Batch 3.4)

For the owner to send to pilot customers of `pmic-supplier-signals`: what they get, how they connect, the first five
calls, how to check a webhook, what a pilot costs, and what to ask them at the end (that feeds batch C.3, pricing
tests and buyer interviews).

## 0. Before the first invitation (owner)

1. **Card:** re-register `pmic-supplier-signals` in PSM with `pmic/packs/ops/pmic-supplier-signals/card.json`
   (4,059 bytes, lists the monitor). The routes already work through relays; the card is what the catalog shows.
2. **Portal listing:** pilots who pay per call (no Pocket stake) need the service on the Agentic Portal. Send the
   listing request in section 8 from your own account, with `sage-service.yaml` and `portal-descriptor.json` from
   `pmic/packs/ops/pmic-supplier-signals/`. Until it is listed, only a team with its own staked Pocket application
   can call it.
3. **Who to invite:** 3 to 5 teams that already track federal suppliers or subcontractors: a prime's supply chain or
   subcontract management team, a government-contracting compliance consultant, a procurement analytics vendor, or
   a lender or insurer with federal-contractor exposure.

## 1. What a pilot gets

- One risk score per U.S. federal supplier (0-100, higher is less risk found) from public records: 12 U.S.
  screening lists, EPA and OSHA enforcement, SEC filings and federal obligations. Every point taken off is a flag
  with the records behind it (evidence packet, envelope v3).
- A **monitor**: up to 25 suppliers per watch, re-scored every 12 hours for 30 days, with a signed webhook (or a feed
  to poll) when a score falls, a band or decision gets worse, or a new warning appears. Each answer says how old each
  score is, and a refresh call re-scores up to 3 suppliers on demand.
- Not covered: SAM.gov exclusions (needs a key), court dockets (PACER, paid), credit ratings, private-company
  financials. Every answer lists what it does not cover.

## 2. How a pilot connects

| Way | Needs | Pays |
|---|---|---|
| Agentic Portal: `https://agent.pocket.network/v1/pmic-supplier-signals{route}` (after listing) | Any x402 client and a Base wallet with a little USDC | Per call, stated in the portal's 402 answer |
| A Pocket gateway or their own staked application for `pmic-supplier-signals` | POKT and an application stake | Per relay |

The portal call pattern (x402) is in [docs/quickstart.md](../../../docs/quickstart.md) section 2; only the URL and
body change.

## 3. The first five calls

Every call is `POST` with a JSON body; every answer is one JSON object. `supplier` is a UEI, LEI, CIK, ticker or
exact company name.

1. One score: `POST /v1/supplier/score`
   ```json
   {"supplier": "lmt"}
   ```
   Lockheed Martin answered 70 (moderate, decision warn) on 2026-12-09.
2. Start a watch: `POST /v1/supplier/monitor`
   ```json
   {"suppliers": ["lmt", "saic", "Q1LKV3JKDLA9"], "webhook_url": "https://hooks.yourcompany.com/pmic",
    "label": "pilot", "alert_on": {"score_drop": 10, "min_severity": "warn"}}
   ```
   Keep `watch_id`, `manage_token` and `webhook_secret`: they are shown only once. Leave out `webhook_url` to poll
   instead.
3. See the watch: `POST /v1/supplier/monitor/status`
   ```json
   {"watch_id": "w_…", "manage_token": "…"}
   ```
   Each supplier shows `score`, `band`, `decision`, `flags`, `scored_at`, `age_hours` and `next_check_at`.
4. A fresher read when it matters: `POST /v1/supplier/monitor/refresh`
   ```json
   {"watch_id": "w_…", "manage_token": "…", "suppliers": ["lmt"]}
   ```
5. Alerts without a webhook: `POST /v1/supplier/monitor/feed`
   ```json
   {"watch_id": "w_…", "manage_token": "…", "after_seq": 0}
   ```

Renew before day 30 with `/monitor/renew` (same two fields); three days before, the webhook and feed get
`watch.expiring`.

## 4. Checking a webhook

Each delivery is `POST` with headers `X-PMIC-Signature: t=<unix seconds>,v1=<hex>`, `X-PMIC-Event-Id` and
`X-PMIC-Event-Type`. Events: `watch.created`, `watch.ready` (every supplier scored once), `supplier.changed`,
`supplier.not_found`, `watch.expiring`. A non-2xx answer is retried after 1 min, 5 min, 30 min, 2 h and 6 h.

```js
const crypto = require("crypto");
// rawBody: the request body exactly as received (a string), before any JSON parsing.
function verifyPmic(rawBody, header, secret) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header || "");
  if (!m) return false;
  if (Math.abs(Date.now() / 1000 - Number(m[1])) > 300) return false; // older than 5 minutes: refuse
  const want = crypto.createHmac("sha256", secret).update(`${m[1]}.${rawBody}`).digest("hex");
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2]));
}
```

A `supplier.changed` event names what changed (`score_drop`, `band_worse`, `decision_worse`, `new_flag`,
`flag_escalated`, `flag_changed`, and from a full read only `score_rise`, `band_better`, `decision_better`,
`flag_cleared`) with the previous and current score.

## 5. What a pilot costs

Every call is one relay at the service's price (100,000 compute units per relay as of 2026-12-09; the portal's
402 answer states the dollar amount). A 30-day watch on 25 suppliers with a webhook is one call to create it; the
12-hour checks and the webhooks cost the pilot nothing more. Status, feed and refresh calls are each one more relay.

Pricing test (plan R21, "$0.01 lookups up to $25-$250/month monitoring"): during the pilot, note how often each team
calls status, feed and refresh, then ask the questions in section 6. Changing the price is a compute-units change in
PSM (owner), not a code change.

## 6. Pilot checklist and questions (feeds C.3)

- Week 1: they score 5-10 of their own suppliers and start one watch. Check `GET /v1/health` (`supplier_monitor`)
  shows the watch, and that their webhook received `watch.ready`.
- Week 2-4: note every `supplier.changed` they receive and whether it was useful.
- End of pilot, ask:
  1. Which suppliers did you check, and did any score surprise you? Was the reason clear from the flags?
  2. Did an alert lead to an action (a review, a call to the supplier, a note to a contracting officer)?
  3. Was 12 hours fresh enough? How often did you use refresh, and why?
  4. What is missing (SAM.gov exclusions, court dockets, private suppliers, more than 25 per watch)?
  5. What would you pay: per lookup, per supplier per month, or a flat monthly watch? Which of $25, $100, $250 a
     month for 25 suppliers feels right, and what would make it worth the top one?

## 7. Invitation (draft for the owner to edit and send)

Attach the one-page handout `supplier-pilot-onepager.pdf` (this folder; rebuild with
`python pmic/packs/docs/build-pilot-onepager.py`). Its QR code opens the pilot page,
[supplier-pilot.md](supplier-pilot.md), which is written for candidates.

```
Subject: Pilot: federal supplier risk scores and change alerts from public records

Hi <name>,

We built a supplier risk service for U.S. federal contractors on Pocket Network. For any supplier by UEI,
CIK, ticker or name it returns a 0-100 score from public records (U.S. screening lists, EPA and OSHA
enforcement, SEC filings, federal obligations), with every point taken off traced to the record behind it.
A monitor re-scores up to 25 of your suppliers every 12 hours and sends a signed webhook when something
gets worse.

We are looking for 3-5 teams to use it for 30 days on their own supplier list and tell us what is useful
and what it should cost. You pay only per call (under a cent each today); a 30-day watch on 25 suppliers is one call.

Would a 20-minute call next week work to set it up?

<owner name>
```

## 8. Agentic Portal listing request (owner sends from their own account)

**To:** portal@pokt.foundation
**Subject:** Listing request: pmic-supplier-signals on the Agentic Portal and public gateways

```
Hi PNF team,

I'd like to list another MainNet agentic service on the Agentic Portal (agent.pocket.network) and the
public gateways. It runs on the same supplier as the other PMIC packs.

- Service ID: pmic-supplier-signals ("PMIC Supplier Intelligence"), category business
- Owner: pokt16cqt2tjzec6gsxdncl0v6k2aa7awya0wghevlw
- Supplier: pokt1a0e9xlhmrpsw44upzmxqj7ct6eh7enqr7tzysx, endpoint https://agentic.organiccryptoyyc.com (REST)
- Registered on MainNet 2026-12-08 (block 1,042,006), 100,000 CU per relay

Federal supplier intelligence from public records: profile, contracts, relationships, compliance,
financial risk, a 0-100 score with an evidence packet, and a monitor that re-scores up to 25 suppliers
every 12 hours and sends signed webhooks on a change. Every answer is one JSON object.
Example: POST /v1/supplier/score {"supplier":"lmt"} -> 70/100, moderate, decision warn, flags cited.

Attached: sage-service.yaml and portal-descriptor.json.

Thanks,
<owner name>
```
