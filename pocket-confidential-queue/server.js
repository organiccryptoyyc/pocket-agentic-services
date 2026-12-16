// pocket-confidential-queue: the Pocket side of the confidential decision layer.
//
// Public API on :8080 (behind the RelayMiner, for customers and agents):
//   GET  /v1/version, /v1/health
//   any  /                            how to use the service, plus the current signed key (for portal
//                                     "try it" buttons that call the bare service URL; body ignored)
//   GET  /v1/key                      the current signed key announcement from the Liskov job
//   POST /v1/submit  {request}        a request sealed to that key (protocol pocket-confidential/0.1)
//   POST /v1/result  {request_id}     queued | working | done (signed result) | error
//                                     a covenant-monitor watch: watching | ended, with the first
//                                     signed alert (a crossed limit) and the latest signed check
//
// Job API on :8090 (a private Caddy route, bearer token; only the Liskov job calls it):
//   POST /job/keys                    signed key announcement
//   GET  /job/requests?to=&max=       sealed requests for that key (leased for 2 minutes)
//   POST /job/results                 {request_id, sealed | error}
//   GET  /job/witness                 the oldest open witness task set (leased 30 minutes) or null
//   POST /job/witness                 {task_set_id, witness, signature} | {task_set_id, error}
//   GET  /job/lists?have=<sha256>     public screening lists for counterparty-screen, or {unchanged}
//   GET  /job/reference?have=<sha256> public TCS-6 peers + token-risk quotes (private-treasury) PMIC per-company briefs (watchlist-screen) and PMIC supplier scores (supplier-screen, MainNet), or {unchanged}
//
// Peer API on :8091 (internal Docker network only: no Caddy route, no RelayMiner; our own
// backends such as TCS-6 call it):
//   POST /peer/witness/tasks          {task_set}: public treasury claims for the job to re-read on chain
//   GET  /peer/witness/result?task_set_id=   queued | working | done (signed witness) | error
//   GET  /peer/witness/latest?source=        the newest signed witness for a source (0.8.0: the
//                                     stablecoin-supply task sets the queue builds from Crypto Signals)
//
// The queue cannot read requests: it holds no decryption key. It checks signatures, expiry,
// sizes and that each result is signed by the job key the request was sealed to.
"use strict";

const http = require("http");
const crypto = require("crypto");
const path = require("path");
const { checkAnnouncement, checkRequest, checkSealed, checkTaskSet, checkWitness } = require("./lib/verify");
const { createStore } = require("./lib/store");
const { createSignals, defaultSources } = require("./lib/signals");
const { createLists } = require("./lib/lists");
const { createReference } = require("./lib/reference");
const { createSupply } = require("./lib/supply");

const SERVICE = "pocket-confidential-queue";
const VERSION = "0.12.0";
const MAX_WAIT_S = 25;
const { forResult } = require("./lib/verified");
const MAX_BODY = 256 * 1024;
const MAX_WITNESS_BODY = 1024 * 1024;
const MAX_REQUEST = 128 * 1024;

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store" });
  res.end(body);
}

function readJson(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > max) { reject(Object.assign(new Error(`body over ${max} bytes`), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(Object.assign(new Error("body is not JSON"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}

function tokenOk(header, token) {
  const m = /^Bearer (.+)$/.exec(header || "");
  if (!m || !token) return false;
  const a = crypto.createHash("sha256").update(m[1]).digest();
  const b = crypto.createHash("sha256").update(token).digest();
  return crypto.timingSafeEqual(a, b);
}

// Shared error fields: request_id and retryable on every {error} body (docs/envelope, v2 release).
const { withErrorFields } = require("./lib/verified-core");
const err = (res, status, code, message) => send(res, status, withErrorFields(status, { error: { code, message } }));

function createApp({ dataDir, jobToken, now = () => Date.now(), signals = null, lists = null, reference = null }) {
  const store = createStore(dataDir, now);

  async function publicHandler(req, res) {
    try {
      const url = new URL(req.url, "http://x");
      const route = `${req.method} ${url.pathname}`;
      if (url.pathname === "/") {
        // The Agentic Portal's "Run paid call" sends its example to the bare service URL. A sealed
        // request needs client-side encryption, so answer with the way in instead of a 404.
        const a = store.currentAnnouncement();
        return send(res, 200, { service: SERVICE, version: VERSION, protocol: "pocket-confidential/0.1",
          how_to: [
            "1. GET /v1/key: the signed key announcement of the online Liskov job (verify it first).",
            "2. Seal your input to announcement.encryption_public_key (X25519, HKDF-SHA256, AES-256-GCM) and POST /v1/submit {request}.",
            "3. POST /v1/result {request_id} until status is done; the result is Ed25519-signed by the job key.",
          ],
          services: ["treasury-stress", "covenant-monitor", "counterparty-screen", "evidence-chain", "private-treasury", "watchlist-screen", "brand-prelaunch", "supplier-screen", "reserve-proof", "payment-check"],
          docs: "https://github.com/organiccryptoyyc/pocket-agentic-services/tree/main/pocket-confidential-queue",
          key_status: a ? "available" : "no_key",
          key: a || null,
          note: "This call only describes the service; it does not run a confidential decision. Analysis only, not advice." });
      }
      if (route === "GET /v1/version") return send(res, 200, { service: SERVICE, version: VERSION, protocol: "pocket-confidential/0.1" });
      if (route === "GET /v1/health") {
        const b = signals && signals.peek();
        const l = lists && lists.peek();
        return send(res, 200, { service: SERVICE, status: "ok", key_available: Boolean(store.currentAnnouncement()), signals: b ? { fetched_at: b.fetched_at, ok: b.items.filter((i) => i.status === "ok").length, total: b.items.length } : null,
          screening_lists: l ? { built_at: l.built_at, sha256: l.sha256, sources: l.sources } : null,
          reference: reference ? reference.peek() : null });
      }
      // 0.12.0: POST too, because the Agentic Portal's "Try it" box always sends POST.
      if (route === "GET /v1/key" || route === "POST /v1/key") {
        const a = store.currentAnnouncement();
        if (!a) return err(res, 503, "no_key", "no confidential worker is online; try again later");
        return send(res, 200, { service: SERVICE, ...a, note: "Check the signature, then check on chain that Acurast job acurast_origin + acurast_job_id published job_ed25519_public_key and ran artifact_digest (no Liskov account needed: https://docs.proof.computer/liskov/operate/verify-job-keys) before sealing a request to encryption_public_key." });
      }
      if (route === "POST /v1/submit") {
        const body = await readJson(req);
        const r = body.request;
        const problems = checkRequest(r, MAX_REQUEST);
        if (problems.length) return err(res, 400, "bad_request", problems.join("; "));
        if (!store.announcementFor(r.to)) return err(res, 409, "stale_key", "the request is sealed to a key that is not current; fetch GET /v1/key and seal again");
        const s = store.submit(r);
        if (!s.ok) return err(res, s.reason === "queue full" ? 503 : 409, s.reason === "queue full" ? "queue_full" : "duplicate", s.reason);
        // 0.12.0: {request, wait: seconds} holds this one call open until the answer is ready (at
        // most MAX_WAIT_S), so a customer pays once and gets the answer in the same response.
        const wait = Math.min(MAX_WAIT_S, Math.max(0, Number(body.wait) || 0));
        if (wait > 0) {
          const until = Date.now() + wait * 1000;
          while (Date.now() < until) {
            await new Promise((ok) => setTimeout(ok, 500));
            const cur = store.get(r.request_id);
            if (cur && (cur.status === "done" || cur.status === "error" || (cur.watch && cur.watch.checks > 0))) return resultBody(res, r.request_id, cur);
          }
        }
        return send(res, 202, { service: SERVICE, request_id: r.request_id, status: "queued", input_commitment: r.input_commitment,
          ...(wait > 0 ? { note: `not ready within ${wait} s; POST /v1/result {request_id} later` } : {}) });
      }
      if (route === "POST /v1/result") {
        const body = await readJson(req);
        const id = String(body.request_id || "");
        const r = store.get(id);
        if (!r) return err(res, 404, "not_found", "no such request (results are kept 24 hours)");
        return resultBody(res, id, r);
      }
      return err(res, 404, "not_found", "GET /v1/key, POST /v1/submit, POST /v1/result, GET /v1/version, GET /v1/health");
    } catch (e) {
      return err(res, e.status || 400, "bad_request", String(e.message).slice(0, 200));
    }
  }

  // The answer to POST /v1/result, also returned by a waiting POST /v1/submit (0.12.0).
  function resultBody(res, id, r) {
    const base = { service: SERVICE, request_id: id, input_commitment: r.request.input_commitment };
    if (r.watch && r.status !== "error") {
      const w = r.watch;
      const live = Boolean(store.announcementFor(r.request.to));
      return send(res, 200, { ...base, status: !live ? "ended" : w.checks ? "watching" : r.status === "leased" ? "working" : "queued",
        watch: { checks: w.checks, last_checked_at: w.last_checked_at ? new Date(w.last_checked_at).toISOString() : null,
          ends: live ? "when the job key it was sealed to changes, at most 24 hours after submission; then seal again to GET /v1/key" : "the job key changed; seal again to GET /v1/key",
          watch_until: new Date(r.received_at + 24 * 3600_000).toISOString(),
          alert: w.alert, latest: w.latest, last_error: w.last_error } });
    }
    // 0.9.0: a done answer also carries the shared `verified` block (pocket-agentic-envelope/2, lib/verified.js).
    if (r.status === "done") return send(res, 200, { ...base, status: "done", sealed: r.sealed, verified: forResult(r, r.sealed, store.announcementFor(r.request.to), VERSION) });
    if (r.status === "error") return send(res, 200, { ...base, status: "error", error: r.error });
    return send(res, 200, { ...base, status: r.status === "leased" ? "working" : "queued" });
  }

  async function jobHandler(req, res) {
    try {
      const url = new URL(req.url, "http://x");
      const route = `${req.method} ${url.pathname}`;
      if (!["POST /job/keys", "GET /job/requests", "POST /job/results", "GET /job/witness", "POST /job/witness", "GET /job/lists", "GET /job/reference"].includes(route)) return err(res, 404, "not_found", "POST /job/keys, GET /job/requests, POST /job/results, GET|POST /job/witness, GET /job/lists, GET /job/reference");
      if (!tokenOk(req.headers.authorization, jobToken)) return err(res, 401, "unauthorized", "bearer token required");
      if (route === "GET /job/lists") {
        const l = lists ? await lists.get() : null;
        if (!l) return err(res, 503, "no_lists", "the screening lists are not available yet");
        if (url.searchParams.get("have") === l.sha256) return send(res, 200, { unchanged: true, sha256: l.sha256 });
        return send(res, 200, { lists: l });
      }
      if (route === "GET /job/reference") {
        const b = reference ? await reference.get() : null;
        if (!b) return err(res, 503, "no_reference", "the public reference bundle is not available yet");
        if (url.searchParams.get("have") === b.sha256) return send(res, 200, { unchanged: true, sha256: b.sha256 });
        return send(res, 200, { reference: b });
      }
      if (route === "GET /job/witness") return send(res, 200, { task_set: store.leaseTaskSet() });
      if (route === "POST /job/witness") {
        const body = await readJson(req, MAX_WITNESS_BODY);
        const w = store.getTaskSet(String(body.task_set_id || ""));
        if (!w) return err(res, 404, "not_found", "no such task set");
        if (w.status === "done") return send(res, 200, { ok: true, already: true });
        // 0.8.1: a job that cannot read the claims (an older release still running, which does not
        // know a newer claim kind) puts the task set back for another job, up to 3 tries.
        if (body.error && body.error.code === "bad_task_set" && w.attempts < 3) {
          store.releaseTaskSet(w.task_set.task_set_id);
          return send(res, 200, { ok: true, released: true });
        }
        if (body.error) {
          store.completeTaskSet(w.task_set.task_set_id, { status: "error", error: { code: String(body.error.code || "witness_failed").slice(0, 40), message: body.error.message == null ? null : String(body.error.message).slice(0, 200) } });
          return send(res, 200, { ok: true });
        }
        const problems = checkWitness(body, w.task_set, store.jobKeys());
        if (problems.length) { store.releaseTaskSet(w.task_set.task_set_id); return err(res, 400, "bad_witness", problems.join("; ")); }
        store.completeTaskSet(w.task_set.task_set_id, { status: "done", witness: body.witness, signature: body.signature, entity_witnesses: body.entity_witnesses || [] });
        return send(res, 200, { ok: true });
      }
      if (route === "POST /job/keys") {
        const a = await readJson(req);
        const problems = checkAnnouncement(a, now());
        if (problems.length) return err(res, 400, "bad_announcement", problems.join("; "));
        store.addAnnouncement({ announcement: a.announcement, signature: a.signature });
        return send(res, 200, { ok: true, expires_at: a.announcement.expires_at });
      }
      if (route === "GET /job/requests") {
        const to = url.searchParams.get("to") || "";
        if (!store.announcementFor(to)) return err(res, 409, "unknown_key", "publish the key announcement first");
        const max = Math.min(50, Math.max(1, Number(url.searchParams.get("max")) || 10));
        // Public market signals ride along with work, identical for every customer (cached 30
        // minutes). Their fetch time also decides when a watch is due for its next check.
        const bundle = signals && store.hasWork(to) ? await signals.get().catch(() => null) : null;
        const leased = store.lease(to, max, bundle ? bundle.fetched_at : null);
        return send(res, 200, { requests: leased, signals: leased.length ? bundle : null });
      }
      const body = await readJson(req);
      const id = String(body.request_id || "");
      const r = store.get(id);
      if (!r) return err(res, 404, "not_found", "no such request");
      if (r.status === "done" || (r.watch && r.status !== "leased")) return send(res, 200, { ok: true, already: true });
      if (body.error) {
        const code = String(body.error.code || "service_failed").slice(0, 40);
        const message = body.error.message == null ? null : String(body.error.message).slice(0, 200);
        if (r.watch) store.recordCheck(id, { error: { code, message } });
        else store.complete(id, { status: "error", error: { code, message } });
        return send(res, 200, { ok: true });
      }
      const ann = store.announcementFor(r.request.to);
      if (!ann) return err(res, 409, "unknown_key", "the key this request was sealed to has expired");
      const problems = checkSealed(body.sealed, r.request, ann.announcement.job_ed25519_public_key);
      if (problems.length) return err(res, 400, "bad_result", problems.join("; "));
      if (r.watch) store.recordCheck(id, { sealed: body.sealed });
      else store.complete(id, { status: "done", sealed: body.sealed });
      return send(res, 200, { ok: true });
    } catch (e) {
      return err(res, e.status || 400, "bad_request", String(e.message).slice(0, 200));
    }
  }

  async function peerHandler(req, res) {
    try {
      const url = new URL(req.url, "http://x");
      const route = `${req.method} ${url.pathname}`;
      if (route === "POST /peer/witness/tasks") {
        const body = await readJson(req, MAX_WITNESS_BODY);
        const problems = checkTaskSet(body.task_set, now());
        if (problems.length) return err(res, 400, "bad_task_set", problems.join("; "));
        const r = store.addTaskSet(body.task_set);
        if (!r.ok) return err(res, 503, "busy", r.reason);
        // The claims are public treasury holdings: their tokens become the public quote set.
        if (reference) reference.noteClaims(body.task_set.claims);
        return send(res, r.already ? 200 : 202, { service: SERVICE, task_set_id: body.task_set.task_set_id, status: r.status });
      }
      if (route === "GET /peer/witness/result") {
        const id = url.searchParams.get("task_set_id") || "";
        const w = store.getTaskSet(id);
        if (!w) return err(res, 404, "not_found", "no such task set (kept 7 days)");
        const base = { service: SERVICE, task_set_id: id, received_at: new Date(w.received_at).toISOString() };
        if (w.status === "done") return send(res, 200, { ...base, status: "done", witness: w.witness, signature: w.signature, entity_witnesses: w.entity_witnesses || [] });
        if (w.status === "error") return send(res, 200, { ...base, status: "error", error: w.error });
        return send(res, 200, { ...base, status: w.status === "leased" ? "working" : "queued" });
      }
      if (route === "GET /peer/witness/latest") {
        const source = url.searchParams.get("source") || "";
        const w = store.latestTaskSet(source);
        if (!w) return err(res, 404, "not_found", "no finished witness for that source (kept 7 days)");
        return send(res, 200, { service: SERVICE, task_set_id: w.task_set.task_set_id, source, status: "done", completed_at: new Date(w.completed_at).toISOString(), witness: w.witness, signature: w.signature, entity_witnesses: w.entity_witnesses || [] });
      }
      return err(res, 404, "not_found", "POST /peer/witness/tasks, GET /peer/witness/result?task_set_id=, GET /peer/witness/latest?source=");
    } catch (e) {
      return err(res, e.status || 400, "bad_request", String(e.message).slice(0, 200));
    }
  }

  return { store, publicServer: http.createServer(publicHandler), jobServer: http.createServer(jobHandler), peerServer: http.createServer(peerHandler) };
}

if (require.main === module) {
  const token = process.env.CQ_JOB_TOKEN;
  if (!token || token.length < 32) {
    console.error(JSON.stringify({ fatal: "CQ_JOB_TOKEN missing or shorter than 32 characters" }));
    process.exit(1);
  }
  const signals = createSignals({ sources: defaultSources(process.env.CQ_NETWORK === "beta" ? "beta" : "main") });
  const dataDir = path.resolve(process.env.CQ_DATA_DIR || "/var/lib/pocket-confidential-queue");
  const lists = createLists({ dataDir });
  const reference = createReference({ network: process.env.CQ_NETWORK === "beta" ? "beta" : "main", dataDir });
  const app = createApp({ dataDir, jobToken: token, signals, lists, reference });
  signals.get().catch(() => {}); // warm the cache at start
  lists.start(); // refreshes every 12 hours even when no request arrives
  reference.start(); // same timer; the token set fills from the next TCS-6 witness claims
  // v2.1 A6: Crypto Signals' weekly stablecoin supply, re-read and signed by the job.
  createSupply({ network: process.env.CQ_NETWORK === "beta" ? "beta" : "main", add: (ts) => app.store.addTaskSet(ts) }).start();
  const port = Number(process.env.PORT || 8080);
  const jobPort = Number(process.env.CQ_JOB_PORT || 8090);
  app.publicServer.listen(port, "0.0.0.0", () => console.log(JSON.stringify({ service: SERVICE, version: VERSION, listening: port })));
  app.jobServer.listen(jobPort, "0.0.0.0", () => console.log(JSON.stringify({ job_api: "listening", port: jobPort })));
  const peerPort = Number(process.env.CQ_PEER_PORT || 8091);
  app.peerServer.listen(peerPort, "0.0.0.0", () => console.log(JSON.stringify({ peer_api: "listening", port: peerPort })));
}

module.exports = { createApp, SERVICE, VERSION };
