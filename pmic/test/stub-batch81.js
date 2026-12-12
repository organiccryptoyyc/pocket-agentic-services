// Batch 8.1 stubs: UK, EU and Australia. Contracts Finder search (POST, hitCount and noticeList), GOV.UK search
// and content APIs with the Insolvency Service long-run CSV and a Companies House incorporations CSV (the monthly
// layout, plus one release in the older quarterly layout that is skipped), the TED Search API (POST, a count that
// follows the query, EUR award notices for events), AusTender OCDS pages (two pages a day, cursor link), Eurostat
// JSON-stat and the ASIC company register (data.gov.au package and a tab-separated file in a zip).
// Values are synthetic; shapes match the live answers read on 2026-12-12.
"use strict";

const { zip } = require("./stub-batch2");

const DAY = 86400000;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const hash = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function cfAnswer(body, now) {
  const c = body.searchCriteria || {};
  const awarded = (c.statuses || []).includes("Awarded");
  if (c.valueFrom) {
    const list = [0, 1, 2].map((i) => {
      const pub = ymd(now - (5 + i * 40) * DAY);
      return { score: 1, item: { id: `cf-${i}`, noticeIdentifier: `tender_${i}`, title: `Framework ${i}`, organisationName: "Ministry of Defence", publishedDate: `${pub}T09:00:00Z`, awardedDate: `${pub}T00:00:00Z`, awardedValue: [55e6, 1.9e9, 178e6][i], awardedSupplier: "BAE Systems plc, Babcock", noticeType: "Contract", noticeStatus: "Awarded" } };
    });
    return { hitCount: list.length, noticeList: list };
  }
  const m = String(c.publishedFrom).slice(0, 7);
  return { hitCount: (awarded ? 2400 : 900) + (hash(m) % 400), noticeList: [] };
}

function insolvCsv(now) {
  const head = "period,year,month,total_ew_sa,compliq_ew_sa,cvl_ew_sa,admin_ew_sa,total_ew_nsa";
  const out = [head];
  const end = new Date(now);
  for (let t = Date.UTC(2019, 0, 1), i = 0; t < Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 1, 1); i++) {
    const d = new Date(t);
    const p = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    out.push(`${p},${d.getUTCFullYear()},${d.getUTCMonth() + 1},${1800 + (hash(p) % 300)},${300 + (hash(p) % 60)},${1300 + (hash(p) % 200)},${120 + (hash(p) % 30)},[x]`);
    t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  }
  return out.join("\n") + "\n";
}

function incorpCsv(now, back) {
  const out = ["Geography,Geographic code,Corporate Bodies,Period,Calendar Year,Month,Attribute,Route,Value"];
  const end = new Date(now);
  for (let k = back; k < back + 6; k++) {
    const d = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 2 - k, 1));
    const per = `${MON[d.getUTCMonth()]}-${String(d.getUTCFullYear()).slice(2)}`;
    const v = 60000 + (hash(per) % 9000);
    for (const [geo, f] of [["UK", 1], ["Scotland", 0.05]]) {
      out.push(`${geo},K03000001,All Companies,${per},${d.getUTCFullYear()},x,Incorporations,Total,${Math.round(v * f)}`);
      out.push(`${geo},K03000001,Limited Liability Partnerships,${per},${d.getUTCFullYear()},x,Incorporations,Total,258`);
      out.push(`${geo},K03000001,All Companies,${per},${d.getUTCFullYear()},x,Struck off,Total,${Math.round((v - 5000) * f)}`);
      out.push(`${geo},K03000001,All Companies,${per},${d.getUTCFullYear()},x,Struck off,Voluntary,${Math.round(30000 * f)}`);
      out.push(`${geo},K03000001,All Companies,${per},${d.getUTCFullYear()},x,Total register size at end of month,Total,"${Math.round((5470000 + k * 1000) * f).toLocaleString("en-US")}"`);
    }
  }
  return out.join("\n") + "\n";
}

const OLD_INCORP = "Date,Region,Corporate body type,Attribute,Value\n30/06/2012,UK,All companies,Incorporations,118503\n";

function govuk(u, now, json) {
  if (u.pathname === "/api/search.json") {
    const q = u.searchParams.get("q") || "";
    if (/Company insolvencies/.test(q)) {
      return json({ results: [
        { title: "Company insolvency statistics releases", link: "/government/collections/company-insolvency-statistics-releases" },
        { title: "Company insolvencies, May 2027", link: "/government/statistics/announcements/company-insolvencies-may-2027" },
        { title: "Company insolvencies, October 2026", link: "/government/statistics/company-insolvencies-october-2026" },
      ] });
    }
    if (/Incorporated companies/.test(q)) {
      return json({ results: [
        { title: "Incorporated companies in the UK January to March 2027", link: "/government/statistics/announcements/incorporated-companies-in-the-uk-january-to-march-2027" },
        { title: "Incorporated companies in the UK July to September 2026", link: "/government/statistics/inc-q3" },
        { title: "Companies register activities: statistical release April 2025 to March 2026", link: "/government/statistics/register-activities" },
        { title: "Incorporated companies in the UK April to June 2026", link: "/government/statistics/inc-q2" },
        { title: "Incorporated companies in the UK April to June 2025", link: "/government/statistics/inc-old" },
      ] });
    }
    return json({ results: [] });
  }
  const m = /^\/api\/content(\/government\/statistics\/.+)$/.exec(u.pathname);
  if (m) {
    const files = {
      "/government/statistics/company-insolvencies-october-2026": [{ title: "Metadata for Long-Run Series in CSV Format", url: "https://assets.publishing.service.gov.uk/media/x0/Metadata_for_Long-Run_Series.csv" }, { title: "Long-Run Series in CSV Format - Company Insolvency Statistics October 2026", url: "https://assets.publishing.service.gov.uk/media/x1/Long-Run_Series.csv" }],
      "/government/statistics/inc-q3": [{ title: "xlsx", url: "https://assets.publishing.service.gov.uk/media/x2/inc-q3.xlsx" }, { title: "csv", url: "https://assets.publishing.service.gov.uk/media/x2/inc-q3.csv" }],
      "/government/statistics/inc-q2": [{ title: "csv", url: "https://assets.publishing.service.gov.uk/media/x3/inc-q2.csv" }],
      "/government/statistics/inc-old": [{ title: "csv", url: "https://assets.publishing.service.gov.uk/media/x4/inc-old.csv" }],
    }[m[1]];
    return files ? json({ details: { attachments: files } }) : json({ details: { attachments: [] } });
  }
  return null;
}

function tedAnswer(body, now) {
  const q = String(body.query || "");
  if (/total-value>=250000000/.test(q)) {
    if (!/SORT BY publication-date DESC$/.test(q)) return { notices: [], totalNoticeCount: 0 };
    const notices = [0, 1, 2].map((i) => ({
      "publication-number": `75${9000 + i}-2026`, "publication-date": `${ymd(now - (3 + i * 30) * DAY)}+01:00`, "total-value": [5e9, 300e6, 260e6][i], "total-value-cur": ["EUR"],
      "buyer-country": ["FRA"], "buyer-name": { fra: ["Direction Générale de l'Armement"] }, "winner-name": { fra: ["MBDA FRANCE"] }, "notice-title": { hun: "Franciaország – Rakéták – Fourniture de systèmes" },
    }));
    notices.push({ "publication-number": "1-2026", "publication-date": `${ymd(now - 4 * DAY)}+01:00`, "total-value": 9e8, "total-value-cur": ["SEK"], "buyer-country": ["SWE"], "buyer-name": { swe: ["x"] }, "winner-name": { swe: ["y"] } });
    return { notices, totalNoticeCount: notices.length, timedOut: false };
  }
  const base = /cn-standard/.test(q) ? 40000 : /total-value>=/.test(q) ? 500 : /buyer-country/.test(q) ? 5000 : 30000;
  return { notices: [{ "publication-number": "1-2026" }], totalNoticeCount: base + (hash(q) % 2000), timedOut: false };
}

function ausPage(u, now) {
  const m = /^\/ocds\/findByDates\/contractPublished\/(\d{4}-\d{2}-\d{2})T/.exec(u.pathname);
  if (!m) return null;
  const d = m[1];
  if (d.endsWith("-06")) return { status: 400, body: { errorCode: 100, message: `No Records found for Date Range ['${d}T00:00:00Z'-'${d}T23:59:59Z']` } };
  const second = u.searchParams.get("cursor") === "p2";
  const n = second ? 20 : 100;
  const releases = [];
  for (let i = 0; i < n; i++) {
    const big = !second && i === 0 && Number(d.slice(8, 10)) % 9 === 0;
    const amount = big ? 93.6e6 : 10000 + ((hash(d) + i) % 500) * 1000;
    releases.push({
      ocid: `prod-${d}-${i}`, date: `${d}T03:00:00Z`, tag: [i % 10 === 9 ? "contractAmendment" : "contract"],
      parties: [{ id: "s", name: "Leidos Australia", roles: ["supplier"], contactPoint: { name: "x", email: "x@example.com" } }, { id: "b", name: "Department of Defence", roles: ["procuringEntity"] }],
      awards: [{ id: `CN${d.replace(/-/g, "")}${i}-a`, suppliers: [{ id: "s", name: "Leidos Australia" }] }],
      contracts: [{ id: `CN${d.replace(/-/g, "")}${i}`, awardID: `CN${d.replace(/-/g, "")}${i}-a`, dateSigned: `${d}T03:00:00Z`, description: "Training Services", value: { currency: "AUD", amount: String(amount) }, period: { startDate: `${d}T00:00:00Z` }, items: [{ classification: { id: "86000000" } }] }],
    });
  }
  const self = `https://api.tenders.gov.au${u.pathname}`;
  return { uri: self, releases, links: second ? { self: `${self}?cursor=p2` } : { self, next: `${self}?cursor=p2&prevcursor=initial` } };
}

function eurostat(u, now) {
  if (!u.pathname.startsWith("/eurostat/api/dissemination/statistics/1.0/data/sts_rb_q")) return null;
  const geo = u.searchParams.get("geo");
  const ind = u.searchParams.get("indic_bt");
  const times = [];
  const end = new Date(now);
  for (let y = 2017; y <= end.getUTCFullYear(); y++) for (let q = 1; q <= 4; q++) if (Date.UTC(y, q * 3 + 1, 1) <= now) times.push(`${y}-Q${q}`);
  const value = {};
  times.forEach((t, i) => { if (i !== 3) value[String(i)] = Math.round((ind === "BKRT" ? 120 + i * 2 : 100 + i * 0.5) + (hash(geo + t) % 5)); });
  const one = (k) => ({ category: { index: { [k]: 0 } } });
  return {
    version: "2.0", class: "dataset", id: ["freq", "indic_bt", "nace_r2", "s_adj", "unit", "geo", "time"], size: [1, 1, 1, 1, 1, 1, times.length],
    dimension: { freq: one("Q"), indic_bt: one(ind), nace_r2: one("B-S_X_O_S94"), s_adj: one("SCA"), unit: one("I21"), geo: one(geo), time: { category: { index: Object.fromEntries(times.map((t, i) => [t, i])) } } },
    value,
  };
}

function asicText(now) {
  const head = "Company Name\tACN\tType\tClass\tSub Class\tStatus\tDate of Registration\tDate of Deregistration\tPrevious State of Registration\tState Registration number\tModified since last report\tCurrent Name Indicator\tABN\tCurrent Name\tCurrent Name Start Date";
  const out = [`﻿${head}`];
  const dmy = (ms) => { const d = new Date(ms); return `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`; };
  const start = Date.UTC(2023, 0, 1);
  const end = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);
  let acn = 1000;
  for (let t = start; t < end; t += 7 * DAY) {
    const n = 40 + (hash(String(t)) % 20);
    for (let i = 0; i < n; i++) {
      acn++;
      const st = i % 17 === 0 ? "DRGD" : i % 23 === 0 ? "EXAD" : i % 29 === 0 ? "SOFF" : "REGD";
      const dereg = st === "DRGD" ? dmy(Math.min(t + 200 * DAY, end - DAY)) : "";
      out.push(`CO ${acn} PTY LTD\t${String(acn).padStart(9, "0")}\tAPTY\tLMSH\tPROP\t${st}\t${dmy(t + i * 3600000)}\t${dereg}\tNSW\t\t\tY\t\t\t`);
      if (i % 5 === 0) out.push(`OLD NAME ${acn} PTY LTD\t${String(acn).padStart(9, "0")}\tAPTY\tLMSH\tPROP\t${st}\t${dmy(t)}\t\tNSW\t\t\t\t\tCO ${acn} PTY LTD\t01/01/2024`);
    }
  }
  return out.join("\r\n") + "\r\n";
}

function asicFile(now) {
  const d = new Date(now);
  return `company_${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function batch81(u, init, now, json) {
  const body = () => { try { return JSON.parse(init.body || "{}"); } catch { return {}; } };
  if (u.host === "www.contractsfinder.service.gov.uk" && u.pathname === "/api/rest/2/search_notices/json") return json(cfAnswer(body(), now));
  if (u.host === "www.gov.uk") return govuk(u, now, json) || { status: 404, ok: false, text: "not found" };
  if (u.host === "assets.publishing.service.gov.uk") {
    if (u.pathname.endsWith("/Long-Run_Series.csv")) return { status: 200, ok: true, text: insolvCsv(now), contentType: "text/csv" };
    if (u.pathname.endsWith("/inc-q3.csv")) return { status: 200, ok: true, text: incorpCsv(now, 0), contentType: "text/csv" };
    if (u.pathname.endsWith("/inc-q2.csv")) return { status: 200, ok: true, text: incorpCsv(now, 3), contentType: "text/csv" };
    if (u.pathname.endsWith("/inc-old.csv")) return { status: 200, ok: true, text: OLD_INCORP, contentType: "text/csv" };
    return null;
  }
  if (u.host === "api.ted.europa.eu" && u.pathname === "/v3/notices/search") return json(tedAnswer(body(), now));
  if (u.host === "api.tenders.gov.au") {
    const p = ausPage(u, now);
    if (p && p.status === 400) return json(p.body, 400);
    return p ? json(p) : { status: 404, ok: false, text: "not found" };
  }
  if (u.host === "ec.europa.eu") {
    const e = eurostat(u, now);
    return e ? json(e) : null;
  }
  if (u.host === "data.gov.au") {
    if (u.pathname === "/data/api/3/action/package_show") {
      return json({ success: true, result: { license_id: "cc-by", resources: [
        { name: "Company Dataset - Help File", format: "PDF", url: "https://data.gov.au/data/dataset/x/resource/h/download/help.pdf" },
        { name: "Company Dataset - Current", format: "CSV", url: `https://data.gov.au/data/dataset/x/resource/c/download/${asicFile(now)}.csv` },
        { name: "Company Dataset - Current", format: "ZIP", url: `https://data.gov.au/data/dataset/x/resource/z/download/${asicFile(now)}.zip` },
      ] } });
    }
    if (u.pathname.endsWith(".zip")) return { status: 200, ok: true, text: init.binary ? zip({ [`${asicFile(now)}.csv`]: asicText(now) }).toString("base64") : "binary", contentType: "application/zip" };
  }
  return null;
}

module.exports = { batch81, asicText, insolvCsv, incorpCsv, tedAnswer, ausPage };
