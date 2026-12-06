// Plan Batch 2.1 (2026-12-06): procurement and awards. USAspending large actions, SAM.gov opportunities and
// CanadaBuys tenders and awards against the stub (the live check is ops/probe-batch21.sh).
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dbLib = require("../lib/db");
const catalogLib = require("../lib/catalog");
const { collectOnce } = require("../lib/collect");
const { makeFetch } = require("./stub-upstream");
const canadabuys = require("../lib/adapters/canadabuys");
const sam = require("../lib/adapters/sam");

const NOW = new Date("2026-10-04T06:00:00Z");
const catalog = catalogLib.load();

function open() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmic-b21-"));
  return { dir, db: dbLib.open({ dataDir: dir }) };
}
async function run(sources, env = {}, { db, dir } = open(), now = NOW) {
  const fetchImpl = makeFetch(catalog, { now });
  const summary = await collectOnce(db, catalog, { now, dataDir: dir, env, fetchImpl, sources });
  return { db, dir, summary, fetchImpl };
}
const obs = (db, id) => db.prepare("SELECT observation_time t, metric_value v FROM observations WHERE series_id = ? ORDER BY observation_time").all(id);
const events = (db, entity) => db.prepare("SELECT * FROM events WHERE entity_id = ? ORDER BY external_id").all(entity);

test("usaspending large actions: paged to the threshold, monthly count and value, one event per action", async () => {
  const { db, summary } = await run(["usaspending"]);
  for (const s of summary.sources) assert.equal(s.failed.length, 0, JSON.stringify(s.failed[0]));
  const count = obs(db, "usaspending:large_contract_actions_monthly");
  assert.ok(count.length >= 6);
  assert.ok(count.every((o) => o.v >= 120 && o.v < 160), "contract actions span two pages and stop below $25M");
  const value = obs(db, "usaspending:large_contract_value_monthly");
  assert.ok(value.every((o) => o.v > 120 * 25e6));
  const grants = obs(db, "usaspending:large_grant_actions_monthly");
  assert.ok(grants.length >= 4);
  assert.ok(grants[grants.length - 1].t <= "2026-07-01", "months after the last reported grant are left out, not zero");
  const ev = events(db, "us-procurement");
  assert.ok(ev.length > 100);
  assert.ok(ev.every((e) => /^https:\/\/www\.usaspending\.gov\/award\/(CONT|ASST)_AWD_/.test(e.source_url)));
  assert.ok(ev.some((e) => e.severity === "high") && ev.some((e) => e.event_type === "contract_modification") && ev.some((e) => e.event_type === "grant_award"));
});

test("sam: skipped without a key, one key spends at most the daily budget, award events from $25M, no contacts", async () => {
  const none = await run(["sam"]);
  const failed = none.summary.sources[0].failed;
  assert.ok(failed.length === 2 && failed.every((f) => f.kind === "missing_key"), JSON.stringify(failed));
  assert.equal(none.fetchImpl.calls.filter((c) => /api\.sam\.gov/.test(c.url || c)).length, 0, "no call without a key");

  const env = { SAM_API_KEY: "k", SAM_DAILY_CALLS: "7" };
  const first = await run(["sam"], env);
  assert.equal(first.summary.sources[0].failed.length, 0, JSON.stringify(first.summary.sources[0].failed));
  const calls = first.fetchImpl.calls.filter((c) => /api\.sam\.gov/.test(c.url));
  assert.equal(calls.length, 7, "the daily budget");
  const ev = events(first.db, "us-procurement");
  assert.deepEqual(ev.map((e) => e.external_id), ["sam:n0abc", "sam:n1abc", "sam:n3abc"], "$25M and up, and only notices with an award");
  const big = ev.find((e) => e.external_id === "sam:n1abc");
  assert.equal(big.severity, "high");
  assert.equal(big.event_type, "award_notice");
  assert.match(big.title, /^DEPT OF DEFENSE: award notice to AWARDEE 1, \$2\.40B/);
  assert.equal(big.source_url, "https://sam.gov/opp/n1abc/view");
  assert.doesNotMatch(JSON.stringify(ev), /Jane|jane\.officer|555-0100/, "points of contact are never stored");
  // 7 calls: 1 award search + 6 counts = the newest two months (3 types each).
  const sol = obs(first.db, "sam:solicitations_monthly");
  assert.deepEqual(sol.map((o) => o.t), ["2026-08-01", "2026-09-01"]);
  assert.ok(sol.every((o) => o.v >= 4300), "o and k summed");

  // Same day: nothing left to spend.
  const samCalls = (r) => r.fetchImpl.calls.filter((c) => /api\.sam\.gov/.test(c.url)).map((c) => new URL(c.url).searchParams);
  assert.equal(samCalls(await run(["sam"], { ...env, SAM_DAILY_CALLS: "7" }, first)).length, 0, "nothing left today");
  // Next day: September is read once more (final from 5 days after it ended), then July is backfilled. August is final.
  const next = samCalls(await run(["sam"], env, first, new Date("2026-10-05T06:00:00Z")));
  assert.equal(next.length, 7);
  assert.deepEqual(next.slice(1).map((q) => q.get("postedFrom")), ["09/01/2026", "09/01/2026", "09/01/2026", "07/01/2026", "07/01/2026", "07/01/2026"]);
  assert.equal(next[0].get("postedFrom"), "10/04/2026", "award notices since the last run");
  assert.deepEqual(obs(first.db, "sam:solicitations_monthly").map((o) => o.t), ["2026-07-01", "2026-08-01", "2026-09-01"]);
});

test("sam: dates go as MM/dd/yyyy", () => {
  assert.equal(sam.samDate("2026-09-01"), "09/01/2026");
});

test("canadabuys: fiscal-year files, tenders by notice, original awards by award month, CAD 10M events, no contacts", async () => {
  const { db, dir, summary } = await run(["canadabuys"]);
  assert.equal(summary.sources[0].failed.length, 0, JSON.stringify(summary.sources[0].failed));
  const tenders = obs(db, "canadabuys:tender_notices_monthly");
  assert.ok(tenders.length >= 20, `tender months: ${tenders.length}`);
  assert.equal(tenders[tenders.length - 1].t, "2026-09-01");
  assert.ok(tenders.every((o) => o.v >= 40 && o.v < 60), "every notice counted, whatever its amendment");
  const awards = obs(db, "canadabuys:award_notices_monthly");
  const value = obs(db, "canadabuys:award_value_monthly");
  assert.equal(awards.length, value.length);
  assert.ok(value.every((o) => o.v > 50e6 && o.v < 60e6), "CAD only, originals only (the CAD 12M amendment is not added)");
  const ev = events(db, "ca-procurement");
  assert.ok(ev.length >= 2);
  assert.ok(ev.every((e) => e.event_time >= "2025-08-30"), "inside the event window");
  assert.ok(ev.some((e) => e.event_type === "contract_award" && /CAD 50M/.test(e.title)));
  const mod = ev.find((e) => e.event_type === "contract_modification");
  assert.match(mod.title, /^Shared Services Canada: award amendment 001 to Supplier 1 Inc\., CAD 12M/);
  assert.equal(mod.source_url, "https://canadabuys.canada.ca/en/tender-opportunities/open-data", "no notice link: the open data page");
  assert.doesNotMatch(JSON.stringify(ev), /Pat Buyer|pat\.buyer|613-555/, "contacts are never stored");
  // Past fiscal years are final 90 days after they end and are not fetched again.
  const second = await run(["canadabuys"], {}, { db, dir }, new Date("2026-10-05T06:00:00Z"));
  const urls = second.fetchImpl.calls.map((c) => c.url).filter((u) => /canadabuys/.test(u));
  assert.equal(urls.length, 2, "tenders and awards of the current year only");
  assert.ok(urls.every((u) => /pub\/2026-2027-/.test(u)), urls.join(" "));
});

test("canadabuys: a header without a needed column is a schema change", () => {
  assert.throws(() => canadabuys.summariseTenders('"title-titre-eng","publicationDate-datePublication"\r\n"a","2026-01-01"\r\n'), /missing column\(s\) referenceNumber/);
  assert.equal(canadabuys.fyOf("2026-03-31"), 2025);
  assert.equal(canadabuys.fyOf("2026-04-01"), 2026);
});
