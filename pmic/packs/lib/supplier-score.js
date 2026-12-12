// POST /v1/supplier/score (plan Batch 3.3, R1 + R17): one supplier risk score built from the compliance and
// financial-risk answers, with an evidence packet (the shared `verified` block, pocket-agentic-envelope/3) in which
// every flag is a finding that cites the public records behind it.
//
// The score reuses the flags those two routes already raise, so every point taken off has a line a person can read:
//   start at 100; each flag takes off by severity (severe 40, warn 15, watch 5, info 0);
//   compliance (screening, EPA, OSHA) takes off at most 50 and financial (SEC) at most 50;
//   an exact name match on a screening list caps the score at 20.
// Bands: 80-100 low, 60-79 moderate, 40-59 elevated, 0-39 high. Higher is better (less risk found).
// Coverage counts the four record sets a full score expects (screening list, EPA, OSHA, SEC). Without the screening
// list there is no score; with fewer than three it is provisional. Nothing unchecked is ever read as clean.
//
// SourceProof (deps.sourceproof, opt-in with verify: true): up to MAX_VERIFY findings whose records are public web
// pages are sent to SourceProof's POST /v1/verify; its verdict becomes the evidence item's verification_status
// (supported -> valid, contradicted -> invalid, anything else -> null). From SourceProof 0.2.0 on, a contradiction
// marks the evidence invalid only when a primary (tier-1) page decided it (verdict_basis "primary"), and the result
// keeps SourceProof's reason (contradiction kind and both values). Every finding with a web page also carries
// the exact SourceProof request in `sourceproof.requests`, so an agent can run the check itself over Pocket.
// Pure apart from deps; no network code here.
"use strict";

const crypto = require("crypto");
const C = require("./verified-core");
const S = require("./supplier");
const R = require("./supplier-risk");

const METHOD = { id: "pmic-supplier-score", version: "1" };
const DEDUCT = { severe: 40, warn: 15, watch: 5, info: 0 };
const CAP = { compliance: 50, financial: 50 };
const SANCTIONS_CAP = 20;
const MATERIALITY = { severe: "high", warn: "high", watch: "medium", info: "low" };
const COMPONENT = { sanctions: "compliance", epa: "compliance", osha: "compliance", sec: "financial", usaspending: "financial" };
const EXPECTED = ["sanctions", "epa", "osha", "sec"];
const MAX_VERIFY = 3;
const MAX_FINDINGS = 20;

const sha256 = (x) => crypto.createHash("sha256").update(JSON.stringify(x)).digest("hex");
const band = (s) => (s >= 80 ? "low" : s >= 60 ? "moderate" : s >= 40 ? "elevated" : "high");
const iso = (t) => new Date(t).toISOString();

// Which record sets were read. not_a_filer is not a failure, but there are no SEC financials to score.
function coverageOf(comp, fin) {
  const got = {
    sanctions: ["match", "possible_match", "no_match"].includes(comp.sanctions.status),
    epa: comp.epa.status === "ok",
    osha: comp.osha.status === "ok",
    sec: fin.sec_filer.status === "ok",
  };
  const why = {
    sanctions: comp.sanctions.reason || comp.sanctions.status,
    epa: comp.epa.reason || comp.epa.status,
    osha: comp.osha.reason || comp.osha.status,
    sec: fin.sec_filer.reason || fin.sec_filer.status,
  };
  // A source that did not answer this time (as opposed to one that does not apply, like a private company's SEC
  // filings, or has no key): the score would read higher only because records were missing, so it is provisional.
  const raw = { sanctions: comp.sanctions.status, epa: comp.epa.status, osha: comp.osha.status, sec: fin.sec_filer.status };
  const failed = EXPECTED.filter((k) => !got[k] && ["unavailable", "partial"].includes(raw[k]));
  return { got, why, failed, n: EXPECTED.filter((k) => got[k]).length };
}

// The score from the two answers' flags. Returns null value when the screening list was not read or under two
// record sets were.
function scoreOf(comp, fin) {
  const cov = coverageOf(comp, fin);
  const flags = [...comp.summary.flags, ...fin.summary.flags].map((f) => ({ ...f, component: COMPONENT[f.source] || "compliance", points: DEDUCT[f.severity] || 0 }));
  const taken = { compliance: 0, financial: 0 };
  for (const f of flags) taken[f.component] += f.points;
  const deductions = { compliance: Math.min(CAP.compliance, taken.compliance), financial: Math.min(CAP.financial, taken.financial) };
  const exact = comp.sanctions.status === "match";
  let value = 100 - deductions.compliance - deductions.financial;
  if (exact) value = Math.min(value, SANCTIONS_CAP);
  let status = "ok";
  if (!cov.got.sanctions || cov.n < 2) status = "insufficient_data";
  else if (cov.n < 3 || cov.failed.length) status = "provisional";
  const coverage_pct = Math.round((cov.n / EXPECTED.length) * 1000) / 10;
  const confidence = status === "insufficient_data" ? null : cov.n === 4 ? "high" : cov.n === 3 ? "medium" : "low";
  return {
    value: status === "insufficient_data" ? null : value,
    band: status === "insufficient_data" ? null : band(value),
    status, coverage_pct, confidence, cov, flags, deductions, exact,
  };
}

function decisionOf(sc) {
  if (sc.status === "insufficient_data") return "unknown";
  if (sc.exact || sc.band === "high") return "fail";
  if (sc.band === "low" && !sc.flags.some((f) => f.source === "sanctions")) return "pass";
  return "warn";
}

function actionOf(sc) {
  if (sc.exact) return C.action("escalate", "An exact name match on a U.S. screening list: check the listed entry's addresses and identifiers before any dealing.");
  if (sc.status === "insufficient_data") return C.action("recheck_later", "Too few record sets could be read for a score; ask again shortly.");
  if (sc.cov.failed.length) return C.action("recheck_later", `${sc.cov.failed.join(" and ")} did not answer this time, so the score may read higher than the records warrant; ask again shortly.`);
  if (sc.band === "high" || sc.band === "elevated") return C.action("review", "Read the high-materiality findings and the records they cite before relying on this supplier.");
  if (sc.flags.some((f) => f.severity !== "info")) return C.action("review", "Some records need a look; each finding cites them.");
  return C.action("no_action", "No material issue in the records read; this is not a clearance.");
}

// ---- evidence items (v3) -------------------------------------------------------------------------------------------

const ref = {
  csl: () => "csl",
  cslEntry: (m) => `csl:${m.id}`,
  echo: (f) => `echo:${f.registry_id}`,
  osha: (x) => `osha:${x.activity_nr}`,
  facts: (cik) => `sec:companyfacts:${cik}`,
  filing: (e) => `sec:filing:${e.url}`,
  gc: (g) => `sec:gc:${g.url}`,
  usa: (uei) => `usaspending:${uei}`,
};

function evidenceOf(comp, fin, now) {
  const at = iso(now);
  const ev = [];
  const sx = comp.sanctions;
  if (sx.list_read_at || sx.status === "no_match" || sx.status === "match" || sx.status === "possible_match") {
    ev.push(C.evidence({ source_ref: ref.csl(), title: `Consolidated Screening List (${sx.entries_screened || "?"} entries, ${(sx.lists || []).length} lists)`, publisher: "International Trade Administration (trade.gov)",
      url: "https://www.trade.gov/consolidated-screening-list", retrieved_at: sx.list_read_at || at, observation_time: sx.list_read_at || null, source_tier: 1, rights_status: "permitted_for_derived_output", authority_type: "government" }));
  }
  for (const m of sx.matches || []) {
    ev.push(C.evidence({ source_ref: ref.cslEntry(m), title: `${m.list}: ${m.listed_name} (${m.match} name match)`, publisher: "International Trade Administration (trade.gov)", url: m.source_list_url || "https://www.trade.gov/consolidated-screening-list",
      retrieved_at: sx.list_read_at || at, observation_time: m.start_date || null, source_tier: 1, rights_status: "permitted_for_derived_output", authority_type: "government", published_at: m.start_date || null }));
  }
  for (const f of (comp.epa.listed || [])) {
    ev.push(C.evidence({ source_ref: ref.echo(f), title: `EPA ECHO: ${f.name}, ${f.city || "?"} ${f.state || ""} (${f.compliance_status || "status not given"})`.trim(), publisher: "U.S. EPA (ECHO)", url: f.url,
      retrieved_at: at, observation_time: f.last_inspection || f.last_penalty || null, source_tier: 1, rights_status: "permitted_for_derived_output", authority_type: "regulator" }));
  }
  for (const x of (comp.osha.listed || [])) {
    ev.push(C.evidence({ source_ref: ref.osha(x), title: `OSHA inspection ${x.activity_nr}: ${x.establishment}, ${x.city || "?"} ${x.state || ""} (${x.violations} violation(s), ${x.serious} serious)`, publisher: "U.S. Department of Labor (OSHA)", url: x.url,
      retrieved_at: at, observation_time: x.opened, source_tier: 1, rights_status: "permitted_for_derived_output", authority_type: "regulator" }));
  }
  const sf = fin.sec_filer;
  if (sf.status === "ok") {
    const fy = fin.indicators && fin.indicators.fiscal_year;
    ev.push(C.evidence({ source_ref: ref.facts(sf.cik), title: `SEC XBRL company facts: ${sf.filer_name || sf.cik}${fy ? ` (FY${fy})` : ""}`, publisher: "U.S. SEC (EDGAR)", url: sf.url,
      retrieved_at: at, observation_time: fy ? `${fy}-12-31` : null, source_tier: 1, rights_status: "permitted_for_derived_output", authority_type: "issuer_disclosure" }));
  }
  for (const e of fin.filing_events || []) {
    ev.push(C.evidence({ source_ref: ref.filing(e), title: `${e.form}${e.item ? ` item ${e.item}` : ""}: ${e.label}`, publisher: "U.S. SEC (EDGAR)", url: e.url,
      retrieved_at: at, observation_time: e.date, source_tier: 1, rights_status: "permitted_for_derived_output", authority_type: "issuer_disclosure", published_at: e.date }));
  }
  for (const g of fin.going_concern_mentions || []) {
    if (!g.url) continue;
    ev.push(C.evidence({ source_ref: ref.gc(g), title: `${g.form || "report"} mentioning substantial doubt about going concern`, publisher: "U.S. SEC (EDGAR)", url: g.url,
      retrieved_at: at, observation_time: g.date, source_tier: 1, rights_status: "permitted_for_derived_output", authority_type: "issuer_disclosure", published_at: g.date }));
  }
  const usaUrl = ((fin.citations || []).find((c) => /usaspending/i.test(c.source)) || {}).url || null;
  ev.push(C.evidence({ source_ref: ref.usa(fin.supplier.uei), title: `USAspending recipient profile: ${fin.supplier.name}`, publisher: "USAspending.gov (U.S. Treasury)", url: usaUrl,
    retrieved_at: at, observation_time: fin.as_of || null, source_tier: 1, rights_status: "permitted_for_derived_output", authority_type: "government" }));
  return ev;
}

// The records a flag rests on.
function refsFor(f, comp, fin) {
  const epa = comp.epa.listed || [];
  const osha = comp.osha.listed || [];
  switch (f.source) {
    case "sanctions": return [ref.csl(), ...(comp.sanctions.matches || []).map(ref.cslEntry)];
    case "epa":
      if (/significant/.test(f.text)) return epa.filter((x) => x.significant_violator).map(ref.echo);
      if (/current violation/.test(f.text)) return epa.filter((x) => /violation/i.test(x.compliance_status || "") && !/^no /i.test(x.compliance_status || "")).map(ref.echo);
      if (/penalized/.test(f.text)) return epa.filter((x) => x.last_penalty && x.last_penalty >= comp.window.from && x.last_penalty <= comp.window.to).map(ref.echo);
      return epa.map(ref.echo);
    case "osha": return osha.filter((x) => x.violations > 0).map(ref.osha);
    case "sec": {
      if (f.url) {
        const e = (fin.filing_events || []).find((x) => x.url === f.url);
        if (e) return [ref.filing(e)];
      }
      if (/going concern/.test(f.text)) return (fin.going_concern_mentions || []).filter((g) => g.url).map(ref.gc);
      return fin.sec_filer.cik ? [ref.facts(fin.sec_filer.cik)] : [];
    }
    case "usaspending": return [ref.usa(fin.supplier.uei), ...(fin.sec_filer.cik ? [ref.facts(fin.sec_filer.cik)] : [])];
    default: return [];
  }
}

function findingsOf(sc, comp, fin) {
  const out = [];
  const all = [];
  for (const k of EXPECTED) if (sc.cov.got[k]) all.push(k);
  const headline = sc.value === null
    ? `No score: ${EXPECTED.filter((k) => !sc.cov.got[k]).join(", ")} could not be read`
    : `Supplier risk score ${sc.value}/100 (${sc.band} risk) from ${sc.cov.n} of ${EXPECTED.length} record sets`;
  out.push({ finding_id: "score", statement: headline, field: "score", materiality: "high",
    confidence: sc.confidence ? { label: sc.confidence, score: sc.coverage_pct } : null,
    evidence_refs: [ref.csl(), ...(comp.epa.listed || []).slice(0, 3).map(ref.echo), ...(comp.osha.listed || []).slice(0, 3).map(ref.osha), ...(fin.sec_filer.cik ? [ref.facts(fin.sec_filer.cik)] : [])],
    sources_expected: EXPECTED.length });
  if (comp.sanctions.status === "no_match") {
    out.push({ finding_id: "sanctions:no_match", statement: `No name match on the ${(comp.sanctions.lists || []).length} U.S. screening lists (name screening only; not a clearance)`, field: "sanctions", materiality: "high", evidence_refs: [ref.csl()], sources_expected: 1 });
  }
  sc.flags.forEach((f, i) => {
    out.push({ finding_id: `flag:${f.source}:${i}`, statement: f.text, field: `flags[${i}]`, materiality: MATERIALITY[f.severity] || "low", evidence_refs: refsFor(f, comp, fin) });
  });
  return out.slice(0, MAX_FINDINGS);
}

// ---- SourceProof ---------------------------------------------------------------------------------------------------

// A short claim in the words the page itself uses, so a keyword check can find them.
function claimFor(e) {
  if (e.source_ref.startsWith("osha:")) return e.title.replace(/^OSHA inspection (\d+): ([^,]+),.*$/, "Inspection $1 $2");
  if (e.source_ref.startsWith("echo:")) return e.title.replace(/^EPA ECHO: ([^,]+),.*\((.+)\)$/, "$1 $2");
  if (e.source_ref.startsWith("sec:filing:")) return e.title.replace(/^8-K item ([\d.]+): .*$/, "Item $1");
  return e.title;
}

function sourceproofRequests(findings, evidence) {
  const byRef = new Map(evidence.map((e) => [e.source_ref, e]));
  const out = [];
  for (const f of findings) {
    if (f.finding_id === "score") continue;
    const e = f.evidence_refs.map((r) => byRef.get(r)).find((x) => x && x.url && !/browse-edgar|consolidated-screening-list|usaspending\.gov\/recipient/.test(x.url));
    if (!e) continue;
    out.push({ finding_id: f.finding_id, source_ref: e.source_ref, materiality: f.materiality, request: { claim: claimFor(e), sources: [e.url] } });
  }
  return out;
}

const VERDICT = { supported: "valid", supports: "valid", contradicted: "invalid", contradicts: "invalid" };

// One SourceProof answer -> the grade PMIC applies. SourceProof >= 0.2.0 reports which tier decided (verdict_basis),
// each page's tier and, for a contradicting page, why (evidence[].contradiction). A contradiction counts only when a
// primary page decided it; an answer with no verdict_basis (0.1.x) keeps the plain verdict mapping.
function gradeOf(res) {
  const ev = res && Array.isArray(res.evidence) ? res.evidence.filter((e) => e && typeof e === "object") : [];
  const v = (res && res.verdict) || (ev[0] && ev[0].verdict) || null;
  const basis = res && typeof res.verdict_basis === "string" ? res.verdict_basis : null;
  const want = v === "contradicted" || v === "contradicts" ? "contradicts" : "supports";
  const page = ev.find((e) => e.verdict === want && e.source_tier === 1) || ev.find((e) => e.verdict === want) || ev[0] || null;
  const c = page && page.contradiction && typeof page.contradiction === "object" ? page.contradiction : null;
  let status = VERDICT[v] || null;
  let reason = null;
  if (status === "invalid" && basis && basis !== "primary") {
    status = null;
    reason = `contradicted only by a ${basis} source, not the primary record; not applied`;
  } else if (status === "invalid" && c) {
    reason = `${c.kind}: the claim says ${c.claim_value}, the page says ${c.source_value}`;
  }
  return {
    verdict: v, confidence: res && typeof res.confidence === "number" ? res.confidence : null, status,
    ...(basis ? { verdict_basis: basis, source_tier: page && [1, 2, 3].includes(page.source_tier) ? page.source_tier : null } : {}),
    ...(c ? { contradiction: { kind: c.kind, claim_value: c.claim_value, source_value: c.source_value, quote: typeof c.quote === "string" ? c.quote.slice(0, 500) : null } } : {}),
    ...(reason ? { reason } : {}),
  };
}

async function runSourceproof(requests, deps) {
  const picked = requests.filter((r) => r.materiality === "high").concat(requests.filter((r) => r.materiality !== "high")).slice(0, MAX_VERIFY);
  const results = await Promise.all(picked.map(async (r) => {
    try {
      const res = await deps.sourceproof(r.request);
      return { finding_id: r.finding_id, source_ref: r.source_ref, ...gradeOf(res) };
    } catch (e) {
      return { finding_id: r.finding_id, source_ref: r.source_ref, verdict: null, error: "SourceProof did not answer" };
    }
  }));
  return results;
}

const METHOD_V1 = "SourceProof keyword coverage of the cited page; a hint, not proof";
const METHOD_V2 = "SourceProof sentence-level matching, contradiction checks and source tiers on the cited page; a contradiction marks the evidence invalid only when a primary (tier-1) page decided it. A hint, not proof";

// ---- the route -----------------------------------------------------------------------------------------------------

async function score(body, deps) {
  const verify = body.verify === true;
  if (body.verify !== undefined && typeof body.verify !== "boolean") throw new S.SupplierError(400, "invalid_input", "field 'verify' must be true or false");
  const pass = { supplier: body.supplier, ...(body.from ? { from: body.from } : {}), ...(body.to ? { to: body.to } : {}) };
  const [c, f] = await Promise.all([R.compliance(pass, deps), R.financialRisk(pass, deps)]);
  const comp = c.out;
  const fin = f.out;
  const sc = scoreOf(comp, fin);

  let evidence = evidenceOf(comp, fin, deps.now);
  const findings = findingsOf(sc, comp, fin);
  const requests = sourceproofRequests(findings, evidence);
  let sp = { status: "not_requested", note: "Pass verify: true to have up to 3 findings checked by SourceProof, or send any request below to SourceProof yourself.", requests };
  if (verify) {
    if (!deps.sourceproof) sp = { status: "not_configured", note: "SourceProof is not connected on this server; send the requests below to SourceProof over Pocket (service sourceproof, POST /v1/verify).", requests };
    else {
      const results = await runSourceproof(requests, deps);
      const status = new Map(results.filter((r) => r.status).map((r) => [r.source_ref, r.status]));
      evidence = evidence.map((e) => (status.has(e.source_ref) ? { ...e, verification_status: status.get(e.source_ref) } : e));
      sp = { status: "checked", method: results.some((x) => x.verdict_basis) ? METHOD_V2 : METHOD_V1, results, requests };
    }
  }

  const gaps = EXPECTED.filter((k) => !sc.cov.got[k]).map((k) => C.gap(k, String(sc.cov.why[k] || "not read"), k === "sanctions" ? "no score without the screening list" : "left out of the score; confidence reduced"));
  const cik = fin.sec_filer.cik || null;
  const subject = {
    kind: "company",
    id: cik ? C.id("company", "sec-cik", cik) : C.id("company", "sam-uei", comp.supplier.uei),
    name: comp.supplier.name,
    identifiers: { uei: comp.supplier.uei, ...(cik ? { sec_cik: cik } : {}), ...(c.entityId ? { pmic_entity_id: c.entityId } : {}) },
  };
  const decision = decisionOf(sc);
  const verified = C.build({
    service: deps.service || "pmic-supplier-signals", version: deps.version || "0", route: "/v1/supplier/score", nowMs: deps.now,
    method: METHOD,
    subject, as_of: comp.as_of,
    assessment: C.assessment({ status: sc.status, native_status: sc.band, score: sc.value, scale: C.SCALE_0_100, label: sc.band ? `${sc.band} risk` : null,
      confidence: sc.confidence ? { label: sc.confidence, score: sc.coverage_pct } : null, coverage_pct: sc.coverage_pct, decision }),
    evidence, findings, gaps,
    coverage: { scope: "U.S. screening lists, EPA and OSHA enforcement, SEC filings and federal obligations for one federal supplier.", sources_unavailable: EXPECTED.length - sc.cov.n },
    freshness: { max_age_seconds: 3600 },
    limitations: [
      "Public records matched by name; sites run under another company name are not included.",
      "Counts are not scaled by company size: a large supplier with many sites has more records to find.",
      "SAM.gov exclusions (key needed) and court dockets (PACER, paid) are not read.",
    ],
    recommended_action: actionOf(sc),
  });

  const out = {
    supplier: comp.supplier,
    windows: { compliance: comp.window, financial: fin.window },
    score: { value: sc.value, band: sc.band, scale: "0-100, higher is less risk found", status: sc.status, confidence: sc.confidence, coverage_pct: sc.coverage_pct, decision },
    components: {
      compliance: { deduction: sc.deductions.compliance, cap: CAP.compliance, record_sets: { sanctions: comp.summary.sanctions, epa: comp.summary.epa, osha: comp.summary.osha } },
      financial: { deduction: sc.deductions.financial, cap: CAP.financial, sec_filer: fin.sec_filer.status, indicators: fin.indicators || null, federal_dependence: fin.federal_dependence || null },
      sanctions_cap: sc.exact ? SANCTIONS_CAP : null,
    },
    flags: sc.flags.map((x) => ({ severity: x.severity, source: x.source, component: x.component, points: x.points, text: x.text, ...(x.url ? { url: x.url } : {}) })),
    method: {
      id: METHOD.id, version: METHOD.version,
      rule: "100 minus points per flag (severe 40, warn 15, watch 5, info 0); compliance and financial each take off at most 50; an exact screening-list match caps the score at 20.",
      bands: { low: "80-100", moderate: "60-79", elevated: "40-59", high: "0-39" },
      details: "POST /v1/supplier/compliance and /v1/supplier/financial-risk give every record behind each flag.",
    },
    sourceproof: sp,
    not_covered: [...new Set([...(comp.not_covered || []), ...(fin.not_covered || [])])],
    notes: ["A summary of public records for a person to review; not a credit, legal or compliance opinion."],
    resolution: comp.resolution,
    citations: [...(comp.citations || []), ...(fin.citations || [])].filter((x, i, a) => a.findIndex((y) => y.url === x.url) === i),
    as_of: comp.as_of,
    verified,
  };
  out.evidence_hash = sha256({ score: out.score, flags: out.flags, compliance: comp.evidence_hash, financial: fin.evidence_hash });
  return { out, entityId: c.entityId };
}

module.exports = { score, scoreOf, decisionOf, sourceproofRequests, claimFor, gradeOf, DEDUCT, CAP, SANCTIONS_CAP };
