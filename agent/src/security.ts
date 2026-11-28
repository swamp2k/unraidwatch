import fs from 'node:fs';
import path from 'node:path';
import type { AgentConfig } from './config.js';

export type RootId = 'templates' | 'shares' | 'boot_config' | 'cache' | 'appdata' | 'extra';

export interface RootMapping {
  id: RootId;
  hostPrefix: string;
  containerDir: string;
  realDir: string;
  cleanable: boolean;
}

export interface SafePathResult {
  realPath: string;
  logicalPath: string;
  root: RootMapping;
}

export function discoverRoots(cfg: Pick<AgentConfig, 'templatesDir' | 'sharesDir' | 'bootConfigDir' | 'cacheDir' | 'appdataDir' | 'extraAllowedDirs'>): RootMapping[] {
  const candidates: Array<{ id: RootId; hostPrefix: string; containerDir: string; cleanable: boolean }> = [
    { id: 'templates',   hostPrefix: '/boot/config/plugins/dockerMan/templates-user', containerDir: cfg.templatesDir,  cleanable: false },
    { id: 'shares',      hostPrefix: '/boot/config/shares',                           containerDir: cfg.sharesDir,     cleanable: false },
    { id: 'boot_config', hostPrefix: '/boot/config',                                  containerDir: cfg.bootConfigDir, cleanable: false },
    { id: 'cache',       hostPrefix: '/mnt/cache',                                    containerDir: cfg.cacheDir,      cleanable: true },
    { id: 'appdata',     hostPrefix: '/mnt/user/appdata',                             containerDir: cfg.appdataDir,    cleanable: true },
  ];

  for (const extra of cfg.extraAllowedDirs) {
    candidates.push({ id: 'extra', hostPrefix: extra, containerDir: extra, cleanable: false });
  }

  const roots: RootMapping[] = [];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c.containerDir) && fs.statSync(c.containerDir).isDirectory()) {
        roots.push({
          ...c,
          realDir: fs.realpathSync(c.containerDir),
        });
      }
    } catch {
      // Directory not mounted or inaccessible
    }
  }

  const bootRoot = roots.find(r => r.id === 'boot_config');
  if (bootRoot) {
    if (!roots.some(r => r.id === 'templates')) {
      const sub = path.join(bootRoot.realDir, 'plugins', 'dockerMan', 'templates-user');
      if (fs.existsSync(sub) && fs.statSync(sub).isDirectory()) {
        roots.push({
          id: 'templates',
          hostPrefix: '/boot/config/plugins/dockerMan/templates-user',
          containerDir: sub,
          realDir: fs.realpathSync(sub),
          cleanable: false,
        });
      }
    }
    if (!roots.some(r => r.id === 'shares')) {
      const sub = path.join(bootRoot.realDir, 'shares');
      if (fs.existsSync(sub) && fs.statSync(sub).isDirectory()) {
        roots.push({
          id: 'shares',
          hostPrefix: '/boot/config/shares',
          containerDir: sub,
          realDir: fs.realpathSync(sub),
          cleanable: false,
        });
      }
    }
  }

  roots.sort((a, b) => b.hostPrefix.length - a.hostPrefix.length);
  return roots;
}

function isWithin(candidate: string, base: string): boolean {
  const rel = path.relative(base, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveNonExistent(target: string): string {
  const missing: string[] = [];
  let cur = target;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    missing.unshift(path.basename(cur));
    cur = parent;
  }
  const realBase = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
  return path.join(realBase, ...missing);
}

/**
 * Translates an Unraid host path (e.g. /mnt/cache/plex/cache) or container path
 * into a verified real path strictly inside one of the mounted allowed roots.
 */
export function resolveSafePath(
  inputPath: string,
  roots: RootMapping[],
  opts: { mustExist?: boolean; forbidRootSelf?: boolean; cleanableOnly?: boolean } = {},
): SafePathResult {
  const raw = inputPath.trim();
  if (!raw || raw.includes('\0')) {
    throw new Error('Invalid path.');
  }

  // Normalize POSIX-style slashes
  const normalized = path.posix.normalize(raw.replace(/\\/g, '/'));

  for (const root of roots) {
    if (opts.cleanableOnly && !root.cleanable) continue;

    let candidate: string | null = null;
    const hostNorm = path.posix.normalize(root.hostPrefix.replace(/\\/g, '/'));
    const contNorm = path.posix.normalize(root.containerDir.replace(/\\/g, '/'));

    if (normalized === hostNorm || normalized.startsWith(hostNorm + '/')) {
      const rel = normalized.slice(hostNorm.length).replace(/^\/+/, '');
      candidate = path.resolve(root.realDir, rel);
    } else if (normalized === contNorm || normalized.startsWith(contNorm + '/')) {
      const rel = normalized.slice(contNorm.length).replace(/^\/+/, '');
      candidate = path.resolve(root.realDir, rel);
    }

    if (!candidate) continue;

    if (opts.mustExist && !fs.existsSync(candidate)) {
      throw new Error(`Path does not exist: ${raw}`);
    }

    const realPath = fs.existsSync(candidate) ? fs.realpathSync(candidate) : resolveNonExistent(candidate);

    if (!isWithin(realPath, root.realDir)) {
      throw new Error(`Path escapes allowed root (${root.id}): ${raw}`);
    }

    if (opts.forbidRootSelf && realPath === root.realDir) {
      throw new Error(`Refusing to operate directly on root directory: ${root.hostPrefix}`);
    }

    const relFromRoot = path.relative(root.realDir, realPath).replace(/\\/g, '/');
    const logicalPath = relFromRoot ? `${root.hostPrefix}/${relFromRoot}` : root.hostPrefix;

    if (
      logicalPath.startsWith('/boot/config/') &&
      (/(^|\/)(shadow|passwd|smbpasswd|ssh|ssl|wireguard)(\/|$)/i.test(logicalPath.slice('/boot/config/'.length)) ||
        /\.key$/i.test(logicalPath))
    ) {
      throw new Error(`Access to sensitive /boot/config file is blocked: ${logicalPath}`);
    }

    return { realPath, logicalPath, root };
  }

  throw new Error(`Path is outside mounted allowed directories: ${raw}`);
}

const SHELL_DENY_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\b(mkfs|mke2fs|wipefs|fdisk|parted|gdisk|sgdisk)\b/i, reason: 'disk formatting/partitioning tools are blocked' },
  { pattern: /\bdd\b[^;|&]*\bof=\/dev\//i, reason: 'raw block device writes with dd are blocked' },
  { pattern: />\s*\/dev\/(sd|nvme|hd|md|vd|loop)/i, reason: 'redirection to block devices is blocked' },
  { pattern: /\b(shutdown|reboot|poweroff|halt)\b/i, reason: 'system power commands are blocked' },
  { pattern: /\binit\s+[06]\b/i, reason: 'runlevel 0/6 commands are blocked' },
  { pattern: /:\(\)\s*\{\s*:\|:&\s*\};:/, reason: 'fork bombs are blocked' },
  { pattern: /\b(curl|wget)\b[^|]*\|\s*(sh|bash|zsh)\b/i, reason: 'piping remote scripts to shell is blocked' },
  { pattern: /\brm\b[^;|&]*\s-(\w*r\w*f|\w*f\w*r|\w*r)\b[^;|&]*\s+(\/(\s|$|\*)|\/boot(\/|\s|$|\*)|\/mnt(\/|\s|$|\*)|\/mnt\/user(\/|\s|$|\*)|\/mnt\/disk\d+(\/|\s|$|\*)|\/etc(\/|\s|$|\*)|\/usr(\/|\s|$|\*)|\/var(\/|\s|$|\*))/i, reason: 'recursive rm on top-level system/array paths is blocked' },
];

export function validateShellCommand(cmd: string): void {
  const trimmed = cmd.trim();
  if (!trimmed) throw new Error('Command cannot be empty.');
  if (trimmed.length > 4000) throw new Error('Command exceeds maximum length (4000 chars).');
  if (trimmed.includes('\0')) throw new Error('Command contains invalid null byte.');

  for (const { pattern, reason } of SHELL_DENY_PATTERNS) {
    if (pattern.test(trimmed)) {
      throw new Error(`Command blocked by safety policy: ${reason}.`);
    }
  }
}
