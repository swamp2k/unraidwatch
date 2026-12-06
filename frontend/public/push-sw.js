/* Custom service-worker additions for UnraidWatch.
 * Imported by the Workbox-generated sw.js (see vite.config workbox.importScripts).
 * Handles displaying Web Push notifications, one-tap action buttons, and focusing the app on click. */

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'UnraidWatch', body: event.data ? event.data.text() : '' };
  }

  const title = data.title || 'UnraidWatch';
  const options = {
    body: data.body || '',
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag: data.tag,
    renotify: Boolean(data.tag),
    requireInteraction: Boolean(data.requireInteraction),
    actions: Array.isArray(data.actions) ? data.actions : undefined,
    data: {
      url: data.url || '/',
      ...(data.data && typeof data.data === 'object' ? data.data : {}),
    },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const payload = event.notification.data || {};
  const action = event.action || '';

  if (payload.kind === 'mcp_unlock' && (action === 'approve' || action === 'deny')) {
    const endpoint = action === 'approve' ? payload.approveUrl : payload.denyUrl;
    if (endpoint) {
      event.waitUntil((async () => {
        try {
          const res = await fetch(endpoint, { method: 'POST', headers: { Accept: 'application/json' } });
          const json = await res.json().catch(() => ({}));
          if (res.ok && json.ok) {
            await self.registration.showNotification(
              action === 'approve' ? '✅ Unraid terminal unlocked (15m)' : '🛑 Terminal request denied',
              {
                body: action === 'approve'
                  ? 'Return to your AI chat and retry the command.'
                  : 'Break-Glass terminal remains locked.',
                icon: '/pwa-192x192.png',
                tag: `mcp-unlock-result-${payload.unlockId || 'now'}`,
              },
            );
            return;
          }
        } catch {
          // Fall through to opening the browser URL
        }
        if (self.clients.openWindow) {
          await self.clients.openWindow(endpoint);
        }
      })());
      return;
    }
  }

  const target = payload.url || '/';

  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if ('focus' in client) {
        await client.focus();
        if ('navigate' in client) {
          try { await client.navigate(target); } catch { /* cross-origin or unsupported */ }
        }
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});
