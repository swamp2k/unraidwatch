import { spawn } from 'node:child_process';
import type { AgentConfig } from './config.js';
import { resolveSafePath, validateShellCommand, type RootMapping } from './security.js';

export async function probeHostShell(): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    try {
      const child = spawn(
        'nsenter',
        ['--target', '1', '--mount', '--uts', '--ipc', '--net', '--pid', '--', '/bin/sh', '-c', 'true'],
        { stdio: 'ignore' },
      );
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(false);
      }, 3000);
      child.on('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    } catch {
      resolve(false);
    }
  });
}

export async function runReviewedShell(
  cfg: AgentConfig,
  roots: RootMapping[],
  params: { command: string; cwd?: string },
  hostShellAvailable = false,
) {
  if (!cfg.allowReviewedShell) {
    throw new Error('Reviewed shell execution is disabled on this companion agent (ALLOW_REVIEWED_SHELL=false).');
  }

  validateShellCommand(params.command);

  let cmd = 'sh';
  let args: string[];
  let cwdReal: string | undefined;
  let executionMode: 'host_nsenter' | 'container' = 'container';

  if (hostShellAvailable) {
    executionMode = 'host_nsenter';
    let effectiveCmd = params.command;
    if (params.cwd) {
      if (/[\0\n\r]/.test(params.cwd)) {
        throw new Error('Invalid cwd.');
      }
      const escapedCwd = params.cwd.replace(/'/g, "'\\''");
      effectiveCmd = `cd -- '${escapedCwd}' && ${params.command}`;
    }
    cmd = 'nsenter';
    args = ['--target', '1', '--mount', '--uts', '--ipc', '--net', '--pid', '--', '/bin/bash', '-l', '-c', effectiveCmd];
  } else {
    if (params.cwd) {
      cwdReal = resolveSafePath(params.cwd, roots, { mustExist: true }).realPath;
    }
    cmd = '/bin/sh';
    args = ['-c', params.command];
  }

  return await new Promise<{
    exit_code: number | null;
    stdout: string;
    stderr: string;
    timed_out: boolean;
    execution_mode: 'host_nsenter' | 'container';
  }>((resolve, reject) => {
    const child = spawn(cmd, args, {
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
      resolve({ exit_code: code, stdout, stderr, timed_out: timedOut, execution_mode: executionMode });
    });
  });
}
