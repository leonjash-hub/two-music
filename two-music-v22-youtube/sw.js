const CACHE_NAME = 'two-music-v42-offline';
const IMAGE_CACHE_NAME = 'two-music-images-v1';
const APP_SHELL = [
  '/',
  '/manifest.json',
  '/icon-512.png',
  '/icon.svg'
];

// Clean response helper (avoids Chrome rejecting redirected cached responses on Cloudflare Pages)
async function cleanResponse(res) {
  if (!res || !res.redirected || res.type === 'opaque') return res;
  const body = await res.blob();
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers
  });
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      const imgCache = await caches.open(IMAGE_CACHE_NAME);
      for (const path of APP_SHELL) {
        try {
          const res = await fetch(new Request(path, { cache: 'reload' }));
          if (res && res.ok) {
            const cleaned = await cleanResponse(res);
            await cache.put(path, cleaned.clone());
            if (/\.(png|svg)$/i.test(path)) {
              await imgCache.put(path, cleaned);
            }
          }
        } catch (e) {}
      }
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== IMAGE_CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never intercept live radio streams or audio/video media requests
  if (
    req.destination === 'audio' ||
    req.destination === 'video' ||
    url.hostname.includes('streamtheworld') ||
    url.hostname.includes('mdstrm') ||
    url.hostname.includes('gkplaystreaming') ||
    url.hostname.includes('radio-browser')
  ) {
    return;
  }

  // Cache album covers, song artwork, avatars & app icons (searches all caches first)
  const isImageReq =
    req.destination === 'image' ||
    /\.(png|jpe?g|webp|gif|svg|avif)(\?.*)?$/i.test(url.pathname);

  if (isImageReq && !url.pathname.startsWith('/api/')) {
    event.respondWith(
      caches.match(req).then(async (cached) => {
        if (cached) return cached;
        try {
          const networkRes = await fetch(req);
          if (networkRes && (networkRes.ok || networkRes.type === 'opaque')) {
            const copy = await cleanResponse(networkRes.clone());
            caches.open(IMAGE_CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return networkRes;
        } catch (e) {
          return cached || Response.error();
        }
      })
    );
    return;
  }

  // Never intercept backend APIs or Supabase Auth/DB requests
  if (url.pathname.startsWith('/api/') || url.hostname.includes('supabase')) {
    return;
  }

  // Navigation requests: Network first, clean fallback to cached '/' (true offline launch)
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then(async (res) => {
          if (res && res.ok) {
            const copy = await cleanResponse(res.clone());
            caches.open(CACHE_NAME).then((c) => c.put('/', copy));
          }
          return res;
        })
        .catch(async () => {
          const cachedRoot = await caches.match('/', { ignoreSearch: true });
          if (cachedRoot) return cachedRoot;
          const cachedIndex = await caches.match('/index.html', { ignoreSearch: true });
          if (cachedIndex) return cachedIndex;
          return new Response(
            '<!doctype html><html lang="es"><body style="background:#050507;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;text-align:center;padding:20px"><div><h2>Two Music</h2><p>Conéctate a internet una vez para activar el modo sin conexión.</p></div></body></html>',
            { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
          );
        })
    );
    return;
  }

  // Only cache same-origin static assets & safe CDN assets (Tailwind, Supabase JS, Fonts)
  const isSameOrigin = url.origin === self.location.origin;
  const isAllowedCdn =
    url.hostname.includes('cdn.tailwindcss.com') ||
    url.hostname.includes('cdn.jsdelivr.net') ||
    url.hostname.includes('fonts.googleapis.com') ||
    url.hostname.includes('fonts.gstatic.com');

  if (!isSameOrigin && !isAllowedCdn) return;

  event.respondWith(
    caches.match(req).then((cached) => {
      const fetchPromise = fetch(req)
        .then(async (networkRes) => {
          if (networkRes && networkRes.status === 200 && (networkRes.type === 'basic' || networkRes.type === 'cors')) {
            const copy = await cleanResponse(networkRes.clone());
            caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return networkRes;
        })
        .catch(() => cached);
      return cached || fetchPromise;
    })
  );
});


self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
