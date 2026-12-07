import { CLIENT_BUILD_VERSION, INSFORGE_PUBLIC_CONFIG, fetchWithSingleFlightAuthRetry } from '@/lib/insforge';

/**
 * SL6 — fetch-based SSE client for `GET /api/realtime/stream` (apps/server/src/realtime/routes.ts).
 *
 * `EventSource` cannot send an `Authorization` header and the server never accepts tokens in URLs, so the stream is read
 * with `fetch` + `ReadableStream`. It resumes with `Last-Event-ID`, backs off with jitter after failures, treats a 404/405
 * as "backend has no realtime" (legacy InsForge) and a 403 as "not allowed" (both stop for good), and never keeps a
 * connection while the browser is offline.
 *
 * Events are only HINTS: callers must fetch authoritative state (e.g. the revision-notice list) in response. Nothing in
 * an event payload is rendered.
 */

export type RealtimeStreamStatus = 'CONNECTING' | 'OPEN' | 'RECONNECTING' | 'CLOSED' | 'UNAVAILABLE';

export interface RealtimeStreamEvent {
  /** SSE `event:` name (e.g. `question_revised`, `resync`). */
  event: string;
  /** SSE `id:` (server cursor), when present. */
  id: string | null;
  data: unknown;
}

export interface RealtimeStreamOptions {
  channel: string;
  getAccessToken: () => string | null;
  onEvent: (event: RealtimeStreamEvent) => void;
  onStatus?: (status: RealtimeStreamStatus) => void;
  /** Test seam: replaces `fetch`. */
  fetchImpl?: typeof fetch;
  random?: () => number;
  isOnline?: () => boolean;
  /** Test seam: replaces `setTimeout` for backoff waits. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface RealtimeStreamHandle {
  close: () => void;
  /** Immediately retries when the stream is waiting out a backoff (e.g. after the `online` event). */
  nudge: () => void;
}

const CHANNEL_RE = /^(?:exam_session:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}|attempt_control:[0-9a-fA-F-]{36})$/;
const MAX_FRAME_CHARS = 64 * 1024;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 30_000;
const HEALTHY_STREAM_MIN_MS = 10_000;

export function computeStreamBackoffMs(failures: number, random: () => number = Math.random): number {
  const nominal = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, Math.min(10, failures - 1)));
  const r = Math.min(1, Math.max(0, random()));
  return Math.round(nominal * (0.8 + r * 0.4));
}

export function parseRetryAfterMs(headerVal: string | null | undefined): number | null {
  const clean = String(headerVal ?? '').trim();
  if (!clean || !/^\d+(?:\.\d+)?$/.test(clean)) return null;
  const seconds = Number(clean);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.min(60_000, Math.max(1_000, Math.round(seconds * 1000)));
}

/** Incremental SSE frame parser (exported for tests). Feed decoded text; returns completed frames. */
export class SseFrameParser {
  private buffer = '';

  push(chunk: string): RealtimeStreamEvent[] {
    this.buffer += chunk.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (this.buffer.length > MAX_FRAME_CHARS * 4) this.buffer = this.buffer.slice(-MAX_FRAME_CHARS);
    const out: RealtimeStreamEvent[] = [];
    let idx = this.buffer.indexOf('\n\n');
    while (idx >= 0) {
      const frame = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      const parsed = parseFrame(frame);
      if (parsed) out.push(parsed);
      idx = this.buffer.indexOf('\n\n');
    }
    return out;
  }
}

function parseFrame(frame: string): RealtimeStreamEvent | null {
  if (frame.length > MAX_FRAME_CHARS) return null;
  let event = 'message';
  let id: string | null = null;
  const data: string[] = [];
  for (const line of frame.split('\n')) {
    if (!line || line.startsWith(':')) continue; // keepalive / comment
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value.slice(0, 64) || 'message';
    else if (field === 'id') id = value.slice(0, 200);
    else if (field === 'data') data.push(value);
  }
  if (data.length === 0 && event === 'message') return null;
  let parsedData: unknown = null;
  if (data.length > 0) {
    try {
      parsedData = JSON.parse(data.join('\n'));
    } catch {
      parsedData = null;
    }
  }
  return { event, id, data: parsedData };
}

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = globalThis.setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        globalThis.clearTimeout(t);
        resolve();
      },
      { once: true }
    );
  });

export function openRealtimeStream(opts: RealtimeStreamOptions): RealtimeStreamHandle {
  const controller = new AbortController();
  let closed = false;
  let lastEventId: string | null = null;
  let wake: (() => void) | null = null;
  const random = opts.random ?? Math.random;
  const online = opts.isOnline ?? (() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
  const sleep = opts.sleep ?? defaultSleep;
  const doFetch = opts.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  let status: RealtimeStreamStatus = 'CONNECTING';
  const setStatus = (next: RealtimeStreamStatus) => {
    if (status === next) return;
    status = next;
    opts.onStatus?.(next);
  };

  if (!CHANNEL_RE.test(opts.channel)) {
    queueMicrotask(() => setStatus('UNAVAILABLE'));
    return { close: () => undefined, nudge: () => undefined };
  }

  const waitFor = async (ms: number) => {
    await Promise.race([
      sleep(ms, controller.signal),
      new Promise<void>((resolve) => {
        wake = resolve;
      }),
    ]);
    wake = null;
  };

  const run = async () => {
    let failures = 0;
    while (!closed) {
      if (!online()) {
        setStatus('RECONNECTING');
        await waitFor(5_000);
        continue;
      }
      const token = opts.getAccessToken();
      if (!token) {
        setStatus('CLOSED');
        return;
      }
      let opened = false;
      let openedAt = 0;
      let retryAfterMs: number | null = null;
      try {
        const url = `${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/realtime/stream?channel=${encodeURIComponent(opts.channel)}`;
        const { res } = await fetchWithSingleFlightAuthRetry(
          token,
          (bearer) =>
            doFetch(url, {
              method: 'GET',
              headers: {
                Accept: 'text/event-stream',
                Authorization: `Bearer ${bearer}`,
                'Cache-Control': 'no-store',
                'X-Client-Build': CLIENT_BUILD_VERSION,
                ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}),
              },
              signal: controller.signal,
            }),
          { transientRetries: 1 }
        );
        if (res.status === 426) {
          opts.onEvent({ event: 'client_build_outdated', id: null, data: null });
          setStatus('UNAVAILABLE');
          return;
        }
        if (res.status === 404 || res.status === 405 || res.status === 403) {
          // Legacy backend without realtime, or a channel this account may not read: do not retry.
          setStatus('UNAVAILABLE');
          return;
        }
        if (res.status === 429 || res.status === 503) {
          retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after') ?? null);
          throw new Error(`HTTP ${res.status}`);
        }
        if (res.status !== 200 || !res.body) throw new Error(`HTTP ${res.status}`);
        opened = true;
        openedAt = Date.now();
        setStatus('OPEN');
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const parser = new SseFrameParser();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const ev of parser.push(decoder.decode(value, { stream: true }))) {
            if (ev.id) lastEventId = ev.id;
            if (ev.event === 'resync') lastEventId = null;
            opts.onEvent(ev);
          }
        }
      } catch {
        if (closed) return;
      }
      if (closed) return;
      // A stream that lived long enough counts as healthy; one that ends within seconds keeps backing off (no reconnect storms).
      failures = opened && Date.now() - openedAt >= HEALTHY_STREAM_MIN_MS ? 1 : failures + 1;
      setStatus('RECONNECTING');
      const delayMs = Math.max(computeStreamBackoffMs(failures, random), retryAfterMs ?? 0);
      await waitFor(delayMs);
    }
  };

  void run().finally(() => {
    if (closed) setStatus('CLOSED');
  });

  return {
    close: () => {
      closed = true;
      controller.abort();
      wake?.();
      setStatus('CLOSED');
    },
    nudge: () => wake?.(),
  };
}
