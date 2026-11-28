import { spawn } from 'node:child_process';

export function validateHostMountPath(input: string): string {
  const trimmed = input.trim();
  if (!/^\/mnt\/[A-Za-z0-9_.\-/]+$/.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`Invalid Unraid mount path: ${input}. Must start with /mnt/ and contain no "..".`);
  }
  return trimmed;
}

async function runHostRead(command: string, timeoutMs = 15_000): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(
      'nsenter',
      ['--target', '1', '--mount', '--uts', '--ipc', '--net', '--pid', '--', '/bin/bash', '-c', command],
      {
        env: { ...process.env, AGENT_TOKEN: '***REDACTED***' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const MAX_CAP = 16_384;
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve((out + '\n[truncated: timed out]').trim());
    }, timeoutMs);

    const append = (chunk: Buffer) => {
      if (out.length < MAX_CAP) {
        out += chunk.toString('utf8').slice(0, MAX_CAP - out.length);
      }
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(out.trim() || '(no output)');
    });
  });
}

export async function hostCronList(): Promise<{ output: string }> {
  const script = [
    'echo "=== /etc/cron.d ==="',
    'ls -la /etc/cron.d 2>/dev/null || true',
    'for f in /etc/cron.d/*; do [ -f "$f" ] && echo "--- $f ---" && cat "$f"; done 2>/dev/null || true',
    'echo "=== /var/spool/cron/crontabs/root ==="',
    'cat /var/spool/cron/crontabs/root 2>/dev/null || echo "(none)"',
    'echo "=== /boot/config/plugins/*/*.cron ==="',
    'for f in /boot/config/plugins/*/*.cron; do [ -f "$f" ] && echo "--- $f ---" && cat "$f"; done 2>/dev/null || true',
  ].join('\n');
  return { output: await runHostRead(script) };
}

export async function hostMoverConfig(): Promise<{ output: string }> {
  const script = [
    'echo "=== /boot/config/share.cfg ==="',
    'cat /boot/config/share.cfg 2>/dev/null || echo "(not found)"',
    'echo "=== /boot/config/plugins/ca.mover.tuning/ca.mover.tuning.cfg ==="',
    'cat /boot/config/plugins/ca.mover.tuning/ca.mover.tuning.cfg 2>/dev/null || echo "(not installed)"',
    'echo "=== mover.pid & processes ==="',
    'cat /var/run/mover.pid 2>/dev/null || echo "no mover.pid"',
    'ps aux | grep -i "[m]over" || echo "no mover process running"',
  ].join('\n');
  return { output: await runHostRead(script) };
}

export async function hostZfsInfo(): Promise<{ output: string }> {
  const script = [
    'if ! command -v zfs >/dev/null 2>&1; then echo "ZFS not installed"; exit 0; fi',
    'echo "=== zpool status -x ==="',
    'zpool status -x 2>&1 || true',
    'echo "=== zfs list ==="',
    'zfs list -o name,used,avail,refer,mountpoint,mounted 2>&1 || true',
  ].join('\n');
  return { output: await runHostRead(script) };
}

export async function hostOpenFiles(targetPath: string): Promise<{ path: string; output: string }> {
  const safePath = validateHostMountPath(targetPath);
  const script = [
    `OUT=$(lsof +f -- '${safePath}' 2>/dev/null | head -n 80)`,
    'if [ -n "$OUT" ]; then echo "$OUT"; else fuser -vm \'' + safePath + '\' 2>&1 | head -n 60 || echo "(no open handles found)"; fi',
  ].join('\n');
  return { path: safePath, output: await runHostRead(script) };
}
