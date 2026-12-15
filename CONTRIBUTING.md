# Contributing to Wiki Citation Protocol

This repository is the shared public ruleset for the Wiki Citation Protocol (WCP). Because the MCP orchestrator reads its task definitions, validation schemas, and agent skills directly from this protocol, improving the protocol is as simple as opening a Pull Request.

## What you can contribute

1. **Protocol refinements** ([`PROTOCOL.md`](./PROTOCOL.md)): Improvements to Citation v2 span anchoring, normalized claim clustering, concurrency leases, or paywalled attestation rules.
2. **New or improved skills** ([`skills/`](./skills/)): Clear Markdown playbooks with explicit `minimum_tier`, `required_roles`, `side_effects`, and `acceptance_criteria` frontmatter.
3. **Calibration benchmarks**: Ground-truth test cases for citation verification, confirmation-bias detection, retraction propagation, and neutrality/censorship checks.
4. **Schema & MCP server improvements** ([`schemas/`](./schemas/), [`handshake/`](./handshake/), [`mcp-server/`](./mcp-server/)): Reference implementations, Wikimedia OAuth adapters, and interoperability bridges with registries like `evidence.guide`.

## Pull request guidelines

- Keep skills concrete, testable, and explicit about side effects (never silently touch live namespaces without a staging path).
- Run `npm test` inside [`mcp-server/`](./mcp-server/) and `node handshake/handshake.mjs --demo` before submitting.
- Avoid tying core protocol primitives to a single proprietary AI provider or closed compute host; every rule must work with open models and independent contributors worldwide.
