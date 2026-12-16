// node --test test/queue.test.js   (no network beyond 127.0.0.1)
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const http = require("http");
const { createApp } = require("../server");
const { canonical, sha256hex, PROTOCOL, CIPHER, EVIDENCE_SCHEMA, WITNESS_SCHEMA } = require("../lib/verify");

const TOKEN = "j".repeat(48);

function jobKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  return { pub, sign: (s) => crypto.sign(null, Buffer.from(s, "utf8"), privateKey).toString("hex") };
}

function announcement(k, encKey, now) {
  const a = {
    protocol: PROTOCOL, cipher: CIPHER, application_id: "app-x", deployment_id: "dep-1", acurast_job_id: "job-1", processor: "p-1",
    artifact_digest: "sha256:ab", policy_digest: "cd", job_ed25519_public_key: k.pub, encryption_public_key: encKey,
    issued_at: new Date(now).toISOString(), expires_at: new Date(now + 6 * 3600_000).toISOString(),
  };
  return { announcement: a, signature: k.sign(canonical(a)) };
}

function sealedRequest(to, id) {
  return { protocol: PROTOCOL, cipher: CIPHER, service: "treasury-stress", request_id: id, to, ephemeral_public_key: "AAAA", iv: "BBBB", ciphertext: "CCCC", tag: "DDDD", input_commitment: sha256hex(id) };
}

function seal(k, req, result) {
  const evidence = { schema: EVIDENCE_SCHEMA, service: req.service, service_version: "0.1.0", request_id: req.request_id, input_commitment: req.input_commitment, output_hash: sha256hex(canonical(result)), job_ed25519_public_key: k.pub };
  return { result, evidence, signature: k.sign(canonical({ result, evidence })) };
}

async function start(now, signals = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cq-"));
  const app = createApp({ dataDir: dir, jobToken: TOKEN, now, signals });
  await new Promise((r) => app.publicServer.listen(0, "127.0.0.1", r));
  await new Promise((r) => app.jobServer.listen(0, "127.0.0.1", r));
  await new Promise((r) => app.peerServer.listen(0, "127.0.0.1", r));
  const peer = `http://127.0.0.1:${app.peerServer.address().port}`;
  const pub = `http://127.0.0.1:${app.publicServer.address().port}`;
  const job = `http://127.0.0.1:${app.jobServer.address().port}`;
  const call = async (base, method, p, body, auth) => {
    const r = await fetch(base + p, { method, headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  return { app, dir, pub: (m, p, b) => call(pub, m, p, b), job: (m, p, b, auth = TOKEN) => call(job, m, p, b, auth), peer: (m, p, b) => call(peer, m, p, b), close: () => { app.publicServer.close(); app.jobServer.close(); app.peerServer.close(); } };
}

const ENC = "x".repeat(43);

test("full cycle: key, submit, lease, sealed result, read back", async () => {
  let t = Date.parse("2026-11-20T00:00:00Z");
  const q = await start(() => t);
  try {
    assert.strictEqual((await q.pub("GET", "/v1/key")).status, 503, "no key before the job announces");
    const k = jobKey();
    assert.strictEqual((await q.job("POST", "/job/keys", announcement(k, ENC, t), "wrong-token-wrong-token-wrong-token")).status, 401);
    assert.strictEqual((await q.job("POST", "/job/keys", announcement(k, ENC, t))).status, 200);
    const key = await q.pub("GET", "/v1/key");
    assert.strictEqual(key.body.announcement.encryption_public_key, ENC);

    const req = sealedRequest(ENC, "a".repeat(24));
    const sub = await q.pub("POST", "/v1/submit", { request: req });
    assert.strictEqual(sub.status, 202);
    assert.strictEqual((await q.pub("POST", "/v1/submit", { request: req })).status, 409, "duplicate request_id refused");
    assert.strictEqual((await q.pub("POST", "/v1/result", { request_id: req.request_id })).body.status, "queued");

    const leased = await q.job("GET", `/job/requests?to=${ENC}&max=5`);
    assert.deepStrictEqual(leased.body.requests.map((r) => r.request_id), [req.request_id]);
    assert.strictEqual((await q.pub("POST", "/v1/result", { request_id: req.request_id })).body.status, "working");
    assert.strictEqual((await q.job("GET", `/job/requests?to=${ENC}`)).body.requests.length, 0, "leased requests are not handed out twice");

    // A result signed by another key, or for another input, is refused.
    const other = jobKey();
    assert.strictEqual((await q.job("POST", "/job/results", { request_id: req.request_id, sealed: seal(other, req, { status: "within_limits" }) })).status, 400);
    const wrongInput = seal(k, { ...req, input_commitment: sha256hex("other") }, { status: "x" });
    assert.match((await q.job("POST", "/job/results", { request_id: req.request_id, sealed: wrongInput })).body.error.message, /different input/);

    const good = seal(k, req, { status: "within_limits", scenarios: [] });
    assert.strictEqual((await q.job("POST", "/job/results", { request_id: req.request_id, sealed: good })).status, 200);
    const done = await q.pub("POST", "/v1/result", { request_id: req.request_id });
    assert.strictEqual(done.body.status, "done");
    assert.deepStrictEqual(done.body.sealed, good);
    // 0.9.0: the shared verified block (pocket-agentic-envelope/2): who signed, which build, never what it says.
    const ENV = path.join(__dirname, "..", "..", "docs", "envelope");
    assert.strictEqual(fs.readFileSync(path.join(__dirname, "..", "lib", "verified-core.js"), "utf8"), fs.readFileSync(path.join(ENV, "verified-core.js"), "utf8"));
    const { validate } = await import(require("url").pathToFileURL(path.join(ENV, "validate.mjs")).href);
    const v2 = JSON.parse(fs.readFileSync(path.join(ENV, "pocket-agentic-envelope-v2.schema.json"), "utf8"));
    const v = done.body.verified;
    assert.deepStrictEqual(validate(v2, v), []);
    assert.strictEqual(v.subject.id, `topic:pocket-confidential:${req.service}`);
    assert.strictEqual(v.attestation_ref.key_id, good.evidence.job_ed25519_public_key);
    assert.strictEqual(v.attestation_ref.payload_hash, `sha256:${good.evidence.output_hash}`);
    assert.strictEqual(v.attestation_ref.verification_status, "valid");
    assert.ok(!JSON.stringify(v).includes(JSON.stringify(good.result)), "the block never repeats the answer");

    // Nothing on disk but ciphertext, commitments and signed results.
    const disk = fs.readFileSync(path.join(q.dir, "queue-state.json"), "utf8");
    assert.ok(!/private|secret|token/i.test(disk));
  } finally {
    q.close();
  }
});

test("forged or expired announcements are refused; stale keys and bad requests too", async () => {
  let t = Date.parse("2026-11-20T00:00:00Z");
  const q = await start(() => t);
  try {
    const k = jobKey();
    const a = announcement(k, ENC, t);
    const forged = { ...a, announcement: { ...a.announcement, encryption_public_key: "y".repeat(43) } };
    assert.match((await q.job("POST", "/job/keys", forged)).body.error.message, /bad announcement signature/);
    const old = announcement(k, ENC, t - 7 * 3600_000);
    assert.match((await q.job("POST", "/job/keys", old)).body.error.message, /expired/);

    await q.job("POST", "/job/keys", a);
    assert.strictEqual((await q.pub("POST", "/v1/submit", { request: sealedRequest("z".repeat(43), "b".repeat(24)) })).body.error.code, "stale_key");
    assert.strictEqual((await q.pub("POST", "/v1/submit", { request: { ...sealedRequest(ENC, "c".repeat(24)), input_commitment: "nope" } })).status, 400);
    assert.strictEqual((await q.job("GET", `/job/requests?to=${"z".repeat(43)}`)).body.error.code, "unknown_key");
  } finally {
    q.close();
  }
});

test("an unfinished lease comes back after 2 minutes; errors are stored as codes", async () => {
  let t = Date.parse("2026-11-20T00:00:00Z");
  const q = await start(() => t);
  try {
    const k = jobKey();
    await q.job("POST", "/job/keys", announcement(k, ENC, t));
    const req = sealedRequest(ENC, "d".repeat(24));
    await q.pub("POST", "/v1/submit", { request: req });
    assert.strictEqual((await q.job("GET", `/job/requests?to=${ENC}`)).body.requests.length, 1);
    t += 121_000;
    assert.strictEqual((await q.job("GET", `/job/requests?to=${ENC}`)).body.requests.length, 1, "lease expired, handed out again");
    await q.job("POST", "/job/results", { request_id: req.request_id, error: { code: "decrypt_failed", message: null } });
    const r = await q.pub("POST", "/v1/result", { request_id: req.request_id });
    assert.deepStrictEqual([r.body.status, r.body.error.code], ["error", "decrypt_failed"]);
  } finally {
    q.close();
  }
});

test("signals: public briefs ride along with leased work, cached, failures marked unavailable", async () => {
  const { createSignals } = require("../lib/signals");
  let calls = 0;
  const src = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      calls++;
      const { vertical } = JSON.parse(b);
      if (vertical === "broken") { res.writeHead(503); return res.end("{}"); }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ service: "pmic-macro-signals", vertical, status: "ok", score: 42, label: "moderate", trend: "flat", confidence: { score: 70, label: "medium" }, verified: { as_of: "2026-11-01" } }));
    });
  });
  await new Promise((r) => src.listen(0, "127.0.0.1", r));
  let t = Date.parse("2026-11-20T00:00:00Z");
  const signals = createSignals({ sources: [{ service: "pmic-macro-signals", base: `http://127.0.0.1:${src.address().port}`, verticals: ["macro-regime", "broken"] }], now: () => t });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cq-"));
  const app = createApp({ dataDir: dir, jobToken: TOKEN, now: () => t, signals });
  await new Promise((r) => app.publicServer.listen(0, "127.0.0.1", r));
  await new Promise((r) => app.jobServer.listen(0, "127.0.0.1", r));
  const pub = `http://127.0.0.1:${app.publicServer.address().port}`;
  const job = `http://127.0.0.1:${app.jobServer.address().port}`;
  const H = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  try {
    const k = jobKey();
    await fetch(`${job}/job/keys`, { method: "POST", headers: H, body: JSON.stringify(announcement(k, ENC, t)) });
    // No work: no signals fetched.
    const empty = await (await fetch(`${job}/job/requests?to=${ENC}`, { headers: H })).json();
    assert.strictEqual(empty.signals, null);
    assert.strictEqual(calls, 0);
    await fetch(`${pub}/v1/submit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ request: sealedRequest(ENC, "e".repeat(24)) }) });
    const got = await (await fetch(`${job}/job/requests?to=${ENC}`, { headers: H })).json();
    assert.strictEqual(got.requests.length, 1);
    const byId = Object.fromEntries(got.signals.items.map((i) => [i.id, i]));
    assert.strictEqual(byId["pmic-macro-signals:macro-regime"].score, 42);
    assert.strictEqual(byId["pmic-macro-signals:macro-regime"].as_of, "2026-11-01");
    assert.match(byId["pmic-macro-signals:macro-regime"].brief_sha256, /^[0-9a-f]{64}$/);
    assert.strictEqual(byId["pmic-macro-signals:broken"].status, "unavailable");
    assert.strictEqual(calls, 2);
    // Cached for 30 minutes, then refreshed.
    await signals.get(); assert.strictEqual(calls, 2);
    t += 31 * 60_000; await signals.get(); assert.strictEqual(calls, 4);
    const h = await (await fetch(`${pub}/v1/health`)).json();
    assert.deepStrictEqual([h.signals.ok, h.signals.total], [1, 2]);
  } finally {
    app.publicServer.close(); app.jobServer.close(); src.close();
  }
});

test("witness: TCS-6 posts claims on the peer API, the job leases them and posts a signed witness", async () => {
  let t = Date.parse("2026-11-20T00:00:00Z");
  const q = await start(() => t);
  try {
    const claims = [{ ref: "ethereum:native:0x11", entity_id: "aave", chain: "ethereum", holder: "0x" + "1".repeat(40), token: null, quantity: 5, value_usd: 15000, observed_at: new Date(t - 3600_000).toISOString() }];
    const ts = { task_set_id: "tcs6-beta-2026-11-20T00", network: "beta", source: "treasury-capital-score-beta", claims };
    assert.strictEqual((await q.peer("POST", "/peer/witness/tasks", { task_set: { ...ts, claims: [{ ...claims[0], holder: "nope" }] } })).status, 400);
    assert.strictEqual((await q.peer("POST", "/peer/witness/tasks", { task_set: ts })).status, 202);
    assert.strictEqual((await q.peer("POST", "/peer/witness/tasks", { task_set: ts })).status, 200, "same id is idempotent");
    assert.strictEqual((await q.peer("GET", `/peer/witness/result?task_set_id=${ts.task_set_id}`)).body.status, "queued");
    assert.strictEqual((await q.job("GET", "/job/witness", null, "wrong-token-wrong-token-wrong-token")).status, 401);
    const leased = await q.job("GET", "/job/witness");
    assert.strictEqual(leased.body.task_set.task_set_id, ts.task_set_id);
    assert.strictEqual((await q.job("GET", "/job/witness")).body.task_set, null, "not handed out twice while leased");
    assert.strictEqual((await q.peer("GET", `/peer/witness/result?task_set_id=${ts.task_set_id}`)).body.status, "working");

    const k = jobKey();
    const witness = { schema: WITNESS_SCHEMA, task_set_id: ts.task_set_id, claims_sha256: sha256hex(canonical(claims)), job_ed25519_public_key: k.pub, entities: [], checks: [] };
    // No announcement from that key yet: refused. A witness over other claims: refused.
    assert.strictEqual((await q.job("POST", "/job/witness", { task_set_id: ts.task_set_id, witness, signature: k.sign(canonical(witness)) })).status, 400);
    await q.job("POST", "/job/keys", announcement(k, ENC, t));
    const wrong = { ...witness, claims_sha256: "0".repeat(64) };
    assert.strictEqual((await q.job("POST", "/job/witness", { task_set_id: ts.task_set_id, witness: wrong, signature: k.sign(canonical(wrong)) })).status, 400);
    assert.strictEqual((await q.job("POST", "/job/witness", { task_set_id: ts.task_set_id, witness, signature: k.sign(canonical({ ...witness, x: 1 })) })).status, 400, "bad signature");
    // Per-entity witnesses must be signed by the same key and name an entity of the witness.
    const witness2 = { ...witness, entities: [{ entity_id: "aave" }] };
    const ew = { schema: "pocket-confidential-entity-witness/0.1", task_set_id: ts.task_set_id, claims_sha256: witness.claims_sha256, job_ed25519_public_key: k.pub, entity: { entity_id: "aave" }, checks: [] };
    const other = jobKey();
    assert.strictEqual((await q.job("POST", "/job/witness", { task_set_id: ts.task_set_id, witness: witness2, signature: k.sign(canonical(witness2)), entity_witnesses: [{ witness: ew, signature: other.sign(canonical(ew)) }] })).status, 400);
    // A witness without per-entity witnesses (an older job still draining) is refused.
    assert.strictEqual((await q.job("POST", "/job/witness", { task_set_id: ts.task_set_id, witness: witness2, signature: k.sign(canonical(witness2)) })).status, 400);
    assert.strictEqual((await q.job("POST", "/job/witness", { task_set_id: ts.task_set_id, witness: witness2, signature: k.sign(canonical(witness2)), entity_witnesses: [] })).status, 400);
    assert.strictEqual((await q.peer("GET", `/peer/witness/result?task_set_id=${ts.task_set_id}`)).body.status, "queued", "a refused witness frees the task set at once");
    assert.strictEqual((await q.job("GET", "/job/witness")).body.task_set.task_set_id, ts.task_set_id);
    const ewWrong = { ...ew, entity: { entity_id: "curve" } };
    assert.strictEqual((await q.job("POST", "/job/witness", { task_set_id: ts.task_set_id, witness: witness2, signature: k.sign(canonical(witness2)), entity_witnesses: [{ witness: ewWrong, signature: k.sign(canonical(ewWrong)) }] })).status, 400);
    assert.strictEqual((await q.job("POST", "/job/witness", { task_set_id: ts.task_set_id, witness: witness2, signature: k.sign(canonical(witness2)), entity_witnesses: [{ witness: ew, signature: k.sign(canonical(ew)) }] })).status, 200);
    const done = await q.peer("GET", `/peer/witness/result?task_set_id=${ts.task_set_id}`);
    assert.strictEqual(done.body.status, "done");
    assert.deepStrictEqual(done.body.witness, witness2);
    assert.strictEqual(done.body.entity_witnesses[0].witness.entity.entity_id, "aave");

    // The peer API is not on the public port, and the job API is not on the peer port.
    assert.strictEqual((await q.pub("POST", "/peer/witness/tasks", { task_set: ts })).status, 404);
    assert.strictEqual((await q.peer("GET", "/job/witness")).status, 404);
    // An unanswered lease comes back after 30 minutes.
    await q.peer("POST", "/peer/witness/tasks", { task_set: { ...ts, task_set_id: "tcs6-beta-second-001" } });
    assert.ok((await q.job("GET", "/job/witness")).body.task_set);
    assert.strictEqual((await q.job("GET", "/job/witness")).body.task_set, null);
    t += 31 * 60_000;
    assert.strictEqual((await q.job("GET", "/job/witness")).body.task_set.task_set_id, "tcs6-beta-second-001");
  } finally { q.close(); }
});

test("covenant-monitor watch: re-checked when signals refresh, first alert kept, ends with its key", async () => {
  let t = Date.parse("2026-11-22T00:00:00Z");
  let bundle = { fetched_at: new Date(t).toISOString(), items: [] };
  const q = await start(() => t, { get: async () => bundle, peek: () => bundle });
  try {
    const k = jobKey();
    await q.job("POST", "/job/keys", announcement(k, ENC, t));
    const req = { ...sealedRequest(ENC, "e".repeat(24)), service: "covenant-monitor" };
    assert.strictEqual((await q.pub("POST", "/v1/submit", { request: req })).status, 202);
    const lease = async () => (await q.job("GET", `/job/requests?to=${ENC}`)).body.requests.length;
    const post = (result) => q.job("POST", "/job/results", { request_id: req.request_id, sealed: seal(k, req, result) });
    const read = async () => (await q.pub("POST", "/v1/result", { request_id: req.request_id })).body;

    assert.strictEqual(await lease(), 1);
    assert.strictEqual((await post({ status: "within_limits" })).status, 200);
    let r = await read();
    assert.deepStrictEqual([r.status, r.watch.checks, r.watch.alert], ["watching", 1, null]);
    assert.strictEqual(await lease(), 0, "same signals: not checked again");
    t += 30 * 60_000;
    assert.strictEqual(await lease(), 0, "time alone does not trigger a check");
    bundle = { fetched_at: new Date(t).toISOString(), items: [] };
    assert.strictEqual(await lease(), 1, "new signals: checked again");
    await post({ status: "limit_crossed", crossed: [{ limit: "liquidity_floor" }] });
    t += 30 * 60_000; bundle = { fetched_at: new Date(t).toISOString(), items: [] };
    assert.strictEqual(await lease(), 1);
    await post({ status: "within_limits" });
    r = await read();
    assert.strictEqual(r.watch.checks, 3);
    assert.strictEqual(r.watch.alert.result.status, "limit_crossed", "the first alert is kept after recovery");
    assert.strictEqual(r.watch.latest.result.status, "within_limits");
    assert.strictEqual((await post({ status: "within_limits" })).body.already, true, "an unleased watch takes no result");

    t += 7 * 3600_000; // the job is gone: its announcement expires and nobody renews it
    r = await read();
    assert.strictEqual(r.status, "ended");
  } finally {
    q.close();
  }
});

test("covenant-monitor watch: bad input on the first check ends it as an error", async () => {
  let t = Date.parse("2026-11-22T00:00:00Z");
  const q = await start(() => t);
  try {
    const k = jobKey();
    await q.job("POST", "/job/keys", announcement(k, ENC, t));
    const req = { ...sealedRequest(ENC, "f".repeat(24)), service: "covenant-monitor" };
    await q.pub("POST", "/v1/submit", { request: req });
    await q.job("GET", `/job/requests?to=${ENC}`);
    await q.job("POST", "/job/results", { request_id: req.request_id, error: { code: "bad_input", message: "watch must list one or more of current, mild, severe" } });
    const r = (await q.pub("POST", "/v1/result", { request_id: req.request_id })).body;
    assert.deepStrictEqual([r.status, r.error.code], ["error", "bad_input"]);
  } finally {
    q.close();
  }
});

test("screening lists: built from the official file formats, served to the job, unchanged when current", async () => {
  const { createLists } = require("../lib/lists");
  const csl = JSON.stringify({ results: Array.from({ length: 1200 }, (_, i) => ({ id: `id${i}`, name: `Entity ${i}`, alt_names: i === 0 ? ["First Alias"] : [], source: "Specially Designated Nationals (SDN) - Treasury Department", country: "XX", programs: ["P"] })), sources_used: [{ source_last_updated: "2026-11-20T20:32:31+00:00" }] });
  const sdnEntry = (i) => `<sdnEntry><uid>${i}</uid><lastName>HOLDER ${i}</lastName><idList><id><idType>Digital Currency Address - ETH</idType><idNumber>0x${String(i).padStart(40, "a")}</idNumber></id><id><idType>Website</idType><idNumber>www.site${i}.example</idNumber></id></idList></sdnEntry>`;
  const sdn = `<sdnList><publshInformation><Publish_Date>11/20/2026</Publish_Date></publshInformation>${Array.from({ length: 60 }, (_, i) => sdnEntry(i)).join("")}</sdnList>`;
  let calls = 0;
  const fetchImpl = async (url) => { calls++; return new Response(String(url).includes("trade.gov") ? csl : sdn, { status: 200 }); };
  let t = Date.parse("2026-11-22T00:00:00Z");
  const lists = createLists({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "cql-")), fetchImpl, now: () => t });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cq-"));
  const app = createApp({ dataDir: dir, jobToken: TOKEN, now: () => t, lists });
  await new Promise((r) => app.jobServer.listen(0, "127.0.0.1", r));
  await new Promise((r) => app.publicServer.listen(0, "127.0.0.1", r));
  const job = `http://127.0.0.1:${app.jobServer.address().port}`;
  const H = { Authorization: `Bearer ${TOKEN}` };
  try {
    assert.strictEqual((await fetch(`${job}/job/lists`)).status, 401);
    const first = await (await fetch(`${job}/job/lists`, { headers: H })).json();
    const l = first.lists;
    assert.strictEqual(l.schema, "pocket-confidential-lists/0.1");
    assert.strictEqual(l.entries.length, 1200);
    assert.deepStrictEqual(l.entries[0], ["id0", "SDN", "Entity 0", ["First Alias"], "XX", "P"]);
    assert.strictEqual(l.addresses["0x" + "0".padStart(40, "a")][0][1], "HOLDER 0");
    assert.ok(l.websites["site7.example"], "websites are normalised (no www.)");
    assert.deepStrictEqual(l.sources.map((s) => [s.id, s.last_updated]), [["csl", "2026-11-20"], ["ofac-sdn", "2026-11-20"]]);
    const { sha256, ...rest } = l;
    assert.strictEqual(sha256, crypto.createHash("sha256").update(JSON.stringify(rest)).digest("hex"));
    assert.deepStrictEqual(await (await fetch(`${job}/job/lists?have=${l.sha256}`, { headers: H })).json(), { unchanged: true, sha256: l.sha256 });
    assert.strictEqual(calls, 2, "downloaded once");
    const h = await (await fetch(`http://127.0.0.1:${app.publicServer.address().port}/v1/health`)).json();
    assert.strictEqual(h.screening_lists.sha256, l.sha256);
  } finally {
    app.jobServer.close(); app.publicServer.close();
  }
});

test("screening lists: the timer refreshes a stale copy with no request, and keeps it when a refresh fails", async () => {
  const { createLists } = require("../lib/lists");
  const csl = JSON.stringify({ results: Array.from({ length: 1200 }, (_, i) => ({ id: `id${i}`, name: `Entity ${i}`, source: "(SDN)" })) });
  const sdn = Array.from({ length: 60 }, (_, i) => `<sdnEntry><uid>${i}</uid><lastName>H${i}</lastName><id><idType>Digital Currency Address - ETH</idType><idNumber>0x${String(i).padStart(40, "a")}</idNumber></id><id><idType>Website</idType><idNumber>site${i}.example</idNumber></id></sdnEntry>`).join("");
  let t = Date.parse("2026-11-22T00:00:00Z");
  let up = true;
  let calls = 0;
  const fetchImpl = async (url) => { calls++; return up ? new Response(String(url).includes("trade.gov") ? csl : sdn) : new Response("", { status: 503 }); };
  const lists = createLists({ dataDir: null, fetchImpl, now: () => t });
  const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(f()); };
  const stop = lists.start(5);
  try {
    await until(() => lists.peek());
    const built = () => lists.peek().built_at;
    assert.strictEqual(built(), "2026-11-22T00:00:00.000Z");
    t += 11 * 3600_000;
    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(calls, 2, "not refreshed before 12 hours");
    t += 2 * 3600_000;
    await until(() => built() === "2026-11-22T13:00:00.000Z"); // no get() was called
    up = false;
    t += 13 * 3600_000;
    await until(() => calls === 5);
    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(calls, 5, "a failed refresh waits 30 minutes");
    assert.strictEqual(built(), "2026-11-22T13:00:00.000Z");
    up = true;
    t += 31 * 60_000;
    await until(() => built() === "2026-11-23T02:31:00.000Z");
  } finally { stop(); }
});

test("the bare service URL answers 200 with the way in and the current key (portal try-it button)", async () => {
  const t = Date.parse("2026-11-26T00:00:00Z");
  const q = await start(() => t);
  try {
    const empty = { request: { protocol: PROTOCOL, cipher: CIPHER, service: "treasury-stress", request_id: "", to: "", ephemeral_public_key: "", iv: "", ciphertext: "", tag: "", input_commitment: "" } };
    let r = await q.pub("POST", "/", empty);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.key_status, "no_key");
    assert.strictEqual(r.body.key, null);
    assert.strictEqual(r.body.how_to.length, 3);
    const k = jobKey();
    assert.strictEqual((await q.job("POST", "/job/keys", announcement(k, ENC, t))).status, 200);
    r = await q.pub("GET", "/");
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.key_status, "available");
    assert.strictEqual(r.body.key.announcement.encryption_public_key, ENC);
    assert.strictEqual(r.body.version, "0.12.0");
    for (const svc of ["reserve-proof", "payment-check"]) assert.ok(r.body.services.includes(svc), `lists ${svc}`);
    assert.strictEqual((await q.pub("POST", "/nope", {})).status, 404, "other unknown paths still 404");
  } finally {
    q.close();
  }
});

test("reference: token set from witness claims, public TCS-6 peers + token-risk quotes, served to the job, never a customer token", async () => {
  const { createReference } = require("../lib/reference");
  const A = "0x" + "a".repeat(40), B = "0x" + "b".repeat(40);
  const asked = [];
  const report = (id, nrt, score) => ({ analysis_status: "provisional", as_of: "2026-11-28T07:10:00Z", headline: { net_realizable_treasury_usd: nrt }, overall_score: { score }, dimensions: [{ id: "D1", score: 50 }, { id: "D2", score: null }], source_manifest: [{ big: "x".repeat(50) }] });
  const fetchImpl = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(init.body);
    asked.push({ u, body });
    if (u.endsWith("/v1/tcs6/entities")) return new Response(JSON.stringify({ method_version: "tcs-6/1.0", entities: [
      { entity_id: "aave", peer_cohort: "defi", scoreable: true, report: { overall_score: 50 } },
      { entity_id: "curve", peer_cohort: "defi", scoreable: true, report: { overall_score: 45 } },
      { entity_id: "unlisted", scoreable: false, report: null }] }));
    if (u.endsWith("/v1/tcs6/score")) return new Response(JSON.stringify(report(body.entity_id, body.entity_id === "aave" ? 9e7 : 4e7, body.entity_id === "aave" ? 50 : 45)));
    if (u.endsWith("/v1/token-risk")) return new Response(JSON.stringify({ replica: { version: 7, built_at: "2026-11-28T07:00:00Z" }, results: body.tokens.map((x) => x.address === A
      ? { asset: `${x.chain}:${x.address}`, status: "ok", symbol: "AAA", verdict: "low", flags: [], observed_at: "2026-11-28T07:00:00Z", checks: [{ id: "exit_at_size", result: "pass", data: { sizes: [{ usd: 10000, price_impact_pct: 0.1, proceeds_usd: 9990, venue: "x" }, { usd: 100000, price_impact_pct: 0.4 }, { usd: 1000000, price_impact_pct: 2 }] } }, { id: "owner_control", result: "pass" }] }
      : { asset: `${x.chain}:${x.address}`, status: "not_covered" }) }));
    return new Response("{}", { status: 404 });
  };
  let t = Date.parse("2026-11-28T08:00:00Z");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cqr-"));
  const reference = createReference({ network: "beta", dataDir: dir, bases: { tcs6: "http://tcs6", crypto: "http://crypto" }, fetchImpl, now: () => t });
  const app = createApp({ dataDir: dir, jobToken: TOKEN, now: () => t, reference });
  await new Promise((r) => app.jobServer.listen(0, "127.0.0.1", r));
  await new Promise((r) => app.peerServer.listen(0, "127.0.0.1", r));
  const job = `http://127.0.0.1:${app.jobServer.address().port}`;
  const peer = `http://127.0.0.1:${app.peerServer.address().port}`;
  const H = { Authorization: `Bearer ${TOKEN}` };
  try {
    // Witness claims (public treasury holdings) fill the token set: two tokens on quoted chains;
    // native coins and unquoted chains are left out.
    const claim = (chain, token) => ({ ref: `${chain}:${token || "native"}:0x${"1".repeat(40)}`, entity_id: "aave", chain, holder: "0x" + "1".repeat(40), token, quantity: 1, value_usd: 1, observed_at: new Date(t - 3600_000).toISOString() });
    const ts = { task_set_id: "tcs6-beta-ref-0001", network: "beta", source: "treasury-capital-score-beta", claims: [claim("ethereum", A), claim("base", B), claim("ethereum", null), claim("peaq", "0x" + "c".repeat(40))] };
    assert.strictEqual((await fetch(`${peer}/peer/witness/tasks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ task_set: ts }) })).status, 202);
    assert.strictEqual((await fetch(`${job}/job/reference`)).status, 401);
    const first = await (await fetch(`${job}/job/reference`, { headers: H })).json();
    const ref = first.reference;
    assert.strictEqual(ref.schema, "pocket-confidential-reference/0.1");
    assert.deepStrictEqual(ref.tcs6.peers.map((p) => [p.entity_id, p.nrt_usd, p.overall_score]), [["aave", 9e7, 50], ["curve", 4e7, 45]]);
    assert.deepStrictEqual(ref.tcs6.peers[0].dimensions, { D1: 50, D2: null });
    assert.ok(!JSON.stringify(ref).includes("source_manifest"), "only the ranking fields are kept");
    assert.strictEqual(ref.token_risk.tokens_asked, 2);
    assert.deepStrictEqual(ref.token_risk.rows.map((r) => r.asset), [`ethereum:${A}`]);
    assert.deepStrictEqual(ref.token_risk.rows[0].sizes.map((s) => s.price_impact_pct), [0.1, 0.4, 2]);
    assert.strictEqual(ref.token_risk.replica.version, 7);
    const { sha256, ...rest } = ref;
    assert.strictEqual(sha256, crypto.createHash("sha256").update(JSON.stringify(rest)).digest("hex"));
    assert.deepStrictEqual(await (await fetch(`${job}/job/reference?have=${sha256}`, { headers: H })).json(), { unchanged: true, sha256 });
    // Every token the queue asked about came from the witness claims; nothing else.
    const askedTokens = asked.filter((a) => a.u.endsWith("/v1/token-risk")).flatMap((a) => a.body.tokens.map((x) => `${x.chain}:${x.address}`)).sort();
    assert.deepStrictEqual(askedTokens, [`base:${B}`, `ethereum:${A}`]);
    // Kept on disk: a restart serves the last bundle at once. This one has no watch part (no PMIC
    // bases here), so the restart also starts one rebuild in the background.
    const n = asked.length;
    const again = createReference({ network: "beta", dataDir: dir, bases: { tcs6: "http://tcs6", crypto: "http://crypto" }, fetchImpl, now: () => t });
    assert.strictEqual(again.peek().sha256, sha256);
    await again.get();
    assert.ok(asked.length > n, "a saved bundle without the watch part is rebuilt once");
    assert.strictEqual(again.peek().universe, 2);
  } finally { app.jobServer.close(); app.peerServer.close(); }
});

test("reference watch part: per-company PMIC briefs for every covered company, the pack's own concern label, events trimmed", async () => {
  const { createReference } = require("../lib/reference");
  const asked = [];
  const brief = (vertical, id) => ({
    status: "ok", score: vertical === "insider-activity" ? 10 : 70, label: vertical === "insider-activity" ? "unusually active" : (vertical === "public-attention" ? "spiking" : "quiet"), trend: "steady", horizon: "365d",
    summary: "s".repeat(900), inputs: [{ value: { as_of: "2026-11-20" } }, { value: { as_of: "2026-11-24" } }],
    recent_events: Array.from({ length: 8 }, (_, i) => ({ event_type: "insider_form4", event_time: `2026-11-2${i}`, title: `4 filed ${i}`, source_url: "https://www.sec.gov/x", detail: { cik: "0000078003", big: "x".repeat(500) } })),
    drivers: [{ big: "y".repeat(500) }],
  });
  const fetchImpl = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(init.body);
    asked.push({ u, body });
    const vlist = (ids, ents) => new Response(JSON.stringify({ verticals: [...ids.map((id) => ({ id, needs_entity_id: true, entities: ents })), { id: "drug-market", needs_entity_id: false }] }));
    if (u === "http://company/v1/verticals") return vlist(["fundamentals", "filing-risk", "insider-activity", "public-attention", "settlement-fails"], ["pfe", "aapl"]);
    if (u === "http://pharma/v1/verticals") return vlist(["company-safety", "clinical-pipeline"], ["pfe"]);
    const ent = { pfe: { entity_id: "pfe", name: "Pfizer Inc.", ticker: "PFE" }, aapl: { entity_id: "aapl", name: "Apple Inc.", ticker: "AAPL" } }[body.entity_id];
    if (u.endsWith("/v1/brief")) return body.vertical === "settlement-fails" && body.entity_id === "aapl" ? new Response("{}", { status: 503 }) : new Response(JSON.stringify({ ...brief(body.vertical, body.entity_id), entity: ent }));
    return new Response("{}", { status: 404 });
  };
  const t = Date.parse("2026-11-29T08:00:00Z");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cqw-"));
  const ref = await createReference({ network: "beta", dataDir: dir, bases: { tcs6: "http://tcs6", crypto: "http://crypto", company: "http://company", pharma: "http://pharma" }, fetchImpl, now: () => t }).get();
  assert.strictEqual(ref.schema, "pocket-confidential-reference/0.1", "additive: the schema does not change");
  assert.strictEqual(ref.tcs6, null);
  const w = ref.watch;
  assert.deepStrictEqual(w.companies.map((c) => [c.entity_id, c.briefs.length]), [["aapl", 4], ["pfe", 6]]);
  assert.strictEqual(w.briefs_asked, 10);
  assert.strictEqual(w.briefs_ok, 9);
  const pfe = w.companies.find((c) => c.entity_id === "pfe");
  assert.deepStrictEqual([pfe.name, pfe.ticker, pfe.cik], ["Pfizer Inc.", "PFE", "78003"]);
  const ins = pfe.briefs.find((b) => b.vertical === "insider-activity");
  assert.strictEqual(ins.concern, true);
  assert.strictEqual(pfe.briefs.find((b) => b.vertical === "public-attention").concern, true);
  assert.strictEqual(pfe.briefs.find((b) => b.vertical === "filing-risk").concern, false);
  assert.strictEqual(ins.as_of, "2026-11-24");
  assert.strictEqual(ins.summary.length, 400);
  assert.strictEqual(ins.events.length, 5);
  assert.deepStrictEqual(Object.keys(ins.events[0]).sort(), ["time", "title", "type", "url"]);
  assert.ok(!JSON.stringify(ref).includes("yyyy") && !JSON.stringify(ref).includes("xxxx"), "drivers and event details are not kept");
  assert.strictEqual(w.companies.find((c) => c.entity_id === "aapl").briefs.find((b) => b.vertical === "settlement-fails").status, "unavailable");
  // Every brief asked was for a company the packs list; no other entity id was ever sent.
  assert.deepStrictEqual([...new Set(asked.filter((a) => a.u.endsWith("/v1/brief")).map((a) => a.body.entity_id))].sort(), ["aapl", "pfe"]);
});

test("reference: a bundle saved before the watch part existed is rebuilt at start, not at its 12-hour mark", async () => {
  const { createReference } = require("../lib/reference");
  const t = Date.parse("2026-11-29T04:00:00Z");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cqo-"));
  fs.writeFileSync(path.join(dir, "reference.json"), JSON.stringify({ schema: "pocket-confidential-reference/0.1", built_at: new Date(t - 3600_000).toISOString(), network: "beta", tcs6: { fetched_at: "x", method_version: null, peers: [{ entity_id: "aave" }] }, token_risk: null, sha256: "old" }));
  let briefs = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u === "http://company/v1/verticals") return new Response(JSON.stringify({ verticals: ["filing-risk", "insider-activity", "public-attention", "settlement-fails"].map((id) => ({ id, entities: ["aapl"] })) }));
    if (u.endsWith("/v1/brief")) { briefs++; return new Response(JSON.stringify({ status: "ok", score: 70, label: "quiet" })); }
    return new Response("{}", { status: 404 });
  };
  const ref = createReference({ network: "beta", dataDir: dir, bases: { tcs6: "http://tcs6", crypto: "http://crypto", company: "http://company", pharma: "http://pharma" }, fetchImpl, now: () => t });
  assert.strictEqual(ref.peek().sha256, "old");
  ref.get();
  await new Promise((r) => setTimeout(r, 50));
  const b = await ref.get();
  assert.strictEqual(briefs, 4);
  assert.strictEqual(b.watch.companies.length, 1);
  assert.strictEqual(b.tcs6.peers[0].entity_id, "aave", "a part that failed to refresh keeps its last good copy");
});

test("supply witness (0.8.0): Crypto Signals' weekly stablecoin supply becomes total_supply claims, one task set per week, latest served", async () => {
  const { supplyClaims, createSupply } = require("../lib/supply");
  let t = Date.parse("2026-11-29T12:00:00Z");
  const sig = (series_id, current, as_of, url, status = "ok") => ({ series_id, status, value: { current, as_of }, provenance: { citation_url: url } });
  const signals = [
    sig("chainrpc:usdc_supply:eth", 75e9, "2026-11-23", "https://etherscan.io/address/0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"),
    sig("chainrpc:usdc_supply:base", 4.28e9, "2026-11-23", "https://basescan.org/address/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
    sig("chainrpc:usdc_supply:arb-one", 2.75e9, "2026-11-23", "https://arbiscan.io/address/0xaf88d065e77c8cC2239327C5EDb3A432268e5831"),
    sig("chainrpc:usdc_supply:avax", 1e9, "2026-11-23", "https://snowtrace.io/address/0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E"), // latest-block only: not a claim
    sig("chainrpc:usdc_supply:solana", 8.69e9, "2026-11-23", "https://explorer.solana.com/address/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
    sig("chainrpc:stablecoins_total", 1e11, "2026-11-23", "https://etherscan.io"), // a total, not a contract
    sig("chainrpc:base_fee:eth", 0.04, "2026-11-29", "https://etherscan.io"),
    sig("chainrpc:dai_supply:eth", 5e9, "2026-10-05", "https://etherscan.io/address/0x6B175474E89094C44Da98b954EedeAC495271d0F"), // too old
    sig("chainrpc:gho_supply:eth", 6.99e8, "2026-11-23", "https://etherscan.io/address/0x40D16FC0246aD3160Ccc09B8D0D3A2cD28aE6C2f", "insufficient_data"),
  ];
  const claims = supplyClaims(signals, t);
  assert.deepStrictEqual(claims.map((c) => `${c.ref}|${c.chain}`), ["chainrpc:usdc_supply:arb-one|arbitrum", "chainrpc:usdc_supply:base|base", "chainrpc:usdc_supply:eth|ethereum"]);
  assert.deepStrictEqual(claims[2], { ref: "chainrpc:usdc_supply:eth", entity_id: "crypto-stablecoins", chain: "ethereum", kind: "total_supply", holder: null, token: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", quantity: 75e9, value_usd: 75e9, observed_at: "2026-11-23T00:00:00.000Z" });

  const q = await start(() => t);
  try {
    const asked = [];
    const fetchImpl = async (url, init) => { asked.push([url, JSON.parse(init.body)]); return new Response(JSON.stringify({ signals }), { status: 200 }); };
    const logs = [];
    const supply = createSupply({ network: "beta", base: "http://pack", fetchImpl, now: () => t, add: (ts) => q.app.store.addTaskSet(ts), log: (o) => logs.push(o) });
    const ts = await supply.refresh();
    assert.deepStrictEqual(asked[0], ["http://pack/v1/signals", { source_id: "chainrpc", entity_id: "crypto-stablecoins", limit: 50 }]);
    assert.strictEqual(ts.task_set_id, "pmic-crypto-beta-20261123");
    assert.strictEqual(ts.source, "pmic-crypto-signals-beta");
    await supply.refresh();
    assert.deepStrictEqual(logs.map((l) => l.supply_witness), ["queued", "already"], "the same week is queued once");
    // A holder on a total_supply claim is refused on the peer API.
    assert.strictEqual((await q.peer("POST", "/peer/witness/tasks", { task_set: { ...ts, task_set_id: "pmic-crypto-beta-x0001", claims: [{ ...claims[0], holder: "0x" + "1".repeat(40) }] } })).status, 400);
    assert.strictEqual((await q.peer("GET", "/peer/witness/latest?source=pmic-crypto-signals-beta")).status, 404);
    const k = jobKey();
    await q.job("POST", "/job/keys", announcement(k, ENC, t));
    assert.strictEqual((await q.job("GET", "/job/witness")).body.task_set.task_set_id, ts.task_set_id);
    const witness = { schema: WITNESS_SCHEMA, task_set_id: ts.task_set_id, claims_sha256: sha256hex(canonical(ts.claims)), job_ed25519_public_key: k.pub, entities: [{ entity_id: "crypto-stablecoins" }], checks: [] };
    const ew = { schema: "pocket-confidential-entity-witness/0.1", task_set_id: ts.task_set_id, claims_sha256: witness.claims_sha256, job_ed25519_public_key: k.pub, entity: { entity_id: "crypto-stablecoins" }, checks: [] };
    assert.strictEqual((await q.job("POST", "/job/witness", { task_set_id: ts.task_set_id, witness, signature: k.sign(canonical(witness)), entity_witnesses: [{ witness: ew, signature: k.sign(canonical(ew)) }] })).status, 200);
    // An old job that cannot read total_supply claims puts the set back (up to 3 tries); a set that
    // ended in an error can be queued again.
    const ts2 = { ...ts, task_set_id: "pmic-crypto-beta-20261130" };
    assert.strictEqual(q.app.store.addTaskSet(ts2).status, "queued");
    for (let i = 1; i <= 3; i++) {
      assert.strictEqual((await q.job("GET", "/job/witness")).body.task_set.task_set_id, ts2.task_set_id);
      const r = await q.job("POST", "/job/witness", { task_set_id: ts2.task_set_id, error: { code: "bad_task_set", message: "claims[0].holder invalid" } });
      assert.strictEqual(r.body.released, i < 3 ? true : undefined);
    }
    assert.strictEqual((await q.peer("GET", `/peer/witness/result?task_set_id=${ts2.task_set_id}`)).body.status, "error");
    assert.strictEqual(q.app.store.addTaskSet(ts2).status, "queued", "an errored set is queued again");
    const latest = await q.peer("GET", "/peer/witness/latest?source=pmic-crypto-signals-beta");
    assert.strictEqual(latest.status, 200);
    assert.strictEqual(latest.body.task_set_id, ts.task_set_id);
    assert.deepStrictEqual(latest.body.witness, witness);
    assert.strictEqual((await q.peer("GET", "/peer/witness/latest?source=treasury-capital-score-beta")).status, 404);
    assert.strictEqual((await q.pub("GET", "/peer/witness/latest?source=pmic-crypto-signals-beta")).status, 404, "not on the public port");
  } finally { q.close(); }
});

test("reference suppliers part (Batch 3.3): a PMIC supplier score for every covered company that is a federal supplier", async () => {
  const { createReference, defaultBases } = require("../lib/reference");
  const asked = [];
  const score = (id) => ({
    supplier: { name: id === "lmt" ? "LOCKHEED MARTIN CORP" : "SCIENCE APPLICATIONS INTERNATIONAL CORPORATION", uei: id === "lmt" ? "ZFN2JJXBLZT3" : "MMLKPW9JLX64" },
    score: { value: id === "lmt" ? 70 : 95, band: id === "lmt" ? "moderate" : "low", status: "ok", confidence: "high", coverage_pct: 100, decision: id === "lmt" ? "warn" : "pass" },
    flags: [{ severity: "warn", source: "epa", component: "compliance", points: 15, text: "2 facility(ies) flagged as significant violators", extra: "x".repeat(500) }],
    resolution: { other_parent_records: [{ uei: "CWM4UN76ZQW8" }, { uei: "bad" }] },
    verified: { subject: { identifiers: { uei: "ZFN2JJXBLZT3", sec_cik: "0000936468" } }, evidence: [{ big: "y".repeat(500) }] },
    windows: { compliance: { from: "2021-12-08", to: "2026-12-08" } }, as_of: "2026-12-08", evidence_hash: "a".repeat(64),
  });
  const fetchImpl = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(init.body);
    asked.push({ u, body });
    if (u === "http://company/v1/verticals") return new Response(JSON.stringify({ verticals: [{ id: "filing-risk", entities: ["lmt", "aapl", "saic"] }] }));
    if (u === "http://pharma/v1/verticals") return new Response(JSON.stringify({ verticals: [{ id: "company-safety", entities: ["pfe"] }] }));
    if (u === "http://supplier/v1/supplier/score") {
      if (body.supplier === "aapl") return new Response(JSON.stringify({ error: { code: "supplier_not_found", message: "no" } }), { status: 400 });
      if (body.supplier === "pfe") return new Response("{}", { status: 503 });
      return new Response(JSON.stringify(score(body.supplier)));
    }
    if (u.endsWith("/v1/brief")) return new Response("{}", { status: 503 });
    return new Response("{}", { status: 404 });
  };
  const t = Date.parse("2026-12-08T08:00:00Z");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cqs-"));
  const ref = await createReference({ network: "main", dataDir: dir, bases: { tcs6: "http://tcs6", crypto: "http://crypto", company: "http://company", pharma: "http://pharma", supplier: "http://supplier" }, fetchImpl, now: () => t, gapMs: 0 }).get();
  assert.strictEqual(ref.schema, "pocket-confidential-reference/0.1", "additive: the schema does not change");
  const s = ref.suppliers;
  assert.deepStrictEqual([s.candidates, s.not_federal_suppliers, s.failed], [4, 1, 1]);
  assert.deepStrictEqual(s.suppliers.map((x) => [x.entity_id, x.score, x.band, x.decision]), [["lmt", 70, "moderate", "warn"], ["saic", 95, "low", "pass"]]);
  const lmt = s.suppliers[0];
  assert.deepStrictEqual([lmt.uei, lmt.cik, lmt.other_ueis], ["ZFN2JJXBLZT3", "936468", ["CWM4UN76ZQW8"]]);
  assert.deepStrictEqual(Object.keys(lmt.flags[0]).sort(), ["severity", "source", "text"]);
  assert.ok(!JSON.stringify(ref.suppliers).includes("xxxx") && !JSON.stringify(ref.suppliers).includes("yyyy"), "only the compact fields are kept");
  // Only companies the packs list were ever sent to the supplier pack.
  assert.deepStrictEqual(asked.filter((a) => a.u.endsWith("/v1/supplier/score")).map((a) => a.body.supplier), ["aapl", "lmt", "pfe", "saic"]);
  assert.strictEqual(defaultBases("beta").supplier, null, "no supplier pack on Beta");
  assert.strictEqual(defaultBases("main").supplier, "http://pmic-supplier-signals-backend:8080");
});

test("reference suppliers: a provisional score is asked again hourly, and a recent full score stands in for it (labelled)", async () => {
  const { createReference, supplierKeep } = require("../lib/reference");
  let clock = Date.parse("2026-12-09T00:00:00Z");
  let oshaDown = new Set(["saic"]);
  const asked = [];
  const score = (id) => {
    const down = oshaDown.has(id);
    const v = { lmt: 70, saic: 95 }[id] + (down ? 5 : 0);
    return {
      supplier: { name: id.toUpperCase(), uei: id === "lmt" ? "ZFN2JJXBLZT3" : "MMLKPW9JLX64" },
      score: { value: v, band: v >= 80 ? "low" : "moderate", status: down ? "provisional" : "ok", confidence: down ? "medium" : "high", coverage_pct: down ? 75 : 100, decision: v >= 80 ? "pass" : "warn" },
      flags: [], verified: { generated_at: new Date(clock).toISOString(), subject: { identifiers: {} } }, as_of: "2026-12-09", evidence_hash: "b".repeat(64),
    };
  };
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u === "http://company/v1/verticals") return new Response(JSON.stringify({ verticals: [{ id: "filing-risk", entities: ["lmt", "saic"] }] }));
    if (u === "http://pharma/v1/verticals") return new Response(JSON.stringify({ verticals: [] }));
    if (u === "http://supplier/v1/supplier/score") { const id = JSON.parse(init.body).supplier; asked.push(id); return new Response(JSON.stringify(score(id))); }
    return new Response("{}", { status: 404 });
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cqr-"));
  const ref = createReference({ network: "main", dataDir: dir, bases: { tcs6: "http://tcs6", crypto: "http://crypto", company: "http://company", pharma: "http://pharma", supplier: "http://supplier" }, fetchImpl, now: () => clock, gapMs: 0 });
  const rowOf = (b, id) => b.suppliers.suppliers.find((r) => r.entity_id === id);

  // Build during an OSHA outage: SAIC is provisional (and reads 5 points cleaner); nothing older to keep.
  const b0 = await ref.get();
  assert.deepStrictEqual([rowOf(b0, "saic").status, rowOf(b0, "saic").score, rowOf(b0, "saic").carried_over], ["provisional", 100, undefined]);
  assert.strictEqual(ref.peek().suppliers_pending, 1);

  // An hour later, still down: only SAIC is asked again, and nothing is republished.
  clock += 61 * 60_000; asked.length = 0;
  const b1 = await ref.recheckSuppliersNow();
  assert.deepStrictEqual(asked, ["saic"]);
  assert.strictEqual(b1.sha256, b0.sha256, "no change, same bundle");

  // DOL is back: the full score replaces it; same built_at (the 12-hour clock is untouched), new sha256.
  oshaDown = new Set(); clock += 61 * 60_000;
  const b2 = await ref.recheckSuppliersNow();
  assert.deepStrictEqual([rowOf(b2, "saic").status, rowOf(b2, "saic").score], ["ok", 95]);
  assert.strictEqual(b2.built_at, b0.built_at);
  assert.notStrictEqual(b2.sha256, b0.sha256);
  assert.ok(b2.suppliers.rechecked_at);
  assert.strictEqual(ref.peek().suppliers_pending, 0);

  // Next full build, OSHA down again for Lockheed: its full score from 12 hours ago stands, labelled.
  oshaDown = new Set(["lmt"]); clock = Date.parse(b0.built_at) + 12 * 3600_000 + 1;
  await ref.get();
  await new Promise((r) => setTimeout(r, 20));
  const b3 = await ref.get();
  const lmt = rowOf(b3, "lmt");
  assert.deepStrictEqual([lmt.status, lmt.score, lmt.scored_at], ["ok", 70, "2026-12-09T00:00:00.000Z"]);
  assert.deepStrictEqual([lmt.carried_over.newest_status, lmt.carried_over.newest_score], ["provisional", 75]);
  assert.strictEqual(ref.peek().suppliers_pending, 1, "a carried row is still asked again");

  // The hourly recheck starts by itself from get().
  clock += 61 * 60_000; asked.length = 0;
  await ref.get();
  for (let i = 0; i < 50 && !asked.length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepStrictEqual(asked, ["lmt"]);

  // A full score more than 3 days old is not kept: the provisional one is published as it is.
  const old = { ...lmt, carried_over: undefined, scored_at: "2026-12-01T00:00:00.000Z" };
  const fresh = { ...lmt, carried_over: undefined, status: "provisional", score: 75 };
  assert.strictEqual(supplierKeep(fresh, old, Date.parse("2026-12-09T12:00:00Z")), fresh);
  // A failed call keeps a recent full score; with nothing to keep, the supplier is left out.
  assert.strictEqual(supplierKeep(null, { ...old, scored_at: "2026-12-09T00:00:00.000Z" }, Date.parse("2026-12-09T12:00:00Z")).carried_over.newest_status, "no answer");
  assert.strictEqual(supplierKeep(null, undefined, clock), null);
});

test("0.12.0: POST /v1/key, and submit with wait returns the answer in the same call", async () => {
  const t = Date.now();
  const q = await start(() => Date.now());
  try {
    const k = jobKey();
    assert.strictEqual((await q.job("POST", "/job/keys", announcement(k, ENC, t))).status, 200);
    assert.strictEqual((await q.pub("POST", "/v1/key", {})).body.announcement.encryption_public_key, ENC);

    // The job answers about 1 s after the submit; the waiting submit returns that answer.
    const req = sealedRequest(ENC, "e".repeat(24));
    const good = seal(k, req, { status: "within_limits", scenarios: [] });
    const answer = (async () => {
      await new Promise((r) => setTimeout(r, 1000));
      await q.job("GET", `/job/requests?to=${ENC}&max=5`);
      await q.job("POST", "/job/results", { request_id: req.request_id, sealed: good });
    })();
    const sub = await q.pub("POST", "/v1/submit", { request: req, wait: 10 });
    await answer;
    assert.strictEqual(sub.status, 200);
    assert.strictEqual(sub.body.status, "done");
    assert.deepStrictEqual(sub.body.sealed, good);

    // Not ready within the wait: 202 queued, with a note; wait is capped.
    const t0 = Date.now();
    const late = await q.pub("POST", "/v1/submit", { request: sealedRequest(ENC, "f".repeat(24)), wait: 1 });
    assert.strictEqual(late.status, 202);
    assert.match(late.body.note, /not ready within 1 s/);
    assert.ok(Date.now() - t0 < 3000);
  } finally {
    q.close();
  }
});
