// The shared `verified` block (pocket-agentic-envelope/2, docs/envelope/ in the repo) for prediction-market-intel.
// Additive: built from the answer each route already returns. Every route reads one source, Polymarket's Gamma
// API candidate pool (cached 3 minutes), so each answer has one evidence item, retrieved when the pool was fetched.
// The answer is about the route's ranking (topic:polymarket:<route>); each listed market is linked by slug.
"use strict";

const C = require("./verified-core");

const SERVICE = "prediction-market-intel";
const CACHE_S = 180;
const SCOPE = {
  "/v1/top-markets": "Open Polymarket markets ranked by volume over the window asked for.",
  "/v1/market-momentum": "Open Polymarket markets whose leading outcome price moved most over the window asked for.",
  "/v1/rotation-diff": "Markets that entered or left the top ranking since a snapshot this backend recorded earlier.",
  "/v1/market-quality": "Open Polymarket markets ranked by a spread and liquidity heuristic computed here.",
};
const LIMITS = [
  "Outcome prices are the market's own prices, not probabilities this service vouches for, and not a forecast of how a market resolves.",
  "Polymarket only; other venues are not covered.",
];

function withVerified(route, out, version, nowMs = Date.now()) {
  if (!SCOPE[route]) return out;
  const at = new Date(Date.parse(out.fetched_at || new Date(nowMs).toISOString()) - ((out.cache && out.cache.age_ms) || 0)).toISOString();
  const markets = [...(out.markets || []), ...(out.entered_top_100 || []), ...(out.exited_top_100 || []), ...(out.biggest_rank_moves || [])];
  const seen = new Set();
  const links = markets.filter((m) => m && m.slug && !seen.has(m.slug) && seen.add(m.slug)).map((m) => C.link("covers", C.id("market", "polymarket", m.slug), SERVICE));
  const thin = !!out.insufficient_history;
  const v = C.build({
    service: SERVICE, version, route, nowMs, as_of: at,
    method: { id: `prediction-market-intel${route.replace("/v1/", "-")}`, version },
    subject: { kind: "topic", id: C.id("topic", "polymarket", route.replace("/v1/", "")), name: route.replace("/v1/", ""), identifiers: { ...(out.window ? { window: String(out.window) } : {}) }, links },
    assessment: thin
      ? C.assessment({ status: "insufficient_data", native_status: "insufficient_history", label: "not enough snapshot history for this lookback" })
      : C.notScored(`${typeof out.count === "number" ? out.count : seen.size} market${(typeof out.count === "number" ? out.count : seen.size) === 1 ? "" : "s"}`),
    evidence: [C.evidence({ source_ref: "polymarket:gamma:markets", title: "Polymarket Gamma API, open markets (candidate pool)", publisher: "Polymarket", url: "https://gamma-api.polymarket.com/markets", retrieved_at: at, observation_time: at, source_tier: 1, rights_status: "permitted_for_derived_output" })],
    gaps: thin ? [C.gap("history", "this backend has no snapshot old enough for the lookback asked for", "no rotation answer", "ask with a shorter lookback or try later")] : [],
    freshness: { refresh_after: new Date(Date.parse(at) + CACHE_S * 1000).toISOString(), stale: out.cache ? !!out.cache.stale : null },
    coverage: { scope: SCOPE[route], sources_unavailable: out.cache && out.cache.stale ? 1 : 0 },
    limitations: LIMITS,
  });
  return { ...out, verified: v };
}

module.exports = { withVerified };
