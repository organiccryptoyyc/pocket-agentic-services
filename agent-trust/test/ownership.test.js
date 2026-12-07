// agent-trust 1.11.0: GLEIF ownership judging (lib/gleif.js). No network: records are built in place, in the
// shape lib/gleif.js entityOf() returns.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const g = require("../lib/gleif");

const ent = (over = {}) => ({
  lei: "TESTSUBSIDIARY000106", legal_name: "TEST CO", jurisdiction: "US-DE", legal_address: { country: "US" },
  entity_status: "ACTIVE", expiration: null, successor_lei: null, registered_at: "RA000602", registered_as: "1",
  registration: { status: "ISSUED", next_renewal: "2027-05-31" }, ...over,
});
const parent = (lei, name, over = {}) => ({ status: "reported", parent: ent({ lei, legal_name: name, ...over }), relationship: { status: "ACTIVE" } });
const own = (over = {}) => ({ entity: ent(), direct_parent: parent("TESTDIRECTPARENT0175", "P"), ultimate_parent: parent("TESTULTIMATEPAR00119", "U"), children: { direct: 0, ultimate: 0 }, ...over });

test("LEI check digits follow ISO 17442 (mod 97)", () => {
  for (const l of ["DPRBOZP0K5RM2YE8UU08", "5493006MHB84DD0ZWV18", "YYPPRNO5HB304LHFVG31"]) assert.equal(g.isValidLei(l), true, l);
  assert.equal(g.isValidLei("DPRBOZP0K5RM2YE8UU09"), false);
  assert.equal(g.isValidLei("dprbozp0k5rm2ye8uu08"), false, "callers upper-case first");
  assert.equal(g.isValidLei("DPRBOZP0K5RM2YE8UU0"), false);
});

test("legal_entity: inactive and annulled fail; retired points at the successor; lapsed warns", () => {
  assert.equal(g.legalEntityCheck(own()).result, "pass");
  const gone = g.legalEntityCheck(own({ entity: ent({ entity_status: "INACTIVE", expiration: { reason: "DISSOLVED", date: "2025-01-02" }, successor_lei: "TESTDIRECTPARENT0175" }) }));
  assert.equal(gone.result, "fail");
  assert.match(gone.summary, /dissolved, 2025-01-02.*successor LEI TESTDIRECTPARENT0175/);
  assert.equal(g.legalEntityCheck(own({ entity: ent({ registration: { status: "ANNULLED" } }) })).result, "fail");
  const retired = g.legalEntityCheck(own({ entity: ent({ registration: { status: "RETIRED" }, successor_lei: "TESTDIRECTPARENT0175" }) }));
  assert.equal(retired.result, "warn");
  assert.match(retired.summary, /successor LEI TESTDIRECTPARENT0175/);
  assert.equal(g.legalEntityCheck(own({ entity: ent({ registration: { status: "LAPSED", next_renewal: "2016-03-11" } }) })).result, "warn");
});

test("ownership: withheld or unreported owners warn; no controlling owner passes; an ended relationship warns", () => {
  assert.equal(g.ownershipCheck(own()).result, "pass");
  const top = { status: "exception", reason: "NO_KNOWN_PERSON", meaning: g.EXCEPTION_TEXT.NO_KNOWN_PERSON };
  assert.equal(g.ownershipCheck(own({ direct_parent: top, ultimate_parent: top })).result, "pass");
  const hidden = { status: "exception", reason: "NON_PUBLIC", meaning: g.EXCEPTION_TEXT.NON_PUBLIC };
  assert.equal(g.ownershipCheck(own({ ultimate_parent: hidden })).result, "warn");
  assert.equal(g.ownershipCheck(own({ direct_parent: { status: "not_reported" } })).result, "warn");
  const ended = parent("TESTDIRECTPARENT0175", "P");
  ended.relationship.status = "INACTIVE";
  assert.equal(g.ownershipCheck(own({ direct_parent: ended })).result, "warn");
});

test("sanctions_owner: screens the entity and each distinct parent once; not configured is not_available", () => {
  const same = own({ ultimate_parent: parent("TESTDIRECTPARENT0175", "P") });
  assert.deepEqual(g.screenTargets(same).map((t) => t.role), ["entity", "direct_parent"]);
  assert.equal(g.sanctionsOwnerCheck(null).result, "not_available");
  const clean = { match_count: 0, matches: [] };
  const rows = g.screenTargets(own()).map((t) => ({ ...t, result: clean }));
  assert.equal(g.sanctionsOwnerCheck(rows).result, "pass");
  rows[2] = { ...rows[2], result: { match_count: 1, matches: [{ name: "U", source: "SDN" }] } };
  const hit = g.sanctionsOwnerCheck(rows);
  assert.equal(hit.result, "fail");
  assert.match(hit.summary, /ultimate parent U: exact name match/);
  rows[2] = { ...rows[2], result: { match_count: 1, matches: [{ name: "U Holdings", source: "SDN" }] } };
  assert.equal(g.sanctionsOwnerCheck(rows).result, "warn");
  rows[2] = { ...rows[2], result: null, error: "timeout" };
  assert.equal(g.sanctionsOwnerCheck(rows).result, "unknown");
});
