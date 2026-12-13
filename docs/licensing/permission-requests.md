# Data permission requests

Sources whose terms need written permission before we sell answers built on them (plan R25 licence review). The
owner sends each from their own account and records the reply here and in the plan's Source registry tab.

| Source | Used by | Status |
|---|---|---|
| Polymarket Gamma API | prediction-market-intel (whole service); pmic-macro-signals fed-consensus brief | Sent 2026-12-13 to hello@polymarket.com; awaiting reply |
| IMF World Economic Outlook (SDMX) | pmic-macro-signals imf-outlook brief (32 series) | Not sent; owner to decide next |

## Polymarket

**Why:** Polymarket's Terms of Use (polymarket.com/tos, effective 2026-08-11), section 4.2, require Polymarket's
written agreement before "Capital Market Clients" or market-data distributors access its data, and before anyone
sells or redistributes it to them, raw or derived. Section 4.2 also bars scraping tools; we only call the public
Gamma API. Our buyers are agents paying per call, and some may be capital-market firms, so we need the agreement.

**To:** hello@polymarket.com (the only address in the Terms; section 10.6, "Contact Us"). Also apply through the
Builder Program at https://builders.polymarket.com, which section 4.2 names as the way the company grants access.

**Subject:** Permission request: derived Polymarket data in a paid API (Pocket Network)

```
Hi Polymarket team,

We run two small paid data services on Pocket Network, an open API network where AI agents pay per call
(fractions of a cent each). Both read your public Gamma API, with caching (3 minutes) and no scraping of
polymarket.com:

1. Prediction Market Intel: the top open markets by volume, the biggest moves in consensus, changes in
   the top 100, and a liquidity and spread score per market.
2. A Fed-decision brief inside a macro service: the market-implied odds for the next FOMC decision,
   alongside official data.

Every answer names Polymarket as the source, links the market, and says we are not affiliated with
Polymarket.

Section 4.2 of your Terms asks for written agreement before data is redistributed, even in derived form,
to capital-market clients or market-data distributors. We can't rule out that some callers are such firms,
so we'd like your permission, or to join the Builder Program on whatever terms fit.

Could you tell us whether this use is acceptable, and what conditions you'd want (attribution wording,
rate limits, caching, restricted fields, or a fee)? Until we hear back we will keep the current
attribution and limits, and we will change or stop the services if you prefer.

Thanks,
<owner name>
organiccryptoyyc
https://github.com/organiccryptoyyc/pocket-agentic-services
```

**After a reply:** record it in the table above and in the Source registry row. If Polymarket says no, take down
prediction-market-intel and remove the fed-consensus brief from Macro (a bundle change and a card re-registration).
