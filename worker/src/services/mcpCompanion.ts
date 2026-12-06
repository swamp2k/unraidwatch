import type { Env, CompanionJob } from '../types';
import { getUserCompanionStatus } from './companionAuth';

const DEFAULT_WAIT_TIMEOUT_MS = 22_000;
const POLL_INTERVAL_MS = 350;

export async function dispatchCompanionJobAndWait(
  env: Env,
  userId: string,
  opts: {
    kind: 'read' | 'write';
    actionType: string;
    params: Record<string, unknown>;
    waitTimeoutMs?: number;
  },
): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
  const { online, agent } = await getUserCompanionStatus(env, userId);
  if (!agent) {
    return {
      ok: false,
      error: 'No Unraid companion agent configured. Install unraidwatch-agent under Settings → Companion.',
    };
  }
  if (!online) {
    return {
      ok: false,
      error: `Companion agent "${agent.name}" is offline (last seen ${agent.last_seen_at ? new Date(agent.last_seen_at * 1000).toISOString() : 'never'}).`,
    };
  }

  const waitMs = Math.min(28_000, Math.max(3_000, opts.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS));
  const expiresAt = Math.floor(Date.now() / 1000) + Math.ceil(waitMs / 1000) + 15;

  const inserted = await env.DB.prepare(
    `INSERT INTO companion_jobs
       (user_id, agent_id, kind, action_type, params_json, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)
     RETURNING id`,
  ).bind(
    userId,
    agent.id,
    opts.kind,
    opts.actionType,
    JSON.stringify(opts.params),
    expiresAt,
  ).first<{ id: string }>();

  if (!inserted) {
    return { ok: false, error: 'Failed to enqueue companion job.' };
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));

    const job = await env.DB.prepare(
      `SELECT status, result_json, error FROM companion_jobs WHERE id = ?`,
    ).bind(inserted.id).first<Pick<CompanionJob, 'status' | 'result_json' | 'error'>>();

    if (!job) {
      return { ok: false, error: 'Companion job vanished.' };
    }
    if (job.status === 'succeeded') {
      let parsed: unknown = null;
      if (job.result_json) {
        try { parsed = JSON.parse(job.result_json); } catch { parsed = job.result_json; }
      }
      return { ok: true, result: parsed };
    }
    if (job.status === 'failed' || job.status === 'expired') {
      return { ok: false, error: job.error || `Companion job ${job.status}.` };
    }
  }

  await env.DB.prepare(
    `UPDATE companion_jobs SET status = 'expired', error = 'Timed out waiting for companion agent.'
     WHERE id = ? AND status IN ('pending', 'claimed')`,
  ).bind(inserted.id).run().catch(() => {});

  return {
    ok: false,
    error: `Timed out after ${Math.round(waitMs / 1000)}s waiting for companion agent "${agent.name}" to pick up ${opts.actionType}.`,
  };
}
