// Movie Pulse scoring. Pure functions over movie-model.json; no network. How it was built and tested, and what the
// bands mean, is in README.md "Movie Pulse".
"use strict";

const { themeTokens } = require("./movie-page");
const MODEL = require("./movie-model.json");

const lg = (x) => Math.log10(x + 1);
const sum = (a) => a.reduce((x, y) => x + y, 0);
// Share of the reference below the value, ties counted half.
const position = (v, ref) => sum(ref.map((x) => (x < v ? 1 : x === v ? 0.5 : 0))) / ref.length;
const BANDS = ["very low", "low", "middle", "high", "very high"];
const band = (p) => BANDS[[0.1, 0.33, 0.67, 0.9].filter((x) => p >= x).length];
const shown = (p) => Math.round(Math.min(95, Math.max(5, p * 100)));

// How past test films (2023-26) in each band turned out, in percent. Opening: ended in the top / bottom third by opening
// weekend. Audience: graded A- or better / B or worse on opening night (41% and 42% of all test films).
const TRACK = {
  opening: { "very high": [100, 0, 19], high: [63, 4, 68], middle: [21, 31, 87], low: [2, 75, 51], "very low": [0, 65, 20] },
  audience: { "very high": [90, 5, 41], high: [73, 14, 95], middle: [36, 37, 142], low: [9, 76, 95], "very low": [10, 81, 42] },
};
const track = (kind, b) => {
  const [good, bad, test_films] = TRACK[kind][b];
  return kind === "opening" ? { opened_in_top_third_pct: good, opened_in_bottom_third_pct: bad, test_films } : { graded_a_minus_or_better_pct: good, graded_b_or_worse_pct: bad, test_films };
};

function combine(attention, budget, series) {
  const w = MODEL.opening.weights;
  const parts = [[w.attention, attention], [w.budget, budget], [w.series, series]].filter(([, v]) => v !== null);
  return sum(parts.map(([a, b]) => a * b)) / sum(parts.map(([a]) => a));
}

/** views: daily page views ending `lead` days before release (the last 7 are used). */
function openingScore({ views, lead, budget, series, previous }) {
  // Past films' views over the same 7 days before release. The reference holds days 35 to 7 before release, so
  // earlier than that a film is compared with day 29 to 35.
  const end = Math.max(7, 35 - lead + 1);
  const ref = MODEL.opening.reference.filter(([v]) => v).map(([v, b, s]) => ({ a: lg(sum(v.slice(end - 7, end))), b, s }));
  const all = MODEL.opening.reference;
  const attentions = ref.map((r) => r.a);
  const budgets = all.map((r) => r[1]).filter((x) => x !== null);
  const credits = all.map((r) => r[2]);
  const prevGross = previous ? MODEL.films[previous][1] : null;
  const credit = Number((series || previous ? 1 + (prevGross ? lg(prevGross) / 9 : 0.5) : 0).toFixed(4));
  const b = budget ? Number(lg(budget).toFixed(4)) : null;
  const attention = position(lg(sum(views.slice(-7))), attentions);
  const seriesPos = position(credit, credits);
  const budgetPos = b === null ? null : position(b, budgets);
  const pool = ref.filter((r) => b === null || r.b !== null).map((r) => combine(position(r.a, attentions), b === null ? null : position(r.b, budgets), position(r.s, credits)));
  return { position: position(combine(attention, budgetPos, seriesPos), pool), attention, budget: budgetPos, series: seriesPos };
}

function audienceScore({ categories, genre, directors, writers }) {
  const A = MODEL.audience;
  const known = (set) => [...set].filter((t) => Object.hasOwn(A.theme, t));
  let tokens = known(themeTokens(categories));
  const thin = tokens.length < 6;
  if (thin) tokens = known(new Set([...themeTokens(categories), ...(genre.match(/[a-z\-']{4,}/g) || []).map((x) => `w:${x}`), `c:${genre}`]));
  const norm = Math.sqrt(sum(tokens.map((t) => A.theme[t][0] ** 2))) || 1;
  const effects = tokens.map((t) => [t, (A.theme[t][0] / norm) * A.theme[t][1]]);
  const people = (names, table) => sum([...new Set(names)].filter((n) => Object.hasOwn(table, n)).map((n) => table[n]));
  const raw = A.mean + sum(effects.map((e) => e[1])) + people(directors, A.director) + people(writers, A.writer);
  const labels = effects.filter(([t]) => t.startsWith("c:")).map(([t, v]) => [t.slice(2), v]);
  const top = (sign) => labels.filter(([, v]) => v * sign > 0.02).sort((x, y) => (y[1] - x[1]) * sign).slice(0, 3).map(([t]) => t);
  return { position: A.reference.filter((x) => x < raw).length / A.reference.length, raw, thin, labels_used: tokens.length, raised_by: top(1), lowered_by: top(-1) };
}

const third = (b) => (/high/.test(b) ? "high" : /low/.test(b) ? "low" : "middle");
const VERDICTS = {
  "high high": "Best bet: likely big and well liked",
  "high middle": "Likely big, average reception",
  "high low": "Event movie: likely big, reception risk",
  "middle high": "Solid opening, likely well liked",
  "middle middle": "Average on both",
  "middle low": "Average opening, reception risk",
  "low high": "Sleeper: may be well liked, limited opening",
  "low middle": "Limited opening, average reception",
  "low low": "High risk: weak commercial and audience case",
};
const verdict = (o, a) => (o && a ? VERDICTS[`${third(o)} ${third(a)}`] : "Insufficient signal: wait for more evidence");

module.exports = { MODEL, openingScore, audienceScore, verdict, band, shown, track };
