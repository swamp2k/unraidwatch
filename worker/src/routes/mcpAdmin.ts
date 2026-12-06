import { Hono } from 'hono';
import type { Env, User } from '../types';
import { authMiddleware } from '../middleware/auth';
import {
  armBreakGlassSession,
  getActiveBreakGlassSession,
  listPendingUnlockRequests,
  listRecentMcpAudit,
  resolveOneTapUnlock,
  revokeBreakGlassSession,
} from '../services/mcpBreakGlass';

const mcpAdmin = new Hono<{ Bindings: Env; Variables: { user: User } }>();

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderOneTapPage(opts: {
  ok: boolean;
  title: string;
  subtitle: string;
  detail?: string;
  appUrl: string;
}): string {
  const accent = opts.ok ? '#22c55e' : '#ef4444';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(opts.title)} — UnraidWatch</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f0f1a; color: #e5e7eb; margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px; }
    .card { max-width: 440px; width: 100%; background: #1a1a2e; border: 1px solid #2d2d44; border-radius: 12px; padding: 24px; }
    .pill { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: ${accent}22; color: ${accent}; border: 1px solid ${accent}55; margin-bottom: 12px; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #9ca3af; line-height: 1.5; margin: 0 0 14px; }
    pre { background: #0f0f1a; border: 1px solid #2d2d44; border-radius: 8px; padding: 10px; font-size: 12px; overflow-x: auto; white-space: pre-wrap; word-break: break-all; color: #d1d5db; }
    a.btn { display: inline-block; margin-top: 8px; padding: 10px 16px; border-radius: 8px; background: #6366f1; color: #fff; text-decoration: none; font-size: 14px; font-weight: 500; }
  </style>
</head>
<body>
  <div class="card">
    <div class="pill">${opts.ok ? 'Confirmed' : 'Unavailable'}</div>
    <h1>${escapeHtml(opts.title)}</h1>
    <p>${escapeHtml(opts.subtitle)}</p>
    ${opts.detail ? `<pre>${escapeHtml(opts.detail)}</pre>` : ''}
    <a class="btn" href="${escapeHtml(opts.appUrl)}/settings/mcp">Open UnraidWatch</a>
  </div>
</body>
</html>`;
}

/**
 * One-tap Web Push callback endpoints.
 * Authenticated solely by the single-use `t` action token generated for that push
 * notification (so the Service Worker or a tapped notification URL works even if
 * the mobile browser isn't currently holding a cookie session).
 */
mcpAdmin.all('/unlock/:id/:decision', async (c) => {
  const id = c.req.param('id');
  const decisionParam = c.req.param('decision');
  if (decisionParam !== 'approve' && decisionParam !== 'deny') {
    return c.json({ error: 'Invalid decision.' }, 400);
  }

  let token = c.req.query('t') ?? '';
  let durationMin = Number(c.req.query('duration_min') ?? 15);
  if (!token && c.req.method === 'POST') {
    const body = await c.req.json<{ token?: string; duration_min?: number }>().catch(
      () => ({} as { token?: string; duration_min?: number }),
    );
    token = body.token ?? '';
    if (body.duration_min !== undefined) durationMin = Number(body.duration_min);
  }

  const res = await resolveOneTapUnlock(
    c.env,
    id,
    token,
    decisionParam,
    Number.isFinite(durationMin) ? durationMin : 15,
  );

  const wantsHtml = (c.req.header('Accept') ?? '').includes('text/html') && c.req.method === 'GET';

  if (!res.ok) {
    if (wantsHtml) {
      return c.html(
        renderOneTapPage({
          ok: false,
          title: 'Unlock link expired or invalid',
          subtitle: res.error,
          appUrl: c.env.APP_URL,
        }),
        res.status,
      );
    }
    return c.json({ ok: false, error: res.error }, res.status);
  }

  if (wantsHtml) {
    if (res.decision === 'approved') {
      const mins = Math.max(1, Math.round((res.session.expires_at - Math.floor(Date.now() / 1000)) / 60));
      return c.html(
        renderOneTapPage({
          ok: true,
          title: `Unraid terminal unlocked (${mins}m)`,
          subtitle: 'You can return to your AI chat and retry the command now.',
          detail: `${res.reason}\n$ ${res.command}`,
          appUrl: c.env.APP_URL,
        }),
      );
    }
    return c.html(
      renderOneTapPage({
        ok: true,
        title: 'Terminal request denied',
        subtitle: 'Break-Glass mode remains locked.',
        detail: `${res.reason}\n$ ${res.command}`,
        appUrl: c.env.APP_URL,
      }),
    );
  }

  return c.json(
    res.decision === 'approved'
      ? {
          ok: true,
          decision: 'approved',
          session: {
            id: res.session.id,
            expires_at: res.session.expires_at,
            max_commands: res.session.max_commands,
            commands_used: res.session.commands_used,
          },
        }
      : { ok: true, decision: 'denied' },
  );
});

// ── Session-authenticated UI routes ──────────────────────────────────────────

mcpAdmin.get('/status', authMiddleware, async (c) => {
  const user = c.get('user');
  const [active, pendingUnlocks, audit] = await Promise.all([
    getActiveBreakGlassSession(c.env, user.id, null),
    listPendingUnlockRequests(c.env, user.id),
    listRecentMcpAudit(c.env, user.id, 30),
  ]);

  return c.json({
    mcp_endpoint: `${new URL(c.req.url).origin}/mcp`,
    active_session: active,
    pending_unlocks: pendingUnlocks,
    audit,
  });
});

mcpAdmin.post('/break-glass', authMiddleware, async (c) => {
  const user = c.get('user');
  const body = await c.req.json<{
    reason?: string;
    duration_min?: number;
    max_commands?: number;
    token_id?: string | null;
  }>().catch(() => ({} as { reason?: string; duration_min?: number; max_commands?: number; token_id?: string | null }));

  const session = await armBreakGlassSession(c.env, user.id, {
    reason: body.reason,
    durationMin: body.duration_min,
    maxCommands: body.max_commands,
    tokenId: body.token_id ?? null,
  });

  return c.json({ ok: true, session }, 201);
});

mcpAdmin.delete('/break-glass', authMiddleware, async (c) => {
  const user = c.get('user');
  const revoked = await revokeBreakGlassSession(c.env, user.id);
  return c.json({ ok: true, revoked });
});

mcpAdmin.delete('/break-glass/:id', authMiddleware, async (c) => {
  const user = c.get('user');
  const revoked = await revokeBreakGlassSession(c.env, user.id, c.req.param('id'));
  if (!revoked) return c.json({ error: 'Active session not found.' }, 404);
  return c.json({ ok: true });
});

export default mcpAdmin;
