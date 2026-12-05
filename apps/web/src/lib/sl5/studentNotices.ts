import { InsforgeApiError } from '@/lib/insforge';
import { isSl5Unavailable, sl5Request, type Sl5RequestOptions } from '@/lib/sl5/sl5Http';

/**
 * SL6 — student "Pembaruan soal" notices (owner requirement F30).
 *
 * Backend contract (apps/server/src/lcr/routes.ts, SL5_LCR_CLIENT_CONTRACT):
 *   GET  /api/lcr/attempts/:attemptId/notices          -> { notices: [...], unresolved_count, truncated }
 *   POST /api/lcr/attempts/:attemptId/notices/resolve  -> body { items: [{ notice_id, resolution, client_resolved_at, channel }] }
 * `ACKNOWLEDGED` ("Baik, saya mengerti") and `DISMISSED` (plain X) are distinct; the first resolution wins and is
 * idempotent per notice id on the server, so retries/replays are safe.
 *
 * This module is the pure, unit-testable core: response parsing (allow-listed fields only — the server text, keys,
 * revision kind or reasons are never rendered), the bounded queue state, display-number mapping, retry/poll timing
 * and a small controller that owns timers. Server state is authoritative; local "resolved" state is optimistic and
 * kept only until the server confirms.
 */

export const REVISION_NOTICE_TITLE = 'Pembaruan soal';
export const REVISION_NOTICE_ACK_LABEL = 'Baik, saya mengerti';
export const REVISION_NOTICE_CLOSE_LABEL = 'Tutup pemberitahuan pembaruan soal';

export function formatRevisionNoticeBody(displayNumber: number): string {
  return `Terdapat pembaruan pada soal nomor ${displayNumber}. Jawaban Anda tetap tersimpan.`;
}

export type RevisionNoticeResolution = 'ACKNOWLEDGED' | 'DISMISSED';
export type RevisionNoticeChannel = 'ONLINE' | 'OFFLINE_QUEUE';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TRACKED_IDS = 1000;
const MAX_RESOLVE_ITEMS_PER_CALL = 100;
/** Automatic resolve retries per notice before waiting for an explicit trigger (online, visible, poll, click). */
export const MAX_AUTO_RESOLVE_RETRIES = 8;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

export interface StudentRevisionNotice {
  noticeId: string;
  /** Question identity used to map to the number the student actually sees. Never rendered. */
  idSoal: string | null;
  /** Server-computed display number (fallback only). */
  serverDisplayNumber: number | null;
  createdAt: string | null;
  resolved: boolean;
}

function readNotice(raw: unknown): StudentRevisionNotice | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (!isUuid(o.notice_id)) return null;
  const idSoal = typeof o.id_soal === 'string' && o.id_soal.trim() && o.id_soal.length <= 128 ? o.id_soal.trim() : null;
  const dn = typeof o.display_number === 'number' ? o.display_number : Number.NaN;
  const serverDisplayNumber = Number.isInteger(dn) && dn >= 1 && dn <= 10_000 ? dn : null;
  const createdAt = typeof o.created_at === 'string' && o.created_at.length <= 40 ? o.created_at : null;
  const state = typeof o.state === 'string' ? o.state : '';
  const resolved =
    o.resolved === true ||
    state === 'ACKNOWLEDGED' ||
    state === 'DISMISSED' ||
    (typeof o.acknowledged_at === 'string' && o.acknowledged_at.length > 0) ||
    (typeof o.dismissed_at === 'string' && o.dismissed_at.length > 0);
  return { noticeId: o.notice_id.trim().toLowerCase(), idSoal, serverDisplayNumber, createdAt, resolved };
}

export interface ParsedNoticeList {
  notices: StudentRevisionNotice[];
  truncated: boolean;
}

/** Parses `GET .../notices`; unknown/forbidden fields are dropped (only identity, number, time and state are kept). */
export function parseNoticeListResponse(body: unknown): ParsedNoticeList {
  const obj = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const list = Array.isArray(obj.notices) ? obj.notices : [];
  const seen = new Set<string>();
  const notices: StudentRevisionNotice[] = [];
  for (const raw of list.slice(0, 500)) {
    const n = readNotice(raw);
    if (!n || seen.has(n.noticeId)) continue;
    seen.add(n.noticeId);
    notices.push(n);
  }
  return { notices, truncated: obj.truncated === true };
}

export interface ParsedResolveResult {
  noticeId: string;
  resolved: boolean;
}

/** Parses `POST .../notices/resolve` (`results[]`, one per requested item; first resolution wins). */
export function parseResolveResponse(body: unknown): ParsedResolveResult[] {
  const obj = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const list = Array.isArray(obj.results) ? obj.results : [];
  const out: ParsedResolveResult[] = [];
  for (const raw of list.slice(0, MAX_RESOLVE_ITEMS_PER_CALL)) {
    const n = readNotice(raw);
    if (n) out.push({ noticeId: n.noticeId, resolved: n.resolved });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Queue state (pure)
// ---------------------------------------------------------------------------------------------------------------

export interface PendingResolution {
  noticeId: string;
  resolution: RevisionNoticeResolution;
  clientResolvedAt: string;
  channel: RevisionNoticeChannel;
  failures: number;
  inFlight: boolean;
  /** A server call failed: the toast is shown again until a retry is confirmed. */
  failed: boolean;
  nextAttemptAtMs: number;
}

export interface NoticeQueueState {
  /** Unresolved notices known from the server (authoritative), by notice id. */
  notices: Readonly<Record<string, StudentRevisionNotice>>;
  /** Optimistic local resolutions awaiting server confirmation. */
  pending: Readonly<Record<string, PendingResolution>>;
  /** Server-confirmed resolved ids (insertion ordered, bounded) — guards against stale list responses. */
  confirmed: readonly string[];
}

export const EMPTY_NOTICE_QUEUE_STATE: NoticeQueueState = Object.freeze({
  notices: Object.freeze({}),
  pending: Object.freeze({}),
  confirmed: Object.freeze([]) as readonly string[],
});

function addConfirmed(confirmed: readonly string[], ids: readonly string[]): readonly string[] {
  if (ids.length === 0) return confirmed;
  const set = new Set(confirmed);
  const next = [...confirmed];
  for (const id of ids) {
    if (set.has(id)) continue;
    set.add(id);
    next.push(id);
  }
  return next.length > MAX_TRACKED_IDS ? next.slice(next.length - MAX_TRACKED_IDS) : next;
}

function omit<T>(rec: Readonly<Record<string, T>>, ids: Iterable<string>): Record<string, T> {
  const next: Record<string, T> = { ...rec };
  for (const id of ids) delete next[id];
  return next;
}

/** Merges an authoritative server list. Resolved notices are confirmed and never shown again. */
export function applyServerNoticeList(state: NoticeQueueState, list: ParsedNoticeList): NoticeQueueState {
  const confirmedSet = new Set(state.confirmed);
  const notices: Record<string, StudentRevisionNotice> = list.truncated ? { ...state.notices } : {};
  const newlyConfirmed: string[] = [];
  const serverIds = new Set<string>();
  for (const n of list.notices) {
    serverIds.add(n.noticeId);
    if (n.resolved) {
      newlyConfirmed.push(n.noticeId);
      delete notices[n.noticeId];
      continue;
    }
    if (confirmedSet.has(n.noticeId)) continue; // stale response (the server confirmed a resolution meanwhile)
    notices[n.noticeId] = n;
  }
  const pending: Record<string, PendingResolution> = {};
  for (const [id, p] of Object.entries(state.pending)) {
    if (newlyConfirmed.includes(id) || confirmedSet.has(id)) continue;
    // A notice unknown to a complete server list cannot be resolved; drop its local resolution (unless sending).
    if (!list.truncated && !serverIds.has(id) && !p.inFlight) continue;
    pending[id] = p;
  }
  return { notices, pending, confirmed: addConfirmed(state.confirmed, newlyConfirmed) };
}

/** Records the student's choice optimistically (hidden until the server confirms or a send fails). */
export function applyLocalResolution(
  state: NoticeQueueState,
  noticeId: string,
  resolution: RevisionNoticeResolution,
  opts: { nowMs: number; online: boolean }
): NoticeQueueState {
  const id = noticeId.toLowerCase();
  if (!state.notices[id] || state.confirmed.includes(id)) return state;
  const prev = state.pending[id];
  if (prev?.inFlight) {
    // Already being sent; the server keeps the first resolution anyway.
    return state;
  }
  const next: PendingResolution = {
    noticeId: id,
    resolution,
    clientResolvedAt: new Date(opts.nowMs).toISOString(),
    channel: opts.online ? 'ONLINE' : 'OFFLINE_QUEUE',
    failures: prev?.failures ?? 0,
    inFlight: false,
    failed: false,
    nextAttemptAtMs: opts.nowMs,
  };
  return { ...state, pending: { ...state.pending, [id]: next } };
}

/** Pending items to send now (bounded batch). `force` ignores backoff (online/visible/poll/click triggers). */
export function selectDueResolutions(state: NoticeQueueState, nowMs: number, force = false): PendingResolution[] {
  return Object.values(state.pending)
    .filter((p) => !p.inFlight && (force || p.nextAttemptAtMs <= nowMs))
    .sort((a, b) => a.clientResolvedAt.localeCompare(b.clientResolvedAt) || a.noticeId.localeCompare(b.noticeId))
    .slice(0, MAX_RESOLVE_ITEMS_PER_CALL);
}

export function markResolutionsInFlight(state: NoticeQueueState, ids: readonly string[]): NoticeQueueState {
  if (ids.length === 0) return state;
  const pending: Record<string, PendingResolution> = { ...state.pending };
  for (const id of ids) {
    const p = pending[id];
    if (p) pending[id] = { ...p, inFlight: true };
  }
  return { ...state, pending };
}

export function applyResolveFailure(
  state: NoticeQueueState,
  ids: readonly string[],
  nowMs: number,
  random: () => number = Math.random
): NoticeQueueState {
  if (ids.length === 0) return state;
  const pending: Record<string, PendingResolution> = { ...state.pending };
  for (const id of ids) {
    const p = pending[id];
    if (!p) continue;
    const failures = p.failures + 1;
    pending[id] = {
      ...p,
      inFlight: false,
      failed: true,
      failures,
      nextAttemptAtMs:
        failures >= MAX_AUTO_RESOLVE_RETRIES
          ? Number.POSITIVE_INFINITY
          : nowMs + computeResolveRetryDelayMs(failures, random),
    };
  }
  return { ...state, pending };
}

/** Server confirmed (resolved=true) => confirmed forever; anything else counts as a failed attempt. */
export function applyResolveSuccess(
  state: NoticeQueueState,
  sentIds: readonly string[],
  results: readonly ParsedResolveResult[],
  nowMs: number,
  random: () => number = Math.random
): NoticeQueueState {
  const ok = new Set(results.filter((r) => r.resolved).map((r) => r.noticeId));
  const confirmedIds = sentIds.filter((id) => ok.has(id));
  const notConfirmed = sentIds.filter((id) => !ok.has(id));
  const base: NoticeQueueState = {
    notices: omit(state.notices, confirmedIds),
    pending: omit(state.pending, confirmedIds),
    confirmed: addConfirmed(state.confirmed, confirmedIds),
  };
  return applyResolveFailure(base, notConfirmed, nowMs, random);
}

/** Non-retryable rejection: drop the local resolution so the toast is shown again (server state unchanged). */
export function applyResolveRejected(state: NoticeQueueState, ids: readonly string[]): NoticeQueueState {
  if (ids.length === 0) return state;
  return { ...state, pending: omit(state.pending, ids) };
}

function compareNotices(a: StudentRevisionNotice, b: StudentRevisionNotice): number {
  const ta = a.createdAt ? Date.parse(a.createdAt) : Number.NaN;
  const tb = b.createdAt ? Date.parse(b.createdAt) : Number.NaN;
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
  if (Number.isFinite(ta) !== Number.isFinite(tb)) return Number.isFinite(ta) ? -1 : 1;
  return a.noticeId.localeCompare(b.noticeId);
}

/** Unresolved notices to show, chronological; optimistic resolutions are hidden unless their send failed. */
export function selectVisibleNotices(state: NoticeQueueState): StudentRevisionNotice[] {
  const confirmed = new Set(state.confirmed);
  return Object.values(state.notices)
    .filter((n) => {
      if (n.resolved || confirmed.has(n.noticeId)) return false;
      const p = state.pending[n.noticeId];
      return !p || p.failed;
    })
    .sort(compareNotices);
}

/**
 * Maps the notice's question identity to the number the student SEES (position in the rendered order, 1-based).
 * Falls back to the server's display number only when the question cannot be found locally; returns null (notice
 * held, never dropped) rather than a number that cannot be right.
 */
export function resolveDisplayNumber(
  notice: Pick<StudentRevisionNotice, 'idSoal' | 'serverDisplayNumber'>,
  questions: ReadonlyArray<{ id_soal: string }>
): number | null {
  if (notice.idSoal) {
    const idx = questions.findIndex((q) => q.id_soal === notice.idSoal);
    if (idx >= 0) return idx + 1;
  }
  const n = notice.serverDisplayNumber;
  if (n === null) return null;
  if (questions.length > 0 && n > questions.length) return null;
  return n;
}

// ---------------------------------------------------------------------------------------------------------------
// Timing (bounded, jittered)
// ---------------------------------------------------------------------------------------------------------------

function jitter(nominal: number, random: () => number, ratio = 0.2): number {
  const r = Math.min(1, Math.max(0, random()));
  return Math.round(nominal * (1 - ratio + r * 2 * ratio));
}

/** 2 s, 4 s, 8 s … capped at 60 s (±20 %). */
export function computeResolveRetryDelayMs(failures: number, random: () => number = Math.random): number {
  const nominal = Math.min(60_000, 2_000 * 2 ** Math.max(0, Math.min(10, failures - 1)));
  return jitter(nominal, random);
}

/** 5 s, 10 s, 20 s … capped at 90 s (±20 %) after a failed list fetch. */
export function computeFetchRetryDelayMs(failures: number, random: () => number = Math.random): number {
  const nominal = Math.min(90_000, 5_000 * 2 ** Math.max(0, Math.min(10, failures - 1)));
  return jitter(nominal, random);
}

/** Fallback poll: uniformly 45–90 s. */
export function computeFallbackPollDelayMs(random: () => number = Math.random): number {
  const r = Math.min(1, Math.max(0, random()));
  return Math.round(45_000 + r * 45_000);
}

/**
 * Safety-net poll while a healthy realtime stream delivers hints (uniformly 3–5 min). The 45–90 s poll above is only used
 * when the stream is not healthy, so under a healthy connection delivery is event-driven, not poll-driven.
 */
export function computeSafetyNetPollDelayMs(random: () => number = Math.random): number {
  const r = Math.min(1, Math.max(0, random()));
  return Math.round(180_000 + r * 120_000);
}

// ---------------------------------------------------------------------------------------------------------------
// Realtime hints (from the exam page's existing outbox poll; untrusted — they only trigger an authoritative fetch)
// ---------------------------------------------------------------------------------------------------------------

type HintListener = (attemptId: string) => void;
const hintListeners = new Set<HintListener>();
const seenHintKeys: string[] = [];
const seenHintSet = new Set<string>();

export function subscribeRevisionNoticeHints(listener: HintListener): () => void {
  hintListeners.add(listener);
  return () => {
    hintListeners.delete(listener);
  };
}

/**
 * Feeds raw realtime/outbox events; emits a hint once per NEW `question_revised` event (deduplicated, bounded),
 * because the outbox poll can return the same event repeatedly. Returns true when a hint was emitted.
 */
export function signalRevisionNoticeEvents(
  attemptId: string | null | undefined,
  events: ReadonlyArray<{ id?: unknown; event_name?: unknown; payload?: unknown }> | null | undefined
): boolean {
  if (!attemptId || !events || events.length === 0) return false;
  let fresh = false;
  for (const ev of events.slice(0, 200)) {
    if (!ev || ev.event_name !== 'question_revised') continue;
    const payload = ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : {};
    const key = isUuid(payload.notice_id)
      ? `n:${payload.notice_id.toLowerCase()}`
      : `e:${attemptId}:${String(ev.id ?? '')}`;
    if (seenHintSet.has(key)) continue;
    seenHintSet.add(key);
    seenHintKeys.push(key);
    if (seenHintKeys.length > MAX_TRACKED_IDS) {
      const old = seenHintKeys.shift();
      if (old) seenHintSet.delete(old);
    }
    fresh = true;
  }
  if (fresh) {
    for (const l of [...hintListeners]) {
      try {
        l(attemptId);
      } catch {
        // a listener failure must never affect the exam page
      }
    }
  }
  return fresh;
}

export function __resetRevisionNoticeHintsForTests(): void {
  hintListeners.clear();
  seenHintKeys.length = 0;
  seenHintSet.clear();
}

// ---------------------------------------------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------------------------------------------

export type Sl5RequestFn = <T>(opts: Sl5RequestOptions) => Promise<T>;

export function buildNoticesPath(attemptId: string): string {
  return `/api/lcr/attempts/${encodeURIComponent(attemptId.trim().toLowerCase())}/notices`;
}

export function buildResolvePath(attemptId: string): string {
  return `${buildNoticesPath(attemptId)}/resolve`;
}

export function buildResolveBody(items: readonly PendingResolution[]): {
  items: Array<{ notice_id: string; resolution: RevisionNoticeResolution; client_resolved_at: string; channel: RevisionNoticeChannel }>;
} {
  return {
    items: items.slice(0, MAX_RESOLVE_ITEMS_PER_CALL).map((p) => ({
      notice_id: p.noticeId,
      resolution: p.resolution,
      client_resolved_at: p.clientResolvedAt,
      channel: p.channel,
    })),
  };
}

export type NoticeErrorClass = 'UNAVAILABLE' | 'AUTH' | 'REJECTED' | 'RETRYABLE';

export function classifyNoticeError(err: unknown): NoticeErrorClass {
  if (isSl5Unavailable(err)) return 'UNAVAILABLE';
  if (err instanceof InsforgeApiError) {
    if (err.isAuthExpired || err.status === 401) return 'AUTH';
    if (err.status === 404 || err.status === 405 || err.status === 501) return 'UNAVAILABLE';
    if (err.status === 400 || err.status === 403 || err.status === 409 || err.status === 422) return 'REJECTED';
    return 'RETRYABLE';
  }
  return 'RETRYABLE';
}

// ---------------------------------------------------------------------------------------------------------------
// Controller (timers + IO; framework-free so it can be unit tested with fake timers)
// ---------------------------------------------------------------------------------------------------------------

export type NoticeControllerStatus = 'ACTIVE' | 'UNAVAILABLE' | 'STOPPED';

export interface NoticeControllerSnapshot {
  status: NoticeControllerStatus;
  visible: readonly StudentRevisionNotice[];
}

export const INACTIVE_NOTICE_SNAPSHOT: NoticeControllerSnapshot = Object.freeze({
  status: 'STOPPED' as NoticeControllerStatus,
  visible: Object.freeze([]) as readonly StudentRevisionNotice[],
});

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface RevisionNoticeControllerOptions {
  attemptId: string;
  getAccessToken: () => string | null | undefined;
  request?: Sl5RequestFn;
  now?: () => number;
  random?: () => number;
  isOnline?: () => boolean;
  isHidden?: () => boolean;
  /** Persists not-yet-confirmed resolutions (offline queue) across a reload. */
  storage?: StorageLike | null;
}

const STORAGE_PREFIX = 'mas_v4_sl6_notice_resolutions:';
const MIN_HINT_SPACING_MS = 1_000;
const MIN_VISIBLE_REFETCH_SPACING_MS = 2_000;

export class RevisionNoticeController {
  private readonly attemptId: string;
  private readonly opts: RevisionNoticeControllerOptions;
  private readonly request: Sl5RequestFn;
  private readonly now: () => number;
  private readonly random: () => number;
  private state: NoticeQueueState = EMPTY_NOTICE_QUEUE_STATE;
  private status: NoticeControllerStatus = 'ACTIVE';
  private snapshot: NoticeControllerSnapshot;
  private readonly listeners = new Set<() => void>();
  private running = false;
  private getInFlight = false;
  private getQueued = false;
  private resolveInFlight = false;
  private resolveQueued = false;
  private fetchFailures = 0;
  private lastFetchStartMs = Number.NEGATIVE_INFINITY;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private realtimeHealthy = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private hintTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: RevisionNoticeControllerOptions) {
    this.opts = opts;
    this.attemptId = opts.attemptId.trim().toLowerCase();
    this.request = opts.request ?? sl5Request;
    this.now = opts.now ?? (() => Date.now());
    this.random = opts.random ?? Math.random;
    this.state = this.loadPersistedPending();
    this.snapshot = { status: this.status, visible: selectVisibleNotices(this.state) };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): NoticeControllerSnapshot => this.snapshot;

  /** Test/debug view of the internal queue. */
  getState(): NoticeQueueState {
    return this.state;
  }

  start(): void {
    if (this.running || this.status === 'UNAVAILABLE') return;
    this.running = true;
    if (this.status === 'STOPPED') this.setStatus('ACTIVE');
    void this.refresh();
  }

  stop(): void {
    this.running = false;
    this.clearTimer('pollTimer');
    this.clearTimer('retryTimer');
    this.clearTimer('hintTimer');
  }

  onOnline(): void {
    if (!this.running) return;
    void this.refresh();
    void this.flushResolutions(true);
  }

  onOffline(): void {
    this.clearTimer('pollTimer');
    this.clearTimer('retryTimer');
  }

  onVisible(): void {
    if (!this.running) return;
    if (this.now() - this.lastFetchStartMs < MIN_VISIBLE_REFETCH_SPACING_MS) return;
    void this.refresh();
    void this.flushResolutions(true);
  }

  /** A healthy realtime stream relaxes the poll to a slow safety net; an unhealthy one restores the 45–90 s fallback. */
  setRealtimeHealthy(healthy: boolean): void {
    if (this.realtimeHealthy === healthy) return;
    this.realtimeHealthy = healthy;
    if (this.running && this.status === 'ACTIVE' && this.pollTimer && !this.getInFlight) {
      this.schedulePoll(this.nextPollDelayMs());
    }
  }

  isRealtimeHealthy(): boolean {
    return this.realtimeHealthy;
  }

  private nextPollDelayMs(): number {
    return this.realtimeHealthy ? computeSafetyNetPollDelayMs(this.random) : computeFallbackPollDelayMs(this.random);
  }

  onHint(): void {
    if (!this.running || this.hintTimer) return;
    const wait = Math.max(0, this.lastFetchStartMs + MIN_HINT_SPACING_MS - this.now());
    if (wait === 0) {
      void this.refresh();
      return;
    }
    this.hintTimer = globalThis.setTimeout(() => {
      this.hintTimer = null;
      void this.refresh();
    }, wait);
  }

  resolve(noticeId: string, resolution: RevisionNoticeResolution): void {
    if (this.status !== 'ACTIVE') return;
    const next = applyLocalResolution(this.state, noticeId, resolution, { nowMs: this.now(), online: this.isOnline() });
    if (next === this.state) return;
    this.setState(next);
    void this.flushResolutions(false);
  }

  /** Authoritative list fetch (single-flight; a request arriving meanwhile is coalesced into one follow-up). */
  async refresh(): Promise<void> {
    if (!this.running || this.status !== 'ACTIVE') return;
    if (this.getInFlight) {
      this.getQueued = true;
      return;
    }
    if (!this.isOnline()) return;
    this.getInFlight = true;
    this.lastFetchStartMs = this.now();
    this.clearTimer('pollTimer');
    let ok = false;
    try {
      const token = this.opts.getAccessToken();
      if (!token) return;
      const body = await this.request<unknown>({
        method: 'GET',
        path: buildNoticesPath(this.attemptId),
        accessToken: token,
        transientRetries: 1,
      });
      if (!this.running) return;
      this.fetchFailures = 0;
      ok = true;
      this.setState(applyServerNoticeList(this.state, parseNoticeListResponse(body)));
    } catch (err) {
      const cls = classifyNoticeError(err);
      if (cls === 'UNAVAILABLE' || cls === 'REJECTED') {
        this.disable();
        return;
      }
      if (cls === 'AUTH') {
        // The exam page owns session expiry handling; stop quietly.
        this.stop();
        return;
      }
      this.fetchFailures += 1;
    } finally {
      this.getInFlight = false;
    }
    if (!this.running || this.status !== 'ACTIVE') return;
    if (this.getQueued) {
      this.getQueued = false;
      void this.refresh();
      return;
    }
    if (ok && Object.keys(this.state.pending).length > 0) {
      void this.flushResolutions(true);
    }
    this.schedulePoll(ok ? this.nextPollDelayMs() : computeFetchRetryDelayMs(this.fetchFailures, this.random));
  }

  /** Sends due resolutions in one bounded batch; failures are retried with bounded backoff. */
  async flushResolutions(force: boolean): Promise<void> {
    if (this.status !== 'ACTIVE') return;
    if (this.resolveInFlight) {
      this.resolveQueued = true;
      return;
    }
    if (!this.isOnline()) return;
    const due = selectDueResolutions(this.state, this.now(), force);
    if (due.length === 0) {
      this.scheduleRetry();
      return;
    }
    const token = this.opts.getAccessToken();
    if (!token) return;
    const ids = due.map((p) => p.noticeId);
    this.resolveInFlight = true;
    this.setState(markResolutionsInFlight(this.state, ids));
    try {
      const body = await this.request<unknown>({
        method: 'POST',
        path: buildResolvePath(this.attemptId),
        accessToken: token,
        body: buildResolveBody(due),
        transientRetries: 1,
      });
      this.setState(applyResolveSuccess(this.state, ids, parseResolveResponse(body), this.now(), this.random));
    } catch (err) {
      const cls = classifyNoticeError(err);
      if (cls === 'REJECTED' || cls === 'UNAVAILABLE') {
        this.setState(applyResolveRejected(this.state, ids));
        this.resolveInFlight = false;
        void this.refresh();
        return;
      }
      this.setState(applyResolveFailure(this.state, ids, this.now(), this.random));
    } finally {
      this.resolveInFlight = false;
    }
    if (this.resolveQueued) {
      this.resolveQueued = false;
      void this.flushResolutions(false);
      return;
    }
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    this.clearTimer('retryTimer');
    if (!this.running || this.status !== 'ACTIVE') return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const p of Object.values(this.state.pending)) {
      if (!p.inFlight && p.nextAttemptAtMs < earliest) earliest = p.nextAttemptAtMs;
    }
    if (!Number.isFinite(earliest)) return;
    const delay = Math.max(0, earliest - this.now());
    this.retryTimer = globalThis.setTimeout(() => {
      this.retryTimer = null;
      void this.flushResolutions(false);
    }, delay);
  }

  private schedulePoll(delayMs: number): void {
    this.clearTimer('pollTimer');
    if (!this.running || this.status !== 'ACTIVE') return;
    this.pollTimer = globalThis.setTimeout(() => {
      this.pollTimer = null;
      if (!this.isOnline()) return; // resumed by the `online` event
      if (this.opts.isHidden?.()) {
        this.schedulePoll(this.nextPollDelayMs()); // `visibilitychange` fetches immediately
        return;
      }
      void this.refresh();
    }, delayMs);
  }

  private clearTimer(name: 'pollTimer' | 'retryTimer' | 'hintTimer'): void {
    const t = this[name];
    if (t !== null) globalThis.clearTimeout(t);
    this[name] = null;
  }

  private disable(): void {
    this.stop();
    this.state = EMPTY_NOTICE_QUEUE_STATE;
    this.persistPending();
    this.setStatus('UNAVAILABLE');
  }

  private isOnline(): boolean {
    if (this.opts.isOnline) return this.opts.isOnline();
    return typeof navigator === 'undefined' || navigator.onLine !== false;
  }

  private setStatus(status: NoticeControllerStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.snapshot = { status, visible: status === 'ACTIVE' ? selectVisibleNotices(this.state) : [] };
    this.emit();
  }

  private setState(next: NoticeQueueState): void {
    if (next === this.state) return;
    const pendingChanged = next.pending !== this.state.pending;
    this.state = next;
    if (pendingChanged) this.persistPending();
    const visible = this.status === 'ACTIVE' ? selectVisibleNotices(next) : [];
    const prev = this.snapshot.visible;
    const same =
      prev.length === visible.length &&
      prev.every((n, i) => {
        const v = visible[i]!;
        return n.noticeId === v.noticeId && n.idSoal === v.idSoal && n.serverDisplayNumber === v.serverDisplayNumber;
      });
    if (!same) {
      this.snapshot = { status: this.status, visible };
      this.emit();
    }
  }

  private emit(): void {
    for (const l of [...this.listeners]) l();
  }

  private storageKey(): string {
    return `${STORAGE_PREFIX}${this.attemptId}`;
  }

  private loadPersistedPending(): NoticeQueueState {
    const storage = this.opts.storage;
    if (!storage) return EMPTY_NOTICE_QUEUE_STATE;
    try {
      const raw = storage.getItem(this.storageKey());
      if (!raw) return EMPTY_NOTICE_QUEUE_STATE;
      const arr = JSON.parse(raw) as unknown;
      if (!Array.isArray(arr)) return EMPTY_NOTICE_QUEUE_STATE;
      const pending: Record<string, PendingResolution> = {};
      for (const item of arr.slice(0, MAX_RESOLVE_ITEMS_PER_CALL)) {
        if (!item || typeof item !== 'object') continue;
        const o = item as Record<string, unknown>;
        if (!isUuid(o.noticeId)) continue;
        if (o.resolution !== 'ACKNOWLEDGED' && o.resolution !== 'DISMISSED') continue;
        const at = typeof o.clientResolvedAt === 'string' && o.clientResolvedAt.length <= 40 ? o.clientResolvedAt : new Date(this.now()).toISOString();
        const id = o.noticeId.toLowerCase();
        pending[id] = {
          noticeId: id,
          resolution: o.resolution,
          clientResolvedAt: at,
          channel: 'OFFLINE_QUEUE',
          failures: 0,
          inFlight: false,
          failed: false,
          nextAttemptAtMs: 0,
        };
      }
      return { ...EMPTY_NOTICE_QUEUE_STATE, pending };
    } catch {
      return EMPTY_NOTICE_QUEUE_STATE;
    }
  }

  private persistPending(): void {
    const storage = this.opts.storage;
    if (!storage) return;
    try {
      const items = Object.values(this.state.pending).map((p) => ({
        noticeId: p.noticeId,
        resolution: p.resolution,
        clientResolvedAt: p.clientResolvedAt,
      }));
      if (items.length === 0) storage.removeItem(this.storageKey());
      else storage.setItem(this.storageKey(), JSON.stringify(items));
    } catch {
      // storage restricted (private mode / quota): the server list remains authoritative
    }
  }
}
