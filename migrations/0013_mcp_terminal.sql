-- MCP Terminal: Break-Glass leases, one-tap Web Push unlock requests, and audit log.
-- Reuses integration_tokens.scope as a comma-separated scope list (default 'read' stays 100% compatible with Nexus).

CREATE TABLE IF NOT EXISTS mcp_break_glass_sessions (
  id             TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_id       TEXT REFERENCES integration_tokens(id) ON DELETE SET NULL,
  reason         TEXT NOT NULL,
  max_commands   INTEGER NOT NULL DEFAULT 15,
  commands_used  INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at     INTEGER NOT NULL,
  revoked_at     INTEGER
);

CREATE INDEX IF NOT EXISTS idx_mcp_bg_active
  ON mcp_break_glass_sessions (user_id, expires_at DESC)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS mcp_unlock_requests (
  id                     TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  user_id                TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_id               TEXT NOT NULL REFERENCES integration_tokens(id) ON DELETE CASCADE,
  command                TEXT NOT NULL,
  reason                 TEXT NOT NULL,
  action_token_hash      TEXT NOT NULL UNIQUE,
  status                 TEXT NOT NULL DEFAULT 'pending',
  break_glass_session_id TEXT REFERENCES mcp_break_glass_sessions(id) ON DELETE SET NULL,
  created_at             INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at             INTEGER NOT NULL,
  resolved_at            INTEGER
);

CREATE INDEX IF NOT EXISTS idx_mcp_unlock_user_status
  ON mcp_unlock_requests (user_id, status, expires_at DESC);

CREATE TABLE IF NOT EXISTS mcp_audit_log (
  id                     TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  user_id                TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_id               TEXT NOT NULL,
  break_glass_session_id TEXT,
  tool_name              TEXT NOT NULL,
  arguments_json         TEXT NOT NULL,
  decision               TEXT NOT NULL,
  exit_code              INTEGER,
  output_preview         TEXT,
  duration_ms            INTEGER,
  created_at             INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_mcp_audit_user_time
  ON mcp_audit_log (user_id, created_at DESC);
