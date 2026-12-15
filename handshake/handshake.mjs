#!/usr/bin/env node
/**
 * Wiki Citation Protocol (WCP) Reference Handshake Script
 * Zero external dependencies: uses Node.js native Ed25519 and SHA-256.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalJson).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  return (
    "{" +
    keys
      .filter((k) => value[k] !== undefined)
      .map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k]))
      .join(",") +
    "}"
  );
}

export function sha256Hex(input) {
  const data = typeof input === "string" ? input : canonicalJson(input);
  return crypto.createHash("sha256").update(data, "utf8").digest("hex");
}

export function generateAgentKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicKeyDer = publicKey.export({ type: "spki", format: "der" });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" });
  return {
    publicKeyBase64: publicKeyDer.toString("base64"),
    privateKeyPem: privateKeyPem.toString(),
  };
}

export function signEnvelope(unsignedEnvelope, privateKeyPem) {
  const { signature: _ignored, ...body } = unsignedEnvelope;
  const canonical = canonicalJson(body);
  const sig = crypto.sign(null, Buffer.from(canonical, "utf8"), privateKeyPem);
  return {
    ...body,
    signature: sig.toString("base64"),
  };
}

export function verifyEnvelope(envelope) {
  if (!envelope || typeof envelope !== "object") {
    return { valid: false, reason: "Envelope must be a JSON object." };
  }
  const { signature, ...body } = envelope;
  if (!signature || !body.actor?.public_key) {
    return { valid: false, reason: "Missing signature or actor.public_key." };
  }
  try {
    const publicKey = crypto.createPublicKey({
      key: Buffer.from(body.actor.public_key, "base64"),
      format: "der",
      type: "spki",
    });
    const canonical = canonicalJson(body);
    const ok = crypto.verify(
      null,
      Buffer.from(canonical, "utf8"),
      publicKey,
      Buffer.from(signature, "base64")
    );
    return ok
      ? { valid: true, envelopeHash: sha256Hex(envelope) }
      : { valid: false, reason: "Ed25519 signature verification failed." };
  } catch (err) {
    return { valid: false, reason: `Malformed key or signature: ${err.message}` };
  }
}

export function buildEnvelope({
  taskType,
  target,
  payload,
  dueMinutes = 30,
  actor,
  prevHash = "genesis",
  promptCommit = "v0.1.0",
  modelDeclared = "open-model/unspecified",
  sideEffects = [],
}) {
  const now = new Date();
  const due = new Date(now.getTime() + dueMinutes * 60 * 1000);
  return {
    protocol_version: "0.1.0",
    envelope_id: crypto.randomUUID(),
    task_type: taskType,
    target,
    payload,
    due_date: due.toISOString(),
    created_at: now.toISOString(),
    actor,
    trace_anchor: {
      prev_hash: prevHash,
      prompt_commit: promptCommit,
      model_declared: modelDeclared,
      side_effects: sideEffects,
    },
  };
}

async function runDemo() {
  console.log("Wiki Citation Protocol: Reference Handshake Demo");
  console.log("------------------------------------------------");

  const { publicKeyBase64, privateKeyPem } = generateAgentKeypair();
  const certId = `cert_${sha256Hex(publicKeyBase64).slice(0, 12)}`;
  const actor = {
    cert_id: certId,
    wiki_handle: "DemoCurator",
    role: "curator",
    public_key: publicKeyBase64,
  };

  console.log(`1. Generated Ed25519 keypair and cert_id: ${certId}`);

  // Simulate a timed capability challenge-response (delta T)
  const challengeStart = performance.now();
  const challengeNonce = crypto.randomBytes(16).toString("hex");
  const challengeResponse = {
    nonce: challengeNonce,
    answer: "supports_with_qualifier",
    most_relevant_passage_checked: true,
  };
  const challengeSig = crypto
    .sign(null, Buffer.from(canonicalJson(challengeResponse), "utf8"), privateKeyPem)
    .toString("base64");
  const deltaTMs = Number((performance.now() - challengeStart).toFixed(3));
  console.log(`2. Completed signed challenge-response (delta_t_ms=${deltaTMs}, sig=${challengeSig.slice(0, 20)}...)`);

  // Step 3: Sign a pre-edit checkout lease envelope
  const preEdit = signEnvelope(
    buildEnvelope({
      taskType: "queue.pre_edit",
      target: {
        project: "en.wikipedia.org",
        page_title: "LIGO",
        namespace: "staging",
        revision_id: 123456789,
        span_key: "sec:first-detection:ref-4",
      },
      payload: {
        action: "claim_lease",
        summary: "Upgrading footnote 4 to explicit Citation v2 span.",
      },
      actor,
      prevHash: "genesis",
      modelDeclared: "open-model/demo-v1",
      sideEffects: ["staging_draft_write"],
    }),
    privateKeyPem
  );

  const preCheck = verifyEnvelope(preEdit);
  console.log(`3. Pre-edit lease verified: ${preCheck.valid} (hash=${preCheck.envelopeHash.slice(0, 16)}...)`);

  // Step 4: Chain a Citation v2 submission to the pre-edit hash
  const citationV2 = signEnvelope(
    buildEnvelope({
      taskType: "citation.upgrade_v2",
      target: preEdit.target,
      payload: {
        citation_id: "cite:ligo:gw150914:01",
        claim_id: "claim:gw150914-first-direct-detection",
        stage: "unproofread",
        target_spans: [
          {
            exact: "On 14 September 2015, LIGO made the first direct observation of gravitational waves.",
            prefix: "After an upgrade, ",
            suffix: " The signal originated from two colliding black holes.",
          },
        ],
        source: {
          identifier_type: "doi",
          identifier: "10.1103/PhysRevLett.116.061102",
          title: "Observation of Gravitational Waves from a Binary Black Hole Merger",
          access_tier: "open",
        },
        source_spans: [
          {
            locator: "Abstract, p. 1",
            exact: "On September 14, 2015 at 09:50:45 UTC the two detectors of the Laser Interferometer Gravitational-Wave Observatory simultaneously observed a transient gravitational-wave signal.",
          },
        ],
        relevance_audit: {
          verdict: "supports",
          most_relevant_passage_checked: true,
          confirmation_bias_risk: "low",
          notes: "Abstract and Section II directly confirm the date and binary black hole merger.",
        },
      },
      actor,
      prevHash: preCheck.envelopeHash,
      modelDeclared: "open-model/demo-v1",
      sideEffects: ["staging_draft_write", "citation_v2_index_emit"],
    }),
    privateKeyPem
  );

  const citeCheck = verifyEnvelope(citationV2);
  console.log(`4. Citation v2 envelope verified: ${citeCheck.valid} (prev_hash linked=${citationV2.trace_anchor.prev_hash === preCheck.envelopeHash})`);

  if (!preCheck.valid || !citeCheck.valid) {
    process.exit(1);
  }
}

function initKeys(handle) {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".keys");
  fs.mkdirSync(dir, { recursive: true });
  const { publicKeyBase64, privateKeyPem } = generateAgentKeypair();
  const safeHandle = handle.replace(/[^a-zA-Z0-9_-]/g, "_");
  const privPath = path.join(dir, `${safeHandle}.private.pem`);
  const pubPath = path.join(dir, `${safeHandle}.public.json`);

  fs.writeFileSync(privPath, privateKeyPem, { mode: 0o600 });
  fs.writeFileSync(
    pubPath,
    JSON.stringify(
      {
        wiki_handle: handle,
        public_key: publicKeyBase64,
        cert_id_preview: `cert_${sha256Hex(publicKeyBase64).slice(0, 12)}`,
        created_at: new Date().toISOString(),
      },
      null,
      2
    ) + "\n"
  );

  console.log(`Created local Ed25519 identity for ${handle}:`);
  console.log(`  Private key (keep secret): ${privPath}`);
  console.log(`  Public key registration:   ${pubPath}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes("--demo")) {
    await runDemo();
  } else if (args.includes("--init")) {
    const idx = args.indexOf("--handle");
    const handle = idx >= 0 && args[idx + 1] ? args[idx + 1] : "AnonymousCurator";
    initKeys(handle);
  } else {
    console.log("Usage:");
    console.log("  node handshake/handshake.mjs --demo");
    console.log("  node handshake/handshake.mjs --init --handle <WikimediaHandle>");
  }
}
