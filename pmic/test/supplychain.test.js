// Batch 7.3: supply chain. The hub source (Census imports by partner via FRED, the Consolidated Screening List and the
// UFLPA Entity List) against the stub upstream (stub-batch73.js), the parsers on their own, and the supply chain
// graph (packs/lib/supply-chain.js) with a fake GLEIF and screening lists.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dbLib = require("../lib/db");
const catalogLib = require("../lib/catalog");
const { collectOnce } = require("../lib/collect");
const { makeFetch } = require("./stub-upstream");
const stub = require("./stub-batch73");
const SC = require("../lib/adapters/supplychain");
const U = require("../packs/lib/uflpa");
const G = require("../packs/lib/supply-chain");

const NOW = new Date("2026-12-12T06:00:00Z");
const catalog = catalogLib.load();
const P = "supplychain:us-supply-chain:";

const obs = (db, id) => db.prepare("SELECT observation_time t, metric_value v FROM observations WHERE series_id = ? ORDER BY observation_time").all(id);
const last = (db, id) => { const o = obs(db, id); return o.length ? o[o.length - 1] : null; };

let shared = null;
async function once() {
  if (shared) return shared;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-b73-"));
  const db = dbLib.open({ dataDir: dir });
  const fetchImpl = makeFetch(catalog, { now: NOW });
  const summary = await collectOnce(db, catalog, { now: NOW, dataDir: dir, env: {}, fetchImpl, sources: ["supplychain"] });
  return (shared = { db, dir, summary, fetchImpl });
}

test("catalog: 12 US supply chain series on us-supply-chain, no key", () => {
  const s = catalog.series.filter((x) => x.source_id === "supplychain");
  assert.equal(s.length, 12);
  assert.ok(s.every((x) => x.entity_id === "us-supply-chain"));
  assert.ok(catalog.entities.some((e) => e.entity_id === "us-supply-chain"));
  assert.equal(s.find((x) => x.series_id === `${P}imports_china_share_monthly`).polarity, -1);
  assert.equal(s.find((x) => x.series_id === `${P}uflpa_entities_weekly`).frequency, "weekly");
  assert.equal(catalog.sources.find((x) => x.source_id === "supplychain").required_key, false);
});

test("supplychain: every series filled, nothing failed or rejected", async () => {
  const { db, summary } = await once();
  const src = summary.sources.find((x) => x.source_id === "supplychain");
  assert.deepEqual(src.failed, []);
  assert.equal(src.rejected, 0);
  for (const x of catalog.series.filter((s) => s.source_id === "supplychain")) assert.ok(obs(db, x.series_id).length > 0, `${x.series_id} has no observations`);
});

test("imports: trailing-12-month shares from the partner series, two months behind", async () => {
  const { db } = await once();
  const china = obs(db, `${P}imports_china_share_monthly`);
  assert.ok(china.length >= 20, "history to score from the first pass");
  assert.equal(china[china.length - 1].t, "2026-10-01");
  // China's share falls in the stub, so the newest reading is below the first.
  assert.ok(china[china.length - 1].v < china[0].v);
  const near = last(db, `${P}imports_nearshore_share_monthly`).v;
  const hhi = last(db, `${P}imports_partner_hhi_monthly`).v;
  assert.ok(near > 20 && near < 40, `nearshore ${near}`);
  assert.ok(hhi > 1000 && hhi < 4000, `hhi ${hhi}`);
});

test("importShares: needs twelve months of every partner, and the shares add up", () => {
  const mk = (v) => new Map(Array.from({ length: 12 }, (_, i) => [`2025-${String(i + 1).padStart(2, "0")}-01`, v]));
  const rows = { total: mk(100) };
  for (const k of Object.keys(SC.PARTNERS)) rows[k] = mk(10);
  const out = SC.importShares(rows);
  assert.equal(out.length, 1);
  const x = out[0];
  assert.equal(x.month, "2025-12-01");
  assert.equal(x.imports_china_share, 10);
  assert.equal(x.imports_nearshore_share, 20);
  assert.equal(x.imports_asia_ex_china_share, 40);
  assert.equal(x.imports_partner_hhi, 1250); // eight equal partners
  delete rows.taiwan;
  assert.equal(SC.importShares(rows).length, 0);
});

test("screening list: weekly snapshots, Entity List additions by month, additions as events", async () => {
  const { db } = await once();
  assert.equal(last(db, `${P}entity_list_entries_weekly`).v, 62);
  assert.equal(last(db, `${P}entity_list_entries_weekly`).t, "2026-12-07");
  // 30 in China, plus the subsidiary (CN) and the undated Hong Kong entry, of 62.
  assert.equal(last(db, `${P}entity_list_china_pct_weekly`).v, Math.round(10000 * 32 / 62) / 100);
  assert.equal(last(db, `${P}sdn_entities_weekly`).v, 4000);
  assert.equal(last(db, `${P}cmic_entities_weekly`).v, 68);
  assert.equal(last(db, `${P}meu_entities_weekly`).v, 70);
  const added = obs(db, `${P}entity_list_added_monthly`);
  assert.ok(added.length >= 20 && added.some((x) => x.v > 0));
  const ev = db.prepare("SELECT title, entity_id, severity, detail_json FROM events WHERE event_type = 'entity_list' ORDER BY event_time DESC").all();
  assert.ok(ev.length > 0);
  assert.ok(ev.every((e) => e.entity_id === "us-supply-chain" && e.severity === "medium"));
  assert.match(ev[0].title, /^Added to the Commerce Entity List: Export Controlled Tech 0 Co\., Ltd\. \(RU\)$/);
  assert.equal(SC.cslCountry("1 Road, Town, CN; 2 Road, Town, US"), "CN");
  assert.equal(SC.cslCountry("no country"), null);
});

test("UFLPA: an entity listed twice counts once at its earliest date; additions by month and as events", async () => {
  const { db } = await once();
  assert.equal(last(db, `${P}uflpa_entities_weekly`).v, 72);
  const list = SC.parseUflpa(stub.uflpaHtml(NOW.getTime()));
  const three = list.find((e) => e.name === "Xinjiang Example Industry 3 Co., Ltd");
  assert.equal(three.effective, new Date(NOW.getTime() - 80 * 86400000).toISOString().slice(0, 10));
  assert.deepEqual(three.aliases, ["XEI Three"]);
  assert.deepEqual(list.find((e) => /Hetian/.test(e.name)).aliases, ["Hotan Example Hair", "Example Hair Accessories"]);
  const ev = db.prepare("SELECT title FROM events WHERE event_type = 'uflpa_listing'").all();
  assert.ok(ev.length > 0 && ev.every((e) => /^Added to the UFLPA Entity List/.test(e.title)));
  assert.ok(obs(db, `${P}uflpa_added_monthly`).some((x) => x.v > 0));
});

test("the pack's vendored UFLPA parser reads the page exactly as the hub does", () => {
  const html = stub.uflpaHtml(NOW.getTime());
  assert.deepEqual(U.parseUflpa(html), SC.parseUflpa(html));
  assert.throws(() => SC.parseUflpa("<table><tr><td>One Co</td><td>June 1, 2024</td></tr></table>"), /only 1 entities/);
});

// ---- the supply chain graph -------------------------------------------------------------------------------------

const LEI = "5493001KJTIIGC8Y1R12";
const ent = (lei, name, country, status = "ACTIVE") => ({ id: lei, attributes: { lei, entity: { legalName: { name }, jurisdiction: country, status, legalAddress: { country } }, registration: { status: "ISSUED" } } });
function fakeGleif(children, { opaque = false } = {}) {
  return async (p) => {
    if (p === `/lei-records/${LEI}`) {
      return { ok: true, status: 200, body: { meta: { goldenCopy: { publishDate: "2026-12-07T16:00:00Z" } }, data: { ...ent(LEI, "ACME HOLDINGS, INC.", "US"),
        relationships: { "direct-parent": { links: { "reporting-exception": "x" } }, "ultimate-parent": { links: { "reporting-exception": "x" } }, "direct-children": { links: { related: "x" } }, "ultimate-children": { links: { related: "x" } } } } } };
    }
    if (p.endsWith("-parent-reporting-exception")) return { ok: true, status: 200, body: { data: { attributes: { reason: opaque ? "NON_PUBLIC" : "NO_KNOWN_PERSON" } } } };
    if (p.includes("direct-children?")) return { ok: true, status: 200, body: { meta: { pagination: { total: 3 } } } };
    if (p.includes("ultimate-children?page%5Bsize%5D=1")) return { ok: true, status: 200, body: { meta: { pagination: { total: children.length } } } };
    if (p.includes("ultimate-children?")) {
      const n = Number(/page%5Bnumber%5D=(\d+)/.exec(p)[1]);
      return { ok: true, status: 200, body: { data: children.slice((n - 1) * 200, n * 200) } };
    }
    if (p.startsWith("/lei-records?filter")) return { ok: true, status: 200, body: { data: [ent(LEI, "ACME HOLDINGS, INC.", "US")] } };
    return { ok: false, status: 404, body: {} };
  };
}
const kids = (n, country = "NL") => Array.from({ length: n }, (_, i) => ent(`KID${String(i).padStart(14, "0")}00`, `Acme Subsidiary ${i} B.V.`, country));
const csl = { results: [
  { source: "Entity List (EL) - Bureau of Industry and Security", name: "ACME PRECISION (SHENZHEN) CO., LTD.", alt_names: [], programs: [], addresses: [{ country: "CN" }], id: "el-sub", start_date: "2024-05-01" },
  { source: "Specially Designated Nationals (SDN) - Treasury Department", name: "Unrelated Trading LLC", alt_names: ["Unrelated Trading"], programs: ["IRAN"], addresses: [{ country: "IR" }], id: "sdn1" },
], sources: ["Entity List (EL) - Bureau of Industry and Security", "Specially Designated Nationals (SDN) - Treasury Department"], loaded_at: "2026-12-12T00:00:00Z" };
const uflpa = { list: [{ name: "Acme Cotton Xinjiang Co., Ltd", aliases: [], effective: "2026-11-02" }], loaded_at: "2026-12-12T00:00:00Z" };
const deps = (children, o = {}) => ({ gleif: fakeGleif(children, o), hubResolve: async (id) => (id === "acme" ? { entity_id: "acme", matched_on: "entity_id", entity: { name: "Acme Holdings, Inc.", identifiers: { lei: LEI } } } : null), csl: async () => csl, uflpa: async () => uflpa, now: NOW.getTime() });

test("supply chain: a clean company with subsidiaries spread across countries reads low", async () => {
  const children = [...kids(6, "NL"), ...kids(4, "DE").map((c, i) => ent(`DEU${String(i).padStart(14, "0")}00`, `Acme GmbH ${i}`, "DE")), ent("USA0000000000000000A", "Acme US LLC", "US")];
  const { out, entityId } = await G.supplyChain({ supplier: "acme" }, deps(children));
  assert.equal(entityId, "acme");
  assert.equal(out.supplier.lei, LEI);
  assert.equal(out.assessment.level, "low", JSON.stringify(out.assessment));
  assert.equal(out.ownership.subsidiaries_total, 11);
  assert.equal(out.ownership.truncated, false);
  assert.equal(out.exposure.countries, 3);
  assert.equal(out.exposure.outside_home_pct, Math.round(10000 * 10 / 11) / 100);
  assert.equal(out.exposure.country_hhi, Math.round((100 * 6 / 11) ** 2 + (100 * 4 / 11) ** 2 + (100 / 11) ** 2));
  assert.equal(out.graph.nodes.length, 12);
  assert.ok(out.graph.edges.every((e) => e.type === "ultimately_consolidated_by" && e.to === LEI));
  assert.equal(out.screening.consolidated_screening_list.matches.length, 0);
  assert.equal(out.screening.uflpa_entity_list.matches.length, 0);
  assert.match(out.evidence_hash, /^[0-9a-f]{64}$/);
  assert.equal(out.resolution.matched_on, "registry_entity_id");
});

test("supply chain: an exact Entity List match on a subsidiary, a UFLPA match and an embargoed country read high, flagged nodes listed first", async () => {
  const children = [...kids(400, "NL"), ent("CHN0000000000000000A", "Acme Precision (Shenzhen) Co., Ltd.", "CN"), ent("CHN0000000000000000B", "Acme Cotton Xinjiang Co., Ltd.", "CN"), ent("IRN0000000000000000A", "Acme Iran Trading", "IR")];
  const { out } = await G.supplyChain({ supplier: LEI, max_subsidiaries: 1000 }, deps(children));
  assert.equal(out.assessment.level, "high");
  const reasons = out.assessment.reasons.map((r) => r.reason).join(" | ");
  assert.match(reasons, /exact name match\(es\) on the U\.S\. Consolidated Screening List/);
  assert.match(reasons, /UFLPA Entity List/);
  assert.match(reasons, /comprehensively sanctioned countries: Iran \(1\)/);
  const m = out.screening.consolidated_screening_list.matches[0];
  assert.equal(m.node, "CHN0000000000000000A");
  assert.equal(m.match, "exact");
  assert.equal(out.screening.uflpa_entity_list.matches[0].node, "CHN0000000000000000B");
  // 403 subsidiaries read in three pages; 300 listed with the two flagged ones first.
  assert.equal(out.ownership.subsidiaries_read, 403);
  assert.equal(out.graph.nodes_total, 404);
  assert.equal(out.graph.nodes_listed, 301);
  assert.deepEqual(out.graph.nodes.slice(1, 3).map((n) => n.lei).sort(), ["CHN0000000000000000A", "CHN0000000000000000B"]);
  assert.equal(out.exposure.embargoed_countries[0].country, "IR");
});

test("supply chain: China concentration, an undisclosed parent and truncation; bad input refused", async () => {
  const children = [...kids(3, "CN"), ...kids(2, "HK"), ...kids(5, "US")];
  const { out } = await G.supplyChain({ supplier: "acme", max_subsidiaries: 4 }, deps(children, { opaque: true }));
  assert.equal(out.ownership.truncated, true);
  assert.equal(out.ownership.subsidiaries_read, 4);
  assert.equal(out.assessment.level, "elevated");
  assert.match(out.assessment.reasons.map((r) => r.reason).join(" | "), /China or Hong Kong.*\| .*does not disclose its ultimate parent in GLEIF \(NON_PUBLIC\)/);
  await assert.rejects(G.supplyChain({ supplier: "acme", max_subsidiaries: 0 }, deps(children)), (e) => e.status === 400 && e.code === "invalid_input");
  await assert.rejects(G.supplyChain({}, deps(children)), (e) => e.code === "invalid_input");
  const r = await G.supplyChain({ supplier: "Acme Holdings, Inc." }, deps(kids(1)));
  assert.equal(r.out.resolution.matched_on, "gleif_exact_legal_name");
  const noLists = { ...deps(kids(1)), csl: async () => { throw new Error("down"); }, uflpa: async () => { throw new Error("down"); } };
  const d = await G.supplyChain({ supplier: "acme" }, noLists);
  assert.equal(d.out.screening.consolidated_screening_list.status, "unavailable");
  assert.equal(d.out.screening.uflpa_entity_list.status, "unavailable");
  assert.match(d.out.screening.uflpa_entity_list.reason, /\(down\)/);
  // A partial screen is never "low".
  assert.equal(d.out.assessment.level, "incomplete");
  assert.equal(d.out.assessment.complete, false);
  assert.equal(d.out.assessment.reasons.filter((x) => x.level === "incomplete").length, 2);
  const oneList = { ...deps(kids(1)), uflpa: async () => { throw new Error("uflpa 403"); } };
  const o = await G.supplyChain({ supplier: "acme" }, oneList);
  assert.equal(o.out.assessment.level, "incomplete");
  assert.match(o.out.assessment.reasons[0].reason, /not screened against the UFLPA Entity List/);
});

test("supply chain: GLEIF's other names are screened too (a Chinese legal name with its English name alongside)", async () => {
  const sub = ent("CHN0000000000000000C", "深圳艾克精密", "CN");
  sub.attributes.entity.otherNames = [{ name: "Acme Precision (Shenzhen) Co., Ltd.", type: "ALTERNATIVE_LANGUAGE_LEGAL_NAME" }];
  const { out } = await G.supplyChain({ supplier: "acme" }, deps([...kids(5, "NL"), sub]));
  assert.equal(out.assessment.level, "high");
  const m = out.screening.consolidated_screening_list.matches[0];
  assert.equal(m.node, "CHN0000000000000000C");
  assert.equal(m.matched_name, "Acme Precision (Shenzhen) Co., Ltd.");
});
