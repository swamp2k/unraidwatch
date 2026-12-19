export interface Env {
  DB: D1Database;
  SESSIONS: KVNamespace;
  OAUTH_KV: KVNamespace;
  ENVIRONMENT: string;
  APP_URL: string;
  ENCRYPTION_KEY: string;
  VAPID_PUBLIC_KEY: string;
  VAPID_PRIVATE_KEY: string;
  VAPID_SUBJECT: string;
  SMTP_HOST: string;
  SMTP_PORT: string;
  SMTP_USER: string;
  SMTP_PASS: string;
  PASEO_PROXY_URL?: string;
  PASEO_PROXY_KEY?: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
}

export interface User {
  id: string;
  email: string;
  role: 'admin' | 'user';
}

export interface SessionData {
  user_id: string;
  created_at: number;
}

export interface ServerConfig {
  id: string;
  user_id: string;
  label: string;
  url: string;
  api_key: string;
  verified_at: number | null;
  availability_enabled: number;
  offline_since: number | null;
  last_online_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface AIConfig {
  id: string;
  user_id: string;
  provider: 'claude' | 'gemini' | 'openai';
  api_key: string;
  default_model: string;
}

export interface AIAnalysis {
  severity: 'ok' | 'warning' | 'critical';
  summary: string;
  findings: Array<{
    issue: string;
    cause: string;
    fix: string;
  }>;
}

export interface AlertRule {
  id: string;
  user_id: string;
  name: string;
  metric: string;
  operator: 'gt' | 'lt' | 'eq' | 'contains';
  threshold: string;
  enabled: number;
  created_at: number;
}

export interface PushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface DockerMonitor {
  id: string;
  user_id: string;
  container_id: string;
  container_name: string;
  enabled: number;
  notify_email: number;
  notify_record: number;
  notify_action: number;
  action_type: 'start' | 'stop' | 'restart' | null;
  check_interval_s: number;
  cooldown_s: number;
  last_checked_at: number | null;
  last_fired_at: number | null;
  last_status: string | null;
  created_at: number;
}

export interface LogMonitor {
  id: string;
  user_id: string;
  name: string;
  enabled: number;
  source_type: 'syslog' | 'docker';
  source_id: string | null;
  source_label: string | null;
  keywords: string;
  notify_email: number;
  notify_record: number;
  notify_action: number;
  action_container_id: string | null;
  action_type: 'start' | 'stop' | 'restart' | null;
  cursor: string | null;
  check_interval_s: number;
  cooldown_s: number;
  last_checked_at: number | null;
  last_fired_at: number | null;
  created_at: number;
}

export interface MonitorEvent {
  id: string;
  user_id: string;
  monitor_type: 'docker' | 'log' | 'server_availability';
  monitor_id: string;
  monitor_name: string;
  detail: string;
  actions_taken: string;
  fired_at: number;
}

export interface UserRow {
  id: string;
  email: string;
  url: string;
  api_key: string;
  email_alerts: number;
  push_alerts: number;
  alert_min_severity: string;
}

export interface CompanionCapabilities {
  docker_socket?: boolean;
  templates?: boolean;
  shares?: boolean;
  boot_config?: boolean;
  cache?: boolean;
  appdata?: boolean;
  extra_dirs?: string[];
  allowed_paths?: string[];
  allow_reviewed_shell?: boolean;
  host_shell?: boolean;
}

export interface CompanionAgent {
  id: string;
  user_id: string;
  name: string;
  token_prefix: string;
  version: string | null;
  capabilities_json: string;
  last_seen_at: number | null;
  revoked_at: number | null;
  created_at: number;
}

export interface CompanionJob {
  id: string;
  user_id: string;
  agent_id: string;
  session_id: string | null;
  step_id: string | null;
  tool_use_id: string | null;
  kind: 'read' | 'write';
  action_type: string;
  params_json: string;
  status: 'pending' | 'claimed' | 'succeeded' | 'failed' | 'expired';
  result_json: string | null;
  error: string | null;
  created_at: number;
  claimed_at: number | null;
  completed_at: number | null;
  expires_at: number;
}

export interface FixSession {
  id: string;
  user_id: string;
  investigation_id: string;
  finding_index: number;
  finding_json: string;
  status: 'inspecting' | 'ready' | 'executing' | 'verifying' | 'completed' | 'failed' | 'cancelled';
  round: number;
  messages_json: string;
  inspection_log_json: string;
  file_snapshots_json: string;
  plan_summary: string | null;
  manual_fallback: string | null;
  verification_json: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export interface FixStep {
  id: string;
  session_id: string;
  step_order: number;
  action_type: string;
  params_json: string;
  title: string;
  rationale: string;
  impact: string;
  risk: 'low' | 'medium' | 'high';
  reversible: number;
  rollback_hint: string | null;
  preview_diff: string | null;
  backup_path: string | null;
  status: 'pending' | 'approved' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'rolled_back';
  output_text: string | null;
  error: string | null;
  approved_at: number | null;
  completed_at: number | null;
}

export interface FindingState {
  investigation_id: string;
  finding_index: number;
  user_id: string;
  resolved: number;
  resolved_at: number | null;
  fix_session_id: string | null;
}

export type McpScope = 'read' | 'detective' | 'shell';

export interface McpBreakGlassSession {
  id: string;
  user_id: string;
  token_id: string | null;
  reason: string;
  max_commands: number;
  commands_used: number;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
}

export interface McpUnlockRequest {
  id: string;
  user_id: string;
  token_id: string;
  command: string;
  reason: string;
  action_token_hash: string;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  break_glass_session_id: string | null;
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
}

export interface McpAuditLogEntry {
  id: string;
  user_id: string;
  token_id: string;
  break_glass_session_id: string | null;
  tool_name: string;
  arguments_json: string;
  decision: 'allowed' | 'denied_scope' | 'denied_locked' | 'blocked_security' | 'error';
  exit_code: number | null;
  output_preview: string | null;
  duration_ms: number | null;
  created_at: number;
}
