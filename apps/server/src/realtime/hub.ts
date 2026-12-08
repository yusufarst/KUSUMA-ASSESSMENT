import pg from 'pg';
import type { ValidateSessionPayload } from '../auth/internalAuthDb.js';
import type { AuthenticatedContext } from '../auth/service.js';
import { AuthServiceError, type AccountEnv, type VerifiedAuthSession } from '../auth/types.js';

/**
 * SL5 realtime hub — Server-Sent Events over the durable PostgreSQL outbox.
 *
 * Delivery model (lowest overhead on the approved local stack, no Redis/paid service):
 *   - Every event comes from `rpc_sl5_fetch_realtime_events`, executed under the subscriber's OWN verified live session
 *     (SAS re-validated, channel authorization + environment isolation re-checked on every fetch).
 *   - Wake-ups: PostgreSQL LISTEN/NOTIFY (`mas_v4_realtime_outbox`, channel name only, emitted after COMMIT) plus a
 *     bounded periodic fallback fetch per stream, so a lost notification only delays — never loses — events.
 *   - Cursor `(tx_xid8, id)` is gap-free (rows are only delivered once every older transaction has finished) and is
 *     sent as the SSE `id`, so reconnect with `Last-Event-ID` resumes exactly; duplicates are suppressed.
 *   - Bounded: max streams, max streams per session, max batches per wake, write backpressure (slow consumers are
 *     disconnected and catch up on reconnect), keepalive comments without DB access.
 */

export interface RealtimeEventRow {
  id: number;
  cursor: string;
  channel_name: string;
  event_name: string;
  payload: unknown;
  created_at: string;
}

export interface RealtimeFetchResult {
  events: RealtimeEventRow[];
  nextCursor: string;
  hasMore: boolean;
  resyncRequired: boolean;
  /** Committed events of this channel are held back by an older in-flight transaction (re-poll shortly). */
  pendingBehindHorizon?: boolean;
  /** The supplied cursor was not issued by this cluster history (e.g. logical restore): adopt nextCursor as-is. */
  cursorReset?: boolean;
}

export type RealtimeFetcher = (args: {
  authCtx: AuthenticatedContext | { claimContext: ValidateSessionPayload };
  channel: string;
  cursor: string;
  limit: number;
  onSessionVerified?: (session: VerifiedAuthSession) => void;
}) => Promise<RealtimeFetchResult>;

export interface RealtimeBatchSessionDescriptor {
  userId: string;
  sessionId: string;
  authVersion: number;
  sessionVersion: number;
  accountEnv: AccountEnv;
  role: string;
}

export type RealtimeBatchSessionValidator = (
  sessions: RealtimeBatchSessionDescriptor[]
) => Promise<string[]>;

export interface SseSink {
  write(chunk: string): boolean;
  end(): void;
  isClosed(): boolean;
  onDrain(cb: () => void): void;
}

export interface RealtimeHubOptions {
  fetcher: RealtimeFetcher;
  sessionBatchValidator?: RealtimeBatchSessionValidator;
  maxStreams?: number;
  maxStreamsPerSession?: number;
  keepaliveMs?: number;
  staffRevalidateMs?: number;
  studentRevalidateMs?: number;
  fallbackFetchMs?: number;
  batchValidateIntervalMs?: number;
  staffSessionCheckMs?: number;
  studentSessionCheckMs?: number;
  notifyJitterMinMs?: number;
  notifyJitterMaxMs?: number;
  maxBatchesPerWake?: number;
  batchLimit?: number;
  reservedStaffStreams?: number;
  maxConsecutiveErrors?: number;
  random?: () => number;
  onChannelNotify?: (channel: string) => void;
  onWakeAll?: () => void;
}

interface Subscription {
  id: number;
  authCtx: AuthenticatedContext;
  sessionKey: string;
  userId: string;
  role: string;
  channel: string;
  cursor: string;
  sink: SseSink;
  pumping: boolean;
  pendingWake: boolean;
  blocked: boolean;
  blockedSinceMs: number;
  consecutiveErrors: number;
  delivered: number;
  lastValidatedAtMs: number;
  revalidateTimer: ReturnType<typeof setTimeout> | null;
  jitterTimer: ReturnType<typeof setTimeout> | null;
  keepaliveTimer: ReturnType<typeof setInterval> | null;
  horizonTimer: ReturnType<typeof setTimeout> | null;
  horizonRetries: number;
  closed: boolean;
}

export class RealtimeHubError extends Error {
  readonly code: string;
  readonly statusCode: number;
  constructor(code: string, statusCode: number, message: string) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export const CURSOR_REGEX = /^(\d{1,19}):(\d{1,19})$/;

export function compareCursors(a: string, b: string): number {
  const ma = CURSOR_REGEX.exec(a);
  const mb = CURSOR_REGEX.exec(b);
  if (!ma || !mb) return 0;
  const ax = BigInt(ma[1]!);
  const bx = BigInt(mb[1]!);
  if (ax !== bx) return ax < bx ? -1 : 1;
  const ai = BigInt(ma[2]!);
  const bi = BigInt(mb[2]!);
  if (ai !== bi) return ai < bi ? -1 : 1;
  return 0;
}

export function formatSseEvent(eventName: string, data: unknown, id?: string): string {
  const safeEvent = eventName.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'message';
  const json = JSON.stringify(data).replace(/\r?\n/g, ' ');
  return `${id ? `id: ${id}\n` : ''}event: ${safeEvent}\ndata: ${json}\n\n`;
}

export class RealtimeHub {
  private readonly fetcher: RealtimeFetcher;
  private readonly sessionBatchValidator: RealtimeBatchSessionValidator | undefined;
  readonly maxStreams: number;
  readonly maxStreamsPerSession: number;
  readonly reservedStaffStreams: number;
  private readonly keepaliveMs: number;
  private readonly staffRevalidateMs: number;
  private readonly studentRevalidateMs: number;
  private readonly fallbackFetchMs: number;
  private readonly batchValidateIntervalMs: number;
  private readonly staffSessionCheckMs: number;
  private readonly studentSessionCheckMs: number;
  private readonly notifyJitterMinMs: number;
  private readonly notifyJitterMaxMs: number;
  private readonly maxBatchesPerWake: number;
  private readonly batchLimit: number;
  private readonly maxConsecutiveErrors: number;
  private readonly random: () => number;
  private readonly onChannelNotifyCb: ((channel: string) => void) | undefined;
  private readonly onWakeAllCb: (() => void) | undefined;
  private readonly subs = new Map<number, Subscription>();
  private readonly byChannel = new Map<string, Set<number>>();
  private readonly bySession = new Map<string, number>();
  private batchTimer: ReturnType<typeof setInterval> | null = null;
  private batchInFlight = false;
  private nextId = 1;
  private closed = false;
  private wakeListeners: Array<() => void> = [];
  totalDelivered = 0;
  totalDuplicatesSuppressed = 0;
  totalDisconnectsBackpressure = 0;
  totalRevoked = 0;
  batchValidationsRun = 0;

  constructor(options: RealtimeHubOptions) {
    this.fetcher = options.fetcher;
    this.sessionBatchValidator = options.sessionBatchValidator;
    this.maxStreams = Math.max(1, options.maxStreams ?? 700);
    this.maxStreamsPerSession = Math.max(1, options.maxStreamsPerSession ?? 2);
    this.keepaliveMs = Math.max(1_000, options.keepaliveMs ?? 15_000);
    this.staffRevalidateMs = Math.max(250, options.staffRevalidateMs ?? 10_000);
    this.studentRevalidateMs = Math.max(250, options.studentRevalidateMs ?? 20_000);
    this.fallbackFetchMs = Math.max(1_000, options.fallbackFetchMs ?? 120_000);
    this.batchValidateIntervalMs = Math.max(100, options.batchValidateIntervalMs ?? 10_000);
    this.staffSessionCheckMs = Math.max(100, options.staffSessionCheckMs ?? 10_000);
    this.studentSessionCheckMs = Math.max(100, options.studentSessionCheckMs ?? 20_000);
    this.notifyJitterMinMs = Math.max(0, options.notifyJitterMinMs ?? 50);
    this.notifyJitterMaxMs = Math.max(this.notifyJitterMinMs, options.notifyJitterMaxMs ?? 350);
    this.maxBatchesPerWake = Math.max(1, options.maxBatchesPerWake ?? 5);
    this.batchLimit = Math.max(1, Math.min(200, options.batchLimit ?? 100));
    const defaultReserved = this.maxStreams >= 20 ? Math.min(100, Math.floor(this.maxStreams * 0.15)) : 0;
    const requestedReserved = options.reservedStaffStreams ?? defaultReserved;
    this.reservedStaffStreams =
      this.maxStreams > 1 ? Math.max(0, Math.min(this.maxStreams - 1, requestedReserved)) : 0;
    this.maxConsecutiveErrors = Math.max(1, options.maxConsecutiveErrors ?? 3);
    this.random = options.random ?? Math.random;
    this.onChannelNotifyCb = options.onChannelNotify;
    this.onWakeAllCb = options.onWakeAll;
  }

  /** Lets the owner start the LISTEN connection lazily on first attach. */
  onFirstAttach(cb: () => void): void {
    this.wakeListeners.push(cb);
  }

  assertCapacity(sessionKey: string, role?: string): void {
    if (this.closed) throw new RealtimeHubError('REALTIME_UNAVAILABLE', 503, 'Layanan realtime sedang dimatikan.');
    const isStudent = role === 'SISWA';
    const effectiveMaxStreams = isStudent
      ? Math.max(1, this.maxStreams - this.reservedStaffStreams)
      : this.maxStreams;
    if (this.subs.size >= effectiveMaxStreams) {
      throw new RealtimeHubError('REALTIME_CAPACITY_REACHED', 503, 'Kapasitas koneksi realtime penuh; gunakan pembaruan berkala.');
    }
    if ((this.bySession.get(sessionKey) ?? 0) >= this.maxStreamsPerSession) {
      throw new RealtimeHubError('REALTIME_SESSION_STREAM_LIMIT', 429, 'Terlalu banyak koneksi realtime untuk sesi ini.');
    }
  }

  attach(args: { authCtx: AuthenticatedContext; channel: string; cursor: string; sink: SseSink }): number {
    this.assertCapacity(args.authCtx.session.sessionId, args.authCtx.session.role);
    const id = this.nextId;
    this.nextId += 1;
    const sub: Subscription = {
      id,
      authCtx: args.authCtx,
      sessionKey: args.authCtx.session.sessionId,
      userId: args.authCtx.session.userId,
      role: args.authCtx.session.role,
      channel: args.channel,
      cursor: args.cursor,
      sink: args.sink,
      pumping: false,
      pendingWake: false,
      blocked: false,
      blockedSinceMs: 0,
      consecutiveErrors: 0,
      delivered: 0,
      lastValidatedAtMs: Date.now(),
      revalidateTimer: null,
      jitterTimer: null,
      keepaliveTimer: null,
      horizonTimer: null,
      horizonRetries: 0,
      closed: false,
    };
    const firstAttach = this.subs.size === 0;
    this.subs.set(id, sub);
    let set = this.byChannel.get(sub.channel);
    if (!set) {
      set = new Set<number>();
      this.byChannel.set(sub.channel, set);
    }
    set.add(id);
    this.bySession.set(sub.sessionKey, (this.bySession.get(sub.sessionKey) ?? 0) + 1);
    sub.sink.onDrain(() => {
      if (sub.closed) return;
      sub.blocked = false;
      this.wake(sub);
    });
    sub.keepaliveTimer = setInterval(() => this.keepalive(sub), this.keepaliveMs);
    sub.keepaliveTimer.unref?.();
    this.scheduleRevalidate(sub);
    this.ensureBatchValidatorLoop();
    if (firstAttach) {
      for (const cb of this.wakeListeners) cb();
    }
    return id;
  }

  private scheduleRevalidate(sub: Subscription): void {
    if (sub.closed) return;
    // FD-PERF-02: When batched session validator handles SAS revocation at 10s/20s, slow fallback fetch avoids idle DB storms.
    const base = this.sessionBatchValidator
      ? this.fallbackFetchMs
      : sub.role === 'SISWA'
        ? this.studentRevalidateMs
        : this.staffRevalidateMs;
    const jitter = 0.85 + this.random() * 0.3;
    sub.revalidateTimer = setTimeout(() => {
      sub.revalidateTimer = null;
      this.wake(sub);
      this.scheduleRevalidate(sub);
    }, Math.round(base * jitter));
    sub.revalidateTimer.unref?.();
  }

  private ensureBatchValidatorLoop(): void {
    if (!this.sessionBatchValidator || this.batchTimer || this.closed || this.subs.size === 0) return;
    this.batchTimer = setInterval(() => {
      void this.runBatchSessionValidation();
    }, this.batchValidateIntervalMs);
    this.batchTimer.unref?.();
  }

  async runBatchSessionValidation(nowMs = Date.now()): Promise<number> {
    if (!this.sessionBatchValidator || this.closed || this.batchInFlight || this.subs.size === 0) {
      return 0;
    }
    const dueBySession = new Map<string, RealtimeBatchSessionDescriptor>();
    for (const sub of this.subs.values()) {
      if (sub.closed) continue;
      const maxAge = sub.role === 'SISWA' ? this.studentSessionCheckMs : this.staffSessionCheckMs;
      if (nowMs - sub.lastValidatedAtMs < maxAge) continue;
      if (!dueBySession.has(sub.sessionKey)) {
        dueBySession.set(sub.sessionKey, {
          userId: sub.authCtx.claimContext.userId,
          sessionId: sub.authCtx.claimContext.sessionId,
          authVersion: sub.authCtx.claimContext.authVersion,
          sessionVersion: sub.authCtx.claimContext.sessionVersion,
          accountEnv: sub.authCtx.claimContext.accountEnv,
          role: sub.role,
        });
      }
    }
    if (dueBySession.size === 0) return 0;
    this.batchInFlight = true;
    try {
      this.batchValidationsRun += 1;
      const batch = [...dueBySession.values()];
      const invalidIds = await this.sessionBatchValidator(batch);
      const invalidSet = new Set(invalidIds.map((id) => id.trim().toLowerCase()).filter(Boolean));
      const checkedAt = Date.now();
      for (const sub of this.subs.values()) {
        if (dueBySession.has(sub.sessionKey)) {
          if (invalidSet.has(sub.sessionKey.toLowerCase())) {
            this.revokeStreamInternal(sub, 'SESSION_FENCED_OR_REVOKED');
          } else {
            sub.lastValidatedAtMs = checkedAt;
          }
        }
      }
      return invalidSet.size;
    } catch {
      // Transient DB failure during batch validation: never kick healthy streams silently; retry on next tick.
      return 0;
    } finally {
      this.batchInFlight = false;
    }
  }

  private keepalive(sub: Subscription): void {
    if (sub.closed) return;
    if (sub.sink.isClosed()) {
      this.detach(sub.id);
      return;
    }
    if (sub.blocked) {
      if (Date.now() - sub.blockedSinceMs > 2 * this.keepaliveMs) {
        this.totalDisconnectsBackpressure += 1;
        this.detach(sub.id, true);
      }
      return;
    }
    if (!sub.sink.write(': keepalive\n\n')) {
      sub.blocked = true;
      sub.blockedSinceMs = Date.now();
    }
  }

  /** Wakes only a single newly attached stream instead of waking the entire channel. */
  wakeStream(id: number): void {
    const sub = this.subs.get(id);
    if (sub) this.wake(sub);
  }

  /** Immediately revokes and closes all SSE streams bound to a fenced/revoked session ID (zero post-revoke events). */
  revokeSession(sessionId: string, code = 'SESSION_FENCED_OR_REVOKED'): number {
    const norm = sessionId.trim().toLowerCase();
    if (!norm) return 0;
    let count = 0;
    for (const sub of [...this.subs.values()]) {
      if (sub.sessionKey.trim().toLowerCase() === norm) {
        this.revokeStreamInternal(sub, code);
        count += 1;
      }
    }
    return count;
  }

  /** Immediately revokes all SSE streams owned by a user ID (e.g. Admin revokeAll). */
  revokeUserSessions(userId: string, code = 'SESSION_FENCED_OR_REVOKED'): number {
    const norm = userId.trim().toLowerCase();
    if (!norm) return 0;
    let count = 0;
    for (const sub of [...this.subs.values()]) {
      if (sub.userId.trim().toLowerCase() === norm) {
        this.revokeStreamInternal(sub, code);
        count += 1;
      }
    }
    return count;
  }

  private revokeStreamInternal(sub: Subscription, code: string): void {
    if (sub.closed) return;
    this.totalRevoked += 1;
    this.write(sub, formatSseEvent('session_revoked', { code }));
    this.detach(sub.id, true);
  }

  notifyChannel(channel: string): void {
    try {
      this.onChannelNotifyCb?.(channel);
    } catch {
      // Never allow cache invalidation hook errors to interrupt SSE fan-out
    }
    const ids = this.byChannel.get(channel);
    if (!ids) return;
    if (ids.size <= 1 || this.notifyJitterMaxMs <= 0) {
      for (const id of ids) {
        const sub = this.subs.get(id);
        if (sub) this.wake(sub);
      }
      return;
    }
    const span = this.notifyJitterMaxMs - this.notifyJitterMinMs;
    for (const id of ids) {
      const sub = this.subs.get(id);
      if (!sub || sub.closed) continue;
      if (sub.jitterTimer) continue; // coalesced jitter wake already scheduled
      const delayMs = Math.round(this.notifyJitterMinMs + this.random() * span);
      if (delayMs <= 0) {
        this.wake(sub);
      } else {
        sub.jitterTimer = setTimeout(() => {
          sub.jitterTimer = null;
          if (!sub.closed) this.wake(sub);
        }, delayMs);
        sub.jitterTimer.unref?.();
      }
    }
  }

  /** Wakes all streams (e.g. after the LISTEN connection was re-established and notifications may have been missed). */
  wakeAll(): void {
    try {
      this.onWakeAllCb?.();
    } catch {
      // ignore hook error
    }
    for (const sub of this.subs.values()) this.wake(sub);
  }

  private wake(sub: Subscription): void {
    if (sub.closed || sub.blocked) return;
    if (sub.pumping) {
      sub.pendingWake = true;
      return;
    }
    void this.pump(sub);
  }

  /** Fetches & writes events for one stream (single-flight per stream, bounded batches). */
  private async pump(sub: Subscription): Promise<void> {
    if (sub.closed || sub.pumping) return;
    sub.pumping = true;
    let heldBehindHorizon: boolean;
    try {
      let batches = 0;
      let lastHasMore = false;
      do {
        sub.pendingWake = false;
        batches += 1;
        let res: RealtimeFetchResult;
        try {
          res = await this.fetcher({ authCtx: sub.authCtx, channel: sub.channel, cursor: sub.cursor, limit: this.batchLimit });
          sub.consecutiveErrors = 0;
          sub.lastValidatedAtMs = Date.now();
        } catch (err) {
          this.handleFetchError(sub, err);
          return;
        }
        if (sub.closed) return;
        if (res.resyncRequired) {
          this.write(sub, formatSseEvent('resync', {
            reason: res.cursorReset ? 'CURSOR_NOT_ISSUED_BY_THIS_SERVER' : 'CURSOR_OLDER_THAN_RETAINED_EVENTS',
            action: 'RELOAD_SNAPSHOT',
          }));
        }
        if (res.cursorReset) {
          sub.cursor = res.nextCursor;
        }
        for (const ev of res.events) {
          if (compareCursors(ev.cursor, sub.cursor) <= 0) {
            this.totalDuplicatesSuppressed += 1;
            continue;
          }
          if (!this.write(sub, formatSseEvent(ev.event_name, ev, ev.cursor))) {
            // Event written into the socket buffer; advance cursor but stop until drained.
            sub.cursor = ev.cursor;
            sub.delivered += 1;
            this.totalDelivered += 1;
            return;
          }
          sub.cursor = ev.cursor;
          sub.delivered += 1;
          this.totalDelivered += 1;
        }
        if (compareCursors(res.nextCursor, sub.cursor) > 0) {
          sub.cursor = res.nextCursor;
        }
        heldBehindHorizon = res.pendingBehindHorizon === true;
        lastHasMore = res.hasMore === true;
        if (!lastHasMore && !sub.pendingWake) break;
      } while (batches < this.maxBatchesPerWake && !sub.closed && !sub.blocked);
      if ((sub.pendingWake || lastHasMore) && !sub.closed && !sub.blocked) {
        setImmediate(() => this.wake(sub));
      } else if (heldBehindHorizon && !sub.closed && !sub.blocked) {
        this.scheduleHorizonRetry(sub);
      } else {
        sub.horizonRetries = 0;
      }
    } finally {
      sub.pumping = false;
    }
  }

  /**
   * Bounded short re-poll (100 ms doubling to 2 s, one timer per stream) while committed events are held back by an
   * older in-flight transaction, so delivery does not wait for the periodic fallback fetch.
   */
  private scheduleHorizonRetry(sub: Subscription): void {
    if (sub.closed || sub.horizonTimer) return;
    const delay = Math.min(2_000, 100 * 2 ** Math.min(sub.horizonRetries, 5));
    sub.horizonRetries += 1;
    sub.horizonTimer = setTimeout(() => {
      sub.horizonTimer = null;
      this.wake(sub);
    }, delay);
    sub.horizonTimer.unref?.();
  }

  private write(sub: Subscription, chunk: string): boolean {
    if (sub.closed || sub.sink.isClosed()) {
      this.detach(sub.id);
      return false;
    }
    const ok = sub.sink.write(chunk);
    if (!ok) {
      sub.blocked = true;
      sub.blockedSinceMs = Date.now();
    }
    return ok;
  }

  private handleFetchError(sub: Subscription, err: unknown): void {
    const pgCode = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    if (err instanceof AuthServiceError) {
      this.totalRevoked += 1;
      this.write(sub, formatSseEvent('session_revoked', { code: err.code }));
      this.detach(sub.id, true);
      return;
    }
    if (pgCode === '42501') {
      this.write(sub, formatSseEvent('forbidden', { code: 'REALTIME_CHANNEL_FORBIDDEN' }));
      this.detach(sub.id, true);
      return;
    }
    sub.consecutiveErrors += 1;
    if (sub.consecutiveErrors >= this.maxConsecutiveErrors) {
      this.write(sub, formatSseEvent('retry', { code: 'REALTIME_UPSTREAM_BUSY', retry_after_ms: 5_000 }));
      this.detach(sub.id, true);
    }
  }

  detach(id: number, endSink = false): void {
    const sub = this.subs.get(id);
    if (!sub) return;
    sub.closed = true;
    if (sub.revalidateTimer) clearTimeout(sub.revalidateTimer);
    if (sub.jitterTimer) clearTimeout(sub.jitterTimer);
    if (sub.keepaliveTimer) clearInterval(sub.keepaliveTimer);
    if (sub.horizonTimer) clearTimeout(sub.horizonTimer);
    this.subs.delete(id);
    const set = this.byChannel.get(sub.channel);
    if (set) {
      set.delete(id);
      if (set.size === 0) this.byChannel.delete(sub.channel);
    }
    const n = (this.bySession.get(sub.sessionKey) ?? 1) - 1;
    if (n <= 0) this.bySession.delete(sub.sessionKey);
    else this.bySession.set(sub.sessionKey, n);
    if (endSink && !sub.sink.isClosed()) {
      try {
        sub.sink.end();
      } catch {
        // socket already gone; nothing else to release
      }
    }
    if (this.subs.size === 0 && this.batchTimer) {
      clearInterval(this.batchTimer);
      this.batchTimer = null;
    }
  }

  close(): void {
    this.closed = true;
    if (this.batchTimer) {
      clearInterval(this.batchTimer);
      this.batchTimer = null;
    }
    for (const id of [...this.subs.keys()]) this.detach(id, true);
  }

  stats(): Record<string, number> {
    let horizonWaiting = 0;
    for (const sub of this.subs.values()) if (sub.horizonTimer) horizonWaiting += 1;
    return {
      streams: this.subs.size,
      horizonWaitingStreams: horizonWaiting,
      channels: this.byChannel.size,
      sessions: this.bySession.size,
      maxStreams: this.maxStreams,
      totalDelivered: this.totalDelivered,
      totalDuplicatesSuppressed: this.totalDuplicatesSuppressed,
      totalDisconnectsBackpressure: this.totalDisconnectsBackpressure,
      totalRevoked: this.totalRevoked,
      batchValidationsRun: this.batchValidationsRun,
    };
  }
}

/**
 * Dedicated LISTEN connection (runtime role, no SET ROLE, no queries other than LISTEN). Reconnects with bounded
 * backoff; after every (re)connect all streams are woken so any missed notification is caught up via cursors.
 */
export class PgOutboxNotificationListener {
  private client: pg.Client | null = null;
  private stopped = true;
  private backoffMs = 1_000;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  state: 'IDLE' | 'CONNECTING' | 'LISTENING' | 'RECONNECT_WAIT' = 'IDLE';

  constructor(
    private readonly connection: { host: string; port: number; database: string; user: string; password: string },
    private readonly hub: RealtimeHub
  ) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.state = 'CONNECTING';
    const client = new pg.Client({
      ...this.connection,
      application_name: 'mas-v4-sl5-realtime-listener',
      connectionTimeoutMillis: 5_000,
    });
    client.on('notification', (msg) => {
      if (msg.channel === 'mas_v4_realtime_outbox' && typeof msg.payload === 'string' && msg.payload.length > 0 && msg.payload.length <= 1000) {
        this.hub.notifyChannel(msg.payload);
      }
    });
    client.on('error', () => this.scheduleReconnect());
    client.on('end', () => this.scheduleReconnect());
    try {
      await client.connect();
      await client.query('LISTEN mas_v4_realtime_outbox');
      if (this.stopped) {
        await client.end().catch(() => undefined);
        return;
      }
      this.client = client;
      this.state = 'LISTENING';
      this.backoffMs = 1_000;
      this.hub.wakeAll();
    } catch {
      try {
        await client.end();
      } catch {
        // connection never established
      }
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.client = null;
    this.state = 'RECONNECT_WAIT';
    const delay = this.backoffMs;
    this.backoffMs = Math.min(30_000, this.backoffMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.state = 'IDLE';
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const c = this.client;
    this.client = null;
    if (c) {
      try {
        await c.end();
      } catch {
        // already closed
      }
    }
  }
}
