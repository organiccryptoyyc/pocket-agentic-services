// Builds lib/treasuries.json from the TCS-6 registry (treasury-capital-score/data/registry.json): every registered
// treasury address on the four chains action-preflight simulates, so the answer can say "this is <DAO>'s treasury"
// and attach its TCS-6 score. Public data only. Re-run after a registry change:  node tools/build-treasuries.js
"use strict";
const fs = require("fs");
const path = require("path");

const SRC = path.join(__dirname, "..", "..", "treasury-capital-score", "data", "registry.json");
const OUT = path.join(__dirname, "..", "lib", "treasuries.json");
const CHAIN = { ethereum: "eth", base: "base", arbitrum: "arbitrum", polygon: "polygon" };

const reg = JSON.parse(fs.readFileSync(SRC, "utf8"));
const map = { eth: {}, base: {}, arbitrum: {}, polygon: {} };
let n = 0;
for (const e of reg.entities) {
  for (const a of e.treasury_addresses || []) {
    const chain = CHAIN[a.chain];
    if (!chain || !/^0x[0-9a-fA-F]{40}$/.test(a.address || "")) continue;
    if (!["include", "control_only"].includes(a.perimeter)) continue;
    map[chain][a.address.toLowerCase()] = { entity_id: e.entity_id, name: e.name, role: a.role || null, perimeter: a.perimeter, scoreable: !!e.scoreable };
    n += 1;
  }
}
const out = { source: "treasury-capital-score/data/registry.json", registry_as_of: reg.as_of || null, addresses: n, chains: map };
fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + "\n");
console.log(`lib/treasuries.json: ${n} addresses (registry as of ${reg.as_of})`);
