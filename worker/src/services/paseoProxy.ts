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
