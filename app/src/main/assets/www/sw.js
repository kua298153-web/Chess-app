const APP_CACHE = 'ashlok-app-v2';
const ENGINE_CACHE = 'ashlok-engine-v1';

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(APP_CACHE).then((cache) => cache.addAll(['./', './index.html']).catch(() => {}))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      caches.keys().then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== APP_CACHE && key !== ENGINE_CACHE)
            .map((key) => caches.delete(key))
        )
      ),
    ])
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const isEngine = url.pathname.includes('/engine/stockfish-19-single');

  event.respondWith(
    (async () => {
      // Never buffer the 99 MB WASM inside SW cache; local APK assets & EngineManager handle it
      if (isEngine) {
        try {
          return await fetch(req);
        } catch (err) {
          return new Response(`Engine asset fetch failed: ${err}`, {
            status: 503,
            statusText: 'Engine Asset Unavailable',
          });
        }
      }

      const cache = await caches.open(APP_CACHE);
      // Prefer fresh asset/APK stream first so updated hashes are never shadowed by stale HTML
      try {
        const networkResponse = await fetch(req);
        if (networkResponse && networkResponse.ok) {
          cache.put(req, networkResponse.clone()).catch(() => {});
          return networkResponse;
        }
        const cached = await cache.match(req, { ignoreSearch: true });
        return cached || networkResponse;
      } catch (err) {
        const cached = await cache.match(req, { ignoreSearch: true });
        if (cached) return cached;
        return new Response(`Offline asset unavailable: ${err}`, {
          status: 503,
          statusText: 'Service Unavailable',
        });
      }
    })()
  );
});
