import { loadConfig } from './config.js';
import { discoverRoots } from './security.js';
import { pingDocker } from './docker.js';
import { executeJob, type AgentJob } from './handlers.js';
import { probeHostShell } from './shell.js';

async function apiFetch<T>(
  baseUrl: string,
  token: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...init?.headers,
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  }
  return res.json() as Promise<T>;
}

async function main() {
  const cfg = loadConfig();
  const roots = discoverRoots(cfg);
  const dockerOk = await pingDocker(cfg.dockerSocket);
  const hostShellOk = await probeHostShell();

  const capabilities = {
    docker_socket: dockerOk,
    templates: roots.some(r => r.id === 'templates'),
    shares: roots.some(r => r.id === 'shares'),
    boot_config: roots.some(r => r.id === 'boot_config'),
    cache: roots.some(r => r.id === 'cache'),
    appdata: roots.some(r => r.id === 'appdata'),
    extra_dirs: roots.filter(r => r.id === 'extra').map(r => r.hostPrefix),
    allowed_paths: roots.map(r => r.hostPrefix),
    allow_reviewed_shell: cfg.allowReviewedShell,
    host_shell: hostShellOk,
  };

  console.log('[unraidwatch-agent] starting v' + cfg.agentVersion);
  console.log('[unraidwatch-agent] capabilities:', JSON.stringify(capabilities));

  let stopping = false;
  process.on('SIGINT', () => { stopping = true; });
  process.on('SIGTERM', () => { stopping = true; });

  let lastHeartbeat = 0;
  let fastPollUntil = 0;

  while (!stopping) {
    const now = Date.now();

    if (now - lastHeartbeat >= cfg.heartbeatMs) {
      try {
        await apiFetch(cfg.unraidwatchUrl, cfg.agentToken, '/api/agent/heartbeat', {
          method: 'POST',
          body: JSON.stringify({ version: cfg.agentVersion, capabilities }),
        });
        lastHeartbeat = now;
      } catch (err) {
        console.error('[unraidwatch-agent] heartbeat failed:', err instanceof Error ? err.message : err);
      }
    }

    try {
      const { job, fast_poll } = await apiFetch<{ job: AgentJob | null; fast_poll?: boolean }>(
        cfg.unraidwatchUrl,
        cfg.agentToken,
        '/api/agent/jobs',
      );

      if (fast_poll) {
        fastPollUntil = Date.now() + 60_000;
      }

      if (job) {
        fastPollUntil = Date.now() + 60_000;
        console.log(`[unraidwatch-agent] executing ${job.kind} job ${job.id} (${job.action_type})`);
        try {
          const result = await executeJob(job, cfg, roots, hostShellOk);
          await apiFetch(cfg.unraidwatchUrl, cfg.agentToken, `/api/agent/jobs/${job.id}/result`, {
            method: 'POST',
            body: JSON.stringify({ status: 'succeeded', result }),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[unraidwatch-agent] job ${job.id} failed:`, msg);
          await apiFetch(cfg.unraidwatchUrl, cfg.agentToken, `/api/agent/jobs/${job.id}/result`, {
            method: 'POST',
            body: JSON.stringify({ status: 'failed', error: msg }),
          }).catch((e) => console.error('[unraidwatch-agent] failed to report job error:', e));
        }
        continue;
      }
    } catch (err) {
      console.error('[unraidwatch-agent] poll error:', err instanceof Error ? err.message : err);
    }

    const delay = Date.now() < fastPollUntil ? cfg.pollActiveMs : cfg.pollIdleMs;
    await new Promise(r => setTimeout(r, delay));
  }

  console.log('[unraidwatch-agent] stopped.');
}

main().catch((err) => {
  console.error('[unraidwatch-agent] fatal:', err);
  process.exit(1);
});
