// History vault (2026-12-15): what the daily prune is about to delete is kept for good, sealed and
// timestamped, so a later "history" service can sell data we tracked and can prove we never changed.
//
// Pi (collector), inside the daily maintenance pass, BEFORE the prune:
//   archive()  the rows the prune will delete (same predicates as lib/maintain.js), filtered by
//              config/vault-rights.json, go into <data>/vault/files/<seq>.jsonl.gz (one JSON line per row).
//              A seal (Ed25519, the PMIC attestation key) names the file's sha256, its row counts and the
//              previous seal's sha256, so the seals form a chain: changing any past file breaks every
//              later seal. A run that has nothing to archive still writes an (empty) sealed file, so a
//              gap in the chain means something is missing. If archiving fails, the prune is skipped.
//   ship()     (after the pass, async, never fails the pass) asks OpenTimestamps to timestamp each new
//              seal (free, anchored in Bitcoin) and sends seal + file + timestamp to the hub. A file
//              stays on the Pi until the hub's receipt, and at least KEEP_LOCAL_DAYS days.
// Hub (Hetzner), on the ingest listener with its own token (PMIC_VAULT_TOKEN) and volume (PMIC_VAULT_DIR):
//   receive()  checks token, signature (config/attestation_keys.json), the file's sha256 and the chain
//              link, then stores. A stored seq is never overwritten; a resend of the same seal is a no-op.
//
// PMIC_VAULT=1 turns it on (Pi only). PMIC_VAULT=dry archives into <data>/vault-dry, ships nothing and
// prunes nothing: a dry run to check what would be kept before anything is deleted.
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { canonicalJson } = require("./canonical");
const attest = require("./attest");

const SCHEMA = "pmic-history-vault/1";
const ALG = "Ed25519";
const KEEP_LOCAL_DAYS = 30;
const MAX_FILE_BYTES = 48 * 1024 * 1024;
const OTS_CALENDARS = ["https://a.pool.opentimestamps.org", "https://b.pool.opentimestamps.org", "https://a.pool.eternitywall.com"];
// .ots file header (OpenTimestamps DetachedTimestampFile, version 1, op sha256).
const OTS_MAGIC = Buffer.from("004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e89294", "hex");
const DAY = 86400000;

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const cutoff = (now, days) => new Date(now.getTime() - days * DAY).toISOString();

function mode() {
  const v = process.env.PMIC_VAULT;
  return v === "1" ? "live" : v === "dry" ? "dry" : null;
}
function dirs(dataDir, m = mode()) {
  const root = path.join(dataDir, m === "dry" ? "vault-dry" : "vault");
  return { root, files: path.join(root, "files"), seals: path.join(root, "seals"), ots: path.join(root, "ots"), receipts: path.join(root, "receipts") };
}
function loadRights(file = path.join(__dirname, "..", "config", "vault-rights.json")) {
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  return { allow: new Set(r.allow || []), held: r.held || {} };
}

// ---- what the prune will delete (keep in step with lib/maintain.js prune) ----------------------
function due(db, catalog, now) {
  const R = catalog.retention.classes;
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const out = { observations: [], observation_revisions: [], events: [], scores: [], derived_metrics: [], rollups_weekly: [], entity_snapshots: [] };
  for (const [cls, days] of Object.entries(R)) {
    const c = cutoff(now, days).slice(0, 10);
    out.observations.push(...all("SELECT * FROM observations WHERE retention_class = ? AND observation_time < ? ORDER BY id", cls, c));
    out.observation_revisions.push(...all(`SELECT r.*, o.source_id AS source_id FROM observation_revisions r JOIN observations o ON o.id = r.observation_id
      WHERE o.retention_class = ? AND o.observation_time < ? ORDER BY r.observation_id, r.revision`, cls, c));
  }
  // Revisions whose observation is already gone: the prune deletes them too; their source is unknown.
  out.observation_revisions.push(...all("SELECT r.*, NULL AS source_id FROM observation_revisions r WHERE r.observation_id NOT IN (SELECT id FROM observations) ORDER BY r.observation_id, r.revision"));
  out.events.push(...all("SELECT * FROM events WHERE retention_class = 'event_standard' AND event_time < ? ORDER BY id", cutoff(now, R.event_standard).slice(0, 10)));
  out.events.push(...all("SELECT * FROM events WHERE retention_class = 'event_high' AND event_time < ? ORDER BY id", cutoff(now, R.event_high).slice(0, 10)));
  out.scores.push(...all(`SELECT * FROM scores WHERE computed_at < ? AND as_of < (SELECT MAX(s2.as_of) FROM scores s2 WHERE s2.series_id = scores.series_id)
    ORDER BY series_id, as_of, computed_at`, cutoff(now, R.scores)));
  out.derived_metrics.push(...all(`SELECT d.*, s.source_id AS source_id FROM derived_metrics d LEFT JOIN series s ON s.series_id = d.series_id
    WHERE d.computed_at < ? AND d.as_of < (SELECT MAX(d2.as_of) FROM derived_metrics d2 WHERE d2.series_id = d.series_id)
    ORDER BY d.series_id, d.as_of, d.derived_name, d.transform_version`, cutoff(now, R.derived)));
  out.rollups_weekly.push(...all(`SELECT w.*, s.source_id AS source_id FROM rollups_weekly w LEFT JOIN series s ON s.series_id = w.series_id
    WHERE w.week_start < ? ORDER BY w.series_id, w.week_start`, cutoff(now, R.rollup_weekly).slice(0, 10)));
  if (R.snapshots) {
    out.entity_snapshots.push(...all(`SELECT * FROM entity_snapshots WHERE last_seen_at < ? AND id < (SELECT MAX(s2.id) FROM entity_snapshots s2
      WHERE s2.entity_id = entity_snapshots.entity_id AND s2.service_id = entity_snapshots.service_id AND s2.kind = entity_snapshots.kind) ORDER BY id`, cutoff(now, R.snapshots)));
  }
  return out;
}

// Rows from sources we may keep and resell; the rest are counted, not kept.
function filterRights(rows, rights) {
  const kept = {};
  const excluded = {};
  let total = 0;
  for (const [table, list] of Object.entries(rows)) {
    kept[table] = [];
    for (const r of list) {
      const src = table === "entity_snapshots" ? "self" : r.source_id;
      if (src === "self" || (src && rights.allow.has(src))) { kept[table].push(r); total++; } else {
        const k = src || "unattributed";
        excluded[k] = (excluded[k] || 0) + 1;
      }
    }
  }
  return { kept, excluded, total };
}

// ---- seals ---------------------------------------------------------------------------------------
function signSeal(payload, privateKey, now = new Date()) {
  return attest.sign({ ...payload, attestation_id: `vault-${payload.seq}` }, privateKey, now.toISOString().replace(/\.\d{3}Z$/, "Z"));
}
// Returns null when the sealed envelope checks out against the keys, else why not.
function sealProblem(env, keys) {
  try {
    if (!env || !env.payload || !env.signature) return "malformed seal";
    const p = env.payload;
    const sig = env.signature;
    if (p.schema !== SCHEMA) return "unsupported schema";
    if (sig.alg !== ALG || sig.value_encoding !== "base64url") return "unsupported signature";
    if ("sha256:" + sha256(Buffer.from(canonicalJson(p), "utf8")) !== env.payload_hash) return "payload hash mismatch";
    if (sig.attestation_id !== p.attestation_id || p.attestation_id !== `vault-${p.seq}`) return "attestation id mismatch";
    const key = keys[sig.key_id];
    if (!key) return "unknown key";
    const record = { alg: ALG, attestation_id: sig.attestation_id, key_id: sig.key_id, payload_hash: env.payload_hash, signed_at: sig.signed_at };
    if (!crypto.verify(null, Buffer.from(canonicalJson(record), "utf8"), key, Buffer.from(sig.value, "base64url"))) return "bad signature";
    if (!Number.isInteger(p.seq) || p.seq < 1) return "bad seq";
    if (!/^[0-9a-f]{64}$/.test(p.file_sha256 || "")) return "bad file hash";
    if (p.seq > 1 && !/^[0-9a-f]{64}$/.test(p.previous_seal_sha256 || "")) return "missing chain link";
    return null;
  } catch (e) {
    return `malformed: ${String(e && e.message).slice(0, 80)}`;
  }
}
const sealHash = (env) => sha256(Buffer.from(canonicalJson(env), "utf8"));

function head(d) {
  const seqs = fs.existsSync(d.seals) ? fs.readdirSync(d.seals).map((f) => /^(\d+)\.json$/.exec(f)).filter(Boolean).map((m) => Number(m[1])) : [];
  if (!seqs.length) return null;
  const seq = Math.max(...seqs);
  const env = JSON.parse(fs.readFileSync(path.join(d.seals, `${seq}.json`), "utf8"));
  return { seq, seal_sha256: sealHash(env) };
}

// ---- Pi: archive before the prune ------------------------------------------------------------------
function archive(db, catalog, dataDir, { now = new Date(), privateKey = attest.loadPrivate(dataDir), rights = loadRights(), m = mode() } = {}) {
  if (!m) return null;
  if (!privateKey) throw new Error("vault: no attestation key (node bin/collect.js --attest-keygen)");
  const d = dirs(dataDir, m);
  for (const p of [d.files, d.seals, d.ots, d.receipts]) fs.mkdirSync(p, { recursive: true });
  const { kept, excluded, total } = filterRights(due(db, catalog, now), rights);
  const lines = [];
  for (const [table, list] of Object.entries(kept)) for (const row of list) lines.push(canonicalJson({ t: table, row }));
  const gz = zlib.gzipSync(Buffer.from(lines.length ? lines.join("\n") + "\n" : "", "utf8"), { level: 9 });
  if (gz.length > MAX_FILE_BYTES) throw new Error(`vault: file of ${gz.length} bytes exceeds ${MAX_FILE_BYTES}`);
  const prev = head(d);
  const seq = prev ? prev.seq + 1 : 1;
  const rows = Object.fromEntries(Object.entries(kept).map(([t, l]) => [t, l.length]));
  const payload = {
    schema: SCHEMA, seq, day: now.toISOString().slice(0, 10), file: `${seq}.jsonl.gz`, file_sha256: sha256(gz), file_bytes: gz.length,
    rows, rows_total: total, excluded, horizons_days: catalog.retention.classes,
    previous_seal_sha256: prev ? prev.seal_sha256 : null, note: "Rows the daily retention prune deleted, kept with their source citations.",
  };
  const env = signSeal(payload, privateKey, now);
  // File first, seal last: a seal exists only for a complete file.
  fs.writeFileSync(path.join(d.files, payload.file), gz, { mode: 0o600 });
  fs.writeFileSync(path.join(d.seals, `${seq}.json`), JSON.stringify(env, null, 2) + "\n", { mode: 0o600 });
  return { mode: m, seq, rows_total: total, excluded, file_bytes: gz.length, seal_sha256: sealHash(env) };
}

// ---- OpenTimestamps ------------------------------------------------------------------------------
async function stamp(digestHex, { fetchImpl = fetch, calendars = OTS_CALENDARS } = {}) {
  const digest = Buffer.from(digestHex, "hex");
  for (const cal of calendars) {
    try {
      const r = await fetchImpl(`${cal}/digest`, { method: "POST", headers: { Accept: "application/vnd.opentimestamps.v1", "User-Agent": "pmic-history-vault" }, body: digest, signal: AbortSignal.timeout(20000) });
      if (!r.ok) continue;
      const body = Buffer.from(await r.arrayBuffer());
      if (!body.length || body.length > 10000) continue;
      // DetachedTimestampFile: magic, version 1, op sha256 (0x08), the digest, then the calendar's timestamp.
      return { calendar: cal, ots: Buffer.concat([OTS_MAGIC, Buffer.from([0x01, 0x08]), digest, body]) };
    } catch { /* try the next calendar */ }
  }
  return null;
}

// ---- Pi: timestamp + send to the hub (after the pass; never throws) ------------------------------
async function ship(dataDir, { url = process.env.PMIC_VAULT_URL, token = process.env.PMIC_VAULT_TOKEN, fetchImpl = fetch, now = new Date(), m = mode(), calendars } = {}) {
  if (!m) return null;
  const d = dirs(dataDir, m);
  if (!fs.existsSync(d.seals)) return { mode: m, seals: 0 };
  const seqs = fs.readdirSync(d.seals).map((f) => /^(\d+)\.json$/.exec(f)).filter(Boolean).map((x) => Number(x[1])).sort((a, b) => a - b);
  const out = { mode: m, stamped: 0, sent: 0, pending: 0, cleaned: 0, errors: [] };
  for (const seq of seqs) {
    const env = JSON.parse(fs.readFileSync(path.join(d.seals, `${seq}.json`), "utf8"));
    const otsFile = path.join(d.ots, `${seq}.ots`);
    if (!fs.existsSync(otsFile)) {
      const s = await stamp(sealHash(env), { fetchImpl, calendars });
      if (s) { fs.writeFileSync(otsFile, s.ots); out.stamped++; }
    }
  }
  if (m === "dry") return out;
  if (!url || !token) { out.errors.push("PMIC_VAULT_URL and PMIC_VAULT_TOKEN are required to send"); return out; }
  for (const seq of seqs) {
    const receiptFile = path.join(d.receipts, `${seq}.json`);
    const otsFile = path.join(d.ots, `${seq}.ots`);
    let receipt = fs.existsSync(receiptFile) ? JSON.parse(fs.readFileSync(receiptFile, "utf8")) : null;
    const env = JSON.parse(fs.readFileSync(path.join(d.seals, `${seq}.json`), "utf8"));
    const filePath = path.join(d.files, env.payload.file);
    if (!receipt) {
      if (!fs.existsSync(filePath)) { out.errors.push(`seq ${seq}: file missing before receipt`); break; }
      const body = { seal: env, file_b64: fs.readFileSync(filePath).toString("base64") };
      if (fs.existsSync(otsFile)) body.ots_b64 = fs.readFileSync(otsFile).toString("base64");
      try {
        const r = await fetchImpl(`${url.replace(/\/+$/, "")}/put`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.ok) { out.errors.push(`seq ${seq}: ${r.status} ${String(j.error && j.error.message || "").slice(0, 120)}`); break; }
        receipt = { ...j, received_at: now.toISOString(), ots_sent: !!body.ots_b64 };
        fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + "\n");
        out.sent++;
      } catch (e) { out.errors.push(`seq ${seq}: ${String(e.message).slice(0, 120)}`); break; }
    } else if (!receipt.ots_sent && fs.existsSync(otsFile)) {
      try {
        const r = await fetchImpl(`${url.replace(/\/+$/, "")}/ots`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ seq, ots_b64: fs.readFileSync(otsFile).toString("base64") }), signal: AbortSignal.timeout(30000) });
        if (r.ok) { receipt.ots_sent = true; fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + "\n"); }
      } catch { /* next pass */ }
    }
    // A received file stays on the Pi for KEEP_LOCAL_DAYS days; seals, timestamps and receipts stay for good.
    if (receipt && fs.existsSync(filePath) && now.getTime() - Date.parse(receipt.received_at) > KEEP_LOCAL_DAYS * DAY) { fs.rmSync(filePath); out.cleaned++; }
  }
  out.pending = seqs.filter((s) => !fs.existsSync(path.join(d.receipts, `${s}.json`))).length;
  return out;
}

// ---- Hub: receive ----------------------------------------------------------------------------------
function storeDirs(root) {
  return { root, files: path.join(root, "files"), seals: path.join(root, "seals"), ots: path.join(root, "ots") };
}
function receive(root, body, keys = attest.loadKeysFile()) {
  const d = storeDirs(root);
  for (const p of [d.files, d.seals, d.ots]) fs.mkdirSync(p, { recursive: true });
  const env = body && body.seal;
  const problem = sealProblem(env, keys);
  if (problem) return { status: 422, body: { ok: false, error: { code: "bad_seal", message: problem } } };
  const p = env.payload;
  const file = Buffer.from(String(body.file_b64 || ""), "base64");
  if (file.length !== p.file_bytes || sha256(file) !== p.file_sha256) return { status: 422, body: { ok: false, error: { code: "bad_file", message: "file does not match its seal" } } };
  const hash = sealHash(env);
  const sealFile = path.join(d.seals, `${p.seq}.json`);
  if (fs.existsSync(sealFile)) {
    const have = sealHash(JSON.parse(fs.readFileSync(sealFile, "utf8")));
    if (have !== hash) return { status: 409, body: { ok: false, error: { code: "seq_taken", message: `seq ${p.seq} is already stored with a different seal; stored days are never overwritten` } } };
    return { status: 200, body: { ok: true, duplicate: true, seq: p.seq, seal_sha256: hash, file_sha256: p.file_sha256 } };
  }
  const h = head(d);
  const expected = h ? h.seq + 1 : 1;
  if (p.seq !== expected) return { status: 409, body: { ok: false, error: { code: "out_of_order", message: `expected seq ${expected}, got ${p.seq}` } } };
  if ((h ? h.seal_sha256 : null) !== (p.previous_seal_sha256 || null)) return { status: 409, body: { ok: false, error: { code: "broken_chain", message: "previous_seal_sha256 does not match the stored head" } } };
  const tmp = (f) => `${f}.tmp-${process.pid}`;
  const target = path.join(d.files, `${p.seq}.jsonl.gz`);
  fs.writeFileSync(tmp(target), file); fs.renameSync(tmp(target), target);
  if (body.ots_b64) fs.writeFileSync(path.join(d.ots, `${p.seq}.ots`), Buffer.from(String(body.ots_b64), "base64"));
  fs.writeFileSync(tmp(sealFile), JSON.stringify(env, null, 2) + "\n"); fs.renameSync(tmp(sealFile), sealFile);
  return { status: 200, body: { ok: true, seq: p.seq, seal_sha256: hash, file_sha256: p.file_sha256, stored_at: new Date().toISOString() } };
}
function receiveOts(root, body) {
  const d = storeDirs(root);
  const seq = Number(body && body.seq);
  if (!Number.isInteger(seq) || !fs.existsSync(path.join(d.seals, `${seq}.json`))) return { status: 404, body: { ok: false, error: { code: "not_found", message: "no such seq" } } };
  const f = path.join(d.ots, `${seq}.ots`);
  const ots = Buffer.from(String(body.ots_b64 || ""), "base64");
  if (!ots.subarray(0, OTS_MAGIC.length).equals(OTS_MAGIC)) return { status: 422, body: { ok: false, error: { code: "bad_ots", message: "not an OpenTimestamps file" } } };
  if (!fs.existsSync(f)) fs.writeFileSync(f, ots);
  return { status: 200, body: { ok: true, seq } };
}
function status(root) {
  const d = storeDirs(root);
  const h = fs.existsSync(d.seals) ? head(d) : null;
  let bytes = 0;
  let files = 0;
  if (fs.existsSync(d.files)) for (const f of fs.readdirSync(d.files)) { bytes += fs.statSync(path.join(d.files, f)).size; files++; }
  let free = null;
  try { const s = fs.statfsSync(root); free = s.bavail * s.bsize; } catch { /* not supported */ }
  return { ok: true, schema: SCHEMA, head_seq: h ? h.seq : 0, files, bytes, disk_free_bytes: free };
}

module.exports = { SCHEMA, KEEP_LOCAL_DAYS, mode, dirs, loadRights, due, filterRights, archive, ship, stamp, sealProblem, sealHash, receive, receiveOts, status, OTS_MAGIC };
