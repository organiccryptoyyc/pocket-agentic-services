// Test-only answers from Wikipedia, Wikimedia and Polymarket's /events for /v1/movie-pulse. The shapes are copied from
// real answers (2026-12-25); the films, people and numbers are invented. Dates move with the clock.
"use strict";

const DAY = 86_400_000;
const date = (offset) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
const filmDate = (offset) => { const [y, m, d] = date(offset).split("-"); return `{{Film date|${y}|${Number(m)}|${Number(d)}|United States}}`; };

const page = ({ offset, budget = "", lead, cats, starring = "* [[Star One]]\n* [[Star Two]]\n* Unlinked Name", release }) => `{{Infobox film
| name = Example
| director = [[Some Director]]
| writer = [[Some Writer]]
| starring = {{plainlist|
${starring}
}}
| released = ${release ?? filmDate(offset)}
| budget = ${budget}
}}
${lead}

==Premise==
Based on ''[[Example Novel]]''.

${cats.map((c) => `[[Category:${c}]]`).join("\n")}
`;

const HORROR = ["2020s horror thriller films", "American supernatural horror films", "Films about curses", "Blumhouse Productions films", "Films about ghosts", "2020s English-language films"];
const PAGES = {
  "Example Film": page({ offset: 5, budget: "$90 million", lead: "'''''Example Film''''' is an upcoming American supernatural horror film.", cats: HORROR }),
  "Quiet Sequel": page({ offset: 20, lead: "'''''Quiet Sequel''''' is an upcoming American sports comedy film. It is the fifteenth installment in the ''[[Quiet (franchise)|Quiet]]'' film series.", cats: ["American sequel films", "2020s sports comedy films", "Films about dogs", "American children's comedy films"] }),
  "Far Film": page({ offset: 200, lead: "'''''Far Film''''' is an upcoming American drama film.", cats: ["American drama films", "Films about families"] }),
  "Undated Film": page({ release: "", lead: "'''''Undated Film''''' is an upcoming American drama film.", cats: ["American drama films"] }),
  "Twin Film (2019 film)": page({ release: "{{Film date|2019|5|3}}", lead: "'''''Twin Film''''' is a 2019 American drama film.", cats: ["American drama films", "Films about families"] }),
  "Twin Film": "{{Infobox video game\n| title = Twin Film\n}}\n'''Twin Film''' is a video game.",
};
const DESCRIPTIONS = { "Example Novel": "2015 novel by Some Writer", "Star One": "American actor" };

// 60 days of views ending yesterday (today's count is not in yet, as on the real API).
function views(title) {
  const out = {};
  for (let i = 60; i >= 0; i--) {
    let v = { "Quiet Sequel": 60, "Example Film": 9000 }[title] ?? 1000;
    if (title === "Example Novel" && i <= 7) v = 3000; // up for the whole week
    if (title === "Star Two" && i === 3) v = 90_000; // a single spike
    out[date(-i)] = i === 0 ? null : v;
  }
  return out;
}

function wikipedia(q) {
  const titles = (q.get("titles") || "").split("|").filter(Boolean);
  if (q.get("generator") === "search") return { batchcomplete: true };
  if (q.get("prop") === "revisions") {
    return { batchcomplete: true, query: { pages: titles.map((title) => (PAGES[title] ? { title, revisions: [{ timestamp: `${date(-1)}T00:00:00Z`, slots: { main: { content: PAGES[title] } } }] } : { title, missing: true })) } };
  }
  // The second half of the titles comes in a continuation, as Wikipedia may do.
  const half = Math.ceil(titles.length / 2);
  const second = !!q.get("pvipcontinue");
  const body = { query: { pages: titles.map((title, i) => ({ title, description: DESCRIPTIONS[title], ...((i >= half) === second ? { pageviews: views(title) } : {}) })) } };
  return second ? { batchcomplete: true, ...body } : { continue: { pvipcontinue: "x", continue: "||" }, ...body };
}

const EVENTS = [
  { id: "e1", slug: "example-film-opening", title: "\"Example Film\" Opening Weekend Box Office", endDate: `${date(9)}T00:00:00Z`, volume: 50000, markets: [{ groupItemTitle: "<40m", outcomes: '["Yes", "No"]', outcomePrices: '["0.7", "0.3"]' }, { groupItemTitle: "40m+", outcomes: '["Yes", "No"]', outcomePrices: '["0.3", "0.7"]' }] },
  { id: "e2", slug: "other-film", title: "\"Other Film\" Opening Weekend Box Office", volume: 900000, markets: [{ groupItemTitle: "<40m", outcomePrices: '["0.7", "0.3"]' }] },
];

module.exports = function movieFixture(u) {
  if (u.hostname === "gamma-api.polymarket.com" && u.pathname === "/events") return { status: 200, body: EVENTS };
  if (u.hostname === "en.wikipedia.org") {
    if (process.env.SIMULATED_WIKIMEDIA_LIMIT === "1") return { status: 429, body: {} };
    // Facts refused, film page fine.
    if (process.env.SIMULATED_WIKIMEDIA_LIMIT === "facts" && u.searchParams.get("prop") !== "revisions") return { status: 429, body: {} };
    return { status: 200, body: wikipedia(u.searchParams) };
  }
  if (u.hostname === "wikimedia.org") return { status: 200, body: { items: Array.from({ length: 29 }, (_, i) => ({ timestamp: `201904${String(i + 1).padStart(2, "0")}00`, views: 500 })) } };
  return null;
};
