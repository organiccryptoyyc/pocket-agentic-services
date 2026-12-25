// Adds `hosting` to the answers (0.3.0): which network and country each lookalike's address belongs to, and which
// networks host several of them. Looked up when the answer is made, from the address the scan stored, so neither the
// collector nor the stored evidence changes. Evidence only: bp-risk never reads it.
"use strict";

const { configured, lookup, hostingOf, SOURCE } = require("./hosting");
const { isPrivateOrReservedIp } = require("./checks");

const CONCURRENCY = 20;
const DEADLINE_MS = Number(process.env.BP_HOSTING_DEADLINE_MS || 4000);
const MAX_NETWORKS = 20;
const NOTE = "The network each lookalike's address belonged to at scan time. Not scored: many unrelated sites share a network, and behind_cdn means the site's own server is hidden.";

const publicIp = (e) => {
  const d = (e && e.dns) || {};
  return [...(d.a || []), ...(d.aaaa || [])].find((ip) => !isPrivateOrReservedIp(ip)) || null;
};

async function addHosting(out, loadEvidence, { deadlineMs = DEADLINE_MS } = {}) {
  if (!configured()) return { ...out, hosting: { status: "not_configured", reason: "this backend has no IPinfo token" } };
  const stop = Date.now() + deadlineMs;
  const findings = out.findings.map((f) => ({ ...f, hosting: null }));
  // A finding that is no longer seen has no current address to describe.
  const todo = findings.filter((f) => f.status !== "no_longer_seen").map((f) => ({ f, ip: publicIp(loadEvidence(f.evidence_id)) })).filter((x) => x.ip);
  let next = 0;
  let failed = 0;
  let reason = null;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, async () => {
    while (next < todo.length) {
      const { f, ip } = todo[next++];
      if (Date.now() > stop) { failed++; reason = reason || "ran out of time; call again for the rest"; continue; }
      try {
        const h = await lookup(ip);
        f.hosting = { ip: h.ip, asn: h.asn, network: h.network, country_code: h.country_code, behind_cdn: h.behind_cdn };
      } catch (e) {
        failed++;
        reason = reason || e.message;
      }
    }
  }));
  const groups = new Map();
  for (const { domain, hosting: h } of findings) {
    if (!h) continue;
    const key = h.asn || `country:${h.country_code}`;
    if (!groups.has(key)) groups.set(key, { asn: h.asn, network: h.network, behind_cdn: h.behind_cdn, lookalikes: 0, domains: [] });
    const g = groups.get(key);
    g.lookalikes++;
    if (g.domains.length < 10) g.domains.push(domain);
  }
  const looked = todo.length - failed;
  return {
    ...out,
    findings,
    hosting: {
      status: !todo.length ? "no_address" : failed === 0 ? "ok" : looked ? "partial" : "unavailable",
      looked_up: looked,
      failed,
      ...(reason ? { reason } : {}),
      networks: [...groups.values()].sort((a, b) => b.lookalikes - a.lookalikes || String(a.asn).localeCompare(String(b.asn))).slice(0, MAX_NETWORKS),
      note: NOTE,
      source: SOURCE,
    },
  };
}

const evidenceHosting = (e) => hostingOf([publicIp(e)]);

module.exports = { addHosting, evidenceHosting, publicIp };
