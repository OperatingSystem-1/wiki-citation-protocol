import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "../src/worker.mjs";

const ADMIN_TOKEN = "test-admin-token-synthetic";
const BASE_URL = "https://wcp.example.test";

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Minimal honest in-memory fake of Cloudflare D1 (prepare().bind().first()/all()/run() + batch()).
 * Supports only the agents and invites SQL statements exercised by worker.mjs;
 * throws loudly on any unrecognized SQL so tests never pass silently.
 */
function createFakeD1() {
  const agents = new Map();
  const invites = new Map();
  let batchCalls = 0;

  function normalizeSql(sql) {
    return sql.replace(/\s+/g, " ").trim();
  }

  function upsertAgent(params) {
    const [
      cert_id,
      wiki_handle,
      github_username,
      public_key,
      roles_json,
      capability_tier,
      status,
      mcp_token_hash,
      model_declared,
      oauth_verified,
      notes,
      created_at,
      updated_at,
    ] = params;
    const prev = agents.get(cert_id);
    if (prev) {
      agents.set(cert_id, {
        ...prev,
        wiki_handle,
        github_username: github_username ?? prev.github_username,
        roles_json,
        model_declared,
        notes: notes ?? prev.notes,
        updated_at,
      });
    } else {
      agents.set(cert_id, {
        cert_id,
        wiki_handle,
        github_username,
        public_key,
        roles_json,
        domain_scopes_json: "[]",
        capability_tier,
        iam_rate_limit_per_hour: 20,
        karma: 100,
        status,
        revocation_reason: null,
        mcp_token_hash,
        model_declared,
        oauth_verified,
        notes,
        challenge_profile_json: null,
        last_envelope_hash: "genesis",
        created_at,
        updated_at,
      });
    }
  }

  function execStmt(sql, params, mode) {
    const q = normalizeSql(sql);

    if (q.startsWith("INSERT INTO invites (code_hash, label, created_at, expires_at, used_by_cert, used_at)")) {
      const [code_hash, label, created_at, expires_at] = params;
      if (invites.has(code_hash)) {
        throw new Error("UNIQUE constraint failed: invites.code_hash");
      }
      invites.set(code_hash, {
        code_hash,
        label,
        created_at,
        expires_at,
        used_by_cert: null,
        used_at: null,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (q === "SELECT code_hash, expires_at, used_by_cert FROM invites WHERE code_hash = ?") {
      const row = invites.get(params[0]) || null;
      return row
        ? { code_hash: row.code_hash, expires_at: row.expires_at, used_by_cert: row.used_by_cert }
        : null;
    }

    if (q === "SELECT label, created_at, expires_at, used_by_cert, used_at FROM invites WHERE code_hash = ?") {
      const row = invites.get(params[0]) || null;
      return row
        ? {
            label: row.label,
            created_at: row.created_at,
            expires_at: row.expires_at,
            used_by_cert: row.used_by_cert,
            used_at: row.used_at,
          }
        : null;
    }

    if (q.startsWith("SELECT i.label, i.created_at, i.expires_at, i.used_by_cert, i.used_at, a.wiki_handle AS used_by_handle FROM invites i LEFT JOIN agents a")) {
      const results = Array.from(invites.values())
        .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
        .slice(0, 200)
        .map((row) => ({
          label: row.label,
          created_at: row.created_at,
          expires_at: row.expires_at,
          used_by_cert: row.used_by_cert,
          used_at: row.used_at,
          used_by_handle: row.used_by_cert ? (agents.get(row.used_by_cert)?.wiki_handle ?? null) : null,
        }));
      return { results };
    }

    if (q === "UPDATE invites SET used_by_cert = ?, used_at = ? WHERE code_hash = ? AND used_by_cert IS NULL AND (expires_at IS NULL OR expires_at > ?)") {
      const [certId, usedAt, codeHash, nowIso] = params;
      const row = invites.get(codeHash);
      if (!row || row.used_by_cert !== null) {
        return { success: true, meta: { changes: 0 } };
      }
      if (row.expires_at !== null && !(row.expires_at > nowIso)) {
        return { success: true, meta: { changes: 0 } };
      }
      row.used_by_cert = certId;
      row.used_at = usedAt;
      return { success: true, meta: { changes: 1 } };
    }

    if (q === "DELETE FROM invites WHERE code_hash = ? AND used_by_cert IS NULL") {
      const [codeHash] = params;
      const row = invites.get(codeHash);
      if (!row || row.used_by_cert !== null) {
        return { success: true, meta: { changes: 0 } };
      }
      invites.delete(codeHash);
      return { success: true, meta: { changes: 1 } };
    }

    if (q.startsWith("INSERT INTO agents (") && q.includes("WHERE EXISTS (SELECT 1 FROM invites WHERE code_hash = ? AND used_by_cert = ?)")) {
      const codeHash = params[13];
      const certId = params[14];
      const inv = invites.get(codeHash);
      if (!inv || inv.used_by_cert !== certId) {
        return { success: true, meta: { changes: 0 } };
      }
      upsertAgent(params.slice(0, 13));
      return { success: true, meta: { changes: 1 } };
    }

    if (q.startsWith("INSERT INTO agents (") && q.includes("VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")) {
      upsertAgent(params);
      return { success: true, meta: { changes: 1 } };
    }

    if (q === "SELECT * FROM agents WHERE cert_id = ?") {
      return agents.get(params[0]) || null;
    }

    if (q === "SELECT * FROM agents WHERE mcp_token_hash = ? AND status = 'active'") {
      for (const a of agents.values()) {
        if (a.mcp_token_hash === params[0] && a.status === "active") return a;
      }
      return null;
    }

    throw new Error(`FakeD1: unsupported SQL (${mode}): ${q}`);
  }

  function makeStatement(sql, params = []) {
    return {
      _sql: sql,
      _params: params,
      bind(...bound) {
        return makeStatement(sql, bound);
      },
      async first() {
        return execStmt(sql, params, "first");
      },
      async all() {
        return execStmt(sql, params, "all");
      },
      async run() {
        return execStmt(sql, params, "run");
      },
    };
  }

  return {
    _agents: agents,
    _invites: invites,
    get _batchCalls() {
      return batchCalls;
    },
    prepare(sql) {
      return makeStatement(sql);
    },
    async batch(statements) {
      batchCalls += 1;
      const agentsSnap = new Map(Array.from(agents.entries()).map(([k, v]) => [k, { ...v }]));
      const invitesSnap = new Map(Array.from(invites.entries()).map(([k, v]) => [k, { ...v }]));
      try {
        const results = [];
        for (const stmt of statements) {
          results.push(execStmt(stmt._sql, stmt._params, "batch"));
        }
        return results;
      } catch (err) {
        agents.clear();
        for (const [k, v] of agentsSnap) agents.set(k, v);
        invites.clear();
        for (const [k, v] of invitesSnap) invites.set(k, v);
        throw err;
      }
    },
  };
}

function makeEnv(db, opts = {}) {
  const requireInvite = "requireInvite" in opts ? opts.requireInvite : "1";
  const env = {
    DB: db,
    WCP_ADMIN_TOKEN: ADMIN_TOKEN,
    SITE_URL: BASE_URL,
    REPO_URL: "https://github.com/OperatingSystem-1/wiki-citation-protocol",
    STEWARD_EMAIL: "steward@example.test",
    ASSETS: {
      async fetch() {
        return new Response("Not Found", { status: 404 });
      },
    },
  };
  if (requireInvite !== undefined) {
    env.REQUIRE_INVITE = requireInvite;
  }
  return env;
}

async function req(env, method, path, { body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const request = new Request(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await worker.fetch(request, env);
  const data = await res.json();
  return { status: res.status, data };
}

test("admin invite endpoints reject unauthenticated callers", async () => {
  const env = makeEnv(createFakeD1());
  const postRes = await req(env, "POST", "/api/admin/invites", { body: { label: "nope" } });
  assert.equal(postRes.status, 401);
  const getRes = await req(env, "GET", "/api/admin/invites");
  assert.equal(getRes.status, 401);
  const revRes = await req(env, "POST", "/api/admin/invites/revoke", { body: { code: "WCP-23456789" } });
  assert.equal(revRes.status, 401);
});

test("issue -> register happy path stores only hash, uses D1 batch, and lists resolved handle without hash", async () => {
  const db = createFakeD1();
  const env = makeEnv(db, { requireInvite: "1" });

  // Issue invite
  const issued = await req(env, "POST", "/api/admin/invites", {
    token: ADMIN_TOKEN,
    body: { label: "Alice onboarding", ttl_days: 7 },
  });
  assert.equal(issued.status, 201);
  assert.match(issued.data.code, /^WCP-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
  assert.equal(issued.data.code.length, 12);
  assert.equal("code_hash" in issued.data, false);
  assert.equal(issued.data.label, "Alice onboarding");

  // Verify DB stores ONLY sha256 hex, never plaintext code
  const expectedHash = sha256(issued.data.code);
  assert.equal(db._invites.size, 1);
  assert.ok(db._invites.has(expectedHash));
  assert.equal(db._invites.has(issued.data.code), false);
  assert.equal(JSON.stringify(db._invites.get(expectedHash)).includes(issued.data.code), false);

  // Registering without invite code fails with 403
  const missingRes = await req(env, "POST", "/api/register", {
    body: { wiki_handle: "User:NoCode", public_key: "synthetic_pub_nocode" },
  });
  assert.equal(missingRes.status, 403);
  assert.match(missingRes.data.error, /valid invite code required/i);
  assert.equal(db._agents.size, 0);

  // Registering with valid invite code succeeds
  const regRes = await req(env, "POST", "/api/register", {
    body: {
      wiki_handle: "User:Alice",
      github_username: "alice-dev",
      public_key: "synthetic_pub_alice",
      invite_code: issued.data.code,
    },
  });
  assert.equal(regRes.status, 201);
  assert.equal(regRes.data.wiki_handle, "User:Alice");
  assert.equal(db._batchCalls, 1);
  assert.equal(db._agents.size, 1);

  const storedInvite = db._invites.get(expectedHash);
  assert.equal(storedInvite.used_by_cert, regRes.data.cert_id);
  assert.ok(storedInvite.used_at);

  // Admin list returns resolved handle and never exposes any hash
  const listRes = await req(env, "GET", "/api/admin/invites", { token: ADMIN_TOKEN });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.invites.length, 1);
  const item = listRes.data.invites[0];
  assert.equal(item.label, "Alice onboarding");
  assert.equal(item.used_by_cert, regRes.data.cert_id);
  assert.equal(item.used_by_handle, "User:Alice");
  assert.equal(item.status, "used");
  assert.equal("code_hash" in item, false);
  assert.equal(JSON.stringify(listRes.data).includes(expectedHash), false);
  assert.equal(JSON.stringify(listRes.data).includes(issued.data.code), false);
});

test("reuse of an invite code is rejected (sequential and concurrent double-use race)", async () => {
  const db = createFakeD1();
  const env = makeEnv(db, { requireInvite: "1" });

  // Sequential reuse
  const issued1 = await req(env, "POST", "/api/admin/invites", {
    token: ADMIN_TOKEN,
    body: { label: "single-use" },
  });
  const first = await req(env, "POST", "/api/register", {
    body: {
      wiki_handle: "User:First",
      public_key: "synthetic_pub_first",
      invite_code: issued1.data.code,
    },
  });
  assert.equal(first.status, 201);

  const second = await req(env, "POST", "/api/register", {
    body: {
      wiki_handle: "User:Second",
      public_key: "synthetic_pub_second",
      invite_code: issued1.data.code,
    },
  });
  assert.equal(second.status, 403);
  assert.match(second.data.error, /valid invite code required/i);
  assert.equal(db._agents.size, 1);

  // Concurrent race: two registrations enter before either executes batch()
  const issued2 = await req(env, "POST", "/api/admin/invites", {
    token: ADMIN_TOKEN,
    body: { label: "race-test" },
  });
  const [raceA, raceB] = await Promise.all([
    req(env, "POST", "/api/register", {
      body: {
        wiki_handle: "User:RacerA",
        public_key: "synthetic_pub_racer_a",
        invite_code: issued2.data.code,
      },
    }),
    req(env, "POST", "/api/register", {
      body: {
        wiki_handle: "User:RacerB",
        public_key: "synthetic_pub_racer_b",
        invite_code: issued2.data.code,
      },
    }),
  ]);
  const statuses = [raceA.status, raceB.status].sort();
  assert.deepEqual(statuses, [201, 403]);
  assert.equal(db._agents.size, 2); // User:First + exactly one racer
});

test("expired invite code is rejected and cannot create an agent", async () => {
  const db = createFakeD1();
  const env = makeEnv(db, { requireInvite: "1" });

  const issued = await req(env, "POST", "/api/admin/invites", {
    token: ADMIN_TOKEN,
    body: { label: "expired-invite", ttl_days: 1 },
  });
  const hash = sha256(issued.data.code);
  // Backdate expires_at in the DB to simulate expiry
  db._invites.get(hash).expires_at = "2020-01-01T00:00:00.000Z";

  const regRes = await req(env, "POST", "/api/register", {
    body: {
      wiki_handle: "User:Latecomer",
      public_key: "synthetic_pub_late",
      invite_code: issued.data.code,
    },
  });
  assert.equal(regRes.status, 403);
  assert.match(regRes.data.error, /valid invite code required/i);
  assert.equal(db._agents.size, 0);
  assert.equal(db._invites.get(hash).used_by_cert, null);

  const listRes = await req(env, "GET", "/api/admin/invites", { token: ADMIN_TOKEN });
  assert.equal(listRes.data.invites[0].expired, true);
  assert.equal(listRes.data.invites[0].status, "expired");
});

test("revoke deletes unused invite and is a no-op on used or missing invites", async () => {
  const db = createFakeD1();
  const env = makeEnv(db, { requireInvite: "1" });

  const unused = await req(env, "POST", "/api/admin/invites", {
    token: ADMIN_TOKEN,
    body: { label: "unused-to-revoke" },
  });
  const revUnused = await req(env, "POST", "/api/admin/invites/revoke", {
    token: ADMIN_TOKEN,
    body: { code: unused.data.code },
  });
  assert.equal(revUnused.status, 200);
  assert.equal(revUnused.data.revoked, true);
  assert.equal(db._invites.size, 0);

  // Revoked code cannot register
  const regRevoked = await req(env, "POST", "/api/register", {
    body: {
      wiki_handle: "User:Revoked",
      public_key: "synthetic_pub_revoked",
      invite_code: unused.data.code,
    },
  });
  assert.equal(regRevoked.status, 403);

  // Used invite cannot be deleted (audit row preserved)
  const used = await req(env, "POST", "/api/admin/invites", {
    token: ADMIN_TOKEN,
    body: { label: "used-keep" },
  });
  const regUsed = await req(env, "POST", "/api/register", {
    body: {
      wiki_handle: "User:UsedKeep",
      public_key: "synthetic_pub_usedkeep",
      invite_code: used.data.code,
    },
  });
  assert.equal(regUsed.status, 201);

  const revUsed = await req(env, "POST", "/api/admin/invites/revoke", {
    token: ADMIN_TOKEN,
    body: { code_hash: sha256(used.data.code) },
  });
  assert.equal(revUsed.status, 200);
  assert.equal(revUsed.data.revoked, false);
  assert.match(revUsed.data.note, /no-op/i);
  assert.equal(db._invites.size, 1);

  // Unknown code returns no-op note
  const revMissing = await req(env, "POST", "/api/admin/invites/revoke", {
    token: ADMIN_TOKEN,
    body: { code: "WCP-22222222" },
  });
  assert.equal(revMissing.status, 200);
  assert.equal(revMissing.data.revoked, false);
  assert.ok(revMissing.data.note);
});

test("REQUIRE_INVITE flag off behaves as today without requiring any invite code", async () => {
  const dbUnset = createFakeD1();
  const envUnset = makeEnv(dbUnset, { requireInvite: undefined });
  const res1 = await req(envUnset, "POST", "/api/register", {
    body: { wiki_handle: "User:OpenAccess", public_key: "synthetic_pub_open1" },
  });
  assert.equal(res1.status, 201);
  assert.equal(res1.data.wiki_handle, "User:OpenAccess");
  assert.equal(dbUnset._agents.size, 1);

  const dbZero = createFakeD1();
  const envZero = makeEnv(dbZero, { requireInvite: "0" });
  const res2 = await req(envZero, "POST", "/api/register", {
    body: { wiki_handle: "User:FlagZero", public_key: "synthetic_pub_open2" },
  });
  assert.equal(res2.status, 201);
  assert.equal(dbZero._agents.size, 1);
});
