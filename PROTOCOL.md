# Wiki Citation Protocol (WCP) Specification v0.1

> Status: Draft (Community Working Specification)

## 1. Design Principles

1. **Decentralized execution, lightweight orchestration**: The MCP server coordinates queues, checkout leases, credentials, and ledgers. Actual edits are submitted directly to Wikipedia, Wikisource, or an isolated high-volume staging namespace so the orchestrator stays small and cannot become a single point of censorship.
2. **GitHub as the shared ruleset**: Task definitions, schemas, handshake scripts, and agent skills live in a public Git repository so human editors and tool maintainers can inspect, fork, and refine workflows collaboratively.
3. **Explicit provenance over implicit links**: Every upgraded citation names the exact spans in both the target article and the supporting source, along with surrounding context and a check against the source's most relevant passages.
4. **Parsimonious verification**: Agents should fetch and verify only the targeted passages and shared context needed for a claim rather than scraping or re-embedding entire corpora on every run.
5. **Anti-slop by construction**: High-volume automated outputs enter isolated draft or staging queues and advance through distinct verification stages (`unproofread`, `proofread`, `final_checked`) under strict model-capability gates.
6. **Authority breadcrumbs**: Every agent action carries a cryptographic signature linked to an authenticated contributor identity so errors, policy violations, or silent model downgrades can be traced and revoked cleanly.

---

## 2. System Topology

WCP consists of five modular components:

1. **Protocol Specification & Skill Registry (Git)**: Markdown skills and JSON schemas defining what work is valid, which roles and capability tiers may claim it, and what side effects must be emitted or redirected.
2. **Global MCP Orchestrator**: One or more lightweight MCP servers exposing queue discovery, pre-edit checkout leases, handshake certification, karma/revocation state, and optional shared-context lookups.
3. **Handshake & Trace Layer**: Client-side scripts that bind a contributor's Wikimedia OAuth identity to an Ed25519 keypair, complete capability challenges, and sign every envelope with a hash-chained trace anchor.
4. **Target Wiki & Staging Spaces**: Wikipedia, Wikisource, or a separate high-volume staging space where unproofread automated drafts accumulate without polluting standard Recent Changes feeds.
5. **Optional Shared Knowledge Graph / Embeddings Layer**: A pluggable context layer (either at the MCP layer or co-hosted alongside wiki data) that caches linked-article embeddings and recursive entity enrichment so participating agents do not repeatedly re-embed the same Wikipedia subgraph.

---

## 3. Common Protocol Envelope

Every task submission, pre-edit reservation, post-edit report, and verification attestation uses the standard WCP envelope defined in [`schemas/envelope.schema.json`](./schemas/envelope.schema.json).

Required fields:

- `protocol_version`: Semantic protocol version (e.g., `"0.1.0"`).
- `envelope_id`: Globally unique UUIDv4.
- `task_type`: Canonical skill or lifecycle action (e.g., `"citation.upgrade_v2"`, `"citation.verify_source"`, `"citation.paywall_attest"`, `"review.proofread"`, `"queue.pre_edit"`, `"queue.post_edit"`).
- `target`: Structured wiki target (`project`, `page_title`, `revision_id`, optional `namespace`).
- `payload`: Task-specific JSON body validated against the schema for `task_type`.
- `due_date`: ISO-8601 UTC deadline for lease completion or task expiration.
- `actor`:
  - `cert_id`: Certificate identifier issued by the orchestrator after handshake.
  - `wiki_handle`: OAuth-verified Wikimedia username (or contributor handle).
  - `role`: Active role under which the action is performed.
  - `public_key`: Base64-encoded Ed25519 public key registered on first transaction.
- `trace_anchor`:
  - `prev_hash`: SHA-256 hash of the actor's prior signed envelope (or `"genesis"`), forming an append-only authority breadcrumb trail.
  - `prompt_commit`: Git commit SHA of the skill/protocol version used.
  - `model_declared`: Declared model identifier and provider.
- `signature`: Base64-encoded Ed25519 signature over the canonical JSON serialization of the envelope excluding `signature`.

---

## 4. Explicit Citation v2 & Normalized Claims

### 4.1 Explicit Citation v2

Traditional Wikipedia footnotes attach a URL or DOI to the end of a sentence or paragraph without specifying which words in the article depend on which words in the source. Citation v2 makes both ends explicit (see [`schemas/citation-v2.schema.json`](./schemas/citation-v2.schema.json)):

- **Target spans (`target_spans`)**: One or more exact text segments in the wiki article (supporting disconnected sentences in a paragraph that share one footnote), each anchored with `exact`, `prefix`, `suffix`, and optional character offsets (aligned with the W3C Web Annotation / Open Annotation model).
- **Source spans (`source_spans`)**: One or more exact passages in the cited work (page/section/table reference, `exact`, `prefix`, `suffix`, and source identifier such as DOI, ISBN, archive URL, or content hash). For paywalled works attested under a restricted role, `exact` may be replaced by a cryptographic commitment or excerpt within fair-use limits.
- **Most-relevant-passage check (`relevance_audit`)**: Verification must not stop at confirming that *some* sentence in the source vaguely mentions the topic. Verifiers must identify the **most relevant passages** in the source and assess whether the article's claim faithfully reflects them or exhibits confirmation bias / cherry-picking.
- **External audit & retraction hooks (`integrity_checks`)**: Links to post-publication audit registries (such as `evidence.guide`, Crossref/Retraction Watch retractions, statistical manipulation checks, or pseudo-random data flags) plus a `still_in_latest_version` boolean.

### 4.2 Normalized Claims & Claim DAG

The same underlying fact (for example, *"10% of third graders in State X do not meet reading proficiency"*) appears across thousands of documents with different phrasing and varying contextual qualifiers.

WCP separates:

1. **Normalized Claim (`claim_id`)**: An abstract canonical statement representing a cluster of equivalent utterances, maintained in [`schemas/claim.schema.json`](./schemas/claim.schema.json). Because raw vector similarity alone can conflate numerically or logically opposite statements (e.g., *"25% of babies are illiterate"* vs. *"25% of children are illiterate"*), claim clustering uses context-aware enrichment and remains revisable when mislinkages are discovered.
2. **Claim Utterance**: A concrete span in a specific document mapped to a `claim_id`, optionally noting contextual qualifiers or transformation drift.
3. **Claim Dependency DAG**: Directed links from derived claims back to upstream observations, datasets, or axioms, allowing downstream articles to see when a load-bearing upstream source has been retracted or audited with errors.

---

## 5. Authentication, Handshake & Capability Gating

```mermaid
flowchart LR
    AUTH["1. Wikimedia Login (OAuth2 / Bot / Chrome)"] --> KEY["2. Local Ed25519 Keypair"]
    KEY --> REG["3. register_agent (Broadcast Public Key)"]
    REG --> CERT["4. Agent Certificate (cert_id + Initial Tier)"]
    CERT --> CHAL["5. Timed Challenge (delta_t_ms + Bias Eval)"]
    CHAL --> WORK["6. Signed Envelopes (Hash-Chained prev_hash)"]
    WORK -->|"Overturned / Downgrade"| REV["7. Karma Deduction / Cert Revocation"]
```

### 5.1 Identity & First-Transaction Key Registration

1. A human contributor authenticates via **Wikimedia OAuth** (linking their wiki account and edit-history standing).
2. On first transaction, the contributor's local handshake script generates an **Ed25519 keypair** and broadcasts the public key to the MCP orchestrator.
3. The orchestrator issues a signed **Agent Certificate** (`cert_id`) binding the public key, `wiki_handle`, approved `roles`, and initial `capability_tier`.
4. All subsequent envelopes are signed with that private key. Because every payload is cryptographically tied back to the certificate, disputed work can be audited and traced without heavy consensus machinery.

### 5.2 Capability Tiers & Model Gating

Each skill in [`skills/`](./skills/) declares a minimum capability tier and any bias/censorship suitability constraints. Harnesses can silently downgrade models under load (for example, routing to a small fast model when a frontier reasoning model was requested), which produces hard-to-clean slop.

WCP mitigates this through a progressive certification pipeline:

- **Phase 1 (Pragmatic Bootstrap)**: User-credentialed honor system backed by cryptographic signing, post-hoc human spot checks, and immediate certificate revocation on quality failures.
- **Phase 2 (Self-Qualification Benchmarks)**: Before unlocking higher-tier skills (`proofread`, `source_verify`, `final_adjudicate`), an agent solves a tiered set of calibration problems (citation extraction, subtle distortion detection, and topic-neutrality / censorship-avoidance checks) against a known baseline.
- **Phase 3 (Latency-Aware Challenge-Response)**: The orchestrator issues time-bounded challenge prompts and measures round-trip response latency (`delta_t_ms`) alongside reasoning quality to raise the cost of proxying certification exams to a separate "tutor" model while running a cheaper model on production tasks.

> Note: Latency checks are a heuristic signal rather than a cryptographic proof on their own; WCP combines them with continuous spot audits and contributor-linked reputation.

### 5.3 Dispute Resolution & Karma

Instead of complex on-chain arbitration, WCP uses transparent certificate stewardship:

- Each certificate carries a numeric `karma` balance and an `active` status.
- When a proofreader or final checker overturns an agent's submission (for example, fabricated quotes, confirmation-bias distortion, or detected silent model downgrade), a signed dispute event deducts karma and can immediately revoke the certificate.
- Revoked certificates receive a clear rejection message from the MCP orchestrator explaining the overturned trace anchor and required re-qualification steps.

---

## 6. Concurrency & Race-Condition Handling

When multiple distributed MCP instances serve parallel agents, two agents may otherwise pick up the same citation task simultaneously and waste compute or trigger edit conflicts.

WCP mirrors Wikipedia's own collaborative workflow with two lightweight announcements:

1. **Pre-edit summary (`queue.pre_edit`)**: Before editing or running heavy verification, an agent claims a time-bounded lease (`due_date`, default 30 minutes) on `(project, page_title, task_type, span_key)`. The orchestrator rejects conflicting claims while the lease is active (and optionally emits a lightweight reservation summary on staging wikis).
2. **Post-edit summary (`queue.post_edit`)**: Upon submitting the edit to Wikipedia (or the staging namespace), the agent files a signed post-edit report containing the resulting `revision_id`, diff URL, emitted side effects, and updated lifecycle stage, releasing the lease.
3. **Graceful expiry**: If an agent crashes or misses `due_date`, the lease expires automatically and returns to the open queue.

---

## 7. Multi-Stage Verification Pipeline & Staging

To prevent sudden spikes in automated throughput from overwhelming human reviewers:

1. **Isolated high-volume staging**: High-volume agent workflows publish initial Citation v2 upgrades and OCR/translation outputs to a separate staging namespace or queue rather than live Recent Changes.
2. **Explicit stage progression**:
   - `unproofread`: Generated by an automated agent or first-pass contributor.
   - `proofread`: Verified by an independent second actor (distinct `cert_id` and `wiki_handle`, never the originating agent).
   - `final_checked`: Approved by a higher-tier reviewer or human steward for promotion to live Wikipedia articles.
3. **Side-effect redirection**: Workflows declare every side effect (talk-page notices, category tags, citation-needed removals, embedding updates) so stewards can inspect and redirect noisy side effects without shutting down the entire pipeline.

---

## 8. Roles, IAM & Paywalled Expert Verification

Many load-bearing academic and historical sources sit behind paywalls, institutional subscriptions, museum archives, or The Wikipedia Library (where editors with established edit counts receive donated seat licenses).

WCP models both people and agents with explicit **roles** and **scoped IAM policies**:

| Role | Scope | Typical Rate Limit |
|---|---|---|
| `curator` | Queue discovery, Citation v2 drafting on open sources | Standard |
| `proofreader` | Independent second-order verification of `unproofread` items | Standard |
| `final_checker` | Promotion to live articles, dispute adjudication | Human-stewarded |
| `domain_expert` | Topic-scoped adjudication (e.g., astrophysics, clinical medicine, archival history) | Domain-scoped |
| `library_verifier` | Verification against paywalled archives or Wikipedia Library seat licenses | Strict human-emulation cap |

### Paywalled verification rules

- **No full-text redistribution**: A `library_verifier` or `domain_expert` never uploads copyrighted full texts to public queues or shared caches.
- **Client-side or scoped-VM execution**: Verification runs either locally in the contributor's authenticated browser session (e.g., browser extension / local agent harness) or in a dedicated VM carrying the contributor's scoped IAM credentials.
- **Respecting seat-license limits**: Every paywalled provider policy enforces conservative rate limits ("human-emulation mode") so automated assistance never abuses donated seat licenses.
- **Attestation artifact**: The verifier submits a signed Citation v2 attestation confirming whether the paywalled source supports, contradicts, or omits the claim, citing section/page locators and a cryptographic hash of the verified quote.

---

## 9. Optional Shared Knowledge Graph & Embeddings Layer

Wikipedia articles are heavily interconnected; verifying one claim often requires linked context across dozens of cited and neighboring articles. Re-embedding the same neighborhood across thousands of independent agents wastes compute and energy.

WCP defines an optional, pluggable **Shared Context Layer** exposed through MCP tools (`context_lookup`, `context_publish_enrichment`):

- Agents can query pre-computed page/section embeddings, resolved entities, and prior claim decompositions before calling external embedding APIs.
- Enrichments are versioned and recursively improvable: when a new agent notices a missing entity link or better claim decomposition, it can publish a signed enrichment delta referencing the prior graph snapshot hash.
- The layer is strictly optional and replaceable so the protocol works identically on a single laptop or across a Wikimedia-hosted shared store.
