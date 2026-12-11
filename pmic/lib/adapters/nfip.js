// OpenFEMA NFIP Redacted Claims v3 (Batch 5.1), no key. One row per National Flood Insurance Program
// claim with its date of loss, state and county (no policyholder data). Per state (params.region):
//   feed "claims": claims by month of loss
//   feed "paid":   building + contents + increased-cost-of-compliance paid, by month of loss (USD).
//                  Open claims have no amount yet, so the two newest months are left out (PAID_LAG) and
//                  later months still revise upward as claims close.
// A dated loss event per (state, date of loss) with 10 or more claims, listing the counties (5-digit FIPS)
// and the flood event name FEMA gives it, on the state's entity (us-xx).
"use strict";

const { SchemaError, parseJson, anyDate, monthlyCounts } = require("./common");

const BASE = "https://www.fema.gov/api/open/v3/NfipClaims";
const CITE = "https://www.fema.gov/openfema-data-page/fima-nfip-redacted-claims-v2";
const PAGE = 10000;
const CLUSTER_MIN = 10;
const CLUSTER_HIGH = 200;
const PAID_LAG = 2;

const paidOf = (x) => ["amountPaidOnBuildingClaim", "amountPaidOnContentsClaim", "amountPaidOnIncreasedCostOfComplianceClaim"]
  .reduce((t, k) => t + (Number.isFinite(Number(x[k])) ? Number(x[k]) : 0), 0);

// Claims into {state -> [{date, paid, county, event}]}; rows without a state or a date are dropped.
function claimsOf(rows) {
  const byState = new Map();
  for (const x of rows) {
    const date = anyDate(x.dateOfLoss);
    if (!x.state || !date) continue;
    if (!byState.has(x.state)) byState.set(x.state, []);
    byState.get(x.state).push({ date, paid: paidOf(x), county: x.countyCode ? String(x.countyCode).padStart(5, "0") : null, event: x.floodEvent || null });
  }
  return byState;
}

// Same-day clusters of CLUSTER_MIN or more claims in one state.
function clustersOf(state, claims) {
  const byDay = new Map();
  for (const c of claims) {
    if (!byDay.has(c.date)) byDay.set(c.date, []);
    byDay.get(c.date).push(c);
  }
  const out = [];
  for (const [date, cs] of byDay) {
    if (cs.length < CLUSTER_MIN) continue;
    const counties = new Map();
    for (const c of cs) if (c.county) counties.set(c.county, (counties.get(c.county) || 0) + 1);
    const top = [...counties].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const names = [...new Set(cs.map((c) => c.event).filter(Boolean))];
    out.push({ state, date, claims: cs.length, paid_usd: Math.round(cs.reduce((t, c) => t + c.paid, 0)), counties: top.map(([fips, n]) => ({ fips, claims: n })), flood_events: names });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  try {
    const since = series.map((s) => ctx.since(s)).concat(ctx.eventSince()).sort()[0];
    const rows = [];
    let sha = null;
    for (let skip = 0; skip < 400000; skip += PAGE) {
      const filter = encodeURIComponent(`dateOfLoss ge '${since}'`);
      const select = "dateOfLoss,state,countyCode,amountPaidOnBuildingClaim,amountPaidOnContentsClaim,amountPaidOnIncreasedCostOfComplianceClaim,floodEvent";
      const url = `${BASE}?$filter=${filter}&$select=${select}&$orderby=id&$top=${PAGE}&$skip=${skip}`;
      const r = await ctx.get(`nfip:claims:${skip}`, url, { headers: { Accept: "application/json" } });
      sha = r.sha256;
      const page = parseJson(r.text, "openfema nfip claims").NfipClaims;
      if (!Array.isArray(page)) throw new SchemaError("openfema: no NfipClaims array");
      rows.push(...page);
      if (page.length < PAGE) break;
    }
    const byState = claimsOf(rows);
    for (const s of series) {
      const claims = byState.get(s.params.region) || [];
      const f = s.params.feed;
      if (f !== "claims" && f !== "paid") throw new SchemaError(`nfip: unknown feed '${f}'`);
      // For paid amounts, "now" moves back PAID_LAG months so unsettled months are not read as calm.
      const until = f === "paid" ? new Date(Date.UTC(ctx.now.getUTCFullYear(), ctx.now.getUTCMonth() - PAID_LAG, 1)) : ctx.now;
      for (const [m, v] of monthlyCounts(claims.map((c) => [c.date, f === "claims" ? 1 : c.paid]), ctx.since(s), until)) {
        out.observations.push({ series_id: s.series_id, observation_time: m, period: m.slice(0, 7), value: Math.round(v), source_url: CITE, raw_sha256: sha });
      }
    }
    const eventSince = ctx.eventSince();
    const states = new Set(series.map((s) => s.params.region));
    for (const st of states) {
      for (const c of clustersOf(st, byState.get(st) || [])) {
        if (c.date < eventSince) continue;
        const where = c.counties.slice(0, 3).map((x) => x.fips).join(", ");
        out.events.push({
          external_id: `nfip:${st}:${c.date}`,
          entity_id: `us-${st.toLowerCase()}`,
          event_type: "flood_insurance_losses",
          event_time: c.date,
          title: `${c.claims} NFIP flood claims in ${st} with loss on ${c.date}${c.flood_events.length ? ` (${c.flood_events[0]})` : ""}${where ? `; counties ${where}` : ""}`.slice(0, 300),
          severity: c.claims >= CLUSTER_HIGH ? "high" : "medium",
          detail: { state: st, claims: c.claims, paid_usd_so_far: c.paid_usd, county_fips: c.counties.slice(0, 25), flood_events: c.flood_events },
          source_url: CITE,
          raw_sha256: sha,
        });
      }
    }
  } catch (e) {
    ctx.fail(series.map((s) => s.series_id), e);
  }
  return out;
}

module.exports = { collect, claimsOf, clustersOf };
