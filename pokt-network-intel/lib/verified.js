// The shared `verified` block (pocket-agentic-envelope/2, docs/envelope/ in the repo) for pokt-network-intel.
// Additive: built from the answer each route already returns. supplier-trust is about one operator
// (network_actor:pokt:<operator_id>); every other route is about the network (topic:pokt-<network>:<route>).
// Evidence: the Pocket endpoints the route reads (indexer, LCD, RPC). A URL is shown only when it is the public
// default: suppliers who run this backend against their own node keep that address private.
"use strict";

const C = require("./verified-core");
const pocket = require("./pocket");

const SERVICE = "pokt-network-intel";
// route -> [cache seconds (as passed to pocket.cached in server.js), sources read, scope]
const ROUTES = {
  "/v1/pulse": [15, ["indexer", "rpc"], "Network-wide snapshot: chain tip, indexer height and actor counts."],
  "/v1/tokenomics": [3600, ["lcd"], "Tokenomics and shared module parameters read from the chain."],
  "/v1/validators": [60, ["indexer", "lcd"], "Validators ranked as asked."],
  "/v1/suppliers": [30, ["indexer"], "Suppliers ranked as asked."],
  "/v1/throughput": [60, ["indexer"], "Relays and compute units over the window asked for."],
  "/v1/applications": [30, ["indexer"], "Applications ranked as asked."],
  "/v1/service-demand": [60, ["indexer"], "Demand per service over the window asked for."],
  "/v1/supplier-trust": [60, ["indexer"], "One supplier operator: stake, services, proof record and penalties."],
};
const SRC = {
  indexer: ["Pocket Network indexer (GraphQL)", pocket.INDEXER_URL, pocket.INDEXER],
  lcd: ["Pocket Network LCD (chain state)", pocket.LCD_URL, pocket.LCD],
  rpc: ["Pocket Network CometBFT RPC", pocket.RPC_URL, pocket.RPC],
};

function withVerified(route, out, version, nowMs = Date.now()) {
  const r = ROUTES[route];
  if (!r) return out;
  const [cacheS, sources, scope] = r;
  const at = new Date(Date.parse(out.fetched_at || new Date(nowMs).toISOString()) - ((out.cache && out.cache.age_ms) || 0)).toISOString();
  const net = pocket.NETWORK;
  const evidence = sources.map((k) => {
    const [publisher, url, defaults] = SRC[k];
    const isPublic = defaults && Object.values(defaults).includes(url);
    return C.evidence({ source_ref: `pokt-${net}:${k}`, title: `${publisher}, ${net}`, publisher, url: isPublic ? url : null, retrieved_at: at, observation_time: at, source_tier: 1, rights_status: "permitted_for_derived_output" });
  });
  const trust = route === "/v1/supplier-trust";
  const v = C.build({
    service: SERVICE, version, route, nowMs, as_of: at,
    method: { id: `pokt-network-intel${route.replace("/v1/", "-")}`, version },
    subject: trust
      ? { kind: "network_actor", id: C.id("network_actor", "pokt", out.operator_id), name: null, identifiers: { operator_id: String(out.operator_id), network: net } }
      : { kind: "topic", id: C.id("topic", `pokt-${net}`, route.replace("/v1/", "")), name: route.replace("/v1/", ""), identifiers: { network: net } },
    assessment: trust ? C.assessment({ status: "ok", score: out.trust_score, scale: C.SCALE_0_100 }) : C.notScored(),
    evidence,
    gaps: out.cache && out.cache.stale ? [C.gap("cache", "a live read failed, so this is the last good answer", "may be behind the chain", "ask again shortly")] : [],
    freshness: { refresh_after: new Date(Date.parse(at) + cacheS * 1000).toISOString(), stale: out.cache ? !!out.cache.stale : null },
    coverage: { scope: `${scope} (${net})`, sources_unavailable: out.cache && out.cache.stale ? sources.length : 0 },
    limitations: trust
      ? ["The trust score reads public on-chain records (stake, proofs, penalties); it does not measure relay quality or latency."]
      : ["Indexer figures can trail the chain tip by a few blocks."],
  });
  return { ...out, verified: v };
}

module.exports = { withVerified };
