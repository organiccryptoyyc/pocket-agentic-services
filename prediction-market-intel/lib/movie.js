// POST /v1/movie-pulse: will this film open big, will audiences like it, and who or what is driving the attention?
// Live sources: English Wikipedia (the film's page), Wikimedia pageviews, and Polymarket's Gamma API. The scores are
// computed in lib/movie-score.js from a model trained offline (lib/movie-model.json).
"use strict";

const { fetchJSON, cached, UpstreamError } = require("./net");
const { ClientError } = require("./http");
const { GAMMA_BASE, safeJsonArray } = require("./polymarket");
const { parseFilm, isFilmPage, clean, releaseDate } = require("./movie-page");
const S = require("./movie-score");
const C = require("./verified-core");

const ROUTE = "/v1/movie-pulse";
const WIKI_API = "https://en.wikipedia.org/w/api.php";
const PAGEVIEWS = "https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user";
// Wikimedia asks every client to name itself; the other packages here use the same form.
const USER_AGENT = process.env.MOVIE_USER_AGENT || "prediction-market-intel/1.3 (+https://github.com/organiccryptoyyc/pocket-agentic-services)";
const DAY = 86_400_000;
const PAGE_TTL_MS = 60 * 60_000;
const VIEWS_TTL_MS = 6 * 60 * 60_000; // the counts are daily
const MAX_CACHED = 400;
// Worst case: two page lookups (10 s) and the batch of views (13 s), inside the 30 s relay limit.
const WIKI_WAIT_MS = 5000;
const FACTS_WAIT_MS = 8000;
const MARKET_TTL_MS = 180_000;
const MAX_LEAD_DAYS = 90; // further out, attention says too little about the opening
const RISING = 1.2;
const DRIVER_MIN_VIEWS = 5000;

const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const day = (s) => Date.parse(`${s}T00:00:00Z`);
const sum = (a) => a.reduce((x, y) => x + y, 0);
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const wikiUrl = (title) => `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replaceAll(" ", "_"))}`;

// Bounded cache for this route: callers choose the titles, so it must not grow without limit. Callers asking for the
// same thing at once share one lookup, and an old value is served (marked stale) when a refresh fails.
const store = new Map();
async function remember(key, ttlMs, load) {
  const hit = store.get(key);
  if (hit && hit.value !== undefined && Date.now() - hit.at < ttlMs) return { value: hit.value, ageMs: Date.now() - hit.at, stale: false };
  if (hit?.loading) return hit.loading;
  const entry = hit || {};
  entry.loading = load().then(
    (value) => { entry.value = value; entry.at = Date.now(); return { value, ageMs: 0, stale: false }; },
    (e) => { if (entry.value !== undefined) return { value: entry.value, ageMs: Date.now() - entry.at, stale: true }; store.delete(key); throw e; },
  ).finally(() => { entry.loading = null; });
  store.delete(key);
  store.set(key, entry);
  if (store.size > MAX_CACHED) store.delete(store.keys().next().value);
  return entry.loading;
}

// Wikimedia allows a named client 200 requests a minute (2026-12) and says how long to wait after a 429. Until then
// nothing more is asked: what is missing is reported as a gap.
let coolUntil = 0;
const LIMITED = "Wikimedia is limiting requests; try again in a minute";
async function wikimedia(url) {
  if (Date.now() < coolUntil) throw new UpstreamError(LIMITED);
  let res;
  let text;
  try {
    res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(WIKI_WAIT_MS) });
    text = await res.text();
  } catch {
    throw new UpstreamError("Wikimedia did not answer");
  }
  if (res.status === 429 || res.status === 503) {
    const wait = Number(res.headers?.get("retry-after")) || 5;
    coolUntil = Date.now() + Math.min(wait, 300) * 1000;
    throw new UpstreamError(LIMITED);
  }
  try {
    return { ok: res.ok, status: res.status, body: JSON.parse(text) };
  } catch {
    throw new UpstreamError(`Wikimedia sent an unreadable answer (HTTP ${res.status})`);
  }
}

async function wiki(params) {
  const res = await wikimedia(`${WIKI_API}?${new URLSearchParams({ action: "query", format: "json", formatversion: "2", redirects: "1", ...params })}`);
  if (!res.ok || res.body.error) throw new UpstreamError(`Wikipedia lookup failed: HTTP ${res.status}`);
  return res.body;
}
const wikiQuery = async (params) => (await wiki(params)).query || {};

const CONTENT = { prop: "revisions", rvprop: "content|timestamp", rvslots: "main" };
const filmPages = (q) => (q.pages || []).map((p) => ({ title: p.title, at: p.revisions?.[0]?.timestamp || null, raw: p.revisions?.[0]?.slots?.main?.content || "" })).filter((p) => isFilmPage(p.raw));

// Exact page names first, then a search. Only pages with a film infobox count, so a game or a book is never scored.
async function findFilm(title, year, nowMs) {
  const base = title.replace(/\s*\([^)]*\)\s*$/, "").trim();
  const y = year || new Date(nowMs).getUTCFullYear();
  const tries = [...new Set([title, `${base} (film)`, ...(year ? [`${base} (${year} film)`] : [`${base} (${y} film)`, `${base} (${y + 1} film)`])])];
  let found = filmPages(await wikiQuery({ ...CONTENT, titles: tries.join("|") }));
  const yearOf = (p) => Number((releaseDate(clean(p.raw)) || "0").slice(0, 4));
  if (year) found = found.filter((p) => yearOf(p) === year);
  if (!found.length) {
    const q = await wikiQuery({ ...CONTENT, generator: "search", gsrsearch: `intitle:"${base.replaceAll('"', "")}" film`, gsrlimit: "6" });
    found = filmPages(q).filter((p) => !year || yearOf(p) === year);
  }
  if (!found.length) return null;
  // The soonest film still to come; failing that, the most recent one.
  const rel = (p) => { const d = releaseDate(clean(p.raw)); return d ? day(d) : NaN; };
  const today = day(iso(nowMs));
  const order = (p) => { const r = rel(p); return Number.isNaN(r) ? Infinity : r >= today ? r - today : 1e13 + today - r; };
  found.sort((a, b) => order(a) - order(b));
  const exact = found.find((p) => p.title.toLowerCase() === title.toLowerCase());
  const pick = /\)$/.test(title) && exact ? exact : found[0];
  return { ...pick, alternatives: found.filter((p) => p !== pick).map((p) => ({ title: p.title, release_date: releaseDate(clean(p.raw)) })) };
}

// Short description and daily views (last 60 days) of up to 50 pages, in one request when Wikipedia sends it all at once.
async function pageFacts(titles) {
  const out = new Map();
  const alias = new Map();
  let more = {};
  const started = Date.now();
  for (let i = 0; i < 4 && more; i++) {
    if (Date.now() - started > FACTS_WAIT_MS) throw new UpstreamError("Wikimedia answered too slowly");
    const body = await wiki({ prop: "description|pageviews", pvipdays: "60", titles: titles.join("|"), ...more });
    for (const r of [...(body.query?.normalized || []), ...(body.query?.redirects || [])]) alias.set(r.from, r.to);
    for (const p of body.query?.pages || []) {
      const old = out.get(p.title) || {};
      out.set(p.title, { title: p.title, description: p.description ?? old.description ?? null, views: p.pageviews ?? old.views ?? null });
    }
    more = body.continue || null;
  }
  const resolve = (t) => { for (let i = 0; i < 3 && alias.has(t); i++) t = alias.get(t); return t; };
  return Object.fromEntries(titles.map((t) => [t, out.get(resolve(t)) || null]));
}
// The 29 days up to endIso, days without a count left out.
function window29(views, endIso) {
  const start = iso(day(endIso) - 28 * DAY);
  return Object.keys(views || {}).filter((d) => d >= start && d <= endIso && views[d] !== null).sort().map((d) => ({ day: d, views: views[d] }));
}
// For a film released too long ago for the 60 days above.
async function olderViews(title, endIso) {
  const start = iso(day(endIso) - 28 * DAY).replaceAll("-", "");
  const res = await wikimedia(`${PAGEVIEWS}/${encodeURIComponent(title.replaceAll(" ", "_"))}/daily/${start}/${endIso.replaceAll("-", "")}`);
  if (res.status === 404) return [];
  if (!res.ok) throw new UpstreamError(`Wikimedia pageviews lookup failed: HTTP ${res.status}`);
  return (res.body.items || []).map((i) => ({ day: `${i.timestamp.slice(0, 4)}-${i.timestamp.slice(4, 6)}-${i.timestamp.slice(6, 8)}`, views: i.views }));
}

// Last 7 days against the days before. "Rising" needs both the total and the typical day to be up, so one spike is not enough.
function trend(items) {
  const v = items.map((i) => i.views);
  if (v.length < 14) return null;
  const now = v.slice(-7);
  const before = v.slice(0, -7);
  const growth = sum(now) / 7 / (sum(before) / before.length || 1);
  const typical = median(now) / (median(before) || 1);
  return { views_7d: sum(now), change_pct: Math.round((growth - 1) * 100), label: growth >= RISING && typical >= RISING ? "rising" : growth <= 1 / RISING && typical <= 1 / RISING ? "cooling" : "stable" };
}

const TOPIC = /\b(novel|book|character|series|franchise|comic|legend|mytholog\w+|folklore|holiday|observance|event|video game|toy|play|musical|award|scandal|war|disaster|phenomenon)s?\b/i;
const NOT_TOPIC = /magazine|newspaper|company|studio|network|technique|process|theat(?:er|re)|website|service|actor|actress|director|producer|writer|author|born|format|term|type of|city|town|village|union/i;
const isTopic = (f) => f && !/^(List|Lists|Outline) of /.test(f.title) && f.description && f.views && TOPIC.test(f.description) && !NOT_TOPIC.test(f.description.split(/ by /i)[0]) && !/\bfilm\b(?! series)/i.test(f.description);

// Open Polymarket events about this film: its name in quotes in the event title, or one of the listed outcomes.
const flat = (s) => String(s || "").toLowerCase().replace(/[“”"]/g, '"').replace(/[‘’]/g, "'").trim();
async function openFilmEvents() {
  return cached("polymarket:film-events", MARKET_TTL_MS, async () => {
    const pages = await Promise.all(["box-office", "movies"].flatMap((tag) => [0, 50, 100].map((offset) =>
      fetchJSON(`${GAMMA_BASE}/events?tag_slug=${tag}&closed=false&limit=50&offset=${offset}`, undefined, 12_000).then((r) => (Array.isArray(r.body) ? r.body : null)).catch(() => null))));
    if (pages.every((p) => p === null)) throw new UpstreamError("Polymarket did not answer");
    return [...new Map(pages.flatMap((p) => p || []).map((e) => [String(e.id), e])).values()];
  });
}
function matchMarkets(events, title) {
  const name = flat(title.replace(/\s*\([^)]*\)\s*$/, ""));
  const out = [];
  for (const e of events) {
    const t = flat(e.title);
    const markets = (e.markets || []).filter((m) => !m.closed);
    const named = t.includes(`"${name}"`) || t.includes(`'${name}'`);
    const own = markets.filter((m) => flat(m.groupItemTitle) === name);
    if (!named && !own.length) continue;
    const listed = (named ? markets : own).map((m) => ({ outcome: m.groupItemTitle || m.question || null, price: Number(safeJsonArray(m.outcomePrices)[0]) })).filter((m) => Number.isFinite(m.price));
    out.push({
      question: e.title, url: e.slug ? `https://polymarket.com/event/${e.slug}` : null,
      kind: named && /opening week/i.test(e.title) && !/\b(2nd|3rd|\d+th)\b/i.test(e.title) ? "opening_weekend" : "other",
      settles: e.endDate || null, volume_usd: Math.round(Number(e.volume) || 0), outcomes: listed.slice(0, 12),
    });
  }
  return out.sort((a, b) => (b.kind === "opening_weekend") - (a.kind === "opening_weekend") || b.volume_usd - a.volume_usd).slice(0, 3);
}

function readInput(body) {
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  if (!title || title.length > 150 || /[|#<>[\]{}\n]/.test(title)) throw new ClientError(400, "invalid_input", "title must be a film name of 1 to 150 characters");
  let year = null;
  if (body.year !== undefined && body.year !== null && body.year !== "") {
    year = Number(body.year);
    if (!Number.isInteger(year) || year < 2016 || year > 2100) throw new ClientError(400, "invalid_input", "year must be a whole number from 2016 on");
  }
  return { title, year };
}

async function handleMoviePulse(body, version, polymarketSource, nowMs = Date.now()) {
  const { title, year } = readInput(body);
  // Only the parsed facts are kept, not the page text.
  const page = await remember(`film:${title.toLowerCase()}:${year || ""}`, PAGE_TTL_MS, async () => {
    const p = await findFilm(title, year, nowMs);
    return p && { at: p.at, alternatives: p.alternatives, film: parseFilm(p.title, p.raw, S.MODEL.films) };
  });
  if (!page.value) throw new ClientError(400, "film_not_found", `no film page found for ${JSON.stringify(title)}${year ? ` released in ${year}` : ""}`);
  const film = page.value.film;
  if (!film.release) throw new ClientError(400, "no_release_date", `${film.title} has no full release date yet, so it cannot be compared with past films`);

  const gaps = [];
  const miss = (field, impact) => (e) => { gaps.push(C.gap(field, String(e.message).slice(0, 160), impact, "ask again later")); return null; };
  const today = day(iso(nowMs));
  const daysToRelease = Math.round((day(film.release) - today) / DAY);
  // Scores were tested on data up to a week before release, so a released film is scored as it stood then.
  const now = iso(today - DAY);
  const scoreEnd = iso(Math.min(day(now), day(film.release) - 7 * DAY));

  const people = [...new Set([...film.cast.slice(0, 3), ...film.directors.slice(0, 1)])];
  const watched = [...new Set([film.title, ...people, ...film.topics])].slice(0, 50);
  const old = day(scoreEnd) < today - 28 * DAY;
  const [facts, older, events] = await Promise.all([
    remember(`facts:${watched.join("|")}:${now}`, VIEWS_TTL_MS, () => pageFacts(watched)).catch(miss("attention", old ? "no attention drivers" : "no Opening Score and no attention drivers")),
    old ? remember(`views:${film.title}:${scoreEnd}`, VIEWS_TTL_MS, () => olderViews(film.title, scoreEnd)).catch(miss("opening.attention", "no Opening Score")) : null,
    openFilmEvents().catch(miss("polymarket", "market odds not checked")),
  ]);
  const fact = (t) => facts?.value[t] || null;
  const filmViews = old ? older?.value : facts && window29(fact(film.title)?.views, scoreEnd);
  const seenTopics = new Set();
  const topics = film.topics.map(fact).filter((f) => isTopic(f) && !seenTopics.has(f.title) && seenTopics.add(f.title)).slice(0, 8).map((f) => ({ ...f, series: /franchise|film series/i.test(f.description) }));
  const trends = new Map([...people.map((p) => [p, fact(p)]), ...topics.map((t) => [t.title, t])].map(([t, f]) => [t, f ? trend(window29(f.views, now)) : null]));

  // --- scores
  const known = Object.hasOwn(S.MODEL.films, film.title);
  const hindsight = daysToRelease < 0 ? [known ? "already released and part of the reference data, so this is not a prediction" : "already released, so the film's page may hold facts learned since"] : [];
  const views = (filmViews || []).map((v) => v.views);
  const lead = views.length ? Math.round((day(film.release) - day(filmViews[filmViews.length - 1].day)) / DAY) : null;
  let opening = { status: "insufficient_data", score: null, band: null, confidence: null, reason: null };
  if (views.length < 7) opening.reason = filmViews ? "the film's page has less than a week of views" : "page views are not available right now";
  else if (lead > MAX_LEAD_DAYS) opening.reason = `more than ${MAX_LEAD_DAYS} days before release`;
  else {
    const o = S.openingScore({ views, lead, budget: film.budget, series: film.series, previous: film.previous });
    const quietSeries = film.series && o.attention < 0.25;
    const why = [...hindsight];
    if (lead > 14) why.push("more than two weeks before release");
    if (film.series && !film.previous) why.push("no earlier film of the series is in the reference data");
    if (quietSeries) why.push("a series film with little attention; these opened anywhere from very low to above average");
    const confidence = why.length ? "low" : film.budget ? "high" : "medium";
    if (!film.budget) why.push("no public budget");
    const b = S.band(o.position);
    opening = {
      status: "ok", score: S.shown(o.position), band: b, confidence, confidence_reasons: why,
      signals: { attention_vs_past_films_pct: Math.round(o.attention * 100), film_views_7d: sum(views.slice(-7)), budget_usd: film.budget, budget_vs_past_films_pct: o.budget === null ? null : Math.round(o.budget * 100), series: film.series, previous_film: film.previous, data_ends_days_before_release: lead },
      track_record: S.track("opening", b),
    };
  }
  const a = S.audienceScore(film);
  let audience = { status: "insufficient_data", score: null, band: null, confidence: null, reason: "the film's page has no usable theme labels yet" };
  if (a.labels_used) {
    const b = S.band(a.position);
    audience = {
      status: "ok", score: S.shown(a.position), band: b, confidence: a.thin || hindsight.length ? "low" : "medium", confidence_reasons: [...hindsight, ...(a.thin ? ["fewer than six usable theme labels"] : []), "an estimate from themes and past grades; no audience has been polled"],
      signals: { raised_by: a.raised_by, lowered_by: a.lowered_by, labels_used: a.labels_used },
      track_record: S.track("audience", b),
    };
  }

  // --- drivers
  const item = (name, type, extra = {}) => ({ name, type, url: wikiUrl(name), ...(trends.get(name) || {}), ...extra });
  const seriesTopic = topics.find((t) => t.series);
  const franchise = film.previous ? { name: film.previous, type: "previous_film", url: wikiUrl(film.previous) } : film.series && seriesTopic ? item(seriesTopic.title, "series") : null;
  const seen = people.filter((p) => trends.get(p));
  const rising = seen.filter((p) => trends.get(p).label === "rising" && trends.get(p).views_7d >= DRIVER_MIN_VIEWS).sort((x, y) => trends.get(y).change_pct - trends.get(x).change_pct);
  const most = [...seen].sort((x, y) => trends.get(y).views_7d - trends.get(x).views_7d);
  const castDriver = rising[0] || most[0] || null;
  const talk = topics.filter((t) => t.title !== franchise?.name && trends.get(t.title)?.label === "rising").sort((x, y) => trends.get(y.title).views_7d - trends.get(x.title).views_7d)[0];
  const role = (p) => (film.cast.includes(p) ? "cast" : "director");

  const credits = (name) => Object.entries(S.MODEL.films).filter(([t, f]) => t !== film.title && f[3].includes(name) && f[0] < film.release).sort((x, y) => (x[1][0] < y[1][0] ? 1 : -1)).slice(0, 2).map(([t, f]) => ({ title: t, release_date: f[0], audience_grade: f[2] }));
  const markets = events ? matchMarkets(events.value, film.title) : [];
  const fetchedAt = new Date(nowMs).toISOString();
  const out = {
    service: "prediction-market-intel",
    source: polymarketSource,
    sources: [
      { name: "English Wikipedia", url: wikiUrl(film.title), license: "CC BY-SA 4.0" },
      { name: "Wikimedia pageviews", url: "https://doc.wikimedia.org/generated-data-platform/aqs/analytics-api/", license: "CC0 1.0" },
      { name: "Polymarket", url: "https://polymarket.com" },
    ],
    fetched_at: fetchedAt,
    film: { title: film.title, url: wikiUrl(film.title), release_date: film.release, days_to_release: daysToRelease, released: daysToRelease < 0, in_reference_data: known, genre: film.genre || null, directors: film.directors, other_matches: page.value.alternatives },
    verdict: S.verdict(opening.band, audience.band),
    opening, audience,
    polymarket: {
      status: !events ? "not_checked" : markets.length ? "found" : "no_market",
      // A day before release the favourite was right 56% of the time (chance 22%); a week before, 28% (chance 20%).
      // Through the opening weekend itself they stay the best guide, while the market is open.
      use: markets.some((m) => m.kind === "opening_weekend") && daysToRelease >= -3 && daysToRelease <= 2 ? "lead_signal" : "context_only",
      markets,
    },
    drivers: {
      franchise,
      cast: castDriver ? item(castDriver, role(castDriver)) : null,
      conversation: talk ? item(talk.title, "topic", { description: talk.description }) : null,
    },
    cast: people.map((p) => ({ name: p, role: role(p), attention: trends.get(p) || null, recent_films: credits(p) })),
    note: "Scores place the film among past wide releases (50 = middle), are capped at 5 and 95, and are estimates, not a box-office or rating forecast. track_record shows how past films in the same band turned out. attention counts English Wikipedia page views only. recent_films lists only films in the reference data.",
    model: S.MODEL.version,
  };
  const ok = opening.status === "ok" && audience.status === "ok";
  out.verified = C.build({
    service: "prediction-market-intel", version, route: ROUTE, nowMs, as_of: fetchedAt,
    method: { id: S.MODEL.version, version },
    subject: { kind: "topic", id: C.id("topic", "wikipedia", film.title), name: film.title, identifiers: { release_date: film.release }, links: [] },
    assessment: C.assessment({ status: ok ? "provisional" : "insufficient_data", native_status: ok ? "scored" : "insufficient_signal", label: out.verdict }),
    evidence: [
      C.evidence({ source_ref: `wikipedia:${film.title}`, title: `${film.title} (English Wikipedia)`, publisher: "Wikipedia contributors", url: wikiUrl(film.title), retrieved_at: new Date(nowMs - page.ageMs).toISOString(), observation_time: page.value.at, source_tier: 3, rights_status: "permitted_for_derived_output" }),
      ...(views.length ? [C.evidence({ source_ref: `wikimedia:pageviews:${film.title}`, title: "Daily page views of the film's page", publisher: "Wikimedia Foundation", url: "https://wikimedia.org/api/rest_v1/", retrieved_at: fetchedAt, observation_time: filmViews[filmViews.length - 1].day, source_tier: 1, rights_status: "permitted_for_derived_output" })] : []),
      ...(events ? [C.evidence({ source_ref: "polymarket:gamma:events", title: "Polymarket Gamma API, open film events", publisher: "Polymarket", url: `${GAMMA_BASE}/events`, retrieved_at: new Date(nowMs - events.ageMs).toISOString(), observation_time: new Date(nowMs - events.ageMs).toISOString(), source_tier: 1, rights_status: "permitted_for_derived_output" })] : []),
    ],
    gaps,
    freshness: { max_age_seconds: VIEWS_TTL_MS / 1000, stale: !!(page.stale || facts?.stale || older?.stale || events?.stale) },
    coverage: { scope: "One film: its Wikipedia page, page views of the film and its main people and topics, and open Polymarket film events.", sources_unavailable: new Set(gaps.map((g) => (g.field === "polymarket" ? "polymarket" : "wikimedia"))).size },
    limitations: [
      "Both scores are statistical estimates from past films, not forecasts of takings or ratings.",
      "Tested on wide releases only; small or streaming-first releases may be scored too high.",
      "Outcome prices are the market's own prices, not probabilities this service vouches for.",
    ],
  });
  return out;
}

module.exports = { handleMoviePulse, matchMarkets, trend, ROUTE };
