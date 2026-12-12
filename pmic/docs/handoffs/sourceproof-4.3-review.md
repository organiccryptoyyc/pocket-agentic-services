# Review: SourceProof v0.2.0 (plan Batch 4.3)

For: Frenzo. From: the PMIC build, 2026-12-12.
Reviewed: tag `v0.2.0` = merge commit `20f4308` (PR #1, https://github.com/frenzoblings57-dot/sourceproof/pull/1),
against `pmic/docs/handoffs/sourceproof-4.3-passoff.md`.

Thanks for the release. The structure is right: the new fields, the tiers, `issuer_domains`, the `method` text and the
card all match the spec. The card is 3,621 bytes with its three health checks. Tests run on Python 3.14: **66 pass**
(56 before). The safety code (SSRF, ports, redirects, deadline, body size, thread cap) is unchanged.

It can't be deployed yet. The four problems below each came from running v0.2.0 itself. Please fix them as v0.2.1.
After that, the owner redeploys and re-registers the card.

## Blockers

### 1. Every live fetch fails: `TextExtractor` was deleted

`fetch_source()` still calls `parser = TextExtractor()` (line 532), but the class was removed with the old matcher.
Every real page raises `NameError`, which comes back as `fetch_failed`. The card's functional probe
(`"Pocket Network"` against `https://docs.pokt.network/`) then returns `insufficient_evidence`, so the service would
fail its own health check on MainNet. The tests patch `fetch_source`, so none of them reach this line.

- Fix: restore `class TextExtractor(HTMLParser)` from v0.1.2 unchanged.
- Test: parse a small HTML fixture through the real `fetch_source` path (a local `http.server` on 127.0.0.1 with the
  IP check patched, or call `TextExtractor` directly plus one end-to-end test). Checked here: with the class put back,
  the live probe returns `supported`.

### 2. 8-K item numbers lose their decimals

`_number_value()` does `int(float(value))`, so `2.02` and `2.05` both become `"2"`. Claim `"Item 2.02"` against a page
that only says `Item 2.05 Costs Associated with Exit or Disposal Activities` returns **supports**. PMIC's 8-K claims are
exactly this shape (spec section 5, "Claims PMIC actually sends").

- Fix: keep decimals exactly (drop commas and apply million/billion, but don't truncate), for example with
  `decimal.Decimal` and `normalize()`.
- Test: `Item 2.02` vs a page with only `Item 2.05` gives not `supports`; vs a page with `Item 2.02` gives `supports`.

### 3. Case and extra names cause false `value_mismatch`

All-caps runs become one hard term (`"WALMART STORE"` → `walmart store`), but the same name in mixed case becomes
separate words (`walmart`, `store`). Any other capitalised word in the passage, such as a city, then counts as a
"different value". Claim `Inspection 1234567 WALMART STORE 1234` against `Inspection 1234567 at Walmart Store 1234 in
Springfield.` on an osha.gov URL returns **contradicts** (`value_mismatch`, `walmart store` vs `springfield`). That is
tier 1, so the overall verdict would be `contradicted` for a correct page.

- Fix: compare names case-insensitively, word by word. Raise `value_mismatch` only when the claim and the passage
  hold different values **of the same kind for the same thing**: number vs number, date vs date, ID vs ID, class vs
  class. A proper name that is missing or extra should make the passage weaker (not `supports`), never a contradiction.
- Test: the OSHA example above gives `supports`. `Inspection 1234567 ACME CORP` vs `Inspection 7654321 at ACME CORP`
  stays not `supports` (your existing test).

### 4. A negation in the claim itself triggers `negation`

Claim `ACME PLANT No Violation Identified` against an echo.epa.gov page saying `Current compliance status: No
Violation Identified.` returns **contradicts** (`negation`). The "no" is the claim's own wording. EPA ECHO status
claims are this shape.

- Fix: compare polarity. It's a contradiction only when the passage negates the claim's terms and the claim does not,
  or the reverse.
- Test: the ECHO example gives `supports`. Your `denied that it filed Item 2.05` test still gives `negation`.

## Smaller items

- `live-proof.json` is not from v0.2.0. It's dated 2026-11-25, it has no `source_tier`/`authority`/`verdict_basis`,
  and its `method` text differs from the code. Please regenerate it from a real v0.2.1 run, or leave it as it was.
  (The live run would also have caught blocker 1.)
- `tests/test_semantic_v020.py` adds `/home/ubuntu/sourceproof` to `sys.path`. Please remove that line; discovery
  already finds the module.
- Test 7 in the spec has two halves. The swapped half (a `.gov` page contradicts and a blog supports, giving
  `contradicted`) is missing.
- The speed test's page shares no words with the claim, so the scoring loop never runs. Use a 2 MB page that contains
  the claim's words in many passages, so the test measures the worst case.

## What to send back

The PR link, the merge commit and the `v0.2.1` tag, the test count, and one real `POST /v1/verify` response from v0.2.1.
Bump `VERSION`, `USER_AGENT`, the OpenAPI tag URL in `service-card.json` and `implementations` (`>= 0.2.1`).
As before, don't register, stake or deploy anything.

PMIC maps `contradiction`, `source_tier` and `verdict_basis` on its side in the meantime. The field names in v0.2.0 are
fine, so please keep them as they are.
