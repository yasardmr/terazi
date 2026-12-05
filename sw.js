// sw.js — Uygulamanın internetsiz açılması için dosyaları önbellekte tutar.
// Modelleri Transformers.js ve uygulama kendi önbelleklerinde saklar; burada yalnızca uygulama dosyaları
// ve jsDelivr'dan gelen kütüphaneler tutulur.

const VERSION = 'terazi-v1.2.3';
const RUNTIME = 'terazi-runtime-v1';
const SHELL = [
  './',
  './index.html',
  './app.js',
  './db.js',
  './embed.js',
  './ble.js',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
];

self.addEventListener('install', (event) => {
  // Tarayıcının HTTP önbelleğini atla ki yeni sürümün dosyaları gerçekten yeni olsun.
  event.waitUntil(caches.open(VERSION)
    .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('terazi-v') && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Uygulama dosyaları: önce önbellekten aç, arkada yenisini indir.
  if (url.origin === self.location.origin) {
    event.respondWith((async () => {
      const cache = await caches.open(VERSION);
      const hit = await cache.match(req, { ignoreSearch: true });
      const fromNet = fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          cache.put(req, copy);
        }
        return res;
      }).catch(() => hit);
      return hit || fromNet;
    })());
    return;
  }

  // Kütüphaneler (Transformers.js, ONNX Runtime, MediaPipe): sürümleri sabit olduğu için önbellek yeterli.
  if (url.hostname === 'cdn.jsdelivr.net') {
    event.respondWith((async () => {
      const cache = await caches.open(RUNTIME);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    })());
  }
});
