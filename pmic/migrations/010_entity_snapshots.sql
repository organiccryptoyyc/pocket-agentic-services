-- 010: entity snapshot history (Batch 1.2, 2026-12-06). Every answer a service gives about a registry entity
-- (lib/registry.js) is recorded here when it differs from that service's previous answer for the same entity and
-- kind; an unchanged answer only moves last_seen_at and seen_count. content_sha256 is SHA-256 of the canonical JSON
-- in payload_json (lib/canonical.js); every read re-hashes the payload and reports a mismatch.
-- Written only on the hub (POST /v1/snapshots/record), never pushed by the Pi. Pruned by lib/maintain.js
-- (retention class 'snapshots'), always keeping the latest row per (entity, service, kind).
CREATE TABLE IF NOT EXISTS entity_snapshots (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_id        TEXT NOT NULL,
  service_id       TEXT NOT NULL,
  kind             TEXT NOT NULL,
  as_of            TEXT,
  content_sha256   TEXT NOT NULL,
  previous_sha256  TEXT,
  payload_json     TEXT NOT NULL,
  first_seen_at    TEXT NOT NULL,
  last_seen_at     TEXT NOT NULL,
  seen_count       INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS entity_snapshots_key ON entity_snapshots (entity_id, service_id, kind, first_seen_at);
CREATE INDEX IF NOT EXISTS entity_snapshots_seen ON entity_snapshots (last_seen_at);
