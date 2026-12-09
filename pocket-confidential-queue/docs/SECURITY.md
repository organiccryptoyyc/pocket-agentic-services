# Pocket Confidential: security and architecture

Published 2026-11-30 (written 2026-11-29, reviewed and approved by the operator). Every property below comes from
the code and cites the file and line that implements it. Anything the code cannot show is marked
**[not confirmed from code]** and collected in §10.

**Code read**

| Tag | Component | Location | Version read |
|---|---|---|---|
| **W** | Liskov worker (the job) | `organiccryptoyyc/pocket-confidential` (private repository; the published build is identified by its Liskov policy hash) | commit `477329b`; `src/`, `.liskov/` and `package.json` are identical to `702db1f`, the build published as Liskov policy v23 (`W ops/releases.md:103`) |
| **Q** | Pocket queue | [`pocket-confidential-queue/`](../) in this repository | commit `e0c755c`, `VERSION = "0.8.1"` (`Q server.js:44`) |

Both working trees were clean when this was written. The queue now runs 0.9.0, which adds the `verified` block to finished answers and does not change the data flow described here. The paper describes these checkouts. It does not prove
that the containers and jobs running now were built from them (§10, item U1).

**How to read the claims.** "Can see" means the code hands that party the data in the clear. It does not
mean the party looks at it, keeps it, or that nobody else can reach it.

---

## 1. System summary

Pocket Confidential runs eight confidential services (`W src/services/index.ts:36-45`): `treasury-stress`,
`covenant-monitor`, `counterparty-screen`, `evidence-chain`, `private-treasury`, `watchlist-screen`,
`brand-prelaunch` and `supplier-screen`. Separately it runs a witness re-check of public TCS-6 and stablecoin-supply claims
(`W src/witness.ts`).

There are three moving parts:

1. **The customer** (a person or an agent). It encrypts its input on its own machine and checks the signed answer.
2. **The queue** (`pocket-confidential-queue`, one container per network on the Hetzner supplier). Customers
   reach it through Pocket Network. It stores ciphertext and signed results. It has no decryption key
   (`Q server.js:29-30`, `Q lib/store.js:1-4`).
3. **The job**: a PROOF Liskov application (`applicationId: "pocket-confidential"`,
   `W .liskov/application-manifest.json:4`) running on an Acurast processor. It has no inbound endpoint: it
   polls the queue over HTTPS (`W src/job.ts:1-5`). It creates the decryption key, decrypts, computes, and
   signs.

---

## 2. Threat model

### 2.1 Assets

| # | Asset | Where it exists in the clear |
|---|---|---|
| A1 | Customer input (positions, amounts, watchlists, names, domains, URLs, brand names) | The customer's machine; the job's memory after decryption (`W src/job.ts:148`) |
| A2 | Customer answer | The job's memory. For `treasury-stress` and `covenant-monitor` it is also in the queue, in Pocket relays and with anyone holding the `request_id` (§6.2). For the other five it is sealed to the customer's `reply_key` (§4.5) |
| A3 | The job's X25519 private key (decrypts requests) | Only the job's process memory: made at worker start (`W src/job.ts:92`, `W src/protocol.ts:66-69`), never serialised or sent by our code |
| A4 | The job's Ed25519 signing key (signs announcements, results, witnesses) | Held by Acurast's processor app. Our code only sees the public half and a signing function (`W src/job.ts:20-37`) |
| A5 | Queue bearer token (lets a caller act as the job) | Liskov secret store → job env (`W .liskov/application-manifest.json:60-77`); queue container env (`Q ops/psm/docker-compose.template.yaml:17`); owner PC `.secrets/<network>-job.env` (`Q ops/package-psm.js:20`, gitignored by `Q .gitignore`) |
| A6 | Integrity of public inputs (signal bundle, screening lists, reference bundle, witness claims) | Queue memory and disk (`Q lib/lists.js:104,131-133`, `Q lib/reference.js:113-114,130`) |
| A7 | Integrity of the answer (it really came from the pinned build) | Ed25519 signature + evidence record (`W src/protocol.ts:217-239`) |

### 2.2 Adversaries

| Adversary | Capability assumed | What the design does about it |
|---|---|---|
| **Network observer** between customer, gateway, queue and job | Reads and changes traffic | Request bodies are AES-256-GCM ciphertext under a per-request key (§4.2). Results are signed, so a change is detected (§4.4). The TLS legs are infrastructure, not our code **[not confirmed from code]** |
| **Pocket gateway / RelayMiner / other suppliers on the relay path** | Read every relay body and response | They see what the queue sees on the public API (§6). Sealed services expose only ciphertext |
| **Queue operator or a compromised queue host** (Hetzner, root on `pmi-mainnet-supplier`) | Reads disk and memory, changes code, holds the job token | Cannot decrypt requests (no private key). **Can** read `treasury-stress` / `covenant-monitor` answers. **Can** serve a forged `/v1/key` signed by a key it controls. Defence: the customer checks the job key against the Acurast chain (§4.3, guide step 3). The queue's own key check binds nothing to the chain (`Q lib/verify.js:40-51`) |
| **Holder of a leaked job token** | Calls `/job/*` as the job | Can post an announcement signed by any Ed25519 key (`Q server.js:192-198`; `checkAnnouncement` checks only self-consistency, protocol, the 24 h cap and expiry). Can lease and drop requests and post well-formed errors. Cannot forge a result signed by the *announced* key (`Q lib/verify.js:68-79`), but a forged announcement brings its own key. Same defence: on-chain key check |
| **Acurast processor operator** | Physical and OS control of the device running the job | **Not excluded by anything in our code.** The job key lives in Acurast's processor app, in software (`W src/job.ts:20-22`). Plaintext input and the X25519 key are in process memory. Any protection against this party is a property of the Acurast/Liskov platform **[not confirmed from code]** (§5) |
| **PROOF / Liskov platform** | Builds and attests the artifact, delivers secrets, receives logs, schedules jobs | Holds the queue tokens (Liskov secrets) and the job logs (`W .liskov/application-manifest.json:42-46`). Logs carry ids, counts and error codes (§7.3) |
| **Outside servers named in an answer** (rdap.org and registries, customer-named websites, Pocket public RPC gateways) | See the requests the job makes to them | Only on services and options that call them. The answer says which servers were contacted (§6.4) |
| **Another customer** | Calls the public API | Cannot read another customer's sealed answer. Can read an unsealed `treasury-stress` / `covenant-monitor` answer only with its `request_id` (`Q server.js:128-146`, no auth). By default that id is 12 random bytes (`W src/protocol.ts:141`), but the customer chooses it, and the queue accepts any 16-64 hex characters (`Q lib/verify.js:59`) |
| **Internal containers on the `pocket-supplier` Docker network** | Reach `:8091` | The peer API has no authentication (`Q server.js:233-266`). It relies on having no Caddy route and no host port (`Q ops/psm/docker-compose.template.yaml:5-6,22`). It handles only public witness task sets |

### 2.3 Trust boundaries

```
 [Customer machine] ──TB1── [Pocket gateway + RelayMiner] ──TB2── [Queue :8080 public API]
                                                                        │ (same container)
 [Liskov job on Acurast processor] ──TB3 (HTTPS + bearer token)── [Caddy /cq-job → Queue :8090 job API]
          │                                                             │
          └──TB4── [outside servers: rdap.org, registries,     [Queue :8091 peer API] ──TB5── [own backends:
                    customer URLs, Pocket public RPC]                                       TCS-6, PMIC packs]
                                                                [Queue] ──TB6── [data.trade.gov, treasury.gov]
```

- **TB1/TB2:** everything past the customer's machine is untrusted for confidentiality of sealed inputs.
- **TB3:** the job API checks a bearer token: SHA-256 of both sides, compared with `timingSafeEqual`
  (`Q server.js:72-78,158`). The token must be at least 32 characters or the queue will not start
  (`Q server.js:272-276`). It is generated as 32 random bytes in hex (`Q ops/package-psm.js:20`).
- **TB4:** outbound calls from the job. Live calls happen only on the services and options listed in §6.4.
- **TB5:** the internal Docker network; no authentication (above).
- **TB6:** public list downloads by the queue; no customer data (`Q lib/lists.js:1-3`).

### 2.4 Residual risks (accepted or open)

| # | Risk | Source in code |
|---|---|---|
| R1 | **Key substitution if the customer skips the on-chain check.** The queue accepts any self-signed announcement from a token holder; `verifyAnnouncement` only compares the job key when the caller passes `expectedJobKeyHex`, and never compares `artifact_digest` / `policy_digest` | `Q lib/verify.js:40-51`; `W src/protocol.ts:108-116` |
| R2 | **Unsealed answers for two services.** `treasury-stress` and `covenant-monitor` results are signed, not encrypted. They sit in the queue for 24 h and can be read by anyone with the `request_id` (bands by default, exact on request) | `W src/job.ts:155`; `Q server.js:128-146`; `W src/services/treasury-stress.ts:72,76-77,151` |
| R3 | **No forward secrecy inside a job.** One X25519 key per worker for the whole job; the 6 h announcement is re-signed for the same key | `W src/job.ts:92,168` |
| R4 | **Job key is a software key** held by Acurast's processor app; one key serves every job of the same release on the same processor; nothing on chain revokes it | `W src/job.ts:20-22`; `W src/protocol.ts:212-215` (`LIMITS`) |
| R5 | **Processor-side exposure.** Plaintext input and the X25519 private key are in ordinary process memory; nothing in our code limits what the processor operator or the platform can read | `W src/job.ts:92,148,153` |
| R6 | **At-least-once processing.** A lease that is not answered within 2 min is handed out again, so a request can be decrypted and computed more than once, by more than one job | `Q lib/store.js:11,78`; `W src/job.ts` keeps no seen-ids list |
| R7 | **Deletion is logical.** Expired records are removed from a JSON object and the file is rewritten; old bytes may remain on the volume, in Docker layers or in host backups | `Q lib/store.js:28-40` |
| R8 | **Pruning is lazy.** Expired items go only when a store method runs. In practice the job polls every 5 s (`W src/index.ts:57`), but a stopped job and no customer traffic means nothing is pruned | `Q lib/store.js:35-40` |
| R9 | **SSRF by DNS.** `evidence-chain` blocks private and local addresses by hostname text only and does not resolve names. A public name that resolves to a private address is fetched from the processor's network. The `robots.txt` fetch follows redirects without the per-hop host check | `W src/services/evidence-chain.ts:34-45,163,167` |
| R10 | **Shared public inputs are trusted from the queue.** Signal, list and reference bundles come from the queue under the bearer token and are not signed by their producers. A compromised queue can bias a result, but cannot read the customer's input | `W src/job.ts:107-141,172` |
| R11 | **Witness RPC independence is partial.** The RPCs are fixed in the job (the queue cannot redirect them), but they are the same Pocket public gateways the TCS-6 collector reads | `W src/witness.ts:6-8,28-41`, `W src/witness.ts:49-53` (`WITNESS_LIMITS`) |
| R12 | **Unsealed watch state.** For `covenant-monitor` the queue keeps the first crossed-limit alert and the latest check in the clear | `Q lib/store.js:96-112` |

---

## 3. Data flow

```mermaid
sequenceDiagram
    autonumber
    participant C as Customer
    participant G as Pocket gateway / RelayMiner
    participant Q as Queue (Hetzner container)
    participant J as Liskov job (Acurast processor)
    participant X as Outside servers (only some services)

    J->>J: new X25519 key (memory only)  [W job.ts:92]
    J->>Q: POST /job/keys signed announcement (bearer)  [W job.ts:98-103]
    C->>G: GET /v1/key
    G->>Q: relay
    Q-->>C: announcement + signature  [Q server.js:113-117]
    C->>C: verify signature + on-chain job key (guide)
    C->>C: seal input: eph X25519 → HKDF-SHA256 → AES-256-GCM, commitment  [W protocol.ts:140-158]
    C->>G: POST /v1/submit {request: ciphertext}
    G->>Q: relay
    Q->>Q: shape checks, key current? store ciphertext (24 h)  [Q server.js:118-127]
    J->>Q: GET /job/requests?to=key (bearer)
    Q-->>J: ciphertext + public signal bundle  [Q server.js:199-208]
    J->>J: decrypt, check commitment, run service  [W job.ts:143-153]
    opt live checks / evidence-chain / witness
        J->>X: RDAP, TLS :443, https fetch, eth_call
    end
    J->>J: seal answer to reply_key (5 services), sign {result, evidence}  [W job.ts:155-158]
    J->>Q: POST /job/results (bearer)
    Q->>Q: check signature, commitment, key  [Q server.js:221-227]
    C->>G: POST /v1/result {request_id}
    G->>Q: relay
    Q-->>C: signed result (sealed or not)
    C->>C: verify signature, commitment, output hash; open reply
```

**What enters, where it is decrypted, what is stored, what leaves**

| Step | Data | Form | Stored where, how long |
|---|---|---|---|
| Enter | Request | `{protocol, cipher, service, request_id, to, ephemeral_public_key, iv, ciphertext, tag, input_commitment}` (`W src/protocol.ts:119-130`); ≤ 128 KiB (`Q server.js:47`) | Queue `queue-state.json` on Docker volume `cq-data` (`Q lib/store.js:23`; `Q ops/psm/docker-compose.template.yaml:20-21,26-27`), 24 h from arrival (`Q lib/store.js:10,38`) |
| Decrypt | Plaintext input + salt | Only inside the job process (`W src/protocol.ts:161-172`; `W src/job.ts:148`) | Job memory; the manifest turns persistent state off (`W .liskov/application-manifest.json:39-41`); no file writes in `W src/` **[memory clearing not confirmed]** |
| Compute | Public bundles | Lists and reference cached 6 h in job memory (`W src/job.ts:107-141`); signals per batch (`W src/job.ts:172`) | Queue disk: `screening-lists.json`, `reference.json`, `reference-universe.json` (`Q lib/lists.js:104`; `Q lib/reference.js:113-114`) |
| Leave job | Signed result | `{result, evidence, signature}` (`W src/protocol.ts:217-239`); `result` is ciphertext for the 5 sealed services | Queue state file, 24 h (`Q lib/store.js:113-119`) |
| Leave job | Logs | Event names, `request_id`, service, ok flag, HTTP status, counts (`W src/job.ts:101,117,136,176,197,230`) | Liskov log store **[retention not confirmed from code]** |
| Leave job | Live-check traffic | Domain names, URLs, chain reads (§6.4) | The outside servers' own logs **[outside our control]** |
| Leave queue | Answer to customer | Via Pocket relay; `Cache-Control: no-store` (`Q server.js:51`) | Gateway / RelayMiner handling **[not confirmed from code]** |

---

## 4. Encryption and keys

### 4.1 Identifiers

- Protocol `pocket-confidential/0.1`, cipher `x25519-hkdf-sha256-aes-256-gcm`, evidence schema
  `pocket-confidential-evidence/0.1` (`W src/protocol.ts:16-18`; the queue's copy is `Q lib/verify.js:9-11`).
- All signatures are Ed25519 over the UTF-8 bytes of **canonical JSON**: sorted keys, no spaces, `undefined`
  dropped, non-finite numbers rejected (`W src/protocol.ts:22-35`; `Q lib/verify.js:14-26`). The code comment
  calls it RFC 8785 "for the value types we use". Full RFC 8785 conformance has not been tested
  **[not confirmed]**.

### 4.2 Request encryption (customer → job)

`encryptRequest` (`W src/protocol.ts:140-158`) and `decryptRequest` (`W src/protocol.ts:161-172`):

1. A fresh ephemeral X25519 key pair per request (`:144`).
2. ECDH with the announced `encryption_public_key` (`:146`).
3. HKDF-SHA256, 32-byte key. Salt = `ephemeral_pub ‖ recipient_pub`; info = `"pocket-confidential/0.1|<request_id>"` (`:132-134`).
4. AES-256-GCM with a random 12-byte IV (`:147`) and AAD = `"<service>|<request_id>"` (`:149`). This binds the
   ciphertext to the service name and request id, so the queue cannot move a request to another service.
5. The plaintext is `canonical({salt, input})` with a random 16-byte salt (`:142,151`). The salt is inside the ciphertext.
6. `input_commitment = sha256(canonical(input) + salt_hex)` travels in the clear (`:136-138,155`). The job
   recomputes it after decrypting and refuses a mismatch (`:170`). Because of the salt, the queue cannot test
   guesses of the input against the commitment.
7. The job refuses a request sealed to a different key (`:163`) and an unknown protocol or cipher (`:162`).
   A failed decrypt returns only `decrypt_failed` (`W src/job.ts:149-151`).

### 4.3 The job's signing key and the signed key announcement

- **Signing key.** `acurastSigner` (`W src/job.ts:23-37`) reads the job's Ed25519 public key from
  `_STD_.job.getPublicKeys()` and signs through `_STD_.signers.ed25519.sign`. It refuses to start if either
  is missing (`:27,29`). Our code never holds the private half. As the code comment records (`:20-22`), the
  key is held in software by Acurast's processor app, **not hardware-attested**, and is shared by every job
  of the same release on the same processor. That last sentence comes from PROOF (2026-11-21, quoted in
  `W src/protocol.ts:212-213`); it cannot be checked from our code.
- **Announcement.** `announce` (`W src/protocol.ts:87-104`) signs `canonical(body)`, where `body` holds:
  `protocol`, `cipher`, `application_id`, `deployment_id`, `acurast_job_id`, `acurast_origin`, `processor`,
  `artifact_digest`, `policy_digest`, `job_ed25519_public_key`, `encryption_public_key` (raw X25519, base64url),
  `issued_at`, `expires_at` (`:71-85`). The identity fields come from the signed Liskov runtime context
  (`W src/index.ts:31,53-63`), with `_STD_` as a fallback for job id and processor (`:61,63`).
- **What the queue checks** (`Q lib/verify.js:40-51`): protocol and cipher, key format, signature against
  the key *inside* the announcement, not expired, lifetime ≤ 24 h. **It does not tie the key to the chain or
  to an expected digest.** That check belongs to the customer (verify guide, step 3).
- **One key per network.** Beta and MainNet each get their own worker, so each has its own X25519 key and
  announcement. Both are signed by the same job key (`W src/index.ts:5,36-43,48-67`).

### 4.4 Results and evidence

`sealResult` (`W src/protocol.ts:217-239`) builds an evidence record: `schema`, `service`, `service_version`,
`request_id`, `input_commitment`, `output_hash = sha256(canonical(result))`, application, deployment, Acurast
job id and origin, processor, `artifact_digest`, `job_ed25519_public_key`, `signals_used`, `basis`
(`sourced` / `inferred` / `customer_policy`), `computed_at` and a fixed `limits` sentence (`:215`). It then
signs `canonical({result, evidence})`. The queue accepts a result only if it is for that request and
commitment, its output hash matches, and it is signed by the key the request was sealed to
(`Q lib/verify.js:68-79`; `Q server.js:221-224`).

The evidence record carries no `policy_digest`; only the announcement carries it (`W src/protocol.ts:80` vs
`:192-210`). A customer links a result to a policy through the announcement whose job key and
`artifact_digest` match.

### 4.5 Sealed replies (six services)

`counterparty-screen`, `evidence-chain`, `private-treasury`, `watchlist-screen`, `brand-prelaunch` and
`supplier-screen` require
a customer `reply_key` (a 32-byte X25519 public key) inside the encrypted input
(`W src/services/counterparty-screen.ts:126`, `evidence-chain.ts:131`, `private-treasury.ts:83`,
`watchlist-screen.ts:34`, `brand-prelaunch.ts:113`, `supplier-screen.ts:37`). The job encrypts the answer to it with the same
construction, service name `reply` and AAD `"reply|<request_id>"` (`W src/protocol.ts:180-182`). It then signs
the ciphertext (`W src/job.ts:155-158`). The result is `{status: "sealed_for_customer", reply}`. The queue and
the relay path see only ciphertext. The customer checks the signature on the ciphertext, then opens it
(`openReply`, `W src/protocol.ts:183-186`). Opening checks the commitment inside the reply.

### 4.6 Rotation

| What | When it changes | Code |
|---|---|---|
| X25519 encryption key | Once per worker, at worker start; each job start runs new workers | `W src/job.ts:92` |
| Announcement | Re-signed for the **same** key when less than 1 h of its 6 h lifetime is left | `W src/job.ts:168`; TTL `W src/protocol.ts:101` |
| Job schedule | 2 jobs, each `21600s` (6 h), `evenly_spaced`, 1 job per phase | `W .liskov/application-manifest.json:21-29` |
| Ed25519 job key | Per release, per processor (PROOF; see §4.3) | `W src/job.ts:20-22` (comment only) |
| Queue job token | Only when the owner deletes `.secrets/<network>-job.env` and re-runs packaging with `--new-token` | `Q ops/package-psm.js:17-21` |

With two evenly spaced jobs, two announcements are normally valid at once. The queue hands customers the
newest one (`Q lib/store.js:44-47`) and accepts requests to any key it still holds (`Q server.js:123`). When
Liskov replaces a job, the old runtime gets an `onCease` and stops polling (`W src/index.ts:12-24`). Any
request still sealed to the old key gets no answer. Once that announcement expires, new submits to that key
are refused (`stale_key`, `Q server.js:123`), and a `covenant-monitor` watch reports `ended`
(`Q server.js:136-141`). The paid Acurast job itself runs to its scheduled end (`W src/index.ts:14`).

### 4.7 Liskov digest pinning

- **Artifact.** Every push to `main` runs PROOF's reusable workflow, which builds and attests the bundle
  (`W .github/workflows/liskov.yml:1-20`, `id-token: write`). Release mode is `source` (`W
  .liskov/application-manifest.json:8-10`). A release is pinned by `--artifact-digest sha256:…` at policy
  publish (`W ops/releases.md:109`). The digests published so far are listed in `W ops/releases.md:82-103`
  (v23: `7ae800a7…220e53`).
- **In the answer.** The running job reads `artifact.digest` and `policy.digest` from the runtime context
  (`W src/index.ts:55-56`). It puts both in the signed announcement and `artifact_digest` in every evidence
  record (`W src/job.ts:94-95`).
- **Limits.** The digests are values the Liskov runtime hands the job; our code does not measure the
  artifact itself. Per the queue README (`Q README.md:181`), the policy digest is not on chain, so today only
  Liskov can vouch for it. PROOF's public recipe is said to confirm on the Acurast chain that the job
  published the key and ran the artifact (`Q README.md:128-135`); that recipe is PROOF's code, not ours
  **[not confirmed from our code]**.

---

## 5. Execution environment

- **Runtime:** JavaScript on Node.js (`W .liskov/application-manifest.json:11-17`), bundled by esbuild for
  `node22` as CommonJS (`W package.json` `build` script). The runtime SDK is
  `@proof-computer/liskov-runtime` pinned to tag `v0.3.38` (`W package.json` dependencies). A tag is not a
  content hash; the lockfile resolves it to commit `f3cd9d47…3464` as a codeload tarball, with no integrity hash on that entry (`W pnpm-lock.yaml:11-13,342-343`).
- **Mode:** `continuous`, persistent state `off`, logs on (`W .liskov/application-manifest.json:18-20,39-46`).
- **Bootstrap:** logging and secrets are both `required` (`W src/index.ts:17-25`). The job waits up to 40 s
  for the runtime to be ready, then fails (`:26-29`).
- **Configuration:** two queue base URLs as literal variables (Beta `https://beta.organiccryptoyyc.com/cq-job-beta/job`,
  MainNet `https://agentic.organiccryptoyyc.com/cq-job/job`) and two secrets. Beta's is required, MainNet's
  optional (`W .liskov/application-manifest.json:47-77`). A missing value disables that network and is
  logged by **name only** (`W src/index.ts:34-43`).
- **Spend caps:** 500,000 service-credit micros per job, 5,000,000 per day (`W .liskov/application-manifest.json:30-37`).
- **Processor:** an Acurast processor chosen by the platform. Its id is put in the announcement and evidence
  (`W src/index.ts:63`). What isolation the processor gives the job's memory, and what the "attested
  processor" attestation covers, are platform properties. The code's own statement is the `LIMITS` text: the
  attestation covers the processor's account, not the job key (`W src/protocol.ts:215`).

This paper makes no claim of hardware isolation for the job. Note: three project texts still use stronger
words that this paper does not make. The manifest `metadata.description`
(`W .liskov/application-manifest.json:6`), the worker README (`W README.md:5`, `:11`) and a header comment
(`W src/protocol.ts:3`) name a hardware-isolation term. The worker README also says the queue is "not built
yet" (`W README.md:58`), which is out of date. They should be reworded before review (§10, item F1).

---

## 6. Who can see what

### 6.1 Summary

| Party | Sealed input | Answer (5 sealed services) | Answer (`treasury-stress`, `covenant-monitor`) | Metadata |
|---|---|---|---|---|
| Pocket gateway / RelayMiner | Ciphertext | Ciphertext | **Clear** (signed) | Service, request size, `request_id`, `input_commitment`, timing, caller as Pocket presents it |
| Queue (and Hetzner root) | Ciphertext + commitment | Ciphertext | **Clear**, kept 24 h; watches keep `alert` + `latest` | Same, plus status, attempts, lease times (`Q lib/store.js:63`) |
| Anyone with the `request_id` | — | Ciphertext | **Clear**, for 24 h (`Q server.js:128-146`) | Status |
| Liskov job (processor) | **Clear** after decryption | **Clear** before sealing | **Clear** | Everything above |
| PROOF / Liskov | — | — | — | Job logs (§7.3); queue tokens (secrets) |
| Acurast processor operator | Platform-dependent **[not confirmed]** | same | same | Job's network traffic |
| Outside servers (§6.4) | Only the items sent to them | — | — | The processor's network address |

### 6.2 The queue

The queue holds no X25519 private key and has no decrypt code (`Q lib/verify.js:1-4`; `Q server.js:29-30`). It
does see in the clear: the service name, `request_id`, recipient key, `input_commitment`, sizes and timing
(`Q lib/verify.js:54-64`). For the two unsealed services it also sees the result itself, which `treasury-stress`
gives as bands unless the customer asks for `exact` (`W src/services/treasury-stress.ts:72,76-77,151-161`). The
public bundles it builds contain no customer data. Signals are the same for every caller
(`Q server.js:203-207`; `W src/services/index.ts:12-13`), lists come from public files (`Q lib/lists.js:1-3`), and the
reference bundle is built from public TCS-6 reports and quotes (`Q README.md:57-60`).

### 6.3 Pocket

The public API is plain HTTP on `:8080` inside the container (`Q server.js:289`). Per the packaging code, the
only Caddy route is `/cq-job*` to `:8090` (`Q ops/package-psm.js:32`). Customer traffic reaches `:8080` through
the RelayMiner (`Q server.js:3`). How the RelayMiner and gateways log relay bodies is outside this code
**[not confirmed]**.

### 6.4 Outside servers (live checks)

| Service / feature | Server contacted | What it learns | Opt-in? | Code |
|---|---|---|---|---|
| `counterparty-screen` `live_checks.domain_age` | `rdap.org`, then the registry it redirects to | Each domain checked (≤ 50) and the processor's address; user-agent `pocket-confidential-screen/0.2` | Yes, off by default | `W src/services/counterparty-screen.ts:32,146-150,203-243`; `W src/services/domain-checks.ts:80,100` |
| `counterparty-screen` `live_checks.tls` | Each domain's own server, TLS on port 443 (SNI = the domain) | The domain and the processor's address | Yes | `W src/services/domain-checks.ts:131-151` |
| `brand-prelaunch` `live_checks.registration` | `rdap.org` and registries | Up to `max_checks` (≤ 60) candidate domains, which **together reveal the unreleased name** | Yes | `W src/services/brand-prelaunch.ts:14-16,32,172-180,220,233` |
| `evidence-chain` (always) | Each customer-named https URL, its `robots.txt`, every redirect target | The URLs (so the topic of the question) and the processor's address; user-agent `pocket-confidential-evidence/0.1` | Inherent to the service | `W src/services/evidence-chain.ts:9-11,22-31,156-195` |
| Witness re-check | Pocket public RPC gateways fixed in code (12 chains) | Public holder and token addresses and block numbers; no customer data | Not customer-triggered | `W src/witness.ts:12,28-41` |

Each answer that used a live check carries a disclosure naming the servers: `live_checks_disclosure`
(`W src/services/brand-prelaunch.ts:220`; `W src/services/counterparty-screen.ts:240`), or the packet's `limits`
text (`W src/services/evidence-chain.ts:230`). No DNS resolver is called directly; the platform's resolver
still resolves every hostname fetched **[resolver not confirmed from code]**. The queue itself contacts only
`data.trade.gov` and `treasury.gov` (`Q lib/lists.js:18-19`) and our own backends on the internal network
(`Q lib/signals.js:69-70`; `Q lib/reference.js:40-43`; `Q lib/supply.js:41`).

---

## 7. Retention and deletion (as coded)

### 7.1 Queue (`Q lib/store.js`)

| Item | Kept | Code |
|---|---|---|
| Announcements | Until `expires_at` (≤ 24 h; the job issues 6 h) | `:37`; cap `Q lib/verify.js:49` |
| Requests and their results (incl. errors) | 24 h from **arrival**, whatever the status | `:10,38` |
| Watches (`covenant-monitor`) | Same 24 h; `alert` and `latest` live inside the request record | `:10,38,96-112` |
| Witness task sets and signed witnesses | 7 days | `:13,39` |
| Pending limit | 1,000 queued/leased/watching requests → `queue_full` | `:12,61-62` |
| Screening lists, reference bundle, reference universe | Overwritten on each 12 h refresh; the universe drops tokens unseen for 14 days | `Q lib/lists.js:20,131-133`; `Q lib/reference.js:25,30,130` |

**How deletion works.** `prune()` deletes expired keys from the in-memory object (`:35-40`). Then `save()`
writes the whole state to a temp file and renames it over `queue-state.json` (`:28-33`). `save()` runs only
when something changes. So an item pruned by a read-only call stays in the file until the next write. That
write usually comes within seconds, but nothing guarantees it. Bytes may remain on the disk, in the Docker
volume `cq-data` or in host backups. No backup policy is in the code **[not confirmed]**. The queue logs no
request data: it writes to stdout only at startup and on refresh failures (`Q server.js:274,289-292`;
`Q lib/lists.js:154`; `Q lib/reference.js:177,204-206,246`).

### 7.2 Job

- No persistent state: `state.mode: "off"` (`W .liskov/application-manifest.json:39-41`). No `fs` writes
  anywhere in `W src/`.
- In memory, for the worker's life: the X25519 key (`W src/job.ts:92`) and the last announcement (`:96`).
  For up to 6 h: lists and reference (`:107-141`).
- Per request: plaintext input and answer, held only in local variables of `handle()` (`:143-165`).
- `evidence-chain` keeps no copy of fetched pages beyond the 200-character excerpts and hashes in the sealed
  packet (`W src/services/evidence-chain.ts:230`).
- Our code does not zero memory. What happens to process memory when the job ends is a platform matter
  **[not confirmed]**.

### 7.3 Logs

The job logs: queue enable/disable by setting name, start and stop, key published (HTTP status, expiry),
lists and reference (hash, counts), `request.done` (`request_id`, service, ok, post status), poll errors
(our own messages, ≤ 160 chars), a 15-min heartbeat with counts, and witness counts (`W src/index.ts:41,44-45,69,75`;
`W src/job.ts:101,117,119,136,138,176,194,197,224,230`). Error messages that reach the customer are written
by our code and do not echo input values (`W src/job.ts:161-163`). Log retention at Liskov
**[not confirmed from code]**.

---

## 8. Operational controls

| Control | Implementation |
|---|---|
| Separate Beta and MainNet queues, keys and tokens | Two containers (`Q ops/package-psm.js:12-14`), two secrets (`W .liskov/application-manifest.json:60-77`), one worker and key per network (`W src/index.ts:36-67`) |
| Job API authentication | Bearer token, constant-time compare, ≥ 32 chars (`Q server.js:72-78,158,272-276`) |
| Job API exposure | Only the private Caddy route `/cq-job[-beta]` → `:8090` (`Q ops/package-psm.js:15,32`); no host ports (`Q ops/psm/docker-compose.template.yaml:22`) |
| Peer API exposure | Internal Docker network only (`Q ops/psm/docker-compose.template.yaml:5-6`) |
| Container hardening | Runs as `node`, not root (`Q Dockerfile:7`); 384 MB memory limit (`Q ops/psm/docker-compose.template.yaml:23`) |
| Input limits | Body ≤ 256 KiB, request ≤ 128 KiB, witness ≤ 1 MiB (`Q server.js:45-47,55-62`); strict field formats (`Q lib/verify.js:54-64`); per-service item caps (e.g. `W src/services/counterparty-screen.ts:30-33`, `evidence-chain.ts:24-28`) |
| Result integrity at the queue | Signature, commitment, request id, output hash and key all checked before storing (`Q lib/verify.js:68-79`) |
| Witness integrity at the queue | Must commit to exactly the task set's claims and be signed by a key the queue holds (`Q lib/verify.js:118-150`) |
| Stale public data refused | Lists > 7 days (`W src/services/counterparty-screen.ts:35,255`), reference > 7 days (`W src/services/private-treasury.ts:28,337`), quotes > 48 h (`:29,266`), company briefs > 3 days (`W src/services/watchlist-screen.ts:24,113`), signals > 6 h (`W src/services/treasury-stress.ts:38,91`) |
| Outbound good-citizen rules | https only, robots.txt honoured, honest user-agent, 2 MB / 10 s / 5 redirects, 90 s per packet (`W src/services/evidence-chain.ts:9-11,24-31`); RDAP paced and retried once (`W src/services/domain-checks.ts:89-104`; `W src/services/counterparty-screen.ts:33`) |
| Clean release hand-over | `onCease` stops the old job's polling (`W src/index.ts:12-24`); the queue refuses pre-0.2 witnesses (`Q lib/verify.js:131-133`) and hands a task set rejected by an older job to another job, up to 3 tries (`Q server.js:177-182`) |
| Liveness | 15-min heartbeat (`W src/job.ts:183-199`); `/v1/health` shows key availability and bundle freshness (`Q server.js:106-112`) |
| Build provenance | PROOF's attested workflow on every push to `main` (`W .github/workflows/liskov.yml`); release table with commit, artifact sha256, CID and policy digest (`W ops/releases.md`) |
| Spend caps | `perJob` and daily rate (`W .liskov/application-manifest.json:30-37`) |
| Tests | Worker `node --test test/*.test.ts` (8 files, `W test/`); queue `node --test test/queue.test.js` |

Process controls that live outside the code: the owner approves every PSM deploy, a Beta-first rule, and
secret handling by the owner only (the operator's internal runbook). These are owner rules, not
enforced by the code.

---

## 9. What is NOT claimed

- **No hardware isolation is claimed** for the job, its memory or its keys.
- **The job key is not hardware-backed.** It is a software key in Acurast's processor app, shared by every job
  of the same release on the same processor, and nothing on chain revokes it (`W src/job.ts:20-22`; `W src/protocol.ts:215`).
- **Confidentiality is not absolute.** It rests on the platform under its own threat model (`W src/protocol.ts:215`).
  The processor operator and the platform are not excluded by our code.
- **Not every answer is encrypted.** `treasury-stress` and `covenant-monitor` answers are signed but readable
  by the queue, the relay path and anyone with the `request_id` for 24 h.
- **Data is not deleted beyond recovery.** Retention limits are logical deletions on a schedule (§7).
- **The service does not keep everything to itself.** Live checks and `evidence-chain` show names, domains and URLs to the servers named in the answer.
- **The queue's own checks do not prove origin.** A result accepted by the queue proves it matches the
  announced key; only the customer's on-chain check ties that key to an Acurast job and artifact.
- **The policy digest is not on chain**; only Liskov vouches for it (`Q README.md:181`).
- **Exactly-once processing is not claimed** (R6).
- **Witnesses** confirm that sampled balances or supplies existed at a block. They do not confirm prices,
  control of addresses, obligations or the score (`W src/witness.ts:49-53`).
- Answers are **analysis, not advice** (`Q server.js:103`; `Q README.md:186`).

---

## 10. Items not confirmed from code

| # | Item | Why |
|---|---|---|
| U1 | The running containers and Liskov jobs were built from the checkouts read here | Needs a live check: `GET /v1/version` = 0.8.1, and `artifact_digest` in `GET /v1/key` = `7ae800a7…220e53` (v23) |
| U2 | Acurast/Liskov memory isolation on the processor, and what the processor attestation covers | Platform property; only stated in PROOF's text quoted in `W src/protocol.ts:215` |
| U3 | "One job key per release per processor" and how the key is held at rest | PROOF statement recorded in comments (`W src/job.ts:20-22`); not verifiable in our code |
| U4 | PROOF's verify-job-key recipe checks what the README says (job published key, ran artifact, Google-rooted processor attestation) | That recipe is PROOF's code, not in these repos |
| U5 | Liskov delivers `artifact.digest` / `policy.digest` truthfully in the runtime context | We read them from `runtime.context` (`W src/index.ts:55-56`); we do not measure them |
| U6 | Log retention and access at Liskov; stdout retention on Hetzner (Docker log driver) | Not configured in code |
| U7 | RelayMiner / gateway / Caddy logging of relay bodies and job-API requests, and TLS termination | Infrastructure config outside these repos |
| U8 | Hetzner backups or snapshots of the `cq-data` volume | No backup config in the code |
| U9 | Process memory is cleared when a job ends | Our code does not zero memory |
| U10 | Full RFC 8785 conformance of `canonical()` | Matches for the value types used (`W src/protocol.ts:20-21`); not tested against the RFC suite |
| U11 | The Liskov build used the lockfile's runtime commit `f3cd9d47…3464` (`W pnpm-lock.yaml:13`) | The build runs in PROOF's workflow; the lockfile entry has no integrity hash |
| F1 | **Wording to fix** (found, not confirmed false): the manifest description (`W .liskov/application-manifest.json:6`), the worker README (`W README.md:5,11`) and a protocol header comment (`W src/protocol.ts:3`) use a hardware-isolation term this paper does not claim. The worker README "Still open" list (`W README.md:55-61`) is out of date. Changing the manifest description changes the published policy, so it needs an owner-approved release | Claim discipline |
