// Batch 6.1 stubs: California EDD's WARN workbook (sheet "Detailed WARN Report", Excel serial dates, a title row
// naming the program year), the Texas Workforce Commission WARN dataset on data.texas.gov (Socrata), and the DOL
// API v4 (whd/enforcement, osha/inspection), which answers 401 without X-API-KEY.
"use strict";

const { zip } = require("./stub-batch2");

const DAY = 86400000;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const serial = (iso) => Date.parse(`${iso}T00:00:00Z`) / DAY + 25569;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");

// California rows: [notice date, company, employees, county, layoff/closure, address].
function caRows(now) {
  const d = (days) => ymd(now.getTime() - days * DAY);
  return [
    [d(20), "Apple, Inc. - Cupertino", 79, "Santa Clara County", "Layoff Permanent", "1 Apple Park Way Cupertino CA 95014"],
    [d(20), "Apple, Inc. - Sunnyvale", 28, "Santa Clara County", "Layoff Permanent", "200 W Java Dr Sunnyvale CA 94089"],
    [d(40), "RTX", 14, "Los Angeles County", "Layoff Permanent", "2000 E El Segundo Blvd El Segundo CA 90245"],
    [d(40), "Collins Aerospace", 14, "Los Angeles County", "Layoff Permanent", "2000 E El Segundo Blvd El Segundo CA 90245"],
    [d(70), "Wal-Mart Associates, Inc.", 120, "Riverside County", "Closure Permanent", "1 Walmart Way Riverside CA 92501"],
    [d(70), "Amazon Lily Spa", 9, "Orange County", "Closure Permanent", "5 Main St Irvine CA 92618"],
    [d(90), "Acme Foods", 400, "Fresno County", "Closure Permanent", "9 Packing Rd Fresno CA 93701"],
    [d(100), "Small Shop", 55, "Kern County", "Layoff Temporary", "3 Oak St Bakersfield CA 93301"],
  ];
}

function caWorkbook(now) {
  const head = ["County/Parish", "Notice\nDate", "Processed\nDate", "Effective \nDate", "Company", "Layoff/\nClosure", "No. Of\nEmployees", "Address", "Related Industry"];
  const cell = (ref, v) => (typeof v === "number" ? `<c r="${ref}"><v>${v}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`);
  const col = (i) => String.fromCharCode(65 + i);
  const rows = [`<row r="1">${cell("A1", "WARN Report 07/01/26 to 12/05/26")}</row>`, `<row r="2">${head.map((h, i) => cell(`${col(i)}2`, h)).join("")}</row>`];
  caRows(now).forEach(([date, company, n, county, kind, address], k) => {
    const r = k + 3;
    const vals = [county, serial(date), serial(date) + 2, serial(date) + 60, company, kind, n, address, "Manufacturing"];
    rows.push(`<row r="${r}">${vals.map((v, i) => cell(`${col(i)}${r}`, v)).join("")}</row>`);
  });
  return zip({
    "[Content_Types].xml": "<Types/>",
    "xl/workbook.xml": `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/><sheet name="Detailed WARN Report" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>summary</t></is></c></row></sheetData></worksheet>`,
    "xl/worksheets/sheet2.xml": `<worksheet><sheetData>${rows.join("")}</sheetData></worksheet>`,
  });
}

// Texas: one notice a month from 2024 (a generic employer), plus JPMorgan and Walmart notices.
function txRows(now) {
  const rows = [];
  for (let k = 1; k <= 30; k++) {
    const t = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 10);
    rows.push({ notice_date: `${ymd(t)}T00:00:00.000`, job_site_name: `Plant ${k} LLC`, county_name: "Harris", total_layoff_number: String(40 + k * 11), layoff_date: `${ymd(t + 60 * DAY)}T00:00:00.000`, city_name: "Houston" });
  }
  rows.push({ notice_date: `${ymd(now.getTime() - 30 * DAY)}T00:00:00.000`, job_site_name: "JPMorgan Chase & Co.", county_name: "Collin", total_layoff_number: "244", city_name: "Plano" });
  rows.push({ notice_date: `${ymd(now.getTime() - 120 * DAY)}T00:00:00.000`, job_site_name: "Walmart Inc.", county_name: "Dallas", total_layoff_number: "310", city_name: "Dallas" });
  return rows;
}

// DOL: matches a LIKE pattern (% wildcards, case-sensitive) the way the API does.
const like = (value, pattern) => new RegExp(`^${pattern.split("%").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(String(value || ""));
function matches(row, filter) {
  if (filter.and) return filter.and.every((f) => matches(row, f));
  if (filter.or) return filter.or.some((f) => matches(row, f));
  if (filter.operator === "like") return like(row[filter.field], filter.value);
  if (filter.operator === "gt") return String(row[filter.field] || "") > filter.value;
  throw new Error(`stub dol: operator ${filter.operator}`);
}

function whdRows(now) {
  const d = (days) => ymd(now.getTime() - days * DAY);
  return [
    { case_id: 9001, legal_name: "Walmart Inc.", trade_nm: "Walmart Supercenter", cty_nm: "Tulsa", st_cd: "OK", findings_start_date: d(800), findings_end_date: d(60), case_violtn_cnt: 12, bw_atp_amt: 250000, ee_atp_cnt: 140, cmp_assd: 0, h1b_violtn_cnt: 0 },
    { case_id: 9002, legal_name: "Wal-Mart Associates, Inc.", trade_nm: "", cty_nm: "Reno", st_cd: "NV", findings_start_date: d(500), findings_end_date: d(200), case_violtn_cnt: 2, bw_atp_amt: 1200, ee_atp_cnt: 3, cmp_assd: 0, h1b_violtn_cnt: 0 },
    { case_id: 9003, legal_name: "WAL-MART STORES EAST, LP", trade_nm: "", cty_nm: "Macon", st_cd: "GA", findings_start_date: d(400), findings_end_date: d(100), case_violtn_cnt: 0, bw_atp_amt: 0, ee_atp_cnt: 0, cmp_assd: 0, h1b_violtn_cnt: 0 },
    { case_id: 9004, legal_name: "Walmart Inc.", trade_nm: "", cty_nm: "Austin", st_cd: "TX", findings_start_date: d(300), findings_end_date: "3021-05-01", case_violtn_cnt: 5, bw_atp_amt: 99999, ee_atp_cnt: 9, cmp_assd: 0, h1b_violtn_cnt: 0 },
    { case_id: 9101, legal_name: "Apple Inc.", trade_nm: "", cty_nm: "Cupertino", st_cd: "CA", findings_start_date: d(700), findings_end_date: d(150), case_violtn_cnt: 1, bw_atp_amt: 0, ee_atp_cnt: 0, cmp_assd: 0, h1b_violtn_cnt: 1, h1b_bw_atp_amt: 8000 },
    { case_id: 9201, legal_name: "Pineapple Inc.", trade_nm: "", cty_nm: "Hilo", st_cd: "HI", findings_start_date: d(300), findings_end_date: d(50), case_violtn_cnt: 4, bw_atp_amt: 50000, ee_atp_cnt: 4, cmp_assd: 0, h1b_violtn_cnt: 0 },
  ];
}

function oshaRows(now) {
  const d = (days) => ymd(now.getTime() - days * DAY);
  const rows = [];
  for (let k = 0; k < 24; k++) rows.push({ activity_nr: 1700000 + k, estab_name: k % 2 ? "WAL-MART STORES EAST LP" : "WALMART SUPERCENTER #12", site_city: "DALLAS", site_state: "TX", open_date: d(20 + k * 25), close_case_date: null, insp_type: k === 3 ? "A" : k === 5 ? "M" : "B" });
  rows.push({ activity_nr: 1800001, estab_name: "BOEING COMPANY", site_city: "EVERETT", site_state: "WA", open_date: d(45), close_case_date: null, insp_type: "A" });
  return rows;
}

function batch6(u, init, now, json) {
  if (u.host === "edd.ca.gov" && u.pathname.endsWith("/warn_report1.xlsx")) {
    return { status: 200, ok: true, text: init.binary ? caWorkbook(now).toString("base64") : "binary", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
  }
  if (u.host === "data.texas.gov" && u.pathname === "/resource/8w53-c4f6.json") {
    const since = (/>= '([^']+)'/.exec(u.searchParams.get("$where") || "") || [])[1] || "";
    return json(txRows(now).filter((r) => r.notice_date >= since));
  }
  if (u.host === "apiprod.dol.gov") {
    if (u.searchParams.get("X-API-KEY") !== "stub-dol-key") return { status: 401, ok: false, text: '{"error":"invalid key"}', contentType: "application/json" };
    const filter = JSON.parse(u.searchParams.get("filter_object") || "{}");
    const pick = (rows) => rows.filter((r) => matches(r, filter));
    if (u.pathname === "/v4/get/whd/enforcement/json") return json({ data: pick(whdRows(now)) });
    if (u.pathname === "/v4/get/osha/inspection/json") return json({ data: pick(oshaRows(now)) });
  }
  return null;
}

module.exports = { batch6, caWorkbook, caRows, txRows };
