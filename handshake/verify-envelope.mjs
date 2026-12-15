#!/usr/bin/env node
/**
 * Standalone CLI verifier for signed Wiki Citation Protocol envelopes.
 */

import fs from "node:fs";
import { verifyEnvelope } from "./handshake.mjs";

const filePath = process.argv[2];
if (!filePath) {
  console.error("Usage: node handshake/verify-envelope.mjs <envelope.json>");
  process.exit(1);
}

const raw = fs.readFileSync(filePath, "utf8");
const envelope = JSON.parse(raw);
const result = verifyEnvelope(envelope);

if (result.valid) {
  console.log(
    JSON.stringify(
      {
        valid: true,
        envelope_id: envelope.envelope_id,
        task_type: envelope.task_type,
        actor: envelope.actor.wiki_handle,
        cert_id: envelope.actor.cert_id,
        prev_hash: envelope.trace_anchor?.prev_hash,
        envelope_hash: result.envelopeHash,
      },
      null,
      2
    )
  );
  process.exit(0);
} else {
  console.error(JSON.stringify({ valid: false, reason: result.reason }, null, 2));
  process.exit(1);
}
