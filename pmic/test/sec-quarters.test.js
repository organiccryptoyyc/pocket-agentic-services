"use strict";
// Quarterly values for year-to-date filers (2026-12-07): SEC frames only three-month facts, so a cash flow
// statement filed year to date gets its missing quarters from the differences between year-to-date facts.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { quarterly, quarterFrame } = require("../lib/adapters/sec");

const fact = (start, end, val, accn, filed, frame) => ({ start, end, val, accn, filed, form: "10-Q", ...(frame ? { frame } : {}) });
const facts = (rows) => ({ facts: { "us-gaap": { NetCashProvidedByUsedInOperatingActivities: { units: { USD: rows } } } } });

test("quarterFrame: the calendar quarter holding the period's midpoint (52/53-week and offset fiscal years)", () => {
  assert.equal(quarterFrame("2026-01-01", "2026-03-29"), "CY2026Q1");
  assert.equal(quarterFrame("2026-03-30", "2026-06-28"), "CY2026Q2");
  assert.equal(quarterFrame("2025-09-28", "2025-12-31"), "CY2025Q4");
  assert.equal(quarterFrame("2025-06-29", "2025-09-27"), "CY2025Q3");
});

test("quarterly: year-to-date facts fill the quarters SEC did not frame; framed quarters win", () => {
  const m = quarterly(facts([
    fact("2026-01-01", "2026-03-29", 220, "a1", "2026-04-21", "CY2026Q1"),
    fact("2026-01-01", "2026-06-28", 3455, "a2", "2026-07-21"),
    fact("2026-01-01", "2026-09-27", 6893, "a3", "2026-10-21"),
    fact("2025-01-01", "2025-03-30", 1409, "b1", "2025-04-22"),
    fact("2025-01-01", "2025-09-28", 5338, "b3", "2025-10-21"),
    fact("2025-01-01", "2025-12-31", 8557, "b4", "2026-01-27", "CY2025"),
    fact("2025-07-01", "2025-09-28", 999, "x", "2025-10-21", "CY2025Q3"),
  ]), ["NetCashProvidedByUsedInOperatingActivities"]);
  assert.equal(m.get("CY2026Q1").val, 220);
  assert.equal(m.get("CY2026Q2").val, 3235);
  assert.equal(m.get("CY2026Q3").val, 3438);
  assert.match(m.get("CY2026Q3").derived, /a3 less a2/);
  assert.equal(m.get("CY2025Q1").val, 1409, "an unframed three-month fact is used as it is");
  assert.equal(m.get("CY2025Q3").val, 999, "SEC's framed value is kept");
  assert.equal(m.get("CY2025Q4").val, 8557 - 5338, "Q4 = full year less nine months");
  assert.equal(m.has("CY2025Q2"), false, "no six-month fact, so 2025 Q2 stays missing rather than guessed");
});

test("quarterly: a restated year-to-date value replaces the original", () => {
  const m = quarterly(facts([
    fact("2026-01-01", "2026-03-29", 100, "q1", "2026-04-21"),
    fact("2026-01-01", "2026-06-28", 300, "q2", "2026-07-21"),
    fact("2026-01-01", "2026-03-29", 120, "q2r", "2026-07-21"),
  ]), ["NetCashProvidedByUsedInOperatingActivities"]);
  assert.equal(m.get("CY2026Q1").val, 120);
  assert.equal(m.get("CY2026Q2").val, 180);
});
