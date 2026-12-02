// Offline cache: the app keeps working on reload in tunnels / weak signal.
// Network-first (so updates arrive), falling back to the cache after a short timeout.
const CACHE = 'english-drive-v2';
const ASSETS = [
  './', 'index.html', 'css/app.css',
  'js/app.js', 'js/speech.js', 'js/session.js', 'js/scheduler.js', 'js/text.js', 'js/sounds.js', 'js/storage.js', 'js/mock.js',
  'vendor/ts-fsrs.mjs', 'data/words.json',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const net = await Promise.race([
        fetch(req),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000)),
      ]);
      if (net && net.ok) cache.put(req, net.clone());
      return net;
    } catch {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      throw new Error('offline');
    }
  })());
});
