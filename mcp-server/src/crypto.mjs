/**
 * Shared cryptographic and canonicalization primitives re-exported from the
 * zero-dependency handshake reference implementation.
 */

import crypto from "node:crypto";
import {
  canonicalJson,
  sha256Hex,
  generateAgentKeypair,
  signEnvelope,
  verifyEnvelope,
  buildEnvelope,
} from "../../handshake/handshake.mjs";

export {
  canonicalJson,
  sha256Hex,
  generateAgentKeypair,
  signEnvelope,
  verifyEnvelope,
  buildEnvelope,
};

export function verifyDetachedSignature(payloadObject, signatureBase64, publicKeyBase64) {
  try {
    const publicKey = crypto.createPublicKey({
      key: Buffer.from(publicKeyBase64, "base64"),
      format: "der",
      type: "spki",
    });
    const canonical = canonicalJson(payloadObject);
    return crypto.verify(
      null,
      Buffer.from(canonical, "utf8"),
      publicKey,
      Buffer.from(signatureBase64, "base64")
    );
  } catch {
    return false;
  }
}
