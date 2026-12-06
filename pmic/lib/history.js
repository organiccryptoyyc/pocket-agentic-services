// Entity snapshot history (Batch 1.2, 2026-12-06): what each service answered about each registry entity, over time.
//
//   POST /v1/snapshots/record {service_id, entity_id, kind, as_of?, payload}   (hub; called by the service packs)
//   POST /v1/history {entity_id, service_id?, kind?, from?, to?, at?, limit?, include_payload?}
//
// entity_id takes any identifier the registry resolves (LEI, CIK, ISIN, name...), so history is keyed on one
// entity_id whatever the caller held. A recorded answer is stored only when it differs from the same service's
// previous answer for that entity and kind; otherwise the latest row's last_seen_at and seen_count move. Volatile
// fields (request ids, generation times, cache flags, signatures, the shared `verified` envelope) are dropped before
// hashing, so "changed" means the answer changed. Every read re-hashes the stored payload against content_sha256.
"use strict";

const crypto = require("crypto");
const { ClientError } = require("./http");
const { canonicalJson } = require("./canonical");
const registry = require("./registry");

const MAX_PAYLOAD_BYTES = 512 * 1024;
const SERVICE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const KIND_RE = /^[a-z0-9][a-z0-9:_.-]{0,95}$/;
// Dropped at any depth before hashing and storing: they change on every call without the answer changing.
const VOLATILE = new Set(["verified", "attestation", "cache", "entity_resolution", "request_id", "generated_at", "service_version", "pack_version"]);

function strip(v) {
  if (Array.isArray(v)) return v.map(strip);
  if (v === null || typeof v !== "object") return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) if (!VOLATILE.has(k)) out[k] = strip(x);
  return out;
}
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const isoTime = (v, field) => {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || Number.isNaN(Date.parse(v))) throw new ClientError(400, "invalid_input", `field '${field}' must be an ISO date or time`);
  return new Date(v).toISOString();
};

function resolveEntity(reg, raw) {
  if (typeof raw !== "string" || !raw.trim()) throw new ClientError(400, "invalid_input", "field 'entity_id' is required (an entity_id or any identifier the registry resolves)");
  const r = registry.resolveOne(reg, raw);
  if (!r.entity_id) throw new ClientError(400, r.code, r.message);
  return r.entity_id;
}

// Write side. db is a read-write handle; returns {stored: "new" | "unchanged", ...}.
function record(db, reg, body, now = new Date()) {
  const service = body.service_id;
  if (typeof service !== "string" || !SERVICE_RE.test(service)) throw new ClientError(400, "invalid_input", "field 'service_id' must be a service id (lower case, digits, dashes)");
  if (typeof body.kind !== "string" || !KIND_RE.test(body.kind)) throw new ClientError(400, "invalid_input", "field 'kind' must be lower case letters, digits and : _ . - (e.g. brief:fundamentals:365d)");
  if (!body.payload || typeof body.payload !== "object" || Array.isArray(body.payload)) throw new ClientError(400, "invalid_input", "field 'payload' must be the answer object");
  const entity = resolveEntity(reg, body.entity_id);
  const asOf = body.as_of === undefined || body.as_of === null ? null : String(body.as_of).slice(0, 32);
  const json = canonicalJson(strip(body.payload));
  if (Buffer.byteLength(json) > MAX_PAYLOAD_BYTES) throw new ClientError(400, "payload_too_large", `payload is over ${MAX_PAYLOAD_BYTES} bytes after volatile fields are dropped`);
  const hash = sha(json);
  const at = now.toISOString();
  const last = db.prepare("SELECT id, content_sha256 FROM entity_snapshots WHERE entity_id = ? AND service_id = ? AND kind = ? ORDER BY id DESC LIMIT 1").get(entity, service, body.kind);
  if (last && last.content_sha256 === hash) {
    db.prepare("UPDATE entity_snapshots SET last_seen_at = ?, seen_count = seen_count + 1 WHERE id = ?").run(at, last.id);
    return { stored: "unchanged", entity_id: entity, content_sha256: hash };
  }
  db.prepare(`INSERT INTO entity_snapshots (entity_id, service_id, kind, as_of, content_sha256, previous_sha256, payload_json, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(entity, service, body.kind, asOf, hash, last ? last.content_sha256 : null, json, at, at);
  return { stored: "new", entity_id: entity, content_sha256: hash, previous_sha256: last ? last.content_sha256 : null };
}

function row(r, withPayload) {
  const ok = sha(r.payload_json) === r.content_sha256;
  return {
    service_id: r.service_id, kind: r.kind, as_of: r.as_of, content_sha256: r.content_sha256, previous_sha256: r.previous_sha256,
    first_seen_at: r.first_seen_at, last_seen_at: r.last_seen_at, seen_count: r.seen_count,
    integrity: ok ? "ok" : "hash_mismatch",
    ...(withPayload ? { payload: ok ? JSON.parse(r.payload_json) : null } : {}),
  };
}

// Read side (read-only handle). `at`: the snapshot in effect at that time for each (service, kind).
function query(db, reg, body) {
  const entity = resolveEntity(reg, body.entity_id);
  const service = body.service_id === undefined ? null : body.service_id;
  if (service !== null && (typeof service !== "string" || !SERVICE_RE.test(service))) throw new ClientError(400, "invalid_input", "field 'service_id' must be a service id");
  const kind = body.kind === undefined ? null : body.kind;
  if (kind !== null && (typeof kind !== "string" || !KIND_RE.test(kind))) throw new ClientError(400, "invalid_input", "field 'kind' must be a snapshot kind such as brief:fundamentals:365d");
  const from = isoTime(body.from, "from");
  const to = isoTime(body.to, "to");
  const at = isoTime(body.at, "at");
  const limit = body.limit === undefined ? 100 : body.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new ClientError(400, "invalid_input", "field 'limit' must be an integer from 1 to 500");
  const withPayload = body.include_payload === true || at !== null;
  const view = registry.view(reg, entity);
  const base = { entity: { entity_id: entity, name: view.name, identifiers: { lei: view.identifiers.lei, cik: view.identifiers.cik } } };
  if (at) {
    const rows = db.prepare(`SELECT s.* FROM entity_snapshots s WHERE s.entity_id = ? AND (? IS NULL OR s.service_id = ?) AND (? IS NULL OR s.kind = ?)
      AND s.first_seen_at <= ? AND s.id = (SELECT MAX(s2.id) FROM entity_snapshots s2 WHERE s2.entity_id = s.entity_id AND s2.service_id = s.service_id
        AND s2.kind = s.kind AND s2.first_seen_at <= ?) ORDER BY s.service_id, s.kind LIMIT ?`).all(entity, service, service, kind, kind, at, at, limit);
    return { ...base, at, count: rows.length, snapshots: rows.map((r) => row(r, true)) };
  }
  const rows = db.prepare(`SELECT * FROM entity_snapshots WHERE entity_id = ? AND (? IS NULL OR service_id = ?) AND (? IS NULL OR kind = ?)
    AND (? IS NULL OR last_seen_at >= ?) AND (? IS NULL OR first_seen_at <= ?) ORDER BY first_seen_at DESC, id DESC LIMIT ?`)
    .all(entity, service, service, kind, kind, from, from, to, to, limit);
  const services = db.prepare("SELECT service_id, kind, COUNT(*) versions, MIN(first_seen_at) first_seen_at, MAX(last_seen_at) last_seen_at FROM entity_snapshots WHERE entity_id = ? GROUP BY service_id, kind ORDER BY service_id, kind").all(entity);
  return { ...base, count: rows.length, snapshots: rows.map((r) => row(r, withPayload)), coverage: services.map((r) => ({ ...r })) };
}

// Retention (lib/maintain.js): rows last seen before the cutoff go, except the latest per (entity, service, kind).
function prune(db, days, now = new Date()) {
  const cut = new Date(now.getTime() - days * 86400000).toISOString();
  return Number(db.prepare(`DELETE FROM entity_snapshots WHERE last_seen_at < ? AND id < (SELECT MAX(s2.id) FROM entity_snapshots s2
    WHERE s2.entity_id = entity_snapshots.entity_id AND s2.service_id = entity_snapshots.service_id AND s2.kind = entity_snapshots.kind)`).run(cut).changes);
}

module.exports = { record, query, prune, strip, MAX_PAYLOAD_BYTES };
