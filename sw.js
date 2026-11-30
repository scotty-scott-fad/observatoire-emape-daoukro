const CACHE_VERSION = "emape-daoukro-v1.0.0";
const STATIC_CACHE = `emape-static-${CACHE_VERSION}`;
const DATA_CACHE = `emape-data-${CACHE_VERSION}`;

const APP_SHELL_FILES = [
  "./",
  "./index.html",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png"
];

const DATA_FILES = [
  "./web_sig_data/Stats_WebSIG.json",
  "./web_sig_data/Sites_WebSIG.geojson"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const staticCache = await caches.open(STATIC_CACHE);
        await Promise.allSettled(
          APP_SHELL_FILES.map((asset) => staticCache.add(asset))
        );

        const dataCache = await caches.open(DATA_CACHE);
        await Promise.allSettled(
          DATA_FILES.map((asset) => dataCache.add(asset))
        );
      } catch (err) {
        console.warn("Erreur lors de l'installation du cache PWA :", err);
      }
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keys = await caches.keys();
        const validCaches = new Set([STATIC_CACHE, DATA_CACHE]);
        await Promise.all(
          keys
            .filter((key) => !validCaches.has(key))
            .map((key) => caches.delete(key))
        );
      } catch (err) {
        console.warn("Erreur lors du nettoyage des anciens caches :", err);
      }
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // N'intercepter que les ressources de la même origine (évite de perturber Leaflet/OSM/CDN externes)
  if (url.origin !== self.location.origin) {
    return;
  }

  const isDataRequest =
    url.pathname.endsWith("/Stats_WebSIG.json") ||
    url.pathname.endsWith("/Sites_WebSIG.geojson") ||
    url.pathname.includes("/web_sig_data/");

  if (isDataRequest) {
    // Stratégie Network-First avec repli sur le cache pour les indicateurs et sites EMAPE
    event.respondWith(
      (async () => {
        const dataCache = await caches.open(DATA_CACHE);
        try {
          const networkResponse = await fetch(request);
          if (networkResponse && networkResponse.ok) {
            await dataCache.put(request, networkResponse.clone());
          }
          return networkResponse;
        } catch (err) {
          const cachedData = await dataCache.match(request);
          if (cachedData) return cachedData;
          return new Response(
            JSON.stringify({ error: "Données hors-ligne indisponibles" }),
            {
              status: 503,
              headers: { "Content-Type": "application/json; charset=utf-8" }
            }
          );
        }
      })()
    );
    return;
  }

  // Stratégie Stale-While-Revalidate pour l'interface et les ressources locales de l'application
  event.respondWith(
    (async () => {
      const staticCache = await caches.open(STATIC_CACHE);
      const cachedResponse = await staticCache.match(request);

      const networkFetch = fetch(request)
        .then(async (networkResponse) => {
          if (networkResponse && networkResponse.ok) {
            await staticCache.put(request, networkResponse.clone());
          }
          return networkResponse;
        })
        .catch(() => null);

      if (cachedResponse) {
        event.waitUntil(networkFetch);
        return cachedResponse;
      }

      const freshResponse = await networkFetch;
      if (freshResponse) return freshResponse;

      const fallbackIndex = await staticCache.match("./index.html");
      return (
        fallbackIndex ||
        new Response("Application indisponible hors-ligne.", {
          status: 503,
          headers: { "Content-Type": "text/plain; charset=utf-8" }
        })
      );
    })()
  );
});
