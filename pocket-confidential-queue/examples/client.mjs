// Reference client for the Pocket service `pocket-confidential` (protocol pocket-confidential/0.1).
// Node.js 20+, no packages. Nothing here pays or talks to a network:
// you send the request body with whatever can call Pocket for you (a gateway, or an x402 wallet tool).
//
//   node client.mjs reply-key --out reply.json              a reply key pair, for the sealed services
//   node client.mjs seal <service> input.json --key key.json [--reply reply.json] --out job
//        writes job.submit.json (the POST /v1/submit body) and job.state.json (keep it private)
//   node client.mjs open result.json --state job.state.json
//        verifies a POST /v1/result (or waiting /v1/submit) answer, opens it if sealed, prints it
//
// key.json is the body of GET /v1/key. Answers wrapped by the Agentic Portal as {portal, data} are accepted.
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const PROTOCOL = "pocket-confidential/0.1";
export const CIPHER = "x25519-hkdf-sha256-aes-256-gcm";
export const NEEDS_REPLY_KEY = ["counterparty-screen", "evidence-chain", "private-treasury", "watchlist-screen", "brand-prelaunch", "supplier-screen", "payment-check"];

// JSON with object keys sorted and no spaces: every hash and signature is over this text (UTF-8).
export const canonical = (v) => Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`
  : JSON.stringify(v);
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const b64u = (b) => Buffer.from(b).toString("base64url");
const un = (s) => Buffer.from(s, "base64url");
const X_PUB = Buffer.from("302a300506032b656e032100", "hex");
const X_PRIV = Buffer.from("302e020100300506032b656e04220420", "hex");
const ED_PUB = Buffer.from("302a300506032b6570032100", "hex");
const xPub = (raw) => createPublicKey({ key: Buffer.concat([X_PUB, raw]), format: "der", type: "spki" });
const xPriv = (raw) => createPrivateKey({ key: Buffer.concat([X_PRIV, raw]), format: "der", type: "pkcs8" });
const pubRaw = (k) => createPublicKey(k).export({ format: "der", type: "spki" }).subarray(-32);
const privRaw = (k) => k.export({ format: "der", type: "pkcs8" }).subarray(-32);
const edOk = (pubHex, text, sigHex) => { try { return verify(null, Buffer.from(text, "utf8"), createPublicKey({ key: Buffer.concat([ED_PUB, Buffer.from(pubHex, "hex")]), format: "der", type: "spki" }), Buffer.from(sigHex, "hex")); } catch { return false; } };
const aes = (priv, peerRaw, eph, to, id) => Buffer.from(hkdfSync("sha256", diffieHellman({ privateKey: priv, publicKey: xPub(peerRaw) }), Buffer.concat([eph, to]), Buffer.from(`${PROTOCOL}|${id}`), 32));
export const unwrap = (x) => (x && x.portal && x.data ? x.data : x);

export function newReplyKey() {
  const { privateKey } = generateKeyPairSync("x25519");
  return { reply_key: b64u(pubRaw(privateKey)), private_key: b64u(privRaw(privateKey)) };
}

export function checkKey(k, now = Date.now()) {
  const a = k && k.announcement, p = [];
  if (!a) return ["no announcement"];
  if (a.protocol !== PROTOCOL || a.cipher !== CIPHER) p.push("unknown protocol or cipher");
  if (!edOk(a.job_ed25519_public_key, canonical(a), k.signature)) p.push("bad announcement signature");
  if (!(Date.parse(a.expires_at) > now)) p.push("announcement expired: fetch /v1/key again");
  return p;
}

// `fixed` ({request_id, salt, iv, ephemeral_private}) exists only to reproduce the test vector.
export function seal(service, input, to64, fixed = {}) {
  const to = un(to64);
  const request_id = fixed.request_id ?? randomBytes(12).toString("hex");
  const salt = fixed.salt ?? randomBytes(16).toString("hex");
  const iv = fixed.iv ? un(fixed.iv) : randomBytes(12);
  const priv = fixed.ephemeral_private ? xPriv(un(fixed.ephemeral_private)) : generateKeyPairSync("x25519").privateKey;
  const eph = pubRaw(priv);
  const c = createCipheriv("aes-256-gcm", aes(priv, to, eph, to, request_id), iv);
  c.setAAD(Buffer.from(`${service}|${request_id}`));
  const ct = Buffer.concat([c.update(canonical({ salt, input }), "utf8"), c.final()]);
  return {
    request: { protocol: PROTOCOL, cipher: CIPHER, service, request_id, to: to64, ephemeral_public_key: b64u(eph), iv: b64u(iv),
      ciphertext: b64u(ct), tag: b64u(c.getAuthTag()), input_commitment: sha(canonical(input) + salt) },
    salt,
  };
}

// Opens an envelope with the recipient's private key. A sealed reply has service "reply".
export function open(e, private64) {
  const priv = xPriv(un(private64)), me = pubRaw(priv), eph = un(e.ephemeral_public_key);
  const d = createDecipheriv("aes-256-gcm", aes(priv, eph, eph, me, e.request_id), un(e.iv));
  d.setAAD(Buffer.from(`${e.service}|${e.request_id}`));
  d.setAuthTag(un(e.tag));
  const body = JSON.parse(Buffer.concat([d.update(un(e.ciphertext)), d.final()]).toString("utf8"));
  if (sha(canonical(body.input) + body.salt) !== e.input_commitment) throw new Error("content does not match its commitment");
  return body.input;
}

export function checkResult(s, { request_id, input_commitment, job_key }) {
  const e = s && s.evidence, p = [];
  if (!e) return ["no signed result"];
  if (e.request_id !== request_id) p.push("result is for another request");
  if (e.input_commitment !== input_commitment) p.push("result is for a different input");
  if (String(e.job_ed25519_public_key).toLowerCase() !== job_key.toLowerCase()) p.push("signed by a different job key");
  if (e.output_hash !== sha(canonical(s.result))) p.push("output hash does not match");
  if (!edOk(job_key, canonical({ result: s.result, evidence: e }), s.signature)) p.push("bad result signature");
  return p;
}

function main([cmd, ...rest]) {
  const pos = [], opt = {};
  for (let i = 0; i < rest.length; i++) rest[i].startsWith("--") ? (opt[rest[i].slice(2)] = rest[++i]) : pos.push(rest[i]);
  const read = (f) => JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
  const save = (f, x) => writeFileSync(f, JSON.stringify(x, null, 2) + "\n", { mode: 0o600 });
  const stop = (m) => { console.error(m); process.exit(1); };
  if (cmd === "reply-key" && opt.out) { save(opt.out, newReplyKey()); return console.log(`wrote ${opt.out} (keep it private)`); }
  if (cmd === "seal" && pos.length === 2 && opt.key && opt.out) {
    const [service, file] = pos, k = unwrap(read(opt.key)), input = read(file);
    const bad = checkKey(k);
    if (bad.length) stop(`key not accepted: ${bad.join("; ")}`);
    const reply = opt.reply ? read(opt.reply) : null;
    if (NEEDS_REPLY_KEY.includes(service)) { if (!reply) stop(`${service} answers sealed to you: make a reply key and pass --reply`); input.reply_key = reply.reply_key; }
    const { request, salt } = seal(service, input, k.announcement.encryption_public_key);
    save(`${opt.out}.submit.json`, { request, wait: 5 });
    save(`${opt.out}.state.json`, { service, request_id: request.request_id, input_commitment: request.input_commitment, job_key: k.announcement.job_ed25519_public_key, salt, input, reply_private_key: reply && reply.private_key });
    return console.log(`POST ${opt.out}.submit.json to /v1/submit, then POST {"request_id":"${request.request_id}"} to /v1/result`);
  }
  if (cmd === "open" && pos.length === 1 && opt.state) {
    const st = read(opt.state), r = unwrap(read(pos[0]));
    const s = r.sealed ?? r.watch?.alert ?? r.watch?.latest;
    if (!s) stop(`no answer yet: status ${r.status}${r.error ? ` (${r.error.code}: ${r.error.message})` : ""}`);
    const bad = checkResult(s, st);
    if (bad.length) stop(`DO NOT USE: ${bad.join("; ")}`);
    const answer = s.result.status === "sealed_for_customer" ? open(s.result.reply, st.reply_private_key) : s.result;
    return console.log(JSON.stringify({ verified: true, answer }, null, 2));
  }
  stop("usage: client.mjs reply-key --out F | seal SERVICE INPUT.json --key KEY.json [--reply F] --out NAME | open RESULT.json --state NAME.state.json");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
