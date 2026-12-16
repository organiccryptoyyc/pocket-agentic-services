// pocket-confidential-ask: serves the scan-and-ask page and forwards its two kinds of call.
//
//   GET  /, /index.html, /app.js, /agent.txt, /qr.svg   the page (public/)
//   GET  /api/key       the job's signed public key, read free from our own queue on the internal
//                       network (CQ_URL); the page checks its signature itself
//   POST /api/submit    forwarded to the Agentic Portal (PORTAL_URL)/v1/submit with the user's
//   POST /api/result    x402 payment header; the portal's 402 quote and payment-response come back
//
// The Agentic Portal does not accept calls from other websites, so the page cannot call it
// directly. This forwarder only passes through what the page sends: a sealed request (ciphertext)
// and a payment the user's own wallet signed. It holds no keys and no money, and forwards to the
// portal's pocket-confidential routes only. PSM strips the /ask prefix before requests reach here.
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT || 8080);
const PORTAL_URL = (process.env.PORTAL_URL || "https://agent.pocket.network/v1/pocket-confidential").replace(/\/+$/, "");
const CQ_URL = (process.env.CQ_URL || "http://pocket-confidential-queue-backend:8080").replace(/\/+$/, "");
const PUBLIC = path.join(__dirname, "public");
const MAX_BODY = 64 * 1024;
const RATE_PER_MIN = Number(process.env.RATE_PER_MIN || 30);
const FILES = { "/": ["index.html", "text/html; charset=utf-8"], "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"], "/agent.txt": ["agent.txt", "text/plain; charset=utf-8"], "/qr.svg": ["qr.svg", "image/svg+xml"] };
const SECURITY = {
  "content-security-policy": "default-src 'self'; script-src 'self' 'sha256-82QPt8XwoF+qLyiMa4lfEQk3+JLH8L11/WLV/J1jPtU='; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
};

function send(res, status, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SECURITY, ...headers, "content-length": buf.length });
  res.end(buf);
}
const fail = (res, status, code, message) => send(res, status, { error: { code, message } });

function readBody(req) {
  return new Promise((ok, bad) => {
    const parts = [];
    let n = 0;
    req.on("data", (c) => { n += c.length; if (n > MAX_BODY) { bad(Object.assign(new Error("request too large"), { status: 413 })); req.destroy(); } else parts.push(c); });
    req.on("end", () => ok(Buffer.concat(parts)));
    req.on("error", bad);
  });
}

// A small per-address limit; the portal charges every call anyway, this only stops floods.
const hits = new Map();
function limited(ip, now = Date.now()) {
  const h = (hits.get(ip) || []).filter((t) => now - t < 60000);
  h.push(now);
  hits.set(ip, h);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < 60000)) hits.delete(k);
  return h.length > RATE_PER_MIN;
}
// The proxy in front (Caddy) appends the real client address last; earlier entries can be forged.
const clientIp = (req) => String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",").pop().trim();

function createServer({ fetchImpl = fetch } = {}) {
  const paidIds = new Map(); // request_id -> when a paid submit through this page was accepted
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x");
      const p = url.pathname;
      if (req.method === "GET" && FILES[p]) {
        const [file, type] = FILES[p];
        return send(res, 200, fs.readFileSync(path.join(PUBLIC, file)), { "content-type": type, "cache-control": p === "/" || p === "/index.html" ? "no-cache" : "public, max-age=300" });
      }
      if (req.method === "GET" && p === "/health") return send(res, 200, { service: "pocket-confidential-ask", status: "ok" });
      if (!p.startsWith("/api/")) return fail(res, 404, "not_found", "not found");
      if (req.method === "POST" && p === "/api/answer") {
        // The answer to a request this page submitted and the user paid for, read from our own queue
        // on the internal network, so collecting it costs nothing more. Only ids this server saw
        // accepted after a paid submit (in the last hour): it is not a free way into the paid route.
        const body = await readBody(req);
        let id = "";
        try { id = String(JSON.parse(body.toString("utf8")).request_id || ""); } catch { /* below */ }
        if (!paidIds.has(id) || Date.now() - paidIds.get(id) > 3600_000) return fail(res, 404, "not_found", "no paid request with that id from this page");
        const r = await fetchImpl(`${CQ_URL}/v1/result`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request_id: id }), signal: AbortSignal.timeout(10000) });
        return send(res, r.status, Buffer.from(await r.arrayBuffer()));
      }
      if (limited(clientIp(req))) return fail(res, 429, "rate_limited", "too many requests; wait a minute");
      if (req.method === "GET" && p === "/api/key") {
        const r = await fetchImpl(`${CQ_URL}/v1/key`, { signal: AbortSignal.timeout(10000) });
        return send(res, r.status, Buffer.from(await r.arrayBuffer()));
      }
      const route = { "/api/submit": "/v1/submit", "/api/result": "/v1/result" }[p];
      if (req.method !== "POST" || !route) return fail(res, 404, "not_found", "GET /api/key, POST /api/submit or /api/result");
      const body = await readBody(req);
      try { JSON.parse(body.toString("utf8")); } catch { return fail(res, 400, "bad_request", "body must be JSON"); }
      const headers = { "content-type": "application/json", accept: "application/json" };
      const sig = req.headers["payment-signature"];
      if (sig) {
        if (typeof sig !== "string" || sig.length > 8192 || !/^[A-Za-z0-9+/=]+$/.test(sig)) return fail(res, 400, "bad_request", "bad payment header");
        headers["payment-signature"] = sig;
      }
      const r = await fetchImpl(PORTAL_URL + route, { method: "POST", headers, body, signal: AbortSignal.timeout(60000) });
      const out = { "content-type": r.headers.get("content-type") || "application/json" };
      for (const h of ["payment-required", "payment-response"]) { const v = r.headers.get(h); if (v) out[h] = v; }
      const buf = Buffer.from(await r.arrayBuffer());
      if (sig && route === "/v1/submit" && (r.status === 200 || r.status === 202)) {
        try {
          const j = JSON.parse(buf.toString("utf8"));
          const id = (j.data || j).request_id;
          if (/^[0-9a-f]{16,64}$/.test(id || "")) paidIds.set(id, Date.now());
        } catch { /* not json */ }
        if (paidIds.size > 10000) for (const [k, t] of paidIds) if (Date.now() - t > 3600_000) paidIds.delete(k);
      }
      return send(res, r.status, buf, out);
    } catch (e) {
      return fail(res, e.status || 502, e.status ? "bad_request" : "upstream_error", String(e.message).slice(0, 200));
    }
  });
}

// PORT (8080) is the health port PSM polls; ROUTE_PORT (8095) is where the public route /ask lands
// (PSM routes may not use 8080). Both serve the same handler.
const ROUTE_PORT = Number(process.env.ROUTE_PORT || 8095);
if (require.main === module) {
  const handler = createServer().listeners("request")[0];
  for (const port of [...new Set([PORT, ROUTE_PORT])]) http.createServer(handler).listen(port, "0.0.0.0");
  console.log(JSON.stringify({ service: "pocket-confidential-ask", ports: [PORT, ROUTE_PORT], portal: PORTAL_URL, queue: CQ_URL }));
}
module.exports = { createServer };
