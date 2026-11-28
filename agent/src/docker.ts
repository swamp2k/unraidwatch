import http from 'node:http';

interface DockerHttpResult {
  status: number;
  body: Buffer;
}

function dockerRequest(
  socketPath: string,
  method: string,
  reqPath: string,
  body?: unknown,
  timeoutMs = 30_000,
): Promise<DockerHttpResult> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        socketPath,
        path: reqPath,
        method,
        timeout: timeoutMs,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 500, body: Buffer.concat(chunks) });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Docker socket request timed out: ${method} ${reqPath}`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function dockerJson<T>(socketPath: string, method: string, reqPath: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
  const res = await dockerRequest(socketPath, method, reqPath, body, timeoutMs);
  const text = res.body.toString('utf8');
  if (res.status >= 400) {
    throw new Error(`Docker API ${method} ${reqPath} failed (${res.status}): ${text.slice(0, 400)}`);
  }
  return text ? (JSON.parse(text) as T) : ({} as T);
}

export async function pingDocker(socketPath: string): Promise<boolean> {
  try {
    const res = await dockerRequest(socketPath, 'GET', '/_ping', undefined, 3000);
    return res.status === 200;
  } catch {
    return false;
  }
}

const SENSITIVE_ENV_RE = /(PASS|SECRET|TOKEN|KEY|AUTH|COOKIE|PRIVATE)/i;

function redactEnvList(envList: string[] | undefined): string[] {
  return (envList ?? []).map((entry) => {
    const idx = entry.indexOf('=');
    if (idx === -1) return entry;
    const k = entry.slice(0, idx);
    if (SENSITIVE_ENV_RE.test(k)) return `${k}=***REDACTED***`;
    return entry;
  });
}

interface RawInspect {
  Id: string;
  Name: string;
  RestartCount: number;
  State: {
    Status: string;
    Running: boolean;
    OOMKilled: boolean;
    ExitCode: number;
    Error: string;
    StartedAt: string;
  };
  Config: {
    Image: string;
    Env?: string[];
    Labels?: Record<string, string>;
    Cmd?: string[];
    Entrypoint?: string[];
  };
  HostConfig: {
    Memory?: number;
    CpuShares?: number;
    Binds?: string[];
    Devices?: Array<{ PathOnHost: string; PathInContainer: string; CgroupPermissions: string }>;
    LogConfig?: { Type: string; Config?: Record<string, string> };
    RestartPolicy?: { Name: string; MaximumRetryCount?: number };
    NetworkMode?: string;
    PortBindings?: Record<string, unknown>;
    Privileged?: boolean;
  };
  Mounts?: Array<{ Type: string; Source: string; Destination: string; Mode: string; RW: boolean }>;
  NetworkSettings?: {
    Networks?: Record<string, unknown>;
  };
}

export async function dockerInspect(socketPath: string, container: string) {
  const raw = await dockerJson<RawInspect>(socketPath, 'GET', `/containers/${encodeURIComponent(container)}/json`);
  return {
    id: raw.Id,
    name: raw.Name.replace(/^\//, ''),
    image: raw.Config.Image,
    state: raw.State,
    restart_count: raw.RestartCount,
    memory_mb: raw.HostConfig.Memory ? Math.round(raw.HostConfig.Memory / 1024 / 1024) : 0,
    cpu_shares: raw.HostConfig.CpuShares ?? 0,
    log_config: raw.HostConfig.LogConfig ?? null,
    restart_policy: raw.HostConfig.RestartPolicy ?? null,
    network_mode: raw.HostConfig.NetworkMode ?? 'bridge',
    networks: Object.keys(raw.NetworkSettings?.Networks ?? {}),
    binds: raw.HostConfig.Binds ?? [],
    mounts: raw.Mounts ?? [],
    devices: raw.HostConfig.Devices ?? [],
    env: redactEnvList(raw.Config.Env),
    labels: raw.Config.Labels ?? {},
  };
}

export async function dockerDf(socketPath: string) {
  const raw = await dockerJson<{
    LayersSize?: number;
    Images?: Array<{ RepoTags?: string[]; Size?: number; SharedSize?: number; Containers?: number }>;
    Containers?: Array<{ Names?: string[]; SizeRw?: number; SizeRootFs?: number; State?: string }>;
    Volumes?: Array<{ Name: string; UsageData?: { Size: number; RefCount: number } }>;
    BuildCache?: Array<{ Size?: number; InUse?: boolean }>;
  }>(socketPath, 'GET', '/system/df', undefined, 30_000);

  const imagesTotal = (raw.Images ?? []).reduce((a, i) => a + (i.Size ?? 0), 0);
  const danglingImages = (raw.Images ?? []).filter(i => !i.RepoTags?.length || i.RepoTags[0] === '<none>:<none>');
  const buildCacheTotal = (raw.BuildCache ?? []).reduce((a, b) => a + (b.Size ?? 0), 0);
  const buildCacheUnused = (raw.BuildCache ?? []).filter(b => !b.InUse).reduce((a, b) => a + (b.Size ?? 0), 0);

  return {
    layers_size_mb: Math.round((raw.LayersSize ?? 0) / 1024 / 1024),
    images_count: raw.Images?.length ?? 0,
    images_total_mb: Math.round(imagesTotal / 1024 / 1024),
    dangling_images_count: danglingImages.length,
    dangling_images_mb: Math.round(danglingImages.reduce((a, i) => a + (i.Size ?? 0), 0) / 1024 / 1024),
    build_cache_total_mb: Math.round(buildCacheTotal / 1024 / 1024),
    build_cache_reclaimable_mb: Math.round(buildCacheUnused / 1024 / 1024),
    volumes_count: raw.Volumes?.length ?? 0,
  };
}

export async function dockerContainerSizes(socketPath: string) {
  const list = await dockerJson<Array<{
    Id: string;
    Names: string[];
    Image: string;
    State: string;
    SizeRw?: number;
    SizeRootFs?: number;
  }>>(socketPath, 'GET', '/containers/json?all=true&size=true', undefined, 30_000);

  return list
    .map(c => ({
      name: (c.Names[0] ?? c.Id).replace(/^\//, ''),
      image: c.Image,
      state: c.State,
      size_rw_mb: Math.round((c.SizeRw ?? 0) / 1024 / 1024),
      size_rootfs_mb: Math.round((c.SizeRootFs ?? 0) / 1024 / 1024),
    }))
    .sort((a, b) => b.size_rw_mb - a.size_rw_mb);
}

function stripDockerMultiplex(buf: Buffer): string {
  // Docker multiplexed stream frames: [type(1), 0,0,0, size(4 BE), payload...]
  if (buf.length >= 8 && (buf[0] === 1 || buf[0] === 2) && buf[1] === 0 && buf[2] === 0 && buf[3] === 0) {
    const out: string[] = [];
    let offset = 0;
    while (offset + 8 <= buf.length) {
      const size = buf.readUInt32BE(offset + 4);
      offset += 8;
      if (offset + size > buf.length) {
        out.push(buf.subarray(offset).toString('utf8'));
        break;
      }
      out.push(buf.subarray(offset, offset + size).toString('utf8'));
      offset += size;
    }
    return out.join('');
  }
  return buf.toString('utf8');
}

export async function dockerLogs(socketPath: string, container: string, tail = 250): Promise<string> {
  const safeTail = Math.min(1000, Math.max(10, tail));
  const res = await dockerRequest(
    socketPath,
    'GET',
    `/containers/${encodeURIComponent(container)}/logs?stdout=1&stderr=1&tail=${safeTail}`,
  );
  if (res.status >= 400) {
    throw new Error(`Docker logs failed (${res.status}): ${res.body.toString('utf8').slice(0, 300)}`);
  }
  return stripDockerMultiplex(res.body).slice(-12000);
}

export async function dockerPrune(
  socketPath: string,
  targets: Array<'images' | 'build_cache' | 'containers'>,
) {
  let reclaimedBytes = 0;
  const details: Record<string, unknown> = {};

  if (targets.includes('containers')) {
    const res = await dockerJson<{ ContainersDeleted?: string[]; SpaceReclaimed?: number }>(
      socketPath, 'POST', '/containers/prune', undefined, 60_000,
    );
    reclaimedBytes += res.SpaceReclaimed ?? 0;
    details.containers_deleted = res.ContainersDeleted?.length ?? 0;
  }

  if (targets.includes('images')) {
    // Dangling only — never prune tagged images
    const filters = encodeURIComponent(JSON.stringify({ dangling: ['true'] }));
    const res = await dockerJson<{ ImagesDeleted?: unknown[]; SpaceReclaimed?: number }>(
      socketPath, 'POST', `/images/prune?filters=${filters}`, undefined, 120_000,
    );
    reclaimedBytes += res.SpaceReclaimed ?? 0;
    details.images_deleted = res.ImagesDeleted?.length ?? 0;
  }

  if (targets.includes('build_cache')) {
    const res = await dockerJson<{ SpaceReclaimed?: number }>(
      socketPath, 'POST', '/build/prune', undefined, 120_000,
    );
    reclaimedBytes += res.SpaceReclaimed ?? 0;
    details.build_cache_reclaimed_mb = Math.round((res.SpaceReclaimed ?? 0) / 1024 / 1024);
  }

  return {
    reclaimed_mb: Math.round(reclaimedBytes / 1024 / 1024),
    details,
  };
}

export interface RecreateOverrides {
  image?: string;
  pull_image?: boolean;
  memory_mb?: number;
  cpu_shares?: number;
  log_max_size?: string;
  log_max_file?: string;
  restart_policy?: string;
  add_env?: string[];
  remove_env?: string[];
  add_binds?: string[];
  remove_binds?: string[];
}

export async function dockerRecreateContainer(
  socketPath: string,
  container: string,
  overrides: RecreateOverrides,
) {
  const raw = await dockerJson<Record<string, unknown>>(
    socketPath, 'GET', `/containers/${encodeURIComponent(container)}/json`,
  );

  const name = String(raw.Name ?? container).replace(/^\//, '');
  const config = { ...(raw.Config as Record<string, unknown>) };
  const hostConfig = { ...(raw.HostConfig as Record<string, unknown>) };
  const netSettings = (raw.NetworkSettings as { Networks?: Record<string, unknown> } | undefined)?.Networks ?? {};

  const targetImage = overrides.image ?? String(config.Image);
  if (overrides.pull_image) {
    const pullRes = await dockerRequest(
      socketPath,
      'POST',
      `/images/create?fromImage=${encodeURIComponent(targetImage)}`,
      undefined,
      300_000,
    );
    if (pullRes.status >= 400) {
      throw new Error(`Image pull failed for ${targetImage}: ${pullRes.body.toString('utf8').slice(0, 300)}`);
    }
  }
  config.Image = targetImage;

  // Apply env overrides
  let env = [...((config.Env as string[] | undefined) ?? [])];
  if (overrides.remove_env?.length) {
    const rmSet = new Set(overrides.remove_env);
    env = env.filter(e => !rmSet.has(e.split('=')[0] ?? ''));
  }
  if (overrides.add_env?.length) {
    for (const item of overrides.add_env) {
      const k = item.split('=')[0] ?? '';
      env = env.filter(e => (e.split('=')[0] ?? '') !== k);
      env.push(item);
    }
  }
  config.Env = env;

  // Apply bind overrides
  let binds = [...((hostConfig.Binds as string[] | undefined) ?? [])];
  if (overrides.remove_binds?.length) {
    const rmSet = new Set(overrides.remove_binds);
    binds = binds.filter(b => !rmSet.has(b));
  }
  if (overrides.add_binds?.length) {
    for (const b of overrides.add_binds) {
      if (!binds.includes(b)) binds.push(b);
    }
  }
  hostConfig.Binds = binds;

  if (overrides.memory_mb !== undefined) {
    hostConfig.Memory = overrides.memory_mb > 0 ? overrides.memory_mb * 1024 * 1024 : 0;
  }
  if (overrides.cpu_shares !== undefined) {
    hostConfig.CpuShares = overrides.cpu_shares;
  }
  if (overrides.log_max_size || overrides.log_max_file) {
    const prevLog = (hostConfig.LogConfig as { Type?: string; Config?: Record<string, string> } | undefined) ?? {};
    hostConfig.LogConfig = {
      Type: prevLog.Type || 'json-file',
      Config: {
        ...(prevLog.Config ?? {}),
        ...(overrides.log_max_size ? { 'max-size': overrides.log_max_size } : {}),
        ...(overrides.log_max_file ? { 'max-file': overrides.log_max_file } : {}),
      },
    };
  }
  if (overrides.restart_policy) {
    hostConfig.RestartPolicy = { Name: overrides.restart_policy, MaximumRetryCount: 0 };
  }

  // Stop existing container if running
  const state = raw.State as { Running?: boolean } | undefined;
  const wasRunning = !!state?.Running;
  if (wasRunning) {
    await dockerRequest(socketPath, 'POST', `/containers/${encodeURIComponent(name)}/stop?t=15`, undefined, 30_000);
  }

  const backupName = `${name}__uw_backup_${Date.now()}`;
  await dockerJson(socketPath, 'POST', `/containers/${encodeURIComponent(name)}/rename?name=${encodeURIComponent(backupName)}`);

  let newId = '';
  try {
    const createPayload = {
      ...config,
      HostConfig: hostConfig,
    };
    const created = await dockerJson<{ Id: string }>(
      socketPath, 'POST', `/containers/create?name=${encodeURIComponent(name)}`, createPayload, 30_000,
    );
    newId = created.Id;

    // Reconnect secondary networks if container was attached to multiple
    const netNames = Object.keys(netSettings);
    const primaryMode = String(hostConfig.NetworkMode ?? 'bridge');
    for (const netName of netNames) {
      if (netName !== primaryMode && netName !== 'bridge' && netName !== 'host' && netName !== 'none') {
        try {
          await dockerJson(socketPath, 'POST', `/networks/${encodeURIComponent(netName)}/connect`, { Container: newId });
        } catch {
          // Non-fatal if network already attached
        }
      }
    }

    await dockerJson(socketPath, 'POST', `/containers/${encodeURIComponent(newId)}/start`, undefined, 30_000);

    // Wait briefly and verify it stayed up
    await new Promise(r => setTimeout(r, 2000));
    const check = await dockerJson<{ State: { Running: boolean; Error: string } }>(
      socketPath, 'GET', `/containers/${encodeURIComponent(newId)}/json`,
    );
    if (!check.State.Running) {
      throw new Error(`New container exited immediately: ${check.State.Error || 'not running'}`);
    }

    // Success — remove backup container
    await dockerRequest(socketPath, 'DELETE', `/containers/${encodeURIComponent(backupName)}?force=true`);
    return { name, id: newId, image: targetImage, running: true };
  } catch (err) {
    // Rollback to backup container
    if (newId) {
      await dockerRequest(socketPath, 'DELETE', `/containers/${encodeURIComponent(newId)}?force=true`).catch(() => {});
    }
    await dockerRequest(socketPath, 'POST', `/containers/${encodeURIComponent(backupName)}/rename?name=${encodeURIComponent(name)}`).catch(() => {});
    if (wasRunning) {
      await dockerRequest(socketPath, 'POST', `/containers/${encodeURIComponent(name)}/start`).catch(() => {});
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Recreate failed and rolled back to previous container: ${msg}`);
  }
}
