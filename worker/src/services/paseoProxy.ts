import type { Env } from '../types';

export type PaseoProxyEnv = Pick<
  Env,
  'PASEO_PROXY_URL' | 'PASEO_PROXY_KEY' | 'CF_ACCESS_CLIENT_ID' | 'CF_ACCESS_CLIENT_SECRET'
>;

function hasPaseoProxy(env?: PaseoProxyEnv): env is PaseoProxyEnv & {
  PASEO_PROXY_URL: string;
  PASEO_PROXY_KEY: string;
} {
  return Boolean(env?.PASEO_PROXY_URL?.trim() && env?.PASEO_PROXY_KEY?.trim());
}

function buildPaseoHeaders(env: PaseoProxyEnv & { PASEO_PROXY_KEY: string }): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${env.PASEO_PROXY_KEY.trim()}`,
    'x-api-key': env.PASEO_PROXY_KEY.trim(),
    'anthropic-version': '2023-06-01',
  };
  if (env.CF_ACCESS_CLIENT_ID?.trim() && env.CF_ACCESS_CLIENT_SECRET?.trim()) {
    headers['CF-Access-Client-Id'] = env.CF_ACCESS_CLIENT_ID.trim();
    headers['CF-Access-Client-Secret'] = env.CF_ACCESS_CLIENT_SECRET.trim();
  }
  return headers;
}

export interface PaseoProxyStatus {
  configured: boolean;
  url: string | null;
  hasKey: boolean;
  hasAccessToken: boolean;
  reachable: boolean;
  defaultModel: string | null;
  providers: string[];
  error: string | null;
}

export async function checkPaseoProxyStatus(env: PaseoProxyEnv): Promise<PaseoProxyStatus> {
  const url = env.PASEO_PROXY_URL?.trim().replace(/\/+$/, '') || null;
  const hasKey = Boolean(env.PASEO_PROXY_KEY?.trim());
  const hasAccessToken = Boolean(env.CF_ACCESS_CLIENT_ID?.trim() && env.CF_ACCESS_CLIENT_SECRET?.trim());
  const configured = Boolean(url && hasKey);

  if (!url) {
    return { configured: false, url: null, hasKey, hasAccessToken, reachable: false, defaultModel: null, providers: [], error: null };
  }

  try {
    const headers: Record<string, string> = {};
    if (hasAccessToken) {
      headers['CF-Access-Client-Id'] = env.CF_ACCESS_CLIENT_ID!.trim();
      headers['CF-Access-Client-Secret'] = env.CF_ACCESS_CLIENT_SECRET!.trim();
    }
    const res = await fetch(`${url}/health`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      return {
        configured,
        url,
        hasKey,
        hasAccessToken,
        reachable: false,
        defaultModel: null,
        providers: [],
        error: `HTTP ${res.status}`,
      };
    }
    const data = await res.json() as {
      ok?: boolean;
      defaultModel?: string;
      paseo?: { ok?: boolean; providers?: string[]; error?: string };
    };
    return {
      configured,
      url,
      hasKey,
      hasAccessToken,
      reachable: Boolean(data.ok && data.paseo?.ok),
      defaultModel: data.defaultModel ?? null,
      providers: data.paseo?.providers ?? [],
      error: data.paseo?.error ?? null,
    };
  } catch (err) {
    return {
      configured,
      url,
      hasKey,
      hasAccessToken,
      reachable: false,
      defaultModel: null,
      providers: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Call Anthropic `/v1/messages` via the Unraid `paseo-llm-proxy` first when configured,
 * and automatically fall back to the paid Anthropic API if Unraid/tunnel/proxy is unavailable,
 * busy (503), rate-limited (429), or returns any non-OK status.
 */
export async function fetchAnthropicWithFallback(
  env: PaseoProxyEnv | undefined,
  paidApiKey: string,
  body: Record<string, unknown>,
): Promise<Response> {
  let lastProxyRes: Response | null = null;

  if (hasPaseoProxy(env)) {
    const base = env.PASEO_PROXY_URL.trim().replace(/\/+$/, '');
    try {
      const proxyRes = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: buildPaseoHeaders(env),
        body: JSON.stringify(body),
      });
      if (proxyRes.ok) {
        return proxyRes;
      }
      lastProxyRes = proxyRes;
      console.warn(
        `[paseo-proxy] /v1/messages returned HTTP ${proxyRes.status}; falling back to paid Anthropic API`,
      );
    } catch (err) {
      console.warn(
        `[paseo-proxy] /v1/messages unreachable (${err instanceof Error ? err.message : String(err)}); falling back to paid Anthropic API`,
      );
    }
  }

  if (!paidApiKey.trim() && lastProxyRes) {
    return lastProxyRes;
  }

  return fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': paidApiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  });
}

/**
 * Call OpenAI `/v1/chat/completions` via the Unraid `paseo-llm-proxy` first when configured,
 * and automatically fall back to the paid OpenAI API on any proxy/tunnel error.
 */
export async function fetchOpenAiWithFallback(
  env: PaseoProxyEnv | undefined,
  paidApiKey: string,
  body: Record<string, unknown>,
): Promise<Response> {
  let lastProxyRes: Response | null = null;

  if (hasPaseoProxy(env)) {
    const base = env.PASEO_PROXY_URL.trim().replace(/\/+$/, '');
    try {
      const proxyRes = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: buildPaseoHeaders(env),
        body: JSON.stringify(body),
      });
      if (proxyRes.ok) {
        return proxyRes;
      }
      lastProxyRes = proxyRes;
      console.warn(
        `[paseo-proxy] /v1/chat/completions returned HTTP ${proxyRes.status}; falling back to paid OpenAI API`,
      );
    } catch (err) {
      console.warn(
        `[paseo-proxy] /v1/chat/completions unreachable (${err instanceof Error ? err.message : String(err)}); falling back to paid OpenAI API`,
      );
    }
  }

  if (!paidApiKey.trim() && lastProxyRes) {
    return lastProxyRes;
  }

  return fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${paidApiKey}`,
    },
    body: JSON.stringify(body),
  });
}
