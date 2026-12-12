// Batch 6.2 stubs: the Justice Department press release API (title search, newest first; dates are epoch seconds at
// noon UTC) and Federal Trade Commission documents in the Federal Register API. CPSC recalling firms are added to the
// batch 2 recall stub (stub-batch2.js).
"use strict";

const DAY = 86400000;
const noonSecs = (ms) => String(Math.floor(Date.UTC(new Date(ms).getUTCFullYear(), new Date(ms).getUTCMonth(), new Date(ms).getUTCDate(), 12) / 1000));
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

// Releases per title search term: [days ago, title, url slug].
const DOJ = {
  Walmart: [
    [20, "Walmart Agrees to Pay $50 Million for Illegally Filling Unlawful Opioid Prescriptions", "opa/pr/walmart-agrees-pay-50-million"],
    [20, "Walmart agrees to pay $50 million for illegally filling unlawful opioid prescriptions", "usao-edtx/pr/walmart-agrees-pay-50-million"],
    [25, "Romanian National Charged with Wire Fraud in Scheme to Defraud Walmart", "usao-wdmo/pr/romanian-national-charged"],
    [40, "Former Walmart Employee Sentenced for Gift Card Fraud", "usao-ndny/pr/former-walmart-employee"],
  ],
  Apple: [
    [10, "Apple Valley Man Pleads Guilty to Possessing Fentanyl", "usao-cdca/pr/apple-valley-man"],
    [200, "Justice Department Sues Apple for Monopolizing Smartphone Markets", "opa/pr/justice-department-sues-apple"],
  ],
  Boeing: [
    [30, "Boeing Charged with 737 Max Fraud Conspiracy and Agrees to Pay over $2.5 Billion", "opa/pr/boeing-charged"],
  ],
  Raytheon: [
    [400, "Raytheon Technologies and Subsidiary Pay $515K to Settle False Claims Act Allegations", "opa/pr/raytheon-515k"],
  ],
};

// FTC documents per search term (quoted): [days ago, document number, title].
const FTC = {
  Exxon: [[60, "2026-09876", "Exxon Mobil Corporation/Pioneer Natural Resources Company; Analysis of Agreement Containing Consent Order To Aid Public Comment"]],
  Amazon: [[90, "2026-08765", "Rule on Unfair or Deceptive Fees in Online Food Delivery Services"]],
};

function batch62(u, init, now, json) {
  const t = now.getTime();
  if (u.host === "www.justice.gov" && u.pathname === "/api/v1/press_releases.json") {
    const term = u.searchParams.get("parameters[title]") || "";
    const page = Number(u.searchParams.get("page") || 0);
    const rows = page > 0 ? [] : (DOJ[term] || []).map(([days, title, slug], i) => ({
      uuid: `${term}-${i}`, title, url: `https://www.justice.gov/${slug}`, date: noonSecs(t - days * DAY),
      component: [{ name: slug.startsWith("opa") ? "Office of the Attorney General" : "USAO" }], body: "<p>text</p>", teaser: "",
    }));
    return json({ metadata: { responseInfo: { status: 200 }, resultset: { count: String(rows.length), pagesize: "50", page } }, results: rows });
  }
  if (u.host === "www.federalregister.gov" && u.searchParams.get("conditions[agencies][]") === "federal-trade-commission") {
    const term = String(u.searchParams.get("conditions[term]") || "").replace(/"/g, "");
    const since = u.searchParams.get("conditions[publication_date][gte]") || "";
    const rows = (FTC[term] || []).map(([days, id, title]) => ({ document_number: id, title, publication_date: ymd(t - days * DAY), type: "Notice", html_url: `https://www.federalregister.gov/documents/x/${id}/y` }))
      .filter((r) => r.publication_date >= since);
    return json({ count: rows.length, total_pages: 1, results: rows });
  }
  return null;
}

module.exports = { batch62, DOJ, FTC };
