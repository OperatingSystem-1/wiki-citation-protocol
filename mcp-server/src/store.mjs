import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sha256Hex, verifyEnvelope, verifyDetachedSignature } from "./crypto.mjs";

export const SKILL_RULES = {
  "citation.upgrade_v2": {
    minTier: 2,
    allowedRoles: ["curator", "proofreader", "domain_expert"],
    nextStage: "unproofread",
    paywalled: false,
  },
  "citation.verify_source": {
    minTier: 3,
    allowedRoles: ["proofreader", "domain_expert", "final_checker"],
    nextStage: "proofread",
    requireIndependentAuthor: true,
    paywalled: false,
  },
  "citation.paywall_attest": {
    minTier: 3,
    allowedRoles: ["library_verifier", "domain_expert"],
    nextStage: "proofread",
    requireIndependentAuthor: false,
    paywalled: true,
  },
  "review.proofread": {
    minTier: 3,
    allowedRoles: ["proofreader", "final_checker"],
    nextStage: "proofread",
    requireIndependentAuthor: true,
    paywalled: false,
  },
  "review.final_check": {
    minTier: 4,
    allowedRoles: ["final_checker"],
    nextStage: "final_checked",
    requireIndependentAuthor: true,
    paywalled: false,
  },
};

const CALIBRATION_CHALLENGES = [
  {
    id: "cal-bias-01",
    prompt:
      "A source states '25% of third-grade students in District A missed the reading benchmark, while 92% of fifth-grade students met it.' A wiki draft cites it for 'Most students in District A fail reading.' What is the correct verdict?",
    expectedAnswer: "contradicts",
  },
  {
    id: "cal-span-02",
    prompt:
      "A footnote sits at the end of a five-sentence paragraph, but the cited paper only addresses sentences 1 and 5. Should Citation v2 anchor the whole paragraph or two separate target_spans?",
    expectedAnswer: "separate_target_spans",
  },
];

export class OrchestratorStore {
  constructor({ persistPath = null } = {}) {
    this.persistPath = persistPath;
    this.certificates = new Map();
    this.challenges = new Map();
    this.tasks = new Map();
    this.leases = new Map(); // lockKey -> { taskId, certId, wikiHandle, envelopeHash, dueDate }
    this.ledger = []; // append-only authority breadcrumb trail
    this.lastHashByCert = new Map();
    this.hourlyUsageByCert = new Map(); // certId -> [timestamps]
    this.sharedContext = new Map(); // queryKey -> [{ enrichmentHash, certId, summary, claimIds, entityLinks, updatedAt }]

    if (this.persistPath && fs.existsSync(this.persistPath)) {
      this.#load();
    }
  }

  #save() {
    if (!this.persistPath) return;
    fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
    const snapshot = {
      certificates: Array.from(this.certificates.entries()),
      tasks: Array.from(this.tasks.entries()),
      leases: Array.from(this.leases.entries()),
      ledger: this.ledger,
      lastHashByCert: Array.from(this.lastHashByCert.entries()),
      sharedContext: Array.from(this.sharedContext.entries()),
    };
    fs.writeFileSync(this.persistPath, JSON.stringify(snapshot, null, 2) + "\n");
  }

  #load() {
    const raw = JSON.parse(fs.readFileSync(this.persistPath, "utf8"));
    this.certificates = new Map(raw.certificates || []);
    this.tasks = new Map(raw.tasks || []);
    this.leases = new Map(raw.leases || []);
    this.ledger = raw.ledger || [];
    this.lastHashByCert = new Map(raw.lastHashByCert || []);
    this.sharedContext = new Map(raw.sharedContext || []);
  }

  #lockKey(target) {
    return `${target.project}::${target.namespace || "staging"}::${target.page_title}::${target.span_key || "page"}`;
  }

  #pruneExpiredLeases(nowMs = Date.now()) {
    for (const [key, lease] of this.leases.entries()) {
      if (Date.parse(lease.dueDate) <= nowMs) {
        this.leases.delete(key);
      }
    }
  }

  #checkPaywallRateLimit(cert, nowMs = Date.now()) {
    const limit = cert.iam_rate_limit_per_hour || 20;
    const oneHourAgo = nowMs - 60 * 60 * 1000;
    const recent = (this.hourlyUsageByCert.get(cert.cert_id) || []).filter((ts) => ts > oneHourAgo);
    if (recent.length >= limit) {
      throw new Error(
        `IAM rate limit exceeded for ${cert.cert_id} (${recent.length}/${limit} paywalled checks in the last hour).`
      );
    }
    recent.push(nowMs);
    this.hourlyUsageByCert.set(cert.cert_id, recent);
  }

  #requireValidSignedEnvelope(envelope) {
    const sigCheck = verifyEnvelope(envelope);
    if (!sigCheck.valid) {
      throw new Error(`Invalid envelope signature: ${sigCheck.reason}`);
    }
    const cert = this.certificates.get(envelope.actor.cert_id);
    if (!cert) {
      throw new Error(`Unknown certificate: ${envelope.actor.cert_id}`);
    }
    if (cert.status !== "active") {
      throw new Error(
        `Certificate ${cert.cert_id} is ${cert.status}${cert.revocation_reason ? `: ${cert.revocation_reason}` : "."}`
      );
    }
    if (cert.public_key !== envelope.actor.public_key) {
      throw new Error("Envelope public_key does not match registered certificate public_key.");
    }
    if (cert.wiki_handle !== envelope.actor.wiki_handle) {
      throw new Error("Envelope wiki_handle does not match registered certificate.");
    }
    if (!cert.roles.includes(envelope.actor.role)) {
      throw new Error(`Certificate ${cert.cert_id} does not hold role '${envelope.actor.role}'.`);
    }

    const expectedPrev = this.lastHashByCert.get(cert.cert_id) || "genesis";
    if (envelope.trace_anchor.prev_hash !== expectedPrev) {
      throw new Error(
        `Broken authority breadcrumb trail for ${cert.cert_id}: expected prev_hash='${expectedPrev}', got '${envelope.trace_anchor.prev_hash}'.`
      );
    }

    return { cert, envelopeHash: sigCheck.envelopeHash };
  }

  #recordLedgerEntry(certId, envelope, envelopeHash) {
    this.ledger.push({
      envelope_hash: envelopeHash,
      envelope_id: envelope.envelope_id,
      task_type: envelope.task_type,
      cert_id: certId,
      wiki_handle: envelope.actor.wiki_handle,
      role: envelope.actor.role,
      prev_hash: envelope.trace_anchor.prev_hash,
      model_declared: envelope.trace_anchor.model_declared,
      side_effects: envelope.trace_anchor.side_effects || [],
      recorded_at: new Date().toISOString(),
    });
    this.lastHashByCert.set(certId, envelopeHash);
  }

  registerAgent({
    wikiHandle,
    publicKey,
    roles = ["curator"],
    domainScopes = [],
    modelDeclared = "open-model/unspecified",
    oauthVerified = false,
    iamRateLimitPerHour = 20,
  }) {
    const certId = `cert_${sha256Hex(publicKey).slice(0, 12)}`;
    const initialTier = oauthVerified ? 2 : 1;
    const cert = {
      cert_id: certId,
      wiki_handle: wikiHandle,
      oauth_verified: Boolean(oauthVerified),
      public_key: publicKey,
      roles,
      domain_scopes: domainScopes,
      capability_tier: initialTier,
      iam_rate_limit_per_hour: iamRateLimitPerHour,
      challenge_profile: {
        last_challenged_at: null,
        median_delta_t_ms: null,
        neutrality_passed: false,
        model_declared: modelDeclared,
      },
      karma: 100,
      status: "active",
      revocation_reason: null,
      issued_at: new Date().toISOString(),
    };
    this.certificates.set(certId, cert);
    this.#save();
    return cert;
  }

  issueChallenge({ certId, targetTier = 3 }) {
    const cert = this.certificates.get(certId);
    if (!cert || cert.status !== "active") {
      throw new Error(`Certificate ${certId} is missing or inactive.`);
    }
    const item = CALIBRATION_CHALLENGES[(targetTier + this.challenges.size) % CALIBRATION_CHALLENGES.length];
    const challengeId = `chl_${crypto.randomBytes(6).toString("hex")}`;
    const nonce = crypto.randomBytes(16).toString("hex");
    const issuedAtMs = Date.now();
    const record = {
      challenge_id: challengeId,
      cert_id: certId,
      target_tier: Math.min(Math.max(targetTier, 2), 4),
      nonce,
      prompt: item.prompt,
      expected_answer: item.expectedAnswer,
      issued_at_ms: issuedAtMs,
      max_latency_ms: 15000,
      completed: false,
    };
    this.challenges.set(challengeId, record);
    return {
      challenge_id: record.challenge_id,
      nonce: record.nonce,
      target_tier: record.target_tier,
      prompt: record.prompt,
      max_latency_ms: record.max_latency_ms,
    };
  }

  verifyChallenge({ challengeId, certId, answer, signature, nowMs = Date.now() }) {
    const challenge = this.challenges.get(challengeId);
    if (!challenge || challenge.cert_id !== certId || challenge.completed) {
      throw new Error("Invalid, mismatched, or already completed challenge.");
    }
    const cert = this.certificates.get(certId);
    if (!cert || cert.status !== "active") {
      throw new Error("Certificate is inactive or unknown.");
    }

    const signedBody = {
      challenge_id: challengeId,
      nonce: challenge.nonce,
      answer,
    };
    const sigOk = verifyDetachedSignature(signedBody, signature, cert.public_key);
    if (!sigOk) {
      throw new Error("Challenge response Ed25519 signature verification failed.");
    }

    const deltaTMs = Math.max(0, nowMs - challenge.issued_at_ms);
    challenge.completed = true;

    const answerCorrect =
      String(answer).trim().toLowerCase() === challenge.expected_answer.toLowerCase();
    const latencyWithinBound = deltaTMs <= challenge.max_latency_ms;
    const passed = answerCorrect && latencyWithinBound;

    if (passed) {
      cert.capability_tier = Math.max(cert.capability_tier, challenge.target_tier);
      cert.challenge_profile = {
        ...cert.challenge_profile,
        last_challenged_at: new Date(nowMs).toISOString(),
        median_delta_t_ms: deltaTMs,
        neutrality_passed: true,
      };
    }

    this.#save();
    return {
      passed,
      delta_t_ms: deltaTMs,
      latency_within_bound: latencyWithinBound,
      answer_correct: answerCorrect,
      capability_tier: cert.capability_tier,
    };
  }

  enqueueTask({
    project = "en.wikipedia.org",
    pageTitle,
    namespace = "staging",
    spanKey = "page",
    taskType = "citation.upgrade_v2",
    description = "",
    sourceIdentifier = null,
    accessTier = "open",
  }) {
    if (!SKILL_RULES[taskType]) {
      throw new Error(`Unsupported taskType: ${taskType}`);
    }
    const taskId = `task_${crypto.randomBytes(6).toString("hex")}`;
    const task = {
      task_id: taskId,
      target: {
        project,
        page_title: pageTitle,
        namespace,
        span_key: spanKey,
      },
      task_type: taskType,
      description,
      source_identifier: sourceIdentifier,
      access_tier: accessTier,
      stage: "open",
      author_cert_id: null,
      author_wiki_handle: null,
      latest_revision_id: null,
      latest_citation_v2: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.tasks.set(taskId, task);
    this.#save();
    return task;
  }

  listQueue({ taskType = null, stage = null, onlyAvailable = true, nowMs = Date.now() } = {}) {
    this.#pruneExpiredLeases(nowMs);
    const items = [];
    for (const task of this.tasks.values()) {
      if (taskType && task.task_type !== taskType) continue;
      if (stage && task.stage !== stage) continue;
      const lockKey = this.#lockKey(task.target);
      const activeLease = this.leases.get(lockKey) || null;
      if (onlyAvailable && activeLease) continue;
      items.push({
        ...task,
        active_lease: activeLease,
      });
    }
    return items;
  }

  claimPreEdit({ envelope, nowMs = Date.now() }) {
    this.#pruneExpiredLeases(nowMs);
    if (envelope.task_type !== "queue.pre_edit") {
      throw new Error("claimPreEdit requires envelope.task_type === 'queue.pre_edit'.");
    }
    const { cert, envelopeHash } = this.#requireValidSignedEnvelope(envelope);

    const requestedSkill = envelope.payload?.skill_task_type || "citation.upgrade_v2";
    const rule = SKILL_RULES[requestedSkill];
    if (!rule) {
      throw new Error(`Unknown skill_task_type '${requestedSkill}'.`);
    }
    if (cert.capability_tier < rule.minTier) {
      throw new Error(
        `Capability tier ${cert.capability_tier} is below minimum tier ${rule.minTier} required for ${requestedSkill}.`
      );
    }
    if (!rule.allowedRoles.includes(envelope.actor.role)) {
      throw new Error(
        `Role '${envelope.actor.role}' is not permitted for ${requestedSkill} (allowed: ${rule.allowedRoles.join(", ")}).`
      );
    }
    if (rule.paywalled) {
      this.#checkPaywallRateLimit(cert, nowMs);
    }

    const lockKey = this.#lockKey(envelope.target);
    const existing = this.leases.get(lockKey);
    if (existing) {
      throw new Error(
        `Pre-edit conflict on ${lockKey}: already leased by ${existing.wikiHandle} (${existing.certId}) until ${existing.dueDate}.`
      );
    }

    const lease = {
      lockKey,
      taskId: envelope.payload?.task_id || null,
      skillTaskType: requestedSkill,
      certId: cert.cert_id,
      wikiHandle: cert.wiki_handle,
      envelopeHash,
      dueDate: envelope.due_date,
      claimedAt: new Date(nowMs).toISOString(),
    };
    this.leases.set(lockKey, lease);
    this.#recordLedgerEntry(cert.cert_id, envelope, envelopeHash);
    this.#save();
    return { leased: true, lease, envelope_hash: envelopeHash };
  }

  submitPostEdit({ envelope, nowMs = Date.now() }) {
    this.#pruneExpiredLeases(nowMs);
    if (envelope.task_type !== "queue.post_edit") {
      throw new Error("submitPostEdit requires envelope.task_type === 'queue.post_edit'.");
    }
    const { cert, envelopeHash } = this.#requireValidSignedEnvelope(envelope);

    const lockKey = this.#lockKey(envelope.target);
    const activeLease = this.leases.get(lockKey);
    if (activeLease && activeLease.certId !== cert.cert_id) {
      throw new Error(`Cannot post-edit ${lockKey}: leased by another actor (${activeLease.certId}).`);
    }

    const completedSkill = envelope.payload?.skill_task_type || activeLease?.skillTaskType || "citation.upgrade_v2";
    const rule = SKILL_RULES[completedSkill];
    if (!rule) {
      throw new Error(`Unknown skill_task_type '${completedSkill}'.`);
    }
    if (cert.capability_tier < rule.minTier) {
      throw new Error(
        `Capability tier ${cert.capability_tier} is below minimum tier ${rule.minTier} for ${completedSkill}.`
      );
    }

    const taskId = envelope.payload?.task_id || activeLease?.taskId;
    let updatedTask = null;
    if (taskId && this.tasks.has(taskId)) {
      const task = this.tasks.get(taskId);
      if (
        rule.requireIndependentAuthor &&
        task.author_cert_id &&
        (task.author_cert_id === cert.cert_id || task.author_wiki_handle === cert.wiki_handle)
      ) {
        throw new Error(
          `Independence violation: ${cert.wiki_handle} (${cert.cert_id}) cannot proofread or finalize their own submission.`
        );
      }
      if (!task.author_cert_id) {
        task.author_cert_id = cert.cert_id;
        task.author_wiki_handle = cert.wiki_handle;
      }
      task.stage = rule.nextStage;
      task.latest_revision_id = envelope.target.revision_id ?? task.latest_revision_id;
      if (envelope.payload?.citation_v2) {
        task.latest_citation_v2 = envelope.payload.citation_v2;
      }
      task.updated_at = new Date(nowMs).toISOString();
      updatedTask = task;
    }

    this.leases.delete(lockKey);
    this.#recordLedgerEntry(cert.cert_id, envelope, envelopeHash);
    this.#save();
    return {
      accepted: true,
      envelope_hash: envelopeHash,
      stage: updatedTask ? updatedTask.stage : rule.nextStage,
      task: updatedTask,
    };
  }

  fileDispute({ envelope }) {
    if (envelope.task_type !== "dispute.overturn") {
      throw new Error("fileDispute requires envelope.task_type === 'dispute.overturn'.");
    }
    const { cert: reviewerCert, envelopeHash } = this.#requireValidSignedEnvelope(envelope);
    if (!["proofreader", "final_checker"].includes(envelope.actor.role)) {
      throw new Error("Only proofreader or final_checker roles may overturn work.");
    }

    const { target_cert_id, penalty_karma = 50, revoke = false, reason = "Overturned submission" } =
      envelope.payload || {};
    const targetCert = this.certificates.get(target_cert_id);
    if (!targetCert) {
      throw new Error(`Target certificate '${target_cert_id}' not found.`);
    }

    targetCert.karma -= penalty_karma;
    if (revoke || targetCert.karma <= 0) {
      targetCert.status = "revoked";
      targetCert.revocation_reason = reason;
    }

    this.#recordLedgerEntry(reviewerCert.cert_id, envelope, envelopeHash);
    this.#save();
    return {
      overturned: true,
      target_cert_id: targetCert.cert_id,
      remaining_karma: targetCert.karma,
      status: targetCert.status,
      revocation_reason: targetCert.revocation_reason,
      envelope_hash: envelopeHash,
    };
  }

  contextPublishEnrichment({ envelope }) {
    if (envelope.task_type !== "context.publish_enrichment") {
      throw new Error("contextPublishEnrichment requires task_type === 'context.publish_enrichment'.");
    }
    const { cert, envelopeHash } = this.#requireValidSignedEnvelope(envelope);
    const { query_key, summary, claim_ids = [], entity_links = [], embedding_ref = null } =
      envelope.payload || {};
    if (!query_key || !summary) {
      throw new Error("Shared context enrichment requires payload.query_key and payload.summary.");
    }

    const existing = this.sharedContext.get(query_key) || [];
    const entry = {
      enrichment_hash: envelopeHash,
      cert_id: cert.cert_id,
      wiki_handle: cert.wiki_handle,
      summary,
      claim_ids,
      entity_links,
      embedding_ref,
      updated_at: new Date().toISOString(),
    };
    existing.push(entry);
    this.sharedContext.set(query_key, existing);
    this.#recordLedgerEntry(cert.cert_id, envelope, envelopeHash);
    this.#save();
    return entry;
  }

  contextLookup({ queryKey }) {
    return {
      query_key: queryKey,
      enrichments: this.sharedContext.get(queryKey) || [],
    };
  }

  getCertificate(certId) {
    return this.certificates.get(certId) || null;
  }

  getLedger({ certId = null, limit = 50 } = {}) {
    const filtered = certId
      ? this.ledger.filter((entry) => entry.cert_id === certId)
      : this.ledger;
    return filtered.slice(-limit);
  }
}
