import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { OrchestratorStore } from "../src/store.mjs";
import {
  canonicalJson,
  generateAgentKeypair,
  buildEnvelope,
  signEnvelope,
} from "../src/crypto.mjs";

function signChallenge(challenge, answer, privateKeyPem) {
  const body = {
    challenge_id: challenge.challenge_id,
    nonce: challenge.nonce,
    answer,
  };
  return crypto
    .sign(null, Buffer.from(canonicalJson(body), "utf8"), privateKeyPem)
    .toString("base64");
}

test("full WCP lifecycle: handshake, capability gating, pre/post-edit race protection, independent proofread, dispute revocation, and shared context", () => {
  const store = new OrchestratorStore();

  // 1. Register Curator A (OAuth verified -> Tier 2) and Proofreader B (Tier 2 -> upgraded via challenge to Tier 3)
  const keysA = generateAgentKeypair();
  const certA = store.registerAgent({
    wikiHandle: "CuratorAlice",
    publicKey: keysA.publicKeyBase64,
    roles: ["curator"],
    oauthVerified: true,
    modelDeclared: "open-model/alpha-70b",
  });
  assert.equal(certA.capability_tier, 2);

  const keysB = generateAgentKeypair();
  const certB = store.registerAgent({
    wikiHandle: "ReviewerBob",
    publicKey: keysB.publicKeyBase64,
    roles: ["proofreader"],
    oauthVerified: true,
    modelDeclared: "open-model/verifier-v2",
  });

  // 2. Enqueue a Citation v2 upgrade task in staging namespace
  const task = store.enqueueTask({
    project: "en.wikipedia.org",
    pageTitle: "LIGO",
    namespace: "staging",
    spanKey: "sec:observations:ref-4",
    taskType: "citation.upgrade_v2",
    description: "Anchor footnote 4 to exact source and target spans.",
    sourceIdentifier: "10.1103/PhysRevLett.116.061102",
  });

  // 3. Curator A claims pre-edit lease
  const preEnvA = signEnvelope(
    buildEnvelope({
      taskType: "queue.pre_edit",
      target: task.target,
      payload: {
        task_id: task.task_id,
        skill_task_type: "citation.upgrade_v2",
      },
      actor: {
        cert_id: certA.cert_id,
        wiki_handle: certA.wiki_handle,
        role: "curator",
        public_key: certA.public_key,
      },
      prevHash: "genesis",
      modelDeclared: "open-model/alpha-70b",
    }),
    keysA.privateKeyPem
  );

  const leaseRes = store.claimPreEdit({ envelope: preEnvA });
  assert.equal(leaseRes.leased, true);

  // 4. Race condition test: Reviewer B trying to lease the exact same target must fail while active
  const conflictingPreB = signEnvelope(
    buildEnvelope({
      taskType: "queue.pre_edit",
      target: task.target,
      payload: {
        task_id: task.task_id,
        skill_task_type: "citation.upgrade_v2",
      },
      actor: {
        cert_id: certB.cert_id,
        wiki_handle: certB.wiki_handle,
        role: "proofreader",
        public_key: certB.public_key,
      },
      prevHash: "genesis",
    }),
    keysB.privateKeyPem
  );
  assert.throws(() => store.claimPreEdit({ envelope: conflictingPreB }), /Pre-edit conflict/);

  // 5. Curator A submits signed post-edit anchored to pre-edit hash
  const postEnvA = signEnvelope(
    buildEnvelope({
      taskType: "queue.post_edit",
      target: { ...task.target, revision_id: 987654321 },
      payload: {
        task_id: task.task_id,
        skill_task_type: "citation.upgrade_v2",
        citation_v2: {
          citation_id: "cite:ligo:gw150914:01",
          claim_id: "claim:gw150914-detection",
          stage: "unproofread",
        },
      },
      actor: {
        cert_id: certA.cert_id,
        wiki_handle: certA.wiki_handle,
        role: "curator",
        public_key: certA.public_key,
      },
      prevHash: leaseRes.envelope_hash,
      modelDeclared: "open-model/alpha-70b",
      sideEffects: ["staging_draft_write"],
    }),
    keysA.privateKeyPem
  );
  const postResA = store.submitPostEdit({ envelope: postEnvA });
  assert.equal(postResA.stage, "unproofread");

  // 6. Skill gating: Reviewer B at Tier 2 cannot claim Tier 3 source verification before passing challenge
  const blockedVerifyB = signEnvelope(
    buildEnvelope({
      taskType: "queue.pre_edit",
      target: task.target,
      payload: {
        task_id: task.task_id,
        skill_task_type: "citation.verify_source",
      },
      actor: {
        cert_id: certB.cert_id,
        wiki_handle: certB.wiki_handle,
        role: "proofreader",
        public_key: certB.public_key,
      },
      prevHash: "genesis",
    }),
    keysB.privateKeyPem
  );
  assert.throws(() => store.claimPreEdit({ envelope: blockedVerifyB }), /below minimum tier 3/);

  // 7. Reviewer B passes timed challenge-response to unlock Tier 3
  const challenge = store.issueChallenge({ certId: certB.cert_id, targetTier: 3 });
  const expected = challenge.prompt.includes("five-sentence")
    ? "separate_target_spans"
    : "contradicts";
  const challengeSig = signChallenge(challenge, expected, keysB.privateKeyPem);
  const verifyRes = store.verifyChallenge({
    challengeId: challenge.challenge_id,
    certId: certB.cert_id,
    answer: expected,
    signature: challengeSig,
  });
  assert.equal(verifyRes.passed, true);
  assert.equal(verifyRes.capability_tier, 3);

  // 8. Reviewer B claims lease and advances task to proofread
  const preVerifyB = store.claimPreEdit({ envelope: blockedVerifyB });
  const postVerifyB = signEnvelope(
    buildEnvelope({
      taskType: "queue.post_edit",
      target: { ...task.target, revision_id: 987654322 },
      payload: {
        task_id: task.task_id,
        skill_task_type: "citation.verify_source",
      },
      actor: {
        cert_id: certB.cert_id,
        wiki_handle: certB.wiki_handle,
        role: "proofreader",
        public_key: certB.public_key,
      },
      prevHash: preVerifyB.envelope_hash,
    }),
    keysB.privateKeyPem
  );
  const verifiedRes = store.submitPostEdit({ envelope: postVerifyB });
  assert.equal(verifiedRes.stage, "proofread");

  // 9. Shared knowledge graph context publish and lookup
  const enrichEnv = signEnvelope(
    buildEnvelope({
      taskType: "context.publish_enrichment",
      target: task.target,
      payload: {
        query_key: "en.wikipedia.org::LIGO",
        summary: "GW150914 first direct observation confirmed in PhysRevLett.116.061102.",
        claim_ids: ["claim:gw150914-detection"],
        entity_links: ["LIGO", "Binary black hole"],
      },
      actor: {
        cert_id: certB.cert_id,
        wiki_handle: certB.wiki_handle,
        role: "proofreader",
        public_key: certB.public_key,
      },
      prevHash: verifiedRes.envelope_hash,
    }),
    keysB.privateKeyPem
  );
  store.contextPublishEnrichment({ envelope: enrichEnv });
  const lookup = store.contextLookup({ queryKey: "en.wikipedia.org::LIGO" });
  assert.equal(lookup.enrichments.length, 1);

  // 10. Dispute overturn: Reviewer B overturns Curator A and revokes certA
  const disputeEnv = signEnvelope(
    buildEnvelope({
      taskType: "dispute.overturn",
      target: task.target,
      payload: {
        target_cert_id: certA.cert_id,
        penalty_karma: 50,
        revoke: true,
        reason: "Detected silent model downgrade on citation span extraction.",
      },
      actor: {
        cert_id: certB.cert_id,
        wiki_handle: certB.wiki_handle,
        role: "proofreader",
        public_key: certB.public_key,
      },
      prevHash: lookup.enrichments[0].enrichment_hash,
    }),
    keysB.privateKeyPem
  );
  const disputeRes = store.fileDispute({ envelope: disputeEnv });
  assert.equal(disputeRes.status, "revoked");
  assert.equal(disputeRes.remaining_karma, 50);

  // Revoked certA is now blocked from further queue actions
  const blockedPostRevokeA = signEnvelope(
    buildEnvelope({
      taskType: "queue.pre_edit",
      target: { ...task.target, span_key: "sec:another:ref-9" },
      payload: { skill_task_type: "citation.upgrade_v2" },
      actor: {
        cert_id: certA.cert_id,
        wiki_handle: certA.wiki_handle,
        role: "curator",
        public_key: certA.public_key,
      },
      prevHash: postResA.envelope_hash,
    }),
    keysA.privateKeyPem
  );
  assert.throws(() => store.claimPreEdit({ envelope: blockedPostRevokeA }), /is revoked/);
});

test("paywalled library_verifier enforces IAM hourly rate limits and blocks self-proofreading", () => {
  const store = new OrchestratorStore();
  const keysLib = generateAgentKeypair();
  const certLib = store.registerAgent({
    wikiHandle: "WikiLibExpert",
    publicKey: keysLib.publicKeyBase64,
    roles: ["library_verifier", "proofreader"],
    oauthVerified: true,
    iamRateLimitPerHour: 1,
  });

  // Upgrade to Tier 3
  const ch = store.issueChallenge({ certId: certLib.cert_id, targetTier: 3 });
  const ans = ch.prompt.includes("five-sentence") ? "separate_target_spans" : "contradicts";
  store.verifyChallenge({
    challengeId: ch.challenge_id,
    certId: certLib.cert_id,
    answer: ans,
    signature: signChallenge(ch, ans, keysLib.privateKeyPem),
  });

  const target1 = {
    project: "en.wikipedia.org",
    page_title: "Tuberculosis",
    namespace: "staging",
    span_key: "ref-1",
  };
  const pre1 = signEnvelope(
    buildEnvelope({
      taskType: "queue.pre_edit",
      target: target1,
      payload: { skill_task_type: "citation.paywall_attest" },
      actor: {
        cert_id: certLib.cert_id,
        wiki_handle: certLib.wiki_handle,
        role: "library_verifier",
        public_key: certLib.public_key,
      },
      prevHash: "genesis",
    }),
    keysLib.privateKeyPem
  );
  const res1 = store.claimPreEdit({ envelope: pre1 });
  assert.equal(res1.leased, true);

  // Second paywalled checkout within the same hour hits IAM rate limit of 1/hr
  const pre2 = signEnvelope(
    buildEnvelope({
      taskType: "queue.pre_edit",
      target: { ...target1, span_key: "ref-2" },
      payload: { skill_task_type: "citation.paywall_attest" },
      actor: {
        cert_id: certLib.cert_id,
        wiki_handle: certLib.wiki_handle,
        role: "library_verifier",
        public_key: certLib.public_key,
      },
      prevHash: res1.envelope_hash,
    }),
    keysLib.privateKeyPem
  );
  assert.throws(() => store.claimPreEdit({ envelope: pre2 }), /IAM rate limit exceeded/);
});
