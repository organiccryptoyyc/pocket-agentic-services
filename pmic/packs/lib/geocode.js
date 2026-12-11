// Location to region (Batch 5.2, plan R2): free, keyless public geocoders.
//
//   US Census Geocoder (public domain): an address or a point -> state and county (FIPS).
//     https://geocoding.geo.census.gov/geocoder/geographies/{onelineaddress,coordinates}
//   Natural Resources Canada geolocator (Open Government Licence - Canada): a Canadian address or postal code -> a point
//     and its province.  https://geogratis.gc.ca/services/geolocation/en/locate
//   NRCan geographical names (same licence): a Canadian point -> the province of the nearest named place.
//     https://geogratis.gc.ca/services/geoname/en/geonames.json
//
// geocoder({ fetchJSON }) returns { address(text, country?), point(lat, lon) }, each resolving to
//   { region: "us-tx" | "ca-bc", country: "us" | "ca", county_fips?, county_name?, lat, lon, matched, method }
// or null when nothing matched. Upstream failures throw (the caller reports that location as unavailable).
"use strict";

const CENSUS = (process.env.CENSUS_GEOCODER_URL || "https://geocoding.geo.census.gov/geocoder").replace(/\/$/, "");
const NRCAN_LOC = (process.env.NRCAN_GEOLOCATOR_URL || "https://geogratis.gc.ca/services/geolocation/en/locate").replace(/\/$/, "");
const NRCAN_NAMES = (process.env.NRCAN_GEONAMES_URL || "https://geogratis.gc.ca/services/geoname/en/geonames.json").replace(/\/$/, "");
const CENSUS_Q = "benchmark=Public_AR_Current&vintage=Current_Current&layers=States,Counties&format=json";

// Statistics Canada province codes (SGC), as NRCan names them, and Canada Post's first postal letters.
const SGC = { 10: "nl", 11: "pe", 12: "ns", 13: "nb", 24: "qc", 35: "on", 46: "mb", 47: "sk", 48: "ab", 59: "bc", 60: "yt", 61: "nt", 62: "nu" };
const POSTAL = { A: "nl", B: "ns", C: "pe", E: "nb", G: "qc", H: "qc", J: "qc", K: "on", L: "on", M: "on", N: "on", P: "on", R: "mb", S: "sk", T: "ab", V: "bc", Y: "yt" };
const PROVINCES = {
  "newfoundland and labrador": "nl", "prince edward island": "pe", "nova scotia": "ns", "new brunswick": "nb", quebec: "qc", "québec": "qc",
  ontario: "on", manitoba: "mb", saskatchewan: "sk", alberta: "ab", "british columbia": "bc", yukon: "yt", "northwest territories": "nt", nunavut: "nu",
};
const CA_CODES = new Set(Object.values(SGC));
const POSTAL_RE = /\b([ABCEGHJ-NPRSTVXY])\d[ABCEGHJ-NPRSTV-Z][ -]?\d[ABCEGHJ-NPRSTV-Z]\d\b/i;

// Does an address read as Canadian? A postal code, a province name, or ", BC" style code near the end.
function looksCanadian(text) {
  const t = text.toLowerCase();
  if (POSTAL_RE.test(text)) return true;
  if (/\bcanada\b/.test(t)) return true;
  if (Object.keys(PROVINCES).some((p) => t.includes(p))) return true;
  // No province code is also a US state code, so ", BC" or ", ON V6B" after the last comma is Canadian.
  const m = t.match(/,\s*([a-z]{2})\b[^,]*$/);
  return !!(m && CA_CODES.has(m[1]));
}

function provinceOfTitle(title) {
  const t = String(title || "").toLowerCase();
  let best = null;
  for (const [name, code] of Object.entries(PROVINCES)) if (t.endsWith(name) || t.includes(`, ${name}`)) if (!best || name.length > best[0].length) best = [name, code];
  return best ? best[1] : null;
}

function provinceOfPostal(text) {
  const m = String(text).match(POSTAL_RE);
  return m ? POSTAL[m[1].toUpperCase()] || null : null; // X is NT or NU: left to the geolocator's title
}

function census(geos, lat, lon, matched, method) {
  const st = (geos.States || [])[0];
  const co = (geos.Counties || [])[0];
  if (!st || !st.STUSAB) return null;
  return {
    region: `us-${st.STUSAB.toLowerCase()}`, country: "us",
    county_fips: co ? co.GEOID : null, county_name: co ? co.NAME : null,
    lat, lon, matched, method,
  };
}

function geocoder({ fetchJSON }) {
  // One retry on a 5xx: the NRCan geolocator answers 500 now and then to a query it answers a moment later.
  const get = async (url, tries = 2) => {
    const r = await fetchJSON(url, {});
    if (r.status >= 500 && tries > 1) {
      await new Promise((ok) => setTimeout(ok, RETRY_MS));
      return get(url, tries - 1);
    }
    if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).host}`);
    return r.body;
  };

  async function censusAddress(text) {
    const b = await get(`${CENSUS}/geographies/onelineaddress?address=${encodeURIComponent(text)}&${CENSUS_Q}`);
    const m = ((b.result || {}).addressMatches || [])[0];
    if (!m) return null;
    const c = m.coordinates || {};
    return census(m.geographies || {}, round(c.y), round(c.x), m.matchedAddress || null, "census_address");
  }

  async function censusPoint(lat, lon) {
    const b = await get(`${CENSUS}/geographies/coordinates?x=${lon}&y=${lat}&${CENSUS_Q}`);
    return census(((b.result || {}).geographies) || {}, lat, lon, null, "census_point");
  }

  // The province the text names, if any: a match elsewhere is a different street of the same name.
  function hintOf(text) {
    const t = text.toLowerCase();
    const named = Object.entries(PROVINCES).filter(([n]) => t.includes(n)).sort((a, b) => b[0].length - a[0].length)[0];
    if (named) return named[1];
    const m = t.match(/,\s*([a-z]{2})\b[^,]*$/);
    return (m && CA_CODES.has(m[1]) ? m[1] : null) || provinceOfPostal(text);
  }

  async function nrcanAddress(text) {
    // The geolocator sometimes answers 500 to a full street address with a postal code; the postal code alone
    // still places it (to the forward sortation area).
    const pc = String(text).match(POSTAL_RE);
    let list;
    try {
      list = await get(`${NRCAN_LOC}?q=${encodeURIComponent(text)}`);
    } catch (e) {
      if (!pc) throw e;
      list = [];
    }
    const hint = hintOf(text);
    const points = (Array.isArray(list) ? list : []).filter((x) => x && x.geometry && x.geometry.type === "Point");
    let hit = points.find((x) => !hint || provinceOfTitle(x.title) === hint);
    if (!hit && pc && pc[0] !== text.trim()) return nrcanAddress(pc[0].toUpperCase());
    if (!hit) return null;
    const [lon, lat] = hit.geometry.coordinates;
    const prov = provinceOfTitle(hit.title) || provinceOfPostal(text) || (await nrcanPoint(lat, lon).then((p) => p && p.region.slice(3)).catch(() => null));
    if (!prov) return null;
    return { region: `ca-${prov}`, country: "ca", county_fips: null, county_name: null, lat: round(lat), lon: round(lon), matched: hit.title || null, method: "nrcan_address" };
  }

  async function nrcanPoint(lat, lon) {
    const b = await get(`${NRCAN_NAMES}?lat=${lat}&lon=${lon}&radius=25&num=1`);
    const it = (b.items || [])[0];
    const href = it && it.links && it.links.province && it.links.province.href;
    const code = href ? SGC[Number(String(href).split("/").pop())] : null;
    if (!code) return null;
    return { region: `ca-${code}`, country: "ca", county_fips: null, county_name: null, lat, lon, matched: it.name || null, method: "nrcan_point" };
  }

  return {
    async address(text, country) {
      const ca = country === "ca" || (country !== "us" && looksCanadian(text));
      // Text that does not read as Canadian never goes to the Canadian geolocator, which matches loosely.
      if (ca) return (await nrcanAddress(text).catch(() => null)) || (country === "ca" ? null : await censusAddress(text).catch(() => null)) || fromText(text, country);
      return (await censusAddress(text).catch(() => null)) || fromText(text, country);
    },
    async point(lat, lon) {
      // The Census answers only inside the US and its territories; anything else is tried as Canadian.
      return (await censusPoint(lat, lon)) || (await nrcanPoint(lat, lon));
    },
  };
}

// No street match: a state or province the text names still places the location in its region, without a county.
function fromText(text, country) {
  const t = String(text).toLowerCase();
  if (country !== "us") {
    const named = Object.entries(PROVINCES).filter(([n]) => t.includes(n)).sort((a, b) => b[0].length - a[0].length)[0];
    const m = t.match(/,\s*([a-z]{2})\b[^,]*$/);
    const code = (named && named[1]) || (m && CA_CODES.has(m[1]) ? m[1] : null) || provinceOfPostal(text);
    if (code) return { region: `ca-${code}`, country: "ca", county_fips: null, county_name: null, lat: null, lon: null, matched: null, method: "province_named" };
  }
  if (country !== "ca") {
    const m = String(text).match(/,\s*([A-Za-z]{2})\.?(?:\s+\d{5}(?:-\d{4})?)?\s*(?:,\s*(?:usa|us|united states))?\s*$/i);
    const code = m ? m[1].toLowerCase() : Object.entries(US_STATES).filter(([n]) => new RegExp(`\\b${n}\\b`).test(t)).sort((a, b) => b[0].length - a[0].length).map((x) => x[1])[0];
    if (code && US_CODES.has(code)) return { region: `us-${code}`, country: "us", county_fips: null, county_name: null, lat: null, lon: null, matched: null, method: "state_named" };
  }
  return null;
}

const US_STATES = {
  alabama: "al", alaska: "ak", arizona: "az", arkansas: "ar", california: "ca", colorado: "co", connecticut: "ct", delaware: "de", "district of columbia": "dc",
  florida: "fl", georgia: "ga", hawaii: "hi", idaho: "id", illinois: "il", indiana: "in", iowa: "ia", kansas: "ks", kentucky: "ky", louisiana: "la", maine: "me",
  maryland: "md", massachusetts: "ma", michigan: "mi", minnesota: "mn", mississippi: "ms", missouri: "mo", montana: "mt", nebraska: "ne", nevada: "nv",
  "new hampshire": "nh", "new jersey": "nj", "new mexico": "nm", "new york": "ny", "north carolina": "nc", "north dakota": "nd", ohio: "oh", oklahoma: "ok",
  oregon: "or", pennsylvania: "pa", "rhode island": "ri", "south carolina": "sc", "south dakota": "sd", tennessee: "tn", texas: "tx", utah: "ut", vermont: "vt",
  virginia: "va", washington: "wa", "west virginia": "wv", wisconsin: "wi", wyoming: "wy", "puerto rico": "pr", guam: "gu", "virgin islands": "vi",
  "american samoa": "as", "northern mariana islands": "mp",
};
const US_CODES = new Set(Object.values(US_STATES));
const RETRY_MS = Number(process.env.GEOCODER_RETRY_MS || 800);

const round = (x) => (typeof x === "number" ? Math.round(x * 1e6) / 1e6 : null);

module.exports = { geocoder, looksCanadian, provinceOfTitle, provinceOfPostal, fromText };
