// Service Worker: Nexa Ruta PWA (v7.0 - Purga automática de cachés antiguos)
const CACHE_NAME = "nexa-ruta-v7.0";

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  // Nunca cachear llamadas de sincronización o API en tiempo real
  if (event.request.url.includes('/api/') || event.request.method !== 'GET') {
    return;
  }

  // Estrategia Network-First para navegación y documentos HTML
  if (event.request.mode === 'navigate' || event.request.destination === 'document') {
    event.respondWith(
      fetch(event.request).catch(() => caches.match(event.request))
    );
    return;
  }

  // Network first con fallback a caché para recursos
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});
