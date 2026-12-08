// v0.20.1: self-destructing service worker.
// The app ships inside the APK, so a cached app shell can only ever serve stale
// code - that is how the 0.19.2 bundle kept running after a 0.20.0 install.
// This worker wipes every cache, unregisters itself, and does no caching at all.
self.addEventListener('install', function () { self.skipWaiting(); });

self.addEventListener('activate', function (e) {
  e.waitUntil((async function () {
    try {
      var keys = await caches.keys();
      await Promise.all(keys.map(function (k) { return caches.delete(k); }));
    } catch (err) {}
    try { await self.registration.unregister(); } catch (err) {}
    try { await self.clients.claim(); } catch (err) {}
  })());
});

// No caching: everything goes to the network (the APK's own asset server).
self.addEventListener('fetch', function () {});
