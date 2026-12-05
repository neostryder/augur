// Caches the app shell so the PWA opens offline with the last numbers it saved.
const CACHE = 'augur-v2';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll([
    './', './index.html', './manifest.webmanifest',
    './fonts/Newsreader-Latin.woff2', './fonts/Newsreader-OFL.txt',
    './fonts/InstrumentSans-Latin.woff2', './fonts/InstrumentSans-OFL.txt',
    './fonts/JetBrainsMono-Latin.woff2', './fonts/JetBrainsMono-OFL.txt',
  ])));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Calls to the service are never stored: a chat's text must not be left in the cache.
  if (e.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.includes('/api/')) return;
  e.respondWith(
    fetch(e.request)
      .then((r) => { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return r; })
      .catch(() => caches.match(e.request).then((r) => r || caches.match('./index.html'))),
  );
});

// A push from the paired desktop carries one alert, encrypted to this phone and opened by the browser before it gets here.
self.addEventListener('push', (e) => {
  let m = {};
  try { m = e.data ? e.data.json() : {}; } catch { /* an unreadable push still has to show a notification */ }
  e.waitUntil(self.registration.showNotification(m.title || 'Augur', { body: m.body || 'Open Augur to see the new alert.', tag: m.id, icon: 'icon-192.png' }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const open = list.find((c) => 'focus' in c);
    return open ? open.focus() : self.clients.openWindow('./');
  }));
});
