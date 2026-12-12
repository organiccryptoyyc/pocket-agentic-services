// Crypto held by US-listed companies (corporate treasuries), from SEC XBRL company facts (public
// domain; SEC fair access needs PMIC_SEC_USER_AGENT). Since ASU 2023-08, companies report crypto at
// fair value under CryptoAssetFairValue, or split into CryptoAssetFairValueCurrent and
// ...Noncurrent. Per quarter-end frame (CYyyyyQnI) the value is the larger of the total tag and the
// sum of the split tags (some filers put only a small item under the total tag and the holdings
// under the split ones). One company facts pull per company per pass.
//   params.metric "fair_value"   one company's crypto at fair value, USD, quarterly
//   params.metric "total"        the sum over params.members (series ids) for quarters where every
//                                member has a value, so the total never jumps on a missing filer
"use strict";

const { SchemaError, parseJson } = require("./common");
const { framed, filingUrl } = require("./sec");

const I_FRAME = /^CY(\d{4})Q([1-4])I$/;

function fairValues(facts) {
  const total = framed(facts, ["CryptoAssetFairValue"], I_FRAME);
  const cur = framed(facts, ["CryptoAssetFairValueCurrent"], I_FRAME);
  const non = framed(facts, ["CryptoAssetFairValueNoncurrent"], I_FRAME);
  const out = new Map();
  for (const frame of new Set([...total.keys(), ...cur.keys(), ...non.keys()])) {
    const t = total.get(frame);
    const split = (cur.get(frame) ? cur.get(frame).val : 0) + (non.get(frame) ? non.get(frame).val : 0);
    const pick = t && t.val >= split ? t : cur.get(frame) || non.get(frame);
    const val = t && t.val >= split ? t.val : split;
    out.set(frame, { frame, end: pick.end, val, accn: pick.accn, form: pick.form, filed: pick.filed, concept: t && t.val >= split ? "CryptoAssetFairValue" : "CryptoAssetFairValueCurrent+Noncurrent" });
  }
  return out;
}

async function collect(series, ctx) {
  const out = { observations: [], events: [] };
  const ua = ctx.env.PMIC_SEC_USER_AGENT;
  if (!ua) {
    ctx.missingKey("sectreasury", "PMIC_SEC_USER_AGENT", series.map((s) => s.series_id));
    return out;
  }
  const headers = { "User-Agent": ua, Accept: "application/json" };
  const values = new Map(); // series_id -> Map(frame -> fact)
  for (const s of series.filter((x) => x.params.metric === "fair_value")) {
    try {
      const cik = s.params.cik;
      const r = await ctx.get(`sectreasury:facts:${cik}`, `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, { headers });
      const facts = parseJson(r.text, `sec facts ${cik}`);
      if (!facts.facts || typeof facts.facts !== "object") throw new SchemaError(`sectreasury ${cik}: no facts object`);
      const map = fairValues(facts);
      if (!map.size) throw new SchemaError(`sectreasury ${cik}: no framed crypto fair value`);
      values.set(s.series_id, map);
      const since = ctx.since(s);
      for (const f of map.values()) {
        if (!f.end || f.end < since) continue;
        out.observations.push({ series_id: s.series_id, observation_time: f.end, period: f.frame, value: f.val, source_url: filingUrl(cik, f.accn, ""), raw_sha256: r.sha256, detail: { concept: f.concept, form: f.form, filed: f.filed, accn: f.accn } });
      }
    } catch (e) {
      ctx.fail([s.series_id], e);
    }
  }
  for (const s of series.filter((x) => x.params.metric === "total")) {
    try {
      const members = s.params.members.map((id) => values.get(id));
      if (members.some((m) => !m)) throw new SchemaError(`sectreasury ${s.series_id}: a member series failed`);
      const since = ctx.since(s);
      for (const frame of [...members[0].keys()].filter((f) => members.every((m) => m.has(f))).sort()) {
        const end = members.map((m) => m.get(frame).end).sort()[0];
        if (end < since) continue;
        out.observations.push({ series_id: s.series_id, observation_time: end, period: frame, value: members.reduce((a, m) => a + m.get(frame).val, 0), source_url: "https://www.sec.gov/edgar/search/", raw_sha256: null, detail: { members: s.params.members.length } });
      }
    } catch (e) {
      ctx.fail([s.series_id], e);
    }
  }
  return out;
}

module.exports = { collect, fairValues };
