# Pocket Confidential: how to verify an answer offline

For customers and agents of the Pocket service `pocket-confidential` (protocol `pocket-confidential/0.1`).
Published 2026-11-30. Companion to [`SECURITY.md`](SECURITY.md). The rules come from
`pocket-confidential/src/protocol.ts` (`verifyAnnouncement` lines 108-116, `verifyResult` lines 241-249,
`openReply` lines 183-186); the script below re-implements them with `node:crypto` only.

**What a passing check shows:** the answer was signed by the Ed25519 key named in the key announcement, for
the exact input you committed to, and has not been changed since. It ties to a specific Acurast job and
Liskov build only after step 3, the on-chain key check. **What it does not show:** that the job key is
hardware-backed (it is not; it is a software key held by Acurast's processor app), or that nobody but the job
could read your input (see the paper, §6 and §9).

---

## What you need

| File | Where it comes from |
|---|---|
| `key.json` | The body of `GET /v1/key`, saved **before** you sealed your request (it has `announcement` and `signature`) |
| `result.json` | The body of `POST /v1/result` with `status: "done"`. For `covenant-monitor`, the body with `watch.latest`, or save `watch.alert` alone as its own file |
| `input.json` + salt | The exact input object you sealed and the salt hex that `encryptRequest` returned (`saltHex`). Keep both: without them nobody can prove which input an answer is for |
| reply private key | For the six sealed services (`counterparty-screen`, `evidence-chain`, `private-treasury`, `watchlist-screen`, `brand-prelaunch`, `supplier-screen`): the raw 32-byte X25519 private key, base64url, whose public half you sent as `reply_key` |
| Node.js 20 or later | No packages, no network |

## Step 1. Check the key announcement (before sealing, and again when you verify)

The script checks:

1. `protocol` = `pocket-confidential/0.1` and `cipher` = `x25519-hkdf-sha256-aes-256-gcm`.
2. The Ed25519 signature over the canonical JSON of `announcement` (sorted keys, no spaces), using
   `announcement.job_ed25519_public_key`.
3. `encryption_public_key` is a 32-byte base64url X25519 key.
4. The lifetime is at most 24 hours (the job issues 6 hours). It was not expired when you sealed: pass
   `--at <time you sealed>` when checking an old answer.
5. Optionally, `artifact_digest` and `policy_digest` equal the values you expect (`--expect-artifact`,
   `--expect-policy`). The owner publishes each release's digests. Policy v23's artifact is
   `7ae800a71f10448ad415dff139c08e7eaa92b19b1f458a97e3522797a9220e53`.

**A valid signature alone proves little.** Whoever runs the queue could sign an announcement with a key of
their own. Step 3 is what ties the key to the job.

## Step 2. Check the signed result

The script checks:

1. `evidence.schema` = `pocket-confidential-evidence/0.1`.
2. `evidence.job_ed25519_public_key` equals the announcement's key, and `evidence.artifact_digest` equals the
   announcement's.
3. `evidence.output_hash` = SHA-256 of the canonical JSON of `result`.
4. The Ed25519 signature over the canonical JSON of `{result, evidence}`.
5. With `--input` and `--salt`: `evidence.input_commitment` = SHA-256 of (`canonical(input)` + salt hex). This
   proves the answer is for your input.
6. For a sealed answer (`result.status = "sealed_for_customer"`), with `--reply-private`: the reply was sealed
   to your key and is for this `request_id`. It then decrypts the reply (X25519 + HKDF-SHA256 + AES-256-GCM,
   AAD `reply|<request_id>`), checks the commitment inside the reply, and prints the answer. The signature in
   check 4 covers the ciphertext, so a changed byte fails there or fails the GCM tag.

## Step 3. Tie the job key to the Acurast chain (needs network, once per job)

This is PROOF's public recipe; it is not part of our code. Run it with the four values from `evidence`
(or the announcement):

- `acurast_origin`, `acurast_job_id`: the on-chain job id
- `job_ed25519_public_key`: the key that should have been published for that job
- `artifact_digest`: the build that job should have run

Recipe: <https://docs.proof.computer/liskov/operate/verify-job-keys> (script `examples/liskov-v1/verify-job-key`
in <https://github.com/proof-computer/docs>). Acurast drops a job's records about an hour after the job ends,
so use an archive node (the script's default is `wss://archive.mainnet.acurast.com`). If it confirms the key,
re-run this guide's script with `--expect-job-key <that key>`. That check then passes offline from then on.

The policy digest is not on chain; today only Liskov can vouch for it.

## Step 4. Run it

Save the script below as `verify-confidential.mjs`, then (**PowerShell (PC)**, in the folder with your files):

```powershell
node verify-confidential.mjs --announcement key.json --result result.json --input input.json --salt <your salt hex> --expect-job-key <key from step 3> --expect-artifact 7ae800a71f10448ad415dff139c08e7eaa92b19b1f458a97e3522797a9220e53
```

For a sealed answer, add `--reply-private <your reply private key, base64url>`. Do this only on your own
machine: the script does not send it anywhere, but it is a secret.

**What you should see:** a list of `PASS` lines, any `NOTE` lines for checks you skipped, then
`all checks passed` and exit code 0. Any `FAIL` line ends with `N check(s) FAILED` and exit code 1. Do not
rely on the answer then.

Tested 2026-11-29 against vectors made by `src/protocol.ts` (`announce`, `encryptRequest`, `sealResult`,
`sealReply`). A plain and a sealed answer passed. A one-field change to `result` failed
`output_hash` and `signature`, and a wrong `--expect-job-key` failed.

```js
// verify-confidential.mjs: offline check of a pocket-confidential/0.1 key announcement and signed result.
// Node 20+ and node:crypto only; no network, no packages.
//
//   node verify-confidential.mjs --announcement key.json [--result result.json]
//        [--input input.json --salt <hex>]        recompute your input commitment
//        [--reply-private <base64url>]            open a sealed answer (32-byte raw X25519 private key)
//        [--expect-job-key <hex>]                 the key PROOF's on-chain recipe found for the job
//        [--expect-artifact <hex>] [--expect-policy <hex>]
//        [--at <ISO time>]                        judge expiry at this time instead of now
//
// Exit code 0 = every check passed, 1 = at least one failed.
import { createHash, createPrivateKey, createPublicKey, createDecipheriv, diffieHellman, hkdfSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";

const PROTOCOL = "pocket-confidential/0.1";
const CIPHER = "x25519-hkdf-sha256-aes-256-gcm";
const EVIDENCE_SCHEMA = "pocket-confidential-evidence/0.1";

// Canonical JSON exactly as src/protocol.ts canonical(): sorted keys, no spaces, undefined dropped.
function canonical(v) {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") { if (!Number.isFinite(v)) throw new Error("non-finite number"); return JSON.stringify(v); }
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object") return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  throw new Error(`unsupported ${typeof v}`);
}
const sha256hex = (s) => createHash("sha256").update(s).digest("hex");
const b64u = (s) => Buffer.from(s, "base64url");
const edKey = (hex) => createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(hex, "hex")]), format: "der", type: "spki" });
const xPub = (raw) => createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), raw]), format: "der", type: "spki" });
const xPriv = (raw) => createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), raw]), format: "der", type: "pkcs8" });
function edVerify(pubHex, message, sigHex) {
  try {
    if (!/^[0-9a-f]{64}$/i.test(pubHex) || !/^[0-9a-f]{128}$/i.test(sigHex)) return false;
    return verify(null, Buffer.from(message, "utf8"), edKey(pubHex), Buffer.from(sigHex, "hex"));
  } catch { return false; }
}

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
const load = (f) => JSON.parse(readFileSync(f, "utf8").replace(/^﻿/, ""));
const at = args.at ? Date.parse(args.at) : Date.now();
let failed = 0;
const check = (ok, label) => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); if (!ok) failed++; };
const note = (label) => console.log(`NOTE  ${label}`);

// 1. Key announcement: the body of GET /v1/key, or just {announcement, signature}.
const annFile = load(args.announcement);
const ann = annFile.announcement, annSig = annFile.signature;
check(ann.protocol === PROTOCOL && ann.cipher === CIPHER, `protocol ${ann.protocol}, cipher ${ann.cipher}`);
check(edVerify(ann.job_ed25519_public_key, canonical(ann), annSig), "announcement signature (Ed25519 over canonical JSON of announcement)");
check(/^[A-Za-z0-9_-]{43}$/.test(ann.encryption_public_key), "encryption_public_key is a 32-byte base64url key");
const exp = Date.parse(ann.expires_at);
check(Date.parse(ann.issued_at) < exp && exp - Date.parse(ann.issued_at) <= 24 * 3600_000, `lifetime ${ann.issued_at} -> ${ann.expires_at} (at most 24 h)`);
if (exp > at) check(true, `not expired at ${new Date(at).toISOString()}`);
else note(`expired at ${new Date(at).toISOString()} (expected when checking an old answer; use --at to judge it at the time you sealed)`);
if (args["expect-job-key"]) check(args["expect-job-key"].toLowerCase() === ann.job_ed25519_public_key.toLowerCase(), "job key equals the key found on chain");
else note("job key not compared with the chain: run PROOF's verify-job-key recipe and pass --expect-job-key");
if (args["expect-artifact"]) check(String(ann.artifact_digest).replace(/^sha256:/, "") === args["expect-artifact"].replace(/^sha256:/, ""), `artifact_digest ${ann.artifact_digest}`);
if (args["expect-policy"]) check(String(ann.policy_digest).replace(/^sha256:/, "") === args["expect-policy"].replace(/^sha256:/, ""), `policy_digest ${ann.policy_digest}`);

// 2. Signed result: the body of POST /v1/result (status done, or a watch's latest/alert), or the sealed object.
if (args.result) {
  const r = load(args.result);
  const sealed = r.sealed ?? r.watch?.latest ?? r;
  const { result, evidence, signature } = sealed;
  check(evidence?.schema === EVIDENCE_SCHEMA, `evidence schema ${evidence?.schema}`);
  check(evidence.job_ed25519_public_key.toLowerCase() === ann.job_ed25519_public_key.toLowerCase(), "result signed by the announced job key");
  check(evidence.artifact_digest === ann.artifact_digest, "result names the same artifact_digest as the announcement");
  check(evidence.output_hash === sha256hex(canonical(result)), "output_hash = sha256(canonical(result))");
  check(edVerify(evidence.job_ed25519_public_key, canonical({ result, evidence }), signature), "result signature (Ed25519 over canonical JSON of {result, evidence})");
  if (args.input && args.salt) check(evidence.input_commitment === sha256hex(canonical(load(args.input)) + args.salt), "input_commitment = sha256(canonical(your input) + your salt)");
  else note(`input_commitment ${evidence.input_commitment} not recomputed (pass --input and --salt)`);

  // 3. Sealed answer (counterparty-screen, evidence-chain, private-treasury, watchlist-screen, brand-prelaunch, supplier-screen).
  if (result?.status === "sealed_for_customer") {
    const rep = result.reply;
    check(rep.service === "reply" && rep.request_id === evidence.request_id, "sealed reply is for this request");
    if (args["reply-private"]) {
      const priv = xPriv(b64u(args["reply-private"]));
      const myPub = createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(-32);
      check(Buffer.from(myPub).toString("base64url") === rep.to, "reply was sealed to your reply_key");
      const eph = b64u(rep.ephemeral_public_key);
      const k = Buffer.from(hkdfSync("sha256", diffieHellman({ privateKey: priv, publicKey: xPub(eph) }), Buffer.concat([eph, myPub]), Buffer.from(`${PROTOCOL}|${rep.request_id}`), 32));
      try {
        const d = createDecipheriv("aes-256-gcm", k, b64u(rep.iv));
        d.setAAD(Buffer.from(`reply|${rep.request_id}`));
        d.setAuthTag(b64u(rep.tag));
        const body = JSON.parse(Buffer.concat([d.update(b64u(rep.ciphertext)), d.final()]).toString("utf8"));
        check(sha256hex(canonical(body.input) + body.salt) === rep.input_commitment, "decrypted answer matches the commitment inside the signed reply");
        console.log("ANSWER", JSON.stringify(body.input, null, 2));
      } catch (e) { check(false, `decrypt sealed reply (${e.message})`); }
    } else note("sealed answer not opened (pass --reply-private)");
  }
  note(`computed_at ${evidence.computed_at}; acurast_origin ${evidence.acurast_origin}; acurast_job_id ${evidence.acurast_job_id}; processor ${evidence.processor}`);
}
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exitCode = failed ? 1 : 0;
```

## Common failures

| FAIL line | Likely cause |
|---|---|
| `announcement signature` | The file was edited or re-encoded. Save the raw response body; key order does not matter, values do |
| `result signed by the announced job key` | The answer came from another job (two jobs run at once, about 6 h each). Use the announcement whose `encryption_public_key` equals your request's `to` |
| `result names the same artifact_digest` | The announcement and result are from different builds; same fix |
| `input_commitment` | Wrong salt, or the input file differs from what you sealed (numbers and strings must be identical) |
| `reply was sealed to your reply_key` | Wrong private key, or the answer is for another request |
| `job key equals the key found on chain` | **Stop.** The key is not the one the Acurast chain records for that job |

## Witnesses

Signed witnesses (`pocket-confidential-witness/0.1`) are checked by the queue repository's
`tools/verify-witness.mjs`, which also repeats each chain read at the recorded block:

```powershell
node tools/verify-witness.mjs witness.json --rpc ethereum=https://<your archive node>
```
