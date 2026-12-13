// Supplier Intelligence, Batch 3.2 (plan R1 with R5 data): compliance and financial risk from public records.
//
//   POST /v1/supplier/compliance     {supplier, from?, to?}
//   POST /v1/supplier/financial-risk {supplier, from?, to?}
//
// `supplier` resolves exactly as in lib/supplier.js (UEI, registry id, LEI, CIK, ticker or exact name).
// Sources, all free and public:
//   Consolidated Screening List (trade.gov download, no key): 11 U.S. export and sanctions lists, among them
//     OFAC SDN and non-SDN lists, the BIS Entity, Denied Persons, Unverified and Military End User lists, and
//     State's ITAR debarred and nonproliferation lists. Read once a day by the server; names matched here.
//   EPA ECHO facility search (no key): facilities whose name contains the supplier's name, with compliance
//     status, significant-violator flag, inspections, formal actions and penalties.
//   U.S. Department of Labor API, OSHA inspections and violations: needs a free key (DOL_API_KEY). Without it,
//     the OSHA section says so and nothing else changes.
//   SEC EDGAR (needs a User-Agent with a contact, per SEC fair access): XBRL company facts, the filing index
//     (8-K items, late-filing notices) and full-text search for going-concern language. Only for SEC filers.
//   USAspending.gov: federal obligations, to measure how much of revenue is federal.
// Never covered here: SAM.gov exclusions (needs a SAM key), PACER bankruptcy dockets (paid; plan Batch 6.2),
// state enforcement, credit ratings. No composite score: that is /supplier/score (Batch 3.3).
//
// No network code here. Callers pass, besides lib/supplier.js's usa, gleif and hubResolve:
//   csl() -> { results, loaded_at, sources } or throws; echo(path) -> parsed JSON;
//   dol(endpoint, params) -> parsed JSON, or null when no key is configured;
//   secText(url) -> the text of an SEC filing page, or null when no User-Agent is configured;
//   sec(url) -> parsed JSON, or null when no contact is configured; secTickers() -> company_tickers.json or null.
"use strict";

const crypto = require("crypto");
const S = require("./supplier");

const DAY = 86400000;
const ECHO_WEB = "https://echo.epa.gov/detailed-facility-report?fid=";
const OSHA_WEB = "https://www.osha.gov/ords/imis/establishment.inspection_detail?id=";
const EDGAR_WEB = "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=";
const CSL_WEB = "https://www.trade.gov/consolidated-screening-list";
const OSHA_MAX = 500; // inspections read per supplier
const VIOL_BATCH = 100; // activity numbers per violation query

const sha256 = (x) => crypto.createHash("sha256").update(typeof x === "string" ? x : JSON.stringify(x)).digest("hex");
const day = (t) => new Date(t).toISOString().slice(0, 10);
const round = (x, d = 2) => (typeof x === "number" && Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null);
const money = (s) => {
  if (typeof s === "number") return s;
  const n = Number(String(s || "").replace(/[$,\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
};
// MM/DD/YYYY, YYYY-MM-DD or YYYY-MM-DDThh:mm -> YYYY-MM-DD, else null.
function isoDate(s) {
  if (!s) return null;
  const t = String(s).trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(t);
  if (m) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  return null;
}
const inWindow = (d, w) => !!d && d >= w.from && d <= w.to;
// ECHO statuses: "Significant Violation", "Violation Identified", "No Violation Identified", "Inactive", "Unknown".
const violating = (s) => !!s && /violation/i.test(s) && !/^no /i.test(s.trim());

// The names the supplier goes by in federal records: the answered record's, the registry's, and the parent's.
function namesOf(r) {
  return [...new Set([r.rec.name, ...(r.names || []), r.registry && r.registry.name].filter(Boolean))];
}
// The search key for name-contains sources: the longest suffix-free name key, at least two characters.
const searchKey = (names) => names.map(S.nameKey).filter((k) => k.length >= 2).sort((a, b) => b.length - a.length)[0] || null;
// Word-boundary containment of one name key in another.
const containsKey = (hay, key) => !!key && ` ${hay} `.includes(` ${key} `);

// ---- sanctions and export screening ----------------------------------------------------------------------------

// Exact: a listed name or alias has the same name key as one of the supplier's names. Partial: one contains the
// other on word boundaries and the shorter has at least two words (so "Martin" alone never matches).
function screen(names, csl) {
  const keys = names.map(S.nameKey).filter((k) => k.length >= 2);
  const out = [];
  for (const e of csl.results || []) {
    const listed = [e.name, ...(e.alt_names || [])].filter(Boolean);
    let best = null;
    for (const n of listed) {
      const lk = S.nameKey(n);
      if (lk.length < 2) continue;
      for (const k of keys) {
        if (lk === k) best = { match: "exact", matched_name: n };
        else if (!best) {
          const [short, long] = lk.length < k.length ? [lk, k] : [k, lk];
          if (short.split(" ").length >= 2 && containsKey(long, short)) best = { match: "partial", matched_name: n };
        }
        if (best && best.match === "exact") break;
      }
      if (best && best.match === "exact") break;
    }
    if (best) {
      out.push({
        ...best, list: e.source, listed_name: e.name, programs: e.programs || [], start_date: e.start_date || null,
        country: (e.addresses && e.addresses[0] && e.addresses[0].country) || e.country || null,
        federal_register_notice: e.federal_register_notice || null, source_list_url: e.source_list_url || null, id: e.id,
      });
    }
  }
  return out.sort((a, b) => (a.match === b.match ? 0 : a.match === "exact" ? -1 : 1)).slice(0, 25);
}

async function sanctions(names, deps) {
  let csl;
  try {
    csl = await deps.csl();
  } catch (e) {
    return { status: "unavailable", reason: "the Consolidated Screening List could not be read; try again shortly" };
  }
  const matches = screen(names, csl);
  return {
    status: matches.some((m) => m.match === "exact") ? "match" : matches.length ? "possible_match" : "no_match",
    names_screened: names,
    lists: csl.sources || [...new Set((csl.results || []).map((e) => e.source))],
    entries_screened: (csl.results || []).length,
    list_read_at: csl.loaded_at || null,
    matches,
    note: "Name screening only: a match needs review against addresses and identifiers before any action, and no match is not a clearance.",
  };
}

// ---- EPA ECHO ----------------------------------------------------------------------------------------------------

function facilityOf(f) {
  return {
    name: f.FacName, registry_id: f.RegistryID, city: f.FacCity || null, state: f.FacState || null,
    compliance_status: f.FacComplianceStatus || null, significant_violator: f.FacSNCFlg === "Y",
    quarters_with_violations: Number(f.FacQtrsWithNC) || 0, inspections: Number(f.FacInspectionCount) || 0,
    last_inspection: isoDate(f.FacDateLastInspection), formal_actions: Number(f.FacFormalActionCount) || 0,
    penalties_usd: money(f.FacTotalPenalties), last_penalty: isoDate(f.FacDateLastPenalty), url: `${ECHO_WEB}${f.RegistryID}`,
  };
}

async function epa(key, w, deps) {
  if (!key) return { status: "not_checked", reason: "no usable name to search" };
  try {
    const q = await deps.echo(`/echo_rest_services.get_facilities?output=JSON&responseset=1000&p_fn=${encodeURIComponent(key.toUpperCase())}`);
    const res = (q && q.Results) || {};
    if (res.Error || !res.QueryID) return { status: "unavailable", reason: "EPA ECHO did not answer the search" };
    const total = Number(res.QueryRows) || 0;
    const all = [];
    for (let page = 1; (page - 1) * 1000 < total && page <= 3; page++) {
      const p = await deps.echo(`/echo_rest_services.get_qid?output=JSON&qid=${encodeURIComponent(res.QueryID)}&pageno=${page}`);
      const list = p && p.Results && p.Results.Facilities;
      if (!Array.isArray(list)) return { status: "unavailable", reason: "EPA ECHO did not return the facility list" };
      all.push(...list);
    }
    // ECHO also matches other names on a facility record (operators, former owners): keep facilities named for the supplier.
    const mine = all.filter((f) => containsKey(S.nameKey(f.FacName || ""), key)).map(facilityOf);
    const rank = (f) => (f.significant_violator ? 0 : violating(f.compliance_status) ? 1 : f.penalties_usd > 0 ? 2 : 3);
    mine.sort((a, b) => rank(a) - rank(b) || b.penalties_usd - a.penalties_usd || b.quarters_with_violations - a.quarters_with_violations);
    const withViolations = mine.filter((f) => violating(f.compliance_status));
    return {
      status: "ok",
      searched_name: key.toUpperCase(),
      facilities: mine.length,
      facilities_echo_matched: total,
      active: mine.filter((f) => f.compliance_status && !/inactive/i.test(f.compliance_status)).length,
      significant_violators: mine.filter((f) => f.significant_violator).length,
      with_violations: withViolations.length,
      formal_actions: mine.reduce((s, f) => s + f.formal_actions, 0),
      penalties_usd: round(mine.reduce((s, f) => s + f.penalties_usd, 0)),
      penalized_in_window: mine.filter((f) => inWindow(f.last_penalty, w)).length,
      latest_penalty: mine.map((f) => f.last_penalty).filter(Boolean).sort().pop() || null,
      listed: mine.slice(0, 15),
      note: "Facilities whose EPA name contains the supplier's name; sites run under another name (a subsidiary's) are not included. Status, violations and penalties are ECHO's, across Clean Air, Clean Water, RCRA and drinking-water programs.",
    };
  } catch (e) {
    return { status: "unavailable", reason: e && e.status === 429 ? "EPA ECHO is limiting requests; try again in a few minutes" : "EPA ECHO did not answer; try again shortly" };
  }
}

// ---- OSHA (U.S. Department of Labor API) -------------------------------------------------------------------------

const VIOL_TYPE = { S: "serious", W: "willful", R: "repeat", O: "other", U: "unclassified" };

async function osha(key, w, deps) {
  if (!key) return { status: "not_checked", reason: "no usable name to search" };
  let insp;
  try {
    insp = await deps.dol("osha/inspection", {
      filter_object: JSON.stringify({ field: "estab_name", operator: "like", value: `%${key.toUpperCase()}%` }),
      sort: "desc", sort_by: "open_date", limit: String(OSHA_MAX),
    });
  } catch (e) {
    return { status: "unavailable", reason: e && e.status ? `the Department of Labor API answered with an error (HTTP ${e.status}); try again later` : "the Department of Labor API did not answer; try again shortly" };
  }
  if (insp === null) return { status: "not_checked", reason: "OSHA records come from the U.S. Department of Labor API, which needs a free key (DOL_API_KEY); none is configured on this server." };
  const rows = (Array.isArray(insp && insp.data) ? insp.data : []).filter((x) => containsKey(S.nameKey(x.estab_name || ""), key));
  const inspections = rows.map((x) => ({
    activity_nr: String(x.activity_nr), establishment: x.estab_name, city: x.site_city || null, state: x.site_state || null,
    opened: isoDate(x.open_date), closed: isoDate(x.close_case_date), type: x.insp_type || null, url: `${OSHA_WEB}${x.activity_nr}`,
  })).filter((x) => inWindow(x.opened, w));
  const ids = inspections.map((x) => x.activity_nr);
  const viols = [];
  try {
    for (let i = 0; i < ids.length; i += VIOL_BATCH) {
      const v = await deps.dol("osha/violation", { filter_object: JSON.stringify({ field: "activity_nr", operator: "in", value: ids.slice(i, i + VIOL_BATCH) }), limit: "10000" });
      viols.push(...(Array.isArray(v && v.data) ? v.data : []));
    }
  } catch (e) {
    return { status: "partial", reason: "violations could not be read", inspections: inspections.length, listed: inspections.slice(0, 15) };
  }
  const byInsp = new Map();
  let deleted = 0;
  for (const v of viols) {
    if (v.delete_flag) { deleted += 1; continue; } // citations OSHA withdrew (delete_flag "X") are not violations
    const k = String(v.activity_nr);
    const g = byInsp.get(k) || { violations: 0, serious: 0, willful: 0, repeat: 0, penalty_usd: 0 };
    g.violations += 1;
    const t = VIOL_TYPE[v.viol_type] || "other";
    if (g[t] !== undefined) g[t] += 1;
    g.penalty_usd += money(v.current_penalty);
    byInsp.set(k, g);
  }
  const listed = inspections.map((x) => ({ ...x, ...(byInsp.get(x.activity_nr) || { violations: 0, serious: 0, willful: 0, repeat: 0, penalty_usd: 0 }) }))
    .sort((a, b) => b.willful - a.willful || b.repeat - a.repeat || b.penalty_usd - a.penalty_usd || (b.opened || "").localeCompare(a.opened || ""));
  const sum = (f) => listed.reduce((s, x) => s + x[f], 0);
  return {
    status: "ok",
    searched_name: key.toUpperCase(),
    inspections: listed.length,
    with_violations: listed.filter((x) => x.violations > 0).length,
    violations: sum("violations"), serious: sum("serious"), willful: sum("willful"), repeat: sum("repeat"),
    current_penalties_usd: round(sum("penalty_usd")),
    ...(deleted ? { withdrawn_citations: deleted } : {}),
    ...(rows.length >= OSHA_MAX ? { note_limit: `the newest ${OSHA_MAX} inspections were read` } : {}),
    listed: listed.slice(0, 15),
    note: "Inspections opened in the window at establishments whose name contains the supplier's name. Penalties are current (after settlement or contest), not initial; withdrawn citations are left out.",
  };
}

// ---- compliance ----------------------------------------------------------------------------------------------------

// Resolve to the record set, or to "unavailable" once the budget runs out (the read keeps going and fills the cache,
// so the next call is usually fast).
function within(promise, ms, what) {
  let t;
  const late = new Promise((resolve) => {
    t = setTimeout(() => resolve({ status: "unavailable", reason: `${what} took longer than ${Math.round(ms / 1000)} s; try again shortly (the next answer is usually faster)` }), ms);
    if (t.unref) t.unref();
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(t));
}

async function compliance(body, deps) {
  const w = S.windowOf(body, deps.now, 1826); // five years by default
  const r = await S.resolve(body.supplier, deps);
  const names = namesOf(r);
  const key = searchKey(names);
  // Each record set gets a time budget so one slow upstream (the screening list still loading after a restart, a slow
  // Department of Labor API) answers "unavailable" instead of running the whole relay past its 30 s deadline.
  const budget = Number(deps.budgetMs || process.env.SUPPLIER_BUDGET_MS || 22000);
  const [sx, ex, ox] = await Promise.all([
    within(sanctions(names, deps), budget, "the Consolidated Screening List"),
    within(epa(key, w, deps), budget, "EPA ECHO"),
    within(osha(key, w, deps), budget, "the Department of Labor API"),
  ]);

  const flags = [];
  if (sx.status === "match") flags.push({ severity: "severe", source: "sanctions", text: `exact name match on ${[...new Set(sx.matches.filter((m) => m.match === "exact").map((m) => m.list))].join("; ")}` });
  else if (sx.status === "possible_match") flags.push({ severity: "watch", source: "sanctions", text: `${sx.matches.length} partial name match(es) to review` });
  if (ex.status === "ok") {
    if (ex.significant_violators) flags.push({ severity: "warn", source: "epa", text: `${ex.significant_violators} facility(ies) flagged as significant violators` });
    if (ex.with_violations) flags.push({ severity: "watch", source: "epa", text: `${ex.with_violations} facility(ies) with a current violation` });
    if (ex.penalized_in_window) flags.push({ severity: "watch", source: "epa", text: `${ex.penalized_in_window} facility(ies) penalized in the window` });
  }
  if (ox.status === "ok") {
    if (ox.willful || ox.repeat) flags.push({ severity: "warn", source: "osha", text: `${[ox.willful ? `${ox.willful} willful` : "", ox.repeat ? `${ox.repeat} repeat` : ""].filter(Boolean).join(" and ")} OSHA violation(s) in the window` });
    else if (ox.serious) flags.push({ severity: "watch", source: "osha", text: `${ox.serious} serious OSHA violation(s) in the window` });
  }
  const out = {
    supplier: { name: r.rec.name, uei: r.rec.uei, record_level: S.LEVEL[r.rec.level] || r.rec.level },
    window: w,
    summary: {
      sanctions: sx.status,
      epa: ex.status === "ok" ? { facilities: ex.facilities, significant_violators: ex.significant_violators, with_violations: ex.with_violations, penalties_usd: ex.penalties_usd } : ex.status,
      osha: ox.status === "ok" ? { inspections: ox.inspections, violations: ox.violations, willful: ox.willful, repeat: ox.repeat, current_penalties_usd: ox.current_penalties_usd } : ox.status,
      flags,
    },
    sanctions: sx,
    epa: ex,
    osha: ox,
    not_covered: [
      "SAM.gov exclusions (debarment and suspension): need a SAM.gov key.",
      "Court records (PACER): paid; bankruptcy filings by SEC filers are in /v1/supplier/financial-risk.",
      "State and local enforcement, and sites run under another company name.",
    ],
    notes: ["Public records matched by name; not a legal, credit or compliance opinion. Flags say what the records show, for a person to review."],
    resolution: r.resolution,
    citations: [
      { source: "Consolidated Screening List (trade.gov)", url: CSL_WEB },
      { source: "EPA ECHO facility search", url: "https://echo.epa.gov/facilities/facility-search" },
      ...(ox.status === "ok" ? [{ source: "OSHA inspection data (U.S. Department of Labor)", url: "https://www.osha.gov/ords/imis/establishment.html" }] : []),
    ],
    as_of: day(deps.now),
  };
  out.evidence_hash = sha256({ w, sanctions: sx.matches || sx.status, list_read_at: sx.list_read_at, epa: ex.listed || ex.status, osha: ox.listed || ox.status });
  return { out, entityId: r.registry ? r.registry.entity_id : null };
}

// ---- financial risk ------------------------------------------------------------------------------------------------

const pad10 = (cik) => String(Number(cik)).padStart(10, "0");

// The SEC CIK: the registry's, else an exact name-key match in SEC's ticker file (one company only).
async function cikFor(r, deps) {
  if (r.registry && r.registry.cik) return { cik: pad10(r.registry.cik), matched_on: "registry" };
  const t = await deps.secTickers();
  if (!t) return null;
  const keys = new Set(namesOf(r).map(S.nameKey));
  const hits = new Map();
  for (const x of Object.values(t)) if (keys.has(S.nameKey(x.title))) hits.set(x.cik_str, x);
  if (hits.size !== 1) return null;
  const x = [...hits.values()][0];
  return { cik: pad10(x.cik_str), matched_on: "sec_name", ticker: x.ticker };
}

// Annual values from XBRL company facts: duration facts framed CYyyyy, balance-sheet facts framed CYyyyyQ4I.
const DURATION = {
  revenue: ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "SalesRevenueNet", "RevenueFromContractWithCustomerIncludingAssessedTax"],
  net_income: ["NetIncomeLoss", "ProfitLoss"],
  operating_income: ["OperatingIncomeLoss"],
  interest_expense: ["InterestExpense", "InterestExpenseNonoperating", "InterestExpenseDebt"],
  operating_cash_flow: ["NetCashProvidedByUsedInOperatingActivities"],
};
const INSTANT = {
  assets: ["Assets"], liabilities: ["Liabilities"], current_assets: ["AssetsCurrent"], current_liabilities: ["LiabilitiesCurrent"],
  cash: ["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents"],
  equity: ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"],
  long_term_debt: ["LongTermDebtNoncurrent", "LongTermDebt"],
};
function annual(facts) {
  const gaap = (facts && facts.facts && facts.facts["us-gaap"]) || {};
  const years = new Map();
  const put = (y, k, f, c) => {
    const row = years.get(y) || { fiscal_year: y };
    if (row[k] === undefined) row[k] = { val: f.val, end: f.end, accn: f.accn, form: f.form, concept: c };
    years.set(y, row);
  };
  const scan = (defs, re) => {
    for (const [k, concepts] of Object.entries(defs)) {
      for (const c of concepts) {
        const rows = gaap[c] && gaap[c].units && gaap[c].units.USD;
        if (!Array.isArray(rows)) continue;
        for (const f of rows) {
          const m = f.frame && re.exec(f.frame);
          if (m && typeof f.val === "number") put(Number(m[1]), k, f, c);
        }
      }
    }
  };
  scan(DURATION, /^CY(\d{4})$/);
  scan(INSTANT, /^CY(\d{4})Q4I$/);
  return [...years.values()].filter((y) => y.revenue || y.assets).sort((a, b) => b.fiscal_year - a.fiscal_year).slice(0, 4);
}

const v = (row, k) => (row && row[k] ? row[k].val : null);
const ratio = (a, b) => (typeof a === "number" && typeof b === "number" && b !== 0 ? a / b : null);

function indicatorsOf(rows) {
  const [cur, prev] = rows;
  if (!cur) return null;
  return {
    fiscal_year: cur.fiscal_year,
    revenue_usd: v(cur, "revenue"),
    revenue_change: round(ratio(v(cur, "revenue") - v(prev, "revenue"), v(prev, "revenue")), 3),
    net_income_usd: v(cur, "net_income"),
    net_margin: round(ratio(v(cur, "net_income"), v(cur, "revenue")), 3),
    operating_margin: round(ratio(v(cur, "operating_income"), v(cur, "revenue")), 3),
    current_ratio: round(ratio(v(cur, "current_assets"), v(cur, "current_liabilities")), 2),
    liabilities_to_assets: round(ratio(v(cur, "liabilities"), v(cur, "assets")), 3),
    stockholders_equity_usd: v(cur, "equity"),
    interest_coverage: round(ratio(v(cur, "operating_income"), v(cur, "interest_expense")), 2),
    cash_usd: v(cur, "cash"),
    operating_cash_flow_usd: v(cur, "operating_cash_flow"),
    loss_years: rows.filter((y) => typeof v(y, "net_income") === "number" && v(y, "net_income") < 0).map((y) => y.fiscal_year),
  };
}

// 8-K items and forms that mark distress, from SEC's filing index.
const ITEMS = {
  "1.03": { severity: "severe", label: "bankruptcy or receivership" },
  "2.04": { severity: "warn", label: "triggering event accelerating a financial obligation" },
  "2.06": { severity: "watch", label: "material impairment" },
  "3.01": { severity: "warn", label: "delisting notice or failure to meet a listing rule" },
  "4.01": { severity: "watch", label: "change of auditor" },
  "4.02": { severity: "warn", label: "non-reliance on previously issued financial statements" },
};
const LATE = { "NT 10-K": "late annual report notice", "NT 10-Q": "late quarterly report notice" };

function filingEvents(sub, cik, w) {
  const r = (sub && sub.filings && sub.filings.recent) || {};
  const out = [];
  const n = Array.isArray(r.form) ? r.form.length : 0;
  for (let i = 0; i < n; i++) {
    const date = r.filingDate[i];
    if (!inWindow(date, w)) continue;
    const url = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${String(r.accessionNumber[i]).replace(/-/g, "")}/${r.primaryDocument[i] || ""}`;
    if (LATE[r.form[i]]) out.push({ date, form: r.form[i], severity: "watch", label: LATE[r.form[i]], url });
    if (/^8-K/.test(r.form[i]) && r.items && r.items[i]) {
      for (const it of String(r.items[i]).split(",").map((s) => s.trim())) {
        if (ITEMS[it]) out.push({ date, form: r.form[i], item: it, severity: ITEMS[it].severity, label: ITEMS[it].label, url });
      }
    }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

// Item 3.01 covers both a delisting warning and a voluntary move to another exchange (SAIC, NYSE to Nasdaq, 2024):
// read the filing before warning. A filing that cannot be read keeps the warning and says so.
const TRANSFER = /transfer(?:ring)?\s+(?:of\s+)?(?:the\s+|its\s+)?listing|voluntar(?:y|ily)\s+(?:delist|transfer)/i;
const DEFICIENT = /fail(?:ed|s|ure)?\s+to\s+(?:satisfy|meet|comply)|not\s+in\s+compliance|non-?compliance|deficien|below\s+the\s+(?:minimum|continued)/i;
function listingKind(text) {
  const t = String(text || "").replace(/<[^>]+>/g, " ").replace(/&#?\w+;/g, " ").replace(/\s+/g, " ");
  const i = t.search(/item\s*3\.01/i);
  // The item's own heading names both cases ("Notice of Delisting or Failure to Satisfy ...; Transfer of Listing"): drop it.
  const part = (i >= 0 ? t.slice(i, i + 4000) : t).replace(/notice\s+of\s+delisting\s+or\s+failure\s+to\s+satisfy\s+a\s+continued\s+listing\s+rule\s+or\s+standard;?\s*(?:transfer\s+of\s+listing)?/gi, " ");
  if (TRANSFER.test(part) && !DEFICIENT.test(part)) return "transfer";
  if (DEFICIENT.test(part)) return "deficiency";
  return "unknown";
}
async function refineListing(events, deps) {
  const todo = events.filter((e) => e.item === "3.01").slice(0, 5);
  for (const e of todo) {
    let text = null;
    try { text = deps.secText ? await deps.secText(e.url) : null; } catch (err) { text = null; }
    const kind = text ? listingKind(text) : "unread";
    if (kind === "transfer") Object.assign(e, { severity: "info", label: "voluntary transfer of listing to another exchange" });
    else if (kind === "deficiency") e.label = "delisting notice or failure to meet a listing rule";
    else e.label = `listing notice (delisting warning or transfer of listing${kind === "unread" ? "; filing not read" : "; read the filing"})`;
  }
  return events;
}

async function goingConcern(cik, w, deps) {
  const q = encodeURIComponent('"substantial doubt" "going concern"');
  const res = await deps.sec(`https://efts.sec.gov/LATEST/search-index?q=${q}&ciks=${cik}&forms=10-K,10-Q&dateRange=custom&startdt=${w.from}&enddt=${w.to}`);
  const hits = (res && res.hits && res.hits.hits) || [];
  return hits.slice(0, 10).map((h) => {
    const s = h._source || {};
    const [accn, file] = String(h._id || "").split(":");
    return { date: s.file_date || null, form: s.form || s.root_forms?.[0] || null, period: s.period_ending || null, url: accn ? `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accn.replace(/-/g, "")}/${file || ""}` : null };
  });
}

async function financialRisk(body, deps) {
  const w = S.windowOf(body, deps.now, 1095); // three years by default
  const r = await S.resolve(body.supplier, deps);
  const prof = await deps.usa("GET", `/api/v2/recipient/${r.rec.id}/?year=latest`);
  const federal12m = prof.total_transaction_amount ?? null;

  const base = {
    supplier: { name: r.rec.name, uei: r.rec.uei, record_level: S.LEVEL[r.rec.level] || r.rec.level },
    window: w,
  };
  const flags = [];
  let sec = { status: "not_checked", reason: "" };
  let ind = null;
  let years = [];
  let events = [];
  let gc = [];
  const configured = await deps.secTickers().then((t) => t !== null).catch(() => true);
  const c = configured ? await cikFor(r, deps).catch(() => null) : null;
  if (!configured) sec = { status: "not_checked", reason: "SEC EDGAR needs a contact User-Agent (PMIC_SEC_USER_AGENT); none is configured on this server." };
  else if (!c) sec = { status: "not_a_filer", reason: "no SEC registrant matches this supplier (by registry CIK or exact name), so no public financial statements; private companies and subsidiaries are covered only by the federal figures." };
  else {
    try {
      const [facts, sub] = await Promise.all([deps.sec(`https://data.sec.gov/api/xbrl/companyfacts/CIK${c.cik}.json`), deps.sec(`https://data.sec.gov/submissions/CIK${c.cik}.json`)]);
      years = annual(facts);
      ind = indicatorsOf(years);
      events = await refineListing(filingEvents(sub, c.cik, w), deps);
      gc = await goingConcern(c.cik, w, deps).catch(() => null);
      sec = { status: "ok", cik: c.cik, matched_on: c.matched_on, filer_name: (sub && sub.name) || null, ...(c.ticker ? { ticker: c.ticker } : {}), url: `${EDGAR_WEB}${c.cik}` };
    } catch (e) {
      sec = { status: "unavailable", cik: c.cik, reason: "SEC EDGAR did not answer; try again shortly" };
    }
  }

  if (ind) {
    if (ind.current_ratio !== null && ind.current_ratio < 1) flags.push({ severity: "watch", source: "sec", text: `current ratio ${ind.current_ratio} (below 1) in FY${ind.fiscal_year}` });
    if (typeof ind.stockholders_equity_usd === "number" && ind.stockholders_equity_usd < 0) flags.push({ severity: "watch", source: "sec", text: `negative stockholders' equity in FY${ind.fiscal_year}` });
    if (ind.interest_coverage !== null && ind.interest_coverage < 1.5) flags.push({ severity: "warn", source: "sec", text: `operating income covers interest ${ind.interest_coverage}x in FY${ind.fiscal_year}` });
    if (ind.loss_years.includes(ind.fiscal_year)) flags.push({ severity: ind.loss_years.length >= 2 ? "warn" : "watch", source: "sec", text: `net loss in FY${ind.fiscal_year}${ind.loss_years.length >= 2 ? ` (losses in ${ind.loss_years.length} of the last ${years.length} years)` : ""}` });
    if (ind.revenue_change !== null && ind.revenue_change <= -0.15) flags.push({ severity: "watch", source: "sec", text: `revenue down ${Math.round(-ind.revenue_change * 100)}% in FY${ind.fiscal_year}` });
  }
  for (const e of events) flags.push({ severity: e.severity, source: "sec", text: `${e.date}: ${e.form}${e.item ? ` item ${e.item}` : ""}, ${e.label}`, url: e.url });
  if (gc && gc.length) flags.push({ severity: "warn", source: "sec", text: `${gc.length} periodic report(s) in the window mention substantial doubt about going concern; read them to see whether it is the company's own` });

  const share = ind && ind.revenue_usd && typeof federal12m === "number" ? round(federal12m / ind.revenue_usd, 3) : null;
  if (share !== null && share >= 0.5) flags.push({ severity: "info", source: "usaspending", text: `federal obligations over the latest 12 months equal ${Math.round(share * 100)}% of FY${ind.fiscal_year} revenue` });

  const order = { severe: 0, warn: 1, watch: 2, info: 3 };
  flags.sort((a, b) => order[a.severity] - order[b.severity]);
  const out = {
    ...base,
    summary: { highest_severity: flags.length ? flags[0].severity : "none", flags },
    sec_filer: sec,
    indicators: ind,
    annual: years.map((y) => Object.fromEntries(Object.entries(y).map(([k, x]) => [k, x && typeof x === "object" ? x.val : x]))),
    filing_events: events,
    going_concern_mentions: gc,
    federal_dependence: {
      obligations_12m_usd: federal12m,
      share_of_revenue: share,
      note: share === null ? "needs SEC revenue" : "Federal obligations (latest 12 months, all award types) over the latest fiscal year's revenue; obligations are not revenue recognised, so read it as an order of magnitude.",
    },
    not_covered: [
      "Bankruptcy and litigation dockets (PACER): paid; plan Batch 6.2. 8-K item 1.03 covers SEC filers' own bankruptcy filings.",
      "Credit ratings, payment behaviour and private-company financials: not public.",
    ],
    notes: ["Indicators are computed from the company's own XBRL filings (annual frames chosen by SEC). Flags state what the filings show; they are not a credit opinion."],
    resolution: r.resolution,
    citations: [
      { source: "USAspending.gov recipient profile", url: `${S.USA_WEB}/recipient/${r.rec.id}/latest` },
      ...(sec.status === "ok" ? [{ source: "SEC EDGAR filings", url: sec.url }] : []),
    ],
    as_of: day(deps.now),
  };
  out.evidence_hash = sha256({ w, sec: sec.cik || sec.status, years: out.annual, events, gc, federal12m });
  return { out, entityId: r.registry ? r.registry.entity_id : null };
}

module.exports = { compliance, financialRisk, screen, annual, indicatorsOf, filingEvents, isoDate, listingKind };
