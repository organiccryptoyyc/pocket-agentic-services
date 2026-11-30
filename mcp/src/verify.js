// Offline check of an agent-trust action-preflight answer (agent-trust-signature/1): free, no network.
// Same rule as agent-trust lib/signer.js: drop `signature` and `verified`, canonical JSON (keys sorted at every
// level, no whitespace), payload_hash = sha256 of those bytes, Ed25519 signature over the same bytes.
import crypto from "node:crypto";

// Published in agent-trust/signing-keys.json (pocket-agentic-services repo).
export const PUBLISHED_KEYS = {
  "agent-trust-c071c8caf370ca56": { network: "main", public_key_hex: "da5d5f840311b7fbe12a1335c22fdbe94f554c2690fe33ceac66c55cd0d2eeeb" },
  "agent-trust-4d357cb7360fbd36": { network: "beta", public_key_hex: "51c16dfa6141d7d05c667f2f493b5917d70193700b8f464ad592b4e42e1e0e74" },
};

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export function verifyAnswer(answer) {
  const sig = answer && answer.signature;
  if (!sig || sig.alg !== "Ed25519") return { ok: false, reason: "the answer carries no Ed25519 signature" };
  const known = PUBLISHED_KEYS[sig.key_id];
  if (!known) return { ok: false, reason: `key ${sig.key_id} is not one of the published agent-trust keys` };
  if (known.public_key_hex !== sig.public_key_hex) return { ok: false, reason: "the public key in the answer is not the published key for that key_id" };
  const { signature: _s, verified: _v, ...payload } = answer;
  const bytes = Buffer.from(canonicalJson(payload), "utf8");
  const hash = `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;
  if (hash !== sig.payload_hash) return { ok: false, reason: "payload_hash does not match the answer (it was changed after signing)" };
  const pub = crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(known.public_key_hex, "hex")]), format: "der", type: "spki" });
  const good = crypto.verify(null, bytes, pub, Buffer.from(sig.value, "base64url"));
  return good ? { ok: true, key_id: sig.key_id, network: known.network, signed_at: sig.signed_at } : { ok: false, reason: "the Ed25519 signature does not verify" };
}
