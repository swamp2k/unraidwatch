import { OAuthProvider, type AuthRequest, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { scrypt } from '@noble/hashes/scrypt';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import type { Env, McpScope } from '../types';
import { createToken, parseScopes } from '../integration/tokens';
import { handleAuthorizedMcpRequest } from './server';

export type OAuthEnv = Env & {
  OAUTH_PROVIDER?: OAuthHelpers;
};

interface OAuthMcpProps {
  userId: string;
  tokenId: string;
  scopes: McpScope[];
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function verifyPassword(password: string, stored: string): boolean {
  const [salt, expected] = stored.split(':');
  if (!salt || !expected) return false;
  const hash = scrypt(new TextEncoder().encode(password), hexToBytes(salt), { N: 16384, r: 8, p: 1, dkLen: 32 });
  return bytesToHex(hash) === expected;
}

function renderPage(body: string, status = 200): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Authorize UnraidWatch MCP</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f0f1a; color: #e5e7eb; margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px; }
    .card { max-width: 420px; width: 100%; background: #1a1a2e; border: 1px solid #2d2d44; border-radius: 12px; padding: 24px; }
    h2 { margin: 0 0 8px; font-size: 20px; }
    p { font-size: 14px; color: #9ca3af; line-height: 1.5; margin: 0 0 16px; }
    label.field { display: block; font-size: 12px; color: #9ca3af; margin-bottom: 4px; }
    input[type="email"], input[type="password"] { width: 100%; padding: 10px 12px; margin-bottom: 12px; border-radius: 8px; border: 1px solid #2d2d44; background: #0f0f1a; color: #e5e7eb; font-size: 14px; }
    .scopes { background: #0f0f1a; border: 1px solid #2d2d44; border-radius: 8px; padding: 12px; margin: 12px 0 16px; }
    .scope-item { display: flex; align-items: flex-start; gap: 10px; font-size: 13px; margin-bottom: 8px; cursor: pointer; }
    .scope-item:last-child { margin-bottom: 0; }
    .scope-item input { margin-top: 2px; }
    button { width: 100%; padding: 11px; border-radius: 8px; border: none; background: #6366f1; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
    button:hover { background: #4f46e5; }
    .err { color: #f87171; font-size: 13px; margin-bottom: 12px; }
    a { color: #818cf8; }
  </style>
</head>
<body>
  <div class="card">${body}</div>
</body>
</html>`,
    {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'x-frame-options': 'DENY',
      },
    },
  );
}

const authorizeHandler = {
  async fetch(request: Request, rawEnv: unknown): Promise<Response> {
    const env = rawEnv as OAuthEnv;
    const url = new URL(request.url);

    if (url.pathname !== '/authorize') {
      return new Response('UnraidWatch MCP. Connect at /mcp', { status: 404 });
    }
    if (!env.OAUTH_PROVIDER) {
      return renderPage('<p class="err">OAuth provider not configured.</p>', 500);
    }

    if (request.method === 'GET') {
      const authReq = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      const client = await env.OAUTH_PROVIDER.lookupClient(authReq.clientId);
      const clientName = client?.clientName ?? 'An AI client';
      const encodedReq = btoa(JSON.stringify(authReq));

      return renderPage(`
        <h2>Connect ${esc(clientName)}</h2>
        <p>Sign in with your UnraidWatch account to authorize <b>${esc(clientName)}</b> for MCP access to your Unraid server.</p>
        <form method="post">
          <input type="hidden" name="req" value="${esc(encodedReq)}" />
          <label class="field" for="email">UnraidWatch Email</label>
          <input id="email" type="email" name="email" autocomplete="username" required autofocus />
          <label class="field" for="password">Password</label>
          <input id="password" type="password" name="password" autocomplete="current-password" required />
          <div class="scopes">
            <label class="scope-item">
              <input type="checkbox" checked disabled />
              <span><b>read</b> — Live stats, container logs, host diagnostics (always included)</span>
            </label>
            <label class="scope-item">
              <input type="checkbox" name="scope_detective" value="1" checked />
              <span><b>detective</b> — Save remediation proposals to Detective</span>
            </label>
            <label class="scope-item">
              <input type="checkbox" name="scope_shell" value="1" checked />
              <span><b>shell</b> — Request Break-Glass host terminal (requires one-tap unlock)</span>
            </label>
          </div>
          <button type="submit">Approve &amp; Connect</button>
        </form>
      `);
    }

    if (request.method === 'POST') {
      const form = await request.formData();
      const email = String(form.get('email') ?? '').trim().toLowerCase();
      const password = String(form.get('password') ?? '');
      const rawReq = String(form.get('req') ?? '');

      let authReq: AuthRequest;
      try {
        authReq = JSON.parse(atob(rawReq)) as AuthRequest;
      } catch {
        return renderPage('<p class="err">Invalid authorization request.</p>', 400);
      }

      const client = await env.OAUTH_PROVIDER.lookupClient(authReq.clientId);
      if (!client || !client.redirectUris.includes(authReq.redirectUri)) {
        return renderPage('<p class="err">Invalid OAuth client or redirect URI.</p>', 400);
      }

      const user = await env.DB.prepare(
        'SELECT id, email, password_hash FROM users WHERE email = ?',
      ).bind(email).first<{ id: string; email: string; password_hash: string | null }>();

      if (!user || !user.password_hash || !verifyPassword(password, user.password_hash)) {
        return renderPage(
          '<h2>Sign-in failed</h2><p class="err">Invalid email or password.</p><p><a href="javascript:history.back()">Try again</a></p>',
          403,
        );
      }

      const selectedScopes: McpScope[] = ['read'];
      if (form.get('scope_detective')) selectedScopes.push('detective');
      if (form.get('scope_shell')) selectedScopes.push('shell');

      // Record this OAuth grant in integration_tokens so it appears in Settings -> Integrations,
      // can be revoked there, and satisfies mcp_unlock_requests foreign key constraints.
      const label = `${(client.clientName || 'OAuth MCP').slice(0, 48)} (OAuth)`;
      const { row } = await createToken(env, user.id, label, 'mcp_oauth', selectedScopes.join(','));

      const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
        request: authReq,
        userId: user.id,
        metadata: { clientName: client.clientName, email: user.email, tokenId: row.id },
        scope: authReq.scope,
        props: {
          userId: user.id,
          tokenId: row.id,
          scopes: selectedScopes,
        } satisfies OAuthMcpProps,
      });

      return Response.redirect(redirectTo, 302);
    }

    return new Response('Method not allowed', { status: 405 });
  },
};

const oauthMcpApiHandler = {
  async fetch(request: Request, rawEnv: unknown, rawCtx: ExecutionContext): Promise<Response> {
    const env = rawEnv as OAuthEnv;
    const props = (rawCtx as ExecutionContext & { props?: OAuthMcpProps }).props;
    if (!props?.userId || !props?.tokenId) {
      return new Response(JSON.stringify({ error: 'Invalid OAuth token props' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Verify the backing integration_tokens row wasn't revoked in Settings -> Integrations
    const tokenRow = await env.DB.prepare(
      'SELECT id, scope, revoked_at FROM integration_tokens WHERE id = ? AND user_id = ?',
    ).bind(props.tokenId, props.userId).first<{ id: string; scope: string; revoked_at: number | null }>();

    if (!tokenRow || tokenRow.revoked_at !== null) {
      return new Response(JSON.stringify({ error: 'OAuth MCP connection was revoked in UnraidWatch.' }), {
        status: 401,
        headers: {
          'Content-Type': 'application/json',
          'WWW-Authenticate': 'Bearer error="invalid_token"',
        },
      });
    }

    return handleAuthorizedMcpRequest(request, env, rawCtx, {
      userId: props.userId,
      tokenId: props.tokenId,
      scopes: parseScopes(tokenRow.scope),
      apiOrigin: new URL(request.url).origin,
    });
  },
};

const providerByOrigin = new Map<string, OAuthProvider>();

function getProviderForOrigin(origin: string): OAuthProvider {
  let provider = providerByOrigin.get(origin);
  if (!provider) {
    provider = new OAuthProvider({
      apiRoute: '/mcp',
      apiHandler: oauthMcpApiHandler,
      defaultHandler: authorizeHandler,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/token',
      clientRegistrationEndpoint: '/register',
      resourceMetadata: {
        resource: `${origin}/mcp`,
        resource_name: 'UnraidWatch',
      },
    });
    providerByOrigin.set(origin, provider);
  }
  return provider;
}

export function isOAuthPath(pathname: string): boolean {
  return (
    pathname.startsWith('/.well-known/') ||
    pathname === '/authorize' ||
    pathname === '/token' ||
    pathname === '/register'
  );
}

export function handleOAuthRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const origin = new URL(request.url).origin;
  return getProviderForOrigin(origin).fetch(request, env as OAuthEnv, ctx);
}
