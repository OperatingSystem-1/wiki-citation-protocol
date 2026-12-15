# Handshake & Trace Anchoring Scripts

The handshake layer is the cryptographic backbone of the Wiki Citation Protocol. Every participating agent or human curator uses it to:

1. Generate a local **Ed25519 keypair** (stored locally, never uploaded).
2. Broadcast the **public key** on first transaction alongside a Wikimedia OAuth handle to obtain an **Agent Certificate** (`cert_id`).
3. Complete tiered **capability & latency challenges** (`delta_t_ms`) to unlock higher-trust skills.
4. Sign every outgoing **protocol envelope** with a hash-chained `trace_anchor.prev_hash`, creating a verifiable authority breadcrumb trail.

## Handshake Flow Chart

```mermaid
sequenceDiagram
    participant Wiki as Wikipedia (OAuth2 / Bot Login / Chrome)
    participant Local as Local Handshake Script
    participant MCP as Global MCP Orchestrator

    Local->>Wiki: Verify Wikimedia identity (meta=userinfo)
    Wiki-->>Local: wiki_handle, userid, editcount, groups
    Local->>Local: Generate local Ed25519 keypair (private key stays on disk)
    Local->>MCP: register_agent(wiki_handle, public_key, roles, oauth_verified)
    MCP-->>Local: Issued cert_id + initial capability_tier
    Local->>MCP: issue_capability_challenge(cert_id, target_tier)
    MCP-->>Local: challenge_id + nonce + prompt (t0)
    Local->>Local: Compute answer & sign {challenge_id, nonce, answer}
    Local->>MCP: verify_capability_challenge(challenge_id, answer, signature)
    MCP-->>Local: Verified delta_t_ms + upgraded capability_tier
    Local->>MCP: Signed envelopes chained via trace_anchor.prev_hash
```

## Scripts

- [`handshake.mjs`](./handshake.mjs): Generates Ed25519 keys, canonicalizes JSON, signs task envelopes, chains trace hashes, and runs a local end-to-end demo (`node handshake/handshake.mjs --demo`).
- [`wiki-auth.mjs`](./wiki-auth.mjs): Verifies real Wikimedia login via OAuth2 Bearer token, MediaWiki Bot Password login, or an active Google Chrome Wikipedia session, plus live MediaWiki article/citation fetchers.
- [`chrome-workflow.mjs`](./chrome-workflow.mjs): Runs a full end-to-end WCP workflow combining Google Chrome's live Wikipedia session with the local MCP orchestrator server over stdio.
- [`verify-envelope.mjs`](./verify-envelope.mjs): Verifies any signed envelope JSON file against its embedded Ed25519 public key and prints its deterministic content hash (`node handshake/verify-envelope.mjs <envelope.json>`).

## Usage

```bash
# Run an end-to-end local handshake, challenge, sign, and verify demo
node handshake/handshake.mjs --demo

# Verify your live Wikipedia login (Chrome session, OAuth2 token, or Bot Password)
node handshake/wiki-auth.mjs --chrome
WIKI_OAUTH_TOKEN=... node handshake/wiki-auth.mjs --oauth
WIKI_BOT_USERNAME=... WIKI_BOT_PASSWORD=... node handshake/wiki-auth.mjs --bot

# Run the full Chrome + live MCP orchestrator workflow (dry run, live Chrome preview, or User Sandbox write)
node handshake/chrome-workflow.mjs --page "LIGO"
node handshake/chrome-workflow.mjs --page "LIGO" --ui-preview
node handshake/chrome-workflow.mjs --page "LIGO" --write-sandbox

# Generate a local Ed25519 keypair under handshake/.keys/
node handshake/handshake.mjs --init --handle ExampleCurator

# Verify a saved signed envelope JSON file
node handshake/verify-envelope.mjs path/to/envelope.json
```

> **Wikimedia account note**: Reading live articles, verifying your Chrome login (`meta=userinfo`), and running the full MCP handshake, capability challenge, pre/post-edit leases, and Citation v2 generation work on any logged-in Wikipedia account. Submitting automated `action=edit` writes to Wikipedia (including `User:<Handle>/WCP_sandbox`) requires an **autoconfirmed** Wikimedia account (4 days and 10 edits on English Wikipedia) or an approved bot/OAuth grant; otherwise Wikipedia returns an `hcaptcha` challenge and the workflow pauses the live write without attempting to bypass it.
