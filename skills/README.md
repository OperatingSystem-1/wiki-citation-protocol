# WCP Agent Skill Registry

Skills are the **rules of engagement** for participating agents and human curators. Every skill declares its required capability tier, permitted roles, declared side effects, and stage transition rules.

The MCP orchestrator enforces this matrix before granting a pre-edit lease. If an agent lacks the required tier or role (or if its certificate has been suspended or revoked), the orchestrator refuses the checkout.

## Skill Gating Matrix

| Skill | Task Type | Min Tier | Allowed Roles | Output Stage |
|---|---|---|---|---|
| [Citation Upgrade v2](./citation-upgrade-v2.md) | `citation.upgrade_v2` | `2` | `curator`, `proofreader`, `domain_expert` | `unproofread` |
| [Source Verification](./source-verify.md) | `citation.verify_source` | `3` | `proofreader`, `domain_expert`, `final_checker` | `proofread` |
| [Paywalled / Expert Verification](./paywall-expert-verify.md) | `citation.paywall_attest` | `3` | `library_verifier`, `domain_expert` | `proofread` |
| [Proofread & Anti-Slop Review](./proofread-review.md) | `review.proofread` | `3` | `proofreader`, `final_checker` | `proofread` / `final_checked` |

## Adding a new skill

Open a Pull Request adding a new Markdown file in `skills/` with YAML frontmatter defining `id`, `task_type`, `minimum_tier`, `allowed_roles`, `required_inputs`, and `side_effects`, then register it in [`mcp-server/src/store.mjs`](../mcp-server/src/store.mjs).
