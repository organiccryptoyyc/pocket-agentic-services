// Writes the envelope v2 JSON Schema into a service's OpenAPI 3.1 file as components.schemas.Verified and
// Verified_<def>, replacing any earlier Verified* components. Keeps the service's own Verified description.
// Usage: node docs/envelope/to-openapi.mjs <service>/openapi.json [...]
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(readFileSync(join(here, "pocket-agentic-envelope-v2.schema.json"), "utf8"));

const rewrite = (node) => {
  if (Array.isArray(node)) return node.map(rewrite);
  if (!node || typeof node !== "object") return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) out[k] = k === "$ref" ? v.replace("#/$defs/", "#/components/schemas/Verified_") : rewrite(v);
  return out;
};

export function inject(api, description) {
  // Rebuilt in place: the Verified* components take the position the old ones had (else the end).
  const s = api.components.schemas;
  const old = s.Verified && s.Verified.description;
  const { $schema, $id, title, $defs, ...top } = schema;
  const fresh = { Verified: { ...rewrite(top), description: description || old || schema.description } };
  for (const [name, def] of Object.entries($defs)) fresh[`Verified_${name}`] = rewrite(def);
  const out = {};
  let placed = false;
  for (const [k, v] of Object.entries(s)) {
    if (k === "Verified" || k.startsWith("Verified_")) {
      if (!placed) Object.assign(out, fresh);
      placed = true;
    } else out[k] = v;
  }
  if (!placed) Object.assign(out, fresh);
  api.components.schemas = out;
  return api;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const f of process.argv.slice(2)) {
    const api = JSON.parse(readFileSync(f, "utf8"));
    if (!api.components || !api.components.schemas) throw new Error(`${f}: no components.schemas`);
    const text = JSON.stringify(inject(api), null, 2) + "\n";
    writeFileSync(f, text.replace(/pocket-agentic-envelope\/1\b/g, "pocket-agentic-envelope/2"));
    console.log(`ok ${f}`);
  }
}
