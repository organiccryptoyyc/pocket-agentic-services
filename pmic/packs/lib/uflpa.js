// UFLPA Entity List parser (Batch 7.3, R3). Vendored copy of the parser in the hub's lib/adapters/supplychain.js
// (each container ships alone); test/supplychain.test.js checks the two agree on the same page.
// DHS publishes the list as HTML tables (name, effective date) under the sections of UFLPA 2(d)(2)(B); an entity
// listed under several sections is kept once, at its earliest date, with every alias it is listed under.
"use strict";

class SchemaError extends Error {}

const unhtml = (s) => String(s).replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#0?39;|&apos;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
const MONTHS = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
const longDate = (s) => {
  const m = /([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/.exec(s || "");
  if (!m || !MONTHS[m[1].toLowerCase()]) return null;
  return `${m[3]}-${String(MONTHS[m[1].toLowerCase()]).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
};

// Primary name (before any parenthesis) and aliases from "(and two aliases: A; and B)", "(also known as A; B)",
// "(formerly known as A)".
function namesOf(cell) {
  const t = unhtml(cell);
  const primary = t.replace(/\s*\(.*$/, "").replace(/[,;.\s]+$/, "").trim();
  const aliases = [];
  for (const m of t.matchAll(/\((?:and [a-z]+ aliases?:|also known as|formerly known as|a\.k\.a\.?)\s*([^)]*)\)/gi)) {
    for (const a of m[1].split(/;|\band\b(?=\s+[A-Z])/)) {
      const x = a.replace(/^\s*(and|or)\s+/i, "").replace(/[,;.\s]+$/, "").trim();
      if (x.length >= 3) aliases.push(x);
    }
  }
  return { name: primary, aliases: [...new Set(aliases)] };
}

const nameKey = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").trim();

function parseUflpa(html) {
  const out = new Map();
  for (const table of html.match(/<table[\s\S]*?<\/table>/g) || []) {
    for (const row of table.match(/<tr[\s\S]*?<\/tr>/g) || []) {
      const cells = row.match(/<td[\s\S]*?<\/td>/g);
      if (!cells || cells.length < 2) continue;
      const date = longDate(unhtml(cells[cells.length - 1]));
      const n = namesOf(cells[0].replace(/^<td[^>]*>|<\/td>$/g, ""));
      if (!date || !n.name) continue;
      const k = nameKey(n.name);
      const prior = out.get(k);
      if (!prior || date < prior.effective) out.set(k, { ...n, effective: date, aliases: [...new Set([...(prior ? prior.aliases : []), ...n.aliases])] });
      else prior.aliases = [...new Set([...prior.aliases, ...n.aliases])];
    }
  }
  const list = [...out.values()].sort((a, b) => (a.effective === b.effective ? a.name.localeCompare(b.name) : a.effective.localeCompare(b.effective)));
  if (list.length < 50) throw new SchemaError(`uflpa: only ${list.length} entities`);
  return list;
}

module.exports = { parseUflpa, namesOf, nameKey, longDate };
