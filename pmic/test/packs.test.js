// The three batch-1 service packs against a real hub filled from the stub upstreams: every
// vertical answers a scored, cited brief, scope and inputs are enforced, and bad input is a 400.
"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dbLib = require("../lib/db");
const catalogLib = require("../lib/catalog");
const { collectOnce } = require("../lib/collect");
const { makeFetch } = require("./stub-upstream");

const HUB_PORT = 20100 + Math.floor(Math.random() * 300);
const BUNDLES = ["pmic-macro-signals", "pmic-company-signals", "pmic-pharma-signals", "pmic-public-sector-signals", "pmic-crypto-signals", "pmic-energy-signals"];
const PORTS = Object.fromEntries(BUNDLES.map((b, i) => [b, HUB_PORT + 400 + i]));
const procs = [];
let HUB_DIR = null;
const GEO_PORT = HUB_PORT + 450;
let geoServer = null;
const geoCalls = [];

// Batch 5.2: the US Census and NRCan geocoders, stubbed. Houston and Harris County (48201, the stub hazard data's
// Texas county), a Florida point, Kelowna BC, a geocoder failure and a miss.
function geoStub(req, res) {
  const u = new URL(req.url, "http://x");
  geoCalls.push(u.pathname + u.search);
  const send = (code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
  const TX = { States: [{ STUSAB: "TX", NAME: "Texas" }], Counties: [{ GEOID: "48201", NAME: "Harris County" }] };
  const FL = { States: [{ STUSAB: "FL", NAME: "Florida" }], Counties: [{ GEOID: "12086", NAME: "Miami-Dade County" }] };
  if (u.pathname === "/census/geographies/onelineaddress") {
    const a = u.searchParams.get("address");
    if (/houston/i.test(a)) return send(200, { result: { addressMatches: [{ matchedAddress: "901 BAGBY ST, HOUSTON, TX, 77002", coordinates: { x: -95.369, y: 29.758 }, geographies: TX }] } });
    if (/geocoder down/i.test(a)) return send(503, {});
    return send(200, { result: { addressMatches: [] } });
  }
  if (u.pathname === "/census/geographies/coordinates") {
    const lat = Number(u.searchParams.get("y"));
    return send(200, { result: { geographies: lat > 28.5 && lat < 31 ? TX : lat > 25 && lat < 26.5 ? FL : {} } });
  }
  if (u.pathname === "/nrcan/locate") {
    const q = u.searchParams.get("q");
    return send(200, /kelowna/i.test(q) ? [{ title: "Harvey Avenue, Kelowna, British Columbia", geometry: { type: "Point", coordinates: [-119.47, 49.882] } }] : []);
  }
  if (u.pathname === "/nrcan/geonames.json") {
    const lat = Number(u.searchParams.get("lat"));
    return send(200, { items: lat > 48 && lat < 60 ? [{ name: "Kelowna", links: { province: { href: "https://geogratis.gc.ca/services/geoname/en/codes/province/59" } } }] : [] });
  }
  return send(404, {});
}

const GEO_ENV = {
  CENSUS_GEOCODER_URL: `http://127.0.0.1:${GEO_PORT}/census`,
  NRCAN_GEOLOCATOR_URL: `http://127.0.0.1:${GEO_PORT}/nrcan/locate`,
  NRCAN_GEONAMES_URL: `http://127.0.0.1:${GEO_PORT}/nrcan/geonames.json`,
  GEOCODER_RETRY_MS: "0",
};

function start(script, cwd, env, marker) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [script], { cwd, env: { ...process.env, ...env } });
    let seen = "";
    p.stdout.on("data", (d) => { seen += d; if (seen.includes(marker)) resolve(p); });
    p.stderr.on("data", (d) => process.stderr.write(d));
    p.on("exit", (c) => reject(new Error(`${script} exited ${c}`)));
    procs.push(p);
  });
}

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-packs-"));
  HUB_DIR = dir;
  const catalog = catalogLib.load();
  const db = dbLib.open({ dataDir: dir });
  const now = new Date("2026-10-04T06:00:00Z");
  await collectOnce(db, catalog, { now, dataDir: dir, env: { BEA_API_KEY: "k", PMIC_SEC_USER_AGENT: "t t@example.com", PMIC_NVD_GAP_MS: "0", CONGRESS_API_KEY: "k", SAM_API_KEY: "k", SAM_DAILY_CALLS: "1000", DOL_API_KEY: "stub-dol-key", EIA_API_KEY: "k" }, fetchImpl: makeFetch(catalog, { now, blsMirrorsFred: true }) });
  db.close();
  geoServer = require("node:http").createServer(geoStub);
  await new Promise((ok) => geoServer.listen(GEO_PORT, "127.0.0.1", ok));
  await start("server.js", path.join(__dirname, ".."), { PORT: String(HUB_PORT), PMIC_DATA_DIR: dir, PMIC_API_TOKEN: "hub-token", PMIC_INGEST_TOKEN: "" }, '"listening":true');
  for (const b of BUNDLES) {
    await start("server.js", path.join(__dirname, "..", "packs"), { PORT: String(PORTS[b]), PACK_FILE: `bundles/${b}.json`, PMIC_HUB_URL: `http://127.0.0.1:${HUB_PORT}`, PMIC_API_TOKEN: "hub-token", ...GEO_ENV }, '"listening":true');
  }
});

after(() => { for (const p of procs) p.kill(); if (geoServer) geoServer.close(); });

async function call(bundle, method, route, body) {
  const res = await fetch(`http://127.0.0.1:${PORTS[bundle]}${route}`, { method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json();
  assert.ok(json && typeof json === "object" && !Array.isArray(json), `${route} must answer a JSON object`);
  assert.ok(res.status < 500, `${route} answered ${res.status}`);
  return { status: res.status, json };
}

function checkBrief(b, bundle) {
  assert.equal(b.service, bundle);
  assert.equal(b.status, "ok", `${b.vertical}: ${b.summary}`);
  assert.ok(Number.isInteger(b.score) && b.score >= 0 && b.score <= 100, `${b.vertical} score ${b.score}`);
  assert.ok(typeof b.summary === "string" && b.summary.length > 20);
  assert.ok(b.label);
  assert.ok(Array.isArray(b.risk_flags));
  assert.ok(b.confidence && Number.isInteger(b.confidence.score));
  assert.ok(b.citations.length > 0 && b.citations.every((c) => /^https:\/\//.test(c.url)), `${b.vertical} citations`);
}

test("probes: version, health and the PSM healthz path", async () => {
  for (const b of BUNDLES) {
    assert.deepEqual((await call(b, "GET", "/v1/version")).json, { service: b, version: require(`../packs/bundles/${b}.json`).version });
    for (const p of ["/v1/health", "/healthz"]) {
      const h = await call(b, "GET", p);
      assert.equal(h.status, 200);
      assert.equal(h.json.status, "ok");
    }
  }
});

test("macro bundle: every vertical is a scored, cited brief", async () => {
  const list = (await call("pmic-macro-signals", "POST", "/v1/verticals", {})).json;
  assert.equal(list.count, 27, "imf-outlook retired 2026-12-13");
  for (const id of ["housing", "consumer", "country-risk", "health-systems", "education", "yield-curve", "bank-health", "global-rates-fx"]) assert.ok(list.verticals.some((v) => v.id === id), `batch 2 vertical ${id}`);
  for (const v of list.verticals) {
    const r = await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: v.id });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    if (v.kind === "country_table") {
      assert.equal(r.json.status, "ok");
      if (v.id === "state-labor") { // PNF 2026-10-13: labels name no single state; the state is in each row
        assert.deepEqual(r.json.metrics.map((m) => m.label), ["Unemployment rate (BLS LAUS, SA)", "Nonfarm payroll employment (BLS CES, SA)"]);
        assert.ok(r.json.metrics.every((m) => m.rows.length > 1 && m.rows.every((row) => row.name || row.country)));
      }
      assert.ok(r.json.country_scores.length >= 7);
      assert.ok(r.json.metrics.every((m) => m.rows.every((row, i) => row.rank === i + 1)));
      continue;
    }
    checkBrief(r.json, "pmic-macro-signals");
    const members = require("../packs/bundles/pmic-macro-signals.json").verticals.find((x) => x.id === v.id).members.length;
    assert.ok(r.json.inputs.length >= 2 && r.json.inputs.length + r.json.watch.length >= Math.min(3, members), `${v.id} inputs`);
    // The stub hub has one scoring pass, so there is no stored score from 90 days ago yet.
    assert.equal(r.json.trend_basis, "input_trends");
    const words = require("../packs/bundles/pmic-macro-signals.json").verticals.find((x) => x.id === v.id).trend_words;
    assert.ok(["steady", words.up, words.down].includes(r.json.trend), `${v.id} trend ${r.json.trend}`);
  }
  const rates = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "rates" })).json;
  assert.equal(typeof rates.curve.inverted, "boolean");
  assert.ok(rates.inputs.some((m) => m.scoring === "percentile_inverted"), "neutral rate series are read as tightness");
  for (const m of rates.inputs.filter((x) => x.scoring && x.scoring.startsWith("percentile"))) {
    assert.ok(m.summary.includes(`Scored ${m.score}/100 in this brief`), `${m.series_id}: text must quote the brief's score, not the hub's`);
    assert.ok(!/Composite \d+\/100/.test(m.summary), `${m.series_id}: hub composite left in the text`);
  }
  const commodities = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "commodities" })).json;
  assert.ok(commodities.watch.some((m) => m.series_id === "fred:IQ"), "neutral members without a direction are watch items");
  const de = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "global-compare", countries: ["us", "de"] })).json;
  assert.equal(de.country_scores.length, 2);
});

test("macro overview and inflation calculator", async () => {
  const o = (await call("pmic-macro-signals", "POST", "/v1/overview", {})).json;
  assert.equal(o.count, 27);
  assert.ok(o.briefs.every((b) => b.status === "ok"));
  const range = (await call("pmic-macro-signals", "POST", "/v1/inflation/adjust", { amount: 100, from: "1990-01" }));
  assert.equal(range.status, 400);
  assert.equal(range.json.error.code, "out_of_range");
  const m = range.json.error.message.match(/(\d{4}-\d{2}) to (\d{4}-\d{2})/);
  const r = await call("pmic-macro-signals", "POST", "/v1/inflation/adjust", { amount: 100, from: m[1] });
  assert.equal(r.status, 200);
  assert.equal(r.json.to, m[2]);
  assert.ok(r.json.adjusted > 0 && r.json.citation_url.includes("CPIAUCSL"));
});

test("fed consensus: prediction market, bond market and data side by side (plan 3.2)", async () => {
  const r = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "fed-consensus" })).json;
  checkBrief(r, "pmic-macro-signals");
  const f = r.fed_consensus;
  // The stub's next meeting is October (hold 93.7%, small hike odds), so the market leans to no change.
  assert.equal(f.prediction_market.meeting, "Fed Decision in October?");
  assert.equal(f.prediction_market.most_likely, "No change");
  assert.equal(f.prediction_market.lean, "hold");
  assert.ok(Math.abs(f.prediction_market.p_cut + f.prediction_market.p_hold + f.prediction_market.p_hike - 1) < 0.001);
  assert.equal(f.prediction_market.stale, Date.now() - Date.parse(f.prediction_market.observed_at) > 48 * 3600000, "stale follows the 48 h rule (the test hub collected on 2026-10-04)");
  assert.ok(/^https:\/\/polymarket\.com\/event\//.test(f.prediction_market.url));
  assert.ok(Number.isFinite(f.bond_market.policy_rate_pct) && Number.isFinite(f.bond_market.treasury_2y_pct));
  assert.equal(f.bond_market.spread_2y_minus_policy_bp, Math.round((f.bond_market.treasury_2y_pct - f.bond_market.policy_rate_pct) * 100));
  assert.ok(["cut", "hold", "hike"].includes(f.bond_market.lean));
  assert.equal(f.data.score, r.score);
  assert.ok(["aligned", "mixed", "diverging"].includes(f.agreement));
  assert.ok(f.summary.startsWith("Prediction market: Fed Decision in October? priced for no change"));
  assert.deepEqual(r.upcoming_events.map((e) => e.detail.title), ["Fed Decision in October?", "Fed Decision in December?"], "soonest first, past meeting gone");
  assert.deepEqual(r.inputs.map((m) => m.series_id).sort(), ["fred:CPILFESL", "fred:PAYEMS", "fred:UNRATE"], "the score reads the data only");
});

test("Polymarket odds: credited in the Fed brief and served nowhere else", async () => {
  const M = "pmic-macro-signals";
  const r = (await call(M, "POST", "/v1/brief", { vertical: "fed-consensus" })).json;
  const a = r.fed_consensus.prediction_market.attribution;
  assert.match(a, /Polymarket/);
  assert.match(a, /not affiliated with, endorsed by or sponsored by Polymarket/);
  assert.match(a, /not forecasts.*not investment advice/);
  assert.ok(Number.isFinite(r.fed_consensus.prediction_market.p_hold), "the brief still carries the odds");
  for (const route of ["/v1/signals", "/v1/catalog"]) {
    const no = await call(M, "POST", route, { source_id: "polymarket" });
    assert.equal(no.status, 400, route);
    assert.equal(no.json.error.code, "out_of_scope", route);
    assert.ok(!no.json.error.valid.includes("polymarket"), route);
    const byEntity = await call(M, "POST", route, { entity_id: "us-fomc" });
    assert.ok(!(byEntity.json.series || byEntity.json.signals || []).some((s) => s.series_id.startsWith("polymarket:")), `${route} by entity`);
  }
  for (const route of ["/v1/signal", "/v1/explain"]) {
    const no = await call(M, "POST", route, { series_id: "polymarket:p_hike" });
    assert.equal(no.status, 400, route);
    assert.equal(no.json.error.code, "unknown_series", route);
  }
  const all = (await call(M, "POST", "/v1/catalog", {})).json.series;
  assert.ok(all.length > 0 && !all.some((s) => s.series_id.startsWith("polymarket:")));
  const card = JSON.parse(require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "packs", "ops", M, "card.json"), "utf8"));
  assert.match(card.description, /not affiliated with, endorsed by or sponsored by Polymarket/);
});

test("fed consensus leans and agreement, from the numbers alone", () => {
  const V = require("../packs/lib/verticals");
  const m = (id, v) => ({ series_id: id, value: { current: v } });
  const ev = (implied, observed) => [{ event_type: "fed_decision_market", detail: { title: "Fed Decision in March?", implied_change_bp: implied, p_cut: 0.6, p_hold: 0.4, p_hike: 0, outcomes: [{ outcome: "25 bps decrease", p: 0.6 }, { outcome: "No change", p: 0.4 }], observed_at: observed, url: "https://polymarket.com/event/x" } }];
  const now = Date.parse("2027-03-01T00:00:00Z");
  const cutBoth = V.fedConsensus({ score: 65, label: "data lean toward cuts" }, [m("fred:DFF", 4.33), m("fred:DGS2", 3.9)], ev(-15, "2027-02-28T12:00:00Z"), now);
  assert.deepEqual([cutBoth.prediction_market.lean, cutBoth.bond_market.lean, cutBoth.data.lean, cutBoth.agreement], ["cut", "cut", "cut", "aligned"]);
  assert.equal(cutBoth.bond_market.spread_2y_minus_policy_bp, -43);
  const split = V.fedConsensus({ score: 30, label: "data lean toward hikes" }, [m("fred:DFF", 4.33), m("fred:DGS2", 3.9)], ev(-15, "2027-02-20T00:00:00Z"), now);
  assert.equal(split.agreement, "diverging");
  assert.equal(split.prediction_vs_bond, "aligned");
  assert.equal(split.prediction_market.stale, true, "odds older than 48 h");
  const thin = V.fedConsensus({ score: null, label: null }, [m("polymarket:implied_change_bp", 2)], [], now);
  assert.deepEqual([thin.prediction_market.lean, thin.bond_market.lean, thin.data.lean, thin.agreement], ["hold", null, null, null], "falls back to the snapshot series; no guesses");
});

test("company bundle: fundamentals and filing risk need a covered entity", async () => {
  for (const v of ["fundamentals", "filing-risk"]) {
    const r = await call("pmic-company-signals", "POST", "/v1/brief", { vertical: v, entity_id: "PFE" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    checkBrief(r.json, "pmic-company-signals");
    assert.equal(r.json.entity.entity_id, "pfe");
  }
  const jpm = (await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "fundamentals", entity_id: "jpm" })).json;
  assert.ok(!jpm.inputs.some((m) => m.series_id === "sec:JPM:current_ratio"), "metrics a bank does not report are left out, not counted missing");
  assert.equal((await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "fundamentals" })).json.error.code, "invalid_input");
  assert.equal((await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "fundamentals", entity_id: "tsla" })).json.error.code, "unknown_entity");
  const o = (await call("pmic-company-signals", "POST", "/v1/overview", { entity_id: "msft" })).json;
  assert.equal(o.count, 14);
  assert.equal((await call("pmic-company-signals", "POST", "/v1/events", {})).status, 400, "company events need an entity");
  const ev = await call("pmic-company-signals", "POST", "/v1/events", { entity_id: "aapl", limit: 5 });
  assert.equal(ev.status, 200);
  assert.ok(ev.json.events.every((e) => e.entity_id === "aapl"));
  // 0.9.0: every answer says what it searched, per source.
  assert.equal(ev.json.searched.filters.entity_id, "aapl");
  assert.equal(ev.json.searched.filters.limit, 5);
  assert.ok(ev.json.searched.sources.some((s) => s.source_id === "sec"), "SEC is searched for a company");
  assert.ok(!ev.json.searched.sources.some((s) => s.source_id === "openfda"), "openFDA is only searched for pharma companies");
  for (const s of ev.json.searched.sources) {
    assert.ok(["checked_ok", "empty", "stale", "failed"].includes(s.status), JSON.stringify(s));
    assert.equal(typeof s.events_returned, "number");
  }
  // An empty answer still lists the sources and says nothing matched.
  const none = (await call("pmic-company-signals", "POST", "/v1/events", { entity_id: "aapl", event_type: "no_such_type" })).json;
  assert.equal(none.count, 0);
  assert.ok(none.searched.sources.length >= 1);
  assert.ok(none.searched.notes.some((n) => /No events matched/.test(n)));
  // A misspelt field is refused, not ignored.
  const typo = await call("pmic-company-signals", "POST", "/v1/events", { entity: "aapl" });
  assert.equal(typo.status, 400);
  assert.match(typo.json.error.message, /unknown field\(s\): entity/);
  const pfe = (await call("pmic-pharma-signals", "POST", "/v1/events", { entity_id: "pfe" })).json;
  assert.deepEqual(pfe.searched.sources.map((s) => s.source_id).sort(), ["ctgov", "fdamfg", "fdawl", "openfda"]);
  assert.equal((await call("pmic-pharma-signals", "POST", "/v1/events", { entity: "pfe" })).status, 400, "pharma refuses the typo too");
});

test("company batch 2: insider activity, balance sheet and peer ranking", async () => {
  const ins = (await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "insider-activity", entity_id: "aapl" })).json;
  checkBrief(ins, "pmic-company-signals");
  assert.equal(ins.inputs[0].series_id, "sec:AAPL:insider_form4_weekly");
  assert.equal(ins.inputs[0].scoring, "percentile_inverted", "more insider filings than usual reads as a lower score");
  assert.ok(ins.recent_events.every((e) => ["insider_form4", "ownership_13d"].includes(e.event_type)), "only insider and 13D events are listed");
  const bs = (await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "balance-sheet", entity_id: "msft" })).json;
  checkBrief(bs, "pmic-company-signals");
  assert.ok(bs.inputs.some((m) => m.series_id === "sec:MSFT:long_term_debt"));
  const peer = (await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "peer-ranking", entity_id: "nvda" })).json;
  checkBrief(peer, "pmic-company-signals");
  assert.ok(peer.peers.length >= 10, "ranks the covered companies");
  assert.deepEqual(peer.peers.map((p) => p.position), peer.peers.map((_, i) => i + 1));
  assert.equal(peer.position, peer.peers.find((p) => p.entity_id === "nvda").position);
  for (const m of peer.metrics) {
    assert.ok(m.rows.every((r, i) => r.rank === i + 1));
    assert.equal(m.rows[0].score, 100);
    assert.equal(m.rows[m.rows.length - 1].score, 0);
  }
  assert.equal((await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "peer-ranking" })).json.error.code, "invalid_input");
});

test("batch 2.2: twelve federal contractors, resolved by any identifier, ranked against all 26", async () => {
  const b = "pmic-company-signals";
  const list = (await call(b, "POST", "/v1/verticals", {})).json;
  assert.ok(list.verticals.some((v) => v.id === "peer-ranking"));
  // Lockheed Martin by LEI, CUSIP, ISIN, CIK and name; all resolve to lmt.
  for (const id of ["DPRBOZP0K5RM2YE8UU08", "539830109", "US5398301094", "0000936468", "Lockheed Martin"]) {
    const r = await call(b, "POST", "/v1/brief", { vertical: "fundamentals", entity_id: id });
    assert.equal(r.status, 200, `${id}: ${JSON.stringify(r.json).slice(0, 300)}`);
    assert.equal(r.json.entity.entity_id, "lmt", id);
    assert.equal(r.json.entity.identifiers.lei, "DPRBOZP0K5RM2YE8UU08");
  }
  for (const t of ["rtx", "gd", "ba", "noc", "hii", "mck", "cor", "hum", "bah", "saic", "caci"]) {
    const r = (await call(b, "POST", "/v1/brief", { vertical: "fundamentals", entity_id: t })).json;
    checkBrief(r, b);
  }
  const peer = (await call(b, "POST", "/v1/brief", { vertical: "peer-ranking", entity_id: "noc" })).json;
  assert.ok(peer.peers.length > 14, `ranked against the new companies too: ${peer.peers.length}`);
  assert.ok(peer.peers.some((p) => p.entity_id === "lmt") && peer.peers.some((p) => p.entity_id === "aapl"));
  // Skipped metrics stay out: Boeing reports no buybacks since 2024.
  const ret = (await call(b, "POST", "/v1/brief", { vertical: "shareholder-returns", entity_id: "ba" })).json;
  assert.ok(![...(ret.inputs || []), ...(ret.watch || [])].some((m) => /buybacks/.test(m.series_id)));
  // McKesson is a drug distributor, not a pharma pack company.
  const mck = await call("pmic-pharma-signals", "POST", "/v1/brief", { vertical: "company-safety", entity_id: "MCK" });
  assert.equal(mck.status, 400);
});

test("peer table: rank positions, polarity and too few metrics", () => {
  const V = require("../packs/lib/verticals");
  const sig = (id, v) => ({ status: "ok", entity: { entity_id: id, name: id.toUpperCase() }, metric: { label: "M", unit: "ratio", polarity: 1 }, value: { current: v, transformed: v, as_of: "2026-06-30" }, provenance: { citation_url: "https://www.sec.gov/x" } });
  const vertical = { id: "p", title: "Peer", labels: { high: "leader", mid: "mid", low: "laggard" }, metrics: [{ metric: "a", polarity: 1 }, { metric: "b", polarity: -1 }] };
  const by = new Map([["a", [sig("x", 3), sig("y", 2), sig("z", 1)]], ["b", [sig("x", 3), sig("y", 2), sig("z", 1)]]]);
  const out = V.peerTable(vertical, by, { horizon: "365d", entity: { entity_id: "y", name: "Y" }, peers: ["x", "y", "z"] });
  assert.equal(out.score, 50);
  assert.equal(out.metrics[1].rows[0].entity_id, "z", "polarity -1 ranks the lowest value first");
  const lone = V.peerTable(vertical, new Map([["a", [sig("x", 3), sig("y", 2)]]]), { horizon: "365d", entity: { entity_id: "z", name: "Z" }, peers: ["x", "y", "z"] });
  assert.equal(lone.status, "insufficient_data");
  assert.equal(lone.score, null);
});

test("macro batch 2: yield curve, bank health, euro rates and metals", async () => {
  const yc = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "yield-curve" })).json;
  checkBrief(yc, "pmic-macro-signals");
  assert.deepEqual(Object.keys(yc.term_structure.yields_pct), ["1m", "3m", "1y", "2y", "5y", "10y", "30y"]);
  assert.equal(typeof yc.term_structure.inverted_10y_3m, "boolean");
  assert.ok(yc.watch.some((m) => m.series_id === "fred:DGS30"), "tenor yields are watch items");
  const bank = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "bank-health" })).json;
  checkBrief(bank, "pmic-macro-signals");
  assert.ok(bank.inputs.some((m) => m.series_id === "fdic:failures_quarterly") && bank.inputs.some((m) => m.series_id === "cfpb:complaints_total_monthly"));
  assert.ok(bank.recent_events.length > 0 && bank.recent_events.every((e) => e.event_type === "bank_failure"));
  const eu = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "global-rates-fx" })).json;
  checkBrief(eu, "pmic-macro-signals");
  assert.equal(eu.inputs.find((m) => m.series_id === "ecb:FM.B.U2.EUR.4F.KR.DFR.LEV").scoring, "percentile_inverted", "a higher ECB rate reads as tighter");
  assert.equal(eu.watch.filter((m) => m.series_id.startsWith("ecb:EXR.")).length, 5);
  const com = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "commodities" })).json;
  assert.ok(com.inputs.some((m) => m.series_id === "pinksheet:aluminum" && m.value.current > 0));
  assert.ok(com.watch.some((m) => m.series_id === "pinksheet:gold" && m.value.current > 0), "gold from the Pink Sheet workbook");
});

test("company and pharma batch 2: insider dollar values, public attention, clinical pipeline", async () => {
  const ins = (await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "insider-activity", entity_id: "nvda" })).json;
  checkBrief(ins, "pmic-company-signals");
  assert.ok(ins.inputs.some((m) => m.series_id === "sec:NVDA:insider_sell_value_weekly" && m.weight === 2));
  const att = (await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "public-attention", entity_id: "jnj" })).json;
  checkBrief(att, "pmic-company-signals");
  assert.deepEqual(att.inputs.map((m) => m.series_id).sort(), ["wikimedia:JNJ:edits_weekly", "wikimedia:JNJ:pageviews_weekly"]);
  const ct = (await call("pmic-pharma-signals", "POST", "/v1/brief", { vertical: "clinical-pipeline", entity_id: "pfe" })).json;
  checkBrief(ct, "pmic-pharma-signals");
  assert.ok(ct.inputs.some((m) => m.series_id === "ctgov:PFE:trial_starts_monthly"));
  assert.ok(ct.watch.some((m) => m.series_id === "ctgov:PFE:trial_completions_monthly"));
  assert.ok(ct.recent_events.length > 0 && ct.recent_events.every((e) => e.event_type === "trial_stopped"));
  const pfeOnly = (await call("pmic-pharma-signals", "POST", "/v1/signals", { entity_id: "pfe", limit: 100 })).json;
  assert.ok(pfeOnly.signals.length > 0 && pfeOnly.signals.every((x) => x.entity.entity_id === "pfe"), "an entity filter is not widened by the bundle's scope");
});

test("public sector bundle: recalls, political money and federal spending", async () => {
  const b = "pmic-public-sector-signals";
  const list = (await call(b, "POST", "/v1/verticals", {})).json;
  assert.deepEqual(list.verticals.map((v) => v.id), ["product-recalls", "political-money", "federal-spending", "natural-hazards", "cyber-threat", "disease-activity", "hazard-exposure", "wildfire-activity", "climate-anomaly", "travel-demand", "rulemaking", "medicare-providers", "legislation", "environmental-compliance", "nonprofit-finance", "public-procurement", "international-procurement", "international-business-health"]);
  for (const v of list.verticals) checkBrief((await call(b, "POST", "/v1/brief", { vertical: v.id, ...(v.id === "hazard-exposure" ? { entity_id: "us-tx" } : {}) })).json, b);
  const rec = (await call(b, "POST", "/v1/brief", { vertical: "product-recalls" })).json;
  assert.equal(rec.inputs.length, 6);
  assert.ok(rec.recent_events.length > 0 && rec.recent_events.every((e) => ["product_recall", "vehicle_recall"].includes(e.event_type)));
  const fed = (await call(b, "POST", "/v1/brief", { vertical: "federal-spending" })).json;
  assert.ok(fed.watch.some((m) => m.series_id === "usaspending:obligations_dod_monthly"), "agencies are watch items");
  assert.ok(fed.watch.some((m) => m.series_id === "fred:MTSR133FMS"), "receipts are a watch item");
  const o = (await call(b, "POST", "/v1/overview", {})).json;
  assert.equal(o.count, 17);
  const sig = (await call(b, "POST", "/v1/signals", { limit: 200 })).json;
  assert.ok(sig.signals.every((x) => /^(cpsc|nhtsa|openfda:food|fec|lda|usaspending|fred:MTS|fema|usgs|nws|cisa|nvd|cdc|nifc|noaa|tsa|fedreg|cms|congress|echo|irs990|sam|canadabuys|nfip|stormev|eqcanada|eccc|cwfis|ukgov|ted|austender|eurostat|asic)/.test(x.series_id)), "only public sector series");
  assert.equal((await call(b, "POST", "/v1/signal", { series_id: "fred:UNRATE" })).json.error.code, "unknown_series");
  assert.equal((await call(b, "POST", "/v1/events", {})).status, 404, "no raw events route");
});

test("batch 3 verticals: every one is a scored, cited brief", async () => {
  for (const id of ["treasury-demand", "energy-supply", "trade-flows", "business-formation"]) {
    const r = await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: id });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    checkBrief(r.json, "pmic-macro-signals");
  }
  const td = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "treasury-demand" })).json;
  assert.ok(td.inputs.some((m) => m.series_id === "treasury:bid_to_cover_monthly"));
  assert.ok(Array.isArray(td.recent_events) && td.recent_events.every((e) => e.event_type === "weak_treasury_auction"), "only weak auctions are listed");
  const energy = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "energy-supply" })).json;
  assert.equal(energy.inputs.find((m) => m.series_id === "fred:GASREGW").direction, -1, "pump prices read as tightness");
  assert.ok(energy.watch.some((m) => m.series_id === "eia:WPULEUS3"));
  for (const id of ["earnings-quality"]) {
    const r = await call("pmic-company-signals", "POST", "/v1/brief", { vertical: id, entity_id: "aapl" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    checkBrief(r.json, "pmic-company-signals");
  }
  const shortages = (await call("pmic-pharma-signals", "POST", "/v1/brief", { vertical: "drug-shortages" })).json;
  checkBrief(shortages, "pmic-pharma-signals");
  assert.ok(shortages.recent_events.length > 0 && shortages.recent_events.every((e) => e.event_type === "drug_shortage"), "shortages, not recalls or approvals");
  for (const id of ["natural-hazards", "cyber-threat", "disease-activity"]) {
    const r = await call("pmic-public-sector-signals", "POST", "/v1/brief", { vertical: id });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    checkBrief(r.json, "pmic-public-sector-signals");
  }
  const hazards = (await call("pmic-public-sector-signals", "POST", "/v1/brief", { vertical: "natural-hazards" })).json;
  assert.ok(hazards.recent_events.some((e) => e.event_type === "disaster_declaration") && hazards.recent_events.some((e) => e.event_type === "earthquake"));
  const cyber = (await call("pmic-public-sector-signals", "POST", "/v1/brief", { vertical: "cyber-threat" })).json;
  assert.ok(cyber.recent_events.every((e) => e.event_type === "exploited_vulnerability"));
});

test("pharma bundle: market and company briefs", async () => {
  checkBrief((await call("pmic-pharma-signals", "POST", "/v1/brief", { vertical: "drug-market" })).json, "pmic-pharma-signals");
  const c = (await call("pmic-pharma-signals", "POST", "/v1/brief", { vertical: "company-safety", entity_id: "lly" })).json;
  checkBrief(c, "pmic-pharma-signals");
  const ids = c.inputs.map((m) => m.series_id).sort();
  assert.deepEqual(ids, ["openfda:LLY:adverse_event_reports_weekly", "openfda:LLY:approvals_weekly", "openfda:LLY:drug_recalls_weekly"], "recalls, adverse events and approvals are scored");
  assert.deepEqual(c.watch.map((m) => m.series_id), ["openfda:LLY:label_updates_weekly"]);
  assert.ok(Array.isArray(c.recent_events));
  // aapl is in the registry but not in the pharma pack (2026-12-06: was unknown_entity).
  const notCovered = (await call("pmic-pharma-signals", "POST", "/v1/brief", { vertical: "company-safety", entity_id: "aapl" })).json.error;
  assert.equal(notCovered.code, "entity_not_covered");
  assert.match(notCovered.message, /Apple/);
  assert.deepEqual(notCovered.valid, ["pfe", "lly", "jnj"]);
});

// Batch 1.1 (2026-12-06): the master entity registry. Two packs resolve the same company, whichever
// identifier the caller holds, to one entity_id and report the same LEI and CIK for it.
test("entity registry: company and pharma packs resolve any identifier of Pfizer to pfe", async () => {
  const hubCall = async (body) => {
    const res = await fetch(`http://127.0.0.1:${HUB_PORT}/v1/resolve`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer hub-token" }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  const one = await hubCall({ id: "765LHXWGK1KXCLTFYQ30" });
  assert.equal(one.status, 200);
  assert.equal(one.json.entity_id, "pfe");
  assert.equal(one.json.matched_on, "lei");
  assert.equal(one.json.entity.identifiers.cik, "0000078003");
  assert.equal(one.json.entity.identifiers.isin, "US7170811035");
  assert.match(one.json.entity.identifier_sources.lei.licence, /CC0/);
  const many = (await hubCall({ ids: ["PFE", "78003", "717081103", "US7170811035", "registration:RA000602:383418", "Pfizer Inc.", "Janssen", "TSLA"] })).json;
  assert.deepEqual(many.resolved.map((r) => [r.entity_id, r.matched_on]), [["pfe", "entity_id"], ["pfe", "cik"], ["pfe", "cusip"], ["pfe", "isin"], ["pfe", "registration"], ["pfe", "name"], ["jnj", "name"]]);
  assert.deepEqual(many.unresolved.map((r) => [r.input, r.code]), [["TSLA", "unknown_identifier"]]);
  const bad = await hubCall({ id: "no such company" });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, "unknown_identifier");
  assert.equal((await hubCall({ ids: [] })).status, 400);
  assert.equal((await hubCall({ id: "x", scheme: "ssn" })).status, 400);

  const ids = ["765LHXWGK1KXCLTFYQ30", "0000078003", "US7170811035", "Pfizer"];
  for (const input of ids) {
    const co = (await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "fundamentals", entity_id: input })).json;
    const ph = (await call("pmic-pharma-signals", "POST", "/v1/brief", { vertical: "company-safety", entity_id: input })).json;
    for (const [b, bundle] of [[co, "pmic-company-signals"], [ph, "pmic-pharma-signals"]]) {
      checkBrief(b, bundle);
      assert.equal(b.entity.entity_id, "pfe", `${bundle} ${input}`);
      assert.deepEqual(b.entity.identifiers, { lei: "765LHXWGK1KXCLTFYQ30", cik: "0000078003", isin: "US7170811035" });
      assert.equal(b.entity_resolution.entity_id, "pfe");
      assert.equal(b.entity_resolution.input, input);
    }
  }
  // The pack's own id answers as before, with no resolution block.
  const plain = (await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "fundamentals", entity_id: "pfe" })).json;
  assert.equal(plain.entity_resolution, undefined);
  // Events, overview and evidence packet take the same identifiers.
  const ev = (await call("pmic-pharma-signals", "POST", "/v1/events", { entity_id: "0000078003" })).json;
  assert.ok(ev.events.every((e) => e.entity_id === "pfe"));
  assert.equal(ev.entity_resolution.matched_on, "cik");
  const ov = (await call("pmic-company-signals", "POST", "/v1/overview", { entity_id: "765LHXWGK1KXCLTFYQ30" })).json;
  assert.equal(ov.entity.entity_id, "pfe");
  assert.equal(ov.entity_resolution.matched_on, "lei");
  const pk = (await call("pmic-pharma-signals", "POST", "/v1/evidence-packet", { entity_id: "US7170811035" })).json;
  assert.equal(pk.subject.entity_id, "pfe");
  assert.equal(pk.entity_resolution.matched_on, "isin");
  // Unknown and not-covered stay 400s.
  assert.equal((await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "fundamentals", entity_id: "549300XXXXXXXXXXXX00" })).json.error.code, "unknown_entity");
});

test("raw routes stay inside each bundle's scope; bad input is a 400", async () => {
  const s = (await call("pmic-pharma-signals", "POST", "/v1/signals", { limit: 50 })).json;
  assert.ok(s.count > 0 && s.signals.every((x) => /^(openfda|ctgov|bls|fdawl|fdamfg):/.test(x.series_id)));
  assert.ok(s.signals.every((x) => !x.series_id.startsWith("openfda:food:")), "food recalls belong to the public sector bundle");
  assert.equal((await call("pmic-pharma-signals", "POST", "/v1/signal", { series_id: "fred:UNRATE" })).json.error.code, "unknown_series");
  assert.equal((await call("pmic-macro-signals", "POST", "/v1/signal", { series_id: "fred:UNRATE" })).status, 200);
  assert.equal((await call("pmic-macro-signals", "POST", "/v1/signals", { source_id: "sec" })).json.error.code, "out_of_scope");
  const fred = (await call("pmic-macro-signals", "POST", "/v1/signals", { source_id: "fred", sort: "confidence", limit: 5 })).json;
  assert.ok(fred.signals.every((x) => x.series_id.startsWith("fred:")));
  assert.equal((await call("pmic-macro-signals", "POST", "/v1/events", {})).status, 404, "macro bundle sells no events route");
  for (const body of [[1], { vertical: "nope" }, { vertical: "labor", horizon: "2d" }, { vertical: "global-compare", countries: "us" }]) {
    assert.equal((await call("pmic-macro-signals", "POST", "/v1/brief", body)).status, 400, JSON.stringify(body));
  }
  for (const body of [{ amount: -1, from: "2026-01" }, { amount: 5, from: "2026-13" }, { amount: "5", from: "2026-01" }]) {
    assert.equal((await call("pmic-macro-signals", "POST", "/v1/inflation/adjust", body)).status, 400, JSON.stringify(body));
  }
});

test("batch 4 verticals: every one is a scored, cited brief", async () => {
  const plain = {
    "pmic-macro-signals": ["pokt-network-health", "supply-chain-pressure", "food-inflation", "economic-calendar"],
    "pmic-pharma-signals": ["device-safety", "drug-prices", "fda-enforcement"],
    "pmic-public-sector-signals": ["wildfire-activity", "climate-anomaly", "travel-demand", "rulemaking", "medicare-providers", "legislation", "environmental-compliance", "nonprofit-finance"],
  };
  for (const [bundle, ids] of Object.entries(plain)) {
    for (const id of ids) {
      const r = await call(bundle, "POST", "/v1/brief", { vertical: id });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      checkBrief(r.json, bundle);
    }
  }
  for (const id of ["shareholder-returns", "interest-coverage", "investment-cycle", "settlement-fails", "institutional-ownership"]) {
    const r = await call("pmic-company-signals", "POST", "/v1/brief", { vertical: id, entity_id: "msft" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    checkBrief(r.json, "pmic-company-signals");
  }
  const climate = (await call("pmic-public-sector-signals", "POST", "/v1/brief", { vertical: "climate-anomaly" })).json;
  assert.ok(climate.inputs.every((m) => m.scoring === "unusualness_inverted"), "departures score as closeness to normal");
  const rules = (await call("pmic-public-sector-signals", "POST", "/v1/brief", { vertical: "rulemaking" })).json;
  assert.equal(rules.inputs.length, 3, "neutral counts read as activity");
  assert.ok(rules.recent_events.length > 0 && rules.recent_events.every((e) => e.event_type === "significant_rule"));
  const states = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "state-labor" })).json;
  assert.equal(states.status, "ok");
  assert.equal(states.country_scores.length, 12);
  assert.match(states.summary, /^12 states /);
  assert.ok(states.citations.every((c) => c.source === "fred"));
  const two = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "state-labor", countries: ["us-ca", "us-tx"] })).json;
  assert.equal(two.country_scores.length, 2);
  const cal = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "economic-calendar" })).json;
  assert.ok(cal.inputs.length >= 6 && cal.inputs.every((m) => m.scoring === "unusualness_inverted"));
  assert.ok(cal.upcoming_events.length > 0, "the next major releases");
  assert.ok(cal.upcoming_events.every((e, i, a) => e.severity === "high" && (i === 0 || a[i - 1].event_time <= e.event_time)), "major only, soonest first");
  const cli = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "leading-indicators" })).json;
  assert.equal(cli.status, "ok");
  assert.equal(cli.country_scores.length, 8);
  assert.ok(cli.citations.every((c) => c.source === "oecd"));
  const fda = (await call("pmic-pharma-signals", "POST", "/v1/brief", { vertical: "fda-enforcement" })).json;
  assert.ok(fda.recent_events.length > 0 && fda.recent_events.every((e) => e.event_type === "warning_letter"));
  const laws = (await call("pmic-public-sector-signals", "POST", "/v1/brief", { vertical: "legislation" })).json;
  assert.ok(laws.recent_events.every((e) => e.event_type === "public_law"));
  // Batch 2.1 (2026-12-06): public procurement, US and Canada.
  const proc = (await call("pmic-public-sector-signals", "POST", "/v1/brief", { vertical: "public-procurement" })).json;
  checkBrief(proc, "pmic-public-sector-signals");
  assert.equal(proc.inputs.length, 8, JSON.stringify(proc.inputs.map((m) => m.series_id)));
  assert.ok(proc.watch.some((m) => m.series_id === "canadabuys:award_value_monthly"), "Canadian award value is a watch item");
  assert.ok(proc.recent_events.length > 0, "the largest awards are listed");
  assert.ok(proc.citations.some((c) => c.source === "sam") && proc.citations.some((c) => c.source === "canadabuys"));
  const pk = await call("pmic-public-sector-signals", "POST", "/v1/evidence-packet", { entity_id: "ca-procurement" });
  assert.equal(pk.status, 200, JSON.stringify(pk.json));
  assert.ok(pk.json.items.length > 0 && pk.json.items.every((i) => i.source_id === "canadabuys"));
  // imf-outlook was retired (2026-12-13): callers are pointed at global-compare, which now lists debt.
  const imf = await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "imf-outlook" });
  assert.equal(imf.status, 400);
  assert.equal(imf.json.error.code, "retired_vertical", JSON.stringify(imf.json));
  assert.equal(imf.json.error.use, "global-compare");
  const gc = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "global-compare" })).json;
  assert.ok(gc.metrics.some((m) => m.metric === "government_debt_pct_gdp" || m.metric_name === "government_debt_pct_gdp"), JSON.stringify(gc.metrics).slice(0, 300));
  const jpm = (await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "interest-coverage", entity_id: "jpm" })).json;
  assert.ok(jpm.status !== "ok" || jpm.inputs.every((m) => !/interest_expense/.test(m.series_id)), "banks have no interest expense input");
});

test("selftest: every bundle passes end to end", async () => {
  for (const b of BUNDLES) {
    const r = await call(b, "GET", "/v1/selftest");
    assert.equal(r.status, 200, `${b}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.pass, true);
  }
  const c = (await call("pmic-company-signals", "GET", "/v1/selftest")).json;
  assert.ok(c.results.filter((x) => x.entity_id).every((x) => ["msft", "aapl", "pfe"].includes(x.entity_id)));
});

test("crypto bundle: every vertical scores; tools answer; no third-party price data in scope", async () => {
  const b = "pmic-crypto-signals";
  const list = (await call(b, "POST", "/v1/verticals", {})).json;
  assert.deepEqual(list.verticals.map((v) => v.id), ["stablecoin-supply", "crypto-liquidity", "futures-positioning", "crypto-prices", "network-fees", "pokt-network-health", "pokt-staking", "bridge-flows", "defi-leverage", "dao-treasuries", "corporate-treasuries"]);
  for (const v of list.verticals) checkBrief((await call(b, "POST", "/v1/brief", { vertical: v.id })).json, b);
  const st = (await call(b, "POST", "/v1/brief", { vertical: "stablecoin-supply" })).json;
  assert.ok(st.inputs.some((m) => m.series_id === "chainrpc:usdt_supply:tron"));
  const fees = (await call(b, "POST", "/v1/brief", { vertical: "network-fees" })).json;
  assert.ok(fees.watch.some((m) => m.series_id === "chainrpc:block_fullness:eth"));
  const sig = (await call(b, "POST", "/v1/signals", { limit: 200 })).json;
  assert.ok(sig.signals.length > 0 && sig.signals.every((x) => /^(chainrpc|cftc|pokt|sectreasury):/.test(x.series_id)));
  const a = await call(b, "POST", "/v1/tools/address", { address: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed" });
  assert.equal(a.status, 200);
  assert.equal(a.json.valid, true);
  const u = await call(b, "POST", "/v1/tools/units", { amount: "2.5", from: "pokt", to: "upokt" });
  assert.equal(u.json.result, "2500000");
  assert.equal((await call(b, "POST", "/v1/tools/units", { amount: "x", from: "eth", to: "wei" })).status, 400);
  assert.equal((await call("pmic-macro-signals", "POST", "/v1/tools/address", { address: "x" })).status, 404, "tools only on the crypto bundle");
});

// Strict JSON Schema subset (type, enum, minimum, maximum, properties, items). OpenAPI 3.0's
// "nullable" is ignored on purpose, as plain JSON Schema validators in gateways ignore it.
function schemaErrors(schema, v, at = "$") {
  const errs = [];
  const typeOk = (t) => (t === "null" ? v === null : t === "integer" ? Number.isInteger(v) : t === "number" ? typeof v === "number" : t === "array" ? Array.isArray(v) : t === "object" ? v !== null && typeof v === "object" && !Array.isArray(v) : typeof v === t);
  // A type list (["integer", "null"]) passes if any member matches, as in JSON Schema.
  if (schema.type && !(Array.isArray(schema.type) ? schema.type.some(typeOk) : typeOk(schema.type))) return [`${at}: ${JSON.stringify(v)} is not ${[].concat(schema.type).join(" or ")}`];
  if (schema.enum && !schema.enum.includes(v)) errs.push(`${at}: ${JSON.stringify(v)} not in enum`);
  if (schema.minimum !== undefined && v < schema.minimum) errs.push(`${at}: below minimum`);
  if (schema.maximum !== undefined && v > schema.maximum) errs.push(`${at}: above maximum`);
  if (schema.required && v && typeof v === "object") for (const k of schema.required) if (!(k in v)) errs.push(`${at}.${k}: missing`);
  if (schema.properties && v && typeof v === "object") for (const [k, s] of Object.entries(schema.properties)) if (k in v) errs.push(...schemaErrors(s, v[k], `${at}.${k}`));
  if (schema.items && Array.isArray(v)) v.forEach((x, i) => errs.push(...schemaErrors(schema.items, x, `${at}[${i}]`)));
  return errs;
}

test("the published Brief schemas reject a non-null score, label or trend_basis of the wrong type (PNF, 2026-10-07)", () => {
  for (const b of BUNDLES) {
    const portal = require(`../packs/ops/${b}/portal-descriptor.json`).outputSchema;
    const brief = require(`../packs/ops/${b}/openapi.json`).components.schemas.Brief;
    const good = require(`../packs/ops/${b}/portal-descriptor.json`).example.responseSummary;
    for (const schema of [portal, brief]) {
      assert.deepEqual(schemaErrors(schema, good), [], `${b}: the example must pass`);
      assert.deepEqual(schemaErrors(schema, { ...good, score: null, label: null, trend_basis: null }), [], `${b}: nulls must pass`);
    }
    // Only the portal descriptor can type a nullable field; the openapi spec leaves the type off.
    for (const bad of [{ score: "59" }, { score: 59.5 }, { score: 101 }, { score: -1 }, { label: 5 }, { trend_basis: true }]) {
      assert.notDeepEqual(schemaErrors(portal, { ...good, ...bad }), [], `${b}: ${JSON.stringify(bad)} must fail`);
    }
    assert.ok(!JSON.stringify(require(`../packs/ops/${b}/openapi.json`)).includes('"nullable"'), `${b}: openapi.json must not use nullable`);
  }
});

test("every brief, for every company and horizon, matches the declared Brief schema strictly", async () => {
  for (const b of BUNDLES) {
    const spec = require(`../packs/ops/${b}/openapi.json`);
    const brief = spec.components.schemas.Brief;
    const portal = require(`../packs/ops/${b}/portal-descriptor.json`);
    // A gateway may derive its response schema from the listing's example, so the example must be
    // a valid answer too (a string where the real answer has an object made every call fail).
    assert.deepEqual(schemaErrors(portal.outputSchema, portal.example.responseSummary), [], `${b} example`);
    const bundle = require(`../packs/bundles/${b}.json`);
    for (const v of bundle.verticals) {
      const entities = ["entity_composite", "entity_events", "entity_distress", "peer_table"].includes(v.kind) ? bundle.entities : [null];
      for (const e of entities) {
        for (const horizon of ["7d", "30d", "90d", "365d"]) {
          const r = await call(b, "POST", "/v1/brief", { vertical: v.id, horizon, ...(e ? { entity_id: e } : {}) });
          assert.equal(r.status, 200);
          assert.deepEqual(schemaErrors(brief, r.json), [], `${b} ${v.id} ${e || ""} ${horizon}`);
          assert.deepEqual(schemaErrors(portal.outputSchema, r.json), [], `portal ${b} ${v.id} ${e || ""} ${horizon}`);
        }
      }
    }
  }
});

test("every route's answer, and an error, passes the portal outputSchema (PNF applies one schema per service, 2026-12-07)", async () => {
  for (const b of BUNDLES) {
    const portal = require(`../packs/ops/${b}/portal-descriptor.json`);
    const bundle = require(`../packs/bundles/${b}.json`);
    const ent = (bundle.entities || [])[0];
    const plain = bundle.verticals.find((v) => !["entity_composite", "entity_events", "entity_distress", "peer_table"].includes(v.kind)) || bundle.verticals[0];
    const cat = (await call(b, "POST", "/v1/catalog", {})).json;
    const sid = JSON.stringify(cat).match(/"series_id":"([^"]+)"/)[1];
    const bodies = {
      "POST /v1/brief": { vertical: plain.id, ...(plain === bundle.verticals.find((v) => v.kind !== "composite") && ent ? { entity_id: ent } : {}) },
      "POST /v1/overview": ent && !bundle.verticals.some((v) => !["entity_composite", "entity_events", "entity_distress", "peer_table"].includes(v.kind)) ? { entity_id: ent } : {},
      "POST /v1/signals": { limit: 5 }, "POST /v1/signal": { series_id: sid }, "POST /v1/explain": { series_id: sid },
      "POST /v1/events": { entity_id: ent, limit: 5 }, "POST /v1/evidence-packet": { entity_id: ent },
      "POST /v1/inflation/adjust": { amount: 100, from: "2026-01" }, "POST /v1/tools/address": { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" },
      "POST /v1/tools/units": { amount: "1.5", from: "eth", to: "gwei" },
      "POST /v1/changes": { entity_id: ent, since: "2026-01-01" },
      "POST /v1/correlate": { entity_id: "aapl", since: "365d" },
    };
    for (const m of Object.keys(portal.methods)) {
      const [method, route] = m.split(" ");
      const r = await call(b, method, route, method === "GET" ? undefined : bodies[m] || {});
      assert.deepEqual(schemaErrors(portal.outputSchema, r.json), [], `${b} ${m} (HTTP ${r.status})`);
    }
    const bad = await call(b, "POST", "/v1/brief", { vertical: "no-such-vertical" });
    assert.equal(bad.status, 400);
    assert.deepEqual(schemaErrors(portal.outputSchema, bad.json), [], `${b} error body`);
  }
});

test("inputs the hub has never collected are pending, not missing", () => {
  const V = require("../packs/lib/verticals");
  const cur = (id, status, score) => ({ series_id: id, status, metric: { label: id, polarity: 1 }, composite_score: score, percentile: 50, trend: "flat", confidence: { score: 90 }, risk_flags: [] });
  const vertical = { id: "x", title: "X", labels: { high: "h", mid: "m", low: "l" } };
  const members = [
    V.scoreMember({ weight: 2 }, cur("a", "ok", 70), null),
    V.scoreMember({ weight: 2 }, cur("b", "no_data", null), null),
    V.scoreMember({ weight: 1 }, cur("c", "no_data", null), null),
  ];
  const out = V.combine(vertical, members, { horizon: "90d" });
  assert.equal(out.status, "ok");
  assert.equal(out.score, 70);
  assert.ok(out.risk_flags.includes("inputs_pending"));
  assert.deepEqual(out.pending_inputs.map((p) => p.series_id), ["b", "c"]);
  assert.equal(out.coverage.inputs, 1);
});

// The shared `verified` block (pocket-agentic-envelope/1, docs/envelope/): on every brief, overview, events and
// address answer of every bundle, valid against the repo schema, copied from the answer (never changing it).
test("verified: every brief, overview, events and address answer carries a valid shared block", async () => {
  const ENV = path.join(__dirname, "..", "..", "docs", "envelope");
  assert.equal(fs.readFileSync(path.join(__dirname, "..", "packs", "lib", "verified-core.js"), "utf8"), fs.readFileSync(path.join(ENV, "verified-core.js"), "utf8"), "packs/lib/verified-core.js must be an unchanged copy");
  const { validate } = await import(require("node:url").pathToFileURL(path.join(ENV, "validate.mjs")).href);
  const schema = JSON.parse(fs.readFileSync(path.join(ENV, "pocket-agentic-envelope-v3.schema.json"), "utf8"));
  const ok = (v, what) => { assert.ok(v, `${what}: verified missing`); assert.deepEqual(validate(schema, v), [], what); };
  for (const b of BUNDLES) {
    const bundle = require(`../packs/bundles/${b}.json`);
    for (const v of bundle.verticals) {
      const entities = ["entity_composite", "entity_events", "entity_distress", "peer_table"].includes(v.kind) ? bundle.entities : [null];
      for (const e of entities) {
        const r = await call(b, "POST", "/v1/brief", { vertical: v.id, ...(e ? { entity_id: e } : {}) });
        const x = r.json.verified;
        ok(x, `${b} ${v.id} ${e || ""}`);
        assert.equal(x.service, b);
        assert.equal(x.service_version, bundle.version);
        assert.equal(x.route, "/v1/brief");
        assert.equal(x.assessment.native_status, r.json.status);
        assert.equal(x.assessment.score, r.json.score ?? null);
        assert.equal(x.assessment.scale, null, "PMIC scores read against the vertical's labels");
        if (e) assert.match(x.subject.id, /^(company:(sec-cik:\d{10}|pmic:[a-z0-9]+)|jurisdiction:iso-3166-2:(US|CA)-[A-Z]{2}|market:eia-930:[A-Z0-9]+)$/);
        else assert.equal(x.subject.id, `topic:pmic-${b.replace(/^pmic-/, "").replace(/-signals$/, "")}:${v.id}`);
        assert.ok(x.evidence.length > 0 || !(r.json.citations || []).length, `${b} ${v.id}: cited sources become evidence`);
      }
    }
    const ov = await call(b, "POST", "/v1/overview", {});
    if (ov.status === 200) {
      ok(ov.json.verified, `${b} overview`);
      assert.equal(ov.json.verified.evidence_more.route, "/v1/brief");
    }
  }
  // Companies are keyed by their SEC CIK (owner, 2026-11-11).
  const fund = (await call("pmic-company-signals", "POST", "/v1/overview", { entity_id: "aapl" })).json.verified;
  assert.equal(fund.subject.id, "company:sec-cik:0000320193");
  assert.equal(fund.subject.identifiers.ticker, "AAPL");
  const ev = await call("pmic-company-signals", "POST", "/v1/events", { entity_id: "aapl" });
  ok(ev.json.verified, "company events");
  assert.equal(ev.json.verified.subject.id, "company:sec-cik:0000320193");
  assert.equal(ev.json.verified.assessment.label, `${ev.json.events.length} event${ev.json.events.length === 1 ? "" : "s"}`);
  const ph = await call("pmic-pharma-signals", "POST", "/v1/events", {});
  ok(ph.json.verified, "pharma events");
  // Country tables link the countries asked for.
  const mac = require("../packs/bundles/pmic-macro-signals.json").verticals.find((v) => v.kind === "country_table");
  if (mac) {
    const ct = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: mac.id, countries: ["us", "de"] })).json.verified;
    assert.deepEqual(ct.subject.links.map((l) => [l.rel, l.id]), [["covers", "jurisdiction:iso3166:us"], ["covers", "jurisdiction:iso3166:de"]]);
  }
  const addr = await call("pmic-crypto-signals", "POST", "/v1/tools/address", { address: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045" });
  ok(addr.json.verified, "address tool");
  assert.equal(addr.json.verified.subject.id, "wallet:evm-address:0xd8da6bf26964af9d7eed9e03e53415d37aa96045");
  // Errors carry no block.
  const bad = await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "nope" });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.verified, undefined);
});

// Batch 1.3 (2026-12-06): envelope v3. Evidence items carry the publisher's authority type, the raw payload's
// SHA-256 and retrieval time from the hub, and the signed cross-check status; findings are the headline and each
// input, with materiality from the input's share of the weight.
test("verified v3: graded evidence and material findings on briefs, events and packets", async () => {
  const VF = require("../packs/lib/verified");
  for (const s of require("../config/sources.json").sources) assert.ok(VF.AUTHORITY[s.source_id], `authority type for ${s.source_id}`);
  const r = (await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "fundamentals", entity_id: "765LHXWGK1KXCLTFYQ30" })).json;
  const v = r.verified;
  assert.equal(v.schema, "pocket-agentic-envelope/3");
  assert.equal(v.subject.identifiers.lei, "765LHXWGK1KXCLTFYQ30", "the LEI is in the shared block too");
  assert.equal(v.subject.identifiers.sec_cik, "0000078003");
  assert.ok(v.subject.identifiers.isin);
  const sec = v.evidence.filter((e) => e.source_ref.startsWith("sec:"));
  assert.ok(sec.length && sec.every((e) => e.authority_type === "issuer_disclosure"));
  assert.ok(sec.some((e) => /^sha256:[0-9a-f]{64}$/.test(e.content_hash) && e.retrieved_at), "the hub's raw hash and fetch time reach the evidence");
  const attest = new Map(r.attestation.series.map((x) => [x.series_id, x.verification_status]));
  for (const e of v.evidence) if (attest.has(e.source_ref)) assert.equal(e.verification_status, attest.get(e.source_ref), e.source_ref);
  const [head, ...rest] = v.findings;
  assert.equal(head.finding_id, "headline");
  assert.equal(head.statement, r.summary);
  assert.equal(head.materiality, "high");
  assert.deepEqual(head.confidence, r.confidence);
  assert.deepEqual(head.evidence_refs, v.evidence.map((e) => e.source_ref));
  const scored = r.inputs.filter((m) => m.score !== null);
  const total = scored.reduce((a, m) => a + m.weight, 0);
  const inputs = rest.filter((f) => f.finding_id.startsWith("input:"));
  assert.equal(inputs.length, scored.length);
  for (const f of inputs) {
    const m = scored.find((x) => `input:${x.series_id}` === f.finding_id);
    const share = m.weight / total;
    assert.equal(f.materiality, share >= 0.25 ? "high" : share >= 0.1 ? "medium" : "low", f.finding_id);
    assert.deepEqual(f.evidence_refs, [m.series_id]);
    assert.equal(f.coverage.sources_cited, 1);
    assert.equal(f.verification_status, { valid: "verified", invalid: "conflicted", missing: "unverified", stale: "unverified" }[attest.get(m.series_id)] || "unknown", f.finding_id);
  }
  // Events: medium and high severity events are findings; each cites its own evidence item.
  const ev = (await call("pmic-pharma-signals", "POST", "/v1/events", { entity_id: "pfe" })).json;
  // One finding per cited record: events that share a source URL (one filing, several events) share it.
  const material = new Set(ev.events.filter((e) => ["medium", "high"].includes(e.severity) && e.source_url).map((e) => e.source_url));
  assert.ok(material.size > 0);
  assert.equal(ev.verified.findings.length, Math.min(material.size, 20));
  assert.ok(ev.verified.findings.every((f) => ["high", "medium"].includes(f.materiality)));
  const highs = new Set(ev.events.filter((e) => e.severity === "high").map((e) => e.source_url));
  for (const f of ev.verified.findings) assert.equal(f.materiality, highs.has(f.evidence_refs[0]) ? "high" : "medium", "a record takes its highest severity");
  for (const f of ev.verified.findings) assert.ok(ev.verified.evidence.some((e) => e.source_ref === f.evidence_refs[0]));
  // The evidence packet: raw_sha256 rides beside each item, outside evidence_hash.
  const pk = (await call("pmic-pharma-signals", "POST", "/v1/evidence-packet", { entity_id: "pfe" })).json;
  assert.equal(pk.verified.schema, "pocket-agentic-envelope/3");
  for (const i of pk.items) {
    const { evidence_hash, raw_sha256, ...item } = i;
    assert.equal(evidence_hash, require("crypto").createHash("sha256").update(JSON.stringify(item)).digest("hex"), "evidence_hash unchanged by raw_sha256");
    assert.ok(raw_sha256 === null || /^[0-9a-f]{64}$/.test(raw_sha256));
  }
});

// Batch 1.2 (2026-12-06): every entity answer from the packs lands in the hub's snapshot history, keyed on the
// registry's entity_id, one row per changed answer.
test("entity history: pack answers about one company are recorded once per change, from both packs", async () => {
  const hubPost = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${HUB_PORT}${route}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer hub-token" }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  const waitFor = async (fn) => { for (let i = 0; i < 50; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } return null; };
  const kindRows = async (service, kind) => (await hubPost("/v1/history", { entity_id: "jnj", service_id: service, kind })).json.snapshots;

  await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "balance-sheet", entity_id: "549300G0CFPGEF6X2043", horizon: "90d" });
  await call("pmic-pharma-signals", "POST", "/v1/brief", { vertical: "company-safety", entity_id: "Janssen", horizon: "90d" });
  const co = await waitFor(async () => { const r = await kindRows("pmic-company-signals", "brief:balance-sheet:90d"); return r.length ? r : null; });
  const ph = await waitFor(async () => { const r = await kindRows("pmic-pharma-signals", "brief:company-safety:90d"); return r.length ? r : null; });
  assert.ok(co && ph, "both packs recorded a snapshot for jnj");
  assert.ok(co.every((r) => r.integrity === "ok"));

  // The same question again (by ticker this time) is the same answer: no new version, seen once more.
  // (Earlier tests may already have asked it, so compare against the counts before.)
  const before = co[0].seen_count;
  await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "balance-sheet", entity_id: "jnj", horizon: "90d" });
  const again = await waitFor(async () => { const r = await kindRows("pmic-company-signals", "brief:balance-sheet:90d"); return r[0] && r[0].seen_count === before + 1 ? r : null; });
  assert.ok(again, "an unchanged answer moves seen_count");
  assert.equal(again.length, co.length, "and adds no version");

  // Overview and the default evidence packet are recorded too; a filtered packet is not.
  await call("pmic-pharma-signals", "POST", "/v1/overview", { entity_id: "jnj" });
  await call("pmic-pharma-signals", "POST", "/v1/evidence-packet", { entity_id: "jnj" });
  await call("pmic-pharma-signals", "POST", "/v1/evidence-packet", { entity_id: "jnj", kinds: ["drug_recall"] });
  const all = await waitFor(async () => { const h = (await hubPost("/v1/history", { entity_id: "Johnson & Johnson" })).json; return h.coverage && h.coverage.length >= 4 ? h : null; });
  assert.ok(all, "overview and evidence packet recorded");
  const kinds = all.coverage.map((c) => `${c.service_id} ${c.kind}`);
  for (const k of ["pmic-company-signals brief:balance-sheet:90d", "pmic-pharma-signals brief:company-safety:90d", "pmic-pharma-signals evidence-packet:default", "pmic-pharma-signals overview:90d"]) assert.ok(kinds.includes(k), k);
  assert.ok(!kinds.some((k) => /evidence-packet:(?!default)/.test(k)), "a filtered packet is not recorded");
  assert.equal(all.entity.identifiers.lei, "549300G0CFPGEF6X2043");
  // The stored answer is the answer, minus the per-call fields.
  const at = (await hubPost("/v1/history", { entity_id: "jnj", service_id: "pmic-company-signals", at: new Date().toISOString() })).json.snapshots[0];
  assert.equal(at.payload.entity.entity_id, "jnj");
  assert.ok(!("verified" in at.payload) && !("entity_resolution" in at.payload));
  // A history read needs the hub token, like every hub route.
  const anon = await fetch(`http://127.0.0.1:${HUB_PORT}/v1/history`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ entity_id: "jnj" }) });
  assert.equal(anon.status, 401);
});

// Build 3 (2026-11-14): POST /v1/evidence-packet on the company, pharma and public-sector packs.
test("evidence packet: dated, cited events per entity with per-source coverage, paging and filters", async () => {
  const ENV = path.join(__dirname, "..", "..", "docs", "envelope");
  const { validate } = await import(require("node:url").pathToFileURL(path.join(ENV, "validate.mjs")).href);
  const schema = JSON.parse(fs.readFileSync(path.join(ENV, "pocket-agentic-envelope-v3.schema.json"), "utf8"));

  // A pharma company in the company pack: SEC plus the three pharma sources, each with a coverage line.
  const pfe = await call("pmic-company-signals", "POST", "/v1/evidence-packet", { entity_id: "pfe" });
  assert.equal(pfe.status, 200);
  assert.equal(pfe.json.service, "pmic-company-signals");
  assert.equal(pfe.json.subject.entity_id, "pfe");
  assert.deepEqual(pfe.json.coverage.map((c) => c.source_id), ["sec", "openfda", "ctgov", "fdawl", "warn", "dolwhd", "dolosha", "doj", "ftc", "cpsc"]);
  assert.ok(pfe.json.items_total > 50 && pfe.json.items_returned === 50 && pfe.json.next_cursor === "50");
  assert.ok(pfe.json.window.days === 366);
  const dates = pfe.json.items.map((i) => i.date);
  assert.deepEqual(dates, [...dates].sort().reverse(), "newest first");
  for (const i of pfe.json.items) {
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(i.date) && i.kind && i.title && /^https?:\/\//.test(i.url) && /^[0-9a-f]{64}$/.test(i.evidence_hash), JSON.stringify(i));
    assert.ok(["sec", "openfda", "ctgov", "fdawl"].includes(i.source_id));
  }
  assert.equal(Object.values(pfe.json.kinds_found).reduce((a, b) => a + b, 0), pfe.json.items_total);
  assert.deepEqual(validate(schema, pfe.json.verified), [], "pfe verified");
  assert.equal(pfe.json.verified.route, "/v1/evidence-packet");
  assert.equal(pfe.json.verified.subject.kind, "company");

  // The second page continues the first; the packet hash covers every page.
  const page2 = await call("pmic-company-signals", "POST", "/v1/evidence-packet", { entity_id: "pfe", cursor: "50" });
  assert.equal(page2.json.items[0].evidence_hash !== pfe.json.items[0].evidence_hash, true);
  assert.ok(page2.json.items[0].date <= pfe.json.items[49].date);
  assert.equal(page2.json.packet_hash, pfe.json.packet_hash);

  // kinds and q narrow the packet; kinds_found still describes the whole window.
  const recalls = await call("pmic-company-signals", "POST", "/v1/evidence-packet", { entity_id: "pfe", kinds: ["drug_recall", "warning_letter"] });
  assert.ok(recalls.json.items_total >= 1 && recalls.json.items.every((i) => ["drug_recall", "warning_letter"].includes(i.kind)));
  assert.notEqual(recalls.json.packet_hash, pfe.json.packet_hash);
  const q = await call("pmic-company-signals", "POST", "/v1/evidence-packet", { entity_id: "pfe", q: "Unavailable" });
  assert.ok(q.json.items_total >= 1 && q.json.items.every((i) => `${i.title} ${JSON.stringify(i.fields)}`.toLowerCase().includes("unavailable")));

  // A non-pharma company: SEC, the workforce sources (6.1) and the distress sources (6.2), no claim that openFDA was checked.
  const aapl = await call("pmic-company-signals", "POST", "/v1/evidence-packet", { entity_id: "aapl", max_items: 5 });
  assert.deepEqual(aapl.json.coverage.map((c) => c.source_id), ["sec", "warn", "dolwhd", "dolosha", "doj", "ftc", "cpsc"]);
  assert.ok(aapl.json.items.every((i) => ["sec", "warn", "dolwhd", "dolosha", "doj", "ftc", "cpsc"].includes(i.source_id)) && aapl.json.items_returned === 5);

  // Pharma pack: the drug market, from openFDA only; a sector entity is a topic, not a company.
  const mkt = await call("pmic-pharma-signals", "POST", "/v1/evidence-packet", { entity_id: "us-drug-market" });
  assert.equal(mkt.status, 200);
  assert.deepEqual(mkt.json.coverage.map((c) => c.source_id), ["openfda"]);
  assert.equal(mkt.json.verified.subject.kind, "topic");
  assert.deepEqual(validate(schema, mkt.json.verified), [], "us-drug-market verified");
  // The pharma pack does not sell SEC filings (pmic-company-signals does).
  const pfePharma = await call("pmic-pharma-signals", "POST", "/v1/evidence-packet", { entity_id: "pfe" });
  assert.ok(pfePharma.json.items_total > 0 && pfePharma.json.items.every((i) => i.source_id !== "sec"));

  // Public-sector pack: laws from Congress.gov; hazards from FEMA and USGS.
  const laws = await call("pmic-public-sector-signals", "POST", "/v1/evidence-packet", { entity_id: "us-congress" });
  assert.equal(laws.status, 200);
  assert.ok(laws.json.items_total > 0 && laws.json.items.every((i) => i.kind === "public_law" && i.source_id === "congress"));
  const hz = await call("pmic-public-sector-signals", "POST", "/v1/evidence-packet", { entity_id: "us-hazards" });
  assert.deepEqual(hz.json.coverage.map((c) => c.source_id), ["fema", "usgs"]);

  // A window with nothing in it: every applicable source answers `empty`, nothing is dropped.
  const old = await call("pmic-public-sector-signals", "POST", "/v1/evidence-packet", { entity_id: "us-congress", from: "2025-12-01", to: "2025-12-02" });
  assert.equal(old.json.items_total, 0);
  assert.ok(old.json.coverage.every((c) => c.status === "empty" || c.status === "stale"));

  // Bad input is a 400 with a JSON error; packs without the block don't have the route.
  for (const [b, body, why] of [
    ["pmic-company-signals", {}, "no entity"],
    ["pmic-company-signals", { entity_id: "us-congress" }, "entity of another pack"],
    ["pmic-company-signals", { entity_id: "pfe", from: "2026-13-01" }, "bad date"],
    ["pmic-company-signals", { entity_id: "pfe", from: "2025-01-01", to: "2026-06-01" }, "window over 366 days"],
    ["pmic-company-signals", { entity_id: "pfe", to: "2999-01-01" }, "future"],
    ["pmic-company-signals", { entity_id: "pfe", kinds: [] }, "empty kinds"],
    ["pmic-company-signals", { entity_id: "pfe", kinds: ["Drug Recall"] }, "bad kind"],
    ["pmic-company-signals", { entity_id: "pfe", max_items: 51 }, "max_items"],
    ["pmic-company-signals", { entity_id: "pfe", cursor: "x" }, "cursor"],
  ]) {
    const r = await call(b, "POST", "/v1/evidence-packet", body);
    assert.equal(r.status, 400, why);
    assert.ok(r.json.error && r.json.error.code, why);
  }
  assert.equal((await call("pmic-macro-signals", "POST", "/v1/evidence-packet", { entity_id: "us-congress" })).status, 404);
});

test("evidence packet: coverage statuses, truncation and the window rules (unit)", () => {
  const EV = require("../packs/lib/evidence");
  const now = Date.parse("2026-11-14T12:00:00Z");
  const cfg = { entities: ["pfe", "aapl", "us-congress"], sources: [{ source_id: "sec" }, { source_id: "openfda", industry: "pharma" }, { source_id: "congress", entities: ["us-congress"] }] };
  assert.deepEqual(EV.sourcesFor(cfg, { entity_id: "aapl", industry: "tech" }), ["sec"]);
  assert.deepEqual(EV.sourcesFor(cfg, { entity_id: "pfe", industry: "pharma" }), ["sec", "openfda"]);

  const health = new Map([
    ["sec", { name: "SEC EDGAR", cadence_minutes: 360, last_success_at: "2026-11-14T06:00:00Z" }],
    ["openfda", { name: "openFDA", cadence_minutes: 1440, last_success_at: "2026-11-01T00:00:00Z" }],
  ]);
  assert.equal(EV.coverageLine("sec", 3, health, now).status, "checked_ok");
  assert.equal(EV.coverageLine("sec", 0, health, now).status, "empty");
  assert.equal(EV.coverageLine("openfda", 0, health, now).status, "stale");
  assert.equal(EV.coverageLine("ctgov", 0, health, now).status, "failed");
  // Hub mode: the hub's own fetch log is empty, so freshness is the Pi's last push and its open alerts.
  const hubHealth = new Map([["congress", { name: "Congress.gov", cadence_minutes: 1440, last_success_at: null }], ["fedreg", { name: "Federal Register", last_success_at: null }]]);
  const pushed = { received_at: "2026-11-14T09:00:00Z", open_alerts: [{ kind: "api_failure", source_id: "fedreg", last_seen: "2026-11-14T08:00:00Z" }, { kind: "stale", source_id: "congress" }] };
  assert.equal(EV.coverageLine("congress", 4, hubHealth, now, pushed).status, "checked_ok", "a data alert (stale series) is not a fetch failure");
  assert.equal(EV.coverageLine("congress", 4, hubHealth, now, pushed).collector_pushed_at, "2026-11-14T09:00:00Z");
  assert.equal(EV.coverageLine("congress", 0, hubHealth, now, pushed).status, "empty");
  assert.match(EV.coverageLine("fedreg", 2, hubHealth, now, pushed).note, /api_failure/);
  assert.equal(EV.coverageLine("fedreg", 2, hubHealth, now, pushed).status, "stale");
  assert.equal(EV.coverageLine("congress", 4, hubHealth, now, { received_at: "2026-11-10T00:00:00Z", open_alerts: [] }).status, "stale", "the Pi stopped pushing");
  assert.equal(EV.coverageLine("congress", 4, hubHealth, now, null).status, "failed");

  const input = EV.parseInput({ entity_id: "pfe" }, cfg, { now });
  assert.deepEqual([input.from, input.to, input.days], ["2025-11-14", "2026-11-14", 366]);
  assert.throws(() => EV.parseInput({ entity_id: "pfe", from: "2023-01-01", to: "2023-06-01" }, cfg, { now }), /at most 1095 days back/);

  const ev = (d, src = "sec", type = "filing_8k") => ({ source_id: src, event_type: type, event_time: d, title: `${type} ${d}`, severity: "low", source_url: "https://example.gov/x", detail: {}, fetch_time: "2026-11-14T00:00:00Z" });
  // A full hub list that still ends after `from` may be cut short: incomplete, with a note.
  const full = Array.from({ length: EV.HUB_LIMIT }, (_, i) => ev(new Date(now - i * 3600000).toISOString().slice(0, 10)));
  const p = EV.buildPacket({ input, entity: { entity_id: "pfe", industry: "pharma" }, cfg, lists: [full], health, now });
  assert.equal(p.complete, false);
  assert.ok(p.notes.some((n) => n.includes("at most 500")) && p.notes.some((n) => n.includes("openfda (stale)")));
  // Duplicates across kind lists count once; events outside the window or from other sources are left out.
  const q = EV.buildPacket({ input, entity: { entity_id: "pfe", industry: "pharma" }, cfg, lists: [[ev("2026-11-01"), ev("2025-01-01"), ev("2026-11-02", "congress", "public_law")], [ev("2026-11-01")]], health, now });
  assert.equal(q.items_total, 1);
  assert.deepEqual(q.coverage.map((c) => [c.source_id, c.status, c.items_in_window]), [["sec", "checked_ok", 1], ["openfda", "stale", 0]]);
  // The same events give the same hashes.
  const again = EV.buildPacket({ input, entity: { entity_id: "pfe", industry: "pharma" }, cfg, lists: [[ev("2026-11-01")]], health, now });
  assert.equal(again.packet_hash, q.packet_hash);
  assert.equal(again.items[0].evidence_hash, q.items[0].evidence_hash);
});

// Build 2 (2026-11-15): POST /v1/token-risk on the crypto pack, from the hub's token-risk replica.
test("token risk: covered, not_covered (queued) and out_of_scope tokens; bad input is a 400", async () => {
  const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "tokenrisk-batch.json"), "utf8"));
  const w = dbLib.open({ dataDir: HUB_DIR });
  require("../lib/tokenrisk").applyBatch(w, FIX.body, { publicKeyHex: FIX.public_key, now: new Date(Date.parse(FIX.built_at) + 60000) });
  w.close();
  const r = await call("pmic-crypto-signals", "POST", "/v1/token-risk", { tokens: [
    { chain: "eth", address: "0x" + "A0".repeat(20) },
    { chain: "base", address: "0x" + "b1".repeat(20) },
    { chain: "arbitrum", address: "0x" + "cc".repeat(20) },
    { chain: "solana", address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
  ] });
  assert.equal(r.status, 200);
  assert.equal(r.json.service, "pmic-crypto-signals");
  const [a, b, c, d] = r.json.results;
  assert.equal(a.verdict, "low");
  assert.ok(["ok", "stale"].includes(a.status));
  assert.equal(a.input.chain, "eth");
  assert.equal(b.verdict, "high");
  assert.equal(c.status, "not_covered");
  assert.equal(c.see.service, "pump-check");
  assert.equal(d.status, "out_of_scope");
  assert.match(r.json.disclaimer, /Not financial advice/);
  const ENV = path.join(__dirname, "..", "..", "docs", "envelope");
  const { validate } = await import(require("node:url").pathToFileURL(path.join(ENV, "validate.mjs")).href);
  const schema = JSON.parse(fs.readFileSync(path.join(ENV, "pocket-agentic-envelope-v3.schema.json"), "utf8"));
  assert.deepEqual(validate(schema, r.json.verified), []);
  assert.equal(r.json.verified.route, "/v1/token-risk");
  const single = await call("pmic-crypto-signals", "POST", "/v1/token-risk", { tokens: [{ chain: "base", address: "0x" + "b1".repeat(20) }] });
  assert.equal(single.json.verified.subject.kind, "asset");
  assert.deepEqual(validate(schema, single.json.verified), [], "one-token block (asset subject) is schema-valid (v2 added asset)");
  assert.equal(single.json.verified.method.id, "pmic-crypto-token-risk");
  assert.ok(single.json.verified.limitations.length >= 2);
  assert.equal(single.json.verified.assessment.label, "high");
  // The uncovered token is now in the hub's queue for the Pi's next run.
  const q = dbLib.open({ dataDir: HUB_DIR });
  assert.equal(q.prepare("SELECT count FROM tokenrisk_requests WHERE asset = ?").get("arbitrum:0x" + "cc".repeat(20)).count >= 1, true);
  q.close();
  for (const bad of [{}, { tokens: [] }, { tokens: [{ chain: "eth" }] }, { tokens: Array(11).fill({ chain: "eth", address: "0x" + "a0".repeat(20) }) }]) {
    assert.equal((await call("pmic-crypto-signals", "POST", "/v1/token-risk", bad)).status, 400);
  }
  assert.equal((await call("pmic-company-signals", "POST", "/v1/token-risk", { tokens: [{ chain: "eth", address: "0x" + "a0".repeat(20) }] })).status, 404);
});

// 0.10.x: every 4xx says how to fix the call: valid values where they are known, a sample of real
// series ids, and a working example body for the route. A wrong path lists the real routes.
test("errors carry machine-readable hints and a working example", async () => {
  const b = "pmic-crypto-signals";
  const noVertical = await call(b, "POST", "/v1/brief", {});
  assert.equal(noVertical.status, 400);
  assert.equal(noVertical.json.error.code, "unknown_vertical");
  assert.equal(noVertical.json.error.field, "vertical");
  assert.ok(noVertical.json.error.valid.includes("crypto-prices"));
  assert.equal(noVertical.json.error.see, "POST /v1/verticals");
  assert.deepEqual(noVertical.json.error.example, { vertical: "stablecoin-supply", horizon: "30d" });
  const fixed = await call(b, "POST", "/v1/brief", noVertical.json.error.example);
  assert.equal(fixed.status, 200, "the example body works as sent");

  const noSeries = await call(b, "POST", "/v1/explain", {});
  assert.equal(noSeries.status, 400);
  assert.equal(noSeries.json.error.field, "series_id");
  assert.ok(noSeries.json.error.valid_count > 0 && noSeries.json.error.valid_sample.length > 0);
  const retry = await call(b, "POST", "/v1/explain", { series_id: noSeries.json.error.valid_sample[0] });
  assert.equal(retry.status, 200, "a sampled id answers");
  const unknown = await call(b, "POST", "/v1/signal", { series_id: "nope:nothing" });
  assert.equal(unknown.json.error.code, "unknown_series");
  assert.ok(unknown.json.error.valid_sample.length > 0);

  const units = await call(b, "POST", "/v1/tools/units", { amount: "1", from: "eth", to: "dollars" });
  assert.equal(units.status, 400);
  assert.ok(units.json.error.valid_units.includes("gwei"));
  assert.deepEqual(units.json.error.example, { amount: "1.5", from: "eth", to: "gwei" });
  assert.equal((await call(b, "POST", "/v1/tools/units", units.json.error.example)).status, 200);

  const sort = await call(b, "POST", "/v1/signals", { sort: "best" });
  assert.deepEqual(sort.json.error.valid, ["composite", "change", "abs_change", "confidence", "deviation"]);
  const horizon = await call(b, "POST", "/v1/brief", { vertical: "crypto-prices", horizon: "1y" });
  assert.deepEqual(horizon.json.error.valid, ["7d", "30d", "90d", "365d"]);

  const lost = await call(b, "POST", "/v1/scores", {});
  assert.equal(lost.status, 404);
  assert.ok(lost.json.error.routes.includes("POST /v1/brief") && lost.json.error.routes.includes("POST /v1/tools/units"));
  const odd = await call(b, "POST", "/v1/<b>x</b>", {});
  assert.ok(!odd.json.error.message.includes("<"), "the echoed path is stripped of markup");

  // Company: entity routes show an entity in their example.
  const ev = await call("pmic-company-signals", "POST", "/v1/events", { entity_id: "nope" });
  assert.equal(ev.status, 400);
  assert.ok(ev.json.error.example.entity_id);
});

// Batch 2.4 (2026-12-07): POST /v1/changes on the company and public-sector bundles, through a real hub.
test("changes: what changed since a date, scoped by the bundle, with a valid v3 block", async () => {
  const ENV = path.join(__dirname, "..", "..", "docs", "envelope");
  const { validate } = await import(require("node:url").pathToFileURL(path.join(ENV, "validate.mjs")).href);
  const schema = JSON.parse(fs.readFileSync(path.join(ENV, "pocket-agentic-envelope-v3.schema.json"), "utf8"));
  // The stub hub was filled on 2026-10-04, so a 365-day window holds every value as newly arrived.
  const c = await call("pmic-company-signals", "POST", "/v1/changes", { entity_id: "0000320193", since: "365d" });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  assert.equal(c.json.entity.entity_id, "aapl");
  assert.equal(c.json.entity_resolution.matched_on, "cik");
  assert.equal(c.json.summary.changed, true);
  assert.ok(c.json.data_changes.length > 0 && c.json.data_changes.every((d) => ["sec", "wikimedia", "secftd", "sec13f", "warn", "dolwhd", "dolosha", "doj", "ftc", "cpsc"].includes(d.source_id)), "only the bundle's sources");
  assert.ok(c.json.data_changes.every((d) => d.new_periods >= 1 && d.latest && "change_pct" in d));
  assert.ok(c.json.events.some((e) => e.source_id === "sec") && c.json.events.every((e) => ["sec", "warn", "dolwhd", "dolosha", "doj", "ftc", "cpsc"].includes(e.source_id)));
  assert.ok(Array.isArray(c.json.awards), "awards naming the company are included");
  assert.ok(Array.isArray(c.json.answer_changes));
  assert.deepEqual(validate(schema, c.json.verified), [], "company changes envelope");
  assert.equal(c.json.verified.route, "/v1/changes");
  assert.equal(c.json.verified.subject.id, "company:sec-cik:0000320193");
  // A window with nothing in it.
  const none = (await call("pmic-company-signals", "POST", "/v1/changes", { entity_id: "aapl", since: "2026-11-01", until: "2026-11-02" })).json;
  assert.equal(none.summary.changed, false);
  // Input errors are 400s with the reason.
  assert.equal((await call("pmic-company-signals", "POST", "/v1/changes", { entity_id: "aapl" })).status, 400);
  assert.equal((await call("pmic-company-signals", "POST", "/v1/changes", { entity_id: "aapl", since: "30d", horizon: "7d" })).status, 400);
  assert.equal((await call("pmic-company-signals", "POST", "/v1/changes", { entity_id: "us-procurement", since: "30d" })).status, 400);
  // Public sector: one of its topics, or any registry company's awards.
  const ps = await call("pmic-public-sector-signals", "POST", "/v1/changes", { entity_id: "us-procurement", since: "365d" });
  assert.equal(ps.status, 200, JSON.stringify(ps.json));
  assert.ok(ps.json.events.length > 0 && ps.json.events.every((e) => ["usaspending", "sam"].includes(e.source_id)));
  assert.ok(!("answer_changes" in ps.json), "public sector does not sell other services' answers");
  assert.deepEqual(validate(schema, ps.json.verified), [], "public-sector changes envelope");
  const co = await call("pmic-public-sector-signals", "POST", "/v1/changes", { entity_id: "LMT", since: "365d" });
  assert.equal(co.status, 200, JSON.stringify(co.json));
  assert.equal(co.json.entity.entity_id, "lmt");
  assert.deepEqual(co.json.data_changes, [], "a company's own SEC data is not in the public-sector scope");
  assert.ok(Array.isArray(co.json.awards));
  assert.deepEqual(validate(schema, co.json.verified), [], "public-sector company envelope");
  assert.equal((await call("pmic-macro-signals", "POST", "/v1/changes", { entity_id: "us", since: "30d" })).status, 404, "only bundles with a changes block");
});

// Batch 4.1 (2026-12-09): POST /v1/correlate on the company bundle, through a real hub.
test("correlate: clusters across domains with base rates, labelled correlation, with a valid v3 block", async () => {
  const ENV = path.join(__dirname, "..", "..", "docs", "envelope");
  const { validate } = await import(require("node:url").pathToFileURL(path.join(ENV, "validate.mjs")).href);
  const schema = JSON.parse(fs.readFileSync(path.join(ENV, "pocket-agentic-envelope-v3.schema.json"), "utf8"));
  const r = await call("pmic-company-signals", "POST", "/v1/correlate", { entity_id: "0000320193", since: "365d", window_days: 30 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.entity.entity_id, "aapl");
  assert.equal(r.json.entity_resolution.matched_on, "cik");
  assert.equal(r.json.window_days, 30);
  assert.match(r.json.interpretation, /not causation/);
  assert.ok(r.json.summary.signals >= 0 && ["none", "watch", "elevated"].includes(r.json.summary.early_warning.level));
  assert.ok(r.json.base_rates.companies >= 20);
  assert.ok(r.json.clusters.every((c) => c.domains.length >= 2 && /not evidence that one caused the other/.test(c.statement)));
  assert.deepEqual(validate(schema, r.json.verified), [], "correlate envelope");
  assert.equal(r.json.verified.route, "/v1/correlate");
  assert.equal(r.json.verified.subject.id, "company:sec-cik:0000320193");
  const no = await call("pmic-company-signals", "POST", "/v1/correlate", { entity_id: "us-procurement" });
  assert.equal(no.status, 400);
  assert.equal(no.json.error.code, "not_covered");
  assert.equal((await call("pmic-company-signals", "POST", "/v1/correlate", { entity_id: "aapl", window_days: 99 })).status, 400);
  assert.equal((await call("pmic-company-signals", "POST", "/v1/correlate", { entity_id: "aapl", extra: 1 })).status, 400);
  assert.equal((await call("pmic-macro-signals", "POST", "/v1/correlate", { entity_id: "aapl" })).status, 404, "only bundles with a correlate block");
});

// Batch 4.2 (2026-12-09): POST /v1/watch on the brief packs, through a real hub: brief and events targets, a refresh
// that checks them, the feed, and the input errors.
test("watch: brief and events targets on the company pack; topic briefs on macro; pharma gains /v1/changes", async () => {
  const c = await call("pmic-company-signals", "POST", "/v1/watch", { targets: [{ vertical: "filing-risk", entity_id: "0000320193" }, { entity_id: "LMT" }], label: "test" });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  assert.deepEqual(c.json.targets.map((t) => t.target), [{ vertical: "filing-risk", entity_id: "aapl" }, { entity_id: "lmt" }], "targets resolved by any identifier");
  assert.deepEqual(c.json.targets.map((t) => t.state), ["pending", "pending"]);
  const auth = { watch_id: c.json.watch_id, manage_token: c.json.manage_token };
  const r = await call("pmic-company-signals", "POST", "/v1/watch/refresh", auth);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.refreshed.map((x) => x.refreshed), [true, true], JSON.stringify(r.json.refreshed));
  assert.equal(r.json.targets[0].state, "checked");
  assert.equal(typeof r.json.targets[0].current.status, "string");
  const feed = (await call("pmic-company-signals", "POST", "/v1/watch/feed", auth)).json;
  assert.deepEqual(feed.events.map((e) => e.type), ["watch.created", "target.baseline", "target.baseline", "watch.ready"]);
  assert.equal(feed.events[0].service, "pmic-company-signals");
  const health = (await call("pmic-company-signals", "GET", "/v1/health")).json;
  assert.ok(health.watches.watches_active >= 1);

  // Topic briefs on a pack without entities; an events target needs /v1/changes.
  const macroV = require("../packs/bundles/pmic-macro-signals.json").verticals[0].id;
  const m = await call("pmic-macro-signals", "POST", "/v1/watch", { targets: [{ vertical: macroV }] });
  assert.equal(m.status, 200, JSON.stringify(m.json));
  assert.equal((await call("pmic-macro-signals", "POST", "/v1/watch", { targets: [{ entity_id: "us" }] })).status, 400, "macro watches briefs only");
  assert.equal((await call("pmic-macro-signals", "POST", "/v1/watch", { targets: [{ vertical: macroV, entity_id: "aapl" }] })).status, 400, "a topic brief takes no entity_id");
  assert.equal((await call("pmic-company-signals", "POST", "/v1/watch", { targets: [{ vertical: "no-such" }] })).status, 400);
  assert.equal((await call("pmic-company-signals", "POST", "/v1/watch", { targets: [{ entity_id: "aapl", horizon: "7d" }] })).status, 400);
  assert.equal((await call("pmic-company-signals", "POST", "/v1/watch/status", { watch_id: c.json.watch_id, manage_token: "x" })).status, 400);

  // Pharma: /v1/changes for its companies and topics, and events targets on them.
  const ph = await call("pmic-pharma-signals", "POST", "/v1/changes", { entity_id: "pfe", since: "365d" });
  assert.equal(ph.status, 200, JSON.stringify(ph.json));
  assert.ok(ph.json.events.every((e) => ["openfda", "ctgov", "fdawl"].includes(e.source_id)));
  const pw = await call("pmic-pharma-signals", "POST", "/v1/watch", { targets: [{ entity_id: "pfe" }, { entity_id: "us-drug-market" }] });
  assert.equal(pw.status, 200, JSON.stringify(pw.json));
  assert.equal((await call("pmic-pharma-signals", "POST", "/v1/watch/delete", { watch_id: pw.json.watch_id, manage_token: pw.json.manage_token })).json.deleted, true);
});

test("workforce (Batch 6.1): a company brief from WARN, wage-and-hour and OSHA, with dated events in its packet", async () => {
  const r = await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "workforce", entity_id: "wmt" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  checkBrief(r.json, "pmic-company-signals");
  assert.ok(["stable", "normal", "stressed"].includes(r.json.label) || r.json.score === null, r.json.label);
  const ids = r.json.inputs.map((d) => d.series_id);
  for (const id of ["warn:wmt:workers_monthly", "dolwhd:wmt:backwages_monthly", "dolosha:wmt:inspections_monthly"]) assert.ok(ids.includes(id), JSON.stringify(ids));
  const kinds = new Set(r.json.recent_events.map((e) => e.event_type));
  assert.ok(kinds.has("wage_violation") && kinds.has("workplace_accident"), [...kinds].join(","));
  assert.ok(r.json.recent_events.every((e) => ["layoff_notice", "wage_violation", "workplace_accident"].includes(e.event_type)), "no SEC filings in the workforce list");

  const pk = (await call("pmic-company-signals", "POST", "/v1/evidence-packet", { entity_id: "wmt" })).json;
  assert.ok(pk.coverage.some((c) => c.source_id === "dolwhd") && pk.coverage.some((c) => c.source_id === "dolosha"), JSON.stringify(pk.coverage));
  const s = await call("pmic-company-signals", "POST", "/v1/signal", { series_id: "dolwhd:wmt:backwages_monthly" });
  assert.equal(s.status, 200, JSON.stringify(s.json));

  // State WARN totals are public-sector series; layoff notices never enter the hazard brief or exposure.
  const ca = await call("pmic-public-sector-signals", "POST", "/v1/signal", { series_id: "warn:us-ca:workers_monthly" });
  assert.equal(ca.status, 200, JSON.stringify(ca.json));
  const hz = (await call("pmic-public-sector-signals", "POST", "/v1/brief", { vertical: "hazard-exposure", entity_id: "us-ca" })).json;
  assert.ok(hz.recent_events.every((e) => e.event_type !== "layoff_notice"));
  assert.ok(hz.inputs.every((d) => !d.series_id.startsWith("warn:")));
});

test("distress (Batch 6.2): a company brief from dated DOJ, FTC, CPSC, SEC and workforce events, in its packet", async () => {
  const r = await call("pmic-company-signals", "POST", "/v1/brief", { vertical: "distress", entity_id: "wmt" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.status, "ok");
  assert.ok(["calm", "watch", "distressed"].includes(r.json.label), r.json.label);
  assert.ok(typeof r.json.score === "number" && typeof r.json.previous_score === "number");
  assert.ok(["escalating", "easing", "steady", "quiet"].includes(r.json.trend), r.json.trend);
  const kinds = new Set(r.json.drivers.map((d) => d.event_type));
  for (const k of ["doj_action", "product_recall", "workplace_accident"]) assert.ok(kinds.has(k), [...kinds].join(","));
  assert.ok(r.json.drivers.every((d) => d.citation_url && d.event_time), "every driver is dated and cited");
  assert.equal(r.json.timeline.length, 4);
  assert.ok(r.json.verified && r.json.verified.service === "pmic-company-signals");
  // The routine filing brief is unchanged; the distress score ignores Form 4s and routine 8-Ks.
  assert.ok(r.json.drivers.every((d) => d.event_type !== "insider_form4"));

  const pk = (await call("pmic-company-signals", "POST", "/v1/evidence-packet", { entity_id: "wmt", kinds: ["doj_action", "product_recall"] })).json;
  assert.ok(pk.items_total >= 2 && pk.items.some((i) => i.source_id === "doj") && pk.items.some((i) => i.source_id === "cpsc"), JSON.stringify(pk.items.map((i) => i.source_id)));
  const s = await call("pmic-company-signals", "POST", "/v1/signal", { series_id: "doj:wmt:actions_monthly" });
  assert.equal(s.status, 200, JSON.stringify(s.json));
  // National CPSC counts stay out of the company pack.
  const nat = await call("pmic-company-signals", "POST", "/v1/signal", { series_id: "cpsc:recalls_weekly" });
  assert.equal(nat.status, 400);
});

test("hazard exposure: a state or province brief with dated loss evidence, its evidence packet and a watch", async () => {
  const tx = await call("pmic-public-sector-signals", "POST", "/v1/brief", { vertical: "hazard-exposure", entity_id: "us-tx" });
  assert.equal(tx.status, 200, JSON.stringify(tx.json));
  assert.equal(tx.json.status, "ok");
  assert.ok(typeof tx.json.score === "number" && ["calm", "normal", "elevated"].includes(tx.json.label));
  const ids = tx.json.inputs.map((d) => d.series_id);
  assert.ok(ids.some((id) => id.startsWith("nfip:us-tx:")) && ids.some((id) => id.startsWith("stormev:us-tx:")), JSON.stringify(ids));
  assert.ok(ids.every((id) => !id.includes("eqcanada") && !id.includes("cwfis")), "no Canadian series in a US brief");
  const kinds = new Set(tx.json.recent_events.map((e) => e.event_type));
  assert.ok(kinds.has("flood_insurance_losses") && kinds.has("disaster_declaration"), [...kinds].join(","));

  // By name, through the registry; and a Canadian province reads its own sources.
  const byName = await call("pmic-public-sector-signals", "POST", "/v1/brief", { vertical: "hazard-exposure", entity_id: "Texas" });
  assert.equal(byName.json.entity_resolution && byName.json.entity_resolution.entity_id, "us-tx");
  const bc = await call("pmic-public-sector-signals", "POST", "/v1/brief", { vertical: "hazard-exposure", entity_id: "ca-bc" });
  assert.equal(bc.status, 200, JSON.stringify(bc.json));
  assert.ok(bc.json.recent_events.some((e) => e.event_type === "weather_warning"));

  // Topic briefs still need no entity; an unknown region is a 400 that lists the valid ones.
  assert.equal((await call("pmic-public-sector-signals", "POST", "/v1/brief", { vertical: "natural-hazards" })).status, 200);
  const bad = await call("pmic-public-sector-signals", "POST", "/v1/brief", { vertical: "hazard-exposure", entity_id: "us-zz" });
  assert.equal(bad.status, 400);

  const pk = await call("pmic-public-sector-signals", "POST", "/v1/evidence-packet", { entity_id: "us-tx" });
  assert.equal(pk.status, 200, JSON.stringify(pk.json));
  assert.ok(pk.json.items_total > 0 && pk.json.coverage.some((c) => c.source_id === "nfip"));

  const w = await call("pmic-public-sector-signals", "POST", "/v1/watch", { targets: [{ vertical: "hazard-exposure", entity_id: "us-fl" }] });
  assert.equal(w.status, 200, JSON.stringify(w.json));
  assert.equal((await call("pmic-public-sector-signals", "POST", "/v1/watch/delete", { watch_id: w.json.watch_id, manage_token: w.json.manage_token })).json.deleted, true);
});

test("exposure: one location or a portfolio, placed by address, point or region, with its county's losses first", async () => {
  const P = "pmic-public-sector-signals";
  // One address: Houston geocodes to Harris County, Texas; the county's own dated losses lead the evidence.
  const one = await call(P, "POST", "/v1/exposure", { location: { address: "901 Bagby St, Houston, TX 77002" } });
  assert.equal(one.status, 200, JSON.stringify(one.json));
  const l = one.json.location;
  assert.equal(l.status, "ok", JSON.stringify(l));
  assert.deepEqual([l.resolved.region, l.resolved.county_fips, l.resolved.county_name, l.resolved.precision, l.resolved.method], ["us-tx", "48201", "Harris County", "county", "census_address"]);
  const tx = await call(P, "POST", "/v1/brief", { vertical: "hazard-exposure", entity_id: "us-tx" });
  assert.equal(l.score, tx.json.score, "a location reads its state's brief");
  assert.ok(l.evidence.county_event_count > 0 && l.evidence.county_events.length > 0, JSON.stringify(l.evidence));
  assert.ok(l.evidence.county_events.every((e) => e.event_time && e.source_url), "dated and cited");
  assert.ok(one.json.scale && one.json.sources.geocoding);

  // A portfolio: address, points in Texas and Florida, a Canadian address, a region by name, a miss and an outage.
  const pf = await call(P, "POST", "/v1/exposure", { locations: [
    { id: "hq", address: "901 Bagby St, Houston, TX 77002", value: 500 },
    { id: "plant", lat: 29.7, lon: -95.4, value: 300 },
    { id: "miami", lat: 25.77, lon: -80.19, value: 100 },
    { id: "kelowna", address: "1600 Harvey Ave, Kelowna, BC V1Y 6H2", value: 50 },
    { id: "la", region: "California", value: 50 },
    { id: "nowhere", address: "nowhere special xyz", value: 10 },
    { id: "down", address: "1 Geocoder Down Rd", value: 10 },
  ] });
  assert.equal(pf.status, 200, JSON.stringify(pf.json));
  const by = Object.fromEntries(pf.json.locations.map((x) => [x.id, x]));
  assert.equal(by.plant.resolved.county_fips, "48201");
  assert.equal(by.miami.resolved.region, "us-fl");
  assert.deepEqual([by.kelowna.resolved.region, by.kelowna.resolved.method], ["ca-bc", "nrcan_address"]);
  assert.deepEqual([by.la.resolved.region, by.la.resolved.precision], ["us-ca", "region"]);
  assert.equal(by.nowhere.status, "unresolved");
  assert.equal(by.down.status, "unresolved", "a Census outage with no state named reads as unresolved, never a 500");
  const p = pf.json.portfolio;
  assert.equal(p.weighting, "value");
  assert.equal(p.locations, 7);
  assert.equal(p.scored + p.not_scored, 7);
  const ok = pf.json.locations.filter((x) => x.status === "ok");
  const expect = Math.round(ok.reduce((a, x) => a + x.score * x.value, 0) / ok.reduce((a, x) => a + x.value, 0));
  assert.equal(p.score, expect, "value-weighted mean of the scored locations");
  assert.ok(["calm", "normal", "elevated"].includes(p.label));
  assert.ok(p.most_exposed.length && p.most_exposed.every((x, i, a) => !i || a[i - 1].score <= x.score), "most exposed first");
  assert.ok(p.by_region.some((r) => r.region === "us-tx" && r.locations === 2));
  // Two Texas locations share one brief: the hub was asked once for its events.

  // Equal weights without values; bad input is a 400 that names the field.
  const eq = await call(P, "POST", "/v1/exposure", { locations: [{ region: "us-tx" }, { region: "ca-bc" }] });
  assert.equal(eq.json.portfolio.weighting, "equal");
  for (const [body, re] of [
    [{}, /location/],
    [{ locations: [] }, /non-empty/],
    [{ locations: [{ region: "us-tx", value: 1 }, { region: "us-fl" }] }, /every location or for none/],
    [{ location: { address: "x", lat: 1, lon: 2 } }, /exactly one/],
    [{ location: { lat: 95, lon: 0 } }, /lat/],
    [{ location: { region: "us-tx", zip: "1" } }, /unknown field/],
    [{ locations: Array.from({ length: 101 }, () => ({ region: "us-tx" })) }, /at most 100/],
    [{ location: { region: "us-tx" }, entity_id: "x" }, /unknown field/],
  ]) {
    const r = await call(P, "POST", "/v1/exposure", body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.json.error.message, re);
  }
  const unknownRegion = await call(P, "POST", "/v1/exposure", { location: { region: "us-zz" } });
  assert.equal(unknownRegion.json.location.status, "unresolved");
  assert.ok(geoCalls.some((c) => c.startsWith("/census/geographies/coordinates")) && geoCalls.some((c) => c.startsWith("/nrcan/locate")));
});

test("exposure: the supplier pack's hazard block reads the public-sector brief for the supplier's state", async () => {
  process.env.PACK_FILE = path.join(__dirname, "..", "packs", "bundles", "pmic-supplier-signals.json");
  process.env.PMIC_HUB_URL = `http://127.0.0.1:${HUB_PORT}`;
  process.env.PMIC_API_TOKEN = "hub-token";
  process.env.PMIC_SNAPSHOTS = "0";
  process.env.CSL_PRELOAD = "0";
  delete require.cache[require.resolve("../packs/server")];
  const srv = require("../packs/server");
  for (const k of ["PACK_FILE", "PMIC_HUB_URL", "PMIC_API_TOKEN"]) delete process.env[k];
  const X = srv.exposure();
  assert.ok(X, "the supplier bundle borrows the hazard vertical");
  const tx = await X.forSupplier({ city: "HOUSTON", state: "TX", zip5: "77002", country: "USA" }, "365d");
  assert.equal(tx.status, "ok", JSON.stringify(tx));
  assert.equal(tx.region, "us-tx");
  const brief = await call("pmic-public-sector-signals", "POST", "/v1/brief", { vertical: "hazard-exposure", entity_id: "us-tx" });
  assert.equal(tx.score, brief.json.score);
  assert.ok(tx.region_event_count > 0 && /does not change the supplier score/.test(tx.note));
  assert.equal((await X.forSupplier({ state: null, country: "GBR" }, "365d")).status, "not_covered");
  assert.equal((await X.forSupplier(null, "365d")).status, "not_covered");
});

test("energy pack (Batch 7.1): grid stress by region or state, US electricity, power costs and fuel supply", async () => {
  const E = "pmic-energy-signals";
  const list = (await call(E, "POST", "/v1/verticals", {})).json;
  assert.deepEqual(list.verticals.map((v) => v.id), ["grid-stress", "us-electricity", "power-costs", "fuel-supply"]);
  const tex = (await call(E, "POST", "/v1/brief", { vertical: "grid-stress", entity_id: "grid-tex" })).json;
  assert.equal(tex.status, "ok");
  assert.equal(tex.entity.entity_id, "grid-tex");
  assert.ok(Number.isInteger(tex.score));
  assert.ok(tex.inputs.some((i) => i.series_id === "eiaapi:grid-tex:demand_daily" && i.citation_url));
  assert.equal(tex.verified.subject.id, "market:eia-930:TEX");
  // A state, a state name and a region name all reach the grid region; NE is New England (EIA's code), us-ne Nebraska.
  for (const [input, id] of [["TX", "grid-tex"], ["Texas", "grid-tex"], ["us-oh", "grid-mida"], ["New England", "grid-ne"], ["NE", "grid-ne"], ["us-ne", "grid-cent"], ["Lower 48", "grid-us48"]]) {
    const r = (await call(E, "POST", "/v1/brief", { vertical: "grid-stress", entity_id: input })).json;
    assert.equal(r.entity.entity_id, id, input);
    assert.deepEqual(r.entity_resolution, { input, entity_id: id, matched_on: "alias" }, input);
  }
  const bad = await call(E, "POST", "/v1/brief", { vertical: "grid-stress", entity_id: "Atlantis" });
  assert.equal(bad.status, 400);
  for (const v of ["us-electricity", "power-costs", "fuel-supply"]) {
    const b = (await call(E, "POST", "/v1/brief", { vertical: v })).json;
    assert.equal(b.status, "ok", v);
    assert.ok(Number.isInteger(b.score), v);
  }
  const macro = (await call("pmic-macro-signals", "POST", "/v1/brief", { vertical: "electricity" })).json;
  assert.equal(macro.status, "ok");
  assert.ok(macro.inputs.some((i) => i.series_id === "eiaapi:us-power:nuclear_outage_pct_daily"));
  assert.ok(macro.watch.some((w) => w.series_id === "eiaapi:us-power:gen_solar_daily"));
});

test("pharma manufacturing (Batch 7.2): concentration, API supply and company footprint; new snapshots wait as pending", async () => {
  const P = "pmic-pharma-signals";
  const conc = (await call(P, "POST", "/v1/brief", { vertical: "manufacturing-concentration" })).json;
  // Snapshot inputs have one weekly reading so far: listed as pending, the score rests on monthly red-list additions.
  assert.equal(conc.status, "ok");
  assert.ok(Number.isInteger(conc.score));
  assert.ok(conc.risk_flags.includes("inputs_pending"));
  assert.ok(conc.pending_inputs.some((p) => p.series_id === "fdamfg:us-drug-supply:api_sites_china_india_pct_weekly" && /history still building/.test(p.note)));
  assert.ok(conc.inputs.some((i) => i.series_id === "fdamfg:us-drug-supply:redlist_added_monthly"));
  // recent_events follows the real clock's horizon; this hub's clock is fixed, so read the red-list events directly.
  const ev = (await call(P, "POST", "/v1/events", { event_type: "import_alert" })).json;
  assert.ok(ev.count > 0 && ev.events.every((e) => e.event_type === "import_alert"));
  const api = (await call(P, "POST", "/v1/brief", { vertical: "api-supply" })).json;
  assert.equal(api.status, "ok");
  assert.ok(api.inputs.some((i) => i.series_id === "fdamfg:us-drug-supply:type2_dmfs_new_quarterly"));
  assert.ok(api.watch.some((w) => w.series_id === "fdamfg:us-drug-supply:type2_dmfs_active_quarterly"));
  for (const id of ["pfe", "lly", "jnj"]) {
    const b = (await call(P, "POST", "/v1/brief", { vertical: "company-manufacturing", entity_id: id })).json;
    assert.equal(b.status, "ok", id);
    assert.ok(b.inputs.some((i) => i.series_id === `fdamfg:${id}:ingredients_thin_supply_pct_quarterly`), id);
  }
  // Series-template metrics are listed by their template, not as null.
  const list = (await call(P, "POST", "/v1/verticals", {})).json;
  assert.ok(list.verticals.find((v) => v.id === "company-manufacturing").inputs.includes("fdamfg:{ENTITY}:ingredients_thin_supply_pct_quarterly"));
  const self = await call(P, "GET", "/v1/selftest");
  assert.equal(self.status, 200);
});

test("supply chain briefs (Batch 7.3): import dependence scores from history; trade restrictions waits on new snapshots", async () => {
  // In-process, like the exposure test above: a supplier pack process would preload the live screening list.
  process.env.PACK_FILE = path.join(__dirname, "..", "packs", "bundles", "pmic-supplier-signals.json");
  process.env.PMIC_HUB_URL = `http://127.0.0.1:${HUB_PORT}`;
  process.env.PMIC_API_TOKEN = "hub-token";
  process.env.PMIC_SNAPSHOTS = "0";
  process.env.CSL_PRELOAD = "0";
  process.env.UFLPA_URL = "http://127.0.0.1:9/uflpa"; // DHS refuses the hub's server: the hub's copy must serve
  delete require.cache[require.resolve("../packs/server")];
  const srv = require("../packs/server");
  for (const k of ["PACK_FILE", "PMIC_HUB_URL", "PMIC_API_TOKEN", "UFLPA_URL"]) delete process.env[k];
  const call2 = async (route, body) => ({ json: await srv.routes.get(route)(body, {}) });
  // No list pushed yet and DHS unreachable: the loader says both.
  await assert.rejects(srv.uflpaList(), (e) => /hub: .*not_found|no uflpa list/.test(e.message) || /hub:/.test(e.message));
  const w = dbLib.open({ dataDir: HUB_DIR });
  const ul = [{ name: "Acme Cotton Xinjiang Co., Ltd", aliases: [], effective: "2026-11-02" }, ...Array.from({ length: 60 }, (_, i) => ({ name: `Xinjiang Example ${i}`, aliases: [], effective: "2025-01-01" }))];
  dbLib.kvSet(w, "reflist:uflpa", { name: "uflpa", list: ul, loaded_at: new Date().toISOString(), sha256: "x", source_url: "https://www.dhs.gov/uflpa-entity-list", received_at: new Date().toISOString() });
  w.close();
  const got = await srv.uflpaList();
  assert.equal(got.via, "hub");
  assert.equal(got.list.length, 61);
  const list = (await call2("POST /v1/verticals", {})).json;
  assert.deepEqual(list.verticals.map((v) => v.id), ["trade-dependency", "trade-restrictions"]);
  const dep = (await call2("POST /v1/brief", { vertical: "trade-dependency" })).json;
  assert.equal(dep.status, "ok", JSON.stringify(dep).slice(0, 400));
  assert.ok(Number.isInteger(dep.score));
  assert.ok(["diversified", "normal", "concentrated"].includes(dep.label));
  assert.ok(dep.inputs.some((i) => i.series_id === "supplychain:us-supply-chain:imports_china_share_monthly" && i.citation_url));
  assert.ok(dep.watch.some((w) => w.series_id === "supplychain:us-supply-chain:imports_asia_ex_china_share_monthly"));
  const res = (await call2("POST /v1/brief", { vertical: "trade-restrictions" })).json;
  assert.equal(res.status, "ok");
  assert.ok(res.risk_flags.includes("inputs_pending"));
  assert.ok(res.pending_inputs.some((p) => p.series_id === "supplychain:us-supply-chain:uflpa_entities_weekly" && /history still building/.test(p.note)));
  assert.ok(res.inputs.some((i) => i.series_id === "supplychain:us-supply-chain:uflpa_added_monthly"));
  // The supplier pack sells no /v1/events; UFLPA and Entity List additions come as the brief's recent_events.
  assert.ok(!srv.routes.has("POST /v1/events"));
  assert.ok(srv.routes.has("POST /v1/supplier/supply-chain"));
});

test("public sector 0.17.0: UK, EU and Australian procurement and business health (Batch 8.1)", async () => {
  const b = "pmic-public-sector-signals";
  const proc = (await call(b, "POST", "/v1/brief", { vertical: "international-procurement" })).json;
  checkBrief(proc, b);
  assert.ok(proc.inputs.some((m) => m.series_id === "ted:award_notices_monthly"));
  assert.ok(proc.watch.some((m) => m.series_id === "ukgov:cf_opportunity_notices_monthly"), "UK opportunities are a watch item");
  const ents = new Set(proc.recent_events.map((e) => e.entity_id));
  for (const e of ["uk-procurement", "eu-procurement", "au-procurement"]) assert.ok(ents.has(e), `${e} events`);
  const bh = (await call(b, "POST", "/v1/brief", { vertical: "international-business-health" })).json;
  checkBrief(bh, b);
  assert.equal(bh.label === "healthy" || bh.label === "normal" || bh.label === "stressed", true);
  assert.ok(bh.pending_inputs.some((p) => p.series_id === "asic:external_administration" && /history still building/.test(p.note)), "register snapshots wait for history");
  assert.ok(bh.inputs.some((m) => m.series_id === "eurostat:bankruptcies_eu27_quarterly"));
  const pk = (await call(b, "POST", "/v1/evidence-packet", { entity_id: "eu-procurement" })).json;
  assert.ok(pk.items.length > 0 && pk.items.every((i) => i.source_id === "ted"));
});

test("dossiers (Batch C.2): distress on the company pack, plan then sections, each a real brief", async () => {
  const C = "pmic-company-signals";
  const kinds = (await call(C, "POST", "/v1/dossier/kinds", {})).json;
  assert.deepEqual(kinds.dossiers.map((k) => k.kind), ["distress"]);
  const p = await call(C, "POST", "/v1/dossier/plan", { kind: "distress", entity_id: "Pfizer" });
  assert.equal(p.status, 200, JSON.stringify(p.json));
  assert.equal(p.json.service, C);
  assert.equal(p.json.subject.entity_id, "pfe");
  assert.equal(p.json.calls_required, 7);
  assert.ok(p.json.resolution && p.json.resolution.entity_id === "pfe");
  const s = (await call(C, "POST", "/v1/dossier/section", { dossier_id: p.json.dossier_id, section: "balance_sheet" })).json;
  assert.equal(s.available, true);
  assert.deepEqual(s.data.briefs.map((b) => b.vertical), ["balance-sheet", "interest-coverage"]);
  const direct = (await call(C, "POST", "/v1/brief", { vertical: "balance-sheet", entity_id: "pfe" })).json;
  assert.equal(s.data.briefs[0].score, direct.score, "a section is the same brief the route sells");
  assert.equal(s.calls_used, 2);
  assert.equal(s.calls_remaining, 5);
  for (const [body, code] of [[{ kind: "insurance", region: "us-tx" }, "invalid_input"], [{ kind: "distress", entity_id: "nobody-inc" }, "unknown_entity"]]) {
    const r = await call(C, "POST", "/v1/dossier/plan", body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.error.code, code);
    assert.ok(r.json.error.example, "a working example body rides on the error");
  }
});

test("dossiers (Batch C.2): insurance on the public-sector pack for a region, with its dated loss events", async () => {
  const P = "pmic-public-sector-signals";
  const p = (await call(P, "POST", "/v1/dossier/plan", { kind: "insurance", region: "us-tx" })).json;
  assert.equal(p.subject.region, "us-tx");
  assert.equal(p.calls_required, 6);
  const hz = (await call(P, "POST", "/v1/dossier/section", { dossier_id: p.dossier_id, section: "hazard_exposure" })).json;
  const direct = (await call(P, "POST", "/v1/brief", { vertical: "hazard-exposure", entity_id: "us-tx" })).json;
  assert.equal(hz.data.briefs[0].score, direct.score);
  const loss = (await call(P, "POST", "/v1/dossier/section", { dossier_id: p.dossier_id, section: "loss_events" })).json;
  assert.ok(loss.data && typeof loss.data.count === "number" && loss.data.by_type && Array.isArray(loss.data.events));
  const nat = (await call(P, "POST", "/v1/dossier/section", { dossier_id: p.dossier_id, section: "national_hazards" })).json;
  assert.deepEqual(nat.data.briefs.map((b) => b.vertical), ["natural-hazards", "wildfire-activity", "climate-anomaly"]);
  const notRegion = await call(P, "POST", "/v1/dossier/plan", { kind: "insurance", region: "atlantis" });
  assert.equal(notRegion.status, 400);
  assert.equal(notRegion.json.error.field, "region");
});

test("dossiers (Batch C.2): the supplier pack sells supplier and counterparty dossiers", async () => {
  process.env.PACK_FILE = path.join(__dirname, "..", "packs", "bundles", "pmic-supplier-signals.json");
  process.env.PMIC_HUB_URL = `http://127.0.0.1:${HUB_PORT}`;
  process.env.PMIC_API_TOKEN = "hub-token";
  process.env.PMIC_SNAPSHOTS = "0";
  process.env.CSL_PRELOAD = "0";
  delete require.cache[require.resolve("../packs/server")];
  const srv = require("../packs/server");
  for (const k of ["PACK_FILE", "PMIC_HUB_URL", "PMIC_API_TOKEN"]) delete process.env[k];
  const kinds = await srv.routes.get("POST /v1/dossier/kinds")({}, {});
  assert.deepEqual(kinds.dossiers.map((k) => [k.kind, k.calls_up_to]), [["supplier", 8], ["counterparty", 6]]);
  await assert.rejects(srv.routes.get("POST /v1/dossier/plan")({ kind: "supplier" }, {}), (e) => e.code === "invalid_input");
  const ex = srv.routeExamples();
  assert.deepEqual(ex["POST /v1/dossier/plan"], { kind: "supplier", supplier: "caci" });
});
