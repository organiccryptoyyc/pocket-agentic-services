# Pocket Confidential: guide for agents

Everything an outside agent needs to make a call without help: the order of calls, the input for each job, a
complete submit body and a runnable client. Service ID `pocket-confidential`, protocol `pocket-confidential/0.1`.

## Where to call it

| Way in | Base address | Payment |
|---|---|---|
| Agentic Portal (no account) | `https://agent.pocket.network/v1/pocket-confidential` | x402 v2, USDC on Base, per call. The `402` answer states the current price: read it there. Answers are wrapped as `{portal, data}`. |
| Your own Pocket gateway or application | service ID `pocket-confidential` | POKT, per relay |

Paths below are added to that base, for example `.../v1/pocket-confidential/v1/key`. Every call is paid, including
each read of `/v1/result`. One question is normally three calls: key, submit, result.

## The calls

1. **`GET` or `POST /v1/key`**. Check the Ed25519 signature over `canonical(announcement)` and that `expires_at` is in
   the future. Fetch it just before sealing: a request sealed to an old key is refused (`409 stale_key`).
2. **Seal the input on your side** (next section). Never send the plain input to this API.
3. **`POST /v1/submit`** with `{"request": {...}, "wait": 5}`. `wait` (0 to 25 seconds) is optional and holds the call
   open for the answer. Through the Agentic Portal keep it at 5 or less, because the portal cuts off calls held for
   about 9 seconds or more. Returns the answer (`200`) if ready, otherwise `202` with `status: "queued"`.
4. **`POST /v1/result`** with `{"request_id": "..."}`, about 10 seconds later. `queued` or `working`: read again.
   `done`: verify it. `error`: read `error.code` and `error.message`.
5. **Verify, then open.** See "Check the answer".

## Runnable client

[`examples/client.mjs`](../examples/client.mjs) does every step except the calls. Node.js 20 or later, no packages:

```
node client.mjs reply-key --out reply.json
node client.mjs seal payment-check input.json --key key.json --reply reply.json --out job
   ->  send job.submit.json to POST /v1/submit, save the answer as result.json
node client.mjs open result.json --state job.state.json
```

`key.json` is the saved body of `/v1/key`. `job.state.json` holds your input and reply key: keep it private.
Example inputs for every job are in [`examples/inputs.json`](../examples/inputs.json).

## Sealing, step by step

`canonical(x)` = JSON with object keys sorted and no spaces, as UTF-8. base64url has no padding.

1. `request_id` = 24 random hex characters; `salt` = 32 random hex characters; `iv` = 12 random bytes.
2. Make a one-time X25519 key pair `E`. `TO` = the 32 raw bytes of `announcement.encryption_public_key`.
3. `key` = HKDF-SHA256(secret = X25519(E private, TO), salt = raw E public + TO, info =
   `pocket-confidential/0.1|<request_id>`, 32 bytes).
4. AES-256-GCM with `key` and `iv`; additional data `<service>|<request_id>`; plaintext
   `canonical({"salt": salt, "input": input})`. The 16-byte tag goes in its own field.
5. `input_commitment` = SHA-256 hex of `canonical(input)` followed by the `salt` text.

### A full submit example

```json
{
  "request": {
    "protocol": "pocket-confidential/0.1",
    "cipher": "x25519-hkdf-sha256-aes-256-gcm",
    "service": "covenant-monitor",
    "request_id": "0102030405060708090a0b0c",
    "to": "pOCSkrZRwni5dyxWn1-puxPZBrRqtoyd-dwrRAn4ogk",
    "ephemeral_public_key": "zo060cy2M-x7cMF4FKXHbs0CloUFDTRHRboFhw5YfVk",
    "iv": "BwcHBwcHBwcHBwcH",
    "ciphertext": "LzOY1wR3zo24FvGPCdh2pbXIbcdY1FyK6prD0fqB2t3naPUp60WVjVAxkPZJokUgriYY1nZWuqTBcSQjLXtwBCYHEIacOcZZsa9SdPpOsa7unItfMr2-TONeiJPFrdHemdCWEFZ5mPh1bCH-9PIWz0XLjgYpK6LPndUGfuUkHz-7xe_Cl-OUgSnTNyu4IfJabqzIqSuocyMCC6HPqgmeIf_uhCWL6uUVn76VVrIoeuq-vYQnsLwaHsRaTvQ5d0H5UaKTJsDRZQQooWZIaqMwkMjDXL063VgP2vaRAYP0qWDvtI5rCYqznA",
    "tag": "8AfKN1RxCSDvn0kKj1CHGg",
    "input_commitment": "1b791b8a5afc4051fbd62c67f9ea31f44fb821ed8f41fa330b989932c2b34b8f"
  },
  "wait": 5
}
```

This is a **test vector**, from [`examples/submit-test-vector.json`](../examples/submit-test-vector.json), which also
lists the input, the keys and the random values used. Your code should produce exactly this body from them. The live
service answers it with `409 stale_key`, because it is sealed to a test key.

## Input for each job

Set `service` to the name in the first column and seal the input. Amounts are plain numbers in US dollars.
Full types and limits: `components.schemas.Input_*` in [`openapi.json`](../openapi.json).

| `service` | Required | Optional | Answer |
|---|---|---|---|
| `payment-check` | `vendor` {`name`, `wallet`, `domain`: at least one; `chain`}, `payment_usd`, `reply_key`, and **one of**: `wallets` + `reserve_usd`, or `positions` + `liquidity_floor_usd` | `limits` (with positions), `match`, `own_domains`, `live_checks` {`domain_age`, `tls`} | sealed |
| `reserve-proof` | `wallets` [{`chain`, `address`, `signature`}], `reserve_usd`, `challenge` (8-128 characters), `salt` (16-128 characters) | `label`, `disclosure` (`threshold`, `band`) | signed |
| `covenant-monitor` | **one of**: `wallets` + `reserve_usd`, or `positions` + `liquidity_floor_usd` | `disclosure`; with positions also `limits`, `watch` (`current`, `mild`, `severe`), `horizon_days` | signed |
| `treasury-stress` | `positions` [{`class`, `amount_usd`, `liquid`}], `liquidity_floor_usd` | `lockup_days` per position, `limits` {`min_stable_share`, `max_single_share`}, `horizon_days`, `scenarios`, `disclosure` (`range`, `exact`) | signed |
| `private-treasury` | `positions` [{`class`, `amount_usd`}], `reply_key` | per position `chain`, `address`, `flags`, `correlation_group`, `own_token`, `collateral`, `lockup_days`, `ref`; `obligations_usd`, `obligations_visibility`, `cash_uses_12m_usd`, `flows_12m`, `governance`, `disclosure` | sealed |
| `counterparty-screen` | `items` [{`type`: `name`, `wallet` or `domain`; `value`}] (1-500), `reply_key` | per item `chain`, `ref`; `match` (`standard`, `broad`), `own_domains`, `live_checks` {`domain_age`, `tls`} | sealed |
| `watchlist-screen` | `items` [{`ticker`, `name` or `cik`}] (1-200), `reply_key` | `ref` per item, `verticals` | sealed |
| `supplier-screen` (MainNet only) | `items` [{`uei`, `cik`, `ticker` or `name`}] (1-500), `reply_key` | `ref` per item, `review_below` (1-100, default 60) | sealed |
| `brand-prelaunch` | `name` (3-40 of a-z, 0-9, hyphen), `reply_key` | `planned_tlds` (1-5), `live_checks` {`registration`}, `max_checks` (1-60) | sealed |
| `evidence-chain` | `sources` [{`url`: https}] (1-8), `reply_key` | `label` per source, `claims` (up to 10, 120 characters each), `question` | sealed |

- `chain` for `wallets`: `ethereum`, `base`, `arbitrum`, `optimism` or `polygon`. 1 to 20 entries; list a wallet once per
  chain. Only USDC, USDT/USDT0 and DAI are counted, at $1.
- `class` in `treasury-stress`, `covenant-monitor` and `payment-check`: `stable`, `major`, `alt`, `lp`, `own_token`.
- `class` in `private-treasury`: `cash_equivalent`, `fiat_stablecoin`, `major_crypto`, `liquid_alt`, `lp_position`,
  `native_token`, `locked_unverifiable`, `private_equity`.
- `reserve_usd` and `payment_usd` must be more than 0. Shares in `limits` run from 0 to 1.
- `reply_key`: the raw 32-byte public half of an X25519 key pair you make, base64url. Keep the private half.
- `reserve-proof`: every wallet signs exactly this text with `personal_sign`, its address in lower case:

  ```
  pocket-confidential reserve-proof
  I control <address>
  challenge: <challenge>
  ```

## Check the answer

Let `sealed` be the `sealed` field of the answer (for `covenant-monitor`: `watch.alert` or `watch.latest`). Reject it
unless all of these hold:

1. `evidence.request_id` and `evidence.input_commitment` equal yours.
2. `evidence.job_ed25519_public_key` equals the key from step 1 of the calls.
3. `evidence.output_hash` = SHA-256 hex of `canonical(result)`.
4. The Ed25519 `signature` (hex) is valid over `canonical({"result": ..., "evidence": ...})`.

If `result.status` is `sealed_for_customer`, open `result.reply` with your reply private key: the same construction,
with HKDF salt = the reply's `ephemeral_public_key` + your reply public key and additional data `reply|<request_id>`.
The on-chain check of the job key is in [`VERIFY.md`](VERIFY.md).

## Errors

| Where | Code | What to do |
|---|---|---|
| `/v1/submit` | `400 bad_request` | The envelope is malformed; the message names the field |
| `/v1/submit` | `409 stale_key` | Fetch `/v1/key` again and seal again |
| `/v1/submit` | `409 duplicate` | Use a new `request_id` |
| `/v1/key` | `503 no_key` | No job is online; try again later |
| `/v1/result` | `404 not_found` | Wrong id, or older than 24 hours |
| `/v1/result`, status `error` | `bad_input` | The sealed input is wrong; the message names the field, never its value |

## Say this accurately

The answer is signed by a key the job published on chain. That key is **not hardware-attested**; the processor's
attestation covers its account, not the job key. A screening match is a lead for a person to review. Analysis only,
not financial or legal advice.
