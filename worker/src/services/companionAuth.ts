import type { Env, CompanionAgent, CompanionCapabilities } from '../types';

const TOKEN_PREFIX = 'uwag_';
const TOKEN_BYTES = 32;
const ONLINE_THRESHOLD_S = 90;

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generateAgentToken(): string {
  return TOKEN_PREFIX + base64url(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)));
}

export async function hashAgentToken(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function agentTokenHint(raw: string): string {
  return raw.slice(TOKEN_PREFIX.length, TOKEN_PREFIX.length + 6);
}

export async function createAgentToken(
  env: Env,
  userId: string,
  name = 'Unraid Companion',
): Promise<{ raw: string; agent: CompanionAgent }> {
  const raw = generateAgentToken();
  const hash = await hashAgentToken(raw);
  const prefix = agentTokenHint(raw);

  await env.DB.prepare(
    `INSERT INTO companion_agents (user_id, name, token_hash, token_prefix)
     VALUES (?, ?, ?, ?)`,
  ).bind(userId, name, hash, prefix).run();

  const row = await env.DB.prepare(
    `SELECT * FROM companion_agents WHERE token_hash = ?`,
  ).bind(hash).first<CompanionAgent>();

  return { raw, agent: row! };
}

export async function listAgentTokens(env: Env, userId: string): Promise<CompanionAgent[]> {
  const res = await env.DB.prepare(
    `SELECT * FROM companion_agents WHERE user_id = ? ORDER BY created_at DESC`,
  ).bind(userId).all<CompanionAgent>();
  return res.results;
}

export async function revokeAgentToken(env: Env, userId: string, agentId: string): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE companion_agents SET revoked_at = unixepoch()
     WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
  ).bind(agentId, userId).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function resolveAgentToken(
  env: Env,
  raw: unknown,
): Promise<CompanionAgent | null> {
  if (typeof raw !== 'string' || !raw.startsWith(TOKEN_PREFIX)) return null;
  const hash = await hashAgentToken(raw);
  return env.DB.prepare(
    `SELECT * FROM companion_agents WHERE token_hash = ? AND revoked_at IS NULL`,
  ).bind(hash).first<CompanionAgent>();
}

export async function getUserCompanionStatus(env: Env, userId: string): Promise<{
  online: boolean;
  agent: CompanionAgent | null;
  capabilities: CompanionCapabilities;
}> {
  const agent = await env.DB.prepare(
    `SELECT * FROM companion_agents
     WHERE user_id = ? AND revoked_at IS NULL
     ORDER BY COALESCE(last_seen_at, 0) DESC, created_at DESC
     LIMIT 1`,
  ).bind(userId).first<CompanionAgent>();

  if (!agent) {
    return { online: false, agent: null, capabilities: {} };
  }

  const now = Math.floor(Date.now() / 1000);
  const online = agent.last_seen_at !== null && (now - agent.last_seen_at) <= ONLINE_THRESHOLD_S;
  let capabilities: CompanionCapabilities = {};
  try {
    capabilities = JSON.parse(agent.capabilities_json) as CompanionCapabilities;
  } catch { /* ignore */ }

  return { online, agent, capabilities };
}
