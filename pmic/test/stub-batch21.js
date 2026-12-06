// Test-only upstream stub for plan Batch 2.1 (2026-12-06), in each API's shape as seen live that day:
// USAspending spending_by_transaction (sorted by amount, paged), the SAM.gov Get Opportunities v2 search
// ({totalRecords, opportunitiesData}) and the CanadaBuys fiscal-year CSVs (bilingual headers, contact columns).
"use strict";

const hash = (s) => [...String(s)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
const pad = (n) => String(n).padStart(2, "0");
const DAY = 86400000;

// spending_by_transaction: for a month, `big` actions above the kind's threshold, then smaller ones, 100 a page.
function transactions(body, now) {
  const grants = body.filters.award_type_codes.includes("02");
  const m = body.filters.time_period[0].start_date;
  // Grants are reported late: nothing for the last two months.
  const lagFrom = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1)).toISOString().slice(0, 10);
  if (grants && m >= lagFrom) return [];
  const min = grants ? 100e6 : 25e6;
  const big = grants ? 3 + (hash(m) % 5) : 120 + (hash(m) % 40); // contracts: more than one page above the line
  const all = [];
  for (let k = 0; k < big + 30; k++) {
    const amount = k < big ? min * (1 + (big - k) * (k === 0 ? 60 : 0.05)) : min * 0.9 - k;
    all.push({
      internal_id: k, "Award ID": `${grants ? "G" : "C"}${hash(m + k)}`, Mod: k % 3 ? String(k % 3) : "0", "Recipient Name": `RECIPIENT ${k % 17}`,
      "Recipient UEI": `UEI${k % 17}`, "Action Date": `${m.slice(0, 8)}${pad(1 + (k % 27))}`, "Transaction Amount": amount, "Awarding Agency": k % 2 ? "Department of Defense" : "Department of Energy",
      "Transaction Description": `ACTION ${k}`, generated_internal_id: `${grants ? "ASST" : "CONT"}_AWD_${hash(m + k)}`,
    });
  }
  const page = body.page || 1;
  return all.slice((page - 1) * 100, page * 100);
}

// SAM.gov: a one-row search answers a per-month, per-type total; a 1,000-row award search lists notices.
function sam(u, now, json) {
  if (!u.searchParams.get("api_key")) return json({ error: { code: "API_KEY_MISSING", message: "No api_key was supplied." } }, 403);
  const from = u.searchParams.get("postedFrom"); // MM/dd/yyyy
  const ptype = u.searchParams.get("ptype");
  if (u.searchParams.get("limit") === "1") {
    const total = { o: 2500, k: 1800, a: 3200 }[ptype] + (hash(from + ptype) % 400);
    return json({ totalRecords: total, limit: 1, offset: 0, opportunitiesData: [{ noticeId: "x" }], links: [] });
  }
  const posted = new Date(now.getTime() - 3 * DAY).toISOString().slice(0, 10);
  const rows = [30e6, 2.4e9, 5e6, 400e6, null].map((amount, k) => ({
    noticeId: `n${k}abc`, title: `AWARD ${k}`, solicitationNumber: `SOL${k}`, fullParentPathName: k % 2 ? "DEPT OF DEFENSE.DEPT OF THE ARMY" : "HOMELAND SECURITY, DEPARTMENT OF.US COAST GUARD",
    postedDate: `${posted} 10:00:00-04`, type: "Award Notice", naicsCode: "336611", uiLink: `https://sam.gov/opp/n${k}abc/view`,
    award: amount === null ? undefined : { date: posted, number: `W${k}`, amount: String(amount), awardee: { name: `AWARDEE ${k}`, ueiSAM: `SAMUEI${k}`, location: {} } },
    pointOfContact: [{ fullName: "Jane Officer", email: "jane.officer@example.mil", phone: "555-0100", type: "primary" }],
  }));
  return json({ totalRecords: rows.length, limit: 1000, offset: 0, opportunitiesData: rows, links: [] });
}

const TENDER_HEAD = ["title-titre-eng", "title-titre-fra", "referenceNumber-numeroReference", "amendmentNumber-numeroModification", "publicationDate-datePublication",
  "contractingEntityName-nomEntitContractante-eng", "contactInfoName-informationsContactNom", "contactInfoEmail-informationsContactCourriel", "noticeURL-URLavis-eng", "noticeURL-URLavis-fra"];
const AWARD_HEAD = ["title-titre-eng", "title-titre-fra", "referenceNumber-numeroReference", "amendmentNumber-numeroModification", "solicitationNumber-numeroSollicitation",
  "contractNumber-numeroContrat", "publicationDate-datePublication", "contractAwardDate-dateAttributionContrat", "contractAmount-montantContrat",
  "totalContractValue-valeurTotaleContrat", "contractCurrency-contratMonnaie", "procurementMethod-methodeApprovisionnement-eng", "limitedTenderingReason-raisonAppelOffresLimite-eng",
  "supplierLegalName-nomLegalFournisseur-eng", "supplierLegalName-nomLegalFournisseur-fra", "contractingEntityName-nomEntitContractante-eng",
  "contactInfoName-informationsContactNom", "contactInfoEmail-informationsContactCourriel", "contactInfoPhone-contactInfoTelephone", "noticeURL-URLavis-eng"];
const csvLine = (cells) => cells.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",");

// Months of fiscal year `fy` (April fy .. March fy+1) that have started by `now`.
function fyMonths(fy, now) {
  const out = [];
  for (let k = 0; k < 12; k++) {
    const d = new Date(Date.UTC(fy, 3 + k, 1));
    if (d > now) break;
    out.push(d.toISOString().slice(0, 7));
  }
  return out;
}

function canadabuys(u, now) {
  const m = /^\/opendata\/pub\/(\d{4})-\d{4}-(TenderNotice-AvisAppelOffres|awardNotice-avisAttribution)\.csv$/.exec(u.pathname);
  if (!m) return { status: 404, ok: false, text: "Not Found" };
  const fy = Number(m[1]);
  const months = fyMonths(fy, now);
  if (!months.length) return { status: 404, ok: false, text: "Not Found" };
  const lines = [];
  if (m[2].startsWith("Tender")) {
    lines.push("﻿" + csvLine(TENDER_HEAD));
    for (const ym of months) {
      const n = 40 + (hash(ym) % 20);
      for (let k = 0; k < n; k++) {
        // One row per notice, at its latest amendment (most are amended at least once).
        lines.push(csvLine([`Tender, "${ym}" ${k}`, `Appel ${k}`, `cb-${ym}-${k}`, pad(k % 4).padStart(3, "0"), `${ym}-${pad(1 + (k % 27))}`, "Department of National Defence (DND)", "Pat Buyer", "pat.buyer@example.gc.ca", `https://canadabuys.canada.ca/en/tender-opportunities/tender-notice/cb-${ym}-${k}`, ""]));
      }
    }
  } else {
    lines.push("﻿" + csvLine(AWARD_HEAD));
    for (const ym of months) {
      const n = 20 + (hash(ym) % 10);
      for (let k = 0; k < n; k++) {
        // Award dated the month before publication for every fifth notice; a USD award; a CAD 50M award each month,
        // and an amendment of CAD 12M.
        const pub = `${ym}-${pad(2 + (k % 25))}`;
        const award = k % 5 === 0 ? new Date(Date.parse(`${ym}-01T00:00:00Z`) - 10 * DAY).toISOString().slice(0, 10) : pub;
        const amount = k === 0 ? 50e6 : 100000 + k * 1000;
        lines.push(csvLine([`Award ${ym} ${k}`, `Attribution ${k}`, `aw-${ym}-${k}`, "000", "", `C${k}`, pub, award, amount, amount, k === 7 ? "USD" : "CAD",
          "Competitive - Open bidding", "None", `Supplier ${k % 9} Inc.`, `Fournisseur ${k % 9}`, "Public Services and Procurement Canada", "Pat Buyer", "pat.buyer@example.gc.ca", "613-555-0100",
          `https://canadabuys.canada.ca/en/tender-opportunities/award-notice/aw-${ym}-${k}`]));
      }
      lines.push(csvLine([`Award ${ym} 1`, "Attribution 1", `aw-${ym}-1`, "001", "", "C1", `${ym}-27`, `${ym}-02`, 12e6, 12.1e6, "CAD", "Non-competitive", "Exclusive rights", "Supplier 1 Inc.", "", "Shared Services Canada", "Pat Buyer", "pat.buyer@example.gc.ca", "613-555-0100", ""]));
    }
  }
  return { status: 200, ok: true, text: lines.join("\r\n") + "\r\n", contentType: "text/csv" };
}

function batch21(u, init, now, json) {
  if (u.host === "api.usaspending.gov" && u.pathname.includes("spending_by_transaction")) {
    const body = JSON.parse(init.body);
    return json({ limit: 100, results: transactions(body, now), page_metadata: { page: body.page || 1, hasNext: true }, messages: [] });
  }
  if (u.host === "api.sam.gov") return sam(u, now, json);
  if (u.host === "canadabuys.canada.ca") {
    if (!(init.headers && init.headers["User-Agent"])) return { status: 403, ok: false, text: "Forbidden" };
    return canadabuys(u, now);
  }
  return null;
}

module.exports = { batch21 };
