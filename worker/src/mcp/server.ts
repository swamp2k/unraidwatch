import { McpServer } from '@modelcontextprotocol/server';
import { createMcpHandler } from 'agents/mcp/server';
import { z } from 'zod';
import type { Env, McpScope } from '../types';
import { resolveToken } from '../integration/tokens';
import * as nexusIntegration from '../integration/nexusIntegration';
import { IntegrationError } from '../integration/contract';
import { getUserCompanionStatus } from '../services/companionAuth';
import { dispatchCompanionJobAndWait } from '../services/mcpCompanion';
import {
  consumeBreakGlassCommand,
  getActiveBreakGlassSession,
  listRecentMcpAudit,
  triggerOneTapUnlockPush,
  writeMcpAudit,
} from '../services/mcpBreakGlass';

export interface McpAuthContext {
  userId: string;
  tokenId: string;
  rawToken?: string;
  scopes: McpScope[];
  apiOrigin: string;
}

const HOST_INSPECT_ACTIONS: Record<
  'zpool_info' | 'cron_list' | 'mover_config' | 'open_files' | 'docker_df' | 'container_sizes' | 'list_templates' | 'read_share_cfg',
  { actionType: string; buildParams: (target?: string) => Record<string, unknown> }
> = {
  zpool_info: { actionType: 'host.zfs_info', buildParams: () => ({}) },
  cron_list: { actionType: 'host.cron_list', buildParams: () => ({}) },
  mover_config: { actionType: 'host.mover_config', buildParams: () => ({}) },
  open_files: { actionType: 'host.open_files', buildParams: (target) => ({ path: target || '/mnt/user' }) },
  docker_df: { actionType: 'docker.df', buildParams: () => ({}) },
  container_sizes: { actionType: 'docker.container_sizes', buildParams: () => ({}) },
  list_templates: { actionType: 'unraid.list_templates', buildParams: () => ({}) },
  read_share_cfg: { actionType: 'unraid.read_share_cfg', buildParams: (target) => (target ? { name: target } : {}) },
};

function jsonText(payload: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function createUnraidMcpServer(env: Env, auth: McpAuthContext): McpServer {
  const server = new McpServer({
    name: 'unraidwatch',
    version: '1.0.0',
  });

  // ── Tier 1: Always-on read-only tools ─────────────────────────────────────

  server.registerTool(
    'unraid_overview',
    {
      description:
        'Get live Unraid server status: CPU/RAM/uptime/temperature stats, array & cache disk usage/temps, Docker containers, VMs, shares, and UPS status.',
      inputSchema: {
        include_containers: z.boolean().default(true).describe('Include Docker containers list'),
        include_disks: z.boolean().default(true).describe('Include individual array and cache disk details'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ include_containers, include_disks }) => {
      const start = Date.now();
      try {
        const overview = await nexusIntegration.getOverviewForUser(env, auth.userId);
        const result = {
          ...overview,
          containers: include_containers ? overview.containers : `[omitted (${overview.containers.length} total)]`,
          array: overview.array
            ? {
                ...overview.array,
                disks: include_disks ? overview.array.disks : `[omitted (${overview.array.disks.length} disks)]`,
                cache: include_disks ? overview.array.cache : `[omitted (${overview.array.cache.length} cache)]`,
              }
            : null,
        };
        await writeMcpAudit(env, {
          userId: auth.userId,
          tokenId: auth.tokenId,
          toolName: 'unraid_overview',
          args: { include_containers, include_disks },
          decision: 'allowed',
          outputPreview: `online=${overview.server.online} cpu=${overview.stats.cpuPct}%`,
          durationMs: Date.now() - start,
        });
        return jsonText(result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await writeMcpAudit(env, {
          userId: auth.userId,
          tokenId: auth.tokenId,
          toolName: 'unraid_overview',
          args: { include_containers, include_disks },
          decision: 'error',
          outputPreview: msg,
          durationMs: Date.now() - start,
        });
        return jsonText({ ok: false, error: msg }, true);
      }
    },
  );

  server.registerTool(
    'unraid_container_logs',
    {
      description: 'Read recent Docker container logs or full container inspect metadata via the Unraid companion agent.',
      inputSchema: {
        container: z.string().min(1).max(128).describe('Exact Docker container name (e.g. "plex", "tdarr", "nginx-proxy-manager")'),
        mode: z.enum(['logs', 'inspect']).default('logs').describe('Fetch recent container stdout/stderr logs or full docker inspect JSON'),
        tail: z.number().int().min(1).max(500).default(150).describe('Number of trailing log lines (when mode="logs")'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ container, mode, tail }) => {
      const start = Date.now();
      const actionType = mode === 'inspect' ? 'docker.inspect' : 'docker.logs';
      const params = mode === 'inspect' ? { container } : { container, tail };
      const res = await dispatchCompanionJobAndWait(env, auth.userId, {
        kind: 'read',
        actionType,
        params,
      });

      await writeMcpAudit(env, {
        userId: auth.userId,
        tokenId: auth.tokenId,
        toolName: 'unraid_container_logs',
        args: { container, mode, tail },
        decision: res.ok ? 'allowed' : 'error',
        outputPreview: res.ok ? JSON.stringify(res.result).slice(0, 500) : res.error,
        durationMs: Date.now() - start,
      });

      return res.ok ? jsonText({ ok: true, result: res.result }) : jsonText({ ok: false, error: res.error }, true);
    },
  );

  server.registerTool(
    'unraid_host_inspect',
    {
      description:
        'Run a pre-approved, strictly read-only host or Docker diagnostic check on Unraid (ZFS pool status, cron jobs, mover config, open file handles under /mnt/*, Docker disk usage, container sizes, Unraid XML templates, or share configs). Works even when Break-Glass terminal is locked.',
      inputSchema: {
        check: z.enum([
          'zpool_info',
          'cron_list',
          'mover_config',
          'open_files',
          'docker_df',
          'container_sizes',
          'list_templates',
          'read_share_cfg',
        ]).describe('Which read-only inspection to run'),
        target: z.string().max(128).optional().describe('Optional target: mount path under /mnt/ for open_files, or share name for read_share_cfg'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ check, target }) => {
      const start = Date.now();
      const spec = HOST_INSPECT_ACTIONS[check];
      const res = await dispatchCompanionJobAndWait(env, auth.userId, {
        kind: 'read',
        actionType: spec.actionType,
        params: spec.buildParams(target),
      });

      await writeMcpAudit(env, {
        userId: auth.userId,
        tokenId: auth.tokenId,
        toolName: 'unraid_host_inspect',
        args: { check, target },
        decision: res.ok ? 'allowed' : 'error',
        outputPreview: res.ok ? JSON.stringify(res.result).slice(0, 500) : res.error,
        durationMs: Date.now() - start,
      });

      return res.ok ? jsonText({ ok: true, check, result: res.result }) : jsonText({ ok: false, error: res.error }, true);
    },
  );

  server.registerTool(
    'unraid_terminal_status',
    {
      description:
        'Check whether Break-Glass host terminal access is currently armed, companion agent online status/capabilities, token scopes, and recent MCP audit entries.',
      inputSchema: {
        audit_limit: z.number().int().min(0).max(20).default(5).describe('Number of recent audit entries to include'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ audit_limit }) => {
      const now = Math.floor(Date.now() / 1000);
      const [active, companion, audit] = await Promise.all([
        getActiveBreakGlassSession(env, auth.userId, auth.tokenId),
        getUserCompanionStatus(env, auth.userId),
        audit_limit > 0 ? listRecentMcpAudit(env, auth.userId, audit_limit) : Promise.resolve([]),
      ]);

      return jsonText({
        token_scopes: auth.scopes,
        companion: {
          online: companion.online,
          name: companion.agent?.name ?? null,
          version: companion.agent?.version ?? null,
          capabilities: companion.capabilities,
        },
        break_glass: active
          ? {
              armed: true,
              session_id: active.id,
              reason: active.reason,
              remaining_sec: Math.max(0, active.expires_at - now),
              commands_left: Math.max(0, active.max_commands - active.commands_used),
            }
          : {
              armed: false,
              how_to_unlock: `Enable AI Terminal in ${env.APP_URL}/settings/mcp, or call unraid_exec to trigger a one-tap Web Push confirmation on the user's phone.`,
            },
        recent_audit: audit.map(a => ({
          tool: a.tool_name,
          decision: a.decision,
          exit_code: a.exit_code,
          created_at: new Date(a.created_at * 1000).toISOString(),
        })),
      });
    },
  );

  // ── Tier 2: Detective investigation/fix handoff ──────────────────────────

  if (auth.scopes.includes('detective')) {
    server.registerTool(
      'unraid_propose_fix',
      {
        description:
          'Save a structured remediation proposal into UnraidWatch Detective so the user can review the steps, risk level, and rollback hints in the web UI before executing.',
        inputSchema: {
          title: z.string().min(4).max(120).describe('Short title of the issue and proposed fix'),
          diagnosis: z.string().min(10).max(4000).describe('Root cause analysis and verification notes'),
          severity: z.enum(['ok', 'warning', 'critical']).default('warning'),
          steps: z.array(z.object({
            summary: z.string().min(3).max(200),
            command: z.string().min(1).max(1000),
            rollback: z.string().max(1000).optional(),
          })).min(1).max(10),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      async ({ title, diagnosis, severity, steps }) => {
        const start = Date.now();
        const findings = steps.map((s, idx) => ({
          issue: idx === 0 ? title : `${title} (Step ${idx + 1})`,
          cause: diagnosis,
          fix: `${s.summary}\nCommand: \`${s.command}\`${s.rollback ? `\nRollback: \`${s.rollback}\`` : ''}`,
        }));

        const inserted = await env.DB.prepare(
          `INSERT INTO detective_investigations (user_id, trigger_source, summary, severity, findings_json, tool_calls_used)
           VALUES (?, 'mcp_proposal', ?, ?, ?, 0)
           RETURNING id`,
        ).bind(
          auth.userId,
          `${title} — ${diagnosis.slice(0, 300)}`,
          severity,
          JSON.stringify(findings),
        ).first<{ id: string }>();

        await writeMcpAudit(env, {
          userId: auth.userId,
          tokenId: auth.tokenId,
          toolName: 'unraid_propose_fix',
          args: { title, severity, step_count: steps.length },
          decision: 'allowed',
          outputPreview: `investigation_id=${inserted?.id ?? 'unknown'}`,
          durationMs: Date.now() - start,
        });

        return jsonText({
          ok: true,
          investigation_id: inserted?.id ?? null,
          review_url: `${env.APP_URL}/detective`,
          message: 'Saved to UnraidWatch Detective for user review.',
        });
      },
    );
  }

  // ── Tier 3: Break-Glass host shell execution ─────────────────────────────

  if (auth.scopes.includes('shell')) {
    server.registerTool(
      'unraid_exec',
      {
        description:
          'Execute a single non-interactive bash command on the Unraid host via nsenter. Gated by a time-limited Break-Glass lease: if locked, calling this automatically sends a one-tap Web Push approval notification to the user\'s phone so they can unlock it with a single tap.',
        inputSchema: {
          command: z.string().min(1).max(2000).describe('Single non-interactive shell command to run on Unraid host'),
          reason: z.string().min(5).max(300).describe('Clear human-readable reason shown in the Web Push prompt and audit log'),
          cwd: z.string().max(256).default('/root').describe('Working directory on Unraid host (default /root)'),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      },
      async ({ command, reason, cwd }) => {
        const start = Date.now();

        const lease = await consumeBreakGlassCommand(env, auth.userId, auth.tokenId);
        if (!lease) {
          const pushRes = await triggerOneTapUnlockPush(env, auth.apiOrigin, {
            userId: auth.userId,
            tokenId: auth.tokenId,
            command,
            reason,
          });

          await writeMcpAudit(env, {
            userId: auth.userId,
            tokenId: auth.tokenId,
            toolName: 'unraid_exec',
            args: { command, reason, cwd },
            decision: 'denied_locked',
            outputPreview: `One-tap push triggered (unlock_id=${pushRes.unlockId})`,
            durationMs: Date.now() - start,
          });

          return jsonText(
            {
              ok: false,
              code: 'TERMINAL_LOCKED',
              unlock_request_id: pushRes.unlockId,
              push_notification_sent: pushRes.pushSent,
              expires_in_sec: pushRes.expiresInSec,
              message:
                'Break-Glass terminal mode is currently locked. A one-tap "Unlock 15m" Web Push notification was just sent to the user\'s phone (or they can unlock it at Settings → MCP Terminal). Ask the user to tap Unlock and tell you when ready, then retry this command.',
            },
            true,
          );
        }

        const res = await dispatchCompanionJobAndWait(env, auth.userId, {
          kind: 'write',
          actionType: 'shell.run',
          params: { command, cwd },
          waitTimeoutMs: 25_000,
        });

        if (!res.ok) {
          const isSecurityBlock = res.error.toLowerCase().includes('safety policy')
            || res.error.toLowerCase().includes('disabled on this companion');
          await writeMcpAudit(env, {
            userId: auth.userId,
            tokenId: auth.tokenId,
            breakGlassSessionId: lease.sessionId,
            toolName: 'unraid_exec',
            args: { command, reason, cwd },
            decision: isSecurityBlock ? 'blocked_security' : 'error',
            outputPreview: res.error,
            durationMs: Date.now() - start,
          });
          return jsonText(
            {
              ok: false,
              error: res.error,
              break_glass_remaining_sec: lease.remainingSec,
              break_glass_commands_left: lease.commandsLeft,
            },
            true,
          );
        }

        const out = (res.result && typeof res.result === 'object' ? res.result : {}) as {
          exit_code?: number | null;
          stdout?: string;
          stderr?: string;
          timed_out?: boolean;
          execution_mode?: string;
        };

        const stdout = String(out.stdout ?? '').slice(0, 16_384);
        const stderr = String(out.stderr ?? '').slice(0, 8_192);
        const exitCode = typeof out.exit_code === 'number' ? out.exit_code : null;

        await writeMcpAudit(env, {
          userId: auth.userId,
          tokenId: auth.tokenId,
          breakGlassSessionId: lease.sessionId,
          toolName: 'unraid_exec',
          args: { command, reason, cwd },
          decision: 'allowed',
          exitCode,
          outputPreview: (stdout || stderr || '(no output)').slice(0, 2048),
          durationMs: Date.now() - start,
        });

        return jsonText({
          ok: exitCode === 0 && !out.timed_out,
          exit_code: exitCode,
          timed_out: Boolean(out.timed_out),
          execution_mode: out.execution_mode ?? 'unknown',
          stdout,
          stderr,
          duration_ms: Date.now() - start,
          break_glass_remaining_sec: lease.remainingSec,
          break_glass_commands_left: lease.commandsLeft,
        });
      },
    );
  }

  return server;
}

export async function handleAuthorizedMcpRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  auth: McpAuthContext,
): Promise<Response> {
  const handler = createMcpHandler(
    () => createUnraidMcpServer(env, auth),
    {
      route: '/mcp',
      allowedOriginHostnames: '*',
      corsOptions: {
        origin: '*',
        methods: 'GET, POST, DELETE, OPTIONS',
        headers: 'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version',
      },
    },
  );

  return handler(request, env, ctx);
}

export async function handleMcpHttpRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version',
        'Access-Control-Max-Age': '86400',
      },
    });
  }

  const authHeader = request.headers.get('Authorization') ?? '';
  const rawToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  let resolved: { userId: string; tokenId: string; scopes: McpScope[] };
  try {
    resolved = await resolveToken(env, rawToken);
  } catch (err) {
    const msg = err instanceof IntegrationError ? err.message : 'Unauthorized';
    return new Response(JSON.stringify({ error: msg }), {
      status: 401,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'WWW-Authenticate': 'Bearer realm="unraidwatch-mcp"',
      },
    });
  }

  return handleAuthorizedMcpRequest(request, env, ctx, {
    userId: resolved.userId,
    tokenId: resolved.tokenId,
    rawToken,
    scopes: resolved.scopes,
    apiOrigin: new URL(request.url).origin,
  });
}
