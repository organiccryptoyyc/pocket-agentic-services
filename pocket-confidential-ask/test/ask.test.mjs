// node --test test/   (no network beyond 127.0.0.1)
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import * as pc from "../src/pc.js";

const require = createRequire(import.meta.url);
const { createServer } = require("../server.js");
const X_SPKI = Buffer.from("302a300506032b656e032100", "hex");
const ED_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const raw = (k) => k.export({ format: "der", type: "spki" }).subarray(-32);
const xpub = (b) => crypto.createPublicKey({ key: Buffer.concat([X_SPKI, Buffer.from(b)]), format: "der", type: "spki" });

// The job side, written with node:crypto exactly as the worker's src/protocol.ts does it.
function jobDecrypt(req, priv, pubRaw) {
  const eph = Buffer.from(req.ephemeral_public_key, "base64url");
  const shared = crypto.diffieHellman({ privateKey: priv, publicKey: xpub(eph) });
  const k = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.concat([eph, pubRaw]), Buffer.from(`pocket-confidential/0.1|${req.request_id}`), 32));
  const d = crypto.createDecipheriv("aes-256-gcm", k, Buffer.from(req.iv, "base64url"));
  d.setAAD(Buffer.from(`${req.service}|${req.request_id}`));
  d.setAuthTag(Buffer.from(req.tag, "base64url"));
  const body = JSON.parse(Buffer.concat([d.update(Buffer.from(req.ciphertext, "base64url")), d.final()]).toString("utf8"));
  assert.equal(pc.sha256hex(pc.canonical(body.input) + body.salt), req.input_commitment);
  return body.input;
}
function jobSealReply(answer, replyPubB64u, requestId) {
  const to = Buffer.from(replyPubB64u, "base64url");
  const eph = crypto.generateKeyPairSync("x25519");
  const ephRaw = raw(eph.publicKey);
  const salt = crypto.randomBytes(16).toString("hex");
  const k = Buffer.from(crypto.hkdfSync("sha256", crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: xpub(to) }), Buffer.concat([ephRaw, to]), Buffer.from(`pocket-confidential/0.1|${requestId}`), 32));
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", k, iv);
  c.setAAD(Buffer.from(`reply|${requestId}`));
  const ct = Buffer.concat([c.update(pc.canonical({ salt, input: answer }), "utf8"), c.final()]);
  return { protocol: pc.PROTOCOL, cipher: pc.CIPHER, service: "reply", request_id: requestId, to: replyPubB64u, ephemeral_public_key: ephRaw.toString("base64url"),
    iv: iv.toString("base64url"), ciphertext: ct.toString("base64url"), tag: c.getAuthTag().toString("base64url"), input_commitment: pc.sha256hex(pc.canonical(answer) + salt) };
}

test("the page's sealing opens with the job's construction; replies and signatures check out", async () => {
  const job = crypto.generateKeyPairSync("x25519");
  const to = raw(job.publicKey);
  const input = { payment_usd: 250000, vendor: { name: "Nørthwind" }, wallets: [{ chain: "base", address: "0xabc" }], reserve_usd: 1 };
  const { request } = await pc.seal("payment-check", input, to.toString("base64url"));
  assert.match(request.request_id, /^[0-9a-f]{24}$/);
  assert.deepEqual(jobDecrypt(request, job.privateKey, to), input);

  const reply = pc.newReplyKey();
  const answer = { verdict: "clear_to_pay", reasons: [] };
  assert.deepEqual(await pc.openReply(jobSealReply(answer, reply.pubB64u, request.request_id), reply.priv), answer);
  await assert.rejects(pc.openReply(jobSealReply(answer, pc.newReplyKey().pubB64u, request.request_id), reply.priv));

  const ed = crypto.generateKeyPairSync("ed25519");
  const edHex = raw(ed.publicKey).toString("hex");
  const sign = (s) => crypto.sign(null, Buffer.from(s, "utf8"), ed.privateKey).toString("hex");
  const a = { protocol: pc.PROTOCOL, cipher: pc.CIPHER, job_ed25519_public_key: edHex, encryption_public_key: to.toString("base64url"), expires_at: new Date(Date.now() + 3600e3).toISOString() };
  assert.deepEqual(pc.verifyAnnouncement({ announcement: a, signature: sign(pc.canonical(a)) }), []);
  assert.deepEqual(pc.verifyAnnouncement({ announcement: { ...a, encryption_public_key: "x" }, signature: sign(pc.canonical(a)) }), ["bad announcement signature"]);

  const result = { status: "sealed_for_customer" };
  const evidence = { schema: pc.EVIDENCE_SCHEMA, input_commitment: request.input_commitment, output_hash: pc.sha256hex(pc.canonical(result)), job_ed25519_public_key: edHex };
  const sealed = { result, evidence, signature: sign(pc.canonical({ result, evidence })) };
  assert.deepEqual(pc.verifyResult(sealed, { input_commitment: request.input_commitment, job_key: edHex }), []);
  assert.ok(pc.verifyResult({ ...sealed, result: { status: "x" } }, { input_commitment: request.input_commitment, job_key: edHex }).length > 0);
  assert.deepEqual(pc.verifyResult(sealed, { input_commitment: "other", job_key: edHex }), ["result is for a different input"]);
  assert.ok(ED_SPKI);
});

test("forwarder: page files, free key from the queue, portal calls with the payment header, nothing else", async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url.endsWith("/v1/key")) return new Response(JSON.stringify({ announcement: { a: 1 } }), { status: 200 });
    if (url === "http://pocket-confidential-queue-backend:8080/v1/result") return new Response(JSON.stringify({ status: "done", from: "queue" }), { status: 200 });
    if (!opts.headers["payment-signature"]) return new Response(JSON.stringify({ x402Version: 2 }), { status: 402, headers: { "payment-required": "eyJ4IjoxfQ==" } });
    return new Response(JSON.stringify({ data: { status: "queued", request_id: "a".repeat(24) } }), { status: 202, headers: { "payment-response": "eyJzdWNjZXNzIjp0cnVlfQ==" } });
  };
  const srv = createServer({ fetchImpl });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const page = await fetch(base + "/");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy"), /connect-src 'self'/);
    assert.match(await page.text(), /Ask Pocket Confidential/);
    assert.equal((await fetch(base + "/agent.txt")).status, 200);
    assert.equal((await fetch(base + "/../server.js")).status, 404);

    assert.deepEqual(await (await fetch(base + "/api/key")).json(), { announcement: { a: 1 } });
    assert.match(calls.at(-1).url, /pocket-confidential-queue-backend:8080\/v1\/key$/);

    const quote = await fetch(base + "/api/submit", { method: "POST", headers: { "content-type": "application/json" }, body: '{"request":{}}' });
    assert.equal(quote.status, 402);
    assert.equal(quote.headers.get("payment-required"), "eyJ4IjoxfQ==");
    assert.equal(calls.at(-1).url, "https://agent.pocket.network/v1/pocket-confidential/v1/submit");

    // Before a paid submit, the free answer route knows no id.
    assert.equal((await fetch(base + "/api/answer", { method: "POST", body: JSON.stringify({ request_id: "a".repeat(24) }) })).status, 404);
    const paid = await fetch(base + "/api/submit", { method: "POST", headers: { "content-type": "application/json", "payment-signature": "eyJhIjoxfQ==" }, body: '{"request":{}}' });
    assert.equal(paid.status, 202);
    // After it, the answer comes from our own queue, free.
    assert.deepEqual(await (await fetch(base + "/api/answer", { method: "POST", body: JSON.stringify({ request_id: "a".repeat(24) }) })).json(), { status: "done", from: "queue" });
    assert.equal((await fetch(base + "/api/answer", { method: "POST", body: JSON.stringify({ request_id: "b".repeat(24) }) })).status, 404);
    assert.equal(paid.headers.get("payment-response"), "eyJzdWNjZXNzIjp0cnVlfQ==");
    assert.equal(calls.filter((c) => c.url.endsWith("/v1/submit")).at(-1).opts.headers["payment-signature"], "eyJhIjoxfQ==");

    assert.equal((await fetch(base + "/api/result", { method: "POST", body: "not json" })).status, 400);
    assert.equal((await fetch(base + "/api/submit", { method: "POST", headers: { "payment-signature": "bad header!" }, body: "{}" })).status, 400);
    assert.equal((await fetch(base + "/api/other", { method: "POST", body: "{}" })).status, 404);
    assert.equal((await fetch(base + "/api/submit", { method: "POST", body: JSON.stringify({ x: "y".repeat(70000) }) }).catch(() => ({ status: 413 }))).status, 413);
    const n = calls.length;
    assert.ok(calls.slice(0, n).every((c) => c.url.startsWith("https://agent.pocket.network/v1/pocket-confidential/") || c.url.startsWith("http://pocket-confidential-queue-backend:8080/")), "forwards nowhere else");
  } finally {
    srv.close();
  }
});
