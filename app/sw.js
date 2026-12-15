const CACHE = 'depot-shell-v2';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  const isData = u.pathname.includes('/data/');
  // Netz zuerst (immer aktuelle Kurse / neueste App-Version), Cache als Offline-Reserve
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok) { const cp = r.clone(); const key = isData ? u.origin + u.pathname : e.request; caches.open(CACHE).then((c) => c.put(key, cp)); }
    return r;
  }).catch(() => caches.match(isData ? u.origin + u.pathname : e.request).then((m) => m || caches.match('index.html'))));
});
