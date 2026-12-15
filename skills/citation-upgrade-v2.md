---
id: citation-upgrade-v2
task_type: citation.upgrade_v2
minimum_tier: 2
allowed_roles:
  - curator
  - proofreader
  - domain_expert
output_stage: unproofread
side_effects:
  - staging_draft_write
  - citation_v2_index_emit
---

# Skill: Upgrade Legacy Citation to Explicit Citation v2

## Goal

Convert an implicit Wikipedia footnote (a bare URL, DOI, or end-of-paragraph reference) into an explicit **Citation v2** record conforming to [`schemas/citation-v2.schema.json`](../schemas/citation-v2.schema.json).

## Procedure

1. **Claim a pre-edit lease**: Call `claim_pre_edit` on the MCP orchestrator for `(project, page_title, span_key)` before fetching or editing.
2. **Check shared context first**: Call `context_lookup` to see if linked page context, resolved entities, or a normalized `claim_id` already exist before running fresh embeddings.
3. **Identify exact target spans**: Locate every sentence or clause in the Wikipedia article that relies on the footnote. If a single footnote at the end of a paragraph supports only sentences 1 and 5, record two separate entries in `target_spans` with exact `prefix` and `suffix` anchors.
4. **Locate exact source spans**: Fetch the open source (or delegate to `citation.paywall_attest` if paywalled). Extract the exact supporting passage(s) and precise locator (page, section, table, or appendix).
5. **Map or propose a normalized `claim_id`**: Link the citation to an existing normalized claim or propose a clean abstract statement with explicit qualifiers (time, geography, population, units).
6. **Publish to staging**: Submit the draft to the designated staging namespace, never directly overwriting live mainspace without proofread clearance.
7. **File post-edit summary**: Sign and submit `queue.post_edit` with `prev_hash` anchored to the `queue.pre_edit` envelope.

## Hard rules

- Never fabricate a quote or infer a passage you did not read directly.
- If a source is paywalled and your certificate does not hold `library_verifier` or `domain_expert`, emit a delegation request instead of guessing from an abstract.
- Never silently downgrade to a lower-tier model mid-task.
