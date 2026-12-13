// The tools. Each paid tool names its calls up front, so the agent can tell the user the price before spending.
// `call(serviceId, path, body)` -> callService result (src/portal.js). Pure: no MCP, no network of its own.
import { verifyAnswer } from "./verify.js";

// The portal's price per call for each service, from https://agent.pocket.network/services.json (read 2026-12-13).
// The 402 quote is authoritative: a quote above POCKET_MAX_PER_CALL_USD is refused before anything is signed.
export const PRICES_USD = {
  "agent-trust": 0.025,
  "capital-integrity-dossier": 0.025,
  "treasury-capital-score": 0.005,
  "prediction-market-intel": 0.005,
  "pmic-crypto-signals": 0.005,
  "pmic-macro-signals": 0.005,
  "pmic-company-signals": 0.005,
  "pmic-pharma-signals": 0.005,
  "pmic-public-sector-signals": 0.005,
};
// The most one call can cost at these prices; the default per-call cap sits above it.
export const MAX_PRICE_USD = Math.max(...Object.values(PRICES_USD));

// "1 call: agent-trust $0.025" or "2 calls: treasury-capital-score $0.005 + capital-integrity-dossier $0.025 = $0.030".
export function priceText(services) {
  const parts = services.map((id) => `${id} $${PRICES_USD[id].toFixed(3)}`);
  const total = services.reduce((n, id) => n + PRICES_USD[id], 0);
  const head = `${services.length} call${services.length === 1 ? "" : "s"}: ${parts.join(" + ")}`;
  return services.length === 1 ? head : `${head} = $${total.toFixed(3)}`;
}
export const COMPANIES = "aapl, msft, nvda, amzn, wmt, jpm, bac, xom, pfe, lly, jnj, unh, nflx, dis, lmt, rtx, gd, ba, noc, hii, mck, cor, hum, bah, saic, caci";
// The PMIC packs whose briefs market_brief reads (the ones the portal lists, 2026-12-13).
export const PMIC_PACKS = ["pmic-crypto-signals", "pmic-macro-signals", "pmic-company-signals", "pmic-pharma-signals", "pmic-public-sector-signals"];

const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o && o[k] !== undefined).map((k) => [k, o[k]]));

function failed(step, r) {
  if (r.status === 402) return { step, status: 402, payment_required: r.quote, note: "Not paid: the server is in quote-only mode or the price is above your limits. Nothing was signed." };
  return { step, status: r.status, error: r.data && r.data.error ? r.data.error : r.data };
}

// Shrinks a TCS-6 report to what an agent decides on; `full: true` returns it whole.
function tcs6Summary(d) {
  if (!d || typeof d !== "object") return d;
  return {
    entity: d.entity && pick(d.entity, ["entity_id", "name", "peer_cohort"]),
    analysis_status: d.analysis_status, as_of: d.as_of, overall_score: d.overall_score, confidence: d.confidence,
    headline: d.headline, hard_gates: d.hard_gates,
    dimensions: Array.isArray(d.dimensions) ? d.dimensions.map((x) => pick(x, ["id", "name", "weight_pct", "score", "status", "confidence"])) : d.dimensions,
    data_gaps: Array.isArray(d.data_gaps) ? d.data_gaps.slice(0, 10) : d.data_gaps,
    report_id: d.report_id, verified: d.verified,
  };
}

export const TOOLS = [
  {
    name: "action_preflight",
    services: ["agent-trust"],
    title: "Check a transaction before signing it",
    description: "Before an agent signs an EVM transaction (eth, base, arbitrum, polygon): agent-trust decodes it, simulates it on Pocket RPC, compares it with the stated intent and optional mandate (ERC-8196 field names), screens every counterparty (OFAC SDN, reputation), the token and the seller URL, and returns one signed verdict: pass, warn, fail or unknown. An assessment, never an authorization.",
    run: async (call, a) => {
      const body = pick(a, ["chain", "from", "to", "data", "value", "intent", "url", "mandate"]);
      const r = await call("agent-trust", "/v1/action-preflight", body);
      if (r.status !== 200) return failed("action-preflight", r);
      const check = verifyAnswer(r.data);
      return { verdict: r.data.verdict, reasons: r.data.reasons, mandate: r.data.mandate, signature_check: check, answer: r.data };
    },
  },
  {
    name: "counterparty_preflight",
    services: ["agent-trust"],
    title: "Check a counterparty before paying or trusting it",
    description: "agent-trust /v1/preflight on one url, domain, wallet address (+ chain) or name: RDAP/DNS, TLS, brand lookalikes, OFAC SDN wallets, US Consolidated Screening List, on-chain reputation. One verdict with reasons.",
    run: async (call, a) => {
      const r = await call("agent-trust", "/v1/preflight", pick(a, ["url", "domain", "address", "chain", "name"]));
      return r.status === 200 ? { verdict: r.data.verdict, reasons: r.data.reasons, answer: r.data } : failed("preflight", r);
    },
  },
  {
    name: "list_treasuries",
    services: ["treasury-capital-score"],
    title: "List the DAO treasuries TCS-6 scores",
    description: "treasury-capital-score /v1/tcs6/entities: every registry entity_id with its latest score and status.",
    run: async (call) => {
      const r = await call("treasury-capital-score", "/v1/tcs6/entities", {});
      return r.status === 200 ? r.data : failed("entities", r);
    },
  },
  {
    name: "protocol_due_diligence",
    services: ["treasury-capital-score", "capital-integrity-dossier"],
    title: "Protocol due diligence (recipe 1)",
    description: "How strong is a DAO treasury and how much of it is usable now: TCS-6 score (treasury-capital-score) then usable-capital availability (capital-integrity-dossier) for one registry entity_id (e.g. aave, compound, lido). Set full=true for the whole TCS-6 report.",
    run: async (call, a) => {
      const score = await call("treasury-capital-score", "/v1/tcs6/score", { entity_id: a.entity_id });
      if (score.status !== 200) return failed("tcs6/score", score);
      const avail = await call("capital-integrity-dossier", "/v1/dossier/availability", { entity_id: a.entity_id });
      return { score: a.full ? score.data : tcs6Summary(score.data), availability: avail.status === 200 ? avail.data : failed("dossier/availability", avail) };
    },
  },
  {
    name: "treasury_watch",
    services: ["treasury-capital-score", "capital-integrity-dossier"],
    title: "Treasury monitoring (recipe 5)",
    description: "Re-check one DAO treasury and say what changed since your last answer: TCS-6 score and status plus usable capital. Pass `previous` (the last result of this tool) to get the differences.",
    run: async (call, a) => {
      const score = await call("treasury-capital-score", "/v1/tcs6/score", { entity_id: a.entity_id });
      if (score.status !== 200) return failed("tcs6/score", score);
      const avail = await call("capital-integrity-dossier", "/v1/dossier/availability", { entity_id: a.entity_id });
      const now = { entity_id: a.entity_id, score: score.data.overall_score ? score.data.overall_score.score : null, status: score.data.analysis_status, as_of: score.data.as_of,
        availability: avail.status === 200 ? avail.data : failed("dossier/availability", avail) };
      const prev = a.previous && typeof a.previous === "object" ? a.previous : null;
      const changes = prev ? ["score", "status"].filter((k) => prev[k] !== now[k]).map((k) => ({ field: k, before: prev[k], after: now[k] })) : null;
      return { ...now, changes };
    },
  },
  {
    name: "market_risk_brief",
    services: ["pmic-crypto-signals", "pmic-macro-signals", "prediction-market-intel"],
    title: "Market risk brief (recipe 3)",
    description: "One compact view for a daily check: every crypto brief (pmic-crypto-signals overview), the macro regime (pmic-macro-signals), and the biggest weekly shifts in event markets (prediction-market-intel).",
    run: async (call, a) => {
      const horizon = a.horizon || "30d";
      const [c, m, p] = [await call("pmic-crypto-signals", "/v1/overview", { horizon }),
        await call("pmic-macro-signals", "/v1/brief", { vertical: "macro-regime", horizon }),
        await call("prediction-market-intel", "/v1/market-momentum", { window: "1w", direction: "any", limit: 10 })];
      return { crypto: c.status === 200 ? c.data : failed("crypto overview", c), macro: m.status === 200 ? m.data : failed("macro brief", m), event_markets: p.status === 200 ? p.data : failed("market momentum", p) };
    },
  },
  {
    name: "issuer_diligence",
    services: ["pmic-company-signals", "pmic-company-signals"],
    title: "Issuer diligence (recipe 4)",
    description: "What a large US company has filed and disclosed: every brief (pmic-company-signals overview) and the dated, cited regulatory events since `from` (evidence packet). Covers 26 companies: " + COMPANIES + ".",
    run: async (call, a) => {
      const o = await call("pmic-company-signals", "/v1/overview", { entity_id: a.entity_id, horizon: a.horizon || "90d" });
      if (o.status !== 200) return failed("company overview", o);
      const e = await call("pmic-company-signals", "/v1/evidence-packet", { entity_id: a.entity_id, ...(a.from ? { from: a.from } : {}) });
      return { overview: o.data, evidence: e.status === 200 ? e.data : failed("evidence packet", e) };
    },
  },
  {
    name: "market_brief",
    services: ["pmic-macro-signals"],
    title: "One scored, cited brief from a PMIC pack",
    description: "One brief from a PMIC market-intelligence service: a 0-100 score with label, trend, the inputs that drive it, risk flags, confidence and a source link for every input, from official public data. `service` is one of " + PMIC_PACKS.join(", ") + "; `vertical` is the brief, or \"list\" for every brief the service sells (POST /v1/verticals); `entity_id` where the brief needs one (a ticker, a state, a drug company). Every brief and the question it answers: https://github.com/organiccryptoyyc/pocket-agentic-services/blob/main/docs/services.md",
    run: async (call, a) => {
      if (!PMIC_PACKS.includes(a.service)) return { error: { code: "invalid_input", message: `service must be one of ${PMIC_PACKS.join(", ")}` } };
      if (a.vertical === "list") {
        const v = await call(a.service, "/v1/verticals", {});
        return v.status === 200 ? v.data : failed("verticals", v);
      }
      const body = { vertical: a.vertical, ...(a.entity_id ? { entity_id: a.entity_id } : {}), ...(a.horizon ? { horizon: a.horizon } : {}) };
      const r = await call(a.service, "/v1/brief", body);
      return r.status === 200 ? r.data : failed("brief", r);
    },
  },
];

export const FREE_TOOLS = [
  {
    name: "verify_action_signature",
    title: "Verify a signed action-preflight answer offline (free)",
    description: "Checks an agent-trust action-preflight answer against the published signing keys: the answer is unchanged since it was signed and was signed by agent-trust's MainNet or Beta key. No network, no cost.",
    run: async (a) => verifyAnswer(a.answer),
  },
];
