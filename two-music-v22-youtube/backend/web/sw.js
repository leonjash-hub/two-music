const CACHE_NAME = 'two-music-v49-yt-ui-restored';
const IMAGE_CACHE_NAME = 'two-music-images-v1';

const NETWORK_TIMEOUT_MS = 3500;

const ROOT_URL = new URL('/', self.location.origin).href;

const APP_SHELL = [
  '/',
  '/index.html',
  '/manifest.json',
  '/innnertube-resolver.js',
  '/ytmusic.js',
  '/yt-ui.js',
  '/twomusic-upgrades.js',
  'https://cdn.tailwindcss.com',
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2',
  'https://sdk.mercadopago.com/js/v2',
  'https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,600;0,700;1,600&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap',
  '/icon-192.png',
  '/icon-512.png',
  '/icon.svg'
];

// Convierte respuestas redirigidas en respuestas almacenables por Chrome.
async function cleanResponse(res) {
  if (!res || !res.redirected || res.type === 'opaque') {
    return res;
  }

  const body = await res.blob();

  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers
  });
}

// Evita que una conexión sin internet deje una petición esperando indefinidamente.
async function fetchWithTimeout(request, timeoutMs = NETWORK_TIMEOUT_MS) {
  const controller = new AbortController();

  const timeout = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(request, {
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }
}

// Guarda una respuesta sin interrumpir la aplicación si la caché falla.
async function cachePut(cacheName, request, response) {
  if (!response) return;

  try {
    const cache = await caches.open(cacheName);
    await cache.put(request, response.clone());
  } catch (error) {
    // La aplicación debe continuar aunque no se pueda actualizar la caché.
  }
}

// Importa recursos de la versión anterior antes de eliminar sus cachés.
async function migratePreviousCaches(cache) {
  try {
    const cacheNames = await caches.keys();

    for (const name of cacheNames) {
      if (
        !name.startsWith('two-music-') ||
        name === CACHE_NAME ||
        name === IMAGE_CACHE_NAME
      ) {
        continue;
      }

      const oldCache = await caches.open(name);
      const requests = await oldCache.keys();

      for (const request of requests) {
        try {
          const alreadySaved = await cache.match(request);

          if (alreadySaved) continue;

          const oldResponse = await oldCache.match(request);

          if (oldResponse) {
            await cache.put(request, oldResponse.clone());
          }
        } catch (error) {
          // Continúa con los demás recursos.
        }
      }
    }
  } catch (error) {
    // No bloquea la instalación.
  }
}

// Comprueba si un servidor CDN está permitido.
function isAllowedCdn(hostname) {
  const allowedHosts = [
    'cdn.tailwindcss.com',
    'cdn.jsdelivr.net',
    'fonts.googleapis.com',
    'fonts.gstatic.com',
    'sdk.mercadopago.com'
  ];

  return allowedHosts.some(
    host => hostname === host || hostname.endsWith('.' + host)
  );
}

// Guarda recursos estáticos y devuelve la respuesta de red.
async function fetchAndCache(request, cacheName, allowOpaque = false) {
  const response = await fetchWithTimeout(request);

  const canCache =
    response &&
    (
      (response.ok &&
        (response.type === 'basic' || response.type === 'cors')) ||
      (allowOpaque && response.type === 'opaque')
    );

  if (canCache) {
    const cleaned = await cleanResponse(response.clone());
    await cachePut(cacheName, request, cleaned);
  }

  return response;
}

// Actualiza la página principal sin retrasar su apertura.
async function fetchAndCacheNavigation(request) {
  const response = await fetchWithTimeout(request);

  if (response && response.ok) {
    const cleaned = await cleanResponse(response.clone());

    await cachePut(CACHE_NAME, request, cleaned);

    const pathname = new URL(request.url).pathname;

    if (pathname === '/' || pathname === '/index.html') {
      await cachePut(CACHE_NAME, ROOT_URL, cleaned);
    }
  }

  return response;
}

// Página de emergencia si no existe ninguna versión guardada.
function offlineFallback() {
  return new Response(
    `<!doctype html>
    <html lang="es">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Two Music</title>
      </head>
      <body style="
        margin:0;
        min-height:100vh;
        background:#050507;
        color:#fff;
        font-family:Arial,sans-serif;
        display:flex;
        align-items:center;
        justify-content:center;
        text-align:center;
        padding:24px;
        box-sizing:border-box;
      ">
        <div>
          <h2>Two Music</h2>
          <p>
            No se encontró una versión guardada de la aplicación.
            Conéctate a internet para cargarla una vez.
          </p>
        </div>
      </body>
    </html>`,
    {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8'
      }
    }
  );
}

// INSTALACIÓN
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);

      // Conserva recursos de la versión anterior.
      await migratePreviousCaches(cache);

      const imageCache = await caches.open(IMAGE_CACHE_NAME);

      // Precarga los recursos en paralelo con límite de tiempo.
      await Promise.all(
        APP_SHELL.map(async (path) => {
          const url = new URL(path, self.location.origin).href;
          const isExternal = new URL(url).origin !== self.location.origin;
          // Los scripts/estilos clásicos de terceros pueden llegar como respuesta opaca.
          // Se precargan en modo no-cors para poder reutilizarlos si luego no hay internet.
          const request = new Request(url, {
            cache: 'reload',
            mode: isExternal ? 'no-cors' : 'same-origin'
          });

          try {
            const response = await fetchWithTimeout(request, isExternal ? 9000 : NETWORK_TIMEOUT_MS);
            const cacheable = response && (response.ok || response.type === 'opaque');

            if (cacheable) {
              const cleaned = await cleanResponse(response.clone());
              await cachePut(CACHE_NAME, request, cleaned);

              if (/\.(png|svg)$/i.test(path)) {
                await cachePut(IMAGE_CACHE_NAME, request, cleaned);
              }
            }
          } catch (error) {
            // Si falla la red, se conserva lo migrado anteriormente.
          }
        })
      );

      await self.skipWaiting();
    })()
  );
});

// ACTIVACIÓN
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((name) =>
              name.startsWith('two-music-') &&
              name !== CACHE_NAME &&
              name !== IMAGE_CACHE_NAME
            )
            .map((name) => caches.delete(name))
        )
      )
      .then(() => self.clients.claim())
  );
});

// PETICIONES
self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);

  if (
    request.method !== 'GET' ||
    url.pathname.startsWith('/api/') ||
    url.hostname.includes('onrender.com')
  ) {
    return;
  }

  // No almacenar peticiones que usan autorización.
  if (request.headers.has('authorization')) return;

  // No interferir con audio, video ni transmisiones en vivo.
  if (
    request.destination === 'audio' ||
    request.destination === 'video' ||
    url.hostname.includes('workers.dev') ||
    url.hostname.includes('googlevideo.com') ||
    url.hostname.includes('streamtheworld') ||
    url.hostname.includes('mdstrm') ||
    url.hostname.includes('gkplaystreaming') ||
    url.hostname.includes('radio-browser')
  ) {
    return;
  }

  // IMÁGENES: primero caché, después actualización en segundo plano.
  const isImageRequest =
    request.destination === 'image' ||
    /\.(png|jpe?g|webp|gif|svg|avif|ico)$/i.test(url.pathname);

  if (isImageRequest && !url.pathname.startsWith('/api/')) {
    const networkPromise = fetchAndCache(
      request,
      IMAGE_CACHE_NAME,
      true
    ).catch(() => null);

    event.waitUntil(networkPromise.then(() => undefined));

    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;

        return networkPromise.then(
          (response) => response || Response.error()
        );
      })
    );

    return;
  }

  // No almacenar respuestas del backend ni de Supabase.
  if (
    url.pathname.startsWith('/api/') ||
    url.hostname.includes('supabase')
  ) {
    return;
  }

  // PÁGINAS: abrir primero la versión guardada.
  if (request.mode === 'navigate') {
    const networkPromise = fetchAndCacheNavigation(request)
      .catch(() => null);

    event.waitUntil(networkPromise.then(() => undefined));

    event.respondWith(
      caches.match(request, {
        ignoreSearch: true
      })
        .then((cached) => {
          if (cached) return cached;

          return caches.match(ROOT_URL, {
            ignoreSearch: true
          });
        })
        .then((cached) => {
          if (cached) return cached;

          return networkPromise;
        })
        .then((response) => {
          return response || offlineFallback();
        })
    );

    return;
  }

  // Recursos estáticos de la aplicación y CDN autorizados.
  const isSameOrigin = url.origin === self.location.origin;
  const isStaticAsset =
    ['script', 'style', 'font', 'worker', 'sharedworker', 'manifest']
      .includes(request.destination) ||
    /\.(js|mjs|css|woff2?|ttf|otf|eot|webmanifest)$/i.test(url.pathname);

  const isAllowedExternalCdn = isAllowedCdn(url.hostname);

  if (!isSameOrigin && !isAllowedExternalCdn) return;
  if (!isStaticAsset) return;

  const networkPromise = fetchAndCache(
    request,
    CACHE_NAME,
    !isSameOrigin
  ).catch(() => null);

  event.waitUntil(networkPromise.then(() => undefined));

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;

      return networkPromise.then(
        (response) => response || Response.error()
      );
    })
  );
});

// PERMITE ACTIVAR UNA ACTUALIZACIÓN BAJO SOLICITUD.
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
