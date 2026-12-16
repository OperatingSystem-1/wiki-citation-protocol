-- Wiki Citation Protocol (WCP) D1 Schema v0.2: Single-use invite codes

CREATE TABLE IF NOT EXISTS invites (
  code_hash TEXT PRIMARY KEY,
  label TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  used_by_cert TEXT,
  used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_invites_used_by ON invites(used_by_cert);
