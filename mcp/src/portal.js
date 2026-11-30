// Calls one service through the Pocket Agentic Portal: POST https://agent.pocket.network/v1/{serviceId}{path}.
// The portal answers 402 with x402 payment terms; payFetch (src/pay.js) pays and retries. Without a wallet the
// server runs in quote-only mode and returns the price instead.

export const PORTAL_URL = "https://agent.pocket.network";

export function portalUrl(base, serviceId, path) {
  if (!/^[a-z0-9-]{2,64}$/.test(serviceId)) throw new Error(`bad service id: ${serviceId}`);
  if (!/^\/v1\/[a-z0-9/_-]{1,80}$/.test(path)) throw new Error(`bad path: ${path}`);
  return `${String(base || PORTAL_URL).replace(/\/$/, "")}/v1/${serviceId}${path}`;
}

// Reads the x402 terms from a 402 answer (header PAYMENT-REQUIRED, base64 JSON, or the JSON body).
export function readQuote(status, headers, body) {
  if (status !== 402) return null;
  let terms = null;
  const h = headers && (headers.get ? headers.get("payment-required") : headers["payment-required"]);
  if (h) {
    try { terms = JSON.parse(Buffer.from(h, "base64").toString("utf8")); } catch { /* fall back to the body */ }
  }
  if (!terms && body && typeof body === "object" && Array.isArray(body.accepts)) terms = body;
  const accepts = terms && Array.isArray(terms.accepts) ? terms.accepts : [];
  return {
    accepts: accepts.map((a) => ({ scheme: a.scheme, network: a.network, asset: a.asset, amount: String(a.amount ?? a.maxAmountRequired ?? ""), pay_to: a.payTo })),
    resource: terms && terms.resource ? terms.resource.url || null : null,
  };
}

// fetchImpl: plain fetch (quote) or the paying fetch. Returns { status, data, portal, quote, receipt }.
export async function callService({ fetchImpl, base, serviceId, path, body, timeoutMs = 90_000 }) {
  const url = portalUrl(base, serviceId, path);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}), signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch { /* keep text */ }
  const receiptHeader = res.headers && res.headers.get ? res.headers.get("payment-response") || res.headers.get("x-payment-response") : null;
  let receipt = null;
  if (receiptHeader) {
    try { receipt = JSON.parse(Buffer.from(receiptHeader, "base64").toString("utf8")); } catch { receipt = { raw: receiptHeader.slice(0, 200) }; }
  }
  const envelope = parsed && typeof parsed === "object" && "data" in parsed && "portal" in parsed;
  return {
    status: res.status,
    url,
    data: envelope ? parsed.data : parsed,
    portal: envelope ? parsed.portal : null,
    quote: readQuote(res.status, res.headers, parsed),
    receipt,
  };
}
