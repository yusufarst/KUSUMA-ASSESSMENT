/**
 * FD-PERF-05: Strict fail-closed static-only Service Worker cache allowlist policy.
 * Cacheable: ONLY versioned `/assets/*` bundles & fixed static icon/logo files on same-origin GET.
 * Denied: APIs, RPCs, realtime streams, private media, HTML navigations, auth headers, token queries.
 */

export const STATIC_ICON_ALLOWLIST: ReadonlySet<string> = new Set([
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

export const DENIED_PATH_PREFIXES: readonly string[] = [
  '/api/',
  '/functions/',
  '/healthz',
  '/readyz',
  '/_mas_internal_media/',
];

export const DENIED_EXACT_PATHS: ReadonlySet<string> = new Set([
  '/',
  '/index.html',
  '/sw.js',
  '/manifest.webmanifest',
  '/theme-init.js',
]);

const SENSITIVE_QUERY_KEYS = new Set(['token', 'ticket', 'key', 'secret', 'auth', 'password', 'session', 'code']);

export interface StaticCacheRequestCheckInput {
  url: URL | string;
  origin: string;
  method?: string;
  mode?: string;
  acceptHeader?: string | null;
  hasAuthHeader?: boolean;
}

export function shouldCacheStaticRequest(input: StaticCacheRequestCheckInput): boolean {
  const method = (input.method ?? 'GET').toUpperCase();
  if (method !== 'GET') return false;
  if (input.hasAuthHeader) return false;
  if (input.mode === 'navigate') return false;
  if (input.acceptHeader && input.acceptHeader.toLowerCase().includes('text/html')) return false;

  let parsedUrl: URL;
  try {
    parsedUrl = input.url instanceof URL ? input.url : new URL(input.url, input.origin);
  } catch {
    return false;
  }

  if (parsedUrl.origin !== input.origin) return false;

  const pathname = parsedUrl.pathname;
  if (DENIED_EXACT_PATHS.has(pathname) || pathname.endsWith('.html')) return false;
  if (DENIED_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return false;

  for (const key of parsedUrl.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
      return false;
    }
  }

  if (pathname.startsWith('/assets/')) {
    return true;
  }
  return STATIC_ICON_ALLOWLIST.has(pathname);
}

export function shouldCacheStaticResponse(response: { ok: boolean; status: number; type: string } | null | undefined): boolean {
  if (!response) return false;
  return response.ok === true && response.status === 200 && response.type === 'basic';
}
