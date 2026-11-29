// The shared `verified` block (pocket-agentic-envelope/2, docs/envelope/ in the repo) for pocket-confidential.
// The queue cannot read a sealed answer, so this block never describes what the answer says. It describes what the
// queue checked when the job handed the answer in: which sealed service ran, which job key signed it, that the
// signature and output hash matched (checkSealed, lib/verify.js), and which Acurast job and build held that key
// when the announcement is still known. Added on /v1/result when status is done, and on a watch's latest check.
"use strict";

const C = require("./verified-core");

const SERVICE = "pocket-confidential";

// r: the stored request; sealed: the checked {result, evidence, signature}; ann: the key announcement or null.
function forResult(r, sealed, ann, version, nowMs = Date.now()) {
  const e = (sealed && sealed.evidence) || {};
  const a = ann && ann.announcement;
  const svc = String(r.request.service || "unknown");
  const ev = [];
  if (a) ev.push(C.evidence({
    source_ref: `acurast:${a.acurast_origin}:${a.acurast_job_id}`,
    title: `Signed key announcement of Acurast job ${a.acurast_job_id} (artifact ${a.artifact_digest})`,
    publisher: "Acurast job of the Liskov application pocket-confidential",
    url: "https://docs.proof.computer/liskov/operate/verify-job-keys",
    retrieved_at: a.issued_at, observation_time: a.issued_at, source_tier: 1, rights_status: "permitted_for_derived_output",
  }));
  return C.build({
    service: SERVICE, version, route: "/v1/result", nowMs,
    method: { id: "pocket-confidential/0.1", version: e.service_version || null },
    subject: { kind: "topic", id: C.id("topic", "pocket-confidential", svc), name: svc, identifiers: { request_id: String(r.request.request_id), input_commitment: String(r.request.input_commitment) } },
    as_of: r.completed_at ? new Date(r.completed_at).toISOString() : null,
    assessment: C.notScored("sealed answer"),
    evidence: ev,
    gaps: a ? [] : [C.gap("key_announcement", "the key announcement for this answer has expired from the queue", "the Acurast job and build are not listed here", "the signature still verifies with evidence.job_ed25519_public_key")],
    attestation_ref: { attestation_id: String(r.request.request_id), key_id: e.job_ed25519_public_key || null, payload_hash: e.output_hash ? `sha256:${e.output_hash}` : null, verification_status: "valid" },
    coverage: { scope: `One sealed ${svc} request; the answer is readable only with the requester's reply key.` },
    limitations: [
      "The queue cannot read the sealed answer: this block says who signed it and which build ran, not what it says.",
      "verification_status valid means the queue checked the signature and output hash against the announced job key when the answer arrived; verify it yourself as GET /v1/key explains.",
    ],
  });
}

module.exports = { forResult };
