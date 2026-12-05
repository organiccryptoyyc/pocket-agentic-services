// Pocket Network (Shannon) indexer, data.pocket.network GraphQL, no key. One request per 12 weeks:
// per complete week, the estimated relays (the throughput figure PoktScan quotes) and claimed
// relays from the indexer's weekly block stats (getBlockStatsJson; the indexer dropped the generic
// blocks aggregates in Dec 2026), plus the staked supplier, application, validator and gateway
// counts and the supplier and validator stake (POKT) on the last block of the week.
"use strict";

const { SchemaError, parseJson, completeWeeks, ymd } = require("./common");

const CHUNK = 12; // weeks per request: the indexer caps query complexity at 150 (20 weeks = 161)
const URL_GQL = "https://data.pocket.network/graphql";
const CITE = "https://poktscan.com";
const addDays = (d, n) => ymd(new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000));
const FIELD = { estimated_relays: "est", claimed_relays: "claimed", staked_suppliers: "suppliers", staked_apps: "apps", supplier_stake: "supplierStake", validators: "validators", validator_stake: "validatorStake", gateways: "gateways" };
const pokt = (u) => (u === null || u === undefined ? null : Math.round(Number(u) / 1e6)); // upokt -> POKT

function weeklyQuery(weeks) {
  const start = weeks[0];
  const end = addDays(weeks[weeks.length - 1], 7);
  const lasts = weeks.map((w, i) => `l${i}: blocks(filter:{timestamp:{lessThan:"${addDays(w, 7)}T00:00:00"}}, orderBy: ID_DESC, first: 1){ nodes { stakedSuppliers stakedApps stakedSuppliersTokens stakedValidators stakedValidatorsTokens stakedGateways } }`);
  return `{ stats: getBlockStatsJson(rangeStart:"${start}T00:00:00Z", rangeEnd:"${end}T00:00:00Z", bucket:"week") ${lasts.join(" ")} }`;
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  try {
    const since = series.map((s) => ctx.since(s)).sort()[0];
    const weeks = completeWeeks(since, ctx.now);
    const rows = new Map();
    let sha = null;
    for (let i = 0; i < weeks.length; i += CHUNK) {
      const chunk = weeks.slice(i, i + CHUNK);
      const r = await ctx.get(`pokt:weeks:${chunk[0]}`, URL_GQL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: weeklyQuery(chunk) }) });
      sha = r.sha256;
      const body = parseJson(r.text, "pokt graphql");
      if (body.errors) throw new SchemaError(`pokt graphql: ${body.errors.map((e) => e.message).join("; ").slice(0, 300)}`);
      const stats = body.data && body.data.stats;
      if (!stats || !Array.isArray(stats.data)) throw new SchemaError("pokt graphql: getBlockStatsJson returned no data array");
      const byWeek = new Map(stats.data.map((b) => [String(b.bucket_start || "").slice(0, 10), b]));
      chunk.forEach((w, k) => {
        const b = byWeek.get(w);
        const last = body.data[`l${k}`] && body.data[`l${k}`].nodes && body.data[`l${k}`].nodes[0];
        if (!b || b.estimated_relays === null || b.estimated_relays === undefined) return;
        rows.set(w, { est: Number(b.estimated_relays), claimed: Number(b.relays), suppliers: last ? last.stakedSuppliers : null, apps: last ? last.stakedApps : null, supplierStake: last ? pokt(last.stakedSuppliersTokens) : null, validators: last ? last.stakedValidators : null, validatorStake: last ? pokt(last.stakedValidatorsTokens) : null, gateways: last ? last.stakedGateways : null });
      });
    }
    for (const s of series) {
      const f = FIELD[s.params.feed];
      if (!f) throw new SchemaError(`pokt: unknown feed '${s.params.feed}'`);
      const since2 = ctx.since(s);
      for (const [w, v] of rows) {
        if (w < since2 || v[f] === null || !Number.isFinite(v[f])) continue;
        out.observations.push({ series_id: s.series_id, observation_time: w, period: `week of ${w}`, value: v[f], source_url: CITE, raw_sha256: sha });
      }
    }
  } catch (e) {
    ctx.fail(series.map((s) => s.series_id), e);
  }
  return out;
}

module.exports = { collect, weeklyQuery };
