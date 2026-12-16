// Pocket Confidential client crypto (protocol pocket-confidential/0.1), for the browser and Node.
// Same construction as the worker's src/protocol.ts: X25519 + HKDF-SHA256 + AES-256-GCM to seal,
// Ed25519 to check the job's key announcement and its signed results. Nothing here talks to a
// network; the page calls it on the user's own device.
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

export const PROTOCOL = "pocket-confidential/0.1";
export const CIPHER = "x25519-hkdf-sha256-aes-256-gcm";
export const EVIDENCE_SCHEMA = "pocket-confidential-evidence/0.1";
const enc = new TextEncoder();
const dec = new TextDecoder();

export function canonical(v) {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") { if (!Number.isFinite(v)) throw new Error("canonical: non-finite number"); return JSON.stringify(v); }
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object") return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  throw new Error(`canonical: unsupported ${typeof v}`);
}
export const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const unhex = (h) => Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));
export const sha256hex = (s) => hex(sha256(typeof s === "string" ? enc.encode(s) : s));
export function b64u(b) {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function unb64u(s) {
  const t = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(t, (c) => c.charCodeAt(0));
}
const random = (n) => crypto.getRandomValues(new Uint8Array(n));
const concat = (a, b) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
const edOk = (pubHex, msg, sigHex) => { try { return ed25519.verify(unhex(sigHex), enc.encode(msg), unhex(pubHex)); } catch { return false; } };

// The key announcement from GET /v1/key (the portal wraps it in {portal, data}).
export function verifyAnnouncement(k, now = Date.now()) {
  const p = [];
  const a = k && k.announcement;
  if (!a) return ["no announcement"];
  if (a.protocol !== PROTOCOL || a.cipher !== CIPHER) p.push("unknown protocol or cipher");
  if (!edOk(a.job_ed25519_public_key, canonical(a), k.signature)) p.push("bad announcement signature");
  if (!(Date.parse(a.expires_at) > now)) p.push("announcement expired");
  return p;
}

async function aesKey(shared, ephRaw, toRaw, requestId) {
  const k = hkdf(sha256, shared, concat(ephRaw, toRaw), enc.encode(`${PROTOCOL}|${requestId}`), 32);
  return crypto.subtle.importKey("raw", k, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export function newReplyKey() {
  const priv = x25519.utils.randomSecretKey();
  return { priv, pubB64u: b64u(x25519.getPublicKey(priv)) };
}

export async function seal(service, input, toB64u, { requestId = hex(random(12)), saltHex = hex(random(16)) } = {}) {
  const to = unb64u(toB64u);
  const eph = x25519.utils.randomSecretKey();
  const ephRaw = x25519.getPublicKey(eph);
  const key = await aesKey(x25519.getSharedSecret(eph, to), ephRaw, to, requestId);
  const iv = random(12);
  const out = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`${service}|${requestId}`) }, key,
    enc.encode(canonical({ salt: saltHex, input }))));
  return {
    request: {
      protocol: PROTOCOL, cipher: CIPHER, service, request_id: requestId, to: toB64u, ephemeral_public_key: b64u(ephRaw),
      iv: b64u(iv), ciphertext: b64u(out.subarray(0, out.length - 16)), tag: b64u(out.subarray(out.length - 16)),
      input_commitment: sha256hex(canonical(input) + saltHex),
    },
    saltHex,
  };
}

// A sealed reply (payment-check): same construction, sealed to the reply key, AAD "reply|<id>".
export async function openReply(reply, replyPriv) {
  if (!reply || reply.service !== "reply") throw new Error("not a sealed reply");
  const eph = unb64u(reply.ephemeral_public_key);
  const mine = x25519.getPublicKey(replyPriv);
  const key = await aesKey(x25519.getSharedSecret(replyPriv, eph), eph, mine, reply.request_id);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(reply.iv), additionalData: enc.encode(`reply|${reply.request_id}`) }, key,
    concat(unb64u(reply.ciphertext), unb64u(reply.tag)));
  const body = JSON.parse(dec.decode(plain));
  if (sha256hex(canonical(body.input) + body.salt) !== reply.input_commitment) throw new Error("reply does not match its commitment");
  return body.input;
}

// A signed result: {result, evidence, signature}, checked against what this device sent.
export function verifyResult(s, { input_commitment, job_key }) {
  const p = [];
  const e = s && s.evidence;
  if (!e) return ["no evidence"];
  if (e.schema !== EVIDENCE_SCHEMA) p.push("unknown evidence schema");
  if (e.input_commitment !== input_commitment) p.push("result is for a different input");
  if (String(e.job_ed25519_public_key).toLowerCase() !== String(job_key).toLowerCase()) p.push("signed by a different job key");
  if (e.output_hash !== sha256hex(canonical(s.result))) p.push("output hash does not match the result");
  if (!edOk(e.job_ed25519_public_key, canonical({ result: s.result, evidence: e }), s.signature)) p.push("bad result signature");
  return p;
}

// reserve-proof: the message each wallet signs (EIP-191 personal_sign), as the worker checks it.
export const ownershipMessage = (address, challenge) => `pocket-confidential reserve-proof\nI control ${address.toLowerCase()}\nchallenge: ${challenge}`;
