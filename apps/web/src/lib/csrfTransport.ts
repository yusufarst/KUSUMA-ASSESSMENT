/**
 * F44 — same-origin CSRF header for state-changing backend requests.
 *
 * Contract (apps/server `assertCsrfIfCookieTransport`, accepted SL3 G13): whenever a mutating request (POST/PUT/PATCH/DELETE)
 * to the school backend carries ANY `Cookie` header, the server requires (a) an allowed `Origin` and (b) an explicit custom
 * `X-CSRF-Token` header (>= 8 characters). Authentication here is Bearer-only (the server never issues cookies), but a browser
 * attaches every cookie stored for the HOST — cookies are NOT isolated by port or by application — so unrelated cookies
 * (other local apps on 127.0.0.1, parent-domain cookies of a school site) make perfectly valid Bearer requests fail with
 * "Header verifikasi CSRF diperlukan saat menggunakan transportasi cookie." (the student was left with a server session the
 * browser never stored).
 *
 * The client therefore ALWAYS sends the custom header on mutating same-origin `/api/*` and `/functions/*` requests. The header
 * cannot be forged cross-site without CORS approval, which is exactly the property the server relies on. Nothing is weakened:
 * the server-side Origin check, SAS, Bearer validation and RBAC are untouched. The header is never added to cross-origin
 * requests (no CORS pre-flight change, no token leakage) and carries no secret (random per page load).
 */

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
export const CSRF_HEADER_NAME = 'X-CSRF-Token';
const BACKEND_PATH_PREFIXES = ['/api/', '/functions/'] as const;

let pageToken: string | null = null;

function newToken(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Random, non-secret, stable for the lifetime of the page. */
export function getPageCsrfToken(): string {
  if (!pageToken) pageToken = newToken();
  return pageToken;
}

export function requestNeedsCsrfHeader(method: string, rawUrl: string, pageOrigin: string): boolean {
  if (!MUTATING_METHODS.has(method.toUpperCase())) return false;
  let u: URL;
  try {
    u = new URL(rawUrl, pageOrigin);
  } catch {
    return false;
  }
  if (u.origin !== pageOrigin) return false;
  return BACKEND_PATH_PREFIXES.some((p) => u.pathname.startsWith(p));
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Returns a fetch that adds the CSRF header where the contract requires it (pure; used by install and by tests). */
export function createCsrfAwareFetch(nativeFetch: FetchLike, pageOrigin: string): FetchLike {
  return (input, init) => {
    const isRequest = typeof Request !== 'undefined' && input instanceof Request;
    const method = (init?.method ?? (isRequest ? (input as Request).method : 'GET')).toUpperCase();
    const url = isRequest ? (input as Request).url : input instanceof URL ? input.href : String(input);
    if (!requestNeedsCsrfHeader(method, url, pageOrigin)) return nativeFetch(input, init);
    const headers = new Headers(init?.headers ?? (isRequest ? (input as Request).headers : undefined));
    if (!headers.has(CSRF_HEADER_NAME)) headers.set(CSRF_HEADER_NAME, getPageCsrfToken());
    return nativeFetch(input, { ...init, headers });
  };
}

let installed = false;

/** Idempotent; call once before the app renders. */
export function installCsrfTransport(): void {
  if (installed || typeof window === 'undefined' || typeof window.fetch !== 'function') return;
  installed = true;
  const native = window.fetch.bind(window) as FetchLike;
  window.fetch = createCsrfAwareFetch(native, window.location.origin) as typeof window.fetch;
}
