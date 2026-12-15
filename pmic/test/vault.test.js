// History vault (lib/vault.js): archive-before-prune on the Pi, sealed chain, rights filter,
// OpenTimestamps file shape, and the hub's receive checks. Synthetic data from the upstream stub.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

const dbLib = require("../lib/db");
const catalogLib = require("../lib/catalog");
const attest = require("../lib/attest");
const vault = require("../lib/vault");
const { collectOnce } = require("../lib/collect");
const { maintain, prune } = require("../lib/maintain");
const { makeFetch } = require("./stub-upstream");

const NOW = new Date("2026-10-04T06:00:00Z");
const LATER = new Date(NOW.getTime() + 500 * 86400e3); // 2028-02-16: well past most horizons
const ENV = { BEA_API_KEY: "test-key", PMIC_SEC_USER_AGENT: "PMIC test test@example.com", EIA_API_KEY: "test-key" };
const catalog = catalogLib.load();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "pmic-vault-"));

async function fresh() {
  const dir = tmp();
  const db = dbLib.open({ dataDir: dir });
  const fetchImpl = makeFetch(catalog, { now: NOW, blsMirrorsFred: true });
  await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: ENV, fetchImpl, sources: ["fred", "openfda", "worldbank"] });
  db.prepare(`INSERT INTO events (source_id, external_id, entity_id, event_type, event_time, title, severity, source_url, fetch_time, retention_class, updated_at)
    VALUES ('openfda', 'old-low', 'us-drug-market', 'drug_recall', '2026-01-01', 't', 'low', 'https://x', '2026-01-01', 'event_standard', '2026-01-01')`).run();
  return { dir, db };
}
function keypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const keys = attest.keysFrom([{ key_id: attest.keyIdOf(raw), alg: "Ed25519", public_key_b64url: raw.toString("base64url") }]);
  return { privateKey, keys };
}
function withEnv(vars, fn) {
  const old = {};
  for (const [k, v] of Object.entries(vars)) { old[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const restore = () => { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  try {
    const r = fn();
    if (r && typeof r.then === "function") return r.finally(restore);
    restore();
    return r;
  } catch (e) { restore(); throw e; }
}
const readLines = (file) => zlib.gunzipSync(fs.readFileSync(file)).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

test("due() selects exactly the rows the prune deletes", async () => {
  const { db, dir } = await fresh();
  const d = vault.due(db, catalog, LATER);
  const counted = (t) => d[t].length;
  const out = prune(db, catalog, dir, LATER);
  assert.ok(out.observations > 0);
  assert.equal(counted("observations"), out.observations);
  assert.equal(counted("events"), out.events);
  assert.equal(counted("scores"), out.scores);
  assert.equal(counted("derived_metrics"), out.derived_metrics);
  assert.equal(counted("rollups_weekly"), out.rollups_weekly);
});

test("archive keeps allowed sources, counts held ones, and seals a chained file", async () => {
  const { db, dir } = await fresh();
  const { privateKey, keys } = keypair();
  const a1 = vault.archive(db, catalog, dir, { now: LATER, privateKey, m: "live" });
  assert.equal(a1.seq, 1);
  assert.ok(a1.rows_total > 0);
  assert.ok(a1.excluded.fred > 0, "FRED is held until reviewed");
  const d = vault.dirs(dir, "live");
  const env1 = JSON.parse(fs.readFileSync(path.join(d.seals, "1.json"), "utf8"));
  assert.equal(vault.sealProblem(env1, keys), null);
  assert.equal(env1.payload.previous_seal_sha256, null);
  const lines = readLines(path.join(d.files, "1.jsonl.gz"));
  assert.equal(lines.length, a1.rows_total);
  assert.ok(lines.every((l) => l.t === "entity_snapshots" || l.row.source_id !== "fred"));
  assert.ok(lines.some((l) => l.t === "events" && l.row.external_id === "old-low"));
  assert.ok(lines.every((l) => l.row.source_url === undefined || /^https?:/.test(l.row.source_url)), "citations travel with the rows");

  const a2 = vault.archive(db, catalog, dir, { now: LATER, privateKey, m: "live" });
  const env2 = JSON.parse(fs.readFileSync(path.join(d.seals, "2.json"), "utf8"));
  assert.equal(a2.seq, 2);
  assert.equal(env2.payload.previous_seal_sha256, vault.sealHash(env1));

  // Tampering with a sealed payload breaks its signature.
  const bad = JSON.parse(JSON.stringify(env1));
  bad.payload.rows_total += 1;
  assert.match(vault.sealProblem(bad, keys), /payload hash mismatch/);
  assert.match(vault.sealProblem(env1, keypair().keys), /unknown key/);
});

test("maintain: live archives then prunes; dry never prunes; a vault failure skips the prune", async () => {
  const { privateKey } = keypair();
  {
    const { db, dir } = await fresh();
    const before = db.prepare("SELECT COUNT(*) n FROM observations").get().n;
    // No attestation key in this data dir: archiving fails, so nothing may be deleted.
    const m = withEnv({ PMIC_VAULT: "1", PMIC_BACKUPS: "0" }, () => maintain(db, catalog, dir, { now: LATER, force: true }));
    assert.match(m.vault_error, /no attestation key/);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM observations").get().n, before);
  }
  {
    const { db, dir } = await fresh();
    fs.writeFileSync(path.join(dir, "attest_ed25519.pem"), privateKey.export({ format: "pem", type: "pkcs8" }));
    const before = db.prepare("SELECT COUNT(*) n FROM observations").get().n;
    const m = withEnv({ PMIC_VAULT: "dry", PMIC_BACKUPS: "0" }, () => maintain(db, catalog, dir, { now: LATER, force: true }));
    assert.equal(m.vault.mode, "dry");
    assert.equal(m.pruned, null);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM observations").get().n, before);
    assert.ok(fs.existsSync(path.join(dir, "vault-dry", "seals", "1.json")));
  }
  {
    const { db, dir } = await fresh();
    fs.writeFileSync(path.join(dir, "attest_ed25519.pem"), privateKey.export({ format: "pem", type: "pkcs8" }));
    const m = withEnv({ PMIC_VAULT: "1", PMIC_BACKUPS: "0" }, () => maintain(db, catalog, dir, { now: LATER, force: true }));
    assert.equal(m.vault.mode, "live");
    assert.ok(m.pruned.observations > 0);
    assert.ok(m.vault.rows_total > 0);
  }
});

test("maintain waits for the off-peak hour", async () => {
  const { db, dir } = await fresh();
  const early = new Date("2028-02-16T09:30:00Z");
  const late = new Date("2028-02-16T10:05:00Z");
  withEnv({ PMIC_VAULT: undefined, PMIC_BACKUPS: "0", PMIC_MAINTAIN_HOUR_UTC: "10" }, () => {
    assert.equal(maintain(db, catalog, dir, { now: early }), null);
    assert.ok(maintain(db, catalog, dir, { now: late }));
  });
});

test("stamp builds an OpenTimestamps file from the calendar's answer", async () => {
  const digest = "ab".repeat(32);
  const fetchImpl = async (url, opts) => {
    assert.match(url, /\/digest$/);
    assert.equal(Buffer.from(opts.body).toString("hex"), digest);
    return new Response(Buffer.from("f010deadbeef", "hex"), { status: 200 });
  };
  const s = await vault.stamp(digest, { fetchImpl, calendars: ["https://cal.example"] });
  assert.ok(s.ots.subarray(0, vault.OTS_MAGIC.length).equals(vault.OTS_MAGIC));
  assert.equal(s.ots.subarray(vault.OTS_MAGIC.length, vault.OTS_MAGIC.length + 2).toString("hex"), "0108");
  assert.equal(s.ots.subarray(vault.OTS_MAGIC.length + 2, vault.OTS_MAGIC.length + 34).toString("hex"), digest);
  assert.equal(await vault.stamp(digest, { fetchImpl: async () => { throw new Error("down"); }, calendars: ["https://x"] }), null);
});

test("ship -> hub receive: in order, idempotent, tamper-proof, cleaned after 30 days", async () => {
  const { db, dir } = await fresh();
  const { privateKey, keys } = keypair();
  vault.archive(db, catalog, dir, { now: LATER, privateKey, m: "live" });
  vault.archive(db, catalog, dir, { now: LATER, privateKey, m: "live" });
  const hubRoot = tmp();
  const calendar = async () => new Response(Buffer.from("f010deadbeef", "hex"), { status: 200 });
  const hubFetch = async (url, opts) => {
    if (url.startsWith("https://cal")) return calendar();
    const body = JSON.parse(opts.body);
    const r = url.endsWith("/put") ? vault.receive(hubRoot, body, keys) : vault.receiveOts(hubRoot, body);
    return new Response(JSON.stringify(r.body), { status: r.status });
  };
  const s = await vault.ship(dir, { url: "https://hub.example/vault", token: "t", fetchImpl: hubFetch, now: LATER, m: "live", calendars: ["https://cal.example"] });
  assert.equal(s.sent, 2);
  assert.equal(s.stamped, 2);
  assert.equal(s.pending, 0);
  assert.deepEqual(s.errors, []);
  assert.equal(vault.status(hubRoot).head_seq, 2);
  assert.ok(fs.existsSync(path.join(hubRoot, "ots", "1.ots")));

  const d = vault.dirs(dir, "live");
  const env1 = JSON.parse(fs.readFileSync(path.join(d.seals, "1.json"), "utf8"));
  const file1 = fs.readFileSync(path.join(d.files, "1.jsonl.gz"));
  // A resend of the same seal is a no-op; a different file under the same seal is refused.
  assert.equal(vault.receive(hubRoot, { seal: env1, file_b64: file1.toString("base64") }, keys).body.duplicate, true);
  const tampered = Buffer.from(file1); tampered[tampered.length - 1] ^= 1;
  assert.equal(vault.receive(hubRoot, { seal: env1, file_b64: tampered.toString("base64") }, keys).body.error.code, "bad_file");
  // Out of order: seq 4 before seq 3.
  vault.archive(db, catalog, dir, { now: LATER, privateKey, m: "live" });
  vault.archive(db, catalog, dir, { now: LATER, privateKey, m: "live" });
  const env4 = JSON.parse(fs.readFileSync(path.join(d.seals, "4.json"), "utf8"));
  const file4 = fs.readFileSync(path.join(d.files, "4.jsonl.gz"));
  assert.equal(vault.receive(hubRoot, { seal: env4, file_b64: file4.toString("base64") }, keys).body.error.code, "out_of_order");
  // A seal signed by an unknown key is refused.
  assert.equal(vault.receive(hubRoot, { seal: env1, file_b64: file1.toString("base64") }, keypair().keys).body.error.code, "bad_seal");

  // Received files leave the Pi after 30 days; seals, timestamps and receipts stay.
  const much_later = new Date(LATER.getTime() + 31 * 86400e3);
  const s2 = await vault.ship(dir, { url: "https://hub.example/vault", token: "t", fetchImpl: hubFetch, now: much_later, m: "live", calendars: ["https://cal.example"] });
  assert.equal(s2.sent, 2);
  assert.ok(s2.cleaned >= 2);
  assert.ok(!fs.existsSync(path.join(d.files, "1.jsonl.gz")));
  assert.ok(fs.existsSync(path.join(d.seals, "1.json")));
  assert.ok(fs.existsSync(path.join(d.receipts, "1.json")));
});

test("a dry run ships nothing to the hub", async () => {
  const { db, dir } = await fresh();
  const { privateKey } = keypair();
  vault.archive(db, catalog, dir, { now: LATER, privateKey, m: "dry" });
  let hubCalls = 0;
  const f = async (url) => { if (!url.startsWith("https://cal")) hubCalls++; return new Response(Buffer.from("f0", "hex"), { status: 200 }); };
  const s = await vault.ship(dir, { url: "https://hub.example/vault", token: "t", fetchImpl: f, now: LATER, m: "dry", calendars: ["https://cal.example"] });
  assert.equal(s.mode, "dry");
  assert.equal(hubCalls, 0);
});
