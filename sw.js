// Offline app shell. The file list and version come from sw-files.json (tools/gen-sw.mjs).
// Camera data and offline packs live in OPFS (see js/store.js), not in this cache.
const SHELL = "rw-shell";

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const list = await (await fetch("sw-files.json", { cache: "no-store" })).json();
    const cache = await caches.open(`${SHELL}-${list.version}`);
    await cache.addAll(list.files.map((f) => new Request(f, { cache: "reload" })));
    self.skipWaiting();
  })());
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    const list = await (await fetch("sw-files.json")).json().catch(() => null);
    for (const k of await caches.keys()) if (k.startsWith(SHELL) && (!list || k !== `${SHELL}-${list.version}`)) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return; // Worker, search, routing: straight to network
  if (url.pathname.includes("/data/")) {
    // camera data: network first, cached copy when offline
    e.respondWith(fetch(e.request).then((r) => {
      if (r.ok) { const c = r.clone(); caches.open(`${SHELL}-data`).then((ca) => ca.put(e.request, c)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || new Response("{}", { status: 503 }))));
    return;
  }
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => {
    const net = fetch(e.request).then((r) => r).catch(() => null);
    return hit || net.then((r) => r || (url.pathname.endsWith(".pbf") ? new Response(new ArrayBuffer(0)) : new Response("offline", { status: 503 })));
  }));
});
