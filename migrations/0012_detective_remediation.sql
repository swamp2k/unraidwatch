-- AI Detective Remediation + Outbound-Pull Unraid Companion Agent

CREATE TABLE IF NOT EXISTS companion_agents (
  id                TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name              TEXT NOT NULL DEFAULT 'Unraid Companion',
  token_hash        TEXT NOT NULL UNIQUE,
  token_prefix      TEXT NOT NULL,
  version           TEXT,
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  last_seen_at      INTEGER,
  revoked_at        INTEGER,
  created_at        INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_companion_agents_user ON companion_agents(user_id);
CREATE INDEX IF NOT EXISTS idx_companion_agents_hash ON companion_agents(token_hash);

CREATE TABLE IF NOT EXISTS detective_fix_sessions (
  id                  TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  investigation_id    TEXT NOT NULL REFERENCES detective_investigations(id) ON DELETE CASCADE,
  finding_index       INTEGER NOT NULL,
  finding_json        TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'inspecting',
  round               INTEGER NOT NULL DEFAULT 0,
  messages_json       TEXT NOT NULL DEFAULT '[]',
  inspection_log_json TEXT NOT NULL DEFAULT '[]',
  file_snapshots_json TEXT NOT NULL DEFAULT '{}',
  plan_summary        TEXT,
  manual_fallback     TEXT,
  verification_json   TEXT,
  error               TEXT,
  created_at          INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at          INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_fix_sessions_lookup
  ON detective_fix_sessions(user_id, investigation_id, finding_index, created_at DESC);

CREATE TABLE IF NOT EXISTS detective_fix_steps (
  id            TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  session_id    TEXT NOT NULL REFERENCES detective_fix_sessions(id) ON DELETE CASCADE,
  step_order    INTEGER NOT NULL,
  action_type   TEXT NOT NULL,
  params_json   TEXT NOT NULL,
  title         TEXT NOT NULL,
  rationale     TEXT NOT NULL,
  impact        TEXT NOT NULL,
  risk          TEXT NOT NULL,
  reversible    INTEGER NOT NULL DEFAULT 0,
  rollback_hint TEXT,
  preview_diff  TEXT,
  backup_path   TEXT,
  status        TEXT NOT NULL DEFAULT 'pending',
  output_text   TEXT,
  error         TEXT,
  approved_at   INTEGER,
  completed_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_fix_steps_session ON detective_fix_steps(session_id, step_order);

CREATE TABLE IF NOT EXISTS companion_jobs (
  id           TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id     TEXT NOT NULL REFERENCES companion_agents(id) ON DELETE CASCADE,
  session_id   TEXT REFERENCES detective_fix_sessions(id) ON DELETE CASCADE,
  step_id      TEXT REFERENCES detective_fix_steps(id) ON DELETE CASCADE,
  tool_use_id  TEXT,
  kind         TEXT NOT NULL,
  action_type  TEXT NOT NULL,
  params_json  TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending',
  result_json  TEXT,
  error        TEXT,
  created_at   INTEGER NOT NULL DEFAULT (unixepoch()),
  claimed_at   INTEGER,
  completed_at INTEGER,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_companion_jobs_agent ON companion_jobs(agent_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_companion_jobs_session ON companion_jobs(session_id);

CREATE TABLE IF NOT EXISTS detective_finding_states (
  investigation_id TEXT NOT NULL REFERENCES detective_investigations(id) ON DELETE CASCADE,
  finding_index    INTEGER NOT NULL,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  resolved         INTEGER NOT NULL DEFAULT 0,
  resolved_at      INTEGER,
  fix_session_id   TEXT REFERENCES detective_fix_sessions(id) ON DELETE SET NULL,
  PRIMARY KEY (investigation_id, finding_index)
);
