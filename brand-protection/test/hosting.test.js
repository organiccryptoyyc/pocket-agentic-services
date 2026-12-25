// brand-protection 0.3.0: hosting on reports and evidence. fetch is a fake; no network, no real token.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const hosting = require("../lib/hosting");
const { addHosting, evidenceHosting } = require("../lib/hosting-report");

const realFetch = global.fetch;
const NETS = { "1.1.1.1": ["AS13335", "Cloudflare, Inc."], "8.8.8.8": ["AS15169", "Google LLC"], "8.8.4.4": ["AS15169", "Google LLC"] };
let calls;
function fake({ delay = 0, fail = () => false } = {}) {
  calls = [];
  global.fetch = async (url) => {
    const ip = decodeURIComponent(url.split("/").pop());
    calls.push(ip);
    if (delay) await new Promise((r) => setTimeout(r, delay));
    if (fail(ip)) return { ok: false, status: 500, text: async () => "" };
    const [asn, as_name] = NETS[ip] || ["AS64500", "Test Net"];
    return { ok: true, status: 200, text: async () => JSON.stringify({ ip, asn, as_name, country_code: "US", country: "United States" }) };
  };
}
const ev = { a: { dns: { a: ["1.1.1.1"], aaaa: [] } }, b: { dns: { a: ["8.8.8.8"] } }, c: { dns: { a: ["8.8.4.4"] } }, none: { dns: { a: [] } }, priv: { dns: { a: ["10.0.0.5"] } } };
const doc = (...ids) => ({ findings: ids.map((id) => ({ domain: `${id}.example`, evidence_id: id, risk: 50, status: "live" })) });
const load = (id) => ev[id] || null;
test.beforeEach(() => { hosting._reset(); process.env.IPINFO_TOKEN = "test-token-not-real"; });
test.after(() => { global.fetch = realFetch; delete process.env.IPINFO_TOKEN; });

test("lib/hosting.js is an unchanged copy of agent-trust's", () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8").replace(/\r\n/g, "\n");
  assert.equal(read("../lib/hosting.js"), read("../../agent-trust/lib/hosting.js"));
});

test("without a token the findings are untouched and nothing is called", async () => {
  delete process.env.IPINFO_TOKEN;
  fake();
  const d = doc("a");
  const out = await addHosting(d, load);
  assert.equal(out.hosting.status, "not_configured");
  assert.deepEqual(out.findings, d.findings);
  assert.equal(calls.length, 0);
});

test("each finding gets its network, and networks group them; risk is unchanged", async () => {
  fake();
  const out = await addHosting(doc("a", "b", "c", "none", "priv", "missing"), load);
  assert.equal(out.hosting.status, "ok");
  assert.equal(out.hosting.looked_up, 3);
  assert.deepEqual(out.hosting.networks[0], { asn: "AS15169", network: "Google LLC", behind_cdn: false, lookalikes: 2, domains: ["b.example", "c.example"] });
  assert.equal(out.findings[0].hosting.behind_cdn, true);
  assert.deepEqual(out.findings.slice(3).map((f) => f.hosting), [null, null, null]);
  assert.ok(out.findings.every((f) => f.risk === 50));
  assert.ok(!calls.includes("10.0.0.5"), "a private address is never sent out");
  assert.match(out.hosting.source.attribution, /IPinfo/);
});

test("some failures are partial, all failures unavailable, gone findings skipped", async () => {
  fake({ fail: (ip) => ip === "1.1.1.1" });
  const part = await addHosting(doc("a", "b"), load);
  assert.deepEqual([part.hosting.status, part.hosting.failed], ["partial", 1]);
  assert.equal((await addHosting(doc("a"), load)).hosting.status, "unavailable");
  const gone = doc("b");
  gone.findings[0].status = "no_longer_seen";
  assert.equal((await addHosting(gone, load)).hosting.status, "no_address");
});

test("200 findings stay inside the deadline when IPinfo is slow", async () => {
  fake({ delay: 100 });
  const ids = Array.from({ length: 200 }, (_, i) => `n${i}`);
  const t = Date.now();
  const out = await addHosting(doc(...ids), (id) => ({ dns: { a: [`20.0.0.${id.slice(1)}`] } }), { deadlineMs: 250 });
  assert.ok(Date.now() - t < 1500, `took ${Date.now() - t} ms`);
  assert.equal(out.hosting.status, "partial");
  assert.equal(out.hosting.looked_up + out.hosting.failed, 200);
});

test("one evidence record", async () => {
  fake();
  assert.equal((await evidenceHosting(ev.b)).network, "Google LLC");
  assert.equal((await evidenceHosting(ev.priv)).status, "no_address");
});
