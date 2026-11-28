import type { CompanionCapabilities } from '../types';
import { applyReplacements, generateUnifiedDiff, type Replacement } from '../lib/diff';

export type RiskLevel = 'low' | 'medium' | 'high';

export interface WriteActionSpec {
  minRisk: RiskLevel;
  reversible: boolean;
  executor: 'companion' | 'worker';
  requiresCapability?: keyof CompanionCapabilities;
}

export const WRITE_ACTION_CATALOG: Record<string, WriteActionSpec> = {
  'docker.prune': {
    minRisk: 'low',
    reversible: false,
    executor: 'companion',
    requiresCapability: 'docker_socket',
  },
  'unraidwatch.create_docker_monitor': {
    minRisk: 'low',
    reversible: true,
    executor: 'worker',
  },
  'unraidwatch.create_log_monitor': {
    minRisk: 'low',
    reversible: true,
    executor: 'worker',
  },
  'unraid.container_action': {
    minRisk: 'medium',
    reversible: true,
    executor: 'worker',
  },
  'unraid.patch_template': {
    minRisk: 'medium',
    reversible: true,
    executor: 'companion',
    requiresCapability: 'templates',
  },
  'docker.recreate_container': {
    minRisk: 'medium',
    reversible: true,
    executor: 'companion',
    requiresCapability: 'docker_socket',
  },
  'fs.edit_file': {
    minRisk: 'medium',
    reversible: true,
    executor: 'companion',
  },
  'unraid.vm_action': {
    minRisk: 'high',
    reversible: true,
    executor: 'worker',
  },
  'fs.clean_path': {
    minRisk: 'high',
    reversible: false,
    executor: 'companion',
  },
  'shell.run': {
    minRisk: 'high',
    reversible: false,
    executor: 'companion',
    requiresCapability: 'allow_reviewed_shell',
  },
};

const RISK_ORDER: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 };

const READ_ONLY_SHELL_VERBS = new Set([
  'cat', 'head', 'tail', 'ls', 'stat', 'file', 'grep', 'egrep', 'fgrep',
  'wc', 'sort', 'uniq', 'cut', 'ps', 'df', 'du', 'free', 'uptime', 'lsof',
  'echo', 'true', 'pwd', 'id', 'whoami', 'uname', 'lsblk', 'blkid', 'find',
]);

export function isReadOnlyShellCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  if (/[>\n`]|\$\(/.test(trimmed)) return false;
  if (/\bfind\b[^;|&]*-(delete|exec)\b/i.test(trimmed)) return false;
  if (/\bsed\b[^;|&]*\s-i\b/i.test(trimmed)) return false;

  const segments = trimmed.split(/&&|\|\||[;|]/);
  for (const seg of segments) {
    const s = seg.trim();
    if (!s) continue;
    const first = s.split(/\s+/)[0] ?? '';
    if (READ_ONLY_SHELL_VERBS.has(first)) continue;
    if (first === 'mount' && s === 'mount') continue;
    if (first === 'crontab' && /\b-l\b/.test(s)) continue;
    if (first === 'zfs' && /^zfs\s+(list|get)\b/.test(s)) continue;
    if (first === 'zpool' && /^zpool\s+(status|list)\b/.test(s)) continue;
    if (first === 'smartctl' && /^smartctl\s+(-a|-H)\b/.test(s)) continue;
    if (first === 'fuser' && /^fuser\s+-v(m)?\b/.test(s)) continue;
    return false;
  }
  return true;
}

export function enforceRiskFloor(
  actionType: string,
  aiRisk: string | undefined,
  params?: Record<string, unknown>,
): RiskLevel {
  const spec = WRITE_ACTION_CATALOG[actionType];
  let minRisk: RiskLevel = spec?.minRisk ?? 'high';
  if (actionType === 'shell.run' && isReadOnlyShellCommand(String(params?.command ?? ''))) {
    minRisk = 'low';
  }
  const normalized: RiskLevel =
    aiRisk === 'low' || aiRisk === 'medium' || aiRisk === 'high' ? aiRisk : 'high';
  return RISK_ORDER[normalized] >= RISK_ORDER[minRisk] ? normalized : minRisk;
}

export function buildStepPreview(
  actionType: string,
  params: Record<string, unknown>,
  fileSnapshots: Record<string, { path: string; content: string; sha256?: string }>,
): string | null {
  if (actionType === 'unraid.patch_template') {
    const name = String(params.name ?? '');
    const key = Object.keys(fileSnapshots).find(
      k => k === name || k.endsWith(`/my-${name}.xml`) || k.endsWith(`/${name}`),
    );
    const snap = key ? fileSnapshots[key] : undefined;
    const replacements = (params.replacements ?? []) as Replacement[];
    if (snap && Array.isArray(replacements) && replacements.length > 0) {
      const res = applyReplacements(snap.content, replacements);
      if (res.ok) {
        return generateUnifiedDiff(snap.path, snap.content, res.content);
      }
    }
    return JSON.stringify(params, null, 2);
  }

  if (actionType === 'fs.edit_file') {
    const targetPath = String(params.path ?? '');
    const snap = fileSnapshots[targetPath];
    const replacements = (params.replacements ?? []) as Replacement[];
    if (snap && Array.isArray(replacements) && replacements.length > 0) {
      const res = applyReplacements(snap.content, replacements);
      if (res.ok) {
        return generateUnifiedDiff(snap.path, snap.content, res.content);
      }
    }
    return JSON.stringify(params, null, 2);
  }

  if (actionType === 'shell.run') {
    const cwd = params.cwd ? `# cwd: ${String(params.cwd)}\n` : '';
    return `${cwd}${String(params.command ?? '')}`;
  }

  return JSON.stringify(params, null, 2);
}

export interface ClaudeToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export function getReadToolsForCapabilities(caps: CompanionCapabilities): ClaudeToolDef[] {
  const tools: ClaudeToolDef[] = [
    {
      name: 'worker_get_syslog',
      description: 'Read recent Unraid system log entries (via Unraid GraphQL API).',
      input_schema: {
        type: 'object',
        properties: { hours: { type: 'number', minimum: 1, maximum: 48 } },
        required: ['hours'],
      },
    },
    {
      name: 'worker_get_containers',
      description: 'List Docker containers and their current states via Unraid GraphQL API.',
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'worker_get_array_status',
      description: 'Get Unraid array state, disk health, and cache capacity.',
      input_schema: { type: 'object', properties: {} },
    },
  ];

  if (caps.docker_socket) {
    tools.push(
      {
        name: 'companion_docker_inspect',
        description: 'Inspect a Docker container (mounts, env with secrets redacted, memory/CPU limits, log config, restart policy, OOMKilled).',
        input_schema: {
          type: 'object',
          properties: { container: { type: 'string', description: 'Container name or ID' } },
          required: ['container'],
        },
      },
      {
        name: 'companion_docker_df',
        description: 'Get Docker disk usage summary (images, dangling images, build cache, layers).',
        input_schema: { type: 'object', properties: {} },
      },
      {
        name: 'companion_docker_container_sizes',
        description: 'List all containers sorted by writable layer size (SizeRw) to spot bloated containers.',
        input_schema: { type: 'object', properties: {} },
      },
      {
        name: 'companion_docker_logs',
        description: 'Fetch recent stdout/stderr logs from a container via Docker socket.',
        input_schema: {
          type: 'object',
          properties: {
            container: { type: 'string' },
            tail: { type: 'number', minimum: 10, maximum: 500 },
          },
          required: ['container'],
        },
      },
    );
  }

  if (caps.templates) {
    tools.push(
      {
        name: 'companion_list_templates',
        description: 'List Unraid Docker XML templates in /boot/config/plugins/dockerMan/templates-user.',
        input_schema: { type: 'object', properties: {} },
      },
      {
        name: 'companion_read_template',
        description: 'Read an Unraid Docker XML template file (e.g. "plex" or "my-plex.xml").',
        input_schema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
        },
      },
    );
  }

  if (caps.shares) {
    tools.push({
      name: 'companion_read_share_cfg',
      description: 'List share .cfg files or read a specific share config in /boot/config/shares.',
      input_schema: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Optional share name; omit to list all' } },
      },
    });
  }

  if (caps.boot_config || caps.cache || caps.appdata || (caps.extra_dirs && caps.extra_dirs.length > 0)) {
    tools.push(
      {
        name: 'companion_disk_usage',
        description: 'Measure disk usage of subdirectories inside mounted Unraid paths (e.g. /mnt/cache, /mnt/user/appdata).',
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            max_depth: { type: 'number', minimum: 0, maximum: 3 },
          },
          required: ['path'],
        },
      },
      {
        name: 'companion_list_dir',
        description: 'List files and subdirectories inside a mounted Unraid path.',
        input_schema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
      {
        name: 'companion_read_file',
        description: 'Read a text/config file inside a mounted Unraid path (up to 64KB).',
        input_schema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
    );
  }

  if (caps.host_shell) {
    tools.push(
      {
        name: 'companion_host_cron_list',
        description: 'Read Unraid host cron schedules (/etc/cron.d, root crontab, and plugin .cron files).',
        input_schema: { type: 'object', properties: {} },
      },
      {
        name: 'companion_host_mover_config',
        description: 'Read Unraid Mover config (share.cfg, ca.mover.tuning.cfg) and active mover processes.',
        input_schema: { type: 'object', properties: {} },
      },
      {
        name: 'companion_host_zfs_info',
        description: 'Read ZFS pool status and dataset mountpoints/usage on the Unraid host.',
        input_schema: { type: 'object', properties: {} },
      },
      {
        name: 'companion_host_open_files',
        description: 'List processes holding open file handles on an Unraid /mnt/... path (via lsof/fuser).',
        input_schema: {
          type: 'object',
          properties: { path: { type: 'string', description: 'Unraid /mnt/... path' } },
          required: ['path'],
        },
      },
    );
  }

  return tools;
}

export const SUBMIT_FIX_PLAN_TOOL: ClaudeToolDef = {
  name: 'submit_fix_plan',
  description: 'Submit the final concrete, reviewable remediation plan once you have inspected the relevant system state.',
  input_schema: {
    type: 'object',
    properties: {
      plan_summary: {
        type: 'string',
        description: '2-3 sentence summary of what inspection found and what this plan will do.',
      },
      manual_fallback: {
        type: 'string',
        description: 'Optional manual steps if any part cannot be automated by the available capabilities.',
      },
      steps: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            action_type: {
              type: 'string',
              enum: Object.keys(WRITE_ACTION_CATALOG),
            },
            params: {
              type: 'object',
              description: 'Exact parameters for the chosen action_type.',
            },
            title: { type: 'string', description: 'Short imperative title (e.g. "Patch Plex XML memory limit")' },
            rationale: { type: 'string', description: 'Why this step fixes the issue.' },
            impact: { type: 'string', description: 'Concrete blast radius / downtime / side effects.' },
            risk: { type: 'string', enum: ['low', 'medium', 'high'] },
            reversible: { type: 'boolean' },
            rollback_hint: { type: 'string' },
          },
          required: ['action_type', 'params', 'title', 'rationale', 'impact', 'risk', 'reversible'],
        },
      },
    },
    required: ['plan_summary', 'steps'],
  },
};

export const READ_TOOL_TO_COMPANION_ACTION: Record<string, string> = {
  companion_docker_inspect: 'docker.inspect',
  companion_docker_df: 'docker.df',
  companion_docker_container_sizes: 'docker.container_sizes',
  companion_docker_logs: 'docker.logs',
  companion_list_templates: 'unraid.list_templates',
  companion_read_template: 'unraid.read_template',
  companion_read_share_cfg: 'unraid.read_share_cfg',
  companion_disk_usage: 'fs.disk_usage',
  companion_list_dir: 'fs.list_dir',
  companion_read_file: 'fs.read_file',
  companion_host_cron_list: 'host.cron_list',
  companion_host_mover_config: 'host.mover_config',
  companion_host_zfs_info: 'host.zfs_info',
  companion_host_open_files: 'host.open_files',
};
