// agent-trust 1.13.0: /v1/code-trust. npm and GitHub are fakes shaped like live answers of 2026-12-25.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const code = require("../lib/code");
const { verdictOf, reasonsOf } = require("../lib/preflight");
const { withVerified } = require("../lib/verified");

const NOW = Date.parse("2026-12-25T12:00:00Z");
const ago = (d) => new Date(NOW - d * 86_400_000).toISOString();
const PRIVATE = "someone@private.example";

function npmDoc(over = {}, v = {}) {
  return {
    name: "good-lib", "dist-tags": { latest: "2.0.0" }, maintainers: [{ name: "someone", email: PRIVATE }],
    time: { created: ago(900), "1.0.0": ago(900), "2.0.0": ago(60) },
    versions: { "1.0.0": {}, "2.0.0": { repository: { type: "git", url: "git+https://github.com/acme/good-lib.git" }, scripts: { test: "x" }, _npmUser: { email: PRIVATE }, dist: { attestations: { provenance: { predicateType: "https://slsa.dev/provenance/v1" } } }, ...v } },
    ...over,
  };
}
const ghRepo = (over = {}) => ({ full_name: "acme/good-lib", archived: false, disabled: false, fork: false, created_at: ago(1000), pushed_at: ago(5), stargazers_count: 4000, forks_count: 100, license: { spdx_id: "MIT" }, owner: { type: "Organization", login: "acme" }, ...over });
const adv = (severity, over = {}) => ({ ghsa_id: "GHSA-aaaa-bbbb-cccc", cve_id: null, severity, html_url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc", withdrawn_at: null, ...over });

async function run(body, { npm = npmDoc(), repo = ghRepo(), downloads = { downloads: 50000 }, malware = [], reviewed = [], status = {} } = {}) {
  const urls = [];
  const get = async (url, kind) => {
    urls.push(url);
    const which = kind === "github" ? (url.includes("type=malware") ? "malware" : url.includes("/advisories") ? "reviewed" : "repo") : kind;
    if (status[which] === "down") throw new Error("network");
    if (status[which]) return { status: status[which], body: { message: "x" } };
    return { status: 200, body: { npm, downloads, malware, reviewed, repo }[which] };
  };
  const out = await code.runCodeTrust(code.parseInput(body), get, { now: () => NOW });
  return { out, urls, verdict: verdictOf(out.checks), by: Object.fromEntries(out.checks.map((c) => [c.id, c])) };
}

test("a healthy package and its repository pass, with no personal data", async () => {
  const { out, verdict, by } = await run({ package: "good-lib" });
  assert.equal(verdict, "pass", JSON.stringify(out.checks.filter((c) => c.result !== "pass")));
  assert.deepEqual(out.subject, { repo: "acme/good-lib", package: "good-lib", version: "2.0.0", repo_from: "package" });
  assert.equal(by.package_downloads.data.downloads_last_week, 50000);
  assert.ok(!JSON.stringify(out).includes(PRIVATE) && !JSON.stringify(out).includes("someone"));
});

test("malware fails; a withdrawn report does not count", async () => {
  const bad = await run({ package: "good-lib" }, { malware: [adv("critical")] });
  assert.equal(bad.verdict, "fail");
  assert.equal(bad.by.package_advisories.data.malware, true);
  assert.equal((await run({ package: "good-lib" }, { malware: [adv("critical", { withdrawn_at: ago(1) })] })).verdict, "pass");
});

test("a malware report leads the reasons and the headline, ahead of warnings", async () => {
  // Shaped like awan-baileys@1.0.0 on 2026-12-25: a new repository warns as well.
  const { out, verdict } = await run({ package: "good-lib" }, { malware: [adv("critical")], repo: ghRepo({ created_at: ago(0), archived: true }) });
  const reasons = reasonsOf(out.checks);
  assert.ok(reasons.length >= 2, reasons.join("; "));
  assert.match(reasons[0], /^package_advisories: fail - .*malware/);
  assert.ok(reasons.slice(1).every((r) => / warn - /.test(r)), reasons.join("; "));
  const v = withVerified("/v1/code-trust", { ...out, verdict, reasons, cache: { stale: false, age_ms: 0 } }, "1.13.1", NOW).verified;
  assert.match(v.findings.find((f) => f.finding_id === "headline").statement, /: fail; package_advisories: fail - .*malware/);
  assert.deepEqual(reasonsOf([{ id: "a", result: "unknown", summary: "s" }, { id: "b", result: "warn", summary: "s" }, { id: "c", result: "pass", summary: "s" }, { id: "d", result: "not_available", summary: "s" }, { id: "e", result: "fail", summary: "s" }]).map((r) => r[0]), ["e", "b", "a"]);
});

test("high vulnerabilities warn, medium ones are listed and pass", async () => {
  const hi = await run({ package: "good-lib" }, { reviewed: [adv("medium"), adv("high", { ghsa_id: "GHSA-high" })] });
  assert.equal(hi.by.package_advisories.result, "warn");
  assert.equal(hi.by.package_advisories.data.advisories[0].id, "GHSA-high");
  const med = await run({ package: "good-lib" }, { reviewed: [adv("medium")] });
  assert.equal(med.by.package_advisories.result, "pass");
  assert.equal(med.by.package_advisories.data.advisories_total, 1);
});

test("an unanswered advisory list is unknown, never a pass", async () => {
  for (const status of [{ malware: 403 }, { reviewed: "down" }, { malware: 429, reviewed: 429 }]) {
    const r = await run({ package: "good-lib" }, { status });
    assert.equal(r.by.package_advisories.result, "unknown", JSON.stringify(status));
    assert.equal(r.verdict, "unknown");
  }
  assert.equal((await run({ package: "good-lib" }, { status: { reviewed: 500 }, malware: [adv("critical")] })).verdict, "fail");
  assert.equal((await run({ package: "good-lib" }, { status: { malware: 500 }, reviewed: [adv("high")] })).by.package_advisories.result, "warn");
});

test("missing, unpublished and removed packages fail", async () => {
  assert.equal((await run({ package: "nope" }, { status: { npm: 404 } })).verdict, "fail");
  assert.equal((await run({ package: "good-lib", version: "9.9.9" })).verdict, "fail");
  assert.match((await run({ package: "good-lib" }, { npm: { name: "good-lib", time: { created: ago(9), unpublished: {} } } })).by.package_exists.summary, /unpublished/);
  const held = await run({ package: "evil" }, { npm: { name: "evil", "dist-tags": { latest: "0.0.1-security" }, description: "security holding package", versions: { "0.0.1-security": { description: "security holding package" } }, time: {} } });
  assert.equal(held.verdict, "fail");
  assert.match(held.by.package_exists.summary, /security reasons/);
});

test("new package, new version, install script, few downloads and deprecation each warn", async () => {
  const w = async (o, id) => { const r = await run({ package: "good-lib" }, o); assert.equal(r.by[id].result, "warn", id); assert.equal(r.verdict, "warn"); };
  await w({ npm: npmDoc({ time: { created: ago(3), "2.0.0": ago(3) } }) }, "package_age");
  await w({ npm: npmDoc({ time: { created: ago(900), "2.0.0": ago(1) } }) }, "package_age");
  await w({ npm: npmDoc({}, { scripts: { postinstall: "node x.js" } }) }, "package_install_scripts");
  await w({ downloads: { downloads: 12 } }, "package_downloads");
  await w({ npm: npmDoc({}, { deprecated: "use other" }) }, "package_deprecated");
});

test("the repository link: a mismatch warns, a missing repository warns, no link is not a pass for a named repo", async () => {
  const other = await run({ package: "good-lib", repo: "acme/other" }, { repo: ghRepo({ full_name: "acme/other" }) });
  assert.equal(other.by.package_repo_link.result, "warn");
  assert.equal((await run({ package: "good-lib", repo: "ACME/Good-Lib" })).by.package_repo_link.result, "pass");
  assert.equal((await run({ package: "good-lib" }, { status: { repo: 404 } })).by.repo_exists.result, "warn");
  assert.equal((await run({ package: "good-lib", repo: "acme/good-lib" }, { npm: npmDoc({}, { repository: undefined }) })).by.package_repo_link.result, "warn");
});

test("repository alone: missing fails; archived, fork, new, stale and moved warn; disabled fails", async () => {
  const r = (over, status) => run({ repo: "acme/good-lib" }, { repo: ghRepo(over), status });
  assert.equal((await r({})).verdict, "pass");
  assert.equal((await r({}, { repo: 404 })).verdict, "fail");
  assert.equal((await r({ disabled: true })).verdict, "fail");
  for (const [over, id] of [[{ archived: true }, "repo_status"], [{ fork: true, parent: { full_name: "a/b" } }, "repo_status"], [{ created_at: ago(2) }, "repo_age"], [{ pushed_at: ago(1000) }, "repo_activity"], [{ full_name: "new/home" }, "repo_exists"]]) assert.equal((await r(over)).by[id].result, "warn", id);
  assert.equal((await r({}, { repo: 403 })).verdict, "unknown");
});

test("repository names are read from every common form, and nothing else", () => {
  for (const s of ["acme/x", "github:acme/x", "https://github.com/acme/x", "git+https://github.com/acme/x.git", "git@github.com:acme/x.git", "git+ssh://git@github.com/acme/x.git", "https://github.com/acme/x/tree/main/pkg#readme", "github.com/acme/x"]) assert.equal(code.parseRepo(s), "acme/x", s);
  for (const s of ["https://gitlab.com/a/b", "https://github.com.evil.example/a/b", "https://evil.example/github.com/a/b", "acme", "acme/..", "a b/c", "", null, "../x/y"]) assert.equal(code.parseRepo(s), null, String(s));
});

test("bad input is refused", () => {
  for (const b of [{}, null, [], { repo: "x" }, { package: "a b" }, { package: "../../etc" }, { version: "1.0.0", repo: "a/b" }, { package: "x", version: "^1.0.0" }, { package: "x", version: "latest" }, { pakage: "x" }, { package: 5 }]) assert.throws(() => code.parseInput(b), (e) => e.status === 422, JSON.stringify(b));
  assert.deepEqual(code.parseInput({ package: "@types/node", version: "20.0.0" }), { repo: null, package: "@types/node", version: "20.0.0" });
});

test("scoped names are encoded and only npm and GitHub are contacted", async () => {
  const { urls } = await run({ package: "@acme/good-lib" }, { npm: npmDoc({ name: "@acme/good-lib" }) });
  assert.ok(urls.includes("https://registry.npmjs.org/@acme%2fgood-lib"));
  for (const u of urls) assert.ok(["registry.npmjs.org", "api.npmjs.org", "api.github.com"].includes(new URL(u).hostname), u);
});

test("a package named after a gateway error word reads back the same but never shows the word in the bytes", () => {
  const { sendJson } = require("../lib/http");
  const obj = { a: "p-timeout", b: "Timeout", c: "\\timeout \timeout", d: "Bad Gateway", e: "plain" };
  let sent;
  sendJson({ writeHead() {}, end: (p) => { sent = p.toString("utf8"); } }, 200, obj);
  assert.doesNotMatch(sent, /timeout|bad gateway/i);
  assert.deepEqual(JSON.parse(sent), obj);
});

test("the verified block fits the shared schema", async () => {
  const dir = path.join(__dirname, "..", "..", "docs", "envelope");
  const { validate } = await import(pathToFileURL(path.join(dir, "validate.mjs")).href);
  const schema = JSON.parse(fs.readFileSync(path.join(dir, "pocket-agentic-envelope-v3.schema.json"), "utf8"));
  for (const [body, o] of [[{ package: "good-lib" }, {}], [{ repo: "acme/good-lib" }, { repo: ghRepo({ archived: true }) }], [{ package: "nope" }, { status: { npm: 404 } }], [{ package: "good-lib" }, { status: { malware: 403 } }], [{ package: "good-lib" }, { malware: [adv("critical")] }]]) {
    const { out, verdict } = await run(body, o);
    const v = withVerified("/v1/code-trust", { ...out, verdict, reasons: out.checks.filter((c) => c.result !== "pass").map((c) => c.summary), cache: { stale: false, age_ms: 0 } }, "1.13.0", NOW).verified;
    assert.deepEqual(validate(schema, v), [], JSON.stringify(body));
    assert.equal(v.assessment.decision, verdict);
    const refs = new Set(v.evidence.map((e) => e.source_ref));
    if (verdict !== "unknown") for (const f of v.findings) for (const r of f.evidence_refs) assert.ok(refs.has(r), `${f.finding_id} cites ${r}`);
  }
});
