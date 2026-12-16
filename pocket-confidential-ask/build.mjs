// Builds public/: index.html, app.js (bundled with the noble crypto libraries), agent.txt, qr.svg.
import { build } from "esbuild";
import fs from "node:fs";
import QRCode from "qrcode";
const PUBLIC_URL = process.env.ASK_PUBLIC_URL || "https://agentic.organiccryptoyyc.com/ask/";
fs.mkdirSync("public", { recursive: true });
await build({ entryPoints: ["src/app.js"], bundle: true, minify: true, format: "iife", target: ["es2020"], outfile: "public/app.js", legalComments: "inline" });
fs.copyFileSync("src/index.html", "public/index.html");
fs.copyFileSync("src/agent.txt", "public/agent.txt");
fs.writeFileSync("public/qr.svg", await QRCode.toString(PUBLIC_URL, { type: "svg", errorCorrectionLevel: "M", margin: 2 }));
console.log(JSON.stringify({ built: ["index.html", "app.js", "agent.txt", "qr.svg"], app_js_bytes: fs.statSync("public/app.js").size, qr_url: PUBLIC_URL }));
