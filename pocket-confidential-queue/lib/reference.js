// Public reference bundle for the job's private-treasury handler (v2.1 A1 + A2). The queue reads
// our own public services on the internal Docker network and hands the same bundle to the job for
// every customer, so nothing here depends on, or reveals, any customer's treasury:
//
//   tcs6:       every public TCS-6 report (net realizable treasury, D1-D6 and overall score),
//               from the TCS-6 backend's public routes, so the job can rank a sealed treasury.
//   token_risk: sale quotes ($10k / $100k / $1M) and control verdicts from Crypto Signals'
//               token-risk route for a fixed public token set: the tokens in the TCS-6 treasuries
//               (taken from the witness claims TCS-6 already sends here). The queue never asks
//               about a customer's token: the job looks tokens up in this bundle.
//   watch:      (v2.1 A3, watchlist-screen) the per-company briefs of PMIC Company (filing risk,
//               insider activity, public attention, settlement fails; 14 companies) and PMIC
//               Pharma (company safety, clinical pipeline; 3 drug makers), for every company
//               those packs cover. The job matches a sealed watchlist against them. Additive: a
//               job that does not know this part ignores it, so the schema stays 0.1.
//   suppliers:  (plan Batch 3.3, supplier-screen) the PMIC Supplier Intelligence score of every
//               company PMIC Company and Pharma cover that is a U.S. federal supplier: score, band,
//               decision, confidence, the flags behind it and the record's UEIs. The job matches a
//               buyer's sealed supplier list against it. Additive, like watch.
//
// Refreshed every 12 hours (a failed part keeps its last good copy); kept on disk.
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const SCHEMA = "pocket-confidential-reference/0.1";
const REFRESH_MS = 12 * 3600_000;
const RETRY_MS = 30 * 60_000;
const TIMEOUT_MS = 15_000;
const TOKEN_CHAINS = new Set(["ethereum", "arbitrum", "base", "optimism", "polygon"]);
const ADDR = /^0x[0-9a-f]{40}$/;
const UNIVERSE_KEEP_MS = 14 * 24 * 3600_000;
const MAX_UNIVERSE = 400;
const BATCH = 10; // token-risk takes 1-10 tokens per call

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

function defaultBases(network) {
  const suffix = network === "beta" ? "-beta" : "";
  return {
    tcs6: process.env.CQ_TCS6_URL || `http://treasury-capital-score${suffix}-backend:8080`,
    crypto: process.env.CQ_SIGNAL_CRYPTO_URL || `http://pmic-crypto-signals${suffix}-backend:8080`,
    company: process.env.CQ_SIGNAL_COMPANY_URL || `http://pmic-company-signals${suffix}-backend:8080`,
    pharma: process.env.CQ_SIGNAL_PHARMA_URL || `http://pmic-pharma-signals${suffix}-backend:8080`,
    // MainNet only: the supplier pack has no Beta deployment, so a Beta queue has no supplier part.
    supplier: process.env.CQ_SUPPLIER_URL || (suffix ? null : "http://pmic-supplier-signals-backend:8080"),
  };
}

// One public report -> the fields the job ranks against. Nothing else from the report is kept.
function peerFrom(entity, report) {
  const dims = {};
  for (const d of report.dimensions || []) dims[d.id] = num(d.score);
  return {
    entity_id: String(entity.entity_id),
    peer_cohort: entity.peer_cohort || null,
    analysis_status: String(report.analysis_status || "insufficient_data"),
    as_of: report.as_of || null,
    nrt_usd: num(report.headline && report.headline.net_realizable_treasury_usd),
    overall_score: num(report.overall_score && report.overall_score.score),
    dimensions: dims,
  };
}

// One token-risk result -> asset, verdict and the three sale quotes.
function quoteFrom(r) {
  const exit = (r.checks || []).find((c) => c.id === "exit_at_size");
  const sizes = exit && exit.data && Array.isArray(exit.data.sizes)
    ? exit.data.sizes.filter((s) => num(s.usd) !== null && num(s.price_impact_pct) !== null).map((s) => ({ usd: s.usd, price_impact_pct: s.price_impact_pct }))
    : null;
  return {
    asset: String(r.asset).toLowerCase(),
    symbol: r.symbol || null,
    verdict: String(r.verdict || "unknown"),
    flags: Array.isArray(r.flags) ? r.flags.slice(0, 10).map(String) : [],
    observed_at: r.observed_at || null,
    sizes: sizes && sizes.length ? sizes : null,
  };
}

// Watchlist verticals: which pack, and the pack's own label that means "look at this". The label
// comes from the pack (its scale), so the job never reinterprets a score's direction.
const WATCH = [
  { pack: "company", service: "pmic-company-signals", vertical: "filing-risk", concern: ["elevated"] },
  { pack: "company", service: "pmic-company-signals", vertical: "insider-activity", concern: ["unusually active"] },
  { pack: "company", service: "pmic-company-signals", vertical: "public-attention", concern: ["spiking"] },
  { pack: "company", service: "pmic-company-signals", vertical: "settlement-fails", concern: ["elevated"] },
  { pack: "pharma", service: "pmic-pharma-signals", vertical: "company-safety", concern: ["elevated"] },
  { pack: "pharma", service: "pmic-pharma-signals", vertical: "clinical-pipeline", concern: ["stalling"] },
];
// Supplier scores: one call per company, one at a time with a gap (EPA ECHO answers bursts with 429).
const SUPPLIER_TIMEOUT_MS = 90_000;
const SUPPLIER_GAP_MS = 4_000;
const FLAGS_KEPT = 12;
// A score that is not final (a record set such as OSHA did not answer) is asked again every hour
// until the next full build, and a full score at most this old is kept in its place meanwhile,
// labelled with its own time. 3 days is the age past which the supplier-screen job refuses the part.
const SUPPLIER_RECHECK_MS = 60 * 60_000;
const SUPPLIER_CARRY_MS = 3 * 24 * 3600_000;
const UEI = /^[A-Z0-9]{12}$/;

// One /v1/supplier/score answer -> the fields the supplier-screen answer shows.
function supplierFrom(id, a) {
  const v = a.verified || {};
  const idf = (v.subject && v.subject.identifiers) || {};
  const others = ((a.resolution && a.resolution.other_parent_records) || []).map((r) => r && r.uei).filter((u) => typeof u === "string" && UEI.test(u));
  const sc = a.score || {};
  return {
    entity_id: id,
    name: clip(a.supplier && a.supplier.name, 160),
    uei: a.supplier && UEI.test(a.supplier.uei || "") ? a.supplier.uei : null,
    other_ueis: [...new Set(others)].slice(0, 20),
    cik: typeof idf.sec_cik === "string" ? idf.sec_cik.replace(/^0+/, "") : null,
    score: num(sc.value),
    band: clip(sc.band, 20),
    status: clip(sc.status, 30) || "unavailable",
    confidence: clip(sc.confidence, 10),
    decision: clip(sc.decision, 10),
    coverage_pct: num(sc.coverage_pct),
    flags: (Array.isArray(a.flags) ? a.flags : []).slice(0, FLAGS_KEPT).map((f) => ({ severity: clip(f.severity, 10), source: clip(f.source, 20), text: clip(f.text, 200) })),
    windows: a.windows || null,
    as_of: clip(a.as_of, 30),
    scored_at: clip(v.generated_at, 30),
    evidence_hash: clip(a.evidence_hash, 64),
  };
}

// The row to publish for one supplier, given this run's answer (a row, or null when the call failed)
// and the row in the bundle before. A full score (status ok) from at most SUPPLIER_CARRY_MS ago stands
// in for a provisional or failed one, with carried_over saying what this run got; never the reverse.
function supplierKeep(fresh, old, nowMs) {
  if (fresh && fresh.status === "ok") return fresh;
  const oldAt = old && Date.parse(old.scored_at || "");
  if (old && old.status === "ok" && Number.isFinite(oldAt) && nowMs - oldAt <= SUPPLIER_CARRY_MS) {
    return { ...old, carried_over: { newest_status: fresh ? fresh.status : "no answer", newest_score: fresh ? fresh.score : null, newest_at: new Date(nowMs).toISOString() } };
  }
  return fresh;
}
const supplierPending = (part) => (part && Array.isArray(part.suppliers) ? part.suppliers : []).filter((r) => r.status !== "ok" || r.carried_over).map((r) => r.entity_id);

const EVENTS_KEPT = 5;
const clip = (v, n) => (typeof v === "string" ? v.slice(0, n) : null);

// One brief -> the fields the watchlist answer shows. Events keep type, time, title and link only.
function watchFrom(w, b) {
  return {
    service: w.service,
    vertical: w.vertical,
    status: String(b.status || "unavailable"),
    score: num(b.score),
    label: clip(b.label, 40),
    concern: Boolean(b.label && w.concern.includes(b.label)),
    trend: clip(b.trend, 40),
    horizon: clip(b.horizon, 10),
    // The newest date among the brief's inputs (events-only briefs fall back to the newest event).
    as_of: clip((Array.isArray(b.inputs) ? b.inputs : []).map((i) => i && i.value && i.value.as_of).filter((x) => typeof x === "string").sort().pop()
      || (Array.isArray(b.recent_events) ? b.recent_events : []).map((e) => e && e.event_time).filter((x) => typeof x === "string").sort().pop() || null, 30),
    summary: clip(b.summary, 400),
    events: (Array.isArray(b.recent_events) ? b.recent_events : []).slice(0, EVENTS_KEPT).map((e) => ({
      type: clip(e.event_type, 40), time: clip(e.event_time, 30), title: clip(e.title || e.headline || e.summary, 200), url: clip(e.url || e.source_url || e.citation_url, 300),
    })),
  };
}

function createReference({ network = "main", dataDir = null, bases = defaultBases(network), fetchImpl = fetch, now = () => Date.now(), gapMs = SUPPLIER_GAP_MS } = {}) {
  const file = dataDir ? path.join(dataDir, "reference.json") : null;
  const uniFile = dataDir ? path.join(dataDir, "reference-universe.json") : null;
  let bundle = null;
  let lastTry = 0;
  let force = false; // rebuild at the next get() (first token set arrived, an older saved bundle, or refreshNow)
  let refreshing = null;
  let lastRecheck = now(); // the suppliers recheck runs an hour after start or the last build at the earliest
  let universe = {}; // "chain:0x..." -> last seen (ms)
  try { if (file) bundle = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* none yet */ }
  // A saved bundle without the watch part (an older queue, or a failed first build): rebuild it once
  // rather than at its 12-hour mark.
  if (bundle && (!bundle.watch || (bases.supplier && !bundle.suppliers))) force = true;
  try { if (uniFile) universe = JSON.parse(fs.readFileSync(uniFile, "utf8")) || {}; } catch { /* none yet */ }

  const save = (f, obj) => {
    if (!f) return;
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, f);
  };

  async function post(url, body, timeoutMs = TIMEOUT_MS) {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), timeoutMs);
    try {
      const r = await fetchImpl(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: c.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } finally { clearTimeout(t); }
  }

  async function fetchPeers() {
    const list = await post(`${bases.tcs6}/v1/tcs6/entities`, {});
    const peers = [];
    for (const e of (list.entities || []).filter((x) => x.scoreable && x.report)) {
      try { peers.push(peerFrom(e, await post(`${bases.tcs6}/v1/tcs6/score`, { entity_id: e.entity_id }))); } catch { /* one missing report is not fatal */ }
    }
    if (!peers.length) throw new Error("no public TCS-6 reports");
    return { fetched_at: new Date(now()).toISOString(), method_version: list.method_version || null, peers };
  }

  async function fetchQuotes() {
    const cut = now() - UNIVERSE_KEEP_MS;
    const assets = Object.entries(universe).filter(([, t]) => t >= cut).sort((a, b) => b[1] - a[1]).slice(0, MAX_UNIVERSE).map(([a]) => a).sort();
    if (!assets.length) throw new Error("no public token set yet (it comes with the TCS-6 witness claims)");
    const rows = [];
    let replica = null;
    for (let i = 0; i < assets.length; i += BATCH) {
      const tokens = assets.slice(i, i + BATCH).map((a) => { const [chain, address] = a.split(":"); return { chain, address }; });
      const out = await post(`${bases.crypto}/v1/token-risk`, { tokens });
      if (out.replica) replica = { version: num(out.replica.version), built_at: out.replica.built_at || null };
      for (const r of out.results || []) if (r.asset && (r.status === "ok" || r.status === "stale")) rows.push(quoteFrom(r));
    }
    return { fetched_at: new Date(now()).toISOString(), replica, tokens_asked: assets.length, rows };
  }

  async function fetchWatch() {
    // Each pack lists the companies a vertical covers in its public POST /v1/verticals; the briefs
    // carry each company's name and ticker, and SEC filing events its CIK.
    const covered = {};
    for (const p of ["company", "pharma"]) {
      try {
        const vs = (await post(`${bases[p]}/v1/verticals`, {})).verticals || [];
        covered[p] = new Map(vs.map((v) => [v.id, Array.isArray(v.entities) ? v.entities.map(String) : []]));
      } catch (e) { covered[p] = null; console.error(JSON.stringify({ event: "reference.watch_verticals_failed", pack: p, error: String(e.message).slice(0, 160) })); }
    }
    const companies = {};
    let asked = 0, ok = 0;
    for (const w of WATCH) {
      for (const raw of (covered[w.pack] && covered[w.pack].get(w.vertical)) || []) {
        const id = raw.toLowerCase();
        if (!/^[a-z0-9.-]{1,20}$/.test(id)) continue;
        const c = companies[id] || (companies[id] = { entity_id: id, name: null, ticker: null, cik: null, briefs: [] });
        asked++;
        try {
          const b = await post(`${bases[w.pack]}/v1/brief`, { vertical: w.vertical, entity_id: id });
          if (b.entity && b.entity.entity_id === id) { c.name = c.name || clip(b.entity.name, 120); c.ticker = c.ticker || clip(b.entity.ticker, 12); }
          const cik = (Array.isArray(b.recent_events) ? b.recent_events : []).map((e) => e && e.detail && e.detail.cik).find((x) => /^\d{1,10}$/.test(String(x || "")));
          if (cik && !c.cik) c.cik = String(cik).replace(/^0+/, "");
          c.briefs.push(watchFrom(w, b)); ok++;
        } catch { c.briefs.push({ service: w.service, vertical: w.vertical, status: "unavailable", score: null, label: null, concern: false, trend: null, horizon: null, as_of: null, summary: null, events: [] }); }
      }
    }
    for (const c of Object.values(companies)) if (!c.ticker) c.ticker = c.entity_id.toUpperCase();
    if (!ok) throw new Error("no PMIC company or pharma briefs");
    return { fetched_at: new Date(now()).toISOString(), briefs_asked: asked, briefs_ok: ok, companies: Object.values(companies).sort((a, b) => a.entity_id.localeCompare(b.entity_id)) };
  }

  async function fetchSuppliers() {
    if (!bases.supplier) throw new Error("no supplier pack on this network");
    // Candidates: every company the Company and Pharma packs cover (their public POST /v1/verticals).
    const ids = new Set();
    for (const p of ["company", "pharma"]) {
      try {
        for (const v of (await post(`${bases[p]}/v1/verticals`, {})).verticals || []) for (const e of v.entities || []) if (/^[a-z0-9.-]{1,20}$/.test(String(e).toLowerCase())) ids.add(String(e).toLowerCase());
      } catch (e) { console.error(JSON.stringify({ event: "reference.supplier_candidates_failed", pack: p, error: String(e.message).slice(0, 160) })); }
    }
    if (!ids.size) throw new Error("no candidate companies");
    const before = new Map(((bundle && bundle.suppliers && bundle.suppliers.suppliers) || []).map((r) => [r.entity_id, r]));
    const suppliers = [];
    let asked = 0, notSupplier = 0, failed = 0;
    for (const id of [...ids].sort()) {
      if (asked) await new Promise((r) => setTimeout(r, gapMs));
      asked++;
      const got = await scoreOne(id);
      if (got === "not_found") { notSupplier++; continue; }
      if (!got) failed++;
      const row = supplierKeep(got, before.get(id), now());
      if (row) suppliers.push(row);
    }
    if (!suppliers.length) throw new Error("no supplier scores");
    return { fetched_at: new Date(now()).toISOString(), service: "pmic-supplier-signals", method: "pmic-supplier-score/1", candidates: asked, not_federal_suppliers: notSupplier, failed, suppliers };
  }

  // One supplier score: a row, "not_found" (not a federal supplier), or null (the call failed).
  async function scoreOne(id) {
    try {
      const r = await fetchImpl(`${bases.supplier}/v1/supplier/score`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ supplier: id }), signal: AbortSignal.timeout(SUPPLIER_TIMEOUT_MS) });
      const a = await r.json().catch(() => null);
      if (r.status === 400 && a && a.error && a.error.code === "supplier_not_found") return "not_found";
      if (!r.ok || !a || !a.score) throw new Error(`HTTP ${r.status}`);
      return supplierFrom(id, a);
    } catch (e) {
      console.error(JSON.stringify({ event: "reference.supplier_failed", entity_id: id, error: String(e.message).slice(0, 160) }));
      return null;
    }
  }

  // Between full builds: ask again for the suppliers whose score was not final, and publish the bundle
  // again (same built_at, new sha256) if any row changed. The other parts are untouched.
  async function recheckSuppliers() {
    lastRecheck = now();
    const part = bundle && bundle.suppliers;
    const ids = supplierPending(part);
    if (!ids.length) return bundle;
    const rows = new Map(part.suppliers.map((r) => [r.entity_id, r]));
    let changed = 0;
    for (const [i, id] of ids.entries()) {
      if (i) await new Promise((r) => setTimeout(r, gapMs));
      const got = await scoreOne(id);
      if (got === "not_found" || !got) continue;
      const old = rows.get(id);
      const row = supplierKeep(got, old && old.carried_over ? { ...old, carried_over: undefined } : old, now());
      // Only a real change republishes: the same answer at a newer time is not one.
      const same = (x) => JSON.stringify(x, (k, v) => (k === "newest_at" || k === "scored_at" ? undefined : v));
      if (same(row) !== same(old)) { rows.set(id, JSON.parse(JSON.stringify(row))); changed++; }
    }
    console.log(JSON.stringify({ event: "reference.suppliers_rechecked", asked: ids.length, changed, still_pending: supplierPending({ suppliers: [...rows.values()] }).length }));
    if (!changed) return bundle;
    const { sha256: _old, ...rest } = bundle;
    const body = { ...rest, suppliers: { ...part, rechecked_at: new Date(now()).toISOString(), suppliers: [...rows.values()] } };
    bundle = { ...body, sha256: sha256(JSON.stringify(body)) };
    save(file, bundle);
    return bundle;
  }

  async function refresh() {
    lastTry = now();
    const [tcs6, token_risk, watch, suppliers] = await Promise.all([
      fetchPeers().catch((e) => { console.error(JSON.stringify({ event: "reference.tcs6_failed", error: String(e.message).slice(0, 160) })); return bundle ? bundle.tcs6 : null; }),
      fetchQuotes().catch((e) => { console.error(JSON.stringify({ event: "reference.quotes_failed", error: String(e.message).slice(0, 160) })); return bundle ? bundle.token_risk : null; }),
      fetchWatch().catch((e) => { console.error(JSON.stringify({ event: "reference.watch_failed", error: String(e.message).slice(0, 160) })); return bundle ? bundle.watch || null : null; }),
      fetchSuppliers().catch((e) => { if (bases.supplier) console.error(JSON.stringify({ event: "reference.suppliers_failed", error: String(e.message).slice(0, 160) })); return bundle ? bundle.suppliers || null : null; }),
    ]);
    if (!tcs6 && !token_risk && !watch && !suppliers) throw new Error("no part of the reference is available");
    const body = { schema: SCHEMA, built_at: new Date(now()).toISOString(), network, tcs6, token_risk, watch, suppliers };
    bundle = { ...body, sha256: sha256(JSON.stringify(body)) };
    save(file, bundle);
    lastRecheck = now();
    return bundle;
  }

  return {
    // Public treasury tokens from a witness task set (TCS-6 claims). Only chain + token address
    // are kept, and only on the chains token-risk quotes.
    noteClaims(claims) {
      let added = 0;
      for (const c of claims || []) {
        const chain = String((c && c.chain) || "").toLowerCase();
        const token = String((c && c.token) || "").toLowerCase();
        if (!TOKEN_CHAINS.has(chain) || !ADDR.test(token)) continue;
        const k = `${chain}:${token}`;
        if (!universe[k]) added++;
        universe[k] = now();
      }
      const cut = now() - UNIVERSE_KEEP_MS;
      for (const [k, t] of Object.entries(universe)) if (t < cut) delete universe[k];
      try { save(uniFile, universe); } catch { /* memory copy still works */ }
      // A first token set, or new tokens: rebuild soon rather than at the next 12-hour mark.
      if (added && (!bundle || !bundle.token_risk)) { force = true; lastTry = 0; }
      return added;
    },
    start(everyMs = RETRY_MS) {
      const tick = () => { this.get().catch(() => {}); };
      tick();
      const t = setInterval(tick, everyMs);
      t.unref();
      return () => clearInterval(t);
    },
    async get() {
      const age = bundle ? now() - Date.parse(bundle.built_at) : Infinity;
      if ((force || age >= REFRESH_MS) && now() - lastTry >= RETRY_MS && !refreshing) {
        force = false;
        refreshing = refresh().catch((e) => { console.error(JSON.stringify({ event: "reference.refresh_failed", error: String(e.message).slice(0, 200) })); return null; }).finally(() => { refreshing = null; });
      }
      else if (!refreshing && bundle && now() - lastRecheck >= SUPPLIER_RECHECK_MS && supplierPending(bundle.suppliers).length) {
        refreshing = recheckSuppliers().catch((e) => { console.error(JSON.stringify({ event: "reference.suppliers_recheck_failed", error: String(e.message).slice(0, 200) })); return null; }).finally(() => { refreshing = null; });
      }
      if (!bundle && refreshing) await refreshing;
      return bundle;
    },
    // Tests and operators: the supplier recheck now, awaited.
    async recheckSuppliersNow() { if (refreshing) await refreshing; return recheckSuppliers(); },
    refreshNow() { force = true; lastTry = 0; return this.get(); },
    peek() {
      return bundle ? { built_at: bundle.built_at, sha256: bundle.sha256, peers: bundle.tcs6 ? bundle.tcs6.peers.length : 0, quotes: bundle.token_risk ? bundle.token_risk.rows.length : 0, watch_companies: bundle.watch ? bundle.watch.companies.length : 0, suppliers: bundle.suppliers ? bundle.suppliers.suppliers.length : 0, suppliers_pending: supplierPending(bundle.suppliers).length, universe: Object.keys(universe).length } : { built_at: null, universe: Object.keys(universe).length };
    },
  };
}

module.exports = { createReference, peerFrom, quoteFrom, watchFrom, supplierFrom, supplierKeep, defaultBases, SCHEMA, WATCH };
