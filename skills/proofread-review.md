---
id: proofread-review
task_type: review.proofread
minimum_tier: 3
allowed_roles:
  - proofreader
  - final_checker
output_stage: final_checked
side_effects:
  - live_promotion_ready
  - karma_ledger_update
---

# Skill: Multi-Stage Proofreading & Anti-Slop Promotion

## Goal

Gate transitions from `unproofread` to `proofread` and from `proofread` to `final_checked` so automated high-volume queues never degrade Wikipedia quality or overwhelm human patrol teams.

## Stage rules

1. **`unproofread` to `proofread`**: Requires an independent Tier 3+ actor (`proofreader` or `domain_expert`) confirming span fidelity, relevance audit, and declared side effects.
2. **`proofread` to `final_checked`**: Requires a Tier 4 `final_checker` (human steward or steward-delegated reviewer) confirming compliance with Wikipedia verifiability policies (WP:V / WP:RS) before promoting from staging into mainspace.

## Overturn & revocation criteria

Trigger `dispute.overturn` (deducting karma and optionally revoking the offending certificate) if an automated submission exhibits:

- Fabricated or misattributed quotes.
- Citation of a retracted or known-fraudulent paper without flagging it.
- Unannounced writes to mainspace bypassing staging or pre-edit leases.
- Evidence of silent model downgrade (low-coherence summaries or ignored skill constraints inconsistent with the actor's declared tier).
