const CACHE_NAME = 'shoot-pwa-v1';
const ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './styles.css?v=1',
  './github-sync.js?v=1',
  './app.js?v=1',
  './favicon.svg?v=1',
  './favicon-32.png?v=1',
  './apple-touch-icon.png?v=1',
  './icon-192.png?v=1',
  './icon-512.png?v=1',
  './icon-maskable-512.png?v=1',
  './icon.png?v=1'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.all(
        ASSETS.map(async (assetUrl) => {
          try {
            const resp = await fetch(assetUrl, { cache: 'no-cache' });
            if (resp && resp.ok) {
              await cache.put(assetUrl, resp);
            }
          } catch (_) {}
        })
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.hostname === 'api.github.com') return;

  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(event.request, { cache: 'no-cache' })
        .then((response) => {
          if (response && response.status === 200) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match(event.request))
    );
  }
});
