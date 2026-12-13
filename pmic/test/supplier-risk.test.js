// Batch 3.2 (2026-12-08): supplier compliance and financial risk (packs/lib/supplier-risk.js) against fakes
// shaped like the live sources: trade.gov's screening list, EPA ECHO, the DOL OSHA API and SEC EDGAR.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const R = require("../packs/lib/supplier-risk");

const NOW = Date.parse("2026-12-08T12:00:00Z");
const REC = { id: "acme-P", uei: "ACMEDEF12345", name: "ACME DEFENSE SYSTEMS INC", recipient_level: "P", amount: 2e9 };

function fakeUsa() {
  return async (method, p, body) => {
    if (p === "/api/v2/recipient/") return { results: body.keyword === REC.uei || REC.name.includes(body.keyword.toUpperCase()) ? [REC] : [] };
    if (p === `/api/v2/recipient/${REC.id}/?year=latest`) return { name: REC.name, uei: REC.uei, recipient_level: "P", total_transaction_amount: 1.5e9 };
    throw new Error(`unexpected ${method} ${p}`);
  };
}
// The registry knows Acme, with its CIK, so the SEC lookup needs no name match.
const hubResolve = async () => ({ entity_id: "acme", matched_on: "entity_id", entity: { name: "Acme Defense Systems, Inc.", names: ["Acme Defense Systems, Inc."], identifiers: { uei: REC.uei, cik: "1234567" } } });

const CSL = {
  loaded_at: "2026-12-08T00:00:00.000Z",
  sources: ["Entity List (EL) - Bureau of Industry and Security", "Specially Designated Nationals (SDN) - Treasury Department"],
  results: [
    { source: "Entity List (EL) - Bureau of Industry and Security", name: "Acme Defense Systems Ltd.", alt_names: null, addresses: [{ country: "CN" }], start_date: "2024-05-01", source_list_url: "https://www.bis.gov/el", id: "el1" },
    { source: "Specially Designated Nationals (SDN) - Treasury Department", name: "ACME DEFENSE", alt_names: ["Acme Def"], programs: ["RUSSIA-EO14024"], id: "sdn1" },
    // One shared word is not a match, nor is an unrelated company.
    { source: "Specially Designated Nationals (SDN) - Treasury Department", name: "Acme", alt_names: [], id: "sdn2" },
    { source: "Specially Designated Nationals (SDN) - Treasury Department", name: "Globex Trading LLC", alt_names: ["Acme Rockets"], id: "sdn3" },
  ],
};

const fac = (name, o) => ({ FacName: name, RegistryID: o.id, FacCity: "TOWN", FacState: "VA", FacSNCFlg: o.snc ? "Y" : "N", FacComplianceStatus: o.status, FacQtrsWithNC: String(o.q || 0),
  FacInspectionCount: "2", FacDateLastInspection: "03/04/2025", FacFormalActionCount: String(o.fa || 0), FacTotalPenalties: o.pen || "$0", FacDateLastPenalty: o.penDate || null });
function fakeEcho(log = []) {
  return async (p) => {
    log.push(p);
    if (p.includes("get_facilities")) return { Results: { QueryID: "77", QueryRows: "4" } };
    if (p.includes("get_qid")) return { Results: { Facilities: [
      fac("ACME DEFENSE SYSTEMS - PLANT 2", { id: "110001", snc: true, status: "Significant Violation", q: 9, fa: 2, pen: "$120,000", penDate: "05/29/2026" }),
      fac("ACME DEFENSE SYSTEMS INC", { id: "110002", status: "No Violation Identified" }),
      fac("ACME DEFENSE SYSTEMS WAREHOUSE", { id: "110003", status: "Violation Identified", q: 1, pen: "$5,000", penDate: "01/02/2019" }),
      // ECHO matched it on another name on the record: not the supplier's facility.
      fac("GLOBEX METALS", { id: "110004", snc: true, status: "Significant Violation" }),
    ] } };
    throw new Error(`unexpected echo ${p}`);
  };
}
function fakeDol(log = []) {
  return async (endpoint, params) => {
    log.push({ endpoint, params });
    if (endpoint === "osha/inspection") return { data: [
      { activity_nr: 1001, estab_name: "ACME DEFENSE SYSTEMS INC", site_city: "TOWN", site_state: "VA", open_date: "2025-03-01", close_case_date: null, insp_type: "B" },
      { activity_nr: 1002, estab_name: "ACME DEFENSE SYSTEMS INC", site_city: "TOWN", site_state: "VA", open_date: "2024-07-15", close_case_date: "2024-12-01", insp_type: "H" },
      { activity_nr: 900, estab_name: "ACME DEFENSE SYSTEMS INC", open_date: "2015-01-01" }, // before the window
      { activity_nr: 1003, estab_name: "ACME DEFENSE SYSTEMSWORLD", open_date: "2025-01-01" }, // not a word-boundary match
    ] };
    if (endpoint === "osha/violation") return { data: [
      { activity_nr: 1001, viol_type: "W", current_penalty: "70000" },
      { activity_nr: 1001, viol_type: "S", current_penalty: "15625.5" },
      { activity_nr: 1002, viol_type: "S", current_penalty: "4000" },
      { activity_nr: 1002, viol_type: "O", current_penalty: "0" },
      { activity_nr: 1002, viol_type: "R", current_penalty: "0", delete_flag: "X" }, // withdrawn: not counted
    ] };
    throw new Error(`unexpected dol ${endpoint}`);
  };
}

const baseDeps = (over = {}) => ({ usa: fakeUsa(), gleif: async () => ({ ok: false, status: 404 }), hubResolve, csl: async () => CSL, echo: fakeEcho(), dol: async () => null, sec: async () => null, secTickers: async () => null, now: NOW, ...over });

test("compliance: exact and partial screening-list matches, single shared words ignored", async () => {
  const { out, entityId } = await R.compliance({ supplier: "acme" }, baseDeps());
  assert.equal(entityId, "acme");
  assert.deepEqual(out.window, { from: "2021-12-08", to: "2026-12-08" }, "five years by default");
  assert.equal(out.sanctions.status, "match");
  assert.deepEqual(out.sanctions.matches.map((m) => [m.id, m.match]), [["el1", "exact"], ["sdn1", "partial"]]);
  assert.equal(out.sanctions.matches[0].country, "CN");
  assert.equal(out.summary.flags[0].severity, "severe");
  assert.match(out.summary.flags[0].text, /Entity List/);
});

test("compliance: EPA facilities named for the supplier only, with violators, penalties and the window", async () => {
  const log = [];
  const { out } = await R.compliance({ supplier: "acme" }, baseDeps({ echo: fakeEcho(log) }));
  assert.match(log[0], /p_fn=ACME%20DEFENSE%20SYSTEMS/);
  const e = out.epa;
  assert.equal(e.status, "ok");
  assert.equal(e.facilities, 3, "Globex is ECHO's match on another name, not the supplier's");
  assert.equal(e.facilities_echo_matched, 4);
  assert.equal(e.significant_violators, 1);
  assert.equal(e.with_violations, 2);
  assert.equal(e.penalties_usd, 125000);
  assert.equal(e.penalized_in_window, 1, "the 2019 penalty is before the window");
  assert.equal(e.latest_penalty, "2026-05-29");
  assert.equal(e.listed[0].registry_id, "110001", "significant violators first");
  assert.equal(e.listed[0].url, "https://echo.epa.gov/detailed-facility-report?fid=110001");
  assert.ok(out.summary.flags.some((f) => f.source === "epa" && f.severity === "warn"));
});

test("compliance: OSHA says not_checked with no DOL key, and counts violations when there is one", async () => {
  const noKey = (await R.compliance({ supplier: "acme" }, baseDeps())).out;
  assert.equal(noKey.osha.status, "not_checked");
  assert.match(noKey.osha.reason, /DOL_API_KEY/);
  assert.equal(noKey.summary.osha, "not_checked");
  assert.ok(!noKey.citations.some((c) => /OSHA/.test(c.source)));

  const log = [];
  const { out } = await R.compliance({ supplier: "acme" }, baseDeps({ dol: fakeDol(log) }));
  const o = out.osha;
  assert.equal(o.status, "ok");
  assert.equal(o.inspections, 2, "one before the window, one not a word match");
  assert.deepEqual([o.violations, o.serious, o.willful, o.repeat], [4, 2, 1, 0]);
  assert.equal(o.current_penalties_usd, 89625.5);
  assert.equal(o.withdrawn_citations, 1);
  assert.equal(o.listed[0].activity_nr, "1001", "willful first");
  assert.deepEqual(JSON.parse(log[0].params.filter_object), { field: "estab_name", operator: "like", value: "%ACME DEFENSE SYSTEMS%" });
  assert.deepEqual(JSON.parse(log[1].params.filter_object).value, ["1001", "1002"]);
  assert.ok(out.summary.flags.some((f) => f.source === "osha" && f.severity === "warn" && f.text === "1 willful OSHA violation(s) in the window"));
});

test("compliance: an unreadable source is reported as such, never as clean", async () => {
  const { out } = await R.compliance({ supplier: "acme" }, baseDeps({ csl: async () => { throw new Error("down"); }, echo: async () => { throw new Error("down"); }, dol: async () => { throw new Error("down"); } }));
  assert.equal(out.sanctions.status, "unavailable");
  assert.equal(out.epa.status, "unavailable");
  assert.equal(out.osha.status, "unavailable");
  assert.deepEqual(out.summary.flags, []);
});

test("compliance: a record set that runs past the time budget answers unavailable, the rest still answer", async () => {
  const never = () => new Promise(() => {});
  const t0 = Date.now();
  const { out } = await R.compliance({ supplier: "acme" }, baseDeps({ csl: never, dol: never, budgetMs: 50 }));
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(out.sanctions.status, "unavailable");
  assert.match(out.sanctions.reason, /Consolidated Screening List took longer than/);
  assert.equal(out.osha.status, "unavailable");
  assert.equal(out.epa.status, "ok");
});

// SEC fixtures: annual frames CYyyyy for flows, CYyyyyQ4I for balances.
const fy = (y, val, accn = `0001-${y}`) => ({ frame: `CY${y}`, end: `${y}-12-31`, val, accn, form: "10-K" });
const bs = (y, val) => ({ frame: `CY${y}Q4I`, end: `${y}-12-31`, val, accn: `0001-${y}`, form: "10-K" });
const usd = (...rows) => ({ units: { USD: rows } });
const FACTS = { facts: { "us-gaap": {
  Revenues: usd(fy(2025, 2.0e9), fy(2024, 2.5e9), fy(2023, 2.4e9), { val: 1, frame: undefined }),
  NetIncomeLoss: usd(fy(2025, -1e8), fy(2024, -2e7), fy(2023, 5e7)),
  OperatingIncomeLoss: usd(fy(2025, 6e7)),
  InterestExpense: usd(fy(2025, 5e7)),
  AssetsCurrent: usd(bs(2025, 8e8)),
  LiabilitiesCurrent: usd(bs(2025, 1e9)),
  Assets: usd(bs(2025, 3e9), bs(2024, 3.2e9)),
  Liabilities: usd(bs(2025, 3.3e9)),
  StockholdersEquity: usd(bs(2025, -3e8)),
} } };
const SUB = { name: "ACME DEFENSE SYSTEMS INC", filings: { recent: {
  form: ["8-K", "NT 10-K", "8-K", "8-K", "10-K"],
  filingDate: ["2026-10-01", "2026-03-31", "2025-05-02", "2020-01-01", "2026-03-30"],
  accessionNumber: ["0001-26-1", "0001-26-2", "0001-25-3", "0001-20-4", "0001-26-5"],
  primaryDocument: ["a.htm", "b.htm", "c.htm", "d.htm", "e.htm"],
  items: ["1.03,9.01", "", "2.02,9.01", "1.03", ""],
} } };
function fakeSec(log = []) {
  return async (url) => {
    log.push(url);
    if (url.includes("companyfacts/CIK0001234567")) return FACTS;
    if (url.includes("submissions/CIK0001234567")) return SUB;
    if (url.startsWith("https://efts.sec.gov/")) return { hits: { hits: [{ _id: "0001234567-26-000005:e.htm", _source: { file_date: "2026-03-30", form: "10-K", period_ending: "2025-12-31" } }] } };
    throw new Error(`unexpected sec ${url}`);
  };
}

test("financial-risk: indicators from annual XBRL frames, distress filings in the window, going-concern mentions", async () => {
  const log = [];
  const { out } = await R.financialRisk({ supplier: "acme" }, baseDeps({ sec: fakeSec(log), secTickers: async () => ({}) }));
  assert.deepEqual(out.window, { from: "2023-12-09", to: "2026-12-08" }, "three years by default");
  assert.equal(out.sec_filer.status, "ok");
  assert.equal(out.sec_filer.cik, "0001234567");
  assert.equal(out.sec_filer.matched_on, "registry");
  const i = out.indicators;
  assert.equal(i.fiscal_year, 2025);
  assert.equal(i.revenue_change, -0.2);
  assert.equal(i.net_margin, -0.05);
  assert.equal(i.current_ratio, 0.8);
  assert.equal(i.liabilities_to_assets, 1.1);
  assert.equal(i.interest_coverage, 1.2);
  assert.deepEqual(i.loss_years, [2025, 2024]);
  assert.deepEqual(out.filing_events.map((e) => [e.date, e.form, e.item || null]), [["2026-10-01", "8-K", "1.03"], ["2026-03-31", "NT 10-K", null]], "2.02 is not distress; the 2020 filing is before the window");
  assert.equal(out.filing_events[0].url, "https://www.sec.gov/Archives/edgar/data/1234567/0001261/a.htm");
  assert.equal(out.going_concern_mentions.length, 1);
  assert.match(log.find((u) => u.startsWith("https://efts")), /ciks=0001234567.*startdt=2023-12-09&enddt=2026-12-08/);
  assert.equal(out.summary.highest_severity, "severe");
  assert.equal(out.summary.flags[0].source, "sec");
  assert.match(out.summary.flags[0].text, /bankruptcy/);
  const texts = out.summary.flags.map((f) => f.text).join(" | ");
  for (const re of [/current ratio 0\.8/, /negative stockholders/, /covers interest 1\.2x/, /losses in 2 of the last 3 years/, /revenue down 20%/, /going concern/, /75% of FY2025 revenue/]) assert.match(texts, re);
  assert.equal(out.federal_dependence.share_of_revenue, 0.75);
});

test("financial-risk: an item 3.01 filing is read, so a voluntary exchange transfer is not a delisting warning", async () => {
  const H = "Item&#8201;3.01. Notice of Delisting or Failure to Satisfy a Continued Listing Rule or Standard; Transfer of Listing. ";
  assert.equal(R.listingKind(`${H}The Company intends to have its shares voluntarily delisted from the NYSE and to voluntarily transfer the listing to Nasdaq.`), "transfer");
  assert.equal(R.listingKind(`${H}The Company received a letter from Nasdaq stating it was not in compliance with the minimum bid price rule.`), "deficiency");
  const sub = { ...SUB, filings: { recent: { form: ["8-K", "8-K", "8-K"], filingDate: ["2026-02-20", "2025-06-01", "2025-01-10"], accessionNumber: ["0001-26-7", "0001-25-8", "0001-25-9"], primaryDocument: ["t.htm", "d.htm", "u.htm"], items: ["3.01,9.01", "3.01", "3.01"] } } };
  const sec = async (url) => (url.includes("submissions/") ? sub : fakeSec()(url));
  const texts = { "t.htm": `${H}voluntarily transfer the listing of its common stock to Nasdaq`, "d.htm": `${H}failed to satisfy the continued listing standard` };
  const secText = async (url) => { const f = url.split("/").pop(); if (!texts[f]) throw new Error("sec 503"); return texts[f]; };
  const { out } = await R.financialRisk({ supplier: "acme" }, baseDeps({ sec, secText, secTickers: async () => ({}) }));
  assert.deepEqual(out.filing_events.map((e) => [e.date, e.severity]), [["2026-02-20", "info"], ["2025-06-01", "warn"], ["2025-01-10", "warn"]]);
  assert.match(out.filing_events[0].label, /voluntary transfer/);
  assert.match(out.filing_events[1].label, /delisting notice/);
  assert.match(out.filing_events[2].label, /filing not read/);
});

test("financial-risk: no SEC contact means not_checked; a company SEC does not know is not_a_filer", async () => {
  const a = (await R.financialRisk({ supplier: "acme" }, baseDeps())).out;
  assert.equal(a.sec_filer.status, "not_checked");
  assert.match(a.sec_filer.reason, /PMIC_SEC_USER_AGENT/);
  assert.equal(a.indicators, null);
  assert.equal(a.federal_dependence.obligations_12m_usd, 1.5e9);
  assert.equal(a.federal_dependence.share_of_revenue, null);
  assert.equal(a.summary.highest_severity, "none");

  const noReg = async () => null;
  const tickers = async () => ({ 0: { cik_str: 999, ticker: "GLBX", title: "Globex Corp" } });
  const b = (await R.financialRisk({ supplier: "Acme Defense Systems" }, baseDeps({ hubResolve: noReg, sec: fakeSec(), secTickers: tickers }))).out;
  assert.equal(b.sec_filer.status, "not_a_filer");

  // An exact name in SEC's ticker file is enough when the registry does not know the company.
  const named = async () => ({ 0: { cik_str: 1234567, ticker: "ACME", title: "Acme Defense Systems, Inc." } });
  const c = (await R.financialRisk({ supplier: "Acme Defense Systems" }, baseDeps({ hubResolve: noReg, sec: fakeSec(), secTickers: named }))).out;
  assert.equal(c.sec_filer.status, "ok");
  assert.equal(c.sec_filer.matched_on, "sec_name");
  assert.equal(c.sec_filer.ticker, "ACME");
});

test("dates in the sources' formats", () => {
  assert.equal(R.isoDate("05/29/2026"), "2026-05-29");
  assert.equal(R.isoDate("1/2/2019"), "2019-01-02");
  assert.equal(R.isoDate("2025-03-01T00:00:00"), "2025-03-01");
  assert.equal(R.isoDate(""), null);
});
