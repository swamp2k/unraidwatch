export interface AgentConfig {
  unraidwatchUrl: string;
  agentToken: string;
  dockerSocket: string;
  templatesDir: string;
  sharesDir: string;
  bootConfigDir: string;
  cacheDir: string;
  appdataDir: string;
  extraAllowedDirs: string[];
  allowReviewedShell: boolean;
  shellTimeoutMs: number;
  pollIdleMs: number;
  pollActiveMs: number;
  heartbeatMs: number;
  agentVersion: string;
}

export function loadConfig(): AgentConfig {
  const unraidwatchUrl = (process.env.UNRAIDWATCH_URL ?? '').trim().replace(/\/+$/, '');
  const agentToken = (process.env.AGENT_TOKEN ?? '').trim();

  if (!unraidwatchUrl) {
    throw new Error('UNRAIDWATCH_URL environment variable is required.');
  }
  if (!agentToken || !agentToken.startsWith('uwag_')) {
    throw new Error('AGENT_TOKEN environment variable is required and must start with "uwag_".');
  }

  const allowShellRaw = (process.env.ALLOW_REVIEWED_SHELL ?? 'false').trim().toLowerCase();
  const extraRaw = (process.env.EXTRA_ALLOWED_DIRS ?? '').trim();

  return {
    unraidwatchUrl,
    agentToken,
    dockerSocket: process.env.DOCKER_SOCKET?.trim() || '/var/run/docker.sock',
    templatesDir: process.env.TEMPLATES_DIR?.trim() || '/host/templates',
    sharesDir: process.env.SHARES_DIR?.trim() || '/host/shares',
    bootConfigDir: process.env.BOOT_CONFIG_DIR?.trim() || '/host/boot-config',
    cacheDir: process.env.CACHE_DIR?.trim() || '/host/cache',
    appdataDir: process.env.APPDATA_DIR?.trim() || '/host/appdata',
    extraAllowedDirs: extraRaw ? extraRaw.split(',').map(s => s.trim()).filter(Boolean) : [],
    allowReviewedShell: allowShellRaw === 'true' || allowShellRaw === '1',
    shellTimeoutMs: parseInt(process.env.SHELL_TIMEOUT_MS ?? '120000', 10) || 120_000,
    pollIdleMs: parseInt(process.env.POLL_IDLE_MS ?? '5000', 10) || 5000,
    pollActiveMs: parseInt(process.env.POLL_ACTIVE_MS ?? '750', 10) || 750,
    heartbeatMs: parseInt(process.env.HEARTBEAT_MS ?? '30000', 10) || 30_000,
    agentVersion: '0.1.0',
  };
}
