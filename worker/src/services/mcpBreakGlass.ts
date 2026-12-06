import type { Env, McpAuditLogEntry, McpBreakGlassSession, McpUnlockRequest } from '../types';
import { hashToken } from '../integration/tokens';
import { sendPushToUser } from './webPush';

const UNLOCK_TTL_SECONDS = 180;
const UNLOCK_COOLDOWN_SECONDS = 25;
const DEFAULT_DURATION_MIN = 15;
const DEFAULT_MAX_COMMANDS = 15;

function randomUrlToken(bytes = 24): string {
  const arr = crypto.getRandomValues(new Uint8Array(bytes));
  let bin = '';
  for (const b of arr) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function getActiveBreakGlassSession(
  env: Env,
  userId: string,
  tokenId?: string | null,
): Promise<McpBreakGlassSession | null> {
  if (tokenId) {
    return env.DB.prepare(
      `SELECT * FROM mcp_break_glass_sessions
       WHERE user_id = ?
         AND (token_id IS NULL OR token_id = ?)
         AND revoked_at IS NULL
         AND expires_at > unixepoch()
         AND commands_used < max_commands
       ORDER BY expires_at DESC LIMIT 1`,
    ).bind(userId, tokenId).first<McpBreakGlassSession>();
  }

  return env.DB.prepare(
    `SELECT * FROM mcp_break_glass_sessions
     WHERE user_id = ?
       AND revoked_at IS NULL
       AND expires_at > unixepoch()
       AND commands_used < max_commands
     ORDER BY expires_at DESC LIMIT 1`,
  ).bind(userId).first<McpBreakGlassSession>();
}

export async function armBreakGlassSession(
  env: Env,
  userId: string,
  opts: {
    tokenId?: string | null;
    reason?: string;
    durationMin?: number;
    maxCommands?: number;
  } = {},
): Promise<McpBreakGlassSession> {
  const durationMin = Math.min(60, Math.max(1, Math.round(opts.durationMin ?? DEFAULT_DURATION_MIN)));
  const maxCommands = Math.min(50, Math.max(1, Math.round(opts.maxCommands ?? DEFAULT_MAX_COMMANDS)));
  const reason = (opts.reason ?? 'Manual terminal unlock').trim().slice(0, 200) || 'Manual terminal unlock';
  const expiresAt = Math.floor(Date.now() / 1000) + durationMin * 60;

  const row = await env.DB.prepare(
    `INSERT INTO mcp_break_glass_sessions (user_id, token_id, reason, max_commands, expires_at)
     VALUES (?, ?, ?, ?, ?)
     RETURNING *`,
  ).bind(userId, opts.tokenId ?? null, reason, maxCommands, expiresAt).first<McpBreakGlassSession>();

  return row!;
}

export async function revokeBreakGlassSession(
  env: Env,
  userId: string,
  sessionId?: string,
): Promise<boolean> {
  if (sessionId) {
    const res = await env.DB.prepare(
      `UPDATE mcp_break_glass_sessions
       SET revoked_at = unixepoch()
       WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
    ).bind(sessionId, userId).run();
    return (res.meta.changes ?? 0) > 0;
  }

  const res = await env.DB.prepare(
    `UPDATE mcp_break_glass_sessions
     SET revoked_at = unixepoch()
     WHERE user_id = ? AND revoked_at IS NULL AND expires_at > unixepoch()`,
  ).bind(userId).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function consumeBreakGlassCommand(
  env: Env,
  userId: string,
  tokenId: string,
): Promise<{ sessionId: string; remainingSec: number; commandsLeft: number } | null> {
  const row = await env.DB.prepare(
    `UPDATE mcp_break_glass_sessions
     SET commands_used = commands_used + 1
     WHERE id = (
       SELECT id FROM mcp_break_glass_sessions
       WHERE user_id = ?1
         AND (token_id IS NULL OR token_id = ?2)
         AND revoked_at IS NULL
         AND expires_at > unixepoch()
         AND commands_used < max_commands
       ORDER BY expires_at DESC LIMIT 1
     )
     RETURNING id, expires_at, (max_commands - commands_used) AS commands_left`,
  ).bind(userId, tokenId).first<{ id: string; expires_at: number; commands_left: number }>();

  if (!row) return null;

  const now = Math.floor(Date.now() / 1000);
  return {
    sessionId: row.id,
    remainingSec: Math.max(0, row.expires_at - now),
    commandsLeft: Math.max(0, row.commands_left),
  };
}

export async function triggerOneTapUnlockPush(
  env: Env,
  apiOrigin: string,
  opts: {
    userId: string;
    tokenId: string;
    command: string;
    reason: string;
  },
): Promise<{ unlockId: string; pushSent: boolean; expiresInSec: number }> {
  const now = Math.floor(Date.now() / 1000);

  // Expire old requests first
  await env.DB.prepare(
    `UPDATE mcp_unlock_requests
     SET status = 'expired', resolved_at = unixepoch()
     WHERE user_id = ? AND status = 'pending' AND expires_at <= ?`,
  ).bind(opts.userId, now).run().catch(() => {});

  // Cooldown check: avoid spamming pushes if the AI retries within 25s
  const existing = await env.DB.prepare(
    `SELECT id, expires_at, created_at FROM mcp_unlock_requests
     WHERE user_id = ? AND status = 'pending' AND expires_at > ?
     ORDER BY created_at DESC LIMIT 1`,
  ).bind(opts.userId, now).first<{ id: string; expires_at: number; created_at: number }>();

  if (existing && now - existing.created_at < UNLOCK_COOLDOWN_SECONDS) {
    return {
      unlockId: existing.id,
      pushSent: false,
      expiresInSec: Math.max(0, existing.expires_at - now),
    };
  }

  const actionToken = randomUrlToken(24);
  const actionTokenHash = await hashToken(actionToken);
  const expiresAt = now + UNLOCK_TTL_SECONDS;
  const trimmedCmd = opts.command.trim().slice(0, 300);
  const trimmedReason = opts.reason.trim().slice(0, 200);

  const inserted = await env.DB.prepare(
    `INSERT INTO mcp_unlock_requests (user_id, token_id, command, reason, action_token_hash, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)
     RETURNING id`,
  ).bind(opts.userId, opts.tokenId, trimmedCmd, trimmedReason, actionTokenHash, expiresAt).first<{ id: string }>();

  const unlockId = inserted!.id;
  const approveUrl = `${apiOrigin}/api/mcp/unlock/${unlockId}/approve?t=${encodeURIComponent(actionToken)}`;
  const denyUrl = `${apiOrigin}/api/mcp/unlock/${unlockId}/deny?t=${encodeURIComponent(actionToken)}`;

  const previewCmd = trimmedCmd.length > 72 ? trimmedCmd.slice(0, 69) + '…' : trimmedCmd;

  await sendPushToUser(env, opts.userId, {
    title: '🔓 AI wants Unraid terminal access',
    body: `${trimmedReason}\n$ ${previewCmd}`,
    url: `/settings/mcp?unlock=${unlockId}&t=${encodeURIComponent(actionToken)}`,
    tag: `mcp-unlock-${unlockId}`,
    requireInteraction: true,
    actions: [
      { action: 'approve', title: 'Unlock 15m' },
      { action: 'deny', title: 'Deny' },
    ],
    data: {
      kind: 'mcp_unlock',
      unlockId,
      approveUrl,
      denyUrl,
      fallbackUrl: `/settings/mcp?unlock=${unlockId}&t=${encodeURIComponent(actionToken)}`,
    },
  });

  return {
    unlockId,
    pushSent: true,
    expiresInSec: UNLOCK_TTL_SECONDS,
  };
}

export async function resolveOneTapUnlock(
  env: Env,
  unlockId: string,
  rawActionToken: string,
  decision: 'approve' | 'deny',
  durationMin = DEFAULT_DURATION_MIN,
): Promise<
  | { ok: true; decision: 'approved'; session: McpBreakGlassSession; command: string; reason: string }
  | { ok: true; decision: 'denied'; command: string; reason: string }
  | { ok: false; status: 400 | 401 | 404 | 410; error: string }
> {
  if (!rawActionToken) {
    return { ok: false, status: 401, error: 'Missing unlock token.' };
  }

  const req = await env.DB.prepare(
    `SELECT * FROM mcp_unlock_requests WHERE id = ?`,
  ).bind(unlockId).first<McpUnlockRequest>();

  if (!req) {
    return { ok: false, status: 404, error: 'Unlock request not found.' };
  }

  const presentedHash = await hashToken(rawActionToken);
  if (presentedHash !== req.action_token_hash) {
    return { ok: false, status: 401, error: 'Invalid unlock token.' };
  }

  const now = Math.floor(Date.now() / 1000);
  if (req.status !== 'pending') {
    if (req.status === 'approved' && req.break_glass_session_id) {
      const existingSession = await env.DB.prepare(
        `SELECT * FROM mcp_break_glass_sessions WHERE id = ?`,
      ).bind(req.break_glass_session_id).first<McpBreakGlassSession>();
      if (existingSession) {
        return {
          ok: true,
          decision: 'approved',
          session: existingSession,
          command: req.command,
          reason: req.reason,
        };
      }
    }
    return { ok: false, status: 410, error: `Request already ${req.status}.` };
  }

  if (req.expires_at <= now) {
    await env.DB.prepare(
      `UPDATE mcp_unlock_requests SET status = 'expired', resolved_at = unixepoch() WHERE id = ?`,
    ).bind(unlockId).run();
    return { ok: false, status: 410, error: 'Unlock request expired.' };
  }

  if (decision === 'deny') {
    await env.DB.prepare(
      `UPDATE mcp_unlock_requests SET status = 'denied', resolved_at = unixepoch() WHERE id = ?`,
    ).bind(unlockId).run();
    return { ok: true, decision: 'denied', command: req.command, reason: req.reason };
  }

  const session = await armBreakGlassSession(env, req.user_id, {
    tokenId: req.token_id,
    reason: `One-tap unlock: ${req.reason}`,
    durationMin,
    maxCommands: DEFAULT_MAX_COMMANDS,
  });

  await env.DB.prepare(
    `UPDATE mcp_unlock_requests
     SET status = 'approved', break_glass_session_id = ?, resolved_at = unixepoch()
     WHERE id = ?`,
  ).bind(session.id, unlockId).run();

  return {
    ok: true,
    decision: 'approved',
    session,
    command: req.command,
    reason: req.reason,
  };
}

export async function writeMcpAudit(
  env: Env,
  entry: {
    userId: string;
    tokenId: string;
    breakGlassSessionId?: string | null;
    toolName: string;
    args: unknown;
    decision: McpAuditLogEntry['decision'];
    exitCode?: number | null;
    outputPreview?: string | null;
    durationMs?: number | null;
  },
): Promise<void> {
  try {
    const argsJson = JSON.stringify(entry.args ?? {}).slice(0, 2000);
    const preview = entry.outputPreview ? entry.outputPreview.slice(0, 2048) : null;
    await env.DB.prepare(
      `INSERT INTO mcp_audit_log
         (user_id, token_id, break_glass_session_id, tool_name, arguments_json, decision, exit_code, output_preview, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      entry.userId,
      entry.tokenId,
      entry.breakGlassSessionId ?? null,
      entry.toolName,
      argsJson,
      entry.decision,
      entry.exitCode ?? null,
      preview,
      entry.durationMs ?? null,
    ).run();
  } catch (err) {
    console.error('mcp_audit_log insert failed:', err);
  }
}

export async function listRecentMcpAudit(
  env: Env,
  userId: string,
  limit = 20,
): Promise<McpAuditLogEntry[]> {
  const capped = Math.min(100, Math.max(1, limit));
  const res = await env.DB.prepare(
    `SELECT * FROM mcp_audit_log WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
  ).bind(userId, capped).all<McpAuditLogEntry>();
  return res.results;
}

export async function listPendingUnlockRequests(
  env: Env,
  userId: string,
): Promise<Array<Omit<McpUnlockRequest, 'action_token_hash'>>> {
  const now = Math.floor(Date.now() / 1000);
  const res = await env.DB.prepare(
    `SELECT id, user_id, token_id, command, reason, status, break_glass_session_id, created_at, expires_at, resolved_at
     FROM mcp_unlock_requests
     WHERE user_id = ? AND status = 'pending' AND expires_at > ?
     ORDER BY created_at DESC LIMIT 10`,
  ).bind(userId, now).all<Omit<McpUnlockRequest, 'action_token_hash'>>();
  return res.results;
}
