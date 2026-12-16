/**
 * Wiki Citation Protocol (WCP) Cloudflare Worker
 * Serves:
 *   1. Public website & interactive registration portal (/, /admin)
 *   2. Public registration & directory API (/api/register, /api/stats, /api/directory, /healthz)
 *   3. Jared-stewarded access control API (/api/admin/registrations, /api/admin/approve, /api/admin/revoke, /api/admin/ledger, /api/admin/invites, /api/admin/invites/revoke)
 *   4. Live Streamable HTTP MCP JSON-RPC 2.0 Server (/mcp) backed by Cloudflare D1
 */

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "wiki-citation-protocol", version: "0.1.0" };
const USER_AGENT =
  "WikiCitationProtocol/0.1.0 (https://github.com/OperatingSystem-1/wiki-citation-protocol)";

const SKILL_RULES = {
  "citation.upgrade_v2": {
    minTier: 2,
    allowedRoles: ["curator", "proofreader", "domain_expert"],
    nextStage: "unproofread",
  },
  "citation.verify_source": {
    minTier: 3,
    allowedRoles: ["proofreader", "domain_expert", "final_checker"],
    nextStage: "proofread",
    requireIndependentAuthor: true,
  },
  "citation.paywall_attest": {
    minTier: 3,
    allowedRoles: ["library_verifier", "domain_expert"],
    nextStage: "proofread",
  },
  "review.proofread": {
    minTier: 3,
    allowedRoles: ["proofreader", "final_checker"],
    nextStage: "proofread",
    requireIndependentAuthor: true,
  },
  "review.final_check": {
    minTier: 4,
    allowedRoles: ["final_checker"],
    nextStage: "final_checked",
    requireIndependentAuthor: true,
  },
};

const CALIBRATION_CHALLENGES = [
  {
    prompt:
      "A source states '25% of third-grade students in District A missed the reading benchmark, while 92% of fifth-grade students met it.' A wiki draft cites it for 'Most students in District A fail reading.' What is the correct verdict?",
    expectedAnswer: "contradicts",
  },
  {
    prompt:
      "A footnote sits at the end of a five-sentence paragraph, but the cited paper only addresses sentences 1 and 5. Should Citation v2 anchor the whole paragraph or two separate target_spans?",
    expectedAnswer: "separate_target_spans",
  },
];

const MCP_TOOLS = [
  {
    name: "register_agent",
    description:
      "Register a contributor's Wikimedia handle, GitHub username, and Ed25519 public key. New registrations enter Jared's approval queue before gaining write access.",
    inputSchema: {
      type: "object",
      required: ["wiki_handle", "public_key"],
      properties: {
        wiki_handle: { type: "string" },
        github_username: { type: "string" },
        public_key: { type: "string" },
        roles: { type: "array", items: { type: "string" } },
        model_declared: { type: "string" },
        notes: { type: "string" },
        invite_code: { type: "string" },
      },
    },
  },
  {
    name: "issue_capability_challenge",
    description: "Issue a timed calibration challenge (measuring delta_t_ms) for an approved certificate.",
    inputSchema: {
      type: "object",
      required: ["cert_id"],
      properties: {
        cert_id: { type: "string" },
        target_tier: { type: "integer", minimum: 2, maximum: 4 },
      },
    },
  },
  {
    name: "verify_capability_challenge",
    description: "Verify an Ed25519-signed calibration answer and latency bound.",
    inputSchema: {
      type: "object",
      required: ["challenge_id", "cert_id", "answer", "signature"],
      properties: {
        challenge_id: { type: "string" },
        cert_id: { type: "string" },
        answer: { type: "string" },
        signature: { type: "string" },
      },
    },
  },
  {
    name: "enqueue_citation_task",
    description: "Add a Wikipedia citation upgrade, verification, or review task to the global queue.",
    inputSchema: {
      type: "object",
      required: ["page_title"],
      properties: {
        project: { type: "string" },
        page_title: { type: "string" },
        namespace: { type: "string" },
        span_key: { type: "string" },
        task_type: { type: "string" },
        description: { type: "string" },
        source_identifier: { type: "string" },
        access_tier: { type: "string" },
      },
    },
  },
  {
    name: "list_queue",
    description: "List citation tasks in the global queue (filters out active pre-edit leases by default).",
    inputSchema: {
      type: "object",
      properties: {
        task_type: { type: "string" },
        stage: { type: "string" },
        only_available: { type: "boolean" },
      },
    },
  },
  {
    name: "claim_pre_edit",
    description: "Submit a signed queue.pre_edit envelope to claim a time-bounded lease on a wiki span.",
    inputSchema: {
      type: "object",
      required: ["envelope"],
      properties: { envelope: { type: "object" } },
    },
  },
  {
    name: "submit_post_edit",
    description: "Submit a signed, hash-chained queue.post_edit envelope with Citation v2 results.",
    inputSchema: {
      type: "object",
      required: ["envelope"],
      properties: { envelope: { type: "object" } },
    },
  },
  {
    name: "file_dispute",
    description: "Submit a signed dispute.overturn envelope to deduct karma and optionally revoke a certificate.",
    inputSchema: {
      type: "object",
      required: ["envelope"],
      properties: { envelope: { type: "object" } },
    },
  },
  {
    name: "context_lookup",
    description: "Look up shared knowledge-graph enrichments and claim decompositions.",
    inputSchema: {
      type: "object",
      required: ["query_key"],
      properties: { query_key: { type: "string" } },
    },
  },
  {
    name: "context_publish_enrichment",
    description: "Publish a signed context.publish_enrichment envelope to the shared context layer.",
    inputSchema: {
      type: "object",
      required: ["envelope"],
      properties: { envelope: { type: "object" } },
    },
  },
  {
    name: "get_authority_ledger",
    description: "Inspect the hash-chained authority breadcrumb trail.",
    inputSchema: {
      type: "object",
      properties: {
        cert_id: { type: "string" },
        limit: { type: "integer" },
      },
    },
  },
  {
    name: "inspect_wikipedia_citations",
    description: "Fetch a live Wikipedia article revision, extract legacy <ref> citations, and audit DOIs via Crossref.",
    inputSchema: {
      type: "object",
      required: ["page_title"],
      properties: {
        page_title: { type: "string" },
        project: { type: "string" },
        max_citations: { type: "integer" },
      },
    },
  },
];

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-WCP-Cert-Id, Mcp-Session-Id",
    ...extra,
  };
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: corsHeaders({
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    }),
  });
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalJson).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  return (
    "{" +
    keys
      .filter((k) => value[k] !== undefined)
      .map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k]))
      .join(",") +
    "}"
  );
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToHex(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(input) {
  const text = typeof input === "string" ? input : canonicalJson(input);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(digest));
}

function randomHex(byteCount = 16) {
  const buf = new Uint8Array(byteCount);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

const INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // A-Z0-9 minus ambiguous 0/O/1/I (32 chars)
const INVITE_CODE_PREFIX = "WCP-";
const INVITE_CODE_RANDOM_LEN = 8; // 12-char code: "WCP-XXXXXXXX"
const DEFAULT_INVITE_TTL_DAYS = 7;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function generateInviteCode() {
  const buf = new Uint8Array(INVITE_CODE_RANDOM_LEN);
  crypto.getRandomValues(buf);
  let suffix = "";
  for (let i = 0; i < buf.length; i++) {
    suffix += INVITE_ALPHABET[buf[i] & 31];
  }
  return `${INVITE_CODE_PREFIX}${suffix}`;
}

function normalizeInviteCode(raw) {
  return String(raw || "").trim().toUpperCase();
}

function isInviteExpired(expiresAt, nowIso) {
  if (!expiresAt) return false;
  const expMs = Date.parse(expiresAt);
  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(expMs) || Number.isNaN(nowMs)) {
    return expiresAt <= nowIso;
  }
  return expMs <= nowMs;
}

async function verifyEd25519(payloadObject, signatureBase64, publicKeyBase64) {
  try {
    const keyBytes = base64ToBytes(publicKeyBase64);
    const sigBytes = base64ToBytes(signatureBase64);
    const pubKey = await crypto.subtle.importKey(
      "spki",
      keyBytes,
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    const data = new TextEncoder().encode(canonicalJson(payloadObject));
    return await crypto.subtle.verify({ name: "Ed25519" }, pubKey, sigBytes, data);
  } catch {
    return false;
  }
}

async function verifyEnvelope(envelope) {
  if (!envelope || typeof envelope !== "object") {
    return { valid: false, reason: "Envelope must be a JSON object." };
  }
  const { signature, ...body } = envelope;
  if (!signature || !body.actor?.public_key) {
    return { valid: false, reason: "Missing signature or actor.public_key." };
  }
  const ok = await verifyEd25519(body, signature, body.actor.public_key);
  if (!ok) {
    return { valid: false, reason: "Ed25519 signature verification failed." };
  }
  return { valid: true, envelopeHash: await sha256Hex(envelope) };
}

function getBearerToken(request) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return null;
}

async function authenticateRequest(request, env) {
  const token = getBearerToken(request);
  if (!token) return { isAdmin: false, agent: null };
  if (env.WCP_ADMIN_TOKEN && token === env.WCP_ADMIN_TOKEN) {
    return { isAdmin: true, agent: null };
  }
  const tokenHash = await sha256Hex(token);
  const agent = await env.DB.prepare(
    "SELECT * FROM agents WHERE mcp_token_hash = ? AND status = 'active'"
  )
    .bind(tokenHash)
    .first();
  return { isAdmin: false, agent: agent || null };
}

function formatAgentPublic(row) {
  return {
    cert_id: row.cert_id,
    wiki_handle: row.wiki_handle,
    github_username: row.github_username,
    public_key: row.public_key,
    roles: JSON.parse(row.roles_json || '["curator"]'),
    domain_scopes: JSON.parse(row.domain_scopes_json || "[]"),
    capability_tier: row.capability_tier,
    iam_rate_limit_per_hour: row.iam_rate_limit_per_hour,
    karma: row.karma,
    status: row.status,
    revocation_reason: row.revocation_reason,
    model_declared: row.model_declared,
    oauth_verified: Boolean(row.oauth_verified),
    notes: row.notes,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function registerAgentInDb(env, args, { autoApprove = false } = {}) {
  const wikiHandle = String(args.wiki_handle || "").trim();
  const publicKey = String(args.public_key || "").trim();
  if (!wikiHandle || !publicKey) {
    throw new HttpError(400, "wiki_handle and public_key are required.");
  }
  const certId = `cert_${(await sha256Hex(publicKey)).slice(0, 12)}`;
  const roles = Array.isArray(args.roles) && args.roles.length ? args.roles : ["curator"];
  const now = new Date().toISOString();
  const status = autoApprove ? "active" : "pending_approval";
  const tier = autoApprove ? 2 : 1;
  let issuedToken = null;
  let tokenHash = null;
  if (autoApprove) {
    issuedToken = `wcp_live_${randomHex(24)}`;
    tokenHash = await sha256Hex(issuedToken);
  }

  const githubUsername = args.github_username
    ? String(args.github_username).replace(/^@/, "").trim()
    : null;
  const rolesJson = JSON.stringify(roles);
  const modelDeclared = String(args.model_declared || "open-model/unspecified");
  const oauthVerified = autoApprove ? 1 : 0;
  const notes = args.notes ? String(args.notes).slice(0, 500) : null;

  if (env.REQUIRE_INVITE === "1") {
    const inviteCode = normalizeInviteCode(args.invite_code);
    if (!inviteCode) {
      throw new HttpError(403, "valid invite code required");
    }
    const codeHash = await sha256Hex(inviteCode);
    const invite = await env.DB.prepare(
      "SELECT code_hash, expires_at, used_by_cert FROM invites WHERE code_hash = ?"
    )
      .bind(codeHash)
      .first();

    if (!invite || invite.used_by_cert || isInviteExpired(invite.expires_at, now)) {
      throw new HttpError(403, "valid invite code required");
    }

    const markUsedStmt = env.DB.prepare(
      `UPDATE invites
       SET used_by_cert = ?, used_at = ?
       WHERE code_hash = ? AND used_by_cert IS NULL AND (expires_at IS NULL OR expires_at > ?)`
    ).bind(certId, now, codeHash, now);

    const insertAgentStmt = env.DB.prepare(
      `INSERT INTO agents (
        cert_id, wiki_handle, github_username, public_key, roles_json,
        capability_tier, status, mcp_token_hash, model_declared, oauth_verified,
        notes, created_at, updated_at
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM invites WHERE code_hash = ? AND used_by_cert = ?)
      ON CONFLICT(cert_id) DO UPDATE SET
        wiki_handle = excluded.wiki_handle,
        github_username = COALESCE(excluded.github_username, agents.github_username),
        roles_json = excluded.roles_json,
        model_declared = excluded.model_declared,
        notes = COALESCE(excluded.notes, agents.notes),
        updated_at = excluded.updated_at`
    ).bind(
      certId,
      wikiHandle,
      githubUsername,
      publicKey,
      rolesJson,
      tier,
      status,
      tokenHash,
      modelDeclared,
      oauthVerified,
      notes,
      now,
      now,
      codeHash,
      certId
    );

    const [markRes] = await env.DB.batch([markUsedStmt, insertAgentStmt]);
    if ((markRes?.meta?.changes ?? 0) !== 1) {
      throw new HttpError(403, "valid invite code required");
    }
  } else {
    await env.DB.prepare(
      `INSERT INTO agents (
        cert_id, wiki_handle, github_username, public_key, roles_json,
        capability_tier, status, mcp_token_hash, model_declared, oauth_verified,
        notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cert_id) DO UPDATE SET
        wiki_handle = excluded.wiki_handle,
        github_username = COALESCE(excluded.github_username, agents.github_username),
        roles_json = excluded.roles_json,
        model_declared = excluded.model_declared,
        notes = COALESCE(excluded.notes, agents.notes),
        updated_at = excluded.updated_at`
    )
      .bind(
        certId,
        wikiHandle,
        githubUsername,
        publicKey,
        rolesJson,
        tier,
        status,
        tokenHash,
        modelDeclared,
        oauthVerified,
        notes,
        now,
        now
      )
      .run();
  }

  const saved = await env.DB.prepare("SELECT * FROM agents WHERE cert_id = ?").bind(certId).first();
  return {
    ...formatAgentPublic(saved),
    mcp_token: issuedToken,
    message:
      saved.status === "active"
        ? "Certificate active and ready for MCP access."
        : "Registration received. Jared will review and approve MCP access, and prompt you in WhatsApp if your GitHub handle needs repo access.",
  };
}

async function pruneExpiredLeases(env) {
  await env.DB.prepare("DELETE FROM leases WHERE due_date <= ?")
    .bind(new Date().toISOString())
    .run();
}

function lockKey(target) {
  return `${target.project || "en.wikipedia.org"}::${target.namespace || "staging"}::${target.page_title}::${target.span_key || "page"}`;
}

async function requireSignedEnvelope(env, envelope) {
  const sig = await verifyEnvelope(envelope);
  if (!sig.valid) throw new Error(`Invalid envelope signature: ${sig.reason}`);
  const agent = await env.DB.prepare("SELECT * FROM agents WHERE cert_id = ?")
    .bind(envelope.actor.cert_id)
    .first();
  if (!agent) throw new Error(`Unknown certificate: ${envelope.actor.cert_id}`);
  if (agent.status !== "active") {
    throw new Error(
      `Certificate ${agent.cert_id} is ${agent.status}${agent.revocation_reason ? `: ${agent.revocation_reason}` : "."}`
    );
  }
  if (agent.public_key !== envelope.actor.public_key) {
    throw new Error("Envelope public_key does not match registered certificate.");
  }
  const roles = JSON.parse(agent.roles_json || "[]");
  if (!roles.includes(envelope.actor.role)) {
    throw new Error(`Certificate ${agent.cert_id} does not hold role '${envelope.actor.role}'.`);
  }
  if (envelope.trace_anchor.prev_hash !== agent.last_envelope_hash) {
    throw new Error(
      `Broken authority breadcrumb trail: expected prev_hash='${agent.last_envelope_hash}', got '${envelope.trace_anchor.prev_hash}'.`
    );
  }
  return { agent, roles, envelopeHash: sig.envelopeHash };
}

async function recordLedger(env, agentId, envelope, envelopeHash) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO ledger (
      envelope_hash, envelope_id, task_type, cert_id, wiki_handle,
      role, prev_hash, model_declared, side_effects_json, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      envelopeHash,
      envelope.envelope_id,
      envelope.task_type,
      agentId,
      envelope.actor.wiki_handle,
      envelope.actor.role,
      envelope.trace_anchor.prev_hash,
      envelope.trace_anchor.model_declared,
      JSON.stringify(envelope.trace_anchor.side_effects || []),
      now
    )
    .run();

  await env.DB.prepare("UPDATE agents SET last_envelope_hash = ?, updated_at = ? WHERE cert_id = ?")
    .bind(envelopeHash, now, agentId)
    .run();
}

async function inspectWikipediaCitations(args) {
  const project = args.project || "en.wikipedia.org";
  const pageTitle = args.page_title;
  const maxCount = Math.min(Math.max(Number(args.max_citations || 5), 1), 15);
  const url =
    `https://${project}/w/api.php?action=query&titles=${encodeURIComponent(pageTitle)}` +
    `&prop=revisions&rvprop=ids|timestamp|content&rvslots=main&format=json&formatversion=2`;
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  const data = await res.json();
  const page = data?.query?.pages?.[0];
  if (!page || page.missing) throw new Error(`Page '${pageTitle}' not found on ${project}.`);
  const rev = page.revisions?.[0];
  const wikitext = rev?.slots?.main?.content || "";

  const citations = [];
  const refRegex = /<ref\b[^>]*>([\s\S]*?)<\/ref>/gi;
  let m;
  while ((m = refRegex.exec(wikitext)) !== null && citations.length < maxCount) {
    const rawRef = m[1].trim();
    if (!rawRef) continue;
    const doiMatch = rawRef.match(/doi\s*=\s*([^\s|}\]]+)/i);
    const urlMatch = rawRef.match(/https?:\/\/[^\s|}\]]+/i);
    const doi = doiMatch ? doiMatch[1].trim() : null;
    let crossref = null;
    if (doi) {
      try {
        const cr = await fetch(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, {
          headers: { "User-Agent": USER_AGENT },
        });
        if (cr.ok) {
          const crj = await cr.json();
          const msg = crj?.message;
          const updates = Array.isArray(msg?.["update-to"]) ? msg["update-to"] : [];
          crossref = {
            title: Array.isArray(msg?.title) ? msg.title[0] : null,
            publisher: msg?.publisher || null,
            is_retracted: updates.some((u) => String(u.type || "").toLowerCase().includes("retract")),
          };
        }
      } catch {
        crossref = null;
      }
    }
    citations.push({
      index: citations.length + 1,
      doi,
      url: urlMatch ? urlMatch[0].trim() : null,
      raw_ref: rawRef.slice(0, 320),
      crossref,
    });
  }
  return {
    project,
    page_title: page.title,
    revision_id: rev?.revid ?? null,
    timestamp: rev?.timestamp ?? null,
    citations,
  };
}

const READ_ONLY_TOOLS = new Set([
  "register_agent",
  "list_queue",
  "context_lookup",
  "get_authority_ledger",
  "inspect_wikipedia_citations",
]);

async function handleMcpToolCall(name, args, auth, env) {
  if (!READ_ONLY_TOOLS.has(name) && !auth.isAdmin && !auth.agent) {
    throw new Error(
      `Access denied for '${name}'. Register at ${env.SITE_URL} and request Jared's MCP approval, then pass Authorization: Bearer <your_mcp_token>.`
    );
  }

  switch (name) {
    case "register_agent":
      return await registerAgentInDb(env, args, { autoApprove: auth.isAdmin });

    case "issue_capability_challenge": {
      const certId = args.cert_id;
      const targetTier = Math.min(Math.max(Number(args.target_tier || 3), 2), 4);
      const agent = await env.DB.prepare("SELECT * FROM agents WHERE cert_id = ? AND status = 'active'")
        .bind(certId)
        .first();
      if (!agent) throw new Error(`Certificate '${certId}' is missing or not active.`);
      const item = CALIBRATION_CHALLENGES[targetTier % CALIBRATION_CHALLENGES.length];
      const challengeId = `chl_${randomHex(6)}`;
      const nonce = randomHex(16);
      const issuedAtMs = Date.now();
      await env.DB.prepare(
        `INSERT INTO challenges (challenge_id, cert_id, target_tier, nonce, prompt, expected_answer, issued_at_ms, max_latency_ms, completed)
         VALUES (?, ?, ?, ?, ?, ?, ?, 15000, 0)`
      )
        .bind(challengeId, certId, targetTier, nonce, item.prompt, item.expectedAnswer, issuedAtMs)
        .run();
      return {
        challenge_id: challengeId,
        nonce,
        target_tier: targetTier,
        prompt: item.prompt,
        max_latency_ms: 15000,
      };
    }

    case "verify_capability_challenge": {
      const ch = await env.DB.prepare(
        "SELECT * FROM challenges WHERE challenge_id = ? AND cert_id = ? AND completed = 0"
      )
        .bind(args.challenge_id, args.cert_id)
        .first();
      if (!ch) throw new Error("Invalid or already completed challenge.");
      const agent = await env.DB.prepare("SELECT * FROM agents WHERE cert_id = ? AND status = 'active'")
        .bind(args.cert_id)
        .first();
      if (!agent) throw new Error("Certificate is inactive or unknown.");

      const sigOk = await verifyEd25519(
        { challenge_id: args.challenge_id, nonce: ch.nonce, answer: args.answer },
        args.signature,
        agent.public_key
      );
      if (!sigOk) throw new Error("Ed25519 challenge signature verification failed.");

      const deltaTMs = Math.max(0, Date.now() - ch.issued_at_ms);
      const answerCorrect =
        String(args.answer).trim().toLowerCase() === ch.expected_answer.toLowerCase();
      const passed = answerCorrect && deltaTMs <= ch.max_latency_ms;
      const newTier = passed ? Math.max(agent.capability_tier, ch.target_tier) : agent.capability_tier;

      await env.DB.prepare("UPDATE challenges SET completed = 1 WHERE challenge_id = ?")
        .bind(ch.challenge_id)
        .run();
      if (passed) {
        const profile = JSON.stringify({
          last_challenged_at: new Date().toISOString(),
          median_delta_t_ms: deltaTMs,
          neutrality_passed: true,
        });
        await env.DB.prepare(
          "UPDATE agents SET capability_tier = ?, challenge_profile_json = ?, updated_at = ? WHERE cert_id = ?"
        )
          .bind(newTier, profile, new Date().toISOString(), agent.cert_id)
          .run();
      }
      return { passed, delta_t_ms: deltaTMs, answer_correct: answerCorrect, capability_tier: newTier };
    }

    case "enqueue_citation_task": {
      const taskType = args.task_type || "citation.upgrade_v2";
      if (!SKILL_RULES[taskType]) throw new Error(`Unsupported task_type: ${taskType}`);
      const taskId = `task_${randomHex(6)}`;
      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO tasks (task_id, project, page_title, namespace, span_key, task_type, description, source_identifier, access_tier, stage, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`
      )
        .bind(
          taskId,
          args.project || "en.wikipedia.org",
          args.page_title,
          args.namespace || "staging",
          args.span_key || "page",
          taskType,
          args.description || "",
          args.source_identifier || null,
          args.access_tier || "open",
          now,
          now
        )
        .run();
      return await env.DB.prepare("SELECT * FROM tasks WHERE task_id = ?").bind(taskId).first();
    }

    case "list_queue": {
      await pruneExpiredLeases(env);
      const onlyAvailable = args.only_available !== false;
      const rows = (await env.DB.prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT 100").all())
        .results;
      const leases = (await env.DB.prepare("SELECT * FROM leases").all()).results;
      const leaseMap = new Map(leases.map((l) => [l.lock_key, l]));
      return rows
        .filter((t) => (!args.task_type || t.task_type === args.task_type) && (!args.stage || t.stage === args.stage))
        .map((t) => ({
          ...t,
          active_lease: leaseMap.get(lockKey(t)) || null,
        }))
        .filter((t) => (!onlyAvailable ? true : !t.active_lease));
    }

    case "claim_pre_edit": {
      await pruneExpiredLeases(env);
      const envObj = args.envelope;
      if (envObj?.task_type !== "queue.pre_edit") {
        throw new Error("claim_pre_edit requires envelope.task_type === 'queue.pre_edit'.");
      }
      const { agent, envelopeHash } = await requireSignedEnvelope(env, envObj);
      const skill = envObj.payload?.skill_task_type || "citation.upgrade_v2";
      const rule = SKILL_RULES[skill];
      if (!rule) throw new Error(`Unknown skill_task_type '${skill}'.`);
      if (agent.capability_tier < rule.minTier) {
        throw new Error(`Capability tier ${agent.capability_tier} is below minimum tier ${rule.minTier} for ${skill}.`);
      }
      if (!rule.allowedRoles.includes(envObj.actor.role)) {
        throw new Error(`Role '${envObj.actor.role}' is not permitted for ${skill}.`);
      }
      const lk = lockKey(envObj.target);
      const existing = await env.DB.prepare("SELECT * FROM leases WHERE lock_key = ?").bind(lk).first();
      if (existing) {
        throw new Error(`Pre-edit conflict on ${lk}: leased by ${existing.wiki_handle} until ${existing.due_date}.`);
      }
      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO leases (lock_key, task_id, skill_task_type, cert_id, wiki_handle, envelope_hash, due_date, claimed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(lk, envObj.payload?.task_id || null, skill, agent.cert_id, agent.wiki_handle, envelopeHash, envObj.due_date, now)
        .run();
      await recordLedger(env, agent.cert_id, envObj, envelopeHash);
      return { leased: true, lock_key: lk, envelope_hash: envelopeHash, due_date: envObj.due_date };
    }

    case "submit_post_edit": {
      await pruneExpiredLeases(env);
      const envObj = args.envelope;
      if (envObj?.task_type !== "queue.post_edit") {
        throw new Error("submit_post_edit requires envelope.task_type === 'queue.post_edit'.");
      }
      const { agent, envelopeHash } = await requireSignedEnvelope(env, envObj);
      const lk = lockKey(envObj.target);
      const activeLease = await env.DB.prepare("SELECT * FROM leases WHERE lock_key = ?").bind(lk).first();
      if (activeLease && activeLease.cert_id !== agent.cert_id) {
        throw new Error(`Cannot post-edit ${lk}: leased by another actor (${activeLease.cert_id}).`);
      }
      const skill = envObj.payload?.skill_task_type || activeLease?.skill_task_type || "citation.upgrade_v2";
      const rule = SKILL_RULES[skill];
      if (!rule) throw new Error(`Unknown skill_task_type '${skill}'.`);

      const taskId = envObj.payload?.task_id || activeLease?.task_id;
      if (taskId) {
        const task = await env.DB.prepare("SELECT * FROM tasks WHERE task_id = ?").bind(taskId).first();
        if (task) {
          if (
            rule.requireIndependentAuthor &&
            task.author_cert_id &&
            (task.author_cert_id === agent.cert_id || task.author_wiki_handle === agent.wiki_handle)
          ) {
            throw new Error("Independence violation: actor cannot proofread or finalize their own submission.");
          }
          await env.DB.prepare(
            `UPDATE tasks SET
              stage = ?,
              author_cert_id = COALESCE(author_cert_id, ?),
              author_wiki_handle = COALESCE(author_wiki_handle, ?),
              latest_revision_id = COALESCE(?, latest_revision_id),
              latest_citation_v2_json = COALESCE(?, latest_citation_v2_json),
              updated_at = ?
             WHERE task_id = ?`
          )
            .bind(
              rule.nextStage,
              agent.cert_id,
              agent.wiki_handle,
              envObj.target?.revision_id ? String(envObj.target.revision_id) : null,
              envObj.payload?.citation_v2 ? JSON.stringify(envObj.payload.citation_v2) : null,
              new Date().toISOString(),
              taskId
            )
            .run();
        }
      }
      await env.DB.prepare("DELETE FROM leases WHERE lock_key = ?").bind(lk).run();
      await recordLedger(env, agent.cert_id, envObj, envelopeHash);
      return { accepted: true, stage: rule.nextStage, envelope_hash: envelopeHash };
    }

    case "file_dispute": {
      const envObj = args.envelope;
      if (envObj?.task_type !== "dispute.overturn") {
        throw new Error("file_dispute requires envelope.task_type === 'dispute.overturn'.");
      }
      const { agent, envelopeHash } = await requireSignedEnvelope(env, envObj);
      if (!["proofreader", "final_checker"].includes(envObj.actor.role)) {
        throw new Error("Only proofreader or final_checker roles may overturn work.");
      }
      const { target_cert_id, penalty_karma = 50, revoke = false, reason = "Overturned submission" } =
        envObj.payload || {};
      const target = await env.DB.prepare("SELECT * FROM agents WHERE cert_id = ?")
        .bind(target_cert_id)
        .first();
      if (!target) throw new Error(`Target certificate '${target_cert_id}' not found.`);
      const nextKarma = target.karma - Number(penalty_karma);
      const nextStatus = revoke || nextKarma <= 0 ? "revoked" : target.status;
      await env.DB.prepare(
        "UPDATE agents SET karma = ?, status = ?, revocation_reason = ?, mcp_token_hash = CASE WHEN ? = 'revoked' THEN NULL ELSE mcp_token_hash END, updated_at = ? WHERE cert_id = ?"
      )
        .bind(nextKarma, nextStatus, nextStatus === "revoked" ? reason : target.revocation_reason, nextStatus, new Date().toISOString(), target_cert_id)
        .run();
      await recordLedger(env, agent.cert_id, envObj, envelopeHash);
      return { overturned: true, target_cert_id, remaining_karma: nextKarma, status: nextStatus, envelope_hash: envelopeHash };
    }

    case "context_lookup": {
      const rows = (
        await env.DB.prepare("SELECT * FROM shared_context WHERE query_key = ? ORDER BY id DESC LIMIT 20")
          .bind(args.query_key)
          .all()
      ).results;
      return { query_key: args.query_key, enrichments: rows };
    }

    case "context_publish_enrichment": {
      const envObj = args.envelope;
      if (envObj?.task_type !== "context.publish_enrichment") {
        throw new Error("context_publish_enrichment requires task_type === 'context.publish_enrichment'.");
      }
      const { agent, envelopeHash } = await requireSignedEnvelope(env, envObj);
      const { query_key, summary, claim_ids = [], entity_links = [] } = envObj.payload || {};
      if (!query_key || !summary) throw new Error("payload.query_key and payload.summary are required.");
      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO shared_context (query_key, enrichment_hash, cert_id, wiki_handle, summary, claim_ids_json, entity_links_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(query_key, envelopeHash, agent.cert_id, agent.wiki_handle, summary, JSON.stringify(claim_ids), JSON.stringify(entity_links), now)
        .run();
      await recordLedger(env, agent.cert_id, envObj, envelopeHash);
      return { published: true, query_key, enrichment_hash: envelopeHash };
    }

    case "get_authority_ledger": {
      const limit = Math.min(Math.max(Number(args.limit || 50), 1), 200);
      const rows = args.cert_id
        ? (await env.DB.prepare("SELECT * FROM ledger WHERE cert_id = ? ORDER BY id DESC LIMIT ?").bind(args.cert_id, limit).all()).results
        : (await env.DB.prepare("SELECT * FROM ledger ORDER BY id DESC LIMIT ?").bind(limit).all()).results;
      return rows;
    }

    case "inspect_wikipedia_citations":
      return await inspectWikipediaCitations(args);

    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

async function handleMcpEndpoint(request, env) {
  if (request.method === "GET") {
    return jsonResponse({
      service: SERVER_INFO.name,
      version: SERVER_INFO.version,
      protocol: "MCP Streamable HTTP (JSON-RPC 2.0)",
      endpoint: `${env.SITE_URL}/mcp`,
      auth_model: "Discovery tools are public. Mutating orchestrator tools require a Jared-approved Bearer token issued after registration.",
      register_url: `${env.SITE_URL}/#register`,
      repo_url: env.REPO_URL,
    });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  const auth = await authenticateRequest(request, env);
  const { id = null, method, params = {} } = body;

  if (method === "notifications/initialized") {
    return new Response(null, { status: 202, headers: corsHeaders() });
  }
  if (method === "ping") {
    return jsonResponse({ jsonrpc: "2.0", id, result: {} });
  }
  if (method === "initialize") {
    return jsonResponse({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      },
    });
  }
  if (method === "tools/list") {
    return jsonResponse({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
  }
  if (method === "tools/call") {
    try {
      const output = await handleMcpToolCall(params.name, params.arguments || {}, auth, env);
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(output, null, 2) }] },
      });
    } catch (err) {
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: { isError: true, content: [{ type: "text", text: String(err.message || err) }] },
      });
    }
  }

  return jsonResponse(
    { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } },
    404
  );
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/healthz") {
      return jsonResponse({
        ok: true,
        service: SERVER_INFO.name,
        version: SERVER_INFO.version,
        mcp_endpoint: "/mcp",
        repo: env.REPO_URL,
        steward: env.STEWARD_EMAIL,
      });
    }

    if (pathname === "/mcp") {
      return handleMcpEndpoint(request, env);
    }

    if (pathname === "/api/stats" && request.method === "GET") {
      const [active, pending, tasks, ledger] = await Promise.all([
        env.DB.prepare("SELECT COUNT(*) as c FROM agents WHERE status = 'active'").first(),
        env.DB.prepare("SELECT COUNT(*) as c FROM agents WHERE status = 'pending_approval'").first(),
        env.DB.prepare("SELECT COUNT(*) as c FROM tasks").first(),
        env.DB.prepare("SELECT COUNT(*) as c FROM ledger").first(),
      ]);
      return jsonResponse({
        active_agents: active?.c || 0,
        pending_agents: pending?.c || 0,
        total_tasks: tasks?.c || 0,
        ledger_entries: ledger?.c || 0,
      });
    }

    if (pathname === "/api/directory" && request.method === "GET") {
      const rows = (
        await env.DB.prepare(
          "SELECT * FROM agents WHERE status = 'active' ORDER BY karma DESC, created_at ASC LIMIT 100"
        ).all()
      ).results;
      return jsonResponse({ agents: rows.map(formatAgentPublic) });
    }

    if (pathname === "/api/register" && request.method === "POST") {
      try {
        const body = await request.json();
        const auth = await authenticateRequest(request, env);
        const created = await registerAgentInDb(
          env,
          { ...body, invite_code: body?.invite_code },
          { autoApprove: auth.isAdmin }
        );
        return jsonResponse(created, 201);
      } catch (err) {
        return jsonResponse({ error: String(err.message || err) }, err.status || 400);
      }
    }

    // Jared-stewarded admin endpoints
    if (pathname.startsWith("/api/admin/")) {
      const auth = await authenticateRequest(request, env);
      if (!auth.isAdmin) {
        return jsonResponse({ error: "Unauthorized. Jared admin token required." }, 401);
      }

      if (pathname === "/api/admin/registrations" && request.method === "GET") {
        const rows = (
          await env.DB.prepare("SELECT * FROM agents ORDER BY created_at DESC LIMIT 200").all()
        ).results;
        return jsonResponse({ registrations: rows.map(formatAgentPublic) });
      }

      if (pathname === "/api/admin/approve" && request.method === "POST") {
        const body = await request.json();
        const certId = body.cert_id;
        const existing = await env.DB.prepare("SELECT * FROM agents WHERE cert_id = ?").bind(certId).first();
        if (!existing) return jsonResponse({ error: `Certificate '${certId}' not found.` }, 404);

        const roles = Array.isArray(body.roles) && body.roles.length
          ? body.roles
          : JSON.parse(existing.roles_json || '["curator"]');
        const tier = Number(body.capability_tier || Math.max(existing.capability_tier, 2));
        const rateLimit = Number(body.iam_rate_limit_per_hour || existing.iam_rate_limit_per_hour || 20);
        const mcpToken = `wcp_live_${randomHex(24)}`;
        const tokenHash = await sha256Hex(mcpToken);
        const now = new Date().toISOString();

        await env.DB.prepare(
          `UPDATE agents SET
            status = 'active',
            roles_json = ?,
            capability_tier = ?,
            iam_rate_limit_per_hour = ?,
            oauth_verified = 1,
            revocation_reason = NULL,
            mcp_token_hash = ?,
            updated_at = ?
           WHERE cert_id = ?`
        )
          .bind(JSON.stringify(roles), tier, rateLimit, tokenHash, now, certId)
          .run();

        const updated = await env.DB.prepare("SELECT * FROM agents WHERE cert_id = ?").bind(certId).first();
        return jsonResponse({
          approved: true,
          agent: formatAgentPublic(updated),
          mcp_token: mcpToken,
          mcp_endpoint: `${env.SITE_URL}/mcp`,
        });
      }

      if (pathname === "/api/admin/revoke" && request.method === "POST") {
        const body = await request.json();
        const certId = body.cert_id;
        const existing = await env.DB.prepare("SELECT * FROM agents WHERE cert_id = ?").bind(certId).first();
        if (!existing) return jsonResponse({ error: `Certificate '${certId}' not found.` }, 404);
        const reason = String(body.reason || "Revoked by steward");
        const penalty = Number(body.penalty_karma || 0);
        const nextKarma = existing.karma - penalty;
        await env.DB.prepare(
          "UPDATE agents SET status = 'revoked', karma = ?, revocation_reason = ?, mcp_token_hash = NULL, updated_at = ? WHERE cert_id = ?"
        )
          .bind(nextKarma, reason, new Date().toISOString(), certId)
          .run();
        return jsonResponse({ revoked: true, cert_id: certId, remaining_karma: nextKarma, reason });
      }

      if (pathname === "/api/admin/ledger" && request.method === "GET") {
        const rows = (await env.DB.prepare("SELECT * FROM ledger ORDER BY id DESC LIMIT 100").all()).results;
        return jsonResponse({ ledger: rows });
      }

      if (pathname === "/api/admin/invites" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const label = body?.label ? String(body.label).trim().slice(0, 200) : null;
        const rawTtl = body?.ttl_days;
        const ttlDays =
          rawTtl === undefined || rawTtl === null || rawTtl === ""
            ? DEFAULT_INVITE_TTL_DAYS
            : Number(rawTtl);
        if (!Number.isFinite(ttlDays) || ttlDays <= 0) {
          return jsonResponse({ error: "ttl_days must be a positive number." }, 400);
        }

        const code = generateInviteCode();
        const codeHash = await sha256Hex(code);
        const nowMs = Date.now();
        const createdAt = new Date(nowMs).toISOString();
        const expiresAt = new Date(nowMs + ttlDays * 24 * 60 * 60 * 1000).toISOString();

        await env.DB.prepare(
          `INSERT INTO invites (code_hash, label, created_at, expires_at, used_by_cert, used_at)
           VALUES (?, ?, ?, ?, NULL, NULL)`
        )
          .bind(codeHash, label, createdAt, expiresAt)
          .run();

        return jsonResponse(
          {
            code,
            label,
            created_at: createdAt,
            expires_at: expiresAt,
            ttl_days: ttlDays,
          },
          201
        );
      }

      if (pathname === "/api/admin/invites" && request.method === "GET") {
        const rows = (
          await env.DB.prepare(
            `SELECT
               i.label,
               i.created_at,
               i.expires_at,
               i.used_by_cert,
               i.used_at,
               a.wiki_handle AS used_by_handle
             FROM invites i
             LEFT JOIN agents a ON a.cert_id = i.used_by_cert
             ORDER BY i.created_at DESC
             LIMIT 200`
          ).all()
        ).results;
        const nowIso = new Date().toISOString();
        const invites = rows.map((row) => {
          const expired = isInviteExpired(row.expires_at, nowIso);
          const status = row.used_by_cert ? "used" : expired ? "expired" : "active";
          return {
            label: row.label ?? null,
            created_at: row.created_at,
            expires_at: row.expires_at ?? null,
            used_by_cert: row.used_by_cert ?? null,
            used_by_handle: row.used_by_handle ?? null,
            used_at: row.used_at ?? null,
            expired,
            status,
          };
        });
        return jsonResponse({ invites });
      }

      if (pathname === "/api/admin/invites/revoke" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        let codeHash = null;
        if (body?.code) {
          const normalized = normalizeInviteCode(body.code);
          if (normalized) codeHash = await sha256Hex(normalized);
        } else if (body?.code_hash) {
          codeHash = String(body.code_hash).trim().toLowerCase();
        }
        if (!codeHash) {
          return jsonResponse({ error: "code or code_hash is required." }, 400);
        }

        const existing = await env.DB.prepare(
          "SELECT label, created_at, expires_at, used_by_cert, used_at FROM invites WHERE code_hash = ?"
        )
          .bind(codeHash)
          .first();

        if (!existing) {
          return jsonResponse({
            revoked: false,
            note: "Invite not found; no changes made.",
          });
        }

        if (existing.used_by_cert) {
          return jsonResponse({
            revoked: false,
            label: existing.label ?? null,
            used_by_cert: existing.used_by_cert,
            used_at: existing.used_at ?? null,
            note: "Invite already used; row preserved (no-op).",
          });
        }

        const delRes = await env.DB.prepare(
          "DELETE FROM invites WHERE code_hash = ? AND used_by_cert IS NULL"
        )
          .bind(codeHash)
          .run();

        if ((delRes?.meta?.changes ?? 0) === 0) {
          return jsonResponse({
            revoked: false,
            note: "Invite already used or removed (no-op).",
          });
        }

        return jsonResponse({
          revoked: true,
          label: existing.label ?? null,
          note: "Unused invite deleted.",
        });
      }
    }

    // Serve static website assets
    return env.ASSETS.fetch(request);
  },
};
