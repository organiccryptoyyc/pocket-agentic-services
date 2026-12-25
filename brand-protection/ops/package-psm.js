// Assembles one network's Pocket Service Manager deployment folder.
//
//   node ops/package-psm.js beta   -> build/brand-protection-beta/   (deploy id brand-protection-beta)
//   node ops/package-psm.js main   -> ~/Downloads/brand-protection/  (PSM services folder; deploy id brand-protection)
//
// Each network is a separate deployment: its own container, image, data
// volume, ingest token, and ingest route. Adapted from treasury-capital-score. The on-chain service id is
// brand-protection on both; only the backend behind each relayer differs.
// Layout: card.json, service.json, backend/, deploy/docker-compose.yaml, deploy/routes.json.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const NETWORK = process.argv[2];
if (NETWORK !== "beta" && NETWORK !== "main") {
  console.error("usage: node ops/package-psm.js <beta|main> [out_parent_dir]");
  process.exit(2);
}
const SRC = path.join(__dirname, "..");
const DEPLOY_ID = NETWORK === "main" ? "brand-protection" : "brand-protection-beta";
const ROUTE = NETWORK === "main" ? "/bp-ingest" : "/bp-ingest-beta";
const PARENT = path.resolve(process.argv.slice(3).find((a) => !a.startsWith("--")) || (NETWORK === "main" ? path.join(os.homedir(), "Downloads") : path.join(SRC, "build")));
const OUT = path.join(PARENT, DEPLOY_ID);

// Per-network ingest token, kept in .secrets/ (gitignored) and written into the generated
// deploy/docker-compose.yaml (PSM does not ship .env files). A missing file stops the build:
// a fresh checkout once made a new Beta token and locked the Pi out (2026-10-10). Copy the
// file from the checkout that built the live deploy, or pass --new-token for a first deploy.
const crypto = require("crypto");
const SECRET = path.join(SRC, ".secrets", `${NETWORK}-ingest.env`);
if (!fs.existsSync(SECRET)) {
  if (!process.argv.includes("--new-token")) {
    console.error(`missing ${SECRET}\n` +
      "Copy it from the checkout that built the live deploy (the Pi uses that token).\n" +
      `First deploy of ${NETWORK} only: node ops/package-psm.js ${NETWORK} --new-token`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(SECRET), { recursive: true });
  fs.writeFileSync(SECRET, `BP_INGEST_TOKEN=${crypto.randomBytes(32).toString("hex")}
`, { mode: 0o600 });
}

const copy = (from, to) => fs.cpSync(path.join(SRC, from), path.join(OUT, to), { recursive: true });

fs.rmSync(OUT, { recursive: true, force: true });
for (const f of ["server.js", "ct-follow.js", "package.json", "Dockerfile"]) copy(f, `backend/${f}`);
copy("lib", "backend/lib");
// --ct adds the certificate-log follower container (same image, same volume).
const WITH_CT = process.argv.includes("--ct");
const CT_SERVICE = WITH_CT ? `
  ct:
    build: ../backend
    image: {{DEPLOY_ID}}-backend:latest
    container_name: {{DEPLOY_ID}}-ct
    command: ["node", "ct-follow.js"]
    restart: unless-stopped
    depends_on: [backend]
    environment:
      BP_NETWORK: {{NETWORK}}
      BP_CT_OPERATORS: "Let's Encrypt,Google"
      BP_CT_LOGS_PER_OPERATOR: "1"
      BP_CT_AHEAD_DAYS: "90"
    volumes:
      - brand-protection-data:/var/lib/brand-protection
    mem_limit: 256m
    cpus: 0.5
    networks: [supplier]
` : "";
const compose = fs.readFileSync(path.join(SRC, "ops/psm/docker-compose.template.yaml"), "utf8")
  .replaceAll("{{CT_SERVICE}}", CT_SERVICE)
  .replaceAll("{{NETWORK}}", NETWORK).replaceAll("{{DEPLOY_ID}}", DEPLOY_ID)
  .replaceAll("{{DEPLOY_STAMP}}", new Date().toISOString())
  .replaceAll("{{INGEST_TOKEN}}", fs.readFileSync(SECRET, "utf8").match(/BP_INGEST_TOKEN=([0-9a-f]+)/)[1]);
fs.mkdirSync(path.join(OUT, "deploy"), { recursive: true });
fs.writeFileSync(path.join(OUT, "deploy/docker-compose.yaml"), compose);
// PSM 0.1.27 wants {"routes": [...]} (older versions also took a bare list).
fs.writeFileSync(path.join(OUT, "deploy/routes.json"), JSON.stringify({ routes: [{ path: ROUTE, port: 8090 }] }, null, 2) + "\n");
copy("ops/psm/settings.json", "deploy/settings.json");
copy("card.json", "card.json");
copy("service.json", "service.json");
console.log(JSON.stringify({ network: NETWORK, deploy_id: DEPLOY_ID, backend_url: `http://${DEPLOY_ID}-backend:8080`, ingest_route: ROUTE, ct_follower: WITH_CT, folder: OUT }));
