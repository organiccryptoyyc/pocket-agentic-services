// Assembles the PSM deployment folder: node ops/package-psm.js -> build/pocket-confidential-ask/
// Run `npm run build` first (public/ is the built page). Deploy only: never registered or staked.
"use strict";
const fs = require("fs");
const path = require("path");
const SRC = path.join(__dirname, "..");
const ID = "pocket-confidential-ask";
const OUT = path.join(SRC, "build", ID);
fs.rmSync(OUT, { recursive: true, force: true });
for (const f of ["server.js", "package.json", "Dockerfile"]) fs.cpSync(path.join(SRC, f), path.join(OUT, "backend", f));
fs.cpSync(path.join(SRC, "public"), path.join(OUT, "backend", "public"), { recursive: true });
fs.mkdirSync(path.join(OUT, "deploy"), { recursive: true });
fs.copyFileSync(path.join(SRC, "ops/psm/docker-compose.template.yaml"), path.join(OUT, "deploy/docker-compose.yaml"));
fs.writeFileSync(path.join(OUT, "deploy/routes.json"), JSON.stringify({ routes: [{ path: "/ask", port: 8095 }] }, null, 2) + "\n");
fs.writeFileSync(path.join(OUT, "service.json"), JSON.stringify({ service_id: ID, name: "Pocket Confidential ask page (deploy only, do not register)", networks: {} }, null, 2) + "\n");
console.log(JSON.stringify({ deploy_id: ID, folder: OUT, route: "/ask -> 8095", url: "https://agentic.organiccryptoyyc.com/ask/" }));
