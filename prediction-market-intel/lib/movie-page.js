// Reads the facts Movie Pulse needs out of a film's English Wikipedia page (wikitext). Pure functions, no network.
// The rules match the ones the model in movie-model.json was trained and tested with, so change them together.
"use strict";

function clean(w) {
  return w
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<ref[^>]*\/>/g, "")
    .replace(/<ref[\s\S]*?<\/ref>/g, "")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&minus;", "−")
    .replaceAll("{{minus}}", "−")
    .replaceAll("\u00a0", " ");
}

// One infobox field, up to the next field or the end of the infobox.
function field(w, name) {
  const m = new RegExp(`\\|\\s*${name}\\s*=([\\s\\S]*?)(?=\\n\\s*\\|\\s*[a-z_ ]+=|\\n\\}\\})`, "i").exec(w);
  return m ? m[1] : "";
}

const links = (s) => [...s.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1].split("|")[0].trim());
const plain = (s) => s.replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, "$1").replace(/'{2,}/g, "");
const uniq = (list) => [...new Set(list)];

// The first dollar amount; a range gives its middle.
function money(s) {
  const t = s.replace(/\{\{(?:nowrap|US\$|USD)\|?/g, "$");
  const m = /\$\s*\$?([\d,.]+)(?:\s*[–-]\s*\$?([\d,.]+))?\s*(million|billion)?/.exec(t);
  if (!m) return null;
  const nums = [m[1], m[2]].filter(Boolean).map((x) => Number(x.replaceAll(",", "").replace(/\.$/, "")));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  return (nums.reduce((a, b) => a + b, 0) / nums.length) * ({ million: 1e6, billion: 1e9 }[m[3]] || 1);
}

// The United States release date when the page names one, else the last date listed.
function releaseDate(w) {
  const m = /\{\{\s*film ?date([^{}]*(?:\{\{[^{}]*\}\}[^{}]*)*)\}\}/i.exec(w);
  if (!m) return null;
  const a = m[1].replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, "$1").split("|").slice(1).map((x) => x.trim()).filter((x) => !/^\w+\s*=/.test(x));
  const out = [];
  for (let i = 0; i < a.length; ) {
    if (/^20\d\d$/.test(a[i]) && /^\d+$/.test(a[i + 1] || "") && /^\d+$/.test(a[i + 2] || "")) {
      const iso = `${a[i]}-${a[i + 1].padStart(2, "0")}-${a[i + 2].padStart(2, "0")}`;
      const place = a[i + 3] !== undefined && !/^20\d\d$/.test(a[i + 3]) ? a[i + 3] : "";
      const t = Date.parse(`${iso}T00:00:00Z`);
      if (Number.isFinite(t) && new Date(t).toISOString().startsWith(iso)) out.push({ iso, place });
      i += 3;
    } else i += 1;
  }
  const us = out.filter((d) => /United States|North America|U\.S|USA/.test(d.place));
  const pick = us.length ? us[us.length - 1] : out[out.length - 1];
  return pick ? pick.iso : null;
}

// The text between the infobox and the first heading, without templates.
function lead(w) {
  const s = w.split(/\n==[^=]/)[0];
  let out = "";
  let depth = 0;
  for (let i = 0; i < s.length; ) {
    if (s.startsWith("{{", i)) { depth += 1; i += 2; continue; }
    if (s.startsWith("}}", i) && depth) { depth -= 1; i += 2; continue; }
    if (!depth) out += s[i];
    i += 1;
  }
  return out.trim();
}

const NTH = "(?:second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|\\d+(?:st|nd|rd|th)|latest|final|next)";
const SERIES = new RegExp(`\\b(?:sequel|follow-up|successor) to\\b|\\b${NTH} (?:\\w+ ){0,3}(?:film|installment|instalment|entry|feature|chapter)\\b[^.]{0,60}?\\b(?:series|franchise|film series|universe|trilogy)\\b`, "i");

const bare = (t) => t.replace(/\s*\([^)]*\)$/, "").toLowerCase();
// "X 4" follows "X 3", and "X 2" follows "X".
function numberedPredecessor(title, release, films) {
  const m = /^(.+?) (\d{1,2})(?=$|:)/.exec(bare(title));
  if (!m || Number(m[2]) < 2 || Number(m[2]) > 20) return null;
  const n = Number(m[2]) - 1;
  const wanted = n === 1 ? [`${m[1]} 1`, m[1]] : [`${m[1]} ${n}`];
  const hits = Object.keys(films).filter((t) => t !== title && films[t][0] < release && wanted.includes(bare(t)));
  return hits.sort((a, b) => (films[a][0] < films[b][0] ? 1 : -1))[0] || null;
}

// Is this a later film in a series, and which earlier film (known to the model) came before it?
// films: { title: [date, gross, grade, cast] }
function franchise(w, title, release, films) {
  const year = Number(release.slice(0, 4));
  const intro = lead(w).split("\n\n").slice(0, 2).join(" ");
  const cats = [...w.matchAll(/\[\[:?Category:([^\]|]+)/g)].map((m) => m[1]).join(" ").toLowerCase();
  const series = SERIES.test(plain(intro)) || cats.includes("sequel films");
  if (!series) return { series, previous: null };
  const numbered = numberedPredecessor(title, release, films);
  if (numbered) return { series, previous: numbered };
  const known = [];
  for (const s of intro.split(/(?<=[a-z\d)\]'])\.\s+(?=[A-Z'[])/)) {
    if (!SERIES.test(plain(s)) && !/sequel|following|installment|instalment|series/.test(s)) continue;
    for (const t of links(s)) if (Object.hasOwn(films, t) && Number(films[t][0].slice(0, 4)) <= year) known.push(t);
  }
  let previous = null;
  for (const t of known) if (!previous || films[t][0] > films[previous][0]) previous = t;
  return { series, previous };
}

// Every name in the cast field, linked or not, in billing order.
function castList(w) {
  const out = [];
  for (const part of field(w, "starring").split(/\n\s*\*|<br\s*\/?>|\{\{(?:plainlist|ubl|unbulleted list)\s*\|?|\n/i)) {
    const x = part.replace(/<[^>]+>|\}\}|\{\{[^|{}]*\|?/g, "").replace(/^[ *|\n,]+|[ *|\n,]+$/g, "");
    if (!x) continue;
    const l = links(x);
    const name = l.length ? l[0] : plain(x).trim();
    if (name.length > 3 && name.length < 45 && !out.includes(name)) out.push(name);
  }
  return out;
}

function names(s) {
  const l = links(s);
  if (l.length) return l;
  return s.replace(/\{\{[^|{}]*\||\}\}|<[^>]+>|\[\[|\]\]/g, "\n").split("\n").map((x) => x.replace(/^[ *|]+|[ *|]+$/g, "")).filter((x) => x.length > 3 && x.length < 40);
}

// "psychological thriller" out of "X is an upcoming American psychological thriller film".
function genreWording(w) {
  const m = /\bis (?:an?|the) ([\s\S]{0,160}?)\bfilm\b/.exec(plain(lead(w)).slice(0, 600));
  return m ? m[1].toLowerCase().replace(/\b(upcoming|\d{4}|american|british|canadian|english-language|and|the)\b/g, "").trim() : "";
}

// Labels that could only be added after release (awards, takings) or say nothing about the film are dropped.
const NOT_A_THEME = /award|nominat|winn|razzie|raspberry|preserved|controvers|box office|bomb|articles|pages|template|wikidata|short desc|\d{4} films|\d{4}s .*films|use (mdy|dmy)|censored|postponed|impact of/;
const FORMAT_LABEL = /covid|suspended|imax|4dx|screenx|dolby|d-box|shot at|using motion/;
function categories(w) {
  const c = [...w.matchAll(/\[\[:?Category:([^\]|]+)/g)].map((m) => m[1].trim().toLowerCase());
  return uniq(c.filter((x) => !NOT_A_THEME.test(x) && !/ by | directed |shot in|set in |upcoming/.test(x)).map((x) => x.replace(/^\d{4}s? /, ""))).sort();
}

// "c:" = a whole label, "w:" = a word inside one.
function themeTokens(cats) {
  const out = new Set();
  for (const raw of cats) {
    if (FORMAT_LABEL.test(raw)) continue;
    const c = raw.replace(/\b(english-language|american|british|canadian|films?)\b/g, "").replace(/\s+/g, " ").trim();
    if (!c) continue;
    out.add(`c:${c}`);
    for (const x of c.match(/[a-z\-']{4,}/g) || []) out.add(`w:${x}`);
  }
  return out;
}

const isFilmPage = (w) => /\{\{\s*Infobox film\b/i.test(w);

// Pages linked from the introduction, premise and cast that could be a source book, character or event.
function topicLinks(w, title) {
  const skip = new Set([title, ...castList(w), ...links(["starring", "director", "writer", "producer", "studio", "distributor", "music", "screenplay"].map((k) => field(w, k)).join(" "))]);
  const sections = [...w.matchAll(/==\s*(?:Premise|Plot|Cast[^=]*|Voice cast)\s*==([\s\S]*?)(?=\n==[^=]|$(?![\s\S]))/g)].map((m) => m[1]).join(" ");
  return uniq(links(lead(w) + sections).map((x) => x.split("#")[0])).filter((x) => x && !skip.has(x) && !x.slice(0, 6).includes(":")).slice(0, 40);
}

function parseFilm(title, raw, films) {
  const w = clean(raw);
  const release = releaseDate(w);
  const cats = categories(w);
  return {
    title, release,
    cast: castList(w),
    directors: links(field(w, "director")),
    writers: uniq([...names(field(w, "writer")), ...names(field(w, "screenplay"))]),
    budget: money(field(w, "budget")),
    genre: genreWording(w),
    categories: cats,
    ...franchise(w, title, release || "9999-12-31", films),
    topics: topicLinks(w, title),
  };
}

module.exports = { parseFilm, isFilmPage, themeTokens, clean, releaseDate };
