---
id: source-verify
task_type: citation.verify_source
minimum_tier: 3
allowed_roles:
  - proofreader
  - domain_expert
  - final_checker
output_stage: proofread
side_effects:
  - staging_review_update
  - integrity_flag_emit
---

# Skill: Independent Source Verification & Most-Relevant-Passage Audit

## Goal

Verify an `unproofread` Citation v2 record against its underlying source, specifically guarding against confirmation bias, cherry-picked phrasing, and retracted or audited-as-erroneous literature.

## Independence requirement

The verifying `cert_id` and `wiki_handle` **must differ** from the actor who authored the `unproofread` draft.

## Procedure

1. **Claim lease**: Reserve the review item via `claim_pre_edit`.
2. **Spot-check target and source spans**: Confirm the `target_spans` exist in the current wiki revision and the `source_spans` exist verbatim in the cited work.
3. **Run the most-relevant-passage check**: Do not stop after confirming that the source mentions the topic. Scan the source for the **most relevant passages** addressing the claim (including limitations, caveats, errata, or contradicting results) and record `most_relevant_passage_checked: true` with an honest `confirmation_bias_risk` rating (`low`, `medium`, or `high`).
4. **Check external integrity registries**: Query known retraction catalogs and post-publication audit indices (such as `evidence.guide`, Crossref/Retraction Watch, statistical/pseudo-random data flags) for the source DOI or identifier. Record every finding in `integrity_checks` with `still_in_latest_version`.
5. **Suggest a stronger claim if warranted**: If the source's primary passages support a more precise or better-qualified statement than what the article currently says, populate `suggested_stronger_claim`.
6. **Submit signed post-edit report**: Advance valid citations to `proofread`, or file `dispute.overturn` if the draft contains fabricated quotes, severe distortion, or signs of model degradation slop.
