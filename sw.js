var CACHE = 'mia-v45';
var FILES = ['./', 'index.html', 'style.css', 'app.js', 'auth.js', 'brain.js', 'markdown.js', 'storage.js', 'providers.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png'];
self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(FILES); }));
  // Nova versão assume já: sem isto, o CSS/HTML antigo fica preso em cache
  // atrás do SW anterior (sintoma: logo/tema/títulos antigos no ecrã).
  self.skipWaiting();
});
self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) { if (k !== CACHE) return caches.delete(k); }));
    }).then(function () { return clients.claim(); })
  );
});
self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET') return;
  var path = new URL(e.request.url).pathname;
  var isDocument = e.request.mode === 'navigate' || path === '/' || path.endsWith('index.html');
  if (isDocument) {
    // HTML sempre fresco: sem isto, uma correccao publicada fica presa no
    // cache antigo ate o navegador decidir actualizar o SW por si.
    e.respondWith(fetch(e.request).then(function (res) {
      var copy = res.clone();
      caches.open(CACHE).then(function (c) { c.put(e.request, copy); });
      return res;
    }).catch(function () { return caches.match(e.request); }));
    return;
  }
  e.respondWith(caches.match(e.request).then(function (hit) { return hit || fetch(e.request); }));
});
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      if ('focus' in list[i]) return list[i].focus();
    }
    if (clients.openWindow) return clients.openWindow('./');
  }));
});
