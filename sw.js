/* Engo Web — service worker: offline shell (protected core) */
const VERSION = 'engo-v13';
const CORE = [
  './',
  'index.html',
  'app.css',
  'icons.js',
  'i18n.js',
  'app.js',
  'scanner.js',
  'ai.js',
  'search.js',
  'live.js',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-512-maskable.png',
  'icons/apple-touch-icon.png',
  'icons/favicon.ico',
  'vendor/pdfjs/pdf.min.js',
  'vendor/pdfjs/pdf.worker.min.js',
  'vendor/jspdf/jspdf.umd.min.js',
  'vendor/pdf-lib/pdf-lib.min.js'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/* Strategy: fresh-when-online for app code (HTML/JS/CSS/manifest) so an update
   can never mix an old page with new scripts; cache-first only for immutable
   vendor libraries and icons. Offline still works from the cache. */
const IMMUTABLE = /\/(vendor|icons)\//;
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  if (IMMUTABLE.test(url.pathname)) {
    e.respondWith(
      caches.match(e.request).then(hit => hit || fetch(e.request).then(resp => {
        if (resp && resp.ok) { const copy = resp.clone(); caches.open(VERSION).then(c => c.put(e.request, copy)); }
        return resp;
      }))
    );
    return;
  }
  e.respondWith(
    fetch(e.request).then(resp => {
      if (resp && resp.ok) { const copy = resp.clone(); caches.open(VERSION).then(c => c.put(e.request, copy)); }
      return resp;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});
