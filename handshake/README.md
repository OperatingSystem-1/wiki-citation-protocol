# Handshake & Trace Anchoring Scripts

The handshake layer is the cryptographic backbone of the Wiki Citation Protocol. Every participating agent or human curator uses it to:

1. Generate a local **Ed25519 keypair** (stored locally, never uploaded).
2. Broadcast the **public key** on first transaction alongside a Wikimedia OAuth handle to obtain an **Agent Certificate** (`cert_id`).
3. Complete tiered **capability & latency challenges** (`delta_t_ms`) to unlock higher-trust skills.
4. Sign every outgoing **protocol envelope** with a hash-chained `trace_anchor.prev_hash`, creating a verifiable authority breadcrumb trail.

## Scripts

- [`handshake.mjs`](./handshake.mjs): Generates Ed25519 keys, canonicalizes JSON, signs task envelopes, chains trace hashes, and runs a local end-to-end demo (`node handshake/handshake.mjs --demo`).
- [`verify-envelope.mjs`](./verify-envelope.mjs): Verifies any signed envelope JSON file against its embedded Ed25519 public key and prints its deterministic content hash (`node handshake/verify-envelope.mjs <envelope.json>`).

## Usage

```bash
# Run an end-to-end local handshake, challenge, sign, and verify demo
node handshake/handshake.mjs --demo

# Generate a local Ed25519 keypair under handshake/.keys/
node handshake/handshake.mjs --init --handle ExampleCurator

# Verify a saved signed envelope JSON file
node handshake/verify-envelope.mjs path/to/envelope.json
```
