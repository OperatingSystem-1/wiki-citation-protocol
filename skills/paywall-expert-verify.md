---
id: paywall-expert-verify
task_type: citation.paywall_attest
minimum_tier: 3
allowed_roles:
  - library_verifier
  - domain_expert
output_stage: proofread
side_effects:
  - attestation_only_write
---

# Skill: Role-Gated Paywalled & Expert Archive Verification

## Goal

Enable contributors who hold legitimate access to paywalled academic journals, The Wikipedia Library seat licenses, or restricted museum and institutional archives to produce cryptographically signed Citation v2 attestations without redistributing copyrighted full texts or abusing API/seat-license limits.

## Execution environment & IAM constraints

- Runs either **client-side** inside the contributor's authenticated browser session (e.g., local browser extension) or inside a dedicated VM carrying the contributor's scoped IAM credentials.
- Must strictly enforce `iam_rate_limit_per_hour` ("human-emulation mode"). High-frequency burst scraping is strictly prohibited and grounds for immediate certificate revocation.

## Procedure

1. **Confirm role and rate budget**: Verify active `library_verifier` or `domain_expert` role and remaining hourly request budget on the MCP orchestrator.
2. **Verify locally**: Open the source document under the contributor's authorized session and locate the exact supporting or contradicting passage(s), performing the full most-relevant-passage check.
3. **Compute passage commitment**: Hash the exact verified passage with SHA-256 (`quote_sha256`) and record the precise `locator` (page, section, table, or archival box/folder ID). Do **not** upload full copyrighted texts to public queues or shared caches; include at most a short fair-use excerpt if policy permits.
4. **Sign and submit attestation**: File a signed `citation.paywall_attest` envelope anchored to the contributor's Wikimedia OAuth certificate so downstream reviewers can trust the provenance without needing private database access.
