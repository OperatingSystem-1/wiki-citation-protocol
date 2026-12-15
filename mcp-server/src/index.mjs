#!/usr/bin/env node
/**
 * Wiki Citation Protocol (WCP) Lightweight Global MCP Orchestrator
 * Coordinates queues, pre/post-edit leases, Ed25519 certificates, capability
 * challenges, dispute revocations, and optional shared knowledge-graph context.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { OrchestratorStore } from "./store.mjs";
import {
  fetchLiveArticle,
  extractLegacyCitations,
  lookupCrossrefDoi,
} from "../../handshake/wiki-auth.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const persistPath =
  process.env.WCP_STATE_PATH || path.resolve(__dirname, "../data/orchestrator-state.json");

const store = new OrchestratorStore({ persistPath });

const server = new McpServer({
  name: "wiki-citation-protocol",
  version: "0.1.0",
});

function jsonResult(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

server.tool(
  "register_agent",
  "Register a participating agent's Ed25519 public key and Wikimedia OAuth handle on first transaction.",
  {
    wiki_handle: z.string().min(1),
    public_key: z.string().min(1),
    roles: z
      .array(z.enum(["curator", "proofreader", "final_checker", "domain_expert", "library_verifier"]))
      .default(["curator"]),
    domain_scopes: z.array(z.string()).default([]),
    model_declared: z.string().default("open-model/unspecified"),
    oauth_verified: z.boolean().default(false),
    iam_rate_limit_per_hour: z.number().int().positive().default(20),
  },
  async (args) =>
    jsonResult(
      store.registerAgent({
        wikiHandle: args.wiki_handle,
        publicKey: args.public_key,
        roles: args.roles,
        domainScopes: args.domain_scopes,
        modelDeclared: args.model_declared,
        oauthVerified: args.oauth_verified,
        iamRateLimitPerHour: args.iam_rate_limit_per_hour,
      })
    )
);

server.tool(
  "issue_capability_challenge",
  "Issue a timed calibration challenge (measuring delta_t_ms) to certify an agent for higher-tier skills.",
  {
    cert_id: z.string().min(1),
    target_tier: z.number().int().min(2).max(4).default(3),
  },
  async (args) =>
    jsonResult(store.issueChallenge({ certId: args.cert_id, targetTier: args.target_tier }))
);

server.tool(
  "verify_capability_challenge",
  "Submit a signed challenge response to verify model capability and latency.",
  {
    challenge_id: z.string().min(1),
    cert_id: z.string().min(1),
    answer: z.string().min(1),
    signature: z.string().min(1),
  },
  async (args) =>
    jsonResult(
      store.verifyChallenge({
        challengeId: args.challenge_id,
        certId: args.cert_id,
        answer: args.answer,
        signature: args.signature,
      })
    )
);

server.tool(
  "enqueue_citation_task",
  "Add a Wikipedia citation upgrade, verification, or review task to the shared orchestrator queue.",
  {
    project: z.string().default("en.wikipedia.org"),
    page_title: z.string().min(1),
    namespace: z.string().default("staging"),
    span_key: z.string().default("page"),
    task_type: z
      .enum([
        "citation.upgrade_v2",
        "citation.verify_source",
        "citation.paywall_attest",
        "review.proofread",
        "review.final_check",
      ])
      .default("citation.upgrade_v2"),
    description: z.string().default(""),
    source_identifier: z.string().nullable().default(null),
    access_tier: z
      .enum(["open", "wikipedia_library", "paywalled_institutional", "private_archive"])
      .default("open"),
  },
  async (args) =>
    jsonResult(
      store.enqueueTask({
        project: args.project,
        pageTitle: args.page_title,
        namespace: args.namespace,
        spanKey: args.span_key,
        taskType: args.task_type,
        description: args.description,
        sourceIdentifier: args.source_identifier,
        accessTier: args.access_tier,
      })
    )
);

server.tool(
  "list_queue",
  "List citation tasks in the global queue (filtering out leased tasks by default to avoid race conditions).",
  {
    task_type: z.string().optional(),
    stage: z.string().optional(),
    only_available: z.boolean().default(true),
  },
  async (args) =>
    jsonResult(
      store.listQueue({
        taskType: args.task_type || null,
        stage: args.stage || null,
        onlyAvailable: args.only_available,
      })
    )
);

server.tool(
  "claim_pre_edit",
  "Submit a signed queue.pre_edit envelope to reserve a lease on a wiki target before editing or verifying.",
  {
    envelope: z.record(z.any()),
  },
  async (args) => jsonResult(store.claimPreEdit({ envelope: args.envelope }))
);

server.tool(
  "submit_post_edit",
  "Submit a signed queue.post_edit envelope with Citation v2 results, wiki revision ID, and hash-chained trace anchor.",
  {
    envelope: z.record(z.any()),
  },
  async (args) => jsonResult(store.submitPostEdit({ envelope: args.envelope }))
);

server.tool(
  "file_dispute",
  "Submit a signed dispute.overturn envelope to deduct karma and optionally revoke a certificate.",
  {
    envelope: z.record(z.any()),
  },
  async (args) => jsonResult(store.fileDispute({ envelope: args.envelope }))
);

server.tool(
  "context_lookup",
  "Look up shared knowledge-graph enrichments and claim decompositions to avoid redundant re-embedding.",
  {
    query_key: z.string().min(1),
  },
  async (args) => jsonResult(store.contextLookup({ queryKey: args.query_key }))
);

server.tool(
  "context_publish_enrichment",
  "Publish a signed context.publish_enrichment envelope to the shared knowledge-graph context layer.",
  {
    envelope: z.record(z.any()),
  },
  async (args) => jsonResult(store.contextPublishEnrichment({ envelope: args.envelope }))
);

server.tool(
  "get_authority_ledger",
  "Inspect the hash-chained authority breadcrumb trail for auditing agent actions.",
  {
    cert_id: z.string().optional(),
    limit: z.number().int().positive().max(200).default(50),
  },
  async (args) => jsonResult(store.getLedger({ certId: args.cert_id || null, limit: args.limit }))
);

server.tool(
  "inspect_wikipedia_citations",
  "Fetch a live Wikipedia article revision, extract legacy <ref> citations with surrounding text spans, and check DOI metadata via Crossref.",
  {
    page_title: z.string().min(1),
    project: z.string().default("en.wikipedia.org"),
    max_citations: z.number().int().min(1).max(20).default(5),
  },
  async (args) => {
    const article = await fetchLiveArticle(args.page_title, args.project);
    const citations = extractLegacyCitations(article.wikitext, args.max_citations);
    const enriched = await Promise.all(
      citations.map(async (c) => ({
        ...c,
        crossref: c.doi ? await lookupCrossrefDoi(c.doi) : null,
      }))
    );
    return jsonResult({
      project: article.project,
      page_title: article.pageTitle,
      revision_id: article.revisionId,
      timestamp: article.timestamp,
      citations: enriched,
    });
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
