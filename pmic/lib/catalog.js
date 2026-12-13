// Loads config/*.json and expands the SEC, World Bank, openFDA, Wikipedia and ClinicalTrials.gov templates into one flat
// series catalog. Everything downstream (collector, scoring, query API) works off this list.
"use strict";

const fs = require("fs");
const path = require("path");

const CONFIG_DIR = path.resolve(process.env.PMIC_CONFIG_DIR || path.join(__dirname, "..", "config"));
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

// Optional config files (regions.json): absent means none.
function readOptional(name) {
  const p = path.join(CONFIG_DIR, name);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
}

function readConfig(name) {
  return JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, name), "utf8"));
}

function load() {
  const { sources, purged_sources: purged = [], purged_series: purgedSeries = [] } = readConfig("sources.json");
  const cfg = readConfig("series.json");
  const retention = readConfig("retention.json");
  const bySource = new Map(sources.map((s) => [s.source_id, s]));
  const entities = cfg.entities.map((e) => ({ ...e }));
  const series = cfg.series.map((s) => ({ ...s }));

  // World Bank: one annual series per (country, indicator).
  const wbSkip = new Set(cfg.worldbank.skip || []);
  for (const country of cfg.worldbank.countries) {
    for (const ind of cfg.worldbank.indicators) {
      if (wbSkip.has(`${country}:${ind.id}`)) continue;
      series.push({
        series_id: `worldbank:${country}:${ind.id}`,
        source_id: "worldbank",
        entity_id: country,
        metric_name: ind.metric_name,
        label: ind.label,
        unit: ind.unit,
        frequency: "annual",
        category: ind.category,
        industry: ind.industry,
        polarity: ind.polarity,
        transform: "level",
        params: { country: country.toUpperCase(), indicator: ind.id },
      });
    }
  }

  // SEC: a company entity per ticker, XBRL metric series, ratio series, and a weekly Form 4 count.
  for (const co of cfg.sec.companies) {
    const entity_id = co.ticker.toLowerCase();
    entities.push({ entity_id, entity_type: "company", name: co.name, ticker: co.ticker, cik: co.cik, geography: "US", industry: co.industry });
    const base = { source_id: "sec", entity_id, category: "market", industry: co.industry, transform: "level", params: { cik: co.cik, ticker: co.ticker } };
    const skip = new Set(co.skip_metrics || []);
    for (const m of cfg.sec.metrics) {
      if (skip.has(m.metric_name)) continue;
      if (m.kind === "duration") {
        // skip_metrics may also name one side (dividends_q: Disney pays twice a year, so no quarters).
        if (!skip.has(`${m.metric_name}_q`)) series.push({ ...base, series_id: `sec:${co.ticker}:${m.metric_name}_q`, metric_name: `${m.metric_name}_q`, label: `${m.label}, quarterly`, unit: m.unit, frequency: "quarterly", polarity: m.polarity, transform: "yoy_pct" });
        if (!skip.has(`${m.metric_name}_fy`)) series.push({ ...base, series_id: `sec:${co.ticker}:${m.metric_name}_fy`, metric_name: `${m.metric_name}_fy`, label: `${m.label}, fiscal year`, unit: m.unit, frequency: "annual", polarity: m.polarity, transform: "yoy_pct" });
      } else {
        series.push({ ...base, series_id: `sec:${co.ticker}:${m.metric_name}`, metric_name: m.metric_name, label: m.label, unit: m.unit, frequency: "quarterly", polarity: m.polarity });
      }
    }
    for (const r of cfg.sec.ratios) {
      if (skip.has(r.metric_name) || skip.has(r.numerator) || skip.has(r.denominator)) continue;
      series.push({ ...base, series_id: `sec:${co.ticker}:${r.metric_name}`, metric_name: r.metric_name, label: r.label, unit: r.unit, frequency: "quarterly", polarity: r.polarity });
    }
    series.push({ ...base, series_id: `sec:${co.ticker}:insider_form4_weekly`, metric_name: "insider_form4_weekly", label: "Insider transaction filings (Form 4), weekly", unit: "count", frequency: "weekly", polarity: 0, category: "market" });
    for (const m of cfg.sec.insider_metrics || []) {
      series.push({ ...base, series_id: `sec:${co.ticker}:${m.metric_name}`, metric_name: m.metric_name, label: m.label, unit: "usd", frequency: "weekly", polarity: m.polarity, category: "market" });
    }
    if (co.wiki && cfg.wikimedia) {
      for (const m of cfg.wikimedia.metrics) {
        series.push({ series_id: `wikimedia:${co.ticker}:${m.metric_name}`, source_id: "wikimedia", entity_id, metric_name: m.metric_name, label: m.label, unit: "count", frequency: "weekly", category: "attention", industry: co.industry, polarity: 1, transform: "level", params: { feed: m.feed, article: co.wiki } });
      }
    }
    if (co.ctgov_sponsors && cfg.clinicaltrials) {
      for (const m of cfg.clinicaltrials.metrics) {
        series.push({ series_id: `ctgov:${co.ticker}:${m.metric_name}`, source_id: "ctgov", entity_id, metric_name: m.metric_name, label: m.label, unit: "count", frequency: m.frequency, category: "health", industry: "pharma", polarity: m.polarity, transform: "level", params: { sponsors: co.ctgov_sponsors } });
      }
    }
    if (cfg.fails_to_deliver) {
      for (const m of cfg.fails_to_deliver.metrics) {
        series.push({ series_id: `secftd:${co.ticker}:${m.metric_name}`, source_id: "secftd", entity_id, metric_name: m.metric_name, label: m.label, unit: "usd", frequency: "monthly", category: "market", industry: co.industry, polarity: m.polarity, transform: "level", params: { ticker: co.ticker } });
      }
    }
    if (cfg.institutional && co.cusip) {
      for (const m of cfg.institutional.metrics) {
        series.push({ series_id: `sec13f:${co.ticker}:${m.metric_name}`, source_id: "sec13f", entity_id, metric_name: m.metric_name, label: m.label, unit: m.unit, frequency: "quarterly", category: "market", industry: co.industry, polarity: m.polarity, transform: m.transform, params: { cusip: co.cusip, feed: m.feed } });
      }
    }
    if (co.fda_firm) {
      for (const f of cfg.openfda.company_feeds) {
        series.push({ series_id: `openfda:${co.ticker}:${f.metric_name}`, source_id: "openfda", entity_id, metric_name: f.metric_name, label: f.label.replace("{firm}", co.fda_firm), unit: "count", frequency: "weekly", category: "health", industry: "pharma", polarity: f.polarity, transform: "level", ...(f.fresh_allowance_days ? { fresh_allowance_days: f.fresh_allowance_days } : {}), params: { feed: f.feed, firm: co.fda_firm, firms: [co.fda_firm, ...(co.fda_aliases || [])], labelers: co.dailymed_labelers || [co.fda_firm] } });
      }
    }
  }

  for (const f of cfg.openfda.feeds) {
    series.push({ series_id: `openfda:${f.metric_name}`, source_id: "openfda", entity_id: "us-drug-market", metric_name: f.metric_name, label: f.label, unit: "count", frequency: "weekly", category: "health", industry: "pharma", polarity: f.polarity, transform: "level", ...(f.fresh_allowance_days ? { fresh_allowance_days: f.fresh_allowance_days } : {}), params: { feed: f.feed } });
  }

  // Regions (Batch 5.1): one geography entity per US state or territory (us-tx) and Canadian province or
  // territory (ca-bc), and one monthly or daily hazard series per (region, metric) in config/regions.json.
  const regions = readOptional("regions.json");
  if (regions) {
    const add = (country, r, m) => {
      if (m.quakes_only && !r.quakes) return;
      if (m.codes && !m.codes.includes(r.code)) return; // a source covering some regions only (WARN: CA, TX)
      const entity_id = `${country}-${r.code.toLowerCase()}`;
      series.push({
        series_id: `${m.source_id}:${entity_id}:${m.key}`, source_id: m.source_id, entity_id, metric_name: m.metric_name,
        label: m.label.replace("{name}", r.name), unit: m.unit, frequency: m.frequency || "monthly", category: m.category || "hazards", industry: m.category || "hazards",
        polarity: m.polarity, transform: "level", params: { ...m.params, country: country.toUpperCase(), region: r.code, ...(r.fips ? { fips: r.fips } : {}) },
      });
    };
    for (const [country, list, metrics] of [["us", regions.us, regions.us_metrics], ["ca", regions.ca, regions.ca_metrics]]) {
      for (const r of list) {
        const id = `${country}-${r.code.toLowerCase()}`;
        // The 12 states the macro pack's state-labor brief already reads (us-ca, us-tx, ...) keep their entity.
        if (!entities.some((e) => e.entity_id === id)) entities.push({ entity_id: id, entity_type: "geography", name: r.name, geography: country.toUpperCase(), industry: "hazards" });
        for (const m of metrics) add(country, r, m);
      }
    }
  }

  // Electricity (Batch 7.1): one entity per EIA grid region (grid-cal, grid-us48) with a daily series per region
  // metric, and national series on us-power (config/series.json; gas storage on us-energy) in config/energy.json.
  const energy = readOptional("energy.json");
  if (energy) {
    const base = { source_id: "eiaapi", category: "energy", industry: "electricity", transform: "level" };
    for (const r of energy.regions) {
      const entity_id = `grid-${r.code.toLowerCase()}`;
      entities.push({ entity_id, entity_type: "geography", name: `${r.name} grid region`, geography: "US", industry: "electricity" });
      for (const m of energy.region_metrics) {
        series.push({ ...base, series_id: `eiaapi:${entity_id}:${m.key}`, entity_id, metric_name: m.metric_name, label: m.label.replace("{name}", r.name),
          unit: m.unit, frequency: "daily", polarity: m.polarity, params: { ...m.params, respondent: r.code } });
      }
    }
    for (const m of energy.national) {
      const entity_id = m.params.feed === "gas_storage" ? "us-energy" : "us-power";
      series.push({ ...base, series_id: `eiaapi:${entity_id}:${m.key}`, entity_id, metric_name: m.metric_name, label: m.label,
        unit: m.unit, frequency: m.frequency, polarity: m.polarity, params: { ...m.params } });
    }
  }

  // Per-company series from a config file of name patterns and metrics: <source>:<entity_id>:<key>, with the
  // company's patterns in params. Batch 6.1: workforce.json (WARN, DOL). Batch 6.2: distress.json (DOJ, FTC, CPSC).
  const perCompany = (file, category) => {
    const cfgFile = readOptional(file);
    if (!cfgFile) return null;
    for (const [entity_id, co] of Object.entries(cfgFile.companies)) {
      const e = entities.find((x) => x.entity_id === entity_id);
      if (!e) throw new Error(`${file}: unknown company '${entity_id}'`);
      for (const m of cfgFile.metrics) {
        series.push({
          series_id: `${m.source_id}:${entity_id}:${m.key}`, source_id: m.source_id, entity_id, metric_name: m.metric_name,
          label: m.label.replace("{name}", e.name), unit: m.unit, frequency: m.frequency || "monthly", category, industry: e.industry || null,
          polarity: m.polarity, transform: "level", params: { ...m.params, company: entity_id, ...co },
        });
      }
    }
    return cfgFile;
  };
  // Drug manufacturing (Batch 7.2): market series on us-drug-supply plus per-company series, in manufacturing.json.
  const mfgFile = readOptional("manufacturing.json");
  if (mfgFile) {
    for (const m of mfgFile.market) {
      series.push({ series_id: `fdamfg:us-drug-supply:${m.key}`, source_id: "fdamfg", entity_id: "us-drug-supply", metric_name: m.metric_name, label: m.label,
        unit: m.unit, frequency: m.frequency, category: "manufacturing", industry: "pharma", polarity: m.polarity, transform: "level", params: { ...m.params } });
    }
  }
  // Supply chain (Batch 7.3): market series on us-supply-chain, in supplychain.json.
  const scFile = readOptional("supplychain.json");
  if (scFile) {
    for (const m of scFile.market) {
      series.push({ series_id: `supplychain:us-supply-chain:${m.key}`, source_id: "supplychain", entity_id: "us-supply-chain", metric_name: m.metric_name, label: m.label,
        unit: m.unit, frequency: m.frequency, category: "supply_chain", industry: null, polarity: m.polarity, transform: "level", params: { ...m.params } });
    }
  }
  const manufacturing = perCompany("manufacturing.json", "manufacturing");
  const workforce = perCompany("workforce.json", "workforce");
  const distress = perCompany("distress.json", "distress");

  const entityIds = new Set();
  for (const e of entities) {
    if (!ID_RE.test(e.entity_id)) throw new Error(`entity_id '${e.entity_id}' must match ${ID_RE}`);
    if (entityIds.has(e.entity_id)) throw new Error(`duplicate entity_id '${e.entity_id}'`);
    entityIds.add(e.entity_id);
  }
  const entityById = new Map(entities.map((e) => [e.entity_id, e]));
  const seen = new Set();
  for (const s of series) {
    if (seen.has(s.series_id)) throw new Error(`duplicate series_id '${s.series_id}'`);
    seen.add(s.series_id);
    const src = bySource.get(s.source_id);
    if (!src) throw new Error(`series ${s.series_id}: unknown source_id '${s.source_id}'`);
    if (!entityIds.has(s.entity_id)) throw new Error(`series ${s.series_id}: unknown entity_id '${s.entity_id}'`);
    s.cadence_minutes = s.cadence_minutes || src.cadence_minutes;
    s.retention_class = s.retention_class || retention.default_class_by_frequency[s.frequency] || "standard";
    if (!(s.retention_class in retention.classes)) throw new Error(`series ${s.series_id}: unknown retention_class '${s.retention_class}'`);
    s.geography = s.geography || entityById.get(s.entity_id).geography || null;
    s.params = s.params || {};
  }

  return { sources, entities, series, retention, sec: cfg.sec, openfda: cfg.openfda, regions, workforce, distress, energy, manufacturing, purged_sources: purged.map((x) => x.source_id), purged_series: purgedSeries.map((x) => x.series_id) };
}

module.exports = { load, CONFIG_DIR, ID_RE };
