// agent-trust 1.13.0: the IPinfo lookup. fetch is a fake; no network, no real token.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const hosting = require("../lib/hosting");
const { withVerified } = require("../lib/verified");

const realFetch = global.fetch;
const TOKEN = "test-token-not-real";
const GOOGLE = { ip: "8.8.8.8", asn: "AS15169", as_name: "Google LLC", as_domain: "google.com", country_code: "US", country: "United States", continent_code: "NA", continent: "North America" };
let calls;
function fake(status, body, delay = 0) {
  calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, init });
    if (delay) await new Promise((r) => setTimeout(r, delay));
    if (body instanceof Error) throw body;
    return { ok: status >= 200 && status < 300, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) };
  };
}
test.beforeEach(() => { hosting._reset(); process.env.IPINFO_TOKEN = TOKEN; });
test.after(() => { global.fetch = realFetch; delete process.env.IPINFO_TOKEN; });

test("without a token nothing is called and the answer says so", async () => {
  delete process.env.IPINFO_TOKEN;
  fake(200, GOOGLE);
  assert.equal((await hosting.hostingOf(["8.8.8.8"])).status, "not_configured");
  assert.equal(calls.length, 0);
});

test("network, country and credit; the token is only ever in the header", async () => {
  fake(200, GOOGLE);
  const h = await hosting.hostingOf(["8.8.8.8"]);
  assert.equal(h.status, "ok");
  assert.deepEqual([h.asn, h.network, h.country_code, h.behind_cdn], ["AS15169", "Google LLC", "US", false]);
  assert.match(h.source.attribution, /powered by IPinfo/);
  assert.equal(calls[0].url, "https://api.ipinfo.io/lite/8.8.8.8");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.ok(!JSON.stringify(h).includes(TOKEN));
});

test("a CDN address is named as one", async () => {
  fake(200, { ...GOOGLE, asn: "AS13335", as_name: "Cloudflare, Inc." });
  const h = await hosting.hostingOf(["1.1.1.1"]);
  assert.equal(h.behind_cdn, true);
  assert.match(h.note, /own server is not visible/);
});

test("answers are cached, and callers at the same moment share one lookup", async () => {
  fake(200, GOOGLE, 20);
  await Promise.all(Array.from({ length: 30 }, () => hosting.hostingOf(["8.8.8.8"])));
  await hosting.hostingOf(["8.8.8.8"]);
  assert.equal(calls.length, 1);
});

test("failures are unavailable, never thrown, and never show the token", async () => {
  for (const [s, b, why] of [[403, {}, /refused/], [429, {}, /HTTP 429/], [200, "<html>", /could not be read/], [200, {}, /no record/], [200, new Error(`boom ${TOKEN}`), /could not be reached/]]) {
    hosting._reset();
    fake(s, b);
    const h = await hosting.hostingOf(["8.8.8.8"]);
    assert.equal(h.status, "unavailable");
    assert.match(h.reason, why);
    assert.ok(!JSON.stringify(h).includes(TOKEN));
  }
});

test("no address, and IPv4 is preferred", async () => {
  fake(200, GOOGLE);
  assert.equal((await hosting.hostingOf([])).status, "no_address");
  await hosting.hostingOf(["2001:4860:4860::8888", "8.8.8.8"]);
  assert.ok(calls[0].url.endsWith("/8.8.8.8"));
});

test("the evidence list credits IPinfo only when it answered", async () => {
  fake(200, GOOGLE);
  const base = { domain: "example.com", trust_score: 80, reasons: [], registration: { registered: true }, cache: { stale: false, age_ms: 0 } };
  const ok = withVerified("/v1/domain-trust", { ...base, hosting: await hosting.hostingOf(["8.8.8.8"]) }, "1.13.0").verified;
  assert.ok(ok.evidence.some((e) => e.source_ref === "ipinfo:8.8.8.8" && /CC BY-SA/.test(e.publisher)));
  const off = withVerified("/v1/domain-trust", { ...base, hosting: { status: "not_configured" } }, "1.13.0").verified;
  assert.ok(!off.evidence.some((e) => e.source_ref.startsWith("ipinfo:")));
});
