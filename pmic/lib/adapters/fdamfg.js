// FDA drug manufacturing (Batch 7.2, R9), no key. Three public FDA files:
//   decrs    Drug Establishments Current Registration Site: every registered drug establishment with its FEI,
//            firm, address (country code in parentheses) and operations; a daily zip (drls_reg.txt, tab separated).
//            Weekly snapshots for the US drug supply (registered sites, active-ingredient (API) sites and where they
//            are) and per company (sites matched on firm or registrant name, deduplicated by FEI, so subsidiaries
//            registered under Wyeth or Hospira count for Pfizer). A company's site added or no longer registered
//            becomes an event from the second pass on. Contact names and emails in the file are never read.
//   redlist  Import Alert 66-40, "Detention Without Physical Examination of Drugs From Firms Which Have Not Met Drug
//            GMPs": its red list of firms by country, with the date each was published. Weekly snapshot counts,
//            monthly additions by published date, and each listing inside the event window as an event.
//   dmf      The quarterly Drug Master File list (an xlsx linked from the DMF page; streamed, about 500 MB of sheet
//            XML): active Type II (drug substance) DMFs by holder and subject. Market series count Type II filings
//            per quarter and active Type II DMFs by submission quarter. Company series rate ingredient supply depth:
//            for each active ingredient in the company's openFDA NDC listings, the number of other firms holding an
//            active Type II DMF for it. Past quarters count today's active DMFs by submission date (DMFs closed
//            since then are not in the list), so the history is approximate. A list already read is not read again.
"use strict";

const { SchemaError, parseJson, ymd, weekStart, quarterStart, quarterOfDate, monthlyCounts } = require("./common");
const { unzip, eachSheetRow } = require("../xlsx");

const UA = "PMIC-collector/1.0 (public data research)";
const DECRS_ZIP = "https://www.accessdata.fda.gov/cder/drls_reg.zip";
const DECRS_PAGE = "https://www.fda.gov/drugs/drug-approvals-and-databases/drug-establishments-current-registration-site";
const REDLIST = "https://www.accessdata.fda.gov/cms_ia/importalert_189.html";
const DMF_PAGE = "https://www.fda.gov/drugs/drug-master-files-dmfs/list-drug-master-files-dmfs";
const NDC = "https://api.fda.gov/drug/ndc.json";
const DMF_QUARTERS_COMPANY = 20;
const CHINA_INDIA = new Set(["CHN", "IND"]);

const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const hhi = (counts) => {
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  return total ? round([...counts.values()].reduce((a, n) => a + (100 * n / total) ** 2, 0), 0) : null;
};
const tally = (items) => {
  const m = new Map();
  for (const k of items) m.set(k, (m.get(k) || 0) + 1);
  return m;
};

// ---- DECRS -------------------------------------------------------------------------------------------------------

function parseDecrs(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) throw new SchemaError("decrs: empty file");
  const head = lines[0].split("\t").map((c) => c.trim().toUpperCase());
  const col = (n) => head.indexOf(n);
  const ix = { fei: col("FEI_NUMBER"), firm: col("FIRM_NAME"), address: col("ADDRESS"), ops: col("OPERATIONS"), registrant: col("REGISTRANT_NAME") };
  for (const [k, i] of Object.entries(ix)) if (i < 0) throw new SchemaError(`decrs: no ${k} column (have ${head.join(", ")})`);
  const sites = [];
  for (const line of lines.slice(1)) {
    const c = line.split("\t").map((x) => x.trim());
    if (!c[ix.fei]) continue;
    const cc = /\(([A-Z]{3})\)\s*$/.exec(c[ix.address] || "");
    const ops = (c[ix.ops] || "").split(";").map((o) => o.trim().toUpperCase()).filter(Boolean);
    sites.push({ fei: c[ix.fei].replace(/^0+/, ""), firm: c[ix.firm] || "", registrant: c[ix.registrant] || "", country: cc ? cc[1] : "UNK", ops, api: ops.includes("API MANUFACTURE") });
  }
  if (sites.length < 1000) throw new SchemaError(`decrs: only ${sites.length} establishments`);
  return sites;
}

const byFei = (sites) => [...new Map(sites.map((s) => [s.fei, s])).values()];

function marketDecrs(sites) {
  const u = byFei(sites);
  const api = u.filter((s) => s.api);
  const apiBy = tally(api.map((s) => s.country));
  return {
    registered_sites: u.length,
    api_sites: api.length,
    api_sites_china_india_pct: api.length ? round(100 * api.filter((s) => CHINA_INDIA.has(s.country)).length / api.length) : null,
    api_site_country_hhi: hhi(apiBy),
    api_sites_us_pct: api.length ? round(100 * (apiBy.get("USA") || 0) / api.length) : null,
  };
}

function companySites(sites, pattern) {
  const re = new RegExp(pattern, "i");
  return byFei(sites.filter((s) => re.test(s.firm) || re.test(s.registrant)));
}

function companyDecrs(mine) {
  const by = tally(mine.map((s) => s.country));
  return {
    sites: mine.length,
    site_countries: by.size,
    site_country_hhi: hhi(by),
    foreign_sites_pct: mine.length ? round(100 * mine.filter((s) => s.country !== "USA").length / mine.length) : null,
    api_sites: mine.filter((s) => s.api).length,
  };
}

// ---- Import alert 66-40 red list --------------------------------------------------------------------------------

const unhtml = (s) => String(s).replace(/&amp;/g, "&").replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

function parseRedlist(html) {
  const at = html.indexOf("a.k.a. Red List");
  if (at < 0) throw new SchemaError("import alert 66-40: no red list heading");
  const parts = html.slice(at).split(/<div class="center"><h4>([^<]+)<\/h4><\/div>/);
  const firms = [];
  const seen = new Set();
  for (let i = 1; i < parts.length; i += 2) {
    const country = unhtml(parts[i]);
    for (const m of parts[i + 1].matchAll(/<div class="div-name floatleft">([^<]+?)\s*<\/div>\s*<div class="div-name floatright">Date Published\s*:\s*(\d{2})\/(\d{2})\/(\d{4})/g)) {
      const firm = { country, name: unhtml(m[1]), published: `${m[4]}-${m[2]}-${m[3]}` };
      const k = `${country}|${firm.name.toLowerCase()}|${firm.published}`;
      if (seen.has(k)) continue;
      seen.add(k);
      firms.push(firm);
    }
  }
  if (firms.length < 50) throw new SchemaError(`import alert 66-40: only ${firms.length} firms on the red list`);
  return firms;
}

// ---- Drug Master Files ------------------------------------------------------------------------------------------

const ORD = { 1: "1st", 2: "2nd", 3: "3rd", 4: "4th" };

// The newest DMF list workbook linked from the DMF page: {url, year, q}.
function dmfLink(html) {
  const found = [];
  for (const m of html.matchAll(/href="([^"]*\/media\/\d+\/download[^"]*)"[^>]*title="DMF (\d)(?:st|nd|rd|th) Quarter (\d{4})[^"]*Excel"/gi)) {
    found.push({ url: new URL(m[1].replace(/&amp;/g, "&"), "https://www.fda.gov").toString(), q: Number(m[2]), year: Number(m[3]) });
  }
  found.sort((a, b) => b.year - a.year || b.q - a.q);
  return found[0] || null;
}

const STOP = /\b(USP|NF|EP|BP|JP|PH\.? ?EUR\.?|IH|MICRONI[SZ]ED|STERILE|NON-STERILE|GRADE|PROCESS|DRUG SUBSTANCE|API|BULK|CRUDE|INTERMEDIATE|AMORPHOUS|CRYSTALLINE|FORM [A-Z0-9]+)\b/g;
// A DMF subject or an NDC ingredient name, normalized for matching: upper case, without bracketed notes,
// pharmacopoeia marks and physical-form words.
function normName(s) {
  return String(s || "").toUpperCase().replace(/\(.*?\)|\[.*?\]/g, " ").replace(STOP, " ").replace(/[^A-Z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}

const excelDate = (n) => (Number.isFinite(n) && n > 0 ? ymd(new Date(Date.UTC(1899, 11, 30) + n * 86400000)) : null);
const quarterEnd = (qs) => ymd(new Date(Date.UTC(Number(qs.slice(0, 4)), Number(qs.slice(5, 7)) + 2, 0)));
function quartersBetween(fromQs, toQs) {
  const out = [];
  for (let y = Number(fromQs.slice(0, 4)), q = Math.floor((Number(fromQs.slice(5, 7)) - 1) / 3) + 1; ; q === 4 ? (y++, (q = 1)) : q++) {
    const qs = quarterStart(y, q);
    if (qs > toQs) break;
    out.push(qs);
  }
  return out;
}

// Rows of the DMF workbook: header DMF#, STATUS, TYPE, SUBMIT DATE, HOLDER, SUBJECT (after a title row).
async function readDmf(buf) {
  const rows = [];
  let cols = null;
  await eachSheetRow(buf, (c) => {
    if (!cols) {
      const head = c.map((x) => String(x == null ? "" : x).trim().toUpperCase());
      if (head.includes("DMF#") && head.includes("HOLDER")) cols = { status: head.indexOf("STATUS"), type: head.indexOf("TYPE"), submit: head.indexOf("SUBMIT DATE"), holder: head.indexOf("HOLDER"), subject: head.indexOf("SUBJECT") };
      return;
    }
    if (c[cols.type] !== "II") return;
    rows.push({ active: c[cols.status] === "A", submitted: excelDate(Number(c[cols.submit])), holder: String(c[cols.holder] || "").trim().toUpperCase(), subject: normName(c[cols.subject]) });
  });
  if (!cols) throw new SchemaError("dmf list: no header row with DMF# and HOLDER");
  if (rows.length < 5000) throw new SchemaError(`dmf list: only ${rows.length} Type II rows`);
  return rows;
}

// Active Type II DMFs indexed by normalized subject: subject -> [{holder, submitted}].
function dmfIndex(rows) {
  const idx = new Map();
  for (const r of rows) {
    if (!r.active || !r.subject) continue;
    if (!idx.has(r.subject)) idx.set(r.subject, []);
    idx.get(r.subject).push(r);
  }
  return idx;
}

// For each ingredient, the active Type II DMFs whose subject is the ingredient or starts with it, by holders not the company.
function ingredientHolders(ingredients, idx, own) {
  const ownRe = own ? new RegExp(own, "i") : null;
  const keys = [...idx.keys()];
  return ingredients.map((name) => {
    const n = normName(name);
    const dmfs = n ? keys.filter((k) => k === n || k.startsWith(`${n} `)).flatMap((k) => idx.get(k)) : [];
    return { name, dmfs: dmfs.filter((d) => !(ownRe && ownRe.test(d.holder))) };
  });
}

// Supply depth as of a date: holders with an active Type II DMF submitted on or before it.
function depthAt(list, asOf) {
  const counts = list.map((i) => new Set(i.dmfs.filter((d) => d.submitted && d.submitted <= asOf).map((d) => d.holder)).size);
  const withDmf = counts.filter((n) => n > 0).sort((a, b) => a - b);
  const thin = withDmf.filter((n) => n <= 2).length;
  const mid = withDmf.length ? (withDmf.length % 2 ? withDmf[(withDmf.length - 1) / 2] : (withDmf[withDmf.length / 2 - 1] + withDmf[withDmf.length / 2]) / 2) : null;
  return {
    ingredients_thin_supply_pct: withDmf.length ? round(100 * thin / withDmf.length) : null,
    ingredient_outside_holders_median: mid,
    ingredients_no_outside_dmf_pct: list.length ? round(100 * (list.length - withDmf.length) / list.length) : null,
    thin: list.filter((_, i) => counts[i] > 0 && counts[i] <= 2).map((x, i) => x.name),
  };
}

async function companyIngredients(ctx, labelers) {
  const names = new Set();
  for (const l of labelers) {
    const url = `${NDC}?search=labeler_name:%22${encodeURIComponent(l).replace(/%20/g, "+")}%22&count=active_ingredients.name.exact&limit=1000`;
    const r = await ctx.get(`fdamfg:ndc:${l}`, url, { headers: { Accept: "application/json" } }, { allowStatus: [404] });
    if (r.status === 404) continue;
    const body = parseJson(r.text, `openFDA NDC ${l}`);
    if (!Array.isArray(body.results)) throw new SchemaError(`openFDA NDC ${l}: no results array`);
    for (const x of body.results) if (x.term) names.add(x.term);
  }
  return [...names].sort();
}

// ---- collect ----------------------------------------------------------------------------------------------------

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  const feed = (f) => series.filter((s) => s.params.feed === f);
  const week = weekStart(ymd(ctx.now));
  const today = ymd(ctx.now);
  const evSince = ctx.eventSince();
  const push = (s, value, observation_time, period, source_url, raw_sha256) => {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return;
    out.observations.push({ series_id: s.series_id, observation_time, period, value: Number(value), source_url, raw_sha256 });
  };

  // DECRS
  const decrs = feed("decrs");
  if (decrs.length) {
    try {
      const r = await ctx.get("fdamfg:decrs", DECRS_ZIP, { headers: { "User-Agent": UA }, binary: true, bulk: true });
      const z = unzip(Buffer.from(r.text, "base64"));
      const name = z.names.find((n) => /\.txt$/i.test(n));
      if (!name) throw new SchemaError("decrs: no .txt in the zip");
      const sites = parseDecrs(z.read(name));
      const market = marketDecrs(sites);
      const byCo = new Map();
      for (const s of decrs) {
        let vals = market;
        if (s.params.company) {
          if (!byCo.has(s.params.company)) {
            const mine = companySites(sites, s.params.decrs);
            byCo.set(s.params.company, { mine, vals: companyDecrs(mine) });
          }
          vals = byCo.get(s.params.company).vals;
        }
        push(s, vals[s.params.metric], week, `week of ${week}`, DECRS_PAGE, r.sha256);
      }
      // A company's establishment added or no longer registered, against the last pass's set.
      for (const [co, { mine }] of byCo) {
        const now = Object.fromEntries(mine.map((s) => [s.fei, { firm: s.firm, country: s.country }]));
        const prior = ctx.kvGet(`sites:${co}`);
        if (prior) {
          const coName = (ctx.catalog.entities.find((e) => e.entity_id === co) || {}).name || co;
          for (const [fei, s] of Object.entries(now)) if (!prior[fei]) out.events.push(siteEvent(co, coName, fei, s, "added", today, r.sha256));
          for (const [fei, s] of Object.entries(prior)) if (!now[fei]) out.events.push(siteEvent(co, coName, fei, s, "removed", today, r.sha256));
        }
        ctx.kvSet(`sites:${co}`, now);
      }
    } catch (e) {
      ctx.fail(decrs.map((s) => s.series_id), e);
    }
  }

  // Import alert 66-40 red list
  const red = feed("redlist");
  if (red.length) {
    try {
      const r = await ctx.get("fdamfg:redlist", REDLIST, { headers: { "User-Agent": UA } });
      const firms = parseRedlist(r.text);
      const ci = firms.filter((f) => f.country === "CHINA" || f.country === "INDIA").length;
      for (const s of red) {
        if (s.params.metric === "redlist_added") {
          for (const [m, n] of monthlyCounts(firms.map((f) => [f.published, 1]), ctx.since(s), ctx.now)) push(s, n, m, m.slice(0, 7), REDLIST, r.sha256);
        } else {
          push(s, s.params.metric === "redlist_china_india" ? ci : firms.length, week, `week of ${week}`, REDLIST, r.sha256);
        }
      }
      for (const f of firms) {
        if (f.published < evSince) continue;
        out.events.push({
          external_id: `fdamfg:ia66-40:${f.country}:${f.name}:${f.published}`.slice(0, 300),
          entity_id: "us-drug-supply",
          event_type: "import_alert",
          event_time: f.published,
          title: `FDA import alert 66-40 (drug GMP red list): ${f.name}, ${f.country}`.slice(0, 300),
          severity: "medium",
          detail: { alert: "66-40", firm: f.name, country: f.country, published: f.published },
          source_url: REDLIST,
          raw_sha256: r.sha256,
        });
      }
    } catch (e) {
      ctx.fail(red.map((s) => s.series_id), e);
    }
  }

  // Drug Master Files
  const dmf = feed("dmf");
  if (dmf.length) {
    try {
      const page = await ctx.get("fdamfg:dmf:page", DMF_PAGE, { headers: { "User-Agent": UA } });
      const link = dmfLink(page.text);
      if (!link) throw new SchemaError("dmf page: no quarterly Excel list linked");
      if (ctx.kvGet("dmf:read") !== link.url) {
        const r = await ctx.get(`fdamfg:dmf:${link.year}q${link.q}`, link.url, { headers: { "User-Agent": UA }, binary: true, bulk: true });
        const rows = await readDmf(Buffer.from(r.text, "base64"));
        const listQ = quarterStart(link.year, link.q);
        const idx = dmfIndex(rows);
        const cite = DMF_PAGE;
        const ingredientsByCo = new Map();
        for (const s of dmf) {
          const since = s.params.company ? quartersBetween(quarterOfDate(ctx.since(s)), listQ).slice(-DMF_QUARTERS_COMPANY)[0] : quarterOfDate(ctx.since(s));
          const quarters = quartersBetween(since, listQ);
          if (!s.params.company) {
            for (const qs of quarters) {
              const qe = quarterEnd(qs);
              const v = s.params.metric === "type2_dmfs_new"
                ? rows.filter((x) => x.submitted && x.submitted >= qs && x.submitted <= qe).length
                : rows.filter((x) => x.active && x.submitted && x.submitted <= qe).length;
              push(s, v, qs, `${qs.slice(0, 4)}-Q${Math.floor((Number(qs.slice(5, 7)) - 1) / 3) + 1}`, cite, r.sha256);
            }
            continue;
          }
          if (!ingredientsByCo.has(s.params.company)) {
            const names = await companyIngredients(ctx, s.params.labelers || []);
            ingredientsByCo.set(s.params.company, ingredientHolders(names, idx, s.params.own));
          }
          const list = ingredientsByCo.get(s.params.company);
          if (!list.length) throw new SchemaError(`openFDA NDC: no ingredients for ${s.params.company}`);
          for (const qs of quarters) {
            push(s, depthAt(list, quarterEnd(qs))[s.params.metric], qs, `${qs.slice(0, 4)}-Q${Math.floor((Number(qs.slice(5, 7)) - 1) / 3) + 1}`, cite, r.sha256);
          }
        }
        ctx.kvSet("dmf:read", link.url);
        ctx.notes.push(`dmf: read the ${ORD[link.q]} quarter ${link.year} list (${rows.length} Type II rows)`);
      }
    } catch (e) {
      ctx.fail(dmf.map((s) => s.series_id), e);
    }
  }
  return out;
}

function siteEvent(co, coName, fei, s, change, today, sha) {
  return {
    external_id: `fdamfg:site:${co}:${fei}:${change}:${today}`,
    entity_id: co,
    event_type: "facility_registration",
    event_time: today,
    title: (change === "added" ? `New FDA drug establishment registration for ${coName}: ${s.firm} (${s.country}, FEI ${fei})` : `FDA drug establishment no longer registered for ${coName}: ${s.firm} (${s.country}, FEI ${fei})`).slice(0, 300),
    severity: "low",
    detail: { fei, firm: s.firm, country: s.country, change },
    source_url: DECRS_PAGE,
    raw_sha256: sha,
  };
}

module.exports = { collect, parseDecrs, marketDecrs, companySites, companyDecrs, parseRedlist, dmfLink, normName, readDmf, dmfIndex, ingredientHolders, depthAt };
