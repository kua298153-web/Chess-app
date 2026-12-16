const APP_CACHE = 'ashlok-app-v1';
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
  const isEngine = url.pathname.includes('/engine/stockfish-19-single');

  event.respondWith(
    (async () => {
      const targetCacheName = isEngine ? ENGINE_CACHE : APP_CACHE;
      const cache = await caches.open(targetCacheName);
      const cached = await cache.match(req, { ignoreSearch: true });
      if (cached) return cached;

      // Avoid double-buffering the 99MB WASM inside SW; EngineManager caches & verifies it directly
      if (isEngine) {
        return fetch(req);
      }

      const networkResponse = await fetch(req);
      if (networkResponse && networkResponse.ok && url.origin === self.location.origin) {
        try {
          await cache.put(req, networkResponse.clone());
        } catch {
          // Storage quota fallback
        }
      }
      return networkResponse;
    })()
  );
});
