import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveSafePath, type RootMapping } from './security.js';

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export interface Replacement {
  find: string;
  replace: string;
}

function applyReplacements(content: string, replacements: Replacement[]): string {
  let next = content;
  for (const r of replacements) {
    if (!r.find) throw new Error('Replacement "find" string cannot be empty.');
    const first = next.indexOf(r.find);
    if (first === -1) {
      throw new Error(`Target snippet not found in file: ${r.find.slice(0, 80)}`);
    }
    if (next.indexOf(r.find, first + r.find.length) !== -1) {
      throw new Error(`Target snippet matched multiple times; provide more context: ${r.find.slice(0, 80)}`);
    }
    next = next.slice(0, first) + r.replace + next.slice(first + r.find.length);
  }
  return next;
}

async function atomicWrite(targetRealPath: string, content: string): Promise<void> {
  const tmp = `${targetRealPath}.uw_tmp_${Date.now()}`;
  await fs.writeFile(tmp, content, 'utf8');
  await fs.rename(tmp, targetRealPath);
}

export async function listTemplates(roots: RootMapping[]) {
  const root = roots.find(r => r.id === 'templates');
  if (!root) throw new Error('Templates directory is not mounted.');
  const entries = await fs.readdir(root.realDir, { withFileTypes: true });
  return entries
    .filter(e => e.isFile() && e.name.endsWith('.xml'))
    .map(e => ({
      filename: e.name,
      name: e.name.replace(/^my-/, '').replace(/\.xml$/, ''),
      path: `${root.hostPrefix}/${e.name}`,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function resolveTemplateInput(name: string, roots: RootMapping[]) {
  const root = roots.find(r => r.id === 'templates');
  if (!root) throw new Error('Templates directory is not mounted.');
  const clean = name.trim();
  const file = clean.endsWith('.xml') ? clean : `my-${clean}.xml`;
  return resolveSafePath(`${root.hostPrefix}/${path.posix.basename(file)}`, roots, { mustExist: true });
}

export async function readTemplate(name: string, roots: RootMapping[]) {
  const { realPath, logicalPath } = resolveTemplateInput(name, roots);
  const content = await fs.readFile(realPath, 'utf8');
  return { path: logicalPath, sha256: sha256(content), content };
}

export async function readShareCfg(name: string | undefined, roots: RootMapping[]) {
  const root = roots.find(r => r.id === 'shares');
  if (!root) throw new Error('Shares config directory is not mounted.');
  if (!name) {
    const entries = await fs.readdir(root.realDir, { withFileTypes: true });
    return {
      files: entries.filter(e => e.isFile() && e.name.endsWith('.cfg')).map(e => e.name).sort(),
    };
  }
  const file = name.endsWith('.cfg') ? name : `${name}.cfg`;
  const { realPath, logicalPath } = resolveSafePath(`${root.hostPrefix}/${path.posix.basename(file)}`, roots, { mustExist: true });
  const content = await fs.readFile(realPath, 'utf8');
  return { path: logicalPath, sha256: sha256(content), content };
}

export async function listDir(dirPath: string, roots: RootMapping[]) {
  const { realPath, logicalPath } = resolveSafePath(dirPath, roots, { mustExist: true });
  const entries = await fs.readdir(realPath, { withFileTypes: true });
  const items = await Promise.all(
    entries.slice(0, 200).map(async (e) => {
      let sizeBytes = 0;
      if (e.isFile()) {
        try { sizeBytes = (await fs.stat(path.join(realPath, e.name))).size; } catch { /* ignore */ }
      }
      return {
        name: e.name,
        type: e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other',
        size_mb: Math.round((sizeBytes / 1024 / 1024) * 100) / 100,
      };
    }),
  );
  return { path: logicalPath, total_entries: entries.length, entries: items };
}

async function dirSize(dir: string, depth: number, state: { visited: number }): Promise<number> {
  if (state.visited > 8000) return 0;
  let total = 0;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (state.visited++ > 8000) break;
    const full = path.join(dir, e.name);
    try {
      if (e.isFile()) {
        total += (await fs.stat(full)).size;
      } else if (e.isDirectory() && depth > 0) {
        total += await dirSize(full, depth - 1, state);
      }
    } catch {
      // Skip unreadable entries
    }
  }
  return total;
}

export async function diskUsage(dirPath: string, roots: RootMapping[], maxDepth = 2) {
  const { realPath, logicalPath } = resolveSafePath(dirPath, roots, { mustExist: true });
  const entries = await fs.readdir(realPath, { withFileTypes: true });
  const state = { visited: 0 };
  const results: Array<{ name: string; path: string; type: string; size_mb: number }> = [];

  for (const e of entries.slice(0, 100)) {
    const full = path.join(realPath, e.name);
    let bytes = 0;
    try {
      if (e.isFile()) bytes = (await fs.stat(full)).size;
      else if (e.isDirectory()) bytes = await dirSize(full, Math.min(3, Math.max(0, maxDepth)), state);
    } catch { /* ignore */ }
    results.push({
      name: e.name,
      path: `${logicalPath}/${e.name}`,
      type: e.isDirectory() ? 'dir' : 'file',
      size_mb: Math.round((bytes / 1024 / 1024) * 10) / 10,
    });
  }

  results.sort((a, b) => b.size_mb - a.size_mb);
  return { path: logicalPath, entries: results.slice(0, 30), truncated: state.visited > 8000 };
}

export async function readFile(filePath: string, roots: RootMapping[]) {
  const { realPath, logicalPath } = resolveSafePath(filePath, roots, { mustExist: true });
  const stat = await fs.stat(realPath);
  if (!stat.isFile()) throw new Error(`Not a file: ${logicalPath}`);
  const raw = await fs.readFile(realPath, 'utf8');
  return {
    path: logicalPath,
    sha256: sha256(raw),
    size_bytes: stat.size,
    truncated: raw.length > 65_536,
    content: raw.slice(0, 65_536),
  };
}

export async function patchTemplate(
  params: { name: string; replacements: Replacement[]; expected_sha256?: string },
  roots: RootMapping[],
) {
  const { realPath, logicalPath } = resolveTemplateInput(params.name, roots);
  const current = await fs.readFile(realPath, 'utf8');
  if (params.expected_sha256 && sha256(current) !== params.expected_sha256) {
    throw new Error('Template file changed since inspection (SHA-256 mismatch). Re-inspect before applying.');
  }

  const next = applyReplacements(current, params.replacements);
  if (!next.includes('<Container') || !next.includes('</Container>')) {
    throw new Error('Resulting template is missing <Container>...</Container> tags; aborting.');
  }

  const backupReal = `${realPath}.bak.${Date.now()}`;
  const backupLogical = `${logicalPath}.bak.${path.basename(backupReal).split('.bak.')[1]}`;
  await fs.writeFile(backupReal, current, 'utf8');
  await atomicWrite(realPath, next);

  return {
    path: logicalPath,
    backup_path: backupLogical,
    new_sha256: sha256(next),
    bytes_written: Buffer.byteLength(next, 'utf8'),
  };
}

export async function editFile(
  params: { path: string; replacements: Replacement[]; expected_sha256?: string },
  roots: RootMapping[],
) {
  const { realPath, logicalPath } = resolveSafePath(params.path, roots, { mustExist: true, forbidRootSelf: true });
  const current = await fs.readFile(realPath, 'utf8');
  if (params.expected_sha256 && sha256(current) !== params.expected_sha256) {
    throw new Error('File changed since inspection (SHA-256 mismatch). Re-inspect before applying.');
  }

  const next = applyReplacements(current, params.replacements);
  const ts = Date.now();
  const backupReal = `${realPath}.bak.${ts}`;
  const backupLogical = `${logicalPath}.bak.${ts}`;
  await fs.writeFile(backupReal, current, 'utf8');
  await atomicWrite(realPath, next);

  return {
    path: logicalPath,
    backup_path: backupLogical,
    new_sha256: sha256(next),
    bytes_written: Buffer.byteLength(next, 'utf8'),
  };
}

async function countAndRemove(target: string): Promise<{ files: number; bytes: number }> {
  const stat = await fs.lstat(target);
  if (!stat.isDirectory()) {
    await fs.rm(target, { force: true });
    return { files: 1, bytes: stat.size };
  }
  let files = 0;
  let bytes = 0;
  const entries = await fs.readdir(target, { withFileTypes: true });
  for (const e of entries) {
    const res = await countAndRemove(path.join(target, e.name));
    files += res.files;
    bytes += res.bytes;
  }
  await fs.rmdir(target);
  return { files, bytes };
}

export async function cleanPath(
  params: { path: string; only_contents?: boolean },
  roots: RootMapping[],
) {
  const { realPath, logicalPath } = resolveSafePath(params.path, roots, {
    mustExist: true,
    forbidRootSelf: true,
    cleanableOnly: true,
  });

  const stat = await fs.lstat(realPath);
  let files = 0;
  let bytes = 0;

  if (stat.isDirectory() && params.only_contents) {
    const entries = await fs.readdir(realPath);
    for (const name of entries) {
      const res = await countAndRemove(path.join(realPath, name));
      files += res.files;
      bytes += res.bytes;
    }
  } else {
    const res = await countAndRemove(realPath);
    files = res.files;
    bytes = res.bytes;
  }

  return {
    path: logicalPath,
    files_removed: files,
    bytes_freed: bytes,
    mb_freed: Math.round((bytes / 1024 / 1024) * 100) / 100,
  };
}

export async function restoreBackup(
  params: { backup_path: string; target_path: string },
  roots: RootMapping[],
) {
  const backup = resolveSafePath(params.backup_path, roots, { mustExist: true, forbidRootSelf: true });
  const target = resolveSafePath(params.target_path, roots, { mustExist: false, forbidRootSelf: true });

  const expectedPrefix = `${target.realPath}.bak.`;
  if (!backup.realPath.startsWith(expectedPrefix) || !/^\d+$/.test(backup.realPath.slice(expectedPrefix.length))) {
    throw new Error('Backup path does not match target_path.bak.<timestamp>.');
  }

  const content = await fs.readFile(backup.realPath, 'utf8');
  await atomicWrite(target.realPath, content);
  return { restored_path: target.logicalPath, from_backup: backup.logicalPath };
}
