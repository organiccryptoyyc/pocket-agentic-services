# Hand-off: SourceProof upgrade (plan Batch 4.3, requirement R17)

For: Frenzo, and the Claude session working in `frenzoblings57-dot/sourceproof`.
From: the PMIC build (repo `organiccryptoyyc/pocket-agentic-services`), 2026-12-10.

Read this whole file before changing anything. It says what to build, what must not change, and what to send back.

## 1. Why

PMIC's supplier score (`pmic-supplier-signals`, `POST /v1/supplier/score` with `verify: true`) sends some of its
findings to SourceProof so a buyer can see whether the cited public page really says what the finding claims.
SourceProof's verdict becomes the evidence item's `verification_status` (`supported`/`supports` → `valid`,
`contradicted`/`contradicts` → `invalid`).

Today (v0.1.2, commit aa0c476) `evidence_for_claim()` in `sourceproof.py` decides by keyword overlap. A source
"supports" a claim when 60% or more of the claim's words appear anywhere on the page. It "contradicts" when the page
contains one of four fixed phrases ("not true", "false claim", "denied", "no evidence that") and 35% or more of the
claim's words. Our own plan audit described this as "keyword matching, not verification". The three gaps are:

1. **Matching** is word presence anywhere on the page. A claim's words can be scattered across unrelated paragraphs and
   still "support" it, and a sentence that says the same thing in other words does not.
2. **Contradiction** only fires on those four phrases. It misses the real cases: a different number or date for the
   same thing, an opposite status (terminated vs. active, approved vs. rejected), or a negation next to the claim's
   own words.
3. **Every source counts the same.** A regulator's or the issuer's own page and a blog repost carry equal weight.

Batch 4.3's definition: *SourceProof upgraded to semantic matching, contradiction checks and primary-source preference.*

## 2. What to build

### 2.1 Semantic matching (sentence-level)

Replace "share of claim words on the whole page" with "how well the best passage says the claim":

- Split the extracted text into sentences or short passages (about 1-3 sentences, kept with their offsets for the quote).
- Normalise both sides: case, punctuation, simple plural and verb endings (a light suffix stemmer is enough), number
  formats (`1,234` = `1234`, `$1.2 million` = `1200000`), dates (`2026-12-04`, `Dec 4, 2026`, `12/04/2026` → one form),
  and a small built-in synonym and abbreviation table (for example inc/incorporated, corp/corporation, co/company,
  terminated/ended/stopped, recall/recalled, inspection/inspected, violation/violated, 8-K item numbers).
- Score each passage for the claim:
  - weighted term overlap, where rare terms in the page weigh more (an IDF computed over the page's own passages);
  - a bonus for terms that appear close together and in order;
  - **hard terms must match exactly.** These are numbers, dates, IDs (inspection numbers, NCT ids, recall numbers,
    8-K item numbers) and proper names. A passage missing a hard term the claim has cannot "support" it.
- The source's verdict comes from its best passage. Report that passage as `quote`, and keep `coverage` as the old
  number so callers that read it still work (see section 3).
- Keep it deterministic and standard-library only (see section 4). No model downloads, no embeddings service, no
  paid or keyed API.

### 2.2 Contradiction checks

A source "contradicts" when a passage that matches the claim's subject also says something incompatible:

- **Value mismatch:** same subject, different hard value: another number, date, amount, or 8-K item for the same thing.
- **Status mismatch:** a small table of opposite pairs, for example active/terminated, open/closed, approved/rejected,
  approved/withdrawn, compliant/in violation, recalled/not recalled, filed/withdrawn.
- **Negation near the claim:** "not", "no", "never", "denied", "withdrawn", "rescinded" and similar within a few words
  of the claim's key terms in the matching passage. Not anywhere on the page, which is today's rule.
- Each contradicting evidence item says why, in a new field such as
  `contradiction: {kind: "value_mismatch" | "status_mismatch" | "negation", claim_value, source_value, quote}`.

### 2.3 Primary-source preference

- Give each source a tier, reported as a new field such as `source_tier: 1 | 2 | 3` plus `authority`:
  - **1 primary:** government and regulator domains (`.gov`, `.mil`, `sec.gov`, `fda.gov`, `osha.gov`, `epa.gov`,
    `clinicaltrials.gov`, `europa.eu`, other national regulators), courts, and the issuer's own site when the caller
    says so (see the optional request field below);
  - **2 secondary:** established news and reference sites (keep the list short and in one table that is easy to edit);
  - **3 other:** everything else.
- The overall verdict prefers primary sources. A tier-1 "supports" or "contradicts" outweighs lower tiers, and a
  conflict between a tier-1 source and lower tiers is decided by the tier-1 source, with the conflict reported.
  Confidence is higher when a primary source decides and lower when only tier-3 sources do.
- Add top-level fields such as `primary_sources: <count checked>` and `verdict_basis: "primary" | "secondary" | "other"`.
- Optional request field (must stay optional): `issuer_domains: ["pfizer.com"]`, so the caller can name the subject's
  own site as primary.

## 3. What must not change (PMIC and the on-chain card depend on it)

- **Request:** `POST /v1/verify {claim, sources}` with the same limits (claim at most 1000 characters, 1-10 sources).
  New request fields must be optional.
- **Response:** keep every current field, with the same names and types: `service`, `version`, `claim`,
  `verdict` (`supported`, `contradicted`, `partially_supported`, `insufficient_evidence`), `confidence` (a number from
  0 to 1), `evidence[]` with `url`, `title`, `verdict` (`supports`, `contradicts`, `unclear`), `matched_terms`, `coverage`,
  `quote`, `retrieved_at`, plus `source_errors[]`, `retrieved_at` and `method`. Add fields; don't rename or remove any.
  Update `method` to describe the new logic honestly. It must still say this is not proof of truth.
- **Safety:** keep every SSRF, port, redirect, deadline, body-size and thread-cap rule and its tests exactly as they
  are. The 8-second total deadline still holds, so the new matching must stay fast: well under 100 ms of CPU for a
  2 MB page.
- **The card's functional probe** (on chain) sends `{"claim": "Pocket Network", "sources": ["https://docs.pokt.network/"]}`
  and expects `$.verdict` to be `supported`. Keep that passing, and add a test for it with a fixture page.

## 4. Constraints

- Python 3.12, one file (`sourceproof.py`), **standard library only**: the Dockerfile copies no requirements file.
  If you truly need a dependency, stop and ask the owner first.
- No paid, keyed or subscription services (an owner rule for the whole project). No calls to anything except the
  caller's source URLs.
- Deterministic: the same page text and claim always give the same verdict.
- Keep the existing test suite green (`python -m unittest discover -s tests`) and add tests for everything new.

## 5. Test cases to add (minimum)

Use fixture page text (patch `fetch_source` as the current tests do); no live network in tests.

1. Paraphrase supports: claim "Pfizer stopped the trial NCT05689164", page "Study NCT05689164 was terminated by the
   sponsor" → `supports`.
2. Scattered words do not support: the claim's words spread over unrelated passages, best passage weak → `unclear`.
3. Hard term missing: claim "Inspection 1234567 ACME CORP", page about inspection 7654321 at ACME CORP → not
   `supports`; with the matching number on the page → `supports`.
4. Value mismatch: claim "recall D-0052-2027 is Class II", page "D-0052-2027 ... Class I" → `contradicts`, with
   `contradiction.kind = "value_mismatch"`.
5. Status mismatch: claim "the facility is in compliance", page "the facility is in significant violation" →
   `contradicts` (`status_mismatch`).
6. Negation near the claim: page "the company denied that it filed Item 2.05" → `contradicts` (`negation`); the
   same word "denied" in an unrelated passage → not a contradiction.
7. Primary beats secondary: a `.gov` page supports and a blog contradicts → overall `supported` with
   `verdict_basis: "primary"` and the conflict reported; swapped roles → `contradicted`.
8. Tier-3 only → confidence lower than the same result from a tier-1 page.
9. The card probe: claim "Pocket Network" against a docs.pokt.network-like fixture → `supported`.
10. Every old field is present with its old type (a contract test for section 3).
11. Speed: a 2 MB fixture page and a 1000-character claim run inside the deadline (assert under 1 second).

### Claims PMIC actually sends

These are the shapes from `claimFor()` in `pmic/packs/lib/supplier-score.js`. Make sure they behave sensibly:

- OSHA: `"Inspection <number> <ESTABLISHMENT NAME>"` against an osha.gov establishment page (tier 1).
- EPA ECHO: `"<FACILITY NAME> <violation or status text>"` against an echo.epa.gov facility report (tier 1).
- SEC 8-K: `"Item <n.nn>"` against a sec.gov filing document (tier 1). It's very short, so the hard term (the item
  number) must match exactly.
- Otherwise the finding's title, verbatim.

## 6. Release steps (in the sourceproof repo)

1. Work on a branch; open a pull request.
2. Bump `VERSION` and `USER_AGENT` to `0.2.0`; update `openapi.json` (new optional request field and new response
   fields), the README (`Verdicts`, `method`, `Limitations`), and `service-card.json`: the description must stop saying
   "keyword matching", the spec URL must point at the `v0.2.0` tag, and `implementations` must say `sourceproof >= 0.2.0`.
   Keep the card under 4096 bytes and keep its three health checks.
3. Refresh `live-proof.json` if you can run it locally.
4. After the owner merges, tag `v0.2.0` (the card's OpenAPI URL points at the tag).

**Don't** register, stake or deploy anything. The `sourceproof` service on MainNet is owned by the PMIC owner's
wallet and served by their supplier; they re-register the card and redeploy the container after the release.

## 7. What to send back

Reply to the PMIC owner with:

- the pull request link, merge commit and tag;
- the test count (old and new, all passing);
- one real `POST /v1/verify` response from v0.2.0 (any public page), so PMIC can map the new fields;
- the final `service-card.json` size in bytes;
- anything in sections 3-4 you could not keep, and why.

## 8. What PMIC does after (for context; not your work)

The owner redeploys the container and re-registers the `sourceproof` card. PMIC then reads `contradiction`,
`source_tier` and `verdict_basis` in `pmic/packs/lib/supplier-score.js`, so that a tier-1 contradiction marks the evidence
`invalid` with its reason, and updates its own method text, which currently reads "SourceProof keyword coverage of the
cited page; a hint, not proof".
