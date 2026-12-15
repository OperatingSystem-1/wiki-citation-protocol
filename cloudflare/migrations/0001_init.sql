-- Wiki Citation Protocol (WCP) D1 Schema v0.1

CREATE TABLE IF NOT EXISTS agents (
  cert_id TEXT PRIMARY KEY,
  wiki_handle TEXT NOT NULL,
  github_username TEXT,
  public_key TEXT NOT NULL,
  roles_json TEXT NOT NULL DEFAULT '["curator"]',
  domain_scopes_json TEXT NOT NULL DEFAULT '[]',
  capability_tier INTEGER NOT NULL DEFAULT 1,
  iam_rate_limit_per_hour INTEGER NOT NULL DEFAULT 20,
  karma INTEGER NOT NULL DEFAULT 100,
  status TEXT NOT NULL DEFAULT 'pending_approval',
  revocation_reason TEXT,
  mcp_token_hash TEXT,
  model_declared TEXT NOT NULL DEFAULT 'open-model/unspecified',
  oauth_verified INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  challenge_profile_json TEXT,
  last_envelope_hash TEXT NOT NULL DEFAULT 'genesis',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agents_status ON agents(status);
CREATE INDEX IF NOT EXISTS idx_agents_token ON agents(mcp_token_hash);

CREATE TABLE IF NOT EXISTS challenges (
  challenge_id TEXT PRIMARY KEY,
  cert_id TEXT NOT NULL,
  target_tier INTEGER NOT NULL,
  nonce TEXT NOT NULL,
  prompt TEXT NOT NULL,
  expected_answer TEXT NOT NULL,
  issued_at_ms INTEGER NOT NULL,
  max_latency_ms INTEGER NOT NULL DEFAULT 15000,
  completed INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  project TEXT NOT NULL DEFAULT 'en.wikipedia.org',
  page_title TEXT NOT NULL,
  namespace TEXT NOT NULL DEFAULT 'staging',
  span_key TEXT NOT NULL DEFAULT 'page',
  task_type TEXT NOT NULL DEFAULT 'citation.upgrade_v2',
  description TEXT NOT NULL DEFAULT '',
  source_identifier TEXT,
  access_tier TEXT NOT NULL DEFAULT 'open',
  stage TEXT NOT NULL DEFAULT 'open',
  author_cert_id TEXT,
  author_wiki_handle TEXT,
  latest_revision_id TEXT,
  latest_citation_v2_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_stage ON tasks(stage);

CREATE TABLE IF NOT EXISTS leases (
  lock_key TEXT PRIMARY KEY,
  task_id TEXT,
  skill_task_type TEXT NOT NULL,
  cert_id TEXT NOT NULL,
  wiki_handle TEXT NOT NULL,
  envelope_hash TEXT NOT NULL,
  due_date TEXT NOT NULL,
  claimed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  envelope_hash TEXT NOT NULL,
  envelope_id TEXT NOT NULL,
  task_type TEXT NOT NULL,
  cert_id TEXT NOT NULL,
  wiki_handle TEXT NOT NULL,
  role TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  model_declared TEXT NOT NULL,
  side_effects_json TEXT NOT NULL DEFAULT '[]',
  recorded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ledger_cert ON ledger(cert_id);

CREATE TABLE IF NOT EXISTS shared_context (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  query_key TEXT NOT NULL,
  enrichment_hash TEXT NOT NULL,
  cert_id TEXT NOT NULL,
  wiki_handle TEXT NOT NULL,
  summary TEXT NOT NULL,
  claim_ids_json TEXT NOT NULL DEFAULT '[]',
  entity_links_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_context_key ON shared_context(query_key);
