// The tools. Each paid tool names its calls up front, so the agent can tell the user the price before spending.
// `call(serviceId, path, body)` -> callService result (src/portal.js). Pure: no MCP, no network of its own.
import { verifyAnswer } from "./verify.js";

export const PRICE_PER_CALL_USD = 0.005; // the portal's price per call (checked 2026-11-30; the 402 quote is authoritative)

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
    calls: 1,
    title: "Check a transaction before signing it",
    description: "Before an agent signs an EVM transaction (eth, base, arbitrum, polygon): agent-trust decodes it, simulates it on Pocket RPC, compares it with the stated intent and optional mandate (ERC-8196 field names), screens every counterparty (OFAC SDN, reputation), the token and the seller URL, and returns one signed verdict: pass, warn, fail or unknown. An assessment, never an authorization. 1 paid call.",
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
    calls: 1,
    title: "Check a counterparty before paying or trusting it",
    description: "agent-trust /v1/preflight on one url, domain, wallet address (+ chain) or name: RDAP/DNS, TLS, brand lookalikes, OFAC SDN wallets, US Consolidated Screening List, on-chain reputation. One verdict with reasons. 1 paid call.",
    run: async (call, a) => {
      const r = await call("agent-trust", "/v1/preflight", pick(a, ["url", "domain", "address", "chain", "name"]));
      return r.status === 200 ? { verdict: r.data.verdict, reasons: r.data.reasons, answer: r.data } : failed("preflight", r);
    },
  },
  {
    name: "list_treasuries",
    calls: 1,
    title: "List the DAO treasuries TCS-6 scores",
    description: "treasury-capital-score /v1/tcs6/entities: every registry entity_id with its latest score and status. 1 paid call.",
    run: async (call) => {
      const r = await call("treasury-capital-score", "/v1/tcs6/entities", {});
      return r.status === 200 ? r.data : failed("entities", r);
    },
  },
  {
    name: "protocol_due_diligence",
    calls: 2,
    title: "Protocol due diligence (recipe 1)",
    description: "How strong is a DAO treasury and how much of it is usable now: TCS-6 score (treasury-capital-score) then usable-capital availability (capital-integrity-dossier) for one registry entity_id (e.g. aave, compound, lido). 2 paid calls. Set full=true for the whole TCS-6 report.",
    run: async (call, a) => {
      const score = await call("treasury-capital-score", "/v1/tcs6/score", { entity_id: a.entity_id });
      if (score.status !== 200) return failed("tcs6/score", score);
      const avail = await call("capital-integrity-dossier", "/v1/dossier/availability", { entity_id: a.entity_id });
      return { score: a.full ? score.data : tcs6Summary(score.data), availability: avail.status === 200 ? avail.data : failed("dossier/availability", avail) };
    },
  },
  {
    name: "treasury_watch",
    calls: 2,
    title: "Treasury monitoring (recipe 5)",
    description: "Re-check one DAO treasury and say what changed since your last answer: TCS-6 score and status plus usable capital. Pass `previous` (the last result of this tool) to get the differences. 2 paid calls.",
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
    calls: 3,
    title: "Market risk brief (recipe 3)",
    description: "One compact view for a daily check: every crypto brief (pmic-crypto-signals overview), the macro regime (pmic-macro-signals), and the biggest weekly shifts in event markets (prediction-market-intel). 3 paid calls.",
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
    calls: 2,
    title: "Issuer diligence (recipe 4)",
    description: "What a large US company has filed and disclosed: every brief (pmic-company-signals overview) and the dated, cited regulatory events since `from` (evidence packet). Covers aapl, msft, nvda, amzn, wmt, jpm, bac, xom, pfe, lly, jnj, unh, nflx, dis. 2 paid calls.",
    run: async (call, a) => {
      const o = await call("pmic-company-signals", "/v1/overview", { entity_id: a.entity_id, horizon: a.horizon || "90d" });
      if (o.status !== 200) return failed("company overview", o);
      const e = await call("pmic-company-signals", "/v1/evidence-packet", { entity_id: a.entity_id, ...(a.from ? { from: a.from } : {}) });
      return { overview: o.data, evidence: e.status === 200 ? e.data : failed("evidence packet", e) };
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
