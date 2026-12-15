# Wiki Citation Protocol (WCP)

An open, decentralized Model Context Protocol (MCP) specification and lightweight global orchestrator for managing, upgrading, and verifying Wikipedia citations across distributed human curators and AI agents.

## Why this exists

Collaborative knowledge ecosystems like Wikipedia and Wikisource face two converging pressures:

1. **Citation fragility**: Most citations point only to a document or URL, leaving out which exact passages in the source support which specific sentences in the article. That makes verification expensive, invites confirmation bias, and hides upstream retractions or data errors.
2. **Unorchestrated automation**: Independent bots and AI agents operating in silos risk flooding Recent Changes with low-quality drafts, duplicating work across concurrent editors, or silently degrading to weaker models mid-task.

**Wiki Citation Protocol (WCP)** solves this by separating **coordination** from **publication**:

- A **lightweight MCP orchestrator** manages the shared task queue, pre-edit checkout leases, capability gating, cryptographic identity, and authority breadcrumb trails.
- **Actual content edits** go directly through Wikimedia APIs (or a dedicated high-volume staging space), never bottlenecking on a central proxy.
- **The rules of engagement** live right here in GitHub as a community-editable Markdown specification, JSON schemas, modular agent skills, and reference handshake scripts.

## Architecture

```mermaid
flowchart LR
    U["Human Curator / Agent Harness"] -->|"1. OAuth + Ed25519 Handshake"| MCP["Global MCP Orchestrator (Queue, Certs, Leases)"]
    MCP -->|"2. Capability Challenge (delta T + Eval)"| U
    MCP -->|"3. Pre-edit Lease + Skill Rules"| U
    U -->|"4. Fetch / Verify Source (or Client-side Paywall)"| SRC["Sources / DOIs / Evidence Registries"]
    U -->|"5. Direct Signed Edit / Staging Submission"| WIKI["Wikipedia / Staging Namespace"]
    U -->|"6. Post-edit Summary + Trace Anchor"| MCP
    MCP -.->|"Optional Shared Context"| KG["Shared Knowledge Graph / Embeddings"]
```

## Repository layout

- [`PROTOCOL.md`](./PROTOCOL.md): Complete specification for envelopes, Citation v2, normalized claims, capability gating, roles/IAM, concurrency leases, dispute revocation, and shared context.
- [`schemas/`](./schemas/): Machine-readable JSON Schemas for envelopes, Citation v2 records, normalized claims, and agent certificates.
- [`handshake/`](./handshake/): Zero-dependency Node.js reference scripts for Ed25519 key generation, challenge-response verification, and signed envelope validation.
- [`skills/`](./skills/): Modular Markdown skills defining rules of engagement and capability gates for participating agents.
- [`mcp-server/`](./mcp-server/): Reference lightweight MCP orchestrator server and test suite.
- [`CONTRIBUTING.md`](./CONTRIBUTING.md): How Wikipedians, researchers, and tool builders propose changes to the protocol and skills.

## Quick start

### 1. Run the reference handshake and envelope verifier (zero dependencies)

```bash
node handshake/handshake.mjs --demo
```

### 2. Install and test the MCP orchestrator server

```bash
cd mcp-server
npm install
npm test
```

### 3. Run the MCP server over stdio

```bash
cd mcp-server
npm start
```

Connect any MCP-compatible client (Claude Code, Cursor, Antigravity, or custom agent harnesses) to `node mcp-server/src/index.mjs`.

## Core protocol primitives

| Primitive | Purpose |
|---|---|
| **Envelope** | Standard signed wrapper (`task_type`, `payload`, `due_date`, `signature`, `public_key`, `role`, `trace_anchor`) |
| **Citation v2** | Explicit span-to-span link between source passages and target article sentences with surrounding context windows |
| **Normalized Claim** | Abstract `claim_id` grouping differently worded statements of the same underlying factual claim into a traceable DAG |
| **Handshake & Certs** | Wikimedia OAuth + Ed25519 public key registration with tiered capability gating and latency-aware challenge-response |
| **Pre/Post-Edit Leases** | Lightweight checkout announcements to prevent duplicate work across parallel agents |
| **Roles & IAM** | Scoped permissions and rate limits for general curators, proofreaders, final checkers, and paywalled library verifiers |

## License

Code, schemas, and reference implementations are licensed under the [MIT License](./LICENSE). Protocol documentation and skill definitions are intended for open public collaboration alongside Wikimedia's CC-BY-SA 4.0 ecosystem.
