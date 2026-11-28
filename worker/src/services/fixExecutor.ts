import type { Env, FixStep, CompanionJob } from '../types';
import { decrypt } from './encryption';
import {
  getSyslog, getContainers, getArray, containerAction, vmAction,
} from './unraidClient';
import { filterSyslogByHours } from '../lib/syslogUtils';
import { getUserCompanionStatus } from './companionAuth';
import { WRITE_ACTION_CATALOG } from './fixCatalog';

export async function runWorkerReadTool(
  toolName: string,
  input: Record<string, unknown>,
  serverUrl: string,
  serverApiKey: string,
): Promise<string> {
  switch (toolName) {
    case 'worker_get_syslog': {
      const hours = Math.min(48, Math.max(1, Number(input.hours ?? 2)));
      const raw = await getSyslog(serverUrl, serverApiKey);
      const filtered = filterSyslogByHours(raw, hours);
      return filtered.slice(0, 6000) || `No syslog entries found in the last ${hours}h.`;
    }
    case 'worker_get_containers': {
      const list = await getContainers(serverUrl, serverApiKey);
      return JSON.stringify(list, null, 2);
    }
    case 'worker_get_array_status': {
      const a = await getArray(serverUrl, serverApiKey);
      return JSON.stringify(a, null, 2);
    }
    default:
      return `Unknown worker read tool: ${toolName}`;
  }
}

async function executeWorkerWriteStep(
  env: Env,
  userId: string,
  step: FixStep,
): Promise<string> {
  const params = JSON.parse(step.params_json) as Record<string, unknown>;

  switch (step.action_type) {
    case 'unraid.container_action': {
      const serverRow = await env.DB.prepare('SELECT url, api_key FROM servers WHERE user_id = ?')
        .bind(userId).first<{ url: string; api_key: string }>();
      if (!serverRow) throw new Error('No Unraid server configured.');
      const apiKey = await decrypt(serverRow.api_key, env);
      const action = String(params.action ?? 'restart') as 'start' | 'stop' | 'restart';
      const target = String(params.container ?? '');
      const containers = await getContainers(serverRow.url, apiKey);
      const match = containers.find(c => c.id === target || c.name.toLowerCase() === target.toLowerCase());
      if (!match) throw new Error(`Container "${target}" not found.`);
      await containerAction(serverRow.url, apiKey, match.id, action);
      return `Container "${match.name}" ${action} completed.`;
    }
    case 'unraid.vm_action': {
      const serverRow = await env.DB.prepare('SELECT url, api_key FROM servers WHERE user_id = ?')
        .bind(userId).first<{ url: string; api_key: string }>();
      if (!serverRow) throw new Error('No Unraid server configured.');
      const apiKey = await decrypt(serverRow.api_key, env);
      const action = String(params.action ?? 'stop') as 'start' | 'stop';
      const vmId = String(params.vm_id ?? '');
      await vmAction(serverRow.url, apiKey, vmId, action);
      return `VM "${vmId}" ${action} completed.`;
    }
    case 'unraidwatch.create_docker_monitor': {
      await env.DB.prepare(
        `INSERT INTO docker_monitors
           (user_id, container_id, container_name, notify_email, notify_record, notify_action, action_type, check_interval_s, cooldown_s)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT (user_id, container_id) DO UPDATE SET
           notify_action = excluded.notify_action,
           action_type = excluded.action_type`,
      ).bind(
        userId,
        String(params.container_id ?? params.container_name ?? ''),
        String(params.container_name ?? ''),
        params.notify_email ? 1 : 0,
        params.action_type ? 1 : 0,
        params.action_type ? String(params.action_type) : null,
        Number(params.check_interval_s ?? 300),
        Number(params.cooldown_s ?? 3600),
      ).run();
      return `Docker monitor created for "${String(params.container_name ?? '')}".`;
    }
    case 'unraidwatch.create_log_monitor': {
      const keywords = Array.isArray(params.keywords) ? params.keywords.map(String) : [String(params.keyword ?? '')];
      await env.DB.prepare(
        `INSERT INTO log_monitors
           (user_id, name, source_type, source_id, source_label, keywords, notify_email, notify_record, notify_action, action_container_id, action_type, check_interval_s, cooldown_s)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      ).bind(
        userId,
        String(params.name ?? 'Detective Log Monitor'),
        String(params.source_type ?? 'syslog'),
        params.source_id ? String(params.source_id) : null,
        params.source_label ? String(params.source_label) : null,
        JSON.stringify(keywords),
        params.notify_email ? 1 : 0,
        params.action_type ? 1 : 0,
        params.action_container_id ? String(params.action_container_id) : null,
        params.action_type ? String(params.action_type) : null,
        Number(params.check_interval_s ?? 300),
        Number(params.cooldown_s ?? 3600),
      ).run();
      return `Log monitor "${String(params.name ?? 'Detective Log Monitor')}" created.`;
    }
    default:
      throw new Error(`Unsupported worker write action: ${step.action_type}`);
  }
}

/**
 * Advances execution of approved steps in a fix session.
 * Executes Worker-native steps synchronously and queues the next companion-backed
 * step as a `companion_jobs` row, then yields until the companion reports back.
 */
export async function dispatchNextApprovedStep(env: Env, sessionId: string): Promise<void> {
  const session = await env.DB.prepare(
    'SELECT * FROM detective_fix_sessions WHERE id = ?',
  ).bind(sessionId).first<{ id: string; user_id: string; status: string }>();

  if (!session || session.status !== 'executing') return;

  while (true) {
    const nextStep = await env.DB.prepare(
      `SELECT * FROM detective_fix_steps
       WHERE session_id = ? AND status = 'approved'
       ORDER BY step_order ASC LIMIT 1`,
    ).bind(sessionId).first<FixStep>();

    if (!nextStep) {
      await env.DB.prepare(
        `UPDATE detective_fix_sessions SET status = 'completed', updated_at = unixepoch() WHERE id = ?`,
      ).bind(sessionId).run();
      return;
    }

    const spec = WRITE_ACTION_CATALOG[nextStep.action_type];
    if (!spec) {
      await env.DB.prepare(
        `UPDATE detective_fix_steps SET status = 'failed', error = ?, completed_at = unixepoch() WHERE id = ?`,
      ).bind(`Unknown action_type: ${nextStep.action_type}`, nextStep.id).run();
      await env.DB.prepare(
        `UPDATE detective_fix_steps SET status = 'skipped' WHERE session_id = ? AND status = 'approved'`,
      ).bind(sessionId).run();
      await env.DB.prepare(
        `UPDATE detective_fix_sessions SET status = 'failed', error = ?, updated_at = unixepoch() WHERE id = ?`,
      ).bind(`Unknown action_type: ${nextStep.action_type}`, sessionId).run();
      return;
    }

    if (spec.executor === 'worker') {
      await env.DB.prepare(
        `UPDATE detective_fix_steps SET status = 'running' WHERE id = ?`,
      ).bind(nextStep.id).run();
      try {
        const output = await executeWorkerWriteStep(env, session.user_id, nextStep);
        await env.DB.prepare(
          `UPDATE detective_fix_steps SET status = 'succeeded', output_text = ?, completed_at = unixepoch() WHERE id = ?`,
        ).bind(output, nextStep.id).run();
        continue;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await env.DB.prepare(
          `UPDATE detective_fix_steps SET status = 'failed', error = ?, completed_at = unixepoch() WHERE id = ?`,
        ).bind(msg, nextStep.id).run();
        await env.DB.prepare(
          `UPDATE detective_fix_steps SET status = 'skipped' WHERE session_id = ? AND status = 'approved'`,
        ).bind(sessionId).run();
        await env.DB.prepare(
          `UPDATE detective_fix_sessions SET status = 'failed', error = ?, updated_at = unixepoch() WHERE id = ?`,
        ).bind(msg, sessionId).run();
        return;
      }
    }

    // Companion-backed step: queue a write job and wait for agent callback
    const { online, agent } = await getUserCompanionStatus(env, session.user_id);
    if (!agent || !online) {
      const msg = 'Companion agent is offline; cannot execute step.';
      await env.DB.prepare(
        `UPDATE detective_fix_steps SET status = 'failed', error = ?, completed_at = unixepoch() WHERE id = ?`,
      ).bind(msg, nextStep.id).run();
      await env.DB.prepare(
        `UPDATE detective_fix_steps SET status = 'skipped' WHERE session_id = ? AND status = 'approved'`,
      ).bind(sessionId).run();
      await env.DB.prepare(
        `UPDATE detective_fix_sessions SET status = 'failed', error = ?, updated_at = unixepoch() WHERE id = ?`,
      ).bind(msg, sessionId).run();
      return;
    }

    await env.DB.prepare(
      `UPDATE detective_fix_steps SET status = 'running' WHERE id = ?`,
    ).bind(nextStep.id).run();

    const expiresAt = Math.floor(Date.now() / 1000) + 600;
    await env.DB.prepare(
      `INSERT INTO companion_jobs
         (user_id, agent_id, session_id, step_id, kind, action_type, params_json, expires_at)
       VALUES (?, ?, ?, ?, 'write', ?, ?, ?)`,
    ).bind(
      session.user_id,
      agent.id,
      sessionId,
      nextStep.id,
      nextStep.action_type,
      nextStep.params_json,
      expiresAt,
    ).run();

    return;
  }
}

export async function handleCompanionJobResult(
  env: Env,
  job: CompanionJob,
  status: 'succeeded' | 'failed',
  result: unknown,
  error?: string,
): Promise<void> {
  const resultJson = result !== undefined ? JSON.stringify(result) : null;
  await env.DB.prepare(
    `UPDATE companion_jobs
     SET status = ?, result_json = ?, error = ?, completed_at = unixepoch()
     WHERE id = ?`,
  ).bind(status, resultJson, error ?? null, job.id).run();

  if (job.kind !== 'write' || !job.step_id || !job.session_id) return;

  if (job.action_type === 'fs.restore_backup') {
    if (status === 'succeeded') {
      const outputText = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
      await env.DB.prepare(
        `UPDATE detective_fix_steps
         SET status = 'rolled_back', output_text = ?, completed_at = unixepoch()
         WHERE id = ?`,
      ).bind(outputText.slice(0, 16000), job.step_id).run();
    } else {
      await env.DB.prepare(
        `UPDATE detective_fix_steps SET error = ?, completed_at = unixepoch() WHERE id = ?`,
      ).bind(error || 'Rollback failed on companion agent.', job.step_id).run();
    }
    return;
  }

  if (status === 'succeeded') {
    const resObj = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
    const backupPath = typeof resObj.backup_path === 'string' ? resObj.backup_path : null;
    const outputText = typeof result === 'string' ? result : JSON.stringify(result, null, 2);

    await env.DB.prepare(
      `UPDATE detective_fix_steps
       SET status = 'succeeded', output_text = ?, backup_path = COALESCE(?, backup_path), completed_at = unixepoch()
       WHERE id = ?`,
    ).bind(outputText.slice(0, 16000), backupPath, job.step_id).run();

    await dispatchNextApprovedStep(env, job.session_id);
  } else {
    const errMsg = error || 'Step failed on companion agent.';
    await env.DB.prepare(
      `UPDATE detective_fix_steps
       SET status = 'failed', error = ?, completed_at = unixepoch()
       WHERE id = ?`,
    ).bind(errMsg, job.step_id).run();

    await env.DB.prepare(
      `UPDATE detective_fix_steps SET status = 'skipped' WHERE session_id = ? AND status = 'approved'`,
    ).bind(job.session_id).run();

    await env.DB.prepare(
      `UPDATE detective_fix_sessions SET status = 'failed', error = ?, updated_at = unixepoch() WHERE id = ?`,
    ).bind(errMsg, job.session_id).run();
  }
}
