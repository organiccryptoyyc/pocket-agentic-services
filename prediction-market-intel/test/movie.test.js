// /v1/movie-pulse against canned answers (movie-fixtures.js): the contract, the rules, and that one missing source
// never invents a score.
"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const PORT = 19100 + Math.floor(Math.random() * 800);
const children = [];

function start(port, env = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["-r", "./test/stub-fetch.js", "server.js"], { cwd: path.join(__dirname, ".."), env: { ...process.env, PORT: String(port), ...env } });
    children.push(p);
    p.stdout.on("data", (d) => { if (String(d).includes("listening")) resolve(p); });
    p.on("error", reject);
  });
}
async function pulse(body, port = PORT) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/movie-pulse`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
  const text = await res.text();
  assert.ok(text.startsWith("{"));
  return { status: res.status, json: JSON.parse(text), text };
}

before(() => Promise.all([start(PORT), start(PORT + 800, { SIMULATED_WIKIMEDIA_LIMIT: "1" }), start(PORT + 1600, { SIMULATED_WIKIMEDIA_LIMIT: "facts" })]));
after(() => children.forEach((p) => p.kill()));

test("a full report: both scores, verdict, market line, drivers", async () => {
  const { status, json, text } = await pulse({ title: "Example Film" });
  assert.equal(status, 200);
  assert.equal(json.film.days_to_release, 5);
  assert.equal(json.opening.status, "ok");
  assert.equal(json.opening.confidence, "high");
  assert.equal(json.opening.signals.budget_usd, 90_000_000);
  assert.equal(json.opening.signals.film_views_7d, 63_000);
  assert.equal(json.audience.confidence, "medium");
  assert.match(json.audience.band, /low/); // supernatural horror grades low
  assert.ok(json.opening.track_record.test_films > 0 && "graded_b_or_worse_pct" in json.audience.track_record);
  for (const s of [json.opening.score, json.audience.score]) assert.ok(s >= 5 && s <= 95);
  assert.equal(json.polymarket.markets.length, 1);
  assert.equal(json.polymarket.markets[0].kind, "opening_weekend");
  assert.equal(json.polymarket.use, "context_only"); // five days out is too early to lead with odds
  assert.equal(json.drivers.conversation.name, "Example Novel");
  assert.deepEqual(json.cast.map((c) => c.name), ["Star One", "Star Two", "Unlinked Name", "Some Director"]);
  assert.equal(json.cast[1].attention.label, "stable"); // one spike is not a rise
  assert.ok(json.sources.some((s) => s.license === "CC BY-SA 4.0"));
  assert.doesNotMatch(text.slice(0, 2048), /timeout|connection refused|connection reset|bad gateway|service unavailable/i);
});

test("a quiet late series film is scored but marked low confidence, with the reason", async () => {
  const { json } = await pulse({ title: "Quiet Sequel" });
  assert.equal(json.opening.signals.series, true);
  assert.equal(json.opening.signals.previous_film, null);
  assert.equal(json.opening.confidence, "low");
  assert.ok(json.opening.confidence_reasons.some((r) => /series film with little attention/.test(r)));
});

test("too early, undated and released films", async () => {
  const far = await pulse({ title: "Far Film" });
  assert.equal(far.status, 200);
  assert.equal(far.json.opening.score, null);
  assert.equal(far.json.verdict, "Insufficient signal: wait for more evidence");
  assert.equal((await pulse({ title: "Undated Film" })).json.error.code, "no_release_date");
  const old = await pulse({ title: "Twin Film", year: 2019 }); // the game of the same name is never picked
  assert.equal(old.json.film.title, "Twin Film (2019 film)");
  assert.equal(old.json.opening.confidence, "low");
  assert.equal(old.json.audience.confidence, "low");
});

test("bad input and unknown films answer 400 with a code", async () => {
  for (const [body, code] of [[{}, "invalid_input"], [{ title: "" }, "invalid_input"], [{ title: 5 }, "invalid_input"], [{ title: "a|b" }, "invalid_input"], [{ title: "x".repeat(151) }, "invalid_input"], [{ title: "Dune", year: "x" }, "invalid_input"], ["null", "invalid_input"], ["notjson", "invalid_json"], [{ title: "No Such Film" }, "film_not_found"], [{ title: "Twin Film", year: 2020 }, "film_not_found"]]) {
    const r = await pulse(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.error.code, code, JSON.stringify(body));
  }
});

test("when Wikimedia limits requests: 400 without the page, no invented score without the views", async () => {
  const none = await pulse({ title: "Example Film" }, PORT + 800);
  assert.equal(none.status, 400);
  assert.equal(none.json.error.code, "upstream_unavailable");
  assert.equal(none.json.error.retryable, true);
  const part = await pulse({ title: "Example Film" }, PORT + 1600);
  assert.equal(part.status, 200);
  assert.equal(part.json.opening.score, null);
  assert.equal(part.json.audience.status, "ok");
  assert.equal(part.json.verified.gaps[0].field, "attention");
  assert.equal(part.json.verified.assessment.status, "insufficient_data");
});

test("verified block is valid against the shared schema", async () => {
  const ENV = path.join(__dirname, "..", "..", "docs", "envelope");
  const { validate } = await import(require("node:url").pathToFileURL(path.join(ENV, "validate.mjs")).href);
  const schema = JSON.parse(fs.readFileSync(path.join(ENV, "pocket-agentic-envelope-v2.schema.json"), "utf8"));
  for (const title of ["Example Film", "Far Film"]) assert.deepEqual(validate(schema, (await pulse({ title })).json.verified), [], title);
});

test("a numbered title finds the film before it; other titles do not", () => {
  const { parseFilm } = require("../lib/movie-page");
  const { MODEL } = require("../lib/movie-score");
  const raw = (lead) => `{{Infobox film\n| released = {{Film date|2027|3|19}}\n}}\n${lead}\n[[Category:American sequel films]]`;
  assert.equal(parseFilm("Sonic the Hedgehog 4 (film)", raw("A film."), MODEL.films).previous, "Sonic the Hedgehog 3 (film)");
  assert.equal(parseFilm("Something Else", raw("A film."), MODEL.films).previous, null);
  assert.equal(parseFilm("Sonic the Hedgehog 4", raw("A film.").replace("sequel", "drama"), MODEL.films).previous, null);
});

test("scoring: position, bands, trends and market matching", () => {
  const S = require("../lib/movie-score");
  const { matchMarkets, trend } = require("../lib/movie");
  assert.deepEqual([0.05, 0.1, 0.33, 0.67, 0.9].map(S.band), ["very low", "low", "middle", "high", "very high"]);
  assert.deepEqual([0, 0.5, 1].map(S.shown), [5, 50, 95]);
  assert.equal(S.verdict("very high", "low"), "Event movie: likely big, reception risk");
  const views = Array(29).fill(20_000);
  const score = (x) => S.openingScore({ views, lead: 7, budget: null, series: false, previous: null, ...x }).position;
  assert.ok(score({ budget: 200e6 }) > score({ budget: 5e6 }));
  assert.ok(score({ series: true }) > score({}));
  assert.equal(trend(Array(10).fill({ views: 1 })), null);
  assert.equal(trend([...Array(22).fill({ views: 100 }), ...Array(7).fill({ views: 50 })]).label, "cooling");
  const ev = { id: 1, title: "Highest grossing movie of the year?", slug: "x", markets: [{ groupItemTitle: "Dune", outcomePrices: '["0.2","0.8"]' }, { groupItemTitle: "Other", outcomePrices: '["0.8","0.2"]' }] };
  assert.deepEqual(matchMarkets([ev], "Dune (2021 film)")[0].outcomes, [{ outcome: "Dune", price: 0.2 }]);
  assert.deepEqual(matchMarkets([ev], "Dun"), []);
});
