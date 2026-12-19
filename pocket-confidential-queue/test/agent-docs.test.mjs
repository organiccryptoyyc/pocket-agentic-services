// The published agent guide, examples and openapi.json must agree with each other and with the queue.
import test from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { seal, open, newReplyKey, NEEDS_REPLY_KEY } from "../examples/client.mjs";
const { checkRequest } = createRequire(import.meta.url)("../lib/verify.js");
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const api = JSON.parse(read("openapi.json")), inputs = JSON.parse(read("examples/inputs.json")), vec = JSON.parse(read("examples/submit-test-vector.json"));
const guide = read("docs/AGENT-GUIDE.md");
const services = api.components.schemas.SealedRequest.properties.service.enum;

test("openapi version matches the package", () => assert.equal(api.info.version, JSON.parse(read("package.json")).version));

test("every service has an input schema, an example and a guide row", () => {
  assert.deepEqual(Object.keys(inputs).sort(), [...services].sort());
  for (const s of services) {
    const schema = api.components.schemas[`Input_${s.replaceAll("-", "_")}`];
    assert.ok(schema, s);
    for (const k of schema.required) assert.ok(k in inputs[s], `${s}.${k}`);
    for (const k of Object.keys(inputs[s])) assert.ok(k in schema.properties, `${s}.${k}`);
    assert.equal(schema.required.includes("reply_key"), NEEDS_REPLY_KEY.includes(s), s);
    assert.ok(guide.includes(`| \`${s}\``), s);
  }
});

test("each example seals into a request the queue accepts, and only the recipient opens it", () => {
  const me = newReplyKey();
  for (const s of services) {
    const { request } = seal(s, inputs[s], me.reply_key);
    assert.deepEqual(checkRequest(request, 128 * 1024), []);
    assert.deepEqual(open(request, me.private_key), inputs[s]);
    assert.throws(() => open(request, newReplyKey().private_key));
  }
});

test("the test vector reproduces exactly, in the guide and openapi too", () => {
  const { request } = seal(vec.service, vec.input, vec.submit_body.request.to, vec);
  assert.deepEqual(request, vec.submit_body.request);
  assert.deepEqual(api.paths["/v1/submit"].post.requestBody.content["application/json"].examples.full_submit.value, vec.submit_body);
  assert.deepEqual(JSON.parse(/```json\n([\s\S]*?)\n```/.exec(guide)[1]), vec.submit_body);
});
