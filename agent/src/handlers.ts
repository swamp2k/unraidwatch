import type { AgentConfig } from './config.js';
import type { RootMapping } from './security.js';
import * as docker from './docker.js';
import * as unraid from './unraid.js';
import * as hostInspect from './hostInspect.js';
import { runReviewedShell } from './shell.js';

export interface AgentJob {
  id: string;
  kind: 'read' | 'write';
  action_type: string;
  params: Record<string, unknown>;
}

const READ_ACTIONS = new Set([
  'docker.inspect',
  'docker.df',
  'docker.container_sizes',
  'docker.logs',
  'unraid.list_templates',
  'unraid.read_template',
  'unraid.read_share_cfg',
  'fs.list_dir',
  'fs.disk_usage',
  'fs.read_file',
  'host.cron_list',
  'host.mover_config',
  'host.zfs_info',
  'host.open_files',
]);

export async function executeJob(
  job: AgentJob,
  cfg: AgentConfig,
  roots: RootMapping[],
  hostShellAvailable = false,
): Promise<unknown> {
  const p = job.params ?? {};

  if (job.kind === 'read' && !READ_ACTIONS.has(job.action_type)) {
    throw new Error(`Security violation: read job cannot execute "${job.action_type}".`);
  }

  switch (job.action_type) {
    // ── Read actions ──────────────────────────────────────────────────────────
    case 'docker.inspect':
      return docker.dockerInspect(cfg.dockerSocket, String(p.container ?? ''));
    case 'docker.df':
      return docker.dockerDf(cfg.dockerSocket);
    case 'docker.container_sizes':
      return docker.dockerContainerSizes(cfg.dockerSocket);
    case 'docker.logs':
      return {
        container: String(p.container ?? ''),
        logs: await docker.dockerLogs(cfg.dockerSocket, String(p.container ?? ''), Number(p.tail ?? 250)),
      };
    case 'unraid.list_templates':
      return unraid.listTemplates(roots);
    case 'unraid.read_template':
      return unraid.readTemplate(String(p.name ?? ''), roots);
    case 'unraid.read_share_cfg':
      return unraid.readShareCfg(p.name ? String(p.name) : undefined, roots);
    case 'fs.list_dir':
      return unraid.listDir(String(p.path ?? ''), roots);
    case 'fs.disk_usage':
      return unraid.diskUsage(String(p.path ?? ''), roots, p.max_depth !== undefined ? Number(p.max_depth) : 2);
    case 'fs.read_file':
      return unraid.readFile(String(p.path ?? ''), roots);
    case 'host.cron_list':
      if (!hostShellAvailable) throw new Error('Host inspection requires host_shell (privileged + --pid=host).');
      return hostInspect.hostCronList();
    case 'host.mover_config':
      if (!hostShellAvailable) throw new Error('Host inspection requires host_shell (privileged + --pid=host).');
      return hostInspect.hostMoverConfig();
    case 'host.zfs_info':
      if (!hostShellAvailable) throw new Error('Host inspection requires host_shell (privileged + --pid=host).');
      return hostInspect.hostZfsInfo();
    case 'host.open_files':
      if (!hostShellAvailable) throw new Error('Host inspection requires host_shell (privileged + --pid=host).');
      return hostInspect.hostOpenFiles(String(p.path ?? ''));

    // ── Write actions (require job.kind === 'write') ──────────────────────────
    case 'docker.prune': {
      if (job.kind !== 'write') throw new Error('Write job required.');
      const targets = Array.isArray(p.targets) ? p.targets.map(String) : ['images', 'build_cache'];
      return docker.dockerPrune(
        cfg.dockerSocket,
        targets.filter((t): t is 'images' | 'build_cache' | 'containers' =>
          t === 'images' || t === 'build_cache' || t === 'containers',
        ),
      );
    }
    case 'docker.recreate_container':
      if (job.kind !== 'write') throw new Error('Write job required.');
      return docker.dockerRecreateContainer(
        cfg.dockerSocket,
        String(p.container ?? ''),
        (p.overrides ?? {}) as docker.RecreateOverrides,
      );
    case 'unraid.patch_template':
      if (job.kind !== 'write') throw new Error('Write job required.');
      return unraid.patchTemplate(
        {
          name: String(p.name ?? ''),
          replacements: (p.replacements ?? []) as unraid.Replacement[],
          expected_sha256: p.expected_sha256 ? String(p.expected_sha256) : undefined,
        },
        roots,
      );
    case 'fs.edit_file':
      if (job.kind !== 'write') throw new Error('Write job required.');
      return unraid.editFile(
        {
          path: String(p.path ?? ''),
          replacements: (p.replacements ?? []) as unraid.Replacement[],
          expected_sha256: p.expected_sha256 ? String(p.expected_sha256) : undefined,
        },
        roots,
      );
    case 'fs.clean_path':
      if (job.kind !== 'write') throw new Error('Write job required.');
      return unraid.cleanPath(
        {
          path: String(p.path ?? ''),
          only_contents: p.only_contents !== undefined ? Boolean(p.only_contents) : true,
        },
        roots,
      );
    case 'fs.restore_backup':
      if (job.kind !== 'write') throw new Error('Write job required.');
      return unraid.restoreBackup(
        {
          backup_path: String(p.backup_path ?? ''),
          target_path: String(p.target_path ?? ''),
        },
        roots,
      );
    case 'shell.run':
      if (job.kind !== 'write') throw new Error('Write job required.');
      return runReviewedShell(cfg, roots, {
        command: String(p.command ?? ''),
        cwd: p.cwd ? String(p.cwd) : undefined,
      }, hostShellAvailable);

    default:
      throw new Error(`Unknown action_type: ${job.action_type}`);
  }
}
