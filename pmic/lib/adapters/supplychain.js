// Supply chain dependencies and trade restrictions (Batch 7.3, R3), no key. Three public US government sources:
//   imports  U.S. goods imports by partner country (Census Bureau, customs basis, monthly, millions of dollars),
//            read from FRED's copies (IMP0004 world, IMPCH China, IMPMX Mexico, ...). Shares are of the trailing
//            12 months, so seasonality cancels: China, Mexico and Canada (nearshore), Asia outside China (Japan,
//            Taiwan, Vietnam, India), and the concentration (HHI) across the eight named partners.
//   csl      The Consolidated Screening List (trade.gov): the 11 export-control and sanctions lists of Commerce,
//            State and Treasury in one daily CSV. Weekly snapshots (SDN entities, Entity List entries and the share
//            addressed in China or Hong Kong, Chinese Military-Industrial Complex companies, Military End Users),
//            Entity List additions per month by start date, and each Entity List addition in the event window as an
//            event.
//   uflpa    DHS's Uyghur Forced Labor Prevention Act Entity List (goods made wholly or in part by these entities
//            are presumed barred from US import). Weekly entity count, additions per month by effective date, and
//            each addition in the event window as an event. An entity listed under several sections counts once, at
//            its earliest date.
// Additions per month count today's lists by date, so entities removed since then are not in them.
"use strict";

const { SchemaError, parseJson, ymd, weekStart, monthStart, addMonths, monthlyCounts, csvObjects, num } = require("./common");

const UA = "PMIC-collector/1.0 (public data research)";
const CSL_CSV = "https://data.trade.gov/downloadable_consolidated_screening_list/v1/consolidated.csv";
const CSL_PAGE = "https://www.trade.gov/consolidated-screening-list";
const UFLPA = "https://www.dhs.gov/uflpa-entity-list";
const FRED_SERIES = "https://fred.stlouisfed.org/series/";

// Census partner codes as FRED publishes them. IMP0004 is the world total.
const PARTNERS = { china: "IMPCH", mexico: "IMPMX", canada: "IMPCA", japan: "IMPJP", germany: "IMPGE", india: "IMP5330", vietnam: "IMP5520", taiwan: "IMP5830" };
const TOTAL = "IMP0004";
const NEARSHORE = ["mexico", "canada"];
const ASIA_EX_CHINA = ["japan", "taiwan", "vietnam", "india"];

const LIST = {
  sdn: "Specially Designated Nationals (SDN) - Treasury Department",
  el: "Entity List (EL) - Bureau of Industry and Security",
  cmic: "Non-SDN Chinese Military-Industrial Complex Companies List (CMIC) - Treasury Department",
  meu: "Military End User (MEU) List - Bureau of Industry and Security",
};

const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const unhtml = (s) => String(s).replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#0?39;|&apos;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
const MONTHS = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
const longDate = (s) => {
  const m = /([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/.exec(s || "");
  if (!m || !MONTHS[m[1].toLowerCase()]) return null;
  return `${m[3]}-${String(MONTHS[m[1].toLowerCase()]).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
};

// ---- imports ---------------------------------------------------------------------------------------------------

// rows by partner key (plus "total"): Map(month -> value). Trailing-12-month shares for each month that has all
// twelve months of every series.
function importShares(rows) {
  const keys = ["total", ...Object.keys(PARTNERS)];
  const months = [...rows.total.keys()].sort();
  const out = [];
  for (const m of months) {
    const window = Array.from({ length: 12 }, (_, i) => addMonths(m, -i));
    const sum = {};
    let ok = true;
    for (const k of keys) {
      const vals = window.map((w) => rows[k] && rows[k].get(w));
      if (vals.some((v) => v === undefined || v === null)) { ok = false; break; }
      sum[k] = vals.reduce((a, b) => a + b, 0);
    }
    if (!ok || !(sum.total > 0)) continue;
    const share = (ks) => round(100 * ks.reduce((a, k) => a + sum[k], 0) / sum.total);
    const named = Object.keys(PARTNERS).reduce((a, k) => a + sum[k], 0);
    out.push({
      month: m,
      imports_china_share: share(["china"]),
      imports_nearshore_share: share(NEARSHORE),
      imports_asia_ex_china_share: share(ASIA_EX_CHINA),
      imports_partner_hhi: round(Object.keys(PARTNERS).reduce((a, k) => a + (100 * sum[k] / named) ** 2, 0), 0),
      imports_named_partners_share: share(Object.keys(PARTNERS)),
    });
  }
  return out;
}

function parseFredCsv(text, id) {
  const lines = text.trim().split(/\r?\n/);
  const head = (lines.shift() || "").split(",")[0].replace(/"/g, "");
  if (!/^(observation_date|DATE)$/i.test(head)) throw new SchemaError(`fred csv ${id}: unexpected header '${head}'`);
  const m = new Map();
  for (const l of lines) {
    const [d, v] = l.split(",");
    const x = num(v);
    if (/^\d{4}-\d{2}-01$/.test(d) && x !== null) m.set(d, x);
  }
  if (!m.size) throw new SchemaError(`fred csv ${id}: no values`);
  return m;
}

async function fredMonthly(ctx, id, since) {
  const key = ctx.env.FRED_API_KEY;
  if (key) {
    const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${encodeURIComponent(id)}&api_key=${encodeURIComponent(key)}&file_type=json&observation_start=${since}`;
    const r = await ctx.get(`supplychain:fred:${id}`, url);
    const body = parseJson(r.text, `fred ${id}`);
    if (!Array.isArray(body.observations)) throw new SchemaError(`fred ${id}: no observations array`);
    const m = new Map();
    for (const o of body.observations) {
      const x = num(o.value);
      if (x !== null) m.set(o.date, x);
    }
    return { m, sha: r.sha256 };
  }
  const r = await ctx.get(`supplychain:fred:${id}`, `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${encodeURIComponent(id)}&cosd=${since}`);
  return { m: parseFredCsv(r.text, id), sha: r.sha256 };
}

// ---- Consolidated Screening List -------------------------------------------------------------------------------

// The country of an entry's first address: its last ", XX" two-letter code.
function cslCountry(addresses) {
  const first = String(addresses || "").split(";")[0];
  const m = /,\s*([A-Z]{2})\s*$/.exec(first.trim());
  return m ? m[1] : null;
}

function parseCsl(text) {
  const rows = csvObjects(text);
  if (!rows.length || !("source" in rows[0]) || !("start_date" in rows[0])) throw new SchemaError("csl: no source or start_date column");
  const list = rows.map((r) => ({ source: r.source, type: r.type, name: r.name, start_date: /^\d{4}-\d{2}-\d{2}$/.test(r.start_date) ? r.start_date : null, country: cslCountry(r.addresses), frn: r.federal_register_notice || null, url: r.source_list_url || null, id: r._id }));
  if (list.length < 5000) throw new SchemaError(`csl: only ${list.length} entries`);
  return list;
}

function cslMetrics(list) {
  const of = (src) => list.filter((e) => e.source === src);
  const el = of(LIST.el);
  if (!el.length) throw new SchemaError("csl: no Entity List entries");
  return {
    sdn_entities: of(LIST.sdn).filter((e) => e.type === "Entity").length,
    entity_list_entries: el.length,
    entity_list_china_pct: round(100 * el.filter((e) => e.country === "CN" || e.country === "HK").length / el.length),
    cmic_entities: of(LIST.cmic).length,
    meu_entities: of(LIST.meu).length,
  };
}

// ---- UFLPA Entity List -----------------------------------------------------------------------------------------

// Primary name (before any parenthesis) and aliases from "(and two aliases: A; and B)", "(also known as A; B)",
// "(formerly known as A)".
function namesOf(cell) {
  const t = unhtml(cell);
  const primary = t.replace(/\s*\(.*$/, "").replace(/[,;.\s]+$/, "").trim();
  const aliases = [];
  for (const m of t.matchAll(/\((?:and [a-z]+ aliases?:|also known as|formerly known as|a\.k\.a\.?)\s*([^)]*)\)/gi)) {
    for (const a of m[1].split(/;|\band\b(?=\s+[A-Z])/)) {
      const x = a.replace(/^\s*(and|or)\s+/i, "").replace(/[,;.\s]+$/, "").trim();
      if (x.length >= 3) aliases.push(x);
    }
  }
  return { name: primary, aliases: [...new Set(aliases)] };
}

const nameKey = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").trim();

function parseUflpa(html) {
  const out = new Map();
  for (const table of html.match(/<table[\s\S]*?<\/table>/g) || []) {
    for (const row of table.match(/<tr[\s\S]*?<\/tr>/g) || []) {
      const cells = row.match(/<td[\s\S]*?<\/td>/g);
      if (!cells || cells.length < 2) continue;
      const date = longDate(unhtml(cells[cells.length - 1]));
      const n = namesOf(cells[0].replace(/^<td[^>]*>|<\/td>$/g, ""));
      if (!date || !n.name) continue;
      const k = nameKey(n.name);
      const prior = out.get(k);
      if (!prior || date < prior.effective) out.set(k, { ...n, effective: date, aliases: [...new Set([...(prior ? prior.aliases : []), ...n.aliases])] });
      else prior.aliases = [...new Set([...prior.aliases, ...n.aliases])];
    }
  }
  const list = [...out.values()].sort((a, b) => (a.effective === b.effective ? a.name.localeCompare(b.name) : a.effective.localeCompare(b.effective)));
  if (list.length < 50) throw new SchemaError(`uflpa: only ${list.length} entities`);
  return list;
}

// ---- collect ---------------------------------------------------------------------------------------------------

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  const feed = (f) => series.filter((s) => s.params.feed === f);
  const week = weekStart(ymd(ctx.now));
  const evSince = ctx.eventSince();
  const push = (s, value, observation_time, period, source_url, raw_sha256) => {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return;
    out.observations.push({ series_id: s.series_id, observation_time, period, value: Number(value), source_url, raw_sha256 });
  };

  // Imports by partner
  const imp = feed("imports");
  if (imp.length) {
    try {
      const since = imp.map((s) => ctx.since(s)).sort()[0];
      const from = addMonths(monthStart(since), -12);
      const rows = {};
      const shas = [];
      for (const [k, id] of [["total", TOTAL], ...Object.entries(PARTNERS)]) {
        const r = await fredMonthly(ctx, id, from);
        rows[k] = r.m;
        shas.push(r.sha);
      }
      const shares = importShares(rows);
      if (!shares.length) throw new SchemaError("imports: no month has twelve months of every partner");
      for (const s of imp) {
        const cite = `${FRED_SERIES}${s.params.metric === "imports_china_share" ? PARTNERS.china : TOTAL}`;
        for (const x of shares) if (x.month >= ctx.since(s)) push(s, x[s.params.metric], x.month, `12 months to ${x.month.slice(0, 7)}`, cite, shas[0]);
      }
    } catch (e) {
      ctx.fail(imp.map((s) => s.series_id), e);
    }
  }

  // Consolidated Screening List
  const csl = feed("csl");
  if (csl.length) {
    try {
      const r = await ctx.get("supplychain:csl", CSL_CSV, { headers: { "User-Agent": UA } , bulk: true });
      const list = parseCsl(r.text);
      const vals = cslMetrics(list);
      const el = list.filter((e) => e.source === LIST.el);
      for (const s of csl) {
        if (s.params.metric === "entity_list_added") {
          for (const [m, n] of monthlyCounts(el.filter((e) => e.start_date).map((e) => [e.start_date, 1]), ctx.since(s), ctx.now)) push(s, n, m, m.slice(0, 7), CSL_PAGE, r.sha256);
        } else {
          push(s, vals[s.params.metric], week, `week of ${week}`, CSL_PAGE, r.sha256);
        }
      }
      for (const e of el) {
        if (!e.start_date || e.start_date < evSince) continue;
        out.events.push({
          external_id: `supplychain:el:${e.id}`.slice(0, 300),
          entity_id: "us-supply-chain",
          event_type: "entity_list",
          event_time: e.start_date,
          title: `Added to the Commerce Entity List: ${e.name}${e.country ? ` (${e.country})` : ""}`.slice(0, 300),
          severity: "medium",
          detail: { list: "Entity List (BIS)", name: e.name, country: e.country, federal_register_notice: e.frn, start_date: e.start_date },
          source_url: e.url || CSL_PAGE,
          raw_sha256: r.sha256,
        });
      }
    } catch (e) {
      ctx.fail(csl.map((s) => s.series_id), e);
    }
  }

  // UFLPA Entity List
  const uf = feed("uflpa");
  if (uf.length) {
    try {
      const r = await ctx.get("supplychain:uflpa", UFLPA, { headers: { "User-Agent": UA } });
      const list = parseUflpa(r.text);
      // The whole list goes to the hub with the next push (lib/sync.js reflists): DHS refuses data-centre
      // addresses, so the supplier pack on the hub's server screens against this copy.
      ctx.kvSet("uflpa_list", { list, loaded_at: new Date().toISOString(), sha256: r.sha256, source_url: UFLPA });
      for (const s of uf) {
        if (s.params.metric === "uflpa_added") {
          for (const [m, n] of monthlyCounts(list.map((e) => [e.effective, 1]), ctx.since(s), ctx.now)) push(s, n, m, m.slice(0, 7), UFLPA, r.sha256);
        } else {
          push(s, list.length, week, `week of ${week}`, UFLPA, r.sha256);
        }
      }
      for (const e of list) {
        if (e.effective < evSince) continue;
        out.events.push({
          external_id: `supplychain:uflpa:${nameKey(e.name)}:${e.effective}`.slice(0, 300),
          entity_id: "us-supply-chain",
          event_type: "uflpa_listing",
          event_time: e.effective,
          title: `Added to the UFLPA Entity List (forced labor, imports presumed barred): ${e.name}`.slice(0, 300),
          severity: "medium",
          detail: { list: "UFLPA Entity List (DHS)", name: e.name, aliases: e.aliases.slice(0, 5), effective: e.effective },
          source_url: UFLPA,
          raw_sha256: r.sha256,
        });
      }
    } catch (e) {
      ctx.fail(uf.map((s) => s.series_id), e);
    }
  }
  return out;
}

module.exports = { collect, importShares, parseFredCsv, parseCsl, cslMetrics, cslCountry, parseUflpa, namesOf, nameKey, PARTNERS, TOTAL };
