// MlatiGrade static-only Service Worker (FD-PERF-05 / L41P).
// Security contract:
//   - Cache ONLY same-origin immutable `/assets/*` bundles and allowlisted static logo/icon files.
//   - NEVER cache `/api/*`, `/functions/*`, `/healthz`, `/readyz`, `/_mas_internal_media/*`, `/sw.js`,
//     `/manifest.webmanifest`, `/theme-init.js`, HTML navigations, auth headers, or token queries.
//   - NEVER force page reload or interfere with active exams (`/siswa/ujian`) or IndexedDB `mas_v4_exam_db`.

const SW_VERSION = '__MLATIGRADE_SW_VERSION__';
const CACHE_NAME = `mlatigrade-static-${SW_VERSION}`;

const ALLOWED_STATIC_ICONS = new Set([
  '/favicon.ico',
  '/icons/favicon.ico',
  '/icons/favicon-48.png',
  '/icons/apple-touch-icon.png',
  '/icons/mas-icon.svg',
  '/icons/mas-icon-192.png',
  '/icons/mas-icon-512.png',
  '/icons/mas-icon-maskable-512.png',
  '/icons/sman1mlati-logo-original.png',
]);

function isCacheableStaticRequest(request) {
  if (!request || request.method !== 'GET') return false;
  if (request.mode === 'navigate') return false;
  try {
    if (request.headers && request.headers.has('authorization')) return false;
    const accept = request.headers ? request.headers.get('accept') : '';
    if (accept && accept.toLowerCase().includes('text/html')) return false;
  } catch {
    return false;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }

  if (url.origin !== self.location.origin) return false;

  const p = url.pathname;
  if (
    p === '/' ||
    p === '/index.html' ||
    p === '/sw.js' ||
    p === '/manifest.webmanifest' ||
    p === '/theme-init.js' ||
    p.endsWith('.html')
  ) {
    return false;
  }
  if (
    p.startsWith('/api/') ||
    p.startsWith('/functions/') ||
    p.startsWith('/healthz') ||
    p.startsWith('/readyz') ||
    p.startsWith('/_mas_internal_media/')
  ) {
    return false;
  }

  for (const key of url.searchParams.keys()) {
    const lk = key.toLowerCase();
    if (
      lk === 'token' ||
      lk === 'ticket' ||
      lk === 'key' ||
      lk === 'secret' ||
      lk === 'auth' ||
      lk === 'password' ||
      lk === 'session' ||
      lk === 'code'
    ) {
      return false;
    }
  }

  return p.startsWith('/assets/') || ALLOWED_STATIC_ICONS.has(p);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(Array.from(ALLOWED_STATIC_ICONS)).catch(() => undefined))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('mlatigrade-static-') && k !== CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
  );
});

self.addEventListener('fetch', (event) => {
  if (!isCacheableStaticRequest(event.request)) {
    return;
  }
  event.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(event.request).then((cached) => {
        if (cached) {
          return cached;
        }
        return fetch(event.request).then((networkResp) => {
          if (networkResp && networkResp.ok && networkResp.status === 200 && networkResp.type === 'basic') {
            cache.put(event.request, networkResp.clone()).catch(() => undefined);
          }
          return networkResp;
        });
      })
    )
  );
});
