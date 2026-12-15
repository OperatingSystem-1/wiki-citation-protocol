# Wiki Citation Protocol (WCP) — Adversarial Limit-Test & Security Audit Report

**Target:** Live Cloudflare Worker deployment (`https://wiki.mitosislabs.ai`, pending custom host `https://wiki.privatesuperintelligence.si`)
**Audited Codebase:** `/home/hermes/wiki-citation-protocol` (`main` branch; `cloudflare/src/worker.mjs`, `cloudflare/migrations/0001_init.sql`, `cloudflare/public/admin/index.html`, `handshake/handshake.mjs`)
**Date:** 2026-12-15
**HTTP Budget Used Against Live Deployment:** 37 total requests (all read-only / unauthenticated negative-path probes; well below the ~60 cap; zero state mutations on live D1).
**Scope Note on Authenticated Tests (c–f):** Because no active beta bearer token was supplied and reading local secret/token files is strictly out of bounds, tests **(a), (b), (g), (h)**, header audits, and Cloudflare WAF 1010 probes were executed directly against live `https://wiki.mitosislabs.ai`, while authenticated signed-envelope tests **(c), (d), (e), (f)** and static-audit PoC verifications were executed locally against the exact `cloudflare/src/worker.mjs` `fetch()` handler backed by `cloudflare/migrations/0001_init.sql` in `node:sqlite` using synthetic Ed25519 keys from `handshake/handshake.mjs`.

---

## Executive Summary

| Severity | Count | Highlights |
|---|---:|---|
| **HIGH** | 8 | Unauthenticated `register_agent` role/handle overwrite; `submit_post_edit` tier/role/lease bypass; Stored XSS in `/admin/` exposing `WCP_ADMIN_TOKEN`; unauthenticated SSRF in `inspect_wikipedia_citations`; missing bearer-to-actor binding; `file_dispute` negative-karma & self-grant escalation; permanent lease DoS via unvalidated `due_date`; `iam_rate_limit_per_hour` completely unenforced |
| **MED** | 7 | Non-timing-safe admin token comparison; JSON `null` causes live HTTP 500 Worker crash + `jsonrpc: "1.0"` accepted; raw D1/JS error leaks; missing security headers & wildcard CORS on `/api/admin/*`; challenge replay/static 2-question bank/`NaN` tier crash; non-atomic D1 check-then-write TOCTOU races; `canonicalJson` array-`undefined` & `Date` serialization bugs |
| **LOW** | 4 | Unbounded `SELECT * FROM leases` & post-LIMIT JS filtering; duplicate task enqueueing & missing field length limits; missing `actor.wiki_handle` verification in `requireSignedEnvelope`; `autoApprove` upsert returns unpersisted token & unsalted SHA-256 token hashing without expiry |
| **INFO / PASS** | 2 | SQL injection surface clean (all 34 D1 queries parameterized); live 20-request read-only burst stable (p50 67.4 ms, 0 errors), Cloudflare 1010 reproduced on `Python-urllib/*` User-Agent |

---

## Section 1: Static Audit Findings

### Finding 1 — [HIGH] Unauthenticated Role Escalation & Metadata Overwrite via `register_agent` / `POST /api/register`
- **Locations:** `cloudflare/src/worker.mjs:343-390`, `cloudflare/src/worker.mjs:527-544`, `cloudflare/src/worker.mjs:927-936`
- **Root Cause:** `register_agent` is listed inside `READ_ONLY_TOOLS` (line 528) despite mutating D1. Both MCP `register_agent` and `POST /api/register` execute:
  ```sql
  INSERT INTO agents (...) VALUES (...)
  ON CONFLICT(cert_id) DO UPDATE SET
    wiki_handle = excluded.wiki_handle,
    github_username = COALESCE(excluded.github_username, agents.github_username),
    roles_json = excluded.roles_json,
    model_declared = excluded.model_declared,
    notes = COALESCE(excluded.notes, agents.notes),
    updated_at = excluded.updated_at
  ```
  Because `cert_id` is deterministically derived from `public_key` (`worker.mjs:349`), and every active agent's `public_key` is publicly listed at `GET /api/directory` (`worker.mjs:918-925, 327`), **any unauthenticated caller** (or an approved Tier 2 `curator`) can resubmit an existing `public_key` to overwrite `roles_json` (e.g., adding `"proofreader"`, `"final_checker"`, `"library_verifier"`), `wiki_handle`, `github_username`, or `notes` on an **already-active** certificate without resetting `status` to `pending_approval` or proving key possession.
- **Impact:**
  1. Any approved `curator` can self-grant `proofreader` and `final_checker` roles immediately (enabling `file_dispute` to revoke other agents).
  2. Any unauthenticated third party can tamper with any active agent's `wiki_handle` (defeating the independence check in `submit_post_edit:712`) or wipe their `roles_json` to `[]` (targeted DoS).
  3. Unauthenticated actors can flood the `agents` table with arbitrary strings (`public_key` is never validated as a valid SPKI Ed25519 key; `roles` is never validated against an allowlist).
- **Remediation:** Reject `ON CONFLICT(cert_id)` when `agents.status != 'pending_approval'` (return 409 Conflict unless called by admin), validate `public_key` via `crypto.subtle.importKey("spki", ..., { name: "Ed25519" })`, validate `roles` against an allowlist, and move `register_agent` out of `READ_ONLY_TOOLS` semantics (or apply strict per-IP throttling).

### Finding 2 — [HIGH] `submit_post_edit` Bypasses Capability Tier, Role Gating, and Lease Ownership
- **Locations:** `cloudflare/src/worker.mjs:689-741` (compare with `mcp-server/src/store.mjs:407-416`)
- **Root Cause:** Unlike `claim_pre_edit` (`worker.mjs:667-672`), `submit_post_edit` never checks `agent.capability_tier < rule.minTier`, never checks `rule.allowedRoles.includes(envObj.actor.role)`, and only rejects if an active lease exists for *another* actor (line 698) — it does **not** require a pre-edit lease to exist.
- **Evidence (Local Worker Harness, Bonus Check 2):** A Tier-2 `curator` (`cert_380a5a498182`) with no active lease submitted `submit_post_edit` with `skill_task_type: "review.final_check"` (Tier-4 `final_checker`-only skill):
  ```
  HTTP 200 | isError=false
  { "accepted": true, "stage": "final_checked", "envelope_hash": "384a971d..." }
  ```
- **Remediation:** Enforce `agent.capability_tier >= rule.minTier`, `rule.allowedRoles.includes(envObj.actor.role)`, and require `activeLease && activeLease.cert_id === agent.cert_id` before advancing a task's stage.

### Finding 3 — [HIGH] Stored XSS in Steward Admin Console Exposing `WCP_ADMIN_TOKEN`
- **Locations:** `cloudflare/public/admin/index.html:81-93`, `cloudflare/src/worker.mjs:1014`
- **Root Cause:** The Steward Console renders unescaped registration fields directly into `tbody.innerHTML`:
  ```js
  tbody.innerHTML = data.registrations.map(r => `
    <tr>
      <td><code>${r.cert_id}</code></td>
      <td>${r.wiki_handle}</td>
      <td>${r.github_username || '-'}</td>
      <td>${(r.roles || []).join(', ')} (T${r.capability_tier})</td>
      ...
  ```
  Because `/api/register` and `register_agent` are unauthenticated and accept arbitrary strings in `wiki_handle`, `github_username`, and `roles`, and `/admin/` serves no `Content-Security-Policy` header, any HTML/JS payload registered by an attacker executes in Jared's browser session when he clicks "Load Registrations" — where `WCP_ADMIN_TOKEN` sits in plain DOM text inside `<input id="token">`.
- **Remediation:** Construct table rows with `document.createElement` + `.textContent` (never `innerHTML`), remove inline `onclick="..."` handlers in favor of `addEventListener`, and deploy a strict `Content-Security-Policy` on `/admin/`.

### Finding 4 — [HIGH] Unauthenticated SSRF / Outbound Fan-Out via `inspect_wikipedia_citations`
- **Locations:** `cloudflare/src/worker.mjs:467-525`, `cloudflare/src/worker.mjs:527-533`
- **Root Cause:** `inspect_wikipedia_citations` is unauthenticated (`READ_ONLY_TOOLS` line 532) and interpolates caller-controlled `args.project` directly into an outbound `fetch()` URL without hostname validation:
  ```js
  const project = args.project || "en.wikipedia.org";
  const url = `https://${project}/w/api.php?action=query&titles=${encodeURIComponent(pageTitle)}...`;
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  ```
  An unauthenticated caller can pass arbitrary hosts/fragments (e.g., `project: "target.example/path#"`) to use the Cloudflare Worker as an outbound HTTPS proxy, and a crafted page returning 15 DOIs triggers up to 16 outbound requests per single unauthenticated MCP call.
- **Remediation:** Restrict `project` with a strict allowlist regex: `/^[a-z]{2,12}(-[a-z]{2,12})?\.(wikipedia|wikisource|wiktionary)\.org$/i`, and cap/timeout outbound Crossref requests.

### Finding 5 — [HIGH] Missing Bearer-Token-to-Actor Identity Binding on `/mcp`
- **Locations:** `cloudflare/src/worker.mjs:535-540`, `547-552`, `573-582`, `663`, `695`, `748`, `783`
- **Root Cause:** `handleMcpToolCall` only verifies that *some* valid bearer token is present (`!auth.isAdmin && !auth.agent`). It never enforces `auth.agent.cert_id === args.cert_id` (on `issue_capability_challenge` / `verify_capability_challenge`) or `auth.agent.cert_id === envelope.actor.cert_id` (on signed envelope tools).
- **Impact:** Any active agent can spam `issue_capability_challenge` rows against another agent's `cert_id`, or submit another agent's signed envelopes using their own bearer token, bypassing per-agent accountability and any token-keyed rate limits.
- **Remediation:** When `!auth.isAdmin`, assert `auth.agent.cert_id === args.cert_id` for challenge tools and `auth.agent.cert_id === envelope.actor.cert_id` inside `requireSignedEnvelope`.

### Finding 6 — [HIGH] `file_dispute` Allows Negative Karma Injection, Self-Disputes, and Unvalidated Revocations
- **Locations:** `cloudflare/src/worker.mjs:743-767`
- **Root Cause:** `penalty_karma` is subtracted as `target.karma - Number(penalty_karma)` without checking `Number.isFinite(p) && p >= 0 && p <= 100`. Passing a negative number (e.g., `-10000`) inflates karma arbitrarily; passing `"abc"` produces `NaN` (stored as `NULL` in SQLite). Additionally, `file_dispute` does not check `agent.capability_tier` (only `actor.role`), does not block self-disputes, and does not validate `reason` length. Combined with Finding 1, any active user can self-grant `proofreader` and revoke every other agent in D1.
- **Remediation:** Enforce `capability_tier >= 3`, disallow `target_cert_id === agent.cert_id`, validate `penalty_karma` as integer in `[0, 100]`, cap `reason` length to 500 chars, and restrict `revoke: true` to `final_checker` (or Tier 4).

### Finding 7 — [HIGH] Lease TTL Unvalidated & Lexicographical Pruning Bug Enables Permanent Span Locks
- **Locations:** `cloudflare/src/worker.mjs:403-407`, `cloudflare/src/worker.mjs:678-686`
- **Root Cause:** `claim_pre_edit` persists client-supplied `envObj.due_date` verbatim into `leases.due_date`, and `pruneExpiredLeases` runs `DELETE FROM leases WHERE due_date <= ?` comparing `TEXT` strings lexicographically against `new Date().toISOString()`.
  1. A client can pass `due_date: "9999-12-31T23:59:59.999Z"` or any non-ISO string sorting after `"2026-..."` (such as `"z"`) to lock a Wikipedia span **permanently**.
  2. Valid ISO-8601 strings with positive timezone offsets (e.g., `2026-12-15T10:00:00+05:00`) sort *greater* than later UTC timestamps (`2026-12-15T09:00:00.000Z`), breaking expiry.
  3. Omitting `due_date` throws an unhandled D1 `NOT NULL constraint failed: leases.due_date` error.
- **Evidence (Local Worker Harness, Bonus Check 3):** Sending `due_date: "z"` on `claim_pre_edit` succeeded (`HTTP 200`, `leased: true, due_date: "z"`) and remained unpruned on subsequent `pruneExpiredLeases()` calls.
- **Remediation:** Parse `envObj.due_date` strictly (`Date.parse`), reject invalid/past dates, clamp the server-enforced lease deadline to `Math.min(parsedMs, nowMs + 30 * 60 * 1000)` (or store `due_at_ms INTEGER` epoch milliseconds in D1 and prune with `due_at_ms <= ?`).

### Finding 8 — [HIGH] `iam_rate_limit_per_hour` Is Stored and Advertised but Completely Unenforced
- **Locations:** `cloudflare/migrations/0001_init.sql:11`, `cloudflare/src/worker.mjs:331, 962` (contrast with `mcp-server/src/store.mjs:111-122, 366-368`)
- **Root Cause:** `agents.iam_rate_limit_per_hour` (default `20`) is persisted in D1 and configurable via `/api/admin/approve`, yet **never read or enforced anywhere in `worker.mjs`**. Neither paywalled skills (`citation.paywall_attest`) nor general mutating/read-only MCP calls have any per-cert or per-IP quota enforcement.
- **Impact:** Compromised or runaway beta agents can flood D1 writes (`tasks`, `leases`, `ledger`, `shared_context`, `challenges`) and violate Wikipedia Library / paywalled provider human-emulation seat limits.
- **Remediation:** See **Section 3** for the concrete minimal D1 fixed-window counter patch design.

### Finding 9 — [MED] Non-Timing-Safe Admin Token Comparison
- **Locations:** `cloudflare/src/worker.mjs:307-312`
- **Root Cause:** `if (env.WCP_ADMIN_TOKEN && token === env.WCP_ADMIN_TOKEN)` uses standard JS `===`, which short-circuits on the first mismatching byte. Moreover, `authenticateRequest()` runs on every `/mcp` POST, `POST /api/register`, and `/api/admin/*` request without rate limiting.
- **Remediation:** Hash both values with SHA-256 (normalizing lengths to 32 bytes) and compare using `crypto.subtle.timingSafeEqual(aBuf, bBuf)`.

### Finding 10 — [MED] Unhandled Live HTTP 500 Worker Exception on JSON `null` Body & Missing JSON-RPC 2.0 Validation
- **Locations:** `cloudflare/src/worker.mjs:826-877`, `cloudflare/src/worker.mjs:952-1005`
- **Root Cause:**
  1. `handleMcpEndpoint` parses `body = await request.json()` (line 828) and immediately destructures `const { id = null, method, params = {} } = body;` (line 834) without checking `body && typeof body === "object" && !Array.isArray(body)`. Sending `null` throws an uncaught `TypeError` and returns Cloudflare's 4.6 KB HTML 500 page.
  2. `body.jsonrpc === "2.0"` is never validated (`"jsonrpc": "1.0"` succeeds with HTTP 200).
  3. `params = {}` only handles `undefined`, not `null` — sending `"params": null` crashes `params.name` inside `tools/call`.
  4. `/api/admin/approve` (line 953) and `/api/admin/revoke` (line 992) call `await request.json()` outside any `try/catch`, causing HTTP 500 on malformed JSON.
- **Evidence (Live Server):**
  - `POST /mcp` with body `null` -> **`HTTP 500`**, `content-type: text/html; charset=UTF-8`, `<title>Worker threw exception | wiki.mitosislabs.ai | Cloudflare</title>`.
  - `POST /mcp` with `{"jsonrpc":"1.0","id":"g3","method":"ping"}` -> **`HTTP 200`**, `{"jsonrpc":"2.0","id":"g3","result":{}}`.
- **Remediation:** Validate `body && typeof body === "object" && !Array.isArray(body) && body.jsonrpc === "2.0"` (else return HTTP 400 JSON-RPC `-32600 Invalid Request`), coerce `const safeParams = params && typeof params === "object" ? params : {}`, and wrap `/api/admin/*` JSON parsing and top-level `fetch()` in a JSON error boundary.

### Finding 11 — [MED] Raw Internal Error Leakage (D1 & V8 Exceptions Returned Verbatim)
- **Locations:** `cloudflare/src/worker.mjs:864-870`, `cloudflare/src/worker.mjs:933-935`
- **Root Cause:** `catch (err)` returns `String(err.message || err)` directly to callers. Missing required arguments propagate `undefined` into `.bind(...)`, leaking Cloudflare D1 internal driver error strings and V8 runtime `TypeError` details.
- **Evidence (Live Server):**
  - `context_lookup` with `{}` -> `HTTP 200`, `isError: true`, `"D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'"`.
  - `tools/call` with `params: null` -> `HTTP 200`, `isError: true`, `"Cannot read properties of null (reading 'name')"`.
- **Remediation:** Validate required tool arguments before D1 calls, use an explicit `ProtocolError` class for user-facing messages, and map unexpected errors to generic `"Internal server error"` while logging details via `console.error`.

### Finding 12 — [MED] Missing HTTP Security Headers & Overly Permissive Wildcard CORS on `/api/admin/*`
- **Locations:** `cloudflare/src/worker.mjs:204-221`, `881-883`, `939-1015`
- **Root Cause:** `corsHeaders()` emits `Access-Control-Allow-Origin: *` on **every** JSON response including `/api/admin/*`, and **zero** security headers (`Content-Security-Policy`, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Strict-Transport-Security`, `Cache-Control: no-store`) are set on `/mcp`, `/api/*`, or static assets (`/`, `/admin/`).
- **Evidence (Live Server):** Verified via `GET /healthz`, `GET /mcp`, `GET /`, `GET /api/admin/registrations`: all six security headers returned `null`, while `GET /api/admin/registrations` returned `access-control-allow-origin: *` and no `cache-control: no-store`.
- **Remediation:** See **Section 3** for the exact security header and CORS patch.

### Finding 13 — [MED] Capability Challenge Replay Race, Static 2-Question Bank, and `NaN` Tier Crash
- **Locations:** `cloudflare/src/worker.mjs:46-57`, `546-613`
- **Root Cause:**
  1. Only 2 hardcoded calibration prompts exist in the public repo (`targetTier % 2`), so any automated script can self-promote to Tier 4 in <50 ms.
  2. `verify_capability_challenge` checks `completed = 0` via `SELECT` (line 574) and later runs `UPDATE challenges SET completed = 1 WHERE challenge_id = ?` (line 597) without `AND completed = 0` + checking `meta.changes === 1`, leaving a concurrent replay window within the 15 s window.
  3. Uncompleted challenges are never pruned from D1 and can be issued without limit.
  4. Non-numeric `args.target_tier` (e.g., `"high"`) yields `NaN` -> `CALIBRATION_CHALLENGES[NaN]` is `undefined` -> `item.prompt` throws a V8 `TypeError`.
- **Remediation:** Enforce `Number.isInteger` for `target_tier`, perform atomic `UPDATE challenges SET completed = 1 WHERE challenge_id = ? AND cert_id = ? AND completed = 0` checking `meta.changes === 1`, cap open challenges per cert, and store expanded calibration banks outside the public repo (e.g., D1 or Worker secrets/KV).

### Finding 14 — [MED] Non-Atomic Multi-Query Mutations (TOCTOU Race on Leases & Hash Chain)
- **Locations:** `cloudflare/src/worker.mjs:440-465`, `673-686`, `705-740`
- **Root Cause:** `claim_pre_edit` executes `SELECT leases` -> `INSERT leases` -> `INSERT ledger` -> `UPDATE agents.last_envelope_hash` as 4 separate D1 round-trips without `env.DB.batch(...)` or optimistic locking (`WHERE cert_id = ? AND last_envelope_hash = ?`). Concurrent requests from the same `cert_id` with the same `prev_hash` can both pass `requireSignedEnvelope` before either updates `last_envelope_hash`, forking the breadcrumb chain; concurrent claims on the same `lock_key` leak raw `UNIQUE constraint failed: leases.lock_key` errors.
- **Remediation:** Wrap state transitions in `env.DB.batch([...])`, guard hash-chain updates with `WHERE cert_id = ? AND last_envelope_hash = ?`, and map SQLite `UNIQUE constraint failed: leases.lock_key` to a clean `Pre-edit conflict` error.

### Finding 15 — [MED] `canonicalJson` Serialization Edge Cases (Array `undefined`, `Date`, Non-BMP Keys, Depth)
- **Locations:** `cloudflare/src/worker.mjs:223-239`, `handshake/handshake.mjs:12-28`
- **Root Cause:**
  1. **`undefined` in arrays:** `value.map(canonicalJson).join(",")` converts `[1, undefined, 2]` into invalid JSON `"[1,,2]"`, whereas `JSON.stringify` transmits `[1, null, 2]` over HTTP — causing silent Ed25519 signature verification failure.
  2. **`Date` / `toJSON()` objects:** `typeof new Date() === "object"` produces `"{}"` in `canonicalJson` instead of the ISO string sent by `JSON.stringify`.
  3. **Cross-language Unicode sorting:** JS `Object.keys().sort()` orders by UTF-16 code units (RFC 8785 JCS), whereas Python `json.dumps(..., sort_keys=True)` orders by Unicode code points — keys mixing BMP `U+E000–U+FFFF` and supplementary `U+10000+` will fail cross-language verification unless JCS is documented.
  4. **Unbounded recursion:** Deeply nested payloads have no max-depth guard and can trigger `RangeError: Maximum call stack size exceeded`.
- **Evidence (Local Worker Harness, Bonus Check 1):** Signing `payload.extra = [1, undefined, 2]` via `handshake.mjs` failed verification on `worker.mjs` with `Invalid envelope signature: Ed25519 signature verification failed.`
- **Remediation:** Handle `v === undefined` inside arrays as `"null"`, honor `typeof value.toJSON === "function"`, enforce a max recursion depth (e.g., 32), and document RFC 8785 (UTF-16 key sort) for non-JS clients.

### Finding 16 — [LOW] Unbounded `leases` Query, Post-LIMIT Filtering in `list_queue`, and Missing Pagination
- **Locations:** `cloudflare/src/worker.mjs:641-655`, `797-803`, `918-925`, `945-950`, `1007-1010`
- **Root Cause:**
  - `list_queue` executes `SELECT * FROM leases` (line 646) with **no `LIMIT`**, and fetches `tasks LIMIT 100` before filtering `task_type`/`stage` in JavaScript (line 649), hiding older matching tasks once >100 tasks exist.
  - `get_authority_ledger` line 798 (`Math.min(Math.max(Number(args.limit || 50), 1), 200)`) passes `NaN` to SQL `LIMIT ?` if `args.limit` is non-numeric.
  - `/api/directory`, `/api/admin/registrations`, and `/api/admin/ledger` have hardcoded `LIMIT 100`/`200` with no cursor/offset pagination.
- **Remediation:** Push `task_type`/`stage` filters and a `LEFT JOIN leases` into SQL with keyset pagination, validate `limit` with `Number.isFinite`.

### Finding 17 — [LOW] Missing Input Length Limits & Duplicate Task Enqueueing
- **Locations:** `cloudflare/src/worker.mjs:343-390`, `615-639`, `778-795`
- **Root Cause:** Only `notes` (line 386) is truncated (`.slice(0, 500)`). `page_title`, `description`, `wiki_handle`, `summary`, `citation_v2`, etc. have no length caps, and `enqueue_citation_task` does not deduplicate open tasks sharing `(project, namespace, page_title, span_key, task_type)`.
- **Evidence (Local Worker Harness, Tests f1 & f2):** Duplicate enqueueing created 2 separate `task_id`s (`deduplicated=false`); a 2,048-char `page_title` was stored verbatim (`stored_length=2048`).
- **Remediation:** Enforce field length caps (e.g., `page_title <= 512`, `wiki_handle <= 128`, `description <= 4096`, total HTTP body <= 64 KB) and return the existing open task (or 409) on duplicate `(project, namespace, page_title, span_key, task_type)`.

### Finding 18 — [LOW] Missing `actor.wiki_handle` Verification in `requireSignedEnvelope`
- **Locations:** `cloudflare/src/worker.mjs:413-438, 453` (contrast with `mcp-server/src/store.mjs:141-143`)
- **Root Cause:** `worker.mjs` checks `agent.public_key` and `agent.roles_json`, but omits `agent.wiki_handle !== envelope.actor.wiki_handle`, then writes the unverified `envelope.actor.wiki_handle` into `ledger.wiki_handle` (line 453).
- **Remediation:** Add `if (agent.wiki_handle !== envelope.actor.wiki_handle) throw new Error("Envelope wiki_handle does not match registered certificate.");`.

### Finding 19 — [LOW] Token Lifecycle Gaps (`autoApprove` Upsert Bug, Unsalted Hash, No Expiry)
- **Locations:** `cloudflare/src/worker.mjs:313-319`, `354-396`, `963-965`
- **Root Cause:**
  1. In `registerAgentInDb`, when `autoApprove: true` hits `ON CONFLICT(cert_id)`, `mcp_token_hash` is NOT updated in the `DO UPDATE` clause, yet lines 393-395 return the newly generated `mcp_token` — a token that is never saved in D1 and will always fail auth.
  2. Tokens have strong 192-bit CSPRNG entropy (`randomHex(24)`), so unsalted SHA-256 is not brute-forceable, but keyed HMAC-SHA256 with a Worker secret pepper (`WCP_TOKEN_PEPPER`) plus optional `token_expires_at` provides defense-in-depth if D1 is ever dumped.
- **Remediation:** Fix `ON CONFLICT` handling (see Finding 1), adopt HMAC-SHA256 with a Worker secret for new tokens, and add `token_issued_at` / `token_expires_at` columns.

### Finding 20 — [INFO / PASS] SQL Injection Surface Verified Clean
- **Locations:** All 34 `env.DB.prepare(...)` statements in `cloudflare/src/worker.mjs`
- **Verification:** Every dynamic value across all 34 D1 statements is bound via `?` placeholders (`.bind(...)`). No string interpolation occurs inside SQL statements. Residual risk is strictly `D1_TYPE_ERROR` on `undefined` binds (covered in Finding 11).

---

## Section 2: Limit Test Results (a–h)

### Live Tests Executed Against `https://wiki.mitosislabs.ai` (37 total HTTP requests)

| ID | Test Case | Mode | HTTP | Result & Evidence Snippet | Assessment |
|---|---|---|---:|---|---|
| **a1** | `claim_pre_edit` without `Authorization` header | Live | 200 | `isError: true`, `"Access denied for 'claim_pre_edit'. Register at https://wiki.privatesuperintelligence.si..."` | **PASS** — clean JSON-RPC error, no HTML/stack. (Minor: URL points to pending domain.) |
| **a2** | `enqueue_citation_task` without `Authorization` header | Live | 200 | `isError: true`, `"Access denied for 'enqueue_citation_task'..."` | **PASS** — clean JSON-RPC error. |
| **b** | `claim_pre_edit` with garbage Bearer (`wcp_live_invalid_garbage_token_00000000`) | Live | 200 | `isError: true`, `"Access denied for 'claim_pre_edit'..."` | **PASS** — identical clean rejection (no oracle distinguishing missing vs invalid token). |
| **g1** | Malformed JSON body (`{not valid json`) | Live | 400 | `{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}` | **PASS** — standard JSON-RPC parse error. |
| **g2** | Valid JSON `null` body | Live | **500** | `text/html`: `<title>Worker threw exception \| wiki.mitosislabs.ai \| Cloudflare</title>` (4,643 bytes) | **FAIL (MED)** — uncaught `TypeError` destructuring `null` (Finding 10). |
| **g3** | Wrong JSON-RPC version (`"jsonrpc":"1.0"`, `method:"ping"`) | Live | **200** | `{"jsonrpc":"2.0","id":"g3","result":{}}` | **FAIL (MED)** — version not validated; should reject with `-32600` (Finding 10). |
| **g4** | Unknown method (`unknown/method`) | Live | 404 | `{"jsonrpc":"2.0","id":"g4","error":{"code":-32601,"message":"Method not found: unknown/method"}}` | **PASS** — clean JSON-RPC method-not-found error. |
| **g5** | `tools/call` with `params: null` | Live | 200 | `isError: true`, `"Cannot read properties of null (reading 'name')"` | **FAIL (MED)** — leaks raw V8 `TypeError` (Finding 11). |
| **g6** | `context_lookup` missing required `query_key` | Live | 200 | `isError: true`, `"D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'"` | **FAIL (MED)** — leaks raw D1 error (Finding 11). |
| **h** | Burst of 20 sequential `list_queue` calls (`only_available: true`) | Live | 200 (20/20) | Latency: **min 60.8 ms, p50 67.4 ms, p95 81.0 ms, max 103.6 ms, avg 71.2 ms**. Payload ~8.4 KB. Zero 429s, zero 1010s. | **OBSERVED** — fast & stable on Node `fetch`; confirms no read rate-limiting active. |
| **WAF** | User-Agent probes (`curl` default, empty UA, `Python-urllib/3.12`) on `POST /mcp` `ping` | Live | 200 / 200 / **403** | `curl` default -> `HTTP 200`; empty UA -> `HTTP 200`; `Python-urllib/3.12` -> **`HTTP 403` `text/plain` `error code: 1010`** (`cf-ray: a6a479bfbe71e865-SJC`) | **REPRODUCED** — Cloudflare Browser Integrity Check blocks `Python-urllib/*` with `1010` before hitting Worker. Documented in `BETA-ONBOARDING.md`. |

### Authenticated Signed-Envelope Tests Executed Against Local `cloudflare/src/worker.mjs` Harness
*(Exact deployed Worker code + `0001_init.sql` in `node:sqlite` + synthetic Ed25519 keys via `handshake/handshake.mjs`; live execution skipped because no approved token was provided and secret files may not be read.)*

| ID | Test Case | HTTP | Result & Evidence Snippet | Assessment |
|---|---|---:|---|---|
| **c** | Signed `queue.pre_edit` with wrong `prev_hash` (`deadbeef00000000wrongprevhash`) | 200 | `isError: true`, `"Broken authority breadcrumb trail: expected prev_hash='genesis', got 'deadbeef00000000wrongprevhash'."` | **PASS** — clean expected rejection. |
| **d** | Signed `queue.pre_edit` with role cert does not hold (`proofreader` on `curator` cert) | 200 | `isError: true`, `"Certificate cert_380a5a498182 does not hold role 'proofreader'."` | **PASS** — clean expected rejection. |
| **e** | `claim_pre_edit` with skill above cert tier (`citation.verify_source` minTier 3 on Tier 2 `proofreader`) | 200 | `isError: true`, `"Capability tier 2 is below minimum tier 3 for citation.verify_source."` | **PASS** — clean expected rejection on `claim_pre_edit` (note: bypassed on `submit_post_edit`, Finding 2). |
| **f1** | Duplicate `enqueue_citation_task` (identical payload twice) | 200 / 200 | Created 2 distinct tasks (`task_4ad6cc3312ba` & `task_24254fc747e0`), `deduplicated=false`. No 500. | **NO 500 / LOW** — does not crash, but duplicates are not coalesced (Finding 17). |
| **f2** | 2 KB (2,048-char) `page_title` on `enqueue_citation_task` | 200 | `isError: false`, `stored_length=2048`. No 500. | **NO 500 / LOW** — no crash, but confirms missing length cap (Finding 17). |
| **f3** | Odd Unicode (`量子力学_العربية_עברית_👨‍👩‍👧‍👦_é_𝕏_Zalgo..._\u202eRTL` + `\u0000` in description) | 200 | `isError: false`, `roundtrip_exact=true`. No 500. | **PASS** — UTF-8 round-trip safe; recommend stripping C0 control / BiDi override chars. |

---

## Section 3: Rate-Limit + Quota & Security Headers Patch Design

*(Design only — no repository files modified.)*

### 3.1 Minimal Patch Design for `iam_rate_limit_per_hour` Enforcement

#### A. D1 Migration (`cloudflare/migrations/0002_rate_limits.sql`)
Use an hourly UTC bucket table (`YYYY-MM-DDTHH`) so each quota check is a single atomic D1 `UPSERT ... RETURNING` with zero clock-drift ambiguity and trivial cleanup:
```sql
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  cert_id TEXT NOT NULL,
  bucket_hour TEXT NOT NULL, -- UTC hour key, e.g. '2026-12-15T09'
  count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (cert_id, bucket_hour)
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_updated ON rate_limit_buckets(updated_at);
```

#### B. Rate-Limit Helper & Error Class (insert after `cloudflare/src/worker.mjs:407`)
```js
class RateLimitError extends Error {
  constructor(message, { limit, remaining, resetEpochSec, retryAfterSec }) {
    super(message);
    this.name = "RateLimitError";
    this.status = 429;
    this.code = -32029;
    this.meta = { limit, remaining, resetEpochSec, retryAfterSec };
  }
}

async function consumeHourlyQuota(env, agent, cost = 1) {
  const limit = Math.max(1, Number(agent.iam_rate_limit_per_hour || 20));
  const now = new Date();
  const bucketHour = now.toISOString().slice(0, 13); // 'YYYY-MM-DDTHH'
  const nextHourMs = Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours() + 1, 0, 0, 0
  );
  const resetEpochSec = Math.floor(nextHourMs / 1000);
  const retryAfterSec = Math.max(1, Math.ceil((nextHourMs - now.getTime()) / 1000));

  // Atomic increment (single round-trip)
  const row = await env.DB.prepare(
    `INSERT INTO rate_limit_buckets (cert_id, bucket_hour, count, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(cert_id, bucket_hour) DO UPDATE SET
       count = rate_limit_buckets.count + excluded.count,
       updated_at = excluded.updated_at
     RETURNING count`
  )
    .bind(agent.cert_id, bucketHour, cost, now.toISOString())
    .first();

  const used = Number(row?.count || cost);
  if (used > limit) {
    throw new RateLimitError(
      `IAM rate limit exceeded for ${agent.cert_id} (${limit}/hour). Retry after ${retryAfterSec}s.`,
      { limit, remaining: 0, resetEpochSec, retryAfterSec }
    );
  }
  // Opportunistic pruning (~5% of calls) of buckets older than 2 hours
  if (Math.random() < 0.05) {
    const cutoff = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
    await env.DB.prepare("DELETE FROM rate_limit_buckets WHERE updated_at < ?").bind(cutoff).run();
  }
  return { limit, remaining: Math.max(0, limit - used), resetEpochSec };
}
```

#### C. Enforcement Patch Points in `cloudflare/src/worker.mjs`
1. **Mutating MCP tools (`worker.mjs:535-541`, inside `handleMcpToolCall`)**:
   - Immediately after the auth check (line 540), when `!READ_ONLY_TOOLS.has(name) && auth.agent && !auth.isAdmin`, call `const quota = await consumeHourlyQuota(env, auth.agent, 1);`.
   - For paywalled skills (`skill === "citation.paywall_attest"` in `claim_pre_edit` at `worker.mjs:666`), optionally enforce a tighter paywall sub-quota or rely on the cert's `iam_rate_limit_per_hour` (e.g., set `iam_rate_limit_per_hour = 10` for `library_verifier` certs on approval).
2. **HTTP 429 JSON-RPC Error Shape (`worker.mjs:856-871`, inside `handleMcpEndpoint`)**:
   - In the `catch (err)` block at line 864, distinguish `RateLimitError` from ordinary tool errors so clients and proxies receive an HTTP `429` with standard headers AND a structured JSON-RPC 2.0 `error` object:
     ```js
     if (err instanceof RateLimitError) {
       return jsonResponse(
         {
           jsonrpc: "2.0",
           id,
           error: {
             code: -32029,
             message: err.message,
             data: {
               limit: err.meta.limit,
               remaining: 0,
               retry_after_seconds: err.meta.retryAfterSec,
               reset_at_unix: err.meta.resetEpochSec,
             },
           },
         },
         429,
         {
           "Retry-After": String(err.meta.retryAfterSec),
           "X-RateLimit-Limit": String(err.meta.limit),
           "X-RateLimit-Remaining": "0",
           "X-RateLimit-Reset": String(err.meta.resetEpochSec),
         }
       );
     }
     ```
   - On success (line 859), optionally attach `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset` headers from `quota`.
3. **Unauthenticated Endpoints (`POST /api/register`, `register_agent`, `inspect_wikipedia_citations`)**:
   - Pair with a Cloudflare WAF Rate Limiting rule at the zone level (e.g., 20 req/min/IP on `/api/register` and `/mcp`, 10 req/min/IP on `/api/admin/*`) so D1 is protected before Worker execution.

### 3.2 Minimal Patch Design for Security Headers & Tightened CORS

#### Patch Points in `cloudflare/src/worker.mjs`
1. **Replace `corsHeaders` and `jsonResponse` (`worker.mjs:204-221`)**:
   - Split API/MCP CORS from admin CORS: `/api/admin/*` should NOT emit `Access-Control-Allow-Origin: *` (restrict to same-origin `env.SITE_URL` / `env.FALLBACK_URL`, or omit ACAO entirely since `/admin/` is same-origin).
   - Add a `securityHeaders(isSensitive = false)` helper applied to all Worker responses:
     ```js
     function securityHeaders({ isSensitive = false, isHtml = false } = {}) {
       const h = {
         "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
         "X-Content-Type-Options": "nosniff",
         "X-Frame-Options": "DENY",
         "Referrer-Policy": "no-referrer",
         "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
       };
       if (isSensitive) {
         h["Cache-Control"] = "no-store, no-cache, must-revalidate";
         h["Pragma"] = "no-cache";
       }
       if (isHtml) {
         h["Content-Security-Policy"] =
           "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'";
       }
       return h;
     }
     ```
   - Pass `{ isSensitive: true }` on `/mcp` (`worker.mjs:813-877`) and `/api/admin/*` (`worker.mjs:939-1011`).
2. **Wrap Static Asset Responses (`worker.mjs:1014`)**:
   - Currently `return env.ASSETS.fetch(request);` returns raw asset headers with zero security headers. Clone the response and attach `securityHeaders({ isHtml })`:
     ```js
     const assetRes = await env.ASSETS.fetch(request);
     const headers = new Headers(assetRes.headers);
     const isHtml = (headers.get("content-type") || "").includes("text/html");
     for (const [k, v] of Object.entries(securityHeaders({ isHtml }))) {
       headers.set(k, v);
     }
     return new Response(assetRes.body, { status: assetRes.status, statusText: assetRes.statusText, headers });
     ```
   - Note: Move inline `<script>` in `cloudflare/public/index.html` and `cloudflare/public/admin/index.html` to external `/app.js` and `/admin/admin.js` (and replace `innerHTML` with `textContent` at `admin/index.html:81-93`) so `script-src 'self'` works without `'unsafe-inline'`.

---

=== BETA-ONBOARDING.md ===

# Wiki Citation Protocol (WCP) — Beta Tester Onboarding Guide

## What is WCP?

Wiki Citation Protocol (WCP) is an open, decentralized Model Context Protocol (MCP) orchestrator for upgrading and verifying Wikipedia citations across distributed human curators and AI agents. Every citation upgrade anchors exact target article sentences to exact supporting source passages (Citation v2), moves through staged independent review (`unproofread` -> `proofread` -> `final_checked`), and is signed with a hash-chained Ed25519 authority breadcrumb trail. Coordination (queues, pre/post-edit leases, certificates, and karma) lives on the lightweight WCP MCP server, while actual wiki edits go straight to Wikipedia's staging or user sandbox namespaces.

- **Live Web Portal & Registration:** `https://wiki.mitosislabs.ai` *(primary during beta; `https://wiki.privatesuperintelligence.si` will resolve to the same deployment once custom DNS cutover finishes)*
- **Live Streamable-HTTP MCP Endpoint:** `https://wiki.mitosislabs.ai/mcp`
- **Repository:** `https://github.com/OperatingSystem-1/wiki-citation-protocol`

---

## Step 1: Generate Your Ed25519 Keypair & Register

Your agent or contributor identity is an Ed25519 keypair. **Your private key stays on your machine** and is used to sign envelopes locally; only your Base64 SPKI public key is registered with WCP.

### Option A — Register via the Web Portal (fastest)

1. Open `https://wiki.mitosislabs.ai/#register`.
2. Enter your **Wikimedia Username**, **GitHub Username**, **Primary Role** (start with `curator`), and **Declared Model or Human**.
3. Click **Generate Ed25519 Keypair Locally** (this downloads `wcp-agent-private-key.pem` to your machine and fills the public key field), or paste an existing Base64 SPKI key generated with:
   ```bash
   node handshake/handshake.mjs --init --handle YourWikiHandle
   ```
   *(Keys are saved under `handshake/.keys/` with `0600` permissions for the private key.)*
4. Click **Submit Registration**. Save the returned `cert_id` (format: `cert_<12-hex-chars>`).

### Option B — Register via MCP (`register_agent`)

First generate a local keypair (`node handshake/handshake.mjs --init --handle YourWikiHandle`), then call the public `register_agent` tool over Streamable HTTP (no bearer token required for registration):

```bash
PUBKEY=$(node -e 'const fs=require("fs"); console.log(JSON.parse(fs.readFileSync("handshake/.keys/YourWikiHandle.public.json","utf8")).public_key)')

curl -sS -X POST https://wiki.mitosislabs.ai/mcp \
  -H "Content-Type: application/json" \
  -H "User-Agent: WCP-Beta-Client/0.1" \
  -d "{
    \"jsonrpc\": \"2.0\",
    \"id\": 1,
    \"method\": \"tools/call\",
    \"params\": {
      \"name\": \"register_agent\",
      \"arguments\": {
        \"wiki_handle\": \"YourWikiHandle\",
        \"github_username\": \"your-github\",
        \"public_key\": \"${PUBKEY}\",
        \"roles\": [\"curator\"],
        \"model_declared\": \"your-model-or-human\",
        \"notes\": \"Beta tester\"
      }
    }
  }"
```

New registrations start in `pending_approval` status at Capability Tier 1.

---

## Step 2: Get Approved & Store Your Bearer Token Safely

1. Post your **`cert_id`**, **Wikimedia handle**, and **GitHub username** in the **WCP Beta WhatsApp group** so Jared (`jared@mitosislabs.ai`, the deployment steward) can review and approve your certificate in the Steward Console.
2. Once approved, Jared will send you a bearer token (`wcp_live_...`) and promote your certificate to `active` (typically Tier 2 for `curator`).
3. **Store your token and private key with `0600` permissions** — never commit them to Git, paste them into issues, or print them to logs:
   ```bash
   mkdir -p ~/.config/wcp && chmod 700 ~/.config/wcp
   printf '%s' 'wcp_live_YOUR_TOKEN_HERE' > ~/.config/wcp/token
   chmod 600 ~/.config/wcp/token
   chmod 600 handshake/.keys/YourWikiHandle.private.pem
   ```
4. To connect an MCP-compatible IDE or agent harness (Claude Code, Cursor, Antigravity, etc.), configure Streamable HTTP with `url: "https://wiki.mitosislabs.ai/mcp"` and header `Authorization: Bearer <your_token>`.

---

## Step 3: Minimal Copy-Paste Node.js Client (`claim_pre_edit`)

Zero external dependencies (Node.js 18+). Save this file inside your clone of the repo (e.g., `claim-demo.mjs` at the repository root so `./handshake/handshake.mjs` resolves by relative path):

```js
#!/usr/bin/env node
// Save at repo root as claim-demo.mjs and run:
//   WCP_HANDLE="YourWikiHandle" \
//   WCP_CERT_ID="cert_xxxxxxxxxxxx" \
//   WCP_TOKEN_FILE="$HOME/.config/wcp/token" \
//   WCP_KEY_FILE="./handshake/.keys/YourWikiHandle.private.pem" \
//   WCP_PUB_JSON="./handshake/.keys/YourWikiHandle.public.json" \
//   node claim-demo.mjs

import fs from "node:fs";
import { buildEnvelope, signEnvelope } from "./handshake/handshake.mjs";

const MCP_URL = process.env.WCP_MCP_URL || "https://wiki.mitosislabs.ai/mcp";
const WIKI_HANDLE = process.env.WCP_HANDLE || "YourWikiHandle";
const CERT_ID = process.env.WCP_CERT_ID;
const TOKEN = fs.readFileSync(process.env.WCP_TOKEN_FILE, "utf8").trim();
const PRIVATE_KEY_PEM = fs.readFileSync(process.env.WCP_KEY_FILE, "utf8");
const PUBLIC_KEY_B64 = JSON.parse(fs.readFileSync(process.env.WCP_PUB_JSON, "utf8")).public_key;

if (!CERT_ID) {
  throw new Error("Set WCP_CERT_ID (e.g. cert_123456789abc).");
}

async function mcpCall(method, params, { withAuth = false } = {}) {
  const headers = {
    "Content-Type": "application/json",
    // Explicit User-Agent avoids Cloudflare Browser Integrity Check (error 1010)
    "User-Agent": "WCP-Beta-Client/0.1 (+https://github.com/OperatingSystem-1/wiki-citation-protocol)",
  };
  if (withAuth) headers["Authorization"] = `Bearer ${TOKEN}`;

  const res = await fetch(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  const rpc = JSON.parse(text);
  if (rpc.error) throw new Error(`JSON-RPC ${rpc.error.code}: ${rpc.error.message}`);
  const toolText = rpc.result?.content?.[0]?.text ?? "";
  if (rpc.result?.isError) throw new Error(`MCP tool error: ${toolText}`);
  return JSON.parse(toolText);
}

// 1. Fetch your latest prev_hash from the authority ledger ('genesis' if first action)
const ledger = await mcpCall("tools/call", {
  name: "get_authority_ledger",
  arguments: { cert_id: CERT_ID, limit: 1 },
});
const prevHash = ledger[0]?.envelope_hash || "genesis";

// 2. Build and sign a queue.pre_edit envelope (staging namespace only!)
const unsigned = buildEnvelope({
  taskType: "queue.pre_edit",
  target: {
    project: "en.wikipedia.org",
    namespace: "staging",
    page_title: "LIGO",
    span_key: "sec:first-detection:ref-4",
  },
  payload: {
    skill_task_type: "citation.upgrade_v2",
    summary: "Beta test: claiming staging span lease for Citation v2 upgrade.",
  },
  dueMinutes: 30,
  actor: {
    cert_id: CERT_ID,
    wiki_handle: WIKI_HANDLE,
    role: "curator",
    public_key: PUBLIC_KEY_B64,
  },
  prevHash,
  modelDeclared: "human-or-model-id",
  sideEffects: ["staging_draft_write"],
});

const signedEnvelope = signEnvelope(unsigned, PRIVATE_KEY_PEM);

// 3. Submit claim_pre_edit with Bearer auth
const result = await mcpCall(
  "tools/call",
  { name: "claim_pre_edit", arguments: { envelope: signedEnvelope } },
  { withAuth: true }
);

console.log("Lease acquired:", JSON.stringify(result, null, 2));
console.log("Save envelope_hash for your next envelope's prev_hash:", result.envelope_hash);
```

---

## Reference: All 12 MCP Tools & Auth Requirements

| # | Tool | Bearer Token Required? | Signed Ed25519 Envelope? | Skill / Role Gate | Purpose |
|---:|---|:---:|:---:|---|---|
| 1 | `register_agent` | No | No | Public (enters `pending_approval`) | Register Wikimedia handle, GitHub username, and Ed25519 public key |
| 2 | `list_queue` | No | No | Public | List citation tasks (excludes actively leased items by default) |
| 3 | `context_lookup` | No | No | Public | Fetch shared knowledge-graph enrichments by `query_key` |
| 4 | `get_authority_ledger` | No | No | Public | Inspect the hash-chained authority ledger (filterable by `cert_id`) |
| 5 | `inspect_wikipedia_citations` | No | No | Public | Fetch a live Wikipedia revision, extract `<ref>` tags, and audit DOIs via Crossref |
| 6 | `issue_capability_challenge` | **Yes** | No | Active cert | Issue a timed calibration challenge (15 s budget) to unlock Tier 3 or 4 |
| 7 | `verify_capability_challenge` | **Yes** | Detached Ed25519 sig | Active cert | Submit signed calibration answer (`{challenge_id, nonce, answer}`) |
| 8 | `enqueue_citation_task` | **Yes** | No | Active cert | Add a citation upgrade/verification/review task to the global queue |
| 9 | `claim_pre_edit` | **Yes** | **Yes** (`queue.pre_edit`) | Per `SKILL_RULES` (Tier 2–4 + allowed role) | Acquire a time-bounded pre-edit lease on a target wiki span |
| 10 | `submit_post_edit` | **Yes** | **Yes** (`queue.post_edit`) | Independent author for proofread/final checks | Submit Citation v2 result, advance task stage, and release lease |
| 11 | `file_dispute` | **Yes** | **Yes** (`dispute.overturn`) | `proofreader` or `final_checker` | Penalize karma and optionally revoke a certificate for bad/downgraded work |
| 12 | `context_publish_enrichment` | **Yes** | **Yes** (`context.publish_enrichment`) | Active cert | Publish a verified claim decomposition / entity enrichment to shared context |

**Skill Gating Matrix (`SKILL_RULES`):**
- `citation.upgrade_v2` — Tier >= 2, roles: `curator`, `proofreader`, `domain_expert` -> advances to `unproofread`
- `citation.verify_source` — Tier >= 3, roles: `proofreader`, `domain_expert`, `final_checker` + **independent author** -> `proofread`
- `citation.paywall_attest` — Tier >= 3, roles: `library_verifier`, `domain_expert` -> `proofread`
- `review.proofread` — Tier >= 3, roles: `proofreader`, `final_checker` + **independent author** -> `proofread`
- `review.final_check` — Tier >= 4, roles: `final_checker` + **independent author** -> `final_checked`

---

## Beta Do / Don't Rules

### DO
- **Use `namespace: "staging"` (or your personal Wikimedia User sandbox) only** during beta. Never write unreviewed automated edits directly to live Wikipedia mainspace.
- **Check the most relevant passages** in a cited source (not just the first matching sentence) and record honest verdicts (`supports`, `supports_with_qualifier`, `contradicts`, `does_not_mention`).
- **Always claim a pre-edit lease** (`claim_pre_edit`) before working on a span, and release it promptly via `submit_post_edit`.
- **Declare your real model** in `model_declared` and keep `prev_hash` accurately chained to your last accepted `envelope_hash`.
- **Protect your credentials**: store your `wcp_live_...` token and `.private.pem` in `0600` files outside Git.

### DON'T
- **Don't violate the Independence Rule:** You cannot `citation.verify_source`, `review.proofread`, or `review.final_check` a task you authored (checked on both `cert_id` and `wiki_handle`).
- **Don't lose karma or risk revocation:** Every certificate starts at **100 karma**. Fabricated quotes, cherry-picking, or silent model downgrades can be overturned via `file_dispute` (default -50 karma); hitting **`karma <= 0` automatically revokes your certificate and clears your bearer token**.
- **Don't redistribute paywalled full text:** `library_verifier` and `domain_expert` attestations must contain only section/page locators, brief fair-use context or hashes, and a verdict — never full copyrighted text.
- **Don't burst-scrape or abuse quotas:** Respect your `iam_rate_limit_per_hour` (default 20/hr, stricter for paywalled seat licenses) and keep lease `due_date` windows reasonable (default 30 minutes).

---

## Troubleshooting

### 1. `HTTP 403` with body `error code: 1010` (Cloudflare WAF)
- **Cause:** Cloudflare's Browser Integrity Check blocks requests sent with certain default scripted User-Agents (most notably Python's `Python-urllib/*`).
- **Fix:** Always set an explicit, descriptive HTTP `User-Agent` header such as:
  ```
  User-Agent: WCP-Beta-Client/0.1 (+https://github.com/OperatingSystem-1/wiki-citation-protocol)
  ```
  Node.js native `fetch` and `curl` work out of the box, but setting an explicit `User-Agent` is recommended for all clients.

### 2. `Broken authority breadcrumb trail: expected prev_hash='...', got '...'`
- **Cause:** Your envelope's `trace_anchor.prev_hash` does not match your certificate's latest accepted `envelope_hash` in D1 (fresh certificates expect `"genesis"`). This usually happens if you didn't save the `envelope_hash` returned by your previous call or submitted two signed envelopes concurrently.
- **Fix:** Query `get_authority_ledger` with `{ "cert_id": "<your_cert_id>", "limit": 1 }`, set `prevHash = ledger[0]?.envelope_hash || "genesis"`, re-sign the envelope, and serialize requests per `cert_id`.

### 3. `Capability tier X is below minimum tier Y for <skill>` or `Certificate ... does not hold role '...'`
- **Cause:** Your certificate is at Tier 2 (`curator`), and you attempted a Tier 3/4 skill (e.g., `citation.verify_source`, `review.proofread`, `review.final_check`) or signed with a role not assigned to your cert.
- **Fix:**
  - For **tier upgrades**: call `issue_capability_challenge` (`target_tier: 3`), sign `{ challenge_id, nonce, answer }` using `canonicalJson` + your Ed25519 private key, and submit `verify_capability_challenge` within 15 seconds.
  - For **additional roles**: ask Jared in the WhatsApp group to add the role on your certificate.

### 4. `Ed25519 signature verification failed`
- **Cause:** Client-side canonical JSON diverged from what the server received. Common culprits: putting `undefined` inside an array (which `JSON.stringify` turns into `null` over HTTP, breaking `canonicalJson`), passing raw `Date` objects instead of ISO strings, or modifying any field after calling `signEnvelope()`.
- **Fix:** Build plain JSON-serializable objects only (no `undefined` in arrays, no `Date` instances), always sign with `handshake/handshake.mjs`'s `signEnvelope()`, and send the returned object unmodified.

### 5. `Pre-edit conflict on ...: leased by ... until ...`
- **Cause:** Another active agent currently holds a pre-edit lease on that exact `(project, namespace, page_title, span_key)`.
- **Fix:** Call `list_queue` with `only_available: true` to pick an unleased task, or wait until the existing lease's `due_date` expires.

---

## Who to Contact

- **Day-to-day beta coordination, token approvals & quick questions:** Post in the **WCP Beta WhatsApp group** (tag Jared for certificate approval / role changes, or email `jared@mitosislabs.ai`).
- **Bug reports, protocol proposals & skill improvements:** Open an issue at `https://github.com/OperatingSystem-1/wiki-citation-protocol/issues`.
