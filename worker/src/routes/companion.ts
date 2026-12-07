import { Hono } from 'hono';
import type { Env, User, CompanionAgent, CompanionJob } from '../types';
import { authMiddleware } from '../middleware/auth';
import {
  createAgentToken,
  listAgentTokens,
  revokeAgentToken,
  resolveAgentToken,
  getUserCompanionStatus,
} from '../services/companionAuth';
import { handleCompanionJobResult } from '../services/fixExecutor';

// ── User-authenticated management routes (/api/companion) ────────────────────

export const companionRoutes = new Hono<{ Bindings: Env; Variables: { user: User } }>();

companionRoutes.use('*', authMiddleware);

companionRoutes.get('/status', async (c) => {
  const user = c.get('user');
  const [{ online, agent, capabilities }, allTokens] = await Promise.all([
    getUserCompanionStatus(c.env, user.id),
    listAgentTokens(c.env, user.id),
  ]);

  return c.json({
    online,
    agent: agent
      ? {
          id: agent.id,
          name: agent.name,
          version: agent.version,
          last_seen_at: agent.last_seen_at,
          capabilities,
        }
      : null,
    tokens: allTokens.map(t => ({
      id: t.id,
      name: t.name,
      hint: t.token_prefix,
      version: t.version,
      last_seen_at: t.last_seen_at,
      revoked_at: t.revoked_at,
      created_at: t.created_at,
    })),
    api_url: new URL(c.req.url).origin,
  });
});

companionRoutes.post('/tokens', async (c) => {
  const user = c.get('user');
  const body = await c.req.json<{ name?: string }>().catch(() => ({} as { name?: string }));
  const name = (body.name ?? 'Unraid Companion').trim().slice(0, 60) || 'Unraid Companion';
  const { raw, agent } = await createAgentToken(c.env, user.id, name);
  return c.json(
    {
      token: raw,
      agent: {
        id: agent.id,
        name: agent.name,
        hint: agent.token_prefix,
        created_at: agent.created_at,
      },
    },
    201,
  );
});

companionRoutes.delete('/tokens/:id', async (c) => {
  const user = c.get('user');
  const revoked = await revokeAgentToken(c.env, user.id, c.req.param('id'));
  if (!revoked) return c.json({ error: 'Token not found or already revoked.' }, 404);
  return c.json({ ok: true });
});

// ── Agent-authenticated polling routes (/api/agent) ──────────────────────────

export const agentRoutes = new Hono<{ Bindings: Env; Variables: { agent: CompanionAgent } }>();

agentRoutes.use('*', async (c, next) => {
  const auth = c.req.header('Authorization') ?? '';
  const raw = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const agent = await resolveAgentToken(c.env, raw);
  if (!agent) return c.json({ error: 'Unauthorized agent token.' }, 401);
  c.set('agent', agent);
  return next();
});

agentRoutes.post('/heartbeat', async (c) => {
  const agent = c.get('agent');
  const body = await c.req.json<{ version?: string; capabilities?: Record<string, unknown> }>().catch(
    () => ({} as { version?: string; capabilities?: Record<string, unknown> }),
  );
  await c.env.DB.prepare(
    `UPDATE companion_agents
     SET version = COALESCE(?, version),
         capabilities_json = COALESCE(?, capabilities_json),
         last_seen_at = unixepoch()
     WHERE id = ?`,
  ).bind(
    body.version ?? null,
    body.capabilities ? JSON.stringify(body.capabilities) : null,
    agent.id,
  ).run();

  return c.json({ ok: true });
});

agentRoutes.get('/jobs', async (c) => {
  const agent = c.get('agent');

  // Keep last_seen_at fresh on poll
  await c.env.DB.prepare(
    `UPDATE companion_agents SET last_seen_at = unixepoch() WHERE id = ?`,
  ).bind(agent.id).run();

  // Expire stale jobs
  await c.env.DB.prepare(
    `UPDATE companion_jobs SET status = 'expired'
     WHERE agent_id = ? AND status IN ('pending', 'claimed') AND expires_at < unixepoch()`,
  ).bind(agent.id).run();

  const nextJob = await c.env.DB.prepare(
    `SELECT * FROM companion_jobs
     WHERE agent_id = ? AND status = 'pending'
     ORDER BY created_at ASC LIMIT 1`,
  ).bind(agent.id).first<CompanionJob>();

  if (nextJob) {
    await c.env.DB.prepare(
      `UPDATE companion_jobs SET status = 'claimed', claimed_at = unixepoch() WHERE id = ?`,
    ).bind(nextJob.id).run();
  }

  const [activeSession, activeBreakGlass, pendingJob] = await Promise.all([
    c.env.DB.prepare(
      `SELECT id FROM detective_fix_sessions
       WHERE user_id = ? AND status IN ('inspecting', 'executing', 'verifying')
       LIMIT 1`,
    ).bind(agent.user_id).first<{ id: string }>(),
    c.env.DB.prepare(
      `SELECT id FROM mcp_break_glass_sessions
       WHERE user_id = ? AND revoked_at IS NULL AND expires_at > unixepoch()
       LIMIT 1`,
    ).bind(agent.user_id).first<{ id: string }>(),
    c.env.DB.prepare(
      `SELECT id FROM companion_jobs
       WHERE agent_id = ? AND status = 'pending'
       LIMIT 1`,
    ).bind(agent.id).first<{ id: string }>(),
  ]);

  return c.json({
    job: nextJob
      ? {
          id: nextJob.id,
          kind: nextJob.kind,
          action_type: nextJob.action_type,
          params: JSON.parse(nextJob.params_json) as Record<string, unknown>,
        }
      : null,
    fast_poll: !!(activeSession || activeBreakGlass || pendingJob),
  });
});

agentRoutes.post('/jobs/:id/result', async (c) => {
  const agent = c.get('agent');
  const jobId = c.req.param('id');
  const job = await c.env.DB.prepare(
    `SELECT * FROM companion_jobs WHERE id = ? AND agent_id = ?`,
  ).bind(jobId, agent.id).first<CompanionJob>();

  if (!job) return c.json({ error: 'Job not found.' }, 404);
  if (job.status !== 'claimed' && job.status !== 'pending') {
    return c.json({ ok: true, already_completed: true });
  }

  const body = await c.req.json<{ status: 'succeeded' | 'failed'; result?: unknown; error?: string }>();
  const status = body.status === 'succeeded' ? 'succeeded' : 'failed';

  await handleCompanionJobResult(c.env, job, status, body.result, body.error);
  return c.json({ ok: true });
});
