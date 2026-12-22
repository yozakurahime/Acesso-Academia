const CACHE_VERSION = 'v67';
const SHELL_CACHE = `oxigenio-aluno-shell-${CACHE_VERSION}`;
const API_CACHE = `oxigenio-aluno-api-${CACHE_VERSION}`;
const MEDIA_CACHE = 'oxigenio-media-v4';

const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/app.js',
  '/js/profile-extras.js',
  '/js/finance-reports.js',
  '/js/settings-ux.js',
  '/js/chat.js',
  '/js/update-access.js',
  '/admin.css',
  '/admin-operations.css',
  '/admin-manifest.json',
  '/aluno',
  '/aluno.html',
  '/aluno.css',
  '/styles.css',
  '/landing-assets/sistema/vidro.css',
  '/landing-assets/fonts/archivo-latin.woff2',
  '/landing-assets/barra/g00.webp',
  '/landing-assets/barra/p00.webp',
  '/aluno.js',
  '/exercises.js',
  '/professor',
  '/professor.html',
  '/professor.css',
  '/professor.js',
  '/oxigenio.jpg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon-180.png',
  '/manifest.json',
];

const SHELL_ASSET_SET = new Set(SHELL_ASSETS);
const NETWORK_FIRST_SHELL_ASSETS = new Set([
  '/',
  '/index.html',
  '/aluno',
  '/aluno.html',
  '/professor',
  '/professor.html',
]);
const STUDENT_READ_ENDPOINTS = new Set([
  '/api/student/me',
  '/api/student/me/fitness',
  '/api/student/gamification',
  '/api/student/assessments',
  '/api/student/bookings',
  '/api/student/classes',
]);
const ADMIN_READ_ENDPOINTS = new Set([
  '/api/dashboard',
  '/api/members',
  '/api/plans',
  '/api/products',
  '/api/cash/current',
  '/api/cash/history',
  '/api/staff',
  '/api/settings',
  '/api/classes',
  '/api/modalities',
  '/api/payments',
  '/api/sales',
]);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => Promise.allSettled(SHELL_ASSETS.map((url) => cache.add(url))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  const validCaches = new Set([SHELL_CACHE, API_CACHE, MEDIA_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => (key.startsWith('oxigenio-aluno-') || key.startsWith('oxigenio-media-')) && !validCaches.has(key))
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (STUDENT_READ_ENDPOINTS.has(url.pathname) || ADMIN_READ_ENDPOINTS.has(url.pathname)) {
    event.respondWith(networkFirstWorkouts(request));
    return;
  }

  if (/^\/api\/exercise-catalog\/[^/]+\/gif$/.test(url.pathname)) {
    event.respondWith(cacheFirstExerciseMedia(request, url));
    return;
  }

  if (url.pathname.startsWith('/api/')) return;

  const isStudentNavigate =
    request.mode === 'navigate' &&
    (url.pathname === '/aluno' || url.pathname.startsWith('/aluno/'));

  if (isStudentNavigate) {
    event.respondWith(networkFirstNavigate(request, url));
    return;
  }

  const isAdminNavigate =
    request.mode === 'navigate' &&
    (url.pathname === '/' || url.pathname === '/index.html');

  if (isAdminNavigate) {
    event.respondWith(networkFirstNavigate(request, url, { fallbackPath: '/index.html' }));
    return;
  }

  if (NETWORK_FIRST_SHELL_ASSETS.has(url.pathname)) {
    event.respondWith(networkFirstNavigate(request, url, { isNavigate: false }));
    return;
  }

  if (SHELL_ASSET_SET.has(url.pathname)) {
    event.respondWith(staleWhileRevalidateShell(event, request, url));
  }
});

async function buildMediaResponse(fullResponse, rangeHeader) {
  if (!rangeHeader) return fullResponse;
  const buf = await fullResponse.arrayBuffer();
  const total = buf.byteLength;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return new Response(buf, { status: 200, headers: fullResponse.headers });
  }
  const start = match[1] ? Number(match[1]) : 0;
  const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${total}` },
    });
  }
  const slice = buf.slice(start, end + 1);
  const headers = new Headers(fullResponse.headers);
  headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
  headers.set('Content-Length', String(slice.byteLength));
  headers.set('Accept-Ranges', 'bytes');
  return new Response(slice, { status: 206, statusText: 'Partial Content', headers });
}

async function cacheFirstExerciseMedia(request, url) {
  const cache = await caches.open(MEDIA_CACHE);
  const rangeHeader = request.headers.get('range');
  const mediaKey = url.pathname + url.search;
  const cached = await cache.match(mediaKey);
  if (cached) {
    return buildMediaResponse(cached, rangeHeader);
  }
  try {
    const fullRes = await fetch(mediaKey, { credentials: 'same-origin' });
    if (fullRes && fullRes.status === 200) {
      await cache.put(mediaKey, fullRes.clone());
      return buildMediaResponse(fullRes, rangeHeader);
    }
    return fullRes;
  } catch {
    return new Response('', { status: 503 });
  }
}

async function networkFirstWorkouts(request) {
  const cache = await caches.open(API_CACHE);
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      await cache.put(request, response.clone());
    }
    return response;
  } catch {
    const cached = await cache.match(request);
    if (cached) return cached;
    return new Response(
      JSON.stringify({ error: 'Sem conexão e sem treinos salvos em cache.' }),
      {
        status: 503,
        statusText: 'Service Unavailable',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }
    );
  }
}

async function matchShellCache(cache, cacheKey, isNavigate, fallbackPath = '/aluno.html') {
  const cached = await cache.match(cacheKey, { ignoreSearch: true });
  if (cached) return cached;
  if (isNavigate) {
    return cache.match(fallbackPath, { ignoreSearch: true });
  }
  return null;
}

async function networkFirstNavigate(request, url, { isNavigate = true, fallbackPath = '/aluno.html' } = {}) {
  const cache = await caches.open(SHELL_CACHE);
  const cacheKey = SHELL_ASSET_SET.has(url.pathname) ? url.pathname : request;

  try {
    const response = await fetch(request);
    if (response && response.ok && SHELL_ASSET_SET.has(url.pathname)) {
      await cache.put(url.pathname, response.clone());
    }
    if (response && response.status >= 500) {
      const fallback = await matchShellCache(cache, cacheKey, isNavigate, fallbackPath);
      if (fallback) return fallback;
    }
    return response;
  } catch (err) {
    const fallback = await matchShellCache(cache, cacheKey, isNavigate, fallbackPath);
    if (fallback) return fallback;
    throw err;
  }
}

async function staleWhileRevalidateShell(event, request, url) {
  const cache = await caches.open(SHELL_CACHE);
  const cacheKey = url.search ? request : url.pathname;
  const cached = await cache.match(cacheKey, { ignoreSearch: !url.search });

  const fetchAndUpdate = fetch(request).then(async (response) => {
    if (response && response.ok) {
      await cache.put(cacheKey, response.clone());
    }
    return response;
  });

  if (cached) {
    event.waitUntil(fetchAndUpdate.catch(() => {}));
    return cached;
  }

  return fetchAndUpdate;
}

self.addEventListener('message', (event) => {
  if (event.data?.type === 'CLEAR_STUDENT_CACHE') {
    event.waitUntil(caches.delete(API_CACHE));
  }
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data?.text?.() || '' };
  }
  const title = data.title || 'Academia Oxigênio';
  const options = {
    body: data.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: data.tag || 'oxigenio-notice',
    data: { url: data.url || '/aluno' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification?.data?.url || '/aluno';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url.includes(targetUrl) && 'focus' in client) {
          return client.focus();
        }
      }
      return clients.openWindow(targetUrl);
    }),
  );
});
