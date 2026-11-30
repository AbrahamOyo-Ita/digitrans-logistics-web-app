const CACHE_NAME = 'digitrans-shell-v6';
const SHELL = ['/', '/app-shell', '/offline.html', '/manifest.webmanifest', '/icon-192.png', '/images/Digitrans_Logo.webp'];
const PRIVATE_PREFIXES = ['/api/', '/uploads/', '/customer', '/rider', '/vendor', '/investor', '/ops', '/admin', '/workspace', '/auth', '/login', '/register', '/forgot-password', '/reset-password', '/payment'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith('digitrans-') && key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  const privateRoute = PRIVATE_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));

  if (privateRoute && request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(async () => (await caches.match('/app-shell')) || (await caches.match('/offline.html'))));
    return;
  }
  if (privateRoute) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(async () => (await caches.match(request)) || (await caches.match('/offline.html'))),
    );
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(async () => (await caches.match(request)) || Response.error()),
    );
  }
});
