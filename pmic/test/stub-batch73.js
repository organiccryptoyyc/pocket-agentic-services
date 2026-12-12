// Batch 7.3 stubs: supply chain. FRED copies of Census goods imports by partner (fredgraph.csv and the JSON API),
// the Consolidated Screening List CSV (trade.gov; columns as the live file) and the DHS UFLPA Entity List page
// (section tables of name and effective date, one entity listed under two sections, aliases in parentheses).
// Values are synthetic; shapes match the live files read on 2026-12-12.
"use strict";

const DAY = 86400000;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
// Monthly base (millions of dollars) and drift per month: China falls, Mexico rises.
const IMPORTS = {
  IMP0004: [250000, 300], IMPCH: [45000, -60], IMPMX: [38000, 90], IMPCA: [32000, 20], IMPJP: [12000, 5], IMPGE: [11000, 5],
  IMP5330: [6000, 15], IMP5520: [8000, 40], IMP5830: [7000, 50],
};

function months(now) {
  const out = [];
  const end = new Date(now);
  const d = new Date(Date.UTC(end.getUTCFullYear() - 6, 0, 1));
  // Two months behind, like Census.
  const last = Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 2, 1);
  while (d.getTime() <= last) {
    out.push(ymd(d.getTime()));
    d.setUTCMonth(d.getUTCMonth() + 1);
  }
  return out;
}
function rows(id, now) {
  const [base, drift] = IMPORTS[id];
  return months(now).map((m, i) => ({ date: m, value: (base + drift * i + 900 * Math.sin(i / 2)).toFixed(3) }));
}

const csvCell = (v) => `"${String(v).replace(/"/g, '""')}"`;
function cslCsv(now) {
  const head = ["_id", "source", "entity_number", "type", "programs", "name", "title", "addresses", "federal_register_notice", "start_date", "end_date", "standard_order", "license_requirement", "license_policy", "call_sign", "vessel_type", "gross_tonnage", "gross_registered_tonnage", "vessel_flag", "vessel_owner", "remarks", "source_list_url", "alt_names", "citizenships", "dates_of_birth", "nationalities", "places_of_birth", "source_information_url", "ids"];
  const out = [head.join(",")];
  const row = (o) => out.push(head.map((h) => csvCell(o[h] || "")).join(","));
  for (let i = 0; i < 6000; i++) row({ _id: `sdn${i}`, source: "Specially Designated Nationals (SDN) - Treasury Department", type: i % 3 ? "Entity" : "Individual", name: `Listed Trading Company ${i}`, addresses: "1 Road, Tehran, IR" });
  // Entity List: one or two a month over three years, half in China; the newest well inside the event window.
  for (let k = 0; k < 60; k++) {
    const d = ymd(now - (k * 18 + 3) * DAY);
    row({ _id: `el${k}`, source: "Entity List (EL) - Bureau of Industry and Security", name: `Export Controlled Tech ${k} Co., Ltd.`, addresses: k % 2 ? "8 Road, Shenzhen, CN" : "2 Street, Moscow, RU", federal_register_notice: "90 FR 12345", start_date: d, source_list_url: "https://www.bis.gov/entity-list" });
  }
  row({ _id: "el-nodate", source: "Entity List (EL) - Bureau of Industry and Security", name: "Undated Entity", addresses: "Hong Kong, HK" });
  for (let k = 0; k < 68; k++) row({ _id: `cmic${k}`, source: "Non-SDN Chinese Military-Industrial Complex Companies List (CMIC) - Treasury Department", type: "Entity", name: `CMIC Company ${k}`, addresses: "Beijing, CN" });
  for (let k = 0; k < 70; k++) row({ _id: `meu${k}`, source: "Military End User (MEU) List - Bureau of Industry and Security", name: `MEU Entity ${k}`, addresses: "Wuhan, CN", start_date: "2020-12-23" });
  // The subsidiary the supply chain test screens (exact name) and a parent-like near name.
  row({ _id: "el-sub", source: "Entity List (EL) - Bureau of Industry and Security", name: "ACME PRECISION (SHENZHEN) CO., LTD.", addresses: "Shenzhen, CN", start_date: "2024-05-01", source_list_url: "https://www.bis.gov/entity-list" });
  return out.join("\n") + "\n";
}

const LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const longDate = (ms) => { const d = new Date(ms); return `${LONG[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`; };
function uflpaHtml(now) {
  const tr = (name, ms) => `<tr><td>${name}</td><td>${longDate(ms)}</td></tr>`;
  const a = [];
  const b = [];
  for (let k = 0; k < 70; k++) a.push(tr(`Xinjiang Example Industry ${k} Co., Ltd.`, now - (k * 25 + 5) * DAY));
  a.push(tr("Hetian Example Hair Accessories Co. Ltd. (and two aliases: Hotan Example Hair; and Example Hair Accessories)", Date.UTC(2022, 5, 21)));
  // Listed again under another section, later: counted once at its earliest date.
  b.push(tr("Xinjiang Example Industry 3 Co., Ltd. (also known as XEI Three)", now - 2 * DAY));
  b.push(tr("Acme Cotton Xinjiang Co., Ltd.", now - 40 * DAY));
  return `<html><body><h1>UFLPA Entity List</h1><p>Section 2(d)(2)(B)(i)</p><table><thead><tr><th>Name of Entity</th><th>Effective Date</th></tr></thead><tbody>${a.join("")}</tbody></table>`
    + `<p>Section 2(d)(2)(B)(v)</p><table><tr><th>Entity Name</th><th>Effective Date</th></tr>${b.join("")}</table></body></html>`;
}

function batch73(u, init, now, json) {
  if (u.host === "fred.stlouisfed.org" && IMPORTS[u.searchParams.get("id")]) {
    const id = u.searchParams.get("id");
    const since = u.searchParams.get("cosd") || "0000";
    return { status: 200, ok: true, text: `observation_date,${id}\n${rows(id, now).filter((r) => r.date >= since).map((r) => `${r.date},${r.value}`).join("\n")}\n`, contentType: "text/csv" };
  }
  if (u.host === "api.stlouisfed.org" && IMPORTS[u.searchParams.get("series_id")]) {
    const id = u.searchParams.get("series_id");
    const since = u.searchParams.get("observation_start") || "0000";
    return json({ observations: rows(id, now).filter((r) => r.date >= since) });
  }
  if (u.host === "data.trade.gov" && u.pathname.endsWith("/consolidated.csv")) return { status: 200, ok: true, text: cslCsv(now), contentType: "text/csv" };
  if (u.host === "www.dhs.gov" && u.pathname === "/uflpa-entity-list") return { status: 200, ok: true, text: uflpaHtml(now), contentType: "text/html" };
  return null;
}

module.exports = { batch73, uflpaHtml, cslCsv, IMPORTS };
