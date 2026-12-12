// Batch 7.2 stubs: FDA drug manufacturing. DECRS zip (accessdata.fda.gov/cder/drls_reg.zip, tab separated with padded
// cells like the live file), the import alert 66-40 page (country headings and firm blocks as on the live page), the
// DMF list page and its quarterly workbook (title row, then DMF#, STATUS, TYPE, SUBMIT DATE, HOLDER, SUBJECT with
// Excel serial dates), and openFDA NDC ingredient counts by labeler. Values are synthetic; shapes match the live
// files read on 2026-12-12. opts.dropFei removes one establishment from DECRS (for the site change event test).
"use strict";

const { zip } = require("./stub-batch2");

const opts = { dropFei: null };
const DAY = 86400000;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const COUNTRIES = [["USA", 40], ["IND", 22], ["CHN", 20], ["DEU", 5], ["ITA", 4], ["IRL", 3], ["JPN", 3], ["FRA", 3]];
const INGREDIENTS = ["ATORVASTATIN CALCIUM", "APIXABAN", "LORLATINIB", "TOFACITINIB CITRATE", "SERTRALINE HYDROCHLORIDE", "METFORMIN HYDROCHLORIDE",
  "TIRZEPATIDE", "BARICITINIB", "SELPERCATINIB", "ABEMACICLIB", "APALUTAMIDE", "RIVAROXABAN", "CANAGLIFLOZIN", "PALIPERIDONE PALMITATE", "ERDAFITINIB"];
const NDC = {
  Pfizer: ["ATORVASTATIN CALCIUM", "APIXABAN", "LORLATINIB", "TOFACITINIB CITRATE", "SERTRALINE HYDROCHLORIDE", "BEVACIZUMAB"],
  "Eli Lilly": ["TIRZEPATIDE", "BARICITINIB", "SELPERCATINIB", "ABEMACICLIB", "INSULIN LISPRO"],
  Janssen: ["APALUTAMIDE", "RIVAROXABAN", "CANAGLIFLOZIN", "PALIPERIDONE PALMITATE", "ERDAFITINIB", "USTEKINUMAB"],
};
// Outside Type II DMF holders per ingredient: thin (1-2) for lorlatinib, selpercatinib and erdafitinib.
const HOLDERS = { LORLATINIB: 1, SELPERCATINIB: 2, ERDAFITINIB: 1 };

function decrsText() {
  const head = " FEI_NUMBER\tDUNS_NUMBER\tFIRM_NAME\tADDRESS\tEXPIRATION_DATE\tOPERATIONS\tESTABLISHMENT_CONTACT_NAME\tESTABLISHMENT_CONTACT_EMAIL\tAGENT_DETAILS\tREGISTRANT_NAME\tREGISTRANT_DUNS\tREGISTRANT_CONTACT_NAME\tREGISTRANT_CONTACT_EMAIL\tEXCLUSION_FLAG";
  const row = (fei, firm, country, ops, registrant) => [fei, "123456789", firm, `1 Main St, Town, Region 00000, Place (${country})`, "12/31/2027", ops, "Contact Person", "contact@example.com", "agent", registrant, "987654321", "Contact Person", "contact@example.com", "N"].map((c) => ` ${c} `).join("\t");
  const lines = [head];
  let fei = 1000000;
  for (const [cc, share] of COUNTRIES) {
    for (let i = 0; i < share * 30; i++) {
      fei++;
      lines.push(row(String(fei).padStart(10, "0"), `Generic Pharma ${cc} ${i}`, cc, i % 3 === 0 ? "ANALYSIS; API MANUFACTURE" : "MANUFACTURE; PACK", `Generic Pharma ${cc} ${i}`));
    }
  }
  const company = [
    ["3002807852", "Pfizer Ireland Pharmaceuticals Unlimited", "IRL", "ANALYSIS; API MANUFACTURE", "Pfizer Inc"],
    ["1940118", "Pfizer Inc", "USA", "ANALYSIS; API MANUFACTURE", "Pfizer Inc"],
    ["2410662", "Wyeth Pharmaceutical Division of Wyeth Holdings LLC", "USA", "MANUFACTURE; PACK", "Wyeth Pharmaceuticals LLC, a subsidiary of Pfizer Inc."],
    ["3003637173", "Pfizer Italia S.r.l.", "ITA", "LABEL; MANUFACTURE; PACK", "Pfizer Inc"],
    ["3008316085", "Pfizer Healthcare India Private Limited", "IND", "MANUFACTURE; PACK", "Hospira, Inc."],
    ["1819470", "Eli Lilly and Company", "USA", "ANALYSIS; API MANUFACTURE; MANUFACTURE", "Eli Lilly and Company"],
    ["3002806888", "Eli Lilly Kinsale Limited", "IRL", "ANALYSIS; API MANUFACTURE", "Eli Lilly and Company"],
    ["3002807475", "Lilly France", "FRA", "MANUFACTURE; PACK", "Eli Lilly and Company"],
    ["1033845", "Janssen Pharmaceuticals, Inc.", "USA", "ANALYSIS; API MANUFACTURE", "Janssen Research & Development, L.L.C."],
    ["3002807337", "Janssen Pharmaceutica NV", "BEL", "ANALYSIS; API MANUFACTURE", "Janssen Research & Development, L.L.C."],
    ["3002806695", "Cilag AG", "CHE", "MANUFACTURE", "Janssen Research & Development, L.L.C."],
    // The same FEI listed twice (as on the live file): counted once.
    ["3008640339", "Omrix Biopharmaceuticals Ltd", "ISR", "API MANUFACTURE", "Janssen Research & Development, L.L.C."],
    ["3008640339", "Omrix Biopharmaceuticals Ltd.", "ISR", "MANUFACTURE; PACK", "Janssen Research & Development, L.L.C."],
  ];
  for (const c of company) if (c[0] !== opts.dropFei) lines.push(row(...c));
  return lines.join("\r\n") + "\r\n";
}

function redlistHtml(now) {
  const firmBlock = (name, date) => `
	<div class="div-info">
		<div class="div-name floatleft">${name}
		</div>
		<div class="div-name floatright">Date Published : ${date}</div>
		<div class="clear">1 Road, City, Country</div>
	</div>
		<div><div class="floatleft"><em>60&nbsp;-&nbsp;-&nbsp;-&nbsp;-- </em> Human and Animal Drugs<br></div></div>`;
  const us = (ms) => { const d = new Date(ms); return `${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}/${d.getUTCFullYear()}`; };
  const parts = ['<h4>List of firms and their products subject to Detention without Physical Examination (DWPE) under this Import Alert (a.k.a. Red List)</h4>'];
  const plan = [["CHINA", 30], ["INDIA", 24], ["KOREA (THE REPUBLIC OF)", 6], ["CANADA", 5], ["MEXICO", 4]];
  let k = 0;
  for (const [country, n] of plan) {
    parts.push(`<hr/><div class="center"><h4>${country}</h4></div><hr/>`);
    for (let i = 0; i < n; i++) {
      k++;
      parts.push(firmBlock(`${country.split(" ")[0]} Drug Works ${i} Co., Ltd. &amp; Partners`, us(now.getTime() - (k * 23) * DAY)));
    }
  }
  return `<html><body><h3>Import Alert 66-40</h3>${parts.join("\n")}</body></html>`;
}

const DMF_PAGE = `<html><body><p>List of DMFs:
<a href="/media/999001/download?attachment" data-entity-type="media" title="DMF 3rd Quarter 2026 Excel">3rd Quarter 2026</a> (XLS - 51.5 MB)
<a href="/media/990001/download?attachment" data-entity-type="media" title="DMF 2nd Quarter 2026 Excel">2nd Quarter 2026</a></p></body></html>`;

function dmfXlsx() {
  const shared = ["3Q2026-EXCEL", "DMF#", "STATUS", "TYPE", "SUBMIT DATE", "HOLDER", "SUBJECT", "A", "I", "II", "III"];
  const sid = (s) => { let i = shared.indexOf(s); if (i < 0) { shared.push(s); i = shared.length - 1; } return i; };
  const serial = (iso) => Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / DAY);
  const rows = [`<row r="1"><c r="A1" t="s"><v>0</v></c></row>`, `<row r="2">${["A", "B", "C", "D", "E", "F"].map((c, i) => `<c r="${c}2" t="s"><v>${i + 1}</v></c>`).join("")}</row>`];
  let r = 3;
  const add = (status, type, date, holder, subject) => {
    rows.push(`<row r="${r}" s="1"><c r="A${r}"><v>${r + 10000}</v></c><c r="B${r}" t="s"><v>${sid(status)}</v></c><c r="C${r}" t="s"><v>${sid(type)}</v></c><c r="D${r}"><v>${serial(date)}</v></c><c r="E${r}" t="s"><v>${sid(holder)}</v></c><c r="F${r}" t="s"><v>${sid(subject)}</v></c></row>`);
    r++;
  };
  // Filler: 6000 Type II rows spread from 2015 to September 2026 over other subjects, a few closed (status I).
  const start = Date.parse("2015-01-01T00:00:00Z");
  const span = Date.parse("2026-09-30T00:00:00Z") - start;
  for (let i = 0; i < 6000; i++) add(i % 9 === 0 ? "I" : "A", "II", ymd(start + (span * i) / 6000), `API MAKER ${i % 400} LTD`, `COMPOUND ${i % 900} USP`);
  for (let i = 0; i < 50; i++) add("A", "III", "2020-01-01", "PACKAGING CO", "BOTTLE");
  // The rated ingredients: outside holders (HOLDERS, default 6), plus the company's own DMF, which is left out.
  for (const name of INGREDIENTS) {
    const n = HOLDERS[name] || 6;
    for (let h = 0; h < n; h++) add("A", "II", ymd(Date.parse("2017-03-01T00:00:00Z") + h * 200 * DAY), `${name.split(" ")[0]} SUPPLIER ${h} PVT LTD`, `${name} USP (PROCESS ${h})`);
  }
  add("A", "II", "2016-05-05", "PFIZER INC", "ATORVASTATIN CALCIUM");
  add("A", "II", "2016-05-05", "ELI LILLY AND CO", "TIRZEPATIDE");
  return zip({
    "[Content_Types].xml": "<Types/>",
    "xl/workbook.xml": `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<sst>${shared.map((s) => `<si><t>${s.replace(/&/g, "&amp;")}</t></si>`).join("")}</sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${rows.join("")}</sheetData></worksheet>`,
  });
}

function batch72(u, init, now, json) {
  const html = (text) => ({ status: 200, ok: true, text, contentType: "text/html" });
  if (u.host === "www.accessdata.fda.gov" && u.pathname === "/cder/drls_reg.zip") {
    return { status: 200, ok: true, text: init.binary ? zip({ "drls_reg.txt": decrsText() }).toString("base64") : "binary", contentType: "application/x-zip-compressed" };
  }
  if (u.host === "www.accessdata.fda.gov" && u.pathname === "/cms_ia/importalert_189.html") return html(redlistHtml(now));
  if (u.host === "www.fda.gov" && u.pathname === "/drugs/drug-master-files-dmfs/list-drug-master-files-dmfs") return html(DMF_PAGE);
  if (u.host === "www.fda.gov" && u.pathname === "/media/999001/download") {
    return { status: 200, ok: true, text: init.binary ? dmfXlsx().toString("base64") : "binary", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
  }
  if (u.host === "api.fda.gov" && u.pathname === "/drug/ndc.json" && u.searchParams.get("count") === "active_ingredients.name.exact") {
    const m = /labeler_name:"([^"]+)"/.exec(u.searchParams.get("search") || "");
    const terms = m && NDC[m[1]];
    if (!terms) return json({ error: { code: "NOT_FOUND", message: "No matches found!" } }, 404);
    return json({ meta: { disclaimer: "Do not rely on openFDA to make decisions regarding medical care." }, results: terms.map((term, i) => ({ term, count: 10 - i })) });
  }
  return null;
}

module.exports = { batch72, opts, NDC, HOLDERS };
