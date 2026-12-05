import { sendWithAcx, type AcxRequestKind } from '@/lib/acx/acxClient';
import {
  INSFORGE_PUBLIC_CONFIG,
  InsforgeApiError,
  fetchWithSingleFlightAuthRetry,
  throwApiErrorFromResponse,
} from '@/lib/insforge';

/**
 * SL6 shared HTTP helper for the school-local SL5 endpoints (`/api/lcr/*`, `/api/scoring/*`, `/api/realtime/*`,
 * `/api/exam/*`). Reuses the single-flight token refresh, the Indonesian error translation and the ACX adaptor.
 *
 * - GET requests never carry ACX headers.
 * - Mutations carry X-Action-Confirmed + a deterministic Idempotency-Key when issued inside a confirmed scope
 *   (`runConfirmedStaffAction`); otherwise a server 428 challenge is answered through the ACX host.
 * - A 404 from a backend that does not implement the SL5 endpoint (legacy InsForge) is reported as
 *   `Sl5EndpointUnavailableError` so callers can degrade gracefully instead of crashing.
 */
export class Sl5EndpointUnavailableError extends Error {
  readonly code = 'SL5_ENDPOINT_UNAVAILABLE';
  constructor(path: string) {
    super(`Fitur ini belum tersedia pada server yang sedang dipakai (${path}).`);
    this.name = 'Sl5EndpointUnavailableError';
  }
}

export interface Sl5RequestOptions {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Path beginning with `/api/` or `/functions/`, including any query string. */
  path: string;
  accessToken: string;
  body?: unknown;
  /** Transport retries for transient failures (same idempotency key on every retry). Default 1 for mutations, 2 for GET. */
  transientRetries?: number;
  /** ACX descriptor kind for mutations (default 'RPC'). */
  acxKind?: AcxRequestKind;
  /** Optional row count for the ACX confirmation text. */
  rowCount?: number;
  signal?: AbortSignal;
}

function isSafePath(path: string): boolean {
  return /^\/(api|functions)\/[A-Za-z0-9/_\-.?=&%:,]+$/.test(path) && !path.includes('..');
}

export async function sl5Request<T>(opts: Sl5RequestOptions): Promise<T> {
  if (!isSafePath(opts.path)) throw new Error('Alamat permintaan tidak valid.');
  const url = `${INSFORGE_PUBLIC_CONFIG.baseUrl}${opts.path}`;
  const serialized = opts.body === undefined ? '' : JSON.stringify(opts.body);
  const isRead = opts.method === 'GET';

  const perform = async (acxHeaders: Record<string, string>) => {
    const out = await fetchWithSingleFlightAuthRetry(
      opts.accessToken,
      (bearer) =>
        fetch(url, {
          method: opts.method,
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${bearer}`,
            ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...acxHeaders,
          },
          ...(opts.body !== undefined ? { body: serialized } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
        }),
      { transientRetries: opts.transientRetries ?? (isRead ? 2 : 1) }
    );
    const text = await out.res.text().catch(() => '');
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { message: text.slice(0, 300) };
      }
    }
    return { ...out, status: out.res.status, body: parsed, readBody: async () => parsed };
  };

  const result = isRead
    ? await perform({})
    : await sendWithAcx(
        {
          kind: opts.acxKind ?? 'RPC',
          method: opts.method,
          target: opts.path.split('?')[0] ?? opts.path,
          ...(typeof opts.rowCount === 'number' ? { rowCount: opts.rowCount } : {}),
        },
        `${opts.path}\n${serialized}`,
        perform
      );

  if (result.status === 404) {
    const code = String((result.body as { code?: unknown } | null)?.code ?? '');
    // Fastify's default 404 (route not registered) => endpoint unavailable on this backend.
    if (!code || code === 'FST_ERR_NOT_FOUND' || code === 'HTTP_404') {
      throw new Sl5EndpointUnavailableError(opts.path.split('?')[0] ?? opts.path);
    }
  }
  if (!result.res.ok) {
    throwApiErrorFromResponse(result.res, result.body, result.refreshOutcome);
  }
  return result.body as T;
}

export function isSl5Unavailable(err: unknown): boolean {
  return err instanceof Sl5EndpointUnavailableError;
}

export function sl5ErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof InsforgeApiError) return err.userMessage || fallback;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}
