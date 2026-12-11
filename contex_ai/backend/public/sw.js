'use strict';
// Service worker: shows Web Push notifications and opens the proposal page on click.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let n = {};
  try { n = event.data ? event.data.json() : {}; } catch (_) { n = { title: 'Smart Office Climate', body: event.data ? event.data.text() : '' }; }
  const actions = (n.data && n.data.actions ? n.data.actions : []).slice(0, 2).map((a) => ({ action: a.action, title: a.title }));
  event.waitUntil(self.registration.showNotification(n.title || 'Smart Office Climate', {
    body: n.body || '', tag: n.proposal_id || `n${n.id || ''}`, renotify: false, actions, data: { url: n.url || '/', proposal_id: n.proposal_id },
  }));
});

// Buttons only open the page with the intended action; the final confirmation always happens
// in the authenticated app (the server re-validates everything before sending any command).
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const d = event.notification.data || {};
  const url = d.url + (event.action ? `${d.url.includes('?') ? '&' : '?'}action=${encodeURIComponent(event.action)}` : '');
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) { if ('focus' in c) { await c.navigate(url); return c.focus(); } }
    return self.clients.openWindow(url);
  })());
});
