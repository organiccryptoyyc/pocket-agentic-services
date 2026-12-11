// Location and portfolio hazard exposure (Batch 5.2, plan R2).
//
//   POST /v1/exposure {location} | {locations: [...]}, horizon?
//
// A location is one of {address, country?}, {lat, lon} or {region} (us-tx, ca-bc or a state or province name), with an
// optional id and value (insured or replacement value, any currency, the same for every location). Each is placed in
// its US state or Canadian province (and, in the US, its county) by lib/geocode.js, then scored with that region's
// hazard-exposure brief. Its evidence is the region's dated loss events in the horizon, its own county's first
// (FEMA declarations, NFIP claim clusters, storm episodes and large fires carry county FIPS).
//
// The portfolio score is the value-weighted mean of the scored locations (equal weights when no value is given).
// Same scale as the brief: 50 is ordinary for a region, lower is more hazard and loss activity than its own history.
"use strict";

const MAX_LOCATIONS = 100;
const CONCURRENCY = 6;
const COUNTY_EVENTS = 5;
const REGION_EVENTS = 5;
const FIELDS = ["id", "address", "country", "lat", "lon", "region", "value"];

class ExposureError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}
const bad = (msg, details) => new ExposureError("invalid_input", msg, details);

function parseLocation(x, i) {
  const at = (f) => `locations[${i}].${f}`;
  if (!x || typeof x !== "object" || Array.isArray(x)) throw bad(`locations[${i}] must be an object with address, lat and lon, or region`);
  const unknown = Object.keys(x).filter((k) => !FIELDS.includes(k));
  if (unknown.length) throw bad(`unknown field(s) in locations[${i}]: ${unknown.join(", ")}; a location takes ${FIELDS.join(", ")}`, { field: at(unknown[0]) });
  const has = (k) => x[k] !== undefined && x[k] !== null;
  const kinds = [has("address"), has("lat") || has("lon"), has("region")].filter(Boolean).length;
  if (kinds !== 1) throw bad(`locations[${i}] needs exactly one of: address, lat and lon, region`, { field: `locations[${i}]` });
  const loc = { index: i };
  if (has("id")) {
    if (typeof x.id !== "string" && typeof x.id !== "number") throw bad(`${at("id")} must be a string`, { field: at("id") });
    loc.id = String(x.id).slice(0, 64);
  }
  if (has("address")) {
    if (typeof x.address !== "string" || !x.address.trim() || x.address.length > 200) throw bad(`${at("address")} must be a non-empty string of up to 200 characters`, { field: at("address") });
    loc.address = x.address.trim();
  }
  if (has("country")) {
    const c = String(x.country).toLowerCase();
    if (!["us", "usa", "ca", "can", "canada", "united states"].includes(c)) throw bad(`${at("country")} must be US or CA`, { field: at("country") });
    if (!loc.address) throw bad(`${at("country")} only goes with an address`, { field: at("country") });
    loc.country = c.startsWith("c") ? "ca" : "us";
  }
  if (has("lat") || has("lon")) {
    const lat = Number(x.lat);
    const lon = Number(x.lon);
    if (!has("lat") || !has("lon") || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      throw bad(`locations[${i}] needs both lat (-90 to 90) and lon (-180 to 180) as numbers`, { field: at("lat") });
    }
    loc.lat = Math.round(lat * 1e6) / 1e6;
    loc.lon = Math.round(lon * 1e6) / 1e6;
  }
  if (has("region")) {
    if (typeof x.region !== "string" || !x.region.trim() || x.region.length > 64) throw bad(`${at("region")} must be a region id such as us-tx or ca-bc, or a state or province name`, { field: at("region") });
    loc.region = x.region.trim();
  }
  if (has("value")) {
    const v = Number(x.value);
    if (!Number.isFinite(v) || v < 0) throw bad(`${at("value")} must be a number of 0 or more`, { field: at("value") });
    loc.value = v;
  }
  return loc;
}

function parse(body) {
  if (body.location !== undefined && body.locations !== undefined) throw bad("send either 'location' (one) or 'locations' (a portfolio), not both");
  const list = body.locations !== undefined ? body.locations : body.location !== undefined ? [body.location] : null;
  if (!list) throw bad("field 'location' or 'locations' is required: {address}, {lat, lon} or {region}", { field: "locations" });
  if (!Array.isArray(list) || !list.length) throw bad("'locations' must be a non-empty list", { field: "locations" });
  if (list.length > MAX_LOCATIONS) throw bad(`at most ${MAX_LOCATIONS} locations per call (got ${list.length})`, { field: "locations" });
  const locs = list.map(parseLocation);
  const valued = locs.filter((l) => l.value !== undefined).length;
  if (valued && valued !== locs.length) throw bad("give 'value' for every location or for none: the portfolio score is weighted by value", { field: "locations" });
  return { locs, single: body.locations === undefined, weighted: valued > 0 };
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

// County FIPS as the adapters store them: plain 5-digit strings (FEMA, NIFC, storms) or {fips, claims} (NFIP).
const countiesOf = (e) => [].concat((e.detail && e.detail.county_fips) || []).map((x) => String(x && typeof x === "object" ? x.fips : x));
const slim = (e) => ({ event_time: e.event_time, event_type: e.event_type, source_id: e.source_id, title: e.title, severity: e.severity, source_url: e.source_url });
const SEV = { high: 3, medium: 2, low: 1 };
const byWeight = (a, b) => (SEV[b.severity] || 0) - (SEV[a.severity] || 0) || String(b.event_time).localeCompare(String(a.event_time));

// deps: geocode {address(text, country), point(lat, lon)}, resolveRegion(text) -> region id or null,
// brief(region) -> the hazard-exposure brief, events(region) -> its events in the horizon, horizon.
async function exposure(body, deps) {
  const { locs, single, weighted } = parse(body);

  // Place every location; one failed lookup marks that location, never the call.
  const placed = await pool(locs, CONCURRENCY, async (l) => {
    try {
      if (l.region) {
        const region = await deps.resolveRegion(l.region);
        return region ? { region, country: region.slice(0, 2), county_fips: null, county_name: null, lat: null, lon: null, matched: null, method: "region" } : { status: "unresolved", reason: `'${l.region}' is not a US state or territory or a Canadian province or territory` };
      }
      const g = l.address ? await deps.geocode.address(l.address, l.country) : await deps.geocode.point(l.lat, l.lon);
      return g || { status: "unresolved", reason: l.address ? "no US or Canadian match for that address; add the city and state or province" : "that point is not in the US or Canada" };
    } catch (e) {
      return { status: "unavailable", reason: `the geocoder did not answer (${String(e && e.message).slice(0, 80)}); try again shortly` };
    }
  });

  // One brief and one event list per region, however many locations share it.
  const regions = [...new Set(placed.filter((p) => p.region).map((p) => p.region))];
  const briefs = new Map();
  await pool(regions, CONCURRENCY, async (r) => {
    const [b, ev] = await Promise.all([deps.brief(r), deps.events(r).catch(() => [])]);
    briefs.set(r, { brief: b, events: ev || [] });
  });

  const locations = locs.map((l, i) => {
    const p = placed[i];
    const input = Object.fromEntries(["address", "country", "lat", "lon", "region"].filter((k) => l[k] !== undefined).map((k) => [k, l[k]]));
    const base = { ...(l.id !== undefined ? { id: l.id } : {}), input, ...(l.value !== undefined ? { value: l.value } : {}) };
    if (!p.region) return { ...base, status: p.status, reason: p.reason };
    const { brief: b, events } = briefs.get(p.region);
    const resolved = { region: p.region, region_name: (b.entity && b.entity.name) || null, country: p.country, county_fips: p.county_fips, county_name: p.county_name, lat: p.lat, lon: p.lon, matched_address: p.matched, method: p.method, precision: p.county_fips ? "county" : p.lat !== null ? "point" : "region" };
    if (b.status !== "ok" || typeof b.score !== "number") return { ...base, resolved, status: "no_data", reason: b.summary || "no hazard series collected for that region yet" };
    const county = p.county_fips ? events.filter((e) => countiesOf(e).includes(p.county_fips)).sort(byWeight) : [];
    const rest = events.filter((e) => !county.includes(e)).sort(byWeight);
    return {
      ...base,
      resolved,
      status: "ok",
      score: b.score, label: b.label, trend: b.trend ?? null, change: b.change ?? null,
      confidence: b.confidence || null,
      drivers: (b.drivers || []).map((d) => ({ series_id: d.series_id, label: d.label, score: d.score })),
      risk_flags: b.risk_flags || [],
      evidence: {
        county_event_count: p.county_fips ? county.length : null,
        region_event_count: events.length,
        county_events: county.slice(0, COUNTY_EVENTS).map(slim),
        region_events: rest.slice(0, REGION_EVENTS).map(slim),
      },
    };
  });

  const scored = locations.filter((l) => l.status === "ok");
  const out = { horizon: deps.horizon };
  if (single) {
    Object.assign(out, { location: locations[0] });
  } else {
    const w = (l) => (weighted ? l.value : 1);
    const total = scored.reduce((a, l) => a + w(l), 0);
    const score = total > 0 ? Math.round(scored.reduce((a, l) => a + l.score * w(l), 0) / total) : scored.length ? Math.round(scored.reduce((a, l) => a + l.score, 0) / scored.length) : null;
    const byRegion = new Map();
    for (const l of scored) {
      const r = byRegion.get(l.resolved.region) || { region: l.resolved.region, region_name: l.resolved.region_name, score: l.score, label: l.label, locations: 0, value: weighted ? 0 : undefined };
      r.locations += 1;
      if (weighted) r.value += l.value;
      byRegion.set(l.resolved.region, r);
    }
    const allValue = weighted ? locs.reduce((a, l) => a + l.value, 0) : null;
    out.portfolio = {
      score,
      label: score === null ? null : deps.labelFor(score),
      weighting: weighted ? "value" : "equal",
      locations: locs.length,
      scored: scored.length,
      not_scored: locations.length - scored.length,
      ...(weighted ? { value_total: allValue, value_scored: scored.reduce((a, l) => a + l.value, 0) } : {}),
      // Most exposed first: the lowest scores, then the largest values.
      most_exposed: [...scored].sort((a, b) => a.score - b.score || (b.value || 0) - (a.value || 0)).slice(0, 5)
        .map((l) => ({ ...(l.id !== undefined ? { id: l.id } : {}), region: l.resolved.region, county_name: l.resolved.county_name, score: l.score, label: l.label, ...(weighted ? { value: l.value } : {}), county_event_count: l.evidence.county_event_count })),
      by_region: [...byRegion.values()].sort((a, b) => a.score - b.score).map((r) => (weighted ? { ...r, value_share: allValue ? Math.round((r.value / allValue) * 1000) / 1000 : null } : (({ value, ...x }) => x)(r))),
    };
    out.locations = locations;
  }
  out.scale = deps.scale;
  out.sources = {
    geocoding: "US Census Geocoder (US addresses and points: state and county); Natural Resources Canada geolocator and geographical names (Canadian addresses and points: province). Not stored.",
    hazard: "The hazard-exposure brief of each location's state or province: FEMA declarations, NFIP claims, NOAA Storm Events, NIFC, USGS, Earthquakes Canada, Environment Canada, CWFIS.",
  };
  out.note = "A location inherits its state's or province's score; its own county's dated losses are listed first as evidence. Research signal, not an insurance rating or investment advice.";
  return out;
}

module.exports = { exposure, parse, ExposureError, MAX_LOCATIONS };
