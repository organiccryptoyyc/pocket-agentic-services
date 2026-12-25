// /v1/code-trust (1.13.0): is this GitHub repository or npm package what it claims to be, and is it safe to look at
// further? Public registry facts only: nothing is downloaded, installed or run, and no source code is read.
//
// Same rules as preflight: each check is pass | warn | fail | unknown | not_available with method definitive |
// heuristic, and lib/preflight.js verdictOf() gives the verdict. No personal data is returned: npm maintainers'
// and publishers' names and e-mail addresses are never read out of the answer.
// This module has no network code of its own: the server passes in `get(url, kind)`.
"use strict";

const { ClientError } = require("./http");

const NPM = "https://registry.npmjs.org";
const NPM_DL = "https://api.npmjs.org/downloads/point/last-week";
const GH = "https://api.github.com";
const DAY = 86_400_000;
const NEW_DAYS = 30;
const NEW_VERSION_DAYS = 3;
const STALE_DAYS = 730;
const FEW_DOWNLOADS = 100;
const NAME_RE = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const INSTALL_HOOKS = ["preinstall", "install", "postinstall"];

const check = (id, result, method, summary, data) => ({ id, result, method, summary, ...(data ? { data } : {}) });
const unknown = (id, why) => check(id, "unknown", "definitive", why);
const daysSince = (iso, now) => { const t = Date.parse(iso || ""); return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / DAY)) : null; };
const days = (n) => `${n} day${n === 1 ? "" : "s"}`;
const num = (n) => n.toLocaleString("en-US");

// "owner/name", "github:owner/name", or any git/https/ssh form of a github.com URL. null when it is none of these.
function parseRepo(s) {
  if (typeof s !== "string") return null;
  const v = s.trim().replace(/^git\+/, "").replace(/[#?].*$/, "");
  const m = /^(?:github:)?([^/:\s@]+)\/([^/\s]+)$/.exec(v) || /^(?:(?:https?|git|ssh):\/\/)?(?:git@)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)(?:\/.*)?$/i.exec(v) || /^git@github\.com:([^/\s]+)\/([^/\s]+)$/i.exec(v);
  if (!m) return null;
  const owner = m[1];
  const name = m[2].replace(/\.git$/i, "");
  return OWNER_RE.test(owner) && REPO_RE.test(name) && name !== "." && name !== ".." ? `${owner}/${name}` : null;
}

function parseInput(body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const extra = Object.keys(b).filter((k) => !["repo", "package", "version"].includes(k));
  if (extra.length) throw new ClientError(422, "invalid_input", `unknown field(s): ${extra.join(", ").slice(0, 200)}; use repo, package, version`);
  const has = (f) => b[f] !== undefined && b[f] !== null;
  if (!has("repo") && !has("package")) throw new ClientError(422, "invalid_input", "give 'repo' (a GitHub \"owner/name\" or URL), 'package' (an npm package name), or both");
  let repo = null;
  if (has("repo")) {
    repo = parseRepo(b.repo);
    if (!repo) throw new ClientError(422, "invalid_input", "field 'repo' must be a GitHub repository, as \"owner/name\" or its github.com URL");
  }
  let pkg = null;
  let version = null;
  if (has("package")) {
    if (typeof b.package !== "string" || b.package.trim().length > 214 || !NAME_RE.test(b.package.trim())) throw new ClientError(422, "invalid_input", "field 'package' must be an npm package name, e.g. \"express\" or \"@types/node\"; put a version in 'version'");
    pkg = b.package.trim();
  }
  if (has("version")) {
    if (!pkg) throw new ClientError(422, "invalid_input", "'version' applies only with 'package'");
    if (typeof b.version !== "string" || b.version.length > 100 || !VERSION_RE.test(b.version.trim())) throw new ClientError(422, "invalid_input", "field 'version' must be one exact version, e.g. \"4.17.21\" (not a range or a tag)");
    version = b.version.trim();
  }
  return { repo, package: pkg, version };
}

// --- npm -------------------------------------------------------------------------

const npmPath = (name) => name.replace("/", "%2f");

// Only the facts the checks use. The full record can be tens of megabytes and names people; neither is kept.
function packageFacts(doc, asked) {
  const versions = doc.versions && typeof doc.versions === "object" ? doc.versions : {};
  const latest = (doc["dist-tags"] && doc["dist-tags"].latest) || null;
  const version = asked || latest;
  const v = version && Object.hasOwn(versions, version) ? versions[version] : null;
  const repository = v && v.repository !== undefined ? v.repository : doc.repository;
  const repoUrl = typeof repository === "string" ? repository : repository && repository.url;
  const time = doc.time || {};
  return {
    name: doc.name,
    latest,
    version,
    version_found: !!v,
    version_count: Object.keys(versions).length,
    created_at: time.created || null,
    unpublished: !!time.unpublished,
    version_published_at: (version && time[version]) || null,
    deprecated: v ? (typeof v.deprecated === "string" && v.deprecated ? v.deprecated.slice(0, 200) : !!v.deprecated) : false,
    install_scripts: v ? INSTALL_HOOKS.filter((h) => v.scripts && typeof v.scripts[h] === "string") : [],
    has_provenance: !!(v && v.dist && v.dist.attestations && v.dist.attestations.provenance),
    // npm replaces a package it removed for security with this placeholder.
    security_placeholder: /-security(\.\d+)?$/.test(String(version || "")) && /security holding package/i.test(String((v && v.description) || doc.description || "")),
    linked_repo: parseRepo(repoUrl),
  };
}

function packageChecks(f, downloads, now) {
  const at = `${f.name}@${f.version}`;
  const out = [];
  if (f.security_placeholder) return [check("package_exists", "fail", "definitive", `npm removed ${f.name} for security reasons and holds the name with an empty placeholder`, { name: f.name, version: f.version })];
  if (!f.version_found) {
    return [check("package_exists", "fail", "definitive", f.unpublished ? `${f.name} was unpublished from npm` : `${f.name} is on npm but has no version ${f.version || "published"}`, { name: f.name, version: f.version, latest: f.latest })];
  }
  out.push(check("package_exists", "pass", "definitive", `${at} is on npm`, { name: f.name, version: f.version, latest: f.latest, version_count: f.version_count }));
  out.push(f.deprecated ? check("package_deprecated", "warn", "definitive", `the publisher marked ${at} as deprecated`) : check("package_deprecated", "pass", "definitive", `${at} is not marked as deprecated`));
  const age = daysSince(f.created_at, now);
  const vAge = daysSince(f.version_published_at, now);
  const ages = { created_at: f.created_at, age_days: age, version_published_at: f.version_published_at, version_age_days: vAge };
  if (age === null) out.push(unknown("package_age", "npm gives no creation date for this package"));
  else if (age < NEW_DAYS) out.push(check("package_age", "warn", "heuristic", `the package was first published only ${days(age)} ago`, ages));
  else if (vAge !== null && vAge < NEW_VERSION_DAYS) out.push(check("package_age", "warn", "heuristic", `this version was published ${days(vAge)} ago; a hijacked release is usually found within days, so consider waiting`, ages));
  else out.push(check("package_age", "pass", "heuristic", `first published ${days(age)} ago${vAge === null ? "" : `, this version ${days(vAge)} ago`}`, ages));
  out.push(f.install_scripts.length
    ? check("package_install_scripts", "warn", "definitive", `installing ${at} runs its own code (${f.install_scripts.join(", ")}); many honest packages do this, so read the script or install with --ignore-scripts`, { scripts: f.install_scripts })
    : check("package_install_scripts", "pass", "definitive", `${at} declares no install scripts; the packages it depends on were not checked`));
  if (downloads.error) out.push(unknown("package_downloads", downloads.error));
  else if (downloads.count === null) out.push(check("package_downloads", "not_available", "heuristic", "npm has no download count for this package yet"));
  else out.push(check("package_downloads", downloads.count < FEW_DOWNLOADS ? "warn" : "pass", "heuristic", downloads.count < FEW_DOWNLOADS ? `only ${num(downloads.count)} downloads in the last week; check the name is the one you meant` : `${num(downloads.count)} downloads in the last week`, { downloads_last_week: downloads.count }));
  out.push(f.has_provenance
    ? check("package_provenance", "pass", "heuristic", "npm lists a build provenance statement for this version; this service did not verify its signature (npm audit signatures does)")
    : check("package_provenance", "not_available", "heuristic", "this version has no build provenance statement; many honest packages have none"));
  return out;
}

// GitHub's advisory database. `malware` and `reviewed` are separate lists.
function advisoryCheck(at, malware, reviewed) {
  const live = (l) => (Array.isArray(l) ? l : []).filter((a) => a && !a.withdrawn_at).map((a) => ({ id: a.ghsa_id, cve: a.cve_id || null, severity: a.severity || "unknown", url: a.html_url }));
  if (malware.error && reviewed.error) return unknown("package_advisories", malware.error);
  const bad = live(malware.list);
  if (bad.length) return check("package_advisories", "fail", "definitive", `${at} is reported as malware (${bad[0].id})`, { malware: true, advisories: bad.slice(0, 10) });
  // One of the two lists missing: what the other found still stands, but silence is not a pass.
  const all = live(reviewed.list);
  const order = { critical: 0, high: 1, medium: 2, low: 3 };
  all.sort((a, b) => (order[a.severity] ?? 4) - (order[b.severity] ?? 4));
  const serious = all.filter((a) => a.severity === "critical" || a.severity === "high").length;
  const data = { malware: malware.error ? null : false, advisories_total: all.length, advisories: all.slice(0, 10) };
  if (serious) return check("package_advisories", "warn", "definitive", `${at} has ${serious} known high or critical vulnerabilit${serious === 1 ? "y" : "ies"} (${all[0].id})`, data);
  if (malware.error || reviewed.error) return check("package_advisories", "unknown", "definitive", malware.error || reviewed.error, data);
  if (all.length) return check("package_advisories", "pass", "definitive", `${at} has ${all.length} known vulnerabilit${all.length === 1 ? "y" : "ies"}, none high or critical, and no malware report`, data);
  return check("package_advisories", "pass", "definitive", `no malware report or known vulnerability for ${at} in GitHub's advisory database; new problems take time to be reported`, data);
}

// --- GitHub ------------------------------------------------------------------------

function repoFacts(j) {
  return {
    full_name: j.full_name, archived: !!j.archived, disabled: !!j.disabled, fork: !!j.fork,
    parent: (j.parent && j.parent.full_name) || null,
    created_at: j.created_at || null, pushed_at: j.pushed_at || null,
    stars: Number.isFinite(j.stargazers_count) ? j.stargazers_count : null, forks: Number.isFinite(j.forks_count) ? j.forks_count : null,
    licence: (j.license && j.license.spdx_id && j.license.spdx_id !== "NOASSERTION" && j.license.spdx_id) || null,
    owner_type: (j.owner && j.owner.type) || null,
  };
}

function repoChecks(f, asked, now) {
  const out = [];
  const moved = f.full_name.toLowerCase() !== asked.toLowerCase();
  out.push(moved
    ? check("repo_exists", "warn", "definitive", `${asked} now redirects to ${f.full_name}; confirm that is the project you mean`, f)
    : check("repo_exists", "pass", "definitive", `${f.full_name} is a public GitHub repository`, f));
  if (f.disabled) out.push(check("repo_status", "fail", "definitive", "GitHub has disabled this repository"));
  else if (f.archived) out.push(check("repo_status", "warn", "definitive", "the owner archived this repository, so it gets no more fixes"));
  else if (f.fork) out.push(check("repo_status", "warn", "heuristic", `this is a fork${f.parent ? ` of ${f.parent}` : ""}, not the original; its code may differ`));
  else out.push(check("repo_status", "pass", "definitive", "active, and not a fork"));
  const age = daysSince(f.created_at, now);
  if (age === null) out.push(unknown("repo_age", "GitHub gives no creation date"));
  else out.push(check("repo_age", age < NEW_DAYS ? "warn" : "pass", "heuristic", `created ${days(age)} ago`, { age_days: age }));
  const idle = daysSince(f.pushed_at, now);
  if (idle === null) out.push(unknown("repo_activity", "GitHub gives no last-push date"));
  else out.push(check("repo_activity", idle > STALE_DAYS ? "warn" : "pass", "heuristic", `last push ${days(idle)} ago`, { days_since_push: idle }));
  return out;
}

const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

// Does the package point at this repository? The link is written by whoever published the package.
function linkCheck(facts, asked, repo) {
  const linked = facts.linked_repo;
  if (!linked) return check("package_repo_link", asked ? "warn" : "not_available", "heuristic", asked ? `${facts.name} does not name a GitHub repository, so nothing ties it to ${asked}` : `${facts.name} does not name a GitHub repository`);
  const data = { package_says: linked };
  if (asked && !same(linked, asked) && !(repo && same(linked, repo.full_name))) return check("package_repo_link", "warn", "definitive", `${facts.name} says it comes from ${linked}, not ${asked}`, data);
  return check("package_repo_link", "pass", "heuristic", `${facts.name} says it comes from ${linked}; the publisher writes this link, so on its own it is not proof`, data);
}

// --- run ----------------------------------------------------------------------------

// get(url, kind): resolves { status, body } for any HTTP status and throws on a network failure. kind: npm | downloads | github.
async function runCodeTrust(input, get, { now = () => Date.now() } = {}) {
  const t = now();
  const read = async (url, kind, who) => {
    let r;
    try {
      r = await get(url, kind);
    } catch {
      return { error: `${who} did not answer` };
    }
    if (r.status === 404) return { missing: true };
    if (r.status === 403 || r.status === 429) return { error: `${who} is limiting this service's requests just now; try again later` };
    if (r.status < 200 || r.status >= 300 || r.body === null || typeof r.body !== "object") return { error: `${who} gave an answer that could not be used (HTTP ${r.status})` };
    return { body: r.body };
  };
  const readRepo = (name) => read(`${GH}/repos/${name}`, "github", "GitHub");

  const askedRepo = input.repo ? readRepo(input.repo) : null;
  const checks = [];
  const sources = [];
  let pkg = null;

  if (input.package) {
    const r = await read(`${NPM}/${npmPath(input.package)}`, "npm", "npm");
    if (r.missing) checks.push(check("package_exists", "fail", "definitive", `npm has no package named ${input.package}`));
    else if (r.error) checks.push(unknown("package_exists", r.error));
    else {
      pkg = packageFacts(r.body, input.version);
      if (pkg.version_found && !pkg.security_placeholder) {
        const affects = encodeURIComponent(`${pkg.name}@${pkg.version}`);
        const adv = (type) => read(`${GH}/advisories?ecosystem=npm&type=${type}&affects=${affects}&per_page=100`, "github", "GitHub's advisory database").then((x) => (x.body ? { list: x.body } : { error: x.error || "GitHub's advisory database gave no answer" }));
        const [dl, malware, reviewed] = await Promise.all([
          read(`${NPM_DL}/${npmPath(pkg.name)}`, "downloads", "npm's download counts").then((x) => (x.error ? { error: x.error } : { count: x.body && Number.isFinite(x.body.downloads) ? x.body.downloads : null })),
          adv("malware"), adv("reviewed"),
        ]);
        checks.push(...packageChecks(pkg, dl, t), advisoryCheck(`${pkg.name}@${pkg.version}`, malware, reviewed));
        sources.push("npm", "downloads", "advisories");
      } else {
        checks.push(...packageChecks(pkg, { count: null }, t));
        sources.push("npm");
      }
    }
    if (r.missing) sources.push("npm");
  }

  // The repository asked about, or else the one the package names.
  const repoName = input.repo || (pkg && pkg.version_found ? pkg.linked_repo : null);
  let repo = null;
  if (repoName) {
    const r = await (askedRepo || readRepo(repoName));
    if (r.missing) {
      checks.push(input.repo
        ? check("repo_exists", "fail", "definitive", `GitHub has no public repository ${repoName} (it may be private, renamed or deleted)`)
        : check("repo_exists", "warn", "definitive", `the package names ${repoName}, but GitHub has no such public repository`));
      sources.push("github");
    } else if (r.error) checks.push(unknown("repo_exists", r.error));
    else {
      repo = repoFacts(r.body);
      checks.push(...repoChecks(repo, repoName, t));
      sources.push("github");
    }
  }
  if (pkg && pkg.version_found) checks.push(linkCheck(pkg, input.repo, repo));

  return {
    subject: { repo: repo ? repo.full_name : repoName, package: pkg ? pkg.name : input.package, version: pkg ? pkg.version : input.version, repo_from: repoName ? (input.repo ? "request" : "package") : null },
    checks,
    sources,
  };
}

module.exports = { parseInput, parseRepo, packageFacts, packageChecks, advisoryCheck, repoFacts, repoChecks, linkCheck, runCodeTrust, NPM, GH };
