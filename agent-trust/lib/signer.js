// Ed25519 signing for decision packages (agent-trust 1.8.0, owner decision 2026-11-29).
//
// The key lives in the service's data volume (AT_SIGNING_KEY_FILE, default /var/lib/agent-trust/signing-key.pem),
// is created there on first start (mode 600) and never leaves it; nothing here logs or returns the private key.
// The public key is served at GET /v1/signing-key and published in the repo.
//
// What is signed: the canonical JSON (object keys sorted at every level, no whitespace; same rule as TCS-6
// lib/canonical.js) of the response WITHOUT its `signature` and `verified` fields. `verified` is derived from the
// signed fields and points back at this signature through attestation_ref, so it cannot be inside it.
// To verify: drop `signature` and `verified`, canonicalize, check payload_hash = sha256 of those bytes, then check
// the Ed25519 signature over the same bytes with public_key_hex.
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ALG = "Ed25519";
const SCHEME = "agent-trust-signature/1";

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

const rawPublic = (pub) => pub.export({ format: "der", type: "spki" }).subarray(-32);

function loadOrCreate(file) {
  if (!file) return null;
  let pem;
  try {
    pem = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    const { privateKey } = crypto.generateKeyPairSync("ed25519");
    pem = privateKey.export({ format: "pem", type: "pkcs8" });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, pem, { mode: 0o600, flag: "wx" });
  }
  const priv = crypto.createPrivateKey(pem);
  const pub = crypto.createPublicKey(priv);
  const raw = rawPublic(pub);
  return { priv, pub, public_key_hex: raw.toString("hex"), key_id: `agent-trust-${crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16)}` };
}

function createSigner(file = process.env.AT_SIGNING_KEY_FILE) {
  let key = null;
  let error = null;
  try {
    key = loadOrCreate(file);
  } catch (e) {
    error = String(e.message || e).slice(0, 200);
  }
  return {
    available: () => !!key,
    publicInfo: () => (key
      ? { scheme: SCHEME, alg: ALG, key_id: key.key_id, public_key_hex: key.public_key_hex, public_key_pem: key.pub.export({ format: "pem", type: "spki" }), signs: "canonical JSON of the response without its signature and verified fields" }
      : { scheme: SCHEME, alg: ALG, key_id: null, public_key_hex: null, error: error || "no signing key is configured on this backend" }),
    // Returns {...body, signature} (signature null when no key is configured).
    sign(body, nowIso = new Date().toISOString()) {
      const { signature: _s, verified: _v, ...payload } = body;
      if (!key) return { ...body, signature: null };
      const bytes = Buffer.from(canonicalJson(payload), "utf8");
      return {
        ...body,
        signature: {
          scheme: SCHEME, alg: ALG, key_id: key.key_id, public_key_hex: key.public_key_hex, signed_at: nowIso,
          payload_hash: `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`,
          value: crypto.sign(null, bytes, key.priv).toString("base64url"), value_encoding: "base64url",
        },
      };
    },
  };
}

// Offline check, for tests and for anyone holding the public key.
function verifySigned(body) {
  const sig = body && body.signature;
  if (!sig || sig.alg !== ALG) return { ok: false, reason: "no Ed25519 signature" };
  const { signature: _s, verified: _v, ...payload } = body;
  const bytes = Buffer.from(canonicalJson(payload), "utf8");
  const hash = `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;
  if (hash !== sig.payload_hash) return { ok: false, reason: "payload_hash does not match" };
  const pub = crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(sig.public_key_hex, "hex")]), format: "der", type: "spki" });
  return crypto.verify(null, bytes, pub, Buffer.from(sig.value, "base64url")) ? { ok: true } : { ok: false, reason: "bad signature" };
}

module.exports = { createSigner, verifySigned, canonicalJson, SCHEME };
