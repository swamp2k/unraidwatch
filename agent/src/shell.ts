import { spawn } from 'node:child_process';
import type { AgentConfig } from './config.js';
import { resolveSafePath, validateShellCommand, type RootMapping } from './security.js';

export async function runReviewedShell(
  cfg: AgentConfig,
  roots: RootMapping[],
  params: { command: string; cwd?: string },
) {
  if (!cfg.allowReviewedShell) {
    throw new Error('Reviewed shell execution is disabled on this companion agent (ALLOW_REVIEWED_SHELL=false).');
  }

  validateShellCommand(params.command);

  let cwdReal: string | undefined;
  if (params.cwd) {
    cwdReal = resolveSafePath(params.cwd, roots, { mustExist: true }).realPath;
  }

  return await new Promise<{ exit_code: number | null; stdout: string; stderr: string; timed_out: boolean }>((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', params.command], {
      cwd: cwdReal,
      env: { ...process.env, AGENT_TOKEN: '***REDACTED***' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const MAX_CAP = 65_536;
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, cfg.shellTimeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_CAP) stdout += chunk.toString('utf8').slice(0, MAX_CAP - stdout.length);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_CAP) stderr += chunk.toString('utf8').slice(0, MAX_CAP - stderr.length);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exit_code: code, stdout, stderr, timed_out: timedOut });
    });
  });
}
