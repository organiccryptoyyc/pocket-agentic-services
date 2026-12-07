// In-process smoke test: boots server.js against the network stub (preload
// this via `node -r ./test/stub-network.js test/smoke.js`) on an ephemeral
// port and asserts the core invariants: correct routing, deterministic
// scoring bounds, the SSRF guard, and 4xx-never-5xx error shaping.
"use strict";
const assert = require("assert");
const http = require("http");

process.env.PORT = "0";
process.env.TRADE_GOV_SUBSCRIPTION_KEY = process.env.TRADE_GOV_SUBSCRIPTION_KEY || "smoke-test-key";
process.env.BP_LOOKUP_URL = "http://bp-lookup.test:8091";
process.env.PMIC_HUB_URL = "http://pmic-hub.test:8080";
process.env.PMIC_API_TOKEN = "smoke-hub-token";
process.env.PREFLIGHT_BUDGET_MS = "3000";

const originalListen = http.Server.prototype.listen;
let boundPort = null;
http.Server.prototype.listen = function (port, host, cb) {
  const result = originalListen.call(this, 0, host, () => {
    boundPort = this.address().port;
    if (cb) cb();
  });
  return result;
};

require("../server.js");

function req(path, body) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? JSON.stringify(body) : undefined;
    const r = http.request(
      { host: "localhost", port: boundPort, path, method: "POST", headers: { "Content-Type": "application/json" } },
      (res) => {
        let chunks = "";
        res.on("data", (c) => (chunks += c));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(chunks) }));
      }
    );
    r.on("error", reject);
    r.end(data);
  });
}

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    if (boundPort) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("server did not start");
}

async function main() {
  await waitForServer();

  const dt = await req("/v1/domain-trust", { domain: "example.com" });
  assert.strictEqual(dt.status, 200);
  assert.ok(dt.body.trust_score >= 0 && dt.body.trust_score <= 100, "trust_score must be 0-100");

  const bv = await req("/v1/brand-verify", { domain: "example.com", brand_name: "Example Corp" });
  assert.strictEqual(bv.status, 200);
  assert.strictEqual(bv.body.brand_name_match, true);

  const sc = await req("/v1/sanctions-check", { address: "sanctioned-test-entity" });
  assert.strictEqual(sc.status, 200);
  assert.strictEqual(sc.body.sanctioned, true);

  // 1.5.0: a domain that does not resolve is an answer, not an outage.
  const gone = await req("/v1/domain-trust", { domain: "doesnotexist-agent-trust-test.example" });
  assert.strictEqual(gone.status, 200, JSON.stringify(gone.body));
  assert.strictEqual(gone.body.resolves, false);
  assert.strictEqual(gone.body.registration.registered, false);
  assert.strictEqual(gone.body.trust_score, 0);
  assert.match(gone.body.reasons[0], /no address records/);
  assert.ok(Array.isArray(gone.body.checked) && gone.body.checked.length === 3, "says what it checked");
  assert.strictEqual(dt.body.resolves, true);
  const goneSeller = await req("/v1/seller-trust", { url: "https://doesnotexist-agent-trust-test.example/v1/x" });
  assert.strictEqual(goneSeller.status, 422);
  assert.strictEqual(goneSeller.body.error.code, "domain_not_resolvable");
  assert.match(goneSeller.body.error.message, /not an outage/);

  // 1.6.0: a TLD whose registry runs no RDAP (.co) is unknown, never "not registered" or a fail.
  const co = await req("/v1/domain-trust", { domain: "theblock.co" });
  assert.strictEqual(co.status, 200, JSON.stringify(co.body));
  assert.strictEqual(co.body.registration.registered, null);
  assert.strictEqual(co.body.registration.rdap_available, false);
  assert.strictEqual(co.body.trust_score, null, "no score when the registry can't be read");
  assert.match(co.body.reasons.join(" "), /\.co registry publishes no RDAP/);
  const coSeller = await req("/v1/seller-trust", { url: "https://theblock.co/" });
  assert.strictEqual(coSeller.status, 200, JSON.stringify(coSeller.body));
  assert.strictEqual(coSeller.body.score_basis, "certificate_only");
  assert.strictEqual(coSeller.body.seller_trust_score, coSeller.body.certificate_trust.score);
  assert.notStrictEqual(coSeller.body.recommendation, "high_risk", "a valid certificate on an unreadable registry is not high risk");
  const coPf = await req("/v1/preflight", { url: "https://theblock.co/", domain: "theblock.co" });
  assert.strictEqual(coPf.status, 200, JSON.stringify(coPf.body));
  const coChecks = Object.fromEntries(coPf.body.checks.map((c) => [c.id, c]));
  assert.strictEqual(coChecks.domain_registration.result, "unknown");
  // The stub's certificate is organization-validated (80/100): trusted with or without age points, so it stays a pass.
  assert.strictEqual(coChecks.seller_trust.result, "pass");
  const { sellerCheck } = require("../lib/preflight");
  const dv = (s, rec) => sellerCheck({ seller_trust_score: s, recommendation: rec, score_basis: "certificate_only" }).result;
  assert.strictEqual(dv(55, "proceed_with_caution"), "unknown", "55 could be 75 with the unreadable age points: unknown");
  assert.strictEqual(dv(25, "high_risk"), "unknown", "25 could be 45: unknown");
  assert.strictEqual(dv(15, "high_risk"), "fail", "15 stays under 40 even with all age points");
  assert.strictEqual(sellerCheck({ seller_trust_score: 55, recommendation: "proceed_with_caution" }).result, "warn", "full data keeps warn");
  assert.strictEqual(coPf.body.verdict, "unknown", "unknown never counts as a pass, and is not a fail");
  // A covered TLD that RDAP doesn't know is still "not registered".
  assert.strictEqual(gone.body.registration.registered, false);

  const badDomain = await req("/v1/domain-trust", { domain: "not a domain" });
  assert.strictEqual(badDomain.status, 422);
  assert.ok(badDomain.status < 500, "must never be a 5xx");

  const badChain = await req("/v1/reputation", { chain: "dogecoin", address: "x" });
  assert.strictEqual(badChain.status, 422);

  const ethRep = await req("/v1/reputation", { chain: "eth", address: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045" });
  assert.strictEqual(ethRep.status, 200);
  assert.strictEqual(ethRep.body.coverage, "full");
  assert.strictEqual(ethRep.body.is_verified, true);

  const eoa = await req("/v1/reputation", { chain: "base", address: "0x1" + "a".repeat(39) });
  assert.strictEqual(eoa.status, 200);
  assert.strictEqual(eoa.body.coverage, "basic");
  assert.strictEqual(eoa.body.outgoing_transactions_count, 70);
  assert.strictEqual(eoa.body.is_contract, false);
  assert.strictEqual(eoa.body.is_verified, null);
  assert.strictEqual(eoa.body.coin_balance_wei, "1000000000000000000");
  assert.ok(eoa.body.reputation_score > 0 && eoa.body.reputation_score <= 60);
  assert.strictEqual(eoa.body.score_max_possible, 60);
  assert.strictEqual(eoa.body.ens_name, "alice.eth", "forward-confirmed ENS name");
  assert.ok(eoa.body.reasons.some((x) => x.includes("alice.eth") && x.includes("+10")));

  const delegated = await req("/v1/reputation", { chain: "arbitrum", address: "0x2" + "b".repeat(39) });
  assert.strictEqual(delegated.status, 200);
  assert.strictEqual(delegated.body.is_delegated, true);
  assert.strictEqual(delegated.body.is_contract, false);
  assert.strictEqual(delegated.body.delegate_address, "0x5a7fc11397e9a8ad41bf10bf13f22b0a63f96f6d");

  const contract = await req("/v1/reputation", { chain: "polygon", address: "0x3" + "c".repeat(39) });
  assert.strictEqual(contract.status, 200);
  assert.strictEqual(contract.body.is_contract, true);
  assert.strictEqual(contract.body.is_delegated, false);
  assert.strictEqual(contract.body.is_verified, true, "Sourcify exact_match");
  assert.ok(contract.body.reasons.some((x) => x.includes("Sourcify") && x.includes("+15")));
  assert.strictEqual(contract.body.ens_name, null);

  const empty = await req("/v1/reputation", { chain: "base", address: "0x0" + "d".repeat(39) });
  assert.strictEqual(empty.status, 404);

  const rpcDown = await req("/v1/reputation", { chain: "base", address: "0x4" + "e".repeat(39) });
  assert.ok(rpcDown.status >= 400 && rpcDown.status < 500, "RPC failure must be a 4xx, never a 5xx");

  const ethFallback = await req("/v1/reputation", { chain: "eth", address: "0x5" + "f".repeat(39) });
  assert.strictEqual(ethFallback.status, 200);
  assert.strictEqual(ethFallback.body.coverage, "basic");
  assert.strictEqual(ethFallback.body.outgoing_transactions_count, 70);
  assert.ok(ethFallback.body.reasons.some((x) => x.includes("did not answer")));

  const badAddr = await req("/v1/reputation", { chain: "base", address: "0x123" });
  assert.strictEqual(badAddr.status, 422);

  // 1.4.0: /v1/preflight, every check on one counterparty, one verdict.
  const sdn = require("../lib/sdn");
  await sdn.ensure(2000);
  assert.strictEqual(sdn.lookup("0x252a8bd2319d8a555b872990601221b3a2053bce").matches[0].name, "Test Wallet Holder", "EVM addresses match case-insensitively");
  assert.strictEqual(sdn.lookup("bc1qtestlistedaddress0000000000000000000").matches[0].currency, "XBT");
  assert.strictEqual(sdn.lookup("0x252a8bd2319d8a555b872990601221b3a2053bcf").matches.length, 0);

  const pfClean = await req("/v1/preflight", { url: "https://example.com/pay", name: "Example Corp" });
  assert.strictEqual(pfClean.status, 200);
  assert.strictEqual(pfClean.body.verdict, "pass", JSON.stringify(pfClean.body.reasons));
  const byId = (r) => Object.fromEntries(r.body.checks.map((x) => [x.id, x]));
  let c = byId(pfClean);
  assert.deepStrictEqual(Object.keys(c).sort(), ["brand_impersonation", "dns_posture", "domain_registration", "sanctions_name", "seller_trust", "tls_certificate"]);
  assert.strictEqual(c.brand_impersonation.result, "not_available", "a domain outside the watch list is not covered, so it is left out");
  assert.strictEqual(c.domain_registration.result, "pass");
  assert.strictEqual(c.tls_certificate.method, "definitive");
  assert.ok(c.tls_certificate.evidence_hash.length === 64 && c.tls_certificate.changed_at);
  assert.ok(pfClean.body.evidence_hash.length === 64);

  const pfFake = await req("/v1/preflight", { domain: "uniswap-claim.org" });
  assert.strictEqual(pfFake.body.verdict, "warn", "a heuristic fail is a warn, never a definitive fail");
  c = byId(pfFake);
  assert.strictEqual(c.brand_impersonation.result, "fail");
  assert.strictEqual(c.brand_impersonation.data.brand_id, "uniswap.org");
  assert.ok(pfFake.body.reasons[0].startsWith("brand_impersonation: fail"));
  assert.strictEqual(byId(await req("/v1/preflight", { domain: "uniswap.org" })).brand_impersonation.result, "pass");
  assert.strictEqual(byId(await req("/v1/preflight", { domain: "uniswap-help.org" })).brand_impersonation.result, "warn");
  const pfBpDown = await req("/v1/preflight", { domain: "bp-down.example" });
  assert.strictEqual(byId(pfBpDown).brand_impersonation.result, "unknown");
  assert.strictEqual(pfBpDown.body.verdict, "unknown", "unknown never counts as a pass");

  const pfListed = await req("/v1/preflight", { address: "0x252a8bd2319d8a555b872990601221b3a2053bce", chain: "base" });
  assert.strictEqual(pfListed.status, 200);
  assert.strictEqual(pfListed.body.verdict, "fail");
  c = byId(pfListed);
  assert.strictEqual(c.sanctions_address.result, "fail");
  assert.strictEqual(c.sanctions_address.method, "definitive");
  assert.strictEqual(c.sanctions_address.data.publish_date, "2026-11-13");
  const pfWallet = await req("/v1/preflight", { address: "0x1" + "a".repeat(39), chain: "base" });
  c = byId(pfWallet);
  assert.strictEqual(c.sanctions_address.result, "pass");
  assert.ok(c.sanctions_address.summary.includes("no wallet clustering"));
  assert.strictEqual(c.address_reputation.result, "pass");
  assert.strictEqual(pfWallet.body.subject.chain, "base");
  const pfBtc = await req("/v1/preflight", { address: "bc1qtestlistedaddress0000000000000000000" });
  assert.strictEqual(byId(pfBtc).sanctions_address.result, "fail");
  assert.strictEqual(byId(pfBtc).address_reputation.result, "not_available");
  const pfNoActivity = await req("/v1/preflight", { address: "0x0" + "d".repeat(39), chain: "base" });
  assert.strictEqual(byId(pfNoActivity).address_reputation.result, "warn");

  const pfName = await req("/v1/preflight", { name: "Sanctioned-Test-Entity" });
  assert.strictEqual(pfName.body.verdict, "fail");
  assert.strictEqual(byId(pfName).sanctions_name.result, "fail");
  const pfNear = await req("/v1/preflight", { name: "sanctioned-test-entity holdings" });
  assert.strictEqual(byId(pfNear).sanctions_name.result, "warn", "a similar name is a warn for review, not a fail");

  // A subdomain: RDAP describes the registered name above it (rdap.org answers 400 for app.example.com).
  const pfSub = await req("/v1/preflight", { url: "https://app.example.com/swap" });
  assert.strictEqual(pfSub.status, 200);
  assert.strictEqual(byId(pfSub).domain_registration.result, "pass");
  assert.strictEqual(byId(pfSub).domain_registration.data.registered_name, "example.com");
  assert.strictEqual(byId(pfSub).seller_trust.result, "pass", "seller trust works on a subdomain too");

  // since: a repeat call returns only checks that changed after the given time.
  const pfAgain = await req("/v1/preflight", { url: "https://example.com/pay", name: "Example Corp", since: new Date(Date.now() + 1000).toISOString() });
  assert.strictEqual(pfAgain.body.verdict, "pass");
  assert.strictEqual(pfAgain.body.checks_returned, 0);
  assert.strictEqual(pfAgain.body.checks_total, 6);
  const pfAll = await req("/v1/preflight", { url: "https://example.com/pay", name: "Example Corp", since: "2000-01-01T00:00:00Z" });
  assert.strictEqual(pfAll.body.checks_returned, 6);

  for (const [bad, why] of [[{}, "no subject"], [{ domain: "not a domain" }, "bad domain"], [{ url: "ftp://example.com" }, "not http"],
    [{ url: "https://example.com", domain: "other.com" }, "two subjects"], [{ address: "0x123" }, "short address"],
    [{ address: "0x1" + "a".repeat(39), chain: "dogecoin" }, "bad chain"], [{ address: "bc1qtestlistedaddress0000000000000000000", chain: "eth" }, "chain on a non-EVM address"],
    [{ domain: "example.com", since: "yesterday" }, "bad since"]]) {
    const r = await req("/v1/preflight", bad);
    assert.strictEqual(r.status, 422, why);
  }

  // Unit: the verdict rule.
  const { verdictOf } = require("../lib/preflight");
  const k = (result, method = "definitive") => ({ result, method });
  assert.strictEqual(verdictOf([k("pass"), k("not_available")]), "pass");
  assert.strictEqual(verdictOf([k("pass"), k("fail", "heuristic")]), "warn");
  assert.strictEqual(verdictOf([k("warn"), k("fail")]), "fail");
  assert.strictEqual(verdictOf([k("pass"), k("unknown")]), "unknown");
  assert.strictEqual(verdictOf([k("not_available")]), "unknown");

  // 1.2.0: the shared `verified` block (pocket-agentic-envelope/1) on every 200, valid against the repo schema.
  const path = require("path");
  const fs = require("fs");
  const envDir = path.join(__dirname, "..", "..", "docs", "envelope");
  assert.strictEqual(fs.readFileSync(path.join(__dirname, "..", "lib", "verified-core.js"), "utf8"),
    fs.readFileSync(path.join(envDir, "verified-core.js"), "utf8"), "lib/verified-core.js must be an unchanged copy of docs/envelope/verified-core.js");
  const { validate } = await import(require("url").pathToFileURL(path.join(envDir, "validate.mjs")).href);
  const schema = JSON.parse(fs.readFileSync(path.join(envDir, "pocket-agentic-envelope-v3.schema.json"), "utf8"));
  const st = await req("/v1/seller-trust", { url: "https://example.com/pay" });
  assert.strictEqual(st.status, 200);

  // 1.11.0: /v1/ownership (GLEIF) and the LEI subject in /v1/preflight.
  const SUB = "TESTSUBSIDIARY000106";
  const own = await req("/v1/ownership", { lei: SUB.toLowerCase() });
  assert.strictEqual(own.status, 200, JSON.stringify(own.body));
  assert.strictEqual(own.body.resolved, true);
  assert.strictEqual(own.body.entity.legal_name, "TEST SUBSIDIARY LIMITED");
  assert.strictEqual(own.body.direct_parent.parent.lei, "TESTDIRECTPARENT0175");
  assert.strictEqual(own.body.ultimate_parent.parent.legal_name, "TEST ULTIMATE PARENT INC.");
  assert.strictEqual(own.body.direct_parent.relationship.type, "IS_DIRECTLY_CONSOLIDATED_BY");
  assert.strictEqual(own.body.verdict, "pass", own.body.reasons.join("; "));
  assert.deepStrictEqual(own.body.checks.map((c) => [c.id, c.result]), [["legal_entity", "pass"], ["ownership", "pass"], ["sanctions_owner", "pass"]]);
  assert.strictEqual(own.body.checks[2].data.screened.length, 3, "entity and both parents screened");
  assert.strictEqual(own.body.source.licence, "CC0 1.0");
  assert.match(own.body.source.content_hash, /^sha256:[0-9a-f]{64}$/);
  const ownTop = await req("/v1/ownership", { lei: "TESTULTIMATEPAR00119" });
  assert.strictEqual(ownTop.body.direct_parent.status, "exception");
  assert.strictEqual(ownTop.body.direct_parent.reason, "NO_KNOWN_PERSON");
  assert.deepStrictEqual(ownTop.body.children, { direct: 4, ultimate: 12 });
  assert.strictEqual(ownTop.body.verdict, "pass");
  const ownOpaque = await req("/v1/ownership", { lei: "TESTOPAQUEHOLD000111" });
  assert.strictEqual(ownOpaque.body.verdict, "warn");
  assert.strictEqual(ownOpaque.body.checks.find((c) => c.id === "legal_entity").result, "warn", "lapsed LEI");
  assert.match(ownOpaque.body.checks.find((c) => c.id === "ownership").summary, /withheld/);
  const ownSanc = await req("/v1/ownership", { lei: "TESTSANCTIONSUB00119" });
  assert.strictEqual(ownSanc.body.verdict, "fail");
  assert.match(ownSanc.body.checks.find((c) => c.id === "sanctions_owner").summary, /direct parent SANCTIONED TEST ENTITY: exact name match/);
  const ownName = await req("/v1/ownership", { name: "Test Subsidiary Limited", country: "ie" });
  assert.strictEqual(ownName.status, 200);
  assert.strictEqual(ownName.body.matched_by, "exact_legal_name");
  assert.strictEqual(ownName.body.entity.lei, SUB);
  const ownAmb = await req("/v1/ownership", { name: "Test" });
  assert.strictEqual(ownAmb.status, 200);
  assert.strictEqual(ownAmb.body.resolved, false);
  assert.strictEqual(ownAmb.body.status, "ambiguous");
  assert.ok(ownAmb.body.candidates.length >= 2);
  const ownNone = await req("/v1/ownership", { name: "No Such Company Anywhere" });
  assert.strictEqual(ownNone.body.status, "not_found");
  const ownBad = await req("/v1/ownership", { lei: "TESTSUBSIDIARY000107" });
  assert.strictEqual(ownBad.status, 422, "bad check digits");
  assert.strictEqual((await req("/v1/ownership", {})).status, 422);
  assert.strictEqual((await req("/v1/ownership", { name: "x", country: "USA" })).status, 422);
  const ownMissing = await req("/v1/ownership", { lei: "TESTNOTKNOWNLEI00104" });
  assert.strictEqual(ownMissing.status, 404);
  assert.strictEqual(ownMissing.body.error.code, "not_found");
  // 1.11.1: resolved answers go to the hub's snapshot history without the fields that move on every call.
  await new Promise((r) => setTimeout(r, 20));
  const snaps = global.__hubSnapshots || [];
  const subSnap = snaps.find((x) => x.body.entity_id === SUB);
  assert.ok(subSnap, "ownership answer recorded in the hub");
  assert.strictEqual(subSnap.auth, "Bearer smoke-hub-token");
  assert.strictEqual(subSnap.body.service_id, "agent-trust");
  assert.strictEqual(subSnap.body.kind, "ownership");
  for (const k of ["fetched_at", "cache", "query", "matched_by"]) assert.ok(!(k in subSnap.body.payload), k);
  assert.ok(!("golden_copy_published" in subSnap.body.payload.source));
  assert.strictEqual(subSnap.body.payload.verdict, "pass");
  assert.ok(!snaps.some((x) => x.body.entity_id === "TESTNOTKNOWNLEI00104"), "a lookup that failed is not recorded");
  const pfLei = await req("/v1/preflight", { lei: SUB });
  assert.strictEqual(pfLei.status, 200, JSON.stringify(pfLei.body));
  assert.strictEqual(pfLei.body.verdict, "pass");
  assert.strictEqual(pfLei.body.subject.lei, SUB);
  assert.deepStrictEqual(pfLei.body.checks.map((c) => c.id), ["legal_entity", "ownership", "sanctions_owner"]);
  const pfLeiSanc = await req("/v1/preflight", { lei: "TESTSANCTIONSUB00119", domain: "example.com" });
  assert.strictEqual(pfLeiSanc.body.verdict, "fail");
  const pfLeiMissing = await req("/v1/preflight", { lei: "TESTNOTKNOWNLEI00104" });
  assert.strictEqual(pfLeiMissing.status, 200);
  assert.strictEqual(pfLeiMissing.body.verdict, "fail", "an LEI GLEIF does not know is a definitive fail, not an outage");
  assert.strictEqual((await req("/v1/preflight", { lei: "NOTANLEI" })).status, 422);
  for (const [r, route] of [[dt, "/v1/domain-trust"], [bv, "/v1/brand-verify"], [st, "/v1/seller-trust"], [sc, "/v1/sanctions-check"], [ethRep, "/v1/reputation"], [eoa, "/v1/reputation"], [ethFallback, "/v1/reputation"], [contract, "/v1/reputation"], [pfClean, "/v1/preflight"], [pfListed, "/v1/preflight"], [pfName, "/v1/preflight"], [pfBpDown, "/v1/preflight"], [co, "/v1/domain-trust"], [coSeller, "/v1/seller-trust"], [coPf, "/v1/preflight"], [own, "/v1/ownership"], [ownTop, "/v1/ownership"], [ownOpaque, "/v1/ownership"], [ownSanc, "/v1/ownership"], [ownAmb, "/v1/ownership"], [pfLei, "/v1/preflight"], [pfLeiSanc, "/v1/preflight"]]) {
    const v = r.body.verified;
    assert.ok(v, `${route}: verified missing`);
    assert.deepStrictEqual(validate(schema, v), [], `${route}: verified fails the schema`);
    assert.strictEqual(v.route, route);
    assert.strictEqual(v.service_version, require("../package.json").version);
    assert.ok(v.evidence.length >= 1, `${route}: evidence listed`);
  }
  // 2.0.0: envelope v2 fields; 1.11.0: v3 (findings, authority type per evidence item).
  for (const r of [dt, st, sc, ethRep, pfClean, pfListed, coPf, own, pfLei]) {
    const v = r.body.verified;
    assert.strictEqual(v.schema, "pocket-agentic-envelope/3");
    assert.strictEqual(v.findings[0].finding_id, "headline");
    assert.ok(v.evidence.every((e) => e.authority_type), "every evidence item has an authority type");
    assert.ok(v.method.id.startsWith("agent-trust-"), "method id");
    assert.ok(v.limitations.length >= 2, "family + route limitations");
    assert.ok(v.coverage.scope, "scope");
  }
  for (const r of [pfClean, pfListed, coPf]) {
    assert.strictEqual(r.body.verified.assessment.decision, r.body.verdict);
    assert.strictEqual(r.body.verified.recommended_action.authorizes_execution, false);
    assert.strictEqual(r.body.verified.coverage.sources_unavailable, r.body.checks.filter((c) => c.result === "unknown").length);
  }
  assert.strictEqual(pfListed.body.verified.recommended_action.code, "escalate");
  assert.strictEqual(st.body.verified.assessment.decision, { trusted: "pass", proceed_with_caution: "warn", high_risk: "fail" }[st.body.recommendation]);
  assert.strictEqual(dt.body.verified.assessment.decision, null);
  assert.strictEqual(dt.body.verified.recommended_action, null);
  assert.ok(dt.body.verified.freshness.refresh_after, "domain-trust refresh_after from its 1 h cache");
  assert.strictEqual(dt.body.verified.subject.id, "domain:dns:example.com");
  assert.strictEqual(dt.body.verified.assessment.score, dt.body.trust_score);
  assert.strictEqual(st.body.verified.assessment.label, st.body.recommendation);
  assert.strictEqual(sc.body.verified.assessment.status, "not_scored");
  assert.strictEqual(ethRep.body.verified.subject.id, "wallet:caip10:eip155:1:0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045");
  assert.strictEqual(ethRep.body.verified.evidence[0].publisher, "Blockscout");
  assert.strictEqual(eoa.body.verified.subject.id, "wallet:caip10:eip155:8453:0x1" + "a".repeat(39));
  assert.strictEqual(eoa.body.verified.assessment.coverage_pct, 60);
  assert.ok(eoa.body.verified.evidence.some((e) => e.source_ref === "ens:alice.eth"));
  assert.ok(contract.body.verified.evidence.some((e) => e.publisher === "Sourcify"));
  assert.strictEqual(eoa.body.verified.gaps[0].field, "explorer_signals");
  assert.strictEqual(ethFallback.body.verified.evidence[0].publisher, "Pocket Network public RPC");
  assert.strictEqual(badDomain.body.verified, undefined, "errors carry no verified block");
  assert.strictEqual(pfClean.body.verified.subject.id, "domain:dns:example.com");
  assert.strictEqual(pfClean.body.verified.assessment.label, "pass");
  assert.strictEqual(pfListed.body.verified.subject.id, "wallet:caip10:eip155:8453:0x252a8bd2319d8a555b872990601221b3a2053bce");
  assert.ok(pfListed.body.verified.evidence.some((e) => e.source_ref === "ofac-sdn"));
  assert.ok(pfListed.body.verified.gaps.some((g) => g.field === "sanctions_address_scope"));
  assert.strictEqual(pfBpDown.body.verified.assessment.status, "insufficient_data");
  assert.strictEqual(own.body.verified.subject.id, "company:lei:TESTSUBSIDIARY000106");
  assert.deepStrictEqual(own.body.verified.subject.links.map((l) => [l.rel, l.id]), [["parent", "company:lei:TESTDIRECTPARENT0175"], ["parent", "company:lei:TESTULTIMATEPAR00119"]]);
  assert.deepStrictEqual(own.body.verified.evidence.map((e) => e.source_ref), ["gleif:TESTSUBSIDIARY000106", "gleif:TESTDIRECTPARENT0175", "gleif:TESTULTIMATEPAR00119", "csl"]);
  assert.strictEqual(own.body.verified.evidence[0].authority_type, "registry");
  assert.strictEqual(own.body.verified.evidence[0].content_hash, own.body.source.content_hash);
  assert.strictEqual(own.body.verified.assessment.decision, "pass");
  assert.ok(ownTop.body.verified.gaps.some((g) => g.field === "direct_parent"));
  const sancFinding = ownSanc.body.verified.findings.find((f) => f.finding_id === "check:sanctions_owner");
  assert.strictEqual(sancFinding.materiality, "high");
  assert.ok(sancFinding.evidence_refs.includes("csl") && sancFinding.evidence_refs.includes("gleif:TESTSANCTIONEDP00142"));
  assert.strictEqual(ownAmb.body.verified.assessment.status, "insufficient_data");
  assert.ok(pfLei.body.verified.evidence.some((e) => e.source_ref === "gleif:TESTSUBSIDIARY000106"));
  assert.ok(pfListed.body.verified.findings.some((f) => f.finding_id === "check:sanctions_address" && f.evidence_refs[0] === "ofac-sdn"));

  // 1.3.0: Keccak-256 and ENS namehash against published vectors.
  const { keccak256, namehash } = require("../lib/keccak");
  assert.strictEqual(keccak256("").toString("hex"), "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  assert.strictEqual(namehash("foo.eth").toString("hex"), "de9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f");
  assert.strictEqual(keccak256("addr(bytes32)").toString("hex").slice(0, 8), "3b3b57de");

  console.log("smoke: all assertions passed");
  process.exit(0);
}

main().catch((e) => {
  console.error("smoke FAILED:", e);
  process.exit(1);
});
