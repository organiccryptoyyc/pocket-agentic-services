// Batch 1.1 (2026-12-06): the master entity registry (lib/registry.js) on its own.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const catalogLib = require("../lib/catalog");
const R = require("../lib/registry");

const catalog = catalogLib.load();
const reg = R.build(catalog);

test("check digits: LEI (ISO 17442), CUSIP and ISIN", () => {
  assert.ok(R.leiValid("765LHXWGK1KXCLTFYQ30"));
  assert.ok(!R.leiValid("765LHXWGK1KXCLTFYQ31"), "a wrong check digit fails");
  assert.ok(R.cusipValid("037833100"));
  assert.ok(!R.cusipValid("037833101"));
  assert.equal(R.isinFromCusip("037833100"), "US0378331005");
  assert.ok(R.isinValid("US0378331005"));
  assert.ok(!R.isinValid("US0378331006"));
});

test("every SEC company has an LEI and a register number from GLEIF, and every identifier is unique", () => {
  for (const co of catalog.sec.companies) {
    const v = R.view(reg, co.ticker.toLowerCase());
    assert.ok(R.leiValid(v.identifiers.lei), `${co.ticker} lei`);
    assert.match(v.identifiers.registration.authority, /^RA[0-9]{6}$/);
    assert.ok(v.identifiers.registration.number && v.identifiers.registration.jurisdiction, co.ticker);
    assert.equal(v.identifiers.isin, R.isinFromCusip(co.cusip));
    assert.match(v.identifier_sources.lei.licence, /CC0/);
  }
  // build() refuses two entities claiming one identifier
  const overlay = { sources: {}, entities: { aapl: { lei: "765LHXWGK1KXCLTFYQ30" }, pfe: { lei: "765LHXWGK1KXCLTFYQ30" } } };
  assert.throws(() => R.build(catalog, { overlay }), /claimed by both/);
  assert.throws(() => R.build(catalog, { overlay: { entities: { aapl: { lei: "765LHXWGK1KXCLTFYQ31" } } } }), /not a valid lei/);
  assert.throws(() => R.build(catalog, { overlay: { entities: { nope: {} } } }), /not an entity in the catalog/);
});

test("resolve: bare values find their scheme; a prefix or scheme field pins it", () => {
  const cases = [
    ["pfe", "pfe", "entity_id"], ["JNJ", "jnj", "entity_id"], ["0000320193", "aapl", "cik"], ["320193", "aapl", "cik"],
    ["HWUPKR0MPOU8FGXBT394", "aapl", "lei"], ["lei:hwupkr0mpou8fgxbt394", "aapl", "lei"], ["037833100", "aapl", "cusip"],
    ["US0378331005", "aapl", "isin"], ["registration:RA000598:806592", "aapl", "registration"], ["Apple Inc", "aapl", "name"],
    ["The Walt Disney Company", "dis", "name"], ["Eli Lilly and Company", "lly", "name"], ["Janssen", "jnj", "name"],
    ["registration:RA000641:600-413-485", "msft", "registration"],
  ];
  for (const [input, id, on] of cases) {
    const r = R.resolveOne(reg, input);
    assert.equal(r.entity_id, id, input);
    assert.equal(r.matched_on, on, input);
  }
  assert.equal(R.resolveOne(reg, "320193", "cik").entity_id, "aapl");
  assert.equal(R.resolveOne(reg, "320193", "lei").code, "unknown_identifier", "a pinned scheme does not fall through");
  assert.equal(R.resolveOne(reg, "Tesla").code, "unknown_identifier");
});

test("a short form of a legal name finds the entity (PNF 2026-12-08: 'Booz Allen Hamilton')", () => {
  for (const input of ["Booz Allen Hamilton", "Booz Allen Hamilton Holding Corporation", "booz allen hamilton holding", "Booz Allen"]) {
    assert.equal(R.resolveOne(reg, input).entity_id, "bah", input);
  }
  assert.equal(R.resolveOne(reg, "Booz Allen Hamilton").matched_on, "name", "Holding is a suffix like Corporation");
  assert.equal(R.resolveOne(reg, "Booz Allen").matched_on, "name_prefix");
  assert.equal(R.resolveOne(reg, "Booz Al").code, "unknown_identifier", "whole words only");
  assert.equal(R.resolveOne(reg, "Boo").code, "unknown_identifier", "too short to search");
  const overlay = { sources: {}, entities: { aapl: { aliases: ["Acme Widgets"] }, msft: { aliases: ["Acme Tools"] } } };
  const r = R.resolveOne(R.build(catalog, { overlay }), "Acme");
  assert.equal(r.code, "ambiguous_identifier", "two entities start with the name: candidates, never a guess");
  assert.deepEqual(r.candidates.map((c) => c.entity_id).sort(), ["aapl", "msft"]);
});

test("an ambiguous name answers with its candidates, never a guess", () => {
  const overlay = { sources: {}, entities: { aapl: { aliases: ["Acme"] }, msft: { aliases: ["ACME Inc."] } } };
  const r = R.resolveOne(R.build(catalog, { overlay }), "acme");
  assert.equal(r.code, "ambiguous_identifier");
  assert.deepEqual(r.candidates.map((c) => c.entity_id).sort(), ["aapl", "msft"]);
});

test("query: one id is the entity or a 400; a list is always split into resolved and unresolved", () => {
  const one = R.query(reg, { id: "549300G0CFPGEF6X2043" });
  assert.equal(one.entity_id, "jnj");
  assert.deepEqual(one.entity.identifiers.fda_firm, ["Johnson & Johnson", "Janssen"]);
  assert.throws(() => R.query(reg, { id: "nobody" }), (e) => e.status === 400 && e.code === "unknown_identifier");
  assert.throws(() => R.query(reg, {}), (e) => e.status === 400);
  assert.throws(() => R.query(reg, { ids: new Array(101).fill("pfe") }), (e) => e.status === 400);
  assert.throws(() => R.query(reg, { id: 42 }), (e) => e.status === 400);
  const many = R.query(reg, { ids: ["pfe", "nobody"] });
  assert.equal(many.resolved.length, 1);
  assert.equal(many.unresolved[0].code, "unknown_identifier");
});
