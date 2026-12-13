"use strict";
// Batch C.2 (R20): dossier products on the PMIC packs, modelled on Capital Integrity Dossier.
//
//   POST /v1/dossier/kinds    {}                              -> the dossiers this service sells, their sections
//   POST /v1/dossier/plan     {kind, <subject field>}         -> dossier_id, sections, calls_required, notice
//   POST /v1/dossier/section  {dossier_id, section}           -> one section, any order
//
// A dossier is a disclosed multi-call product: the plan call plus one call per available section, each billed at the
// price of the marketplace the caller pays through. The plan says calls_required up front; every answer repeats
// calls_used and calls_remaining. Sections are read when called (upstream answers are cached for up to an hour), so
// each carries its own as_of. The kinds and their sections live in the pack's bundle (bundle.dossiers); the server
// supplies resolve (subject -> who it is and which sections it can support) and run (one section's data).
//
// The dossier_id carries the kind, the resolved subject and the sections left out, with a checksum, so a section
// call still works after a restart within the 24 hours; only the calls_used count is kept in memory.

const crypto = require("crypto");

const SCHEMA = "pmic-dossier/1";
const TTL_MS = 24 * 3600 * 1000;
const MAX_TRACKED = 5000;
const ID_RE = /^dos_[A-Za-z0-9_-]{8,2000}\.[a-f0-9]{12}$/;

class DossierError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function notice(calls, upTo = false) {
  return `Heads-up for your security and cost control: this dossier is a disclosed multi-call product. A full dossier takes ${upTo ? "up to " : ""}${calls} calls `
    + "(the plan call plus one call per section), each billed at the price of the marketplace you call through. "
    + "You pay only for the calls you make and can stop after any section; each response shows how many calls remain.";
}

const b64 = (s) => Buffer.from(s, "utf8").toString("base64url");
const unb64 = (s) => Buffer.from(s, "base64url").toString("utf8");
const sum = (s) => crypto.createHash("sha256").update(`pmic-dossier|${s}`).digest("hex").slice(0, 12);

function encodeId(payload) {
  const body = b64(JSON.stringify(payload));
  return `dos_${body}.${sum(body)}`;
}

function decodeId(id) {
  if (typeof id !== "string" || !ID_RE.test(id.trim())) return null;
  const [body, check] = id.trim().slice(4).split(".");
  if (sum(body) !== check) return null;
  try {
    const p = JSON.parse(unb64(body));
    return p && typeof p === "object" && p.v === 1 ? p : null;
  } catch {
    return null;
  }
}

// kinds: bundle.dossiers, each {id, title, question, input, input_description, example, sections: [{id, title,
// question, requires?: [subject keys]}]}. resolve(kind, value, body) -> {subject, resolution?, unavailable?: {section:
// reason}}; a subject key a section requires that is missing makes it unavailable with requires_reason[key].
function createDossiers({ service, kinds, resolve, run, now = () => Date.now() }) {
  if (!Array.isArray(kinds) || !kinds.length) throw new Error("createDossiers: no dossier kinds");
  const KINDS = new Map(kinds.map((k) => [k.id, k]));
  const tracked = new Map(); // dossier_id -> {served: Set, calls}

  const track = (id) => {
    let t = tracked.get(id);
    if (!t) {
      if (tracked.size >= MAX_TRACKED) tracked.delete(tracked.keys().next().value);
      t = { served: new Set(), calls: 1 };
      tracked.set(id, t);
    }
    return t;
  };

  const kindOf = (body) => {
    const k = body.kind;
    if (typeof k !== "string" || !KINDS.has(k)) throw new DossierError(400, "invalid_input", `field 'kind' must be one of: ${[...KINDS.keys()].join(", ")}`, { field: "kind", valid: [...KINDS.keys()], see: "POST /v1/dossier/kinds" });
    return KINDS.get(k);
  };

  const sectionList = (k, unavailable) => k.sections.map((s) => ({ section: s.id, title: s.title, question: s.question, available: !unavailable[s.id], ...(unavailable[s.id] ? { reason: unavailable[s.id] } : {}) }));

  function list() {
    return {
      schema_version: SCHEMA,
      dossiers: kinds.map((k) => ({
        kind: k.id, title: k.title, question: k.question, input: k.input, input_description: k.input_description,
        sections: k.sections.map((s) => ({ section: s.id, title: s.title, question: s.question })),
        calls_up_to: 1 + k.sections.length,
        example: { plan: { kind: k.id, [k.input]: k.example } },
      })),
      note: `Start one with POST /v1/dossier/plan {kind, <input>}. ${notice(Math.max(...kinds.map((k) => 1 + k.sections.length)), true)}`,
    };
  }

  async function plan(body) {
    const k = kindOf(body);
    const allowed = ["kind", k.input, ...(k.horizon ? ["horizon"] : [])];
    const unknown = Object.keys(body).filter((f) => !allowed.includes(f));
    if (unknown.length) throw new DossierError(400, "invalid_input", `unknown field(s): ${unknown.join(", ")}; a '${k.id}' plan takes ${allowed.join(", ")}`, { field: unknown[0] });
    const value = body[k.input];
    if (typeof value !== "string" || !value.trim()) throw new DossierError(400, "invalid_input", `field '${k.input}' is required: ${k.input_description}`, { field: k.input });
    const r = await resolve(k, value.trim(), body);
    const subject = r.subject;
    const unavailable = { ...(r.unavailable || {}) };
    for (const s of k.sections) {
      if (unavailable[s.id]) continue;
      const missing = (s.requires || []).find((key) => subject[key] === undefined || subject[key] === null || subject[key] === "");
      if (missing) unavailable[s.id] = (k.requires_reason || {})[missing] || `needs the subject's ${missing}, which is not known`;
    }
    const created = now();
    const p = { v: 1, s: service, k: k.id, t: created, sub: subject, u: unavailable, ...(body.horizon ? { h: body.horizon } : {}) };
    const id = encodeId(p);
    track(id);
    const sections = sectionList(k, unavailable);
    const required = 1 + sections.filter((s) => s.available).length;
    return {
      schema_version: SCHEMA,
      dossier_id: id,
      kind: k.id,
      title: k.title,
      subject,
      ...(r.resolution ? { resolution: r.resolution } : {}),
      created_at: new Date(created).toISOString(),
      expires_at: new Date(created + TTL_MS).toISOString(),
      sections,
      calls_required: required,
      calls_used: 1,
      calls_remaining: required - 1,
      notice: notice(required),
      next: "POST /v1/dossier/section {dossier_id, section} for each available section, in any order",
    };
  }

  async function section(body) {
    const unknown = Object.keys(body).filter((f) => f !== "dossier_id" && f !== "section");
    if (unknown.length) throw new DossierError(400, "invalid_input", `unknown field(s): ${unknown.join(", ")}; /v1/dossier/section takes dossier_id, section`, { field: unknown[0] });
    if (typeof body.dossier_id !== "string" || !body.dossier_id.trim()) throw new DossierError(400, "invalid_input", "field 'dossier_id' is required: the id returned by POST /v1/dossier/plan", { field: "dossier_id" });
    const p = decodeId(body.dossier_id);
    if (!p || p.s !== service || !KINDS.has(p.k)) throw new DossierError(400, "unknown_dossier", "dossier_id is not one this service issued; call POST /v1/dossier/plan", { field: "dossier_id" });
    if (now() - p.t > TTL_MS) throw new DossierError(400, "dossier_expired", "dossier_id is older than 24 hours; call POST /v1/dossier/plan again", { field: "dossier_id" });
    const k = KINDS.get(p.k);
    const def = k.sections.find((s) => s.id === body.section);
    if (!def) throw new DossierError(400, "invalid_input", `field 'section' must be one of: ${k.sections.map((s) => s.id).join(", ")}`, { field: "section", valid: k.sections.map((s) => s.id) });
    const id = body.dossier_id.trim();
    const known = tracked.has(id);
    const t = track(id);
    if (!known) t.calls = 0; // the plan call was counted by an earlier process
    const repeat = t.served.has(def.id);
    t.served.add(def.id);
    t.calls += 1;
    const available = !p.u[def.id];
    const data = available ? await run(k, def, p.sub, { horizon: p.h || null }) : null;
    const remaining = k.sections.filter((s) => !p.u[s.id] && !t.served.has(s.id)).length;
    return {
      schema_version: SCHEMA,
      dossier_id: id,
      kind: k.id,
      subject: p.sub,
      section: def.id,
      title: def.title,
      question: def.question,
      available,
      ...(available ? {} : { reason: p.u[def.id] }),
      as_of: new Date(now()).toISOString(),
      calls_used: t.calls,
      calls_remaining: remaining,
      data,
      ...(repeat ? { note: "this section was already returned for this dossier; it was read again now" } : {}),
      ...(known ? {} : { note_calls: "calls_used restarted from this call: the service restarted since the plan, so earlier calls are not counted" }),
    };
  }

  return { list, plan, section, kinds: KINDS };
}

module.exports = { createDossiers, DossierError, encodeId, decodeId, notice, SCHEMA, TTL_MS };
