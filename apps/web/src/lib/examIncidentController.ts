export type ExamIncidentLifecycleState =
  | 'PRECHECK'
  | 'ARMED'
  | 'HELD_LOCAL'
  | 'PENDING_SERVER'
  | 'OFFLINE_AMBIGUOUS'
  | 'SERVER_BLOCKED'
  | 'TERMINAL';

export type IncidentSignalKind =
  | 'VISIBILITY_HIDDEN'
  | 'WINDOW_BLUR'
  | 'FULLSCREEN_EXIT'
  | 'PAGE_HIDE'
  | 'RETURN_VISIBLE';

export interface AttemptGenerationContext {
  attemptId: string;
  resetCount: number;
  answerResetAt: string | null;
  continuityNonce: string | null;
  writerLeaseEpoch?: number;
}

export interface LocalHeldIncidentEpisode {
  incidentId: string;
  attemptId: string;
  resetCount: number;
  answerResetAt: string | null;
  continuityNonce: string | null;
  primaryReason: string;
  signals: IncidentSignalKind[];
  startedAtMs: number;
  lastSignalAtMs: number;
  returnedAtMs: number | null;
  durationMs: number;
  serverAcked: boolean;
}

export interface ViewportSnapshot {
  prevWidth: number;
  prevHeight: number;
  nextWidth: number;
  nextHeight: number;
  visibilityState: 'visible' | 'hidden';
  orientationChanged?: boolean;
  scaleChanged?: boolean;
}

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  jitterRatio?: number;
  randomFn?: () => number;
}

export interface IncidentControllerOptions {
  coalesceWindowMs?: number;
  nowFn?: () => number;
  uuidFn?: () => string;
  onStateChange?: (snapshot: IncidentControllerSnapshot) => void;
}

export interface IncidentControllerSnapshot {
  state: ExamIncidentLifecycleState;
  generation: AttemptGenerationContext | null;
  activeIncident: LocalHeldIncidentEpisode | null;
  isConcealed: boolean;
  retryCount: number;
  nextRetryDelayMs: number | null;
}

function defaultUuidV4(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const hex = (n: number) => Math.floor(Math.random() * n).toString(16);
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return hex(16).slice(-1) && v.toString(16);
  });
}

/**
 * Exponential backoff with bounded jitter (#126, F06) preventing 250ms finalize retry storms.
 */
export function computeIncidentBackoffMs(attempt: number, opts?: BackoffOptions): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const baseMs = Math.max(250, opts?.baseMs ?? 1500);
  const maxMs = Math.max(baseMs, opts?.maxMs ?? 30000);
  const jitterRatio = Math.max(0, Math.min(0.5, opts?.randomFn ? (opts.jitterRatio ?? 0.25) : (opts?.jitterRatio ?? 0.25)));
  const rng = opts?.randomFn ?? Math.random;

  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.min(safeAttempt, 10)));
  const jitterOffset = exp * jitterRatio * (rng() * 2 - 1);
  return Math.max(baseMs, Math.min(maxMs, Math.round(exp + jitterOffset)));
}

/**
 * Suppresses benign browser events (#145, #146, #147, #151):
 * virtual keyboard height shrink, device rotation, zooming (A-/A+ or Ctrl+), and font changes
 * while the exam document stays visible.
 */
export function isBenignViewportChange(snap: ViewportSnapshot): boolean {
  if (snap.visibilityState !== 'visible') return false;
  if (snap.orientationChanged || snap.scaleChanged) return true;

  const widthDelta = Math.abs(snap.nextWidth - snap.prevWidth);
  const heightDelta = Math.abs(snap.nextHeight - snap.prevHeight);

  // Soft keyboard opens/closes vertically with negligible horizontal width change
  if (widthDelta <= 24 && heightDelta >= 60) {
    return true;
  }

  // Minor layout scrollbar / toolbar / font adjustments
  if (widthDelta <= 40 && heightDelta <= 40) {
    return true;
  }

  // Aspect swap from tablet rotation
  const wasPortrait = snap.prevHeight >= snap.prevWidth;
  const isPortrait = snap.nextHeight >= snap.nextWidth;
  if (wasPortrait !== isPortrait && Math.abs(snap.nextWidth - snap.prevHeight) <= 80) {
    return true;
  }

  return false;
}

/**
 * Feature-detects VisibilityStateEntry / PerformanceObserver support cleanly and registers
 * an optional observer, returning an unsubscribe cleanup without throwing on older browsers.
 */
export function observeVisibilityStateEntries(
  onVisibilityChange: (visibility: 'visible' | 'hidden', startTimeMs: number) => void
): () => void {
  if (typeof window === 'undefined' || typeof PerformanceObserver === 'undefined') {
    return () => undefined;
  }

  try {
    const supported = (PerformanceObserver as unknown as { supportedEntryTypes?: readonly string[] })
      .supportedEntryTypes;
    if (!Array.isArray(supported) || !supported.includes('visibility-state')) {
      return () => undefined;
    }

    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const name = entry.name === 'hidden' ? 'hidden' : 'visible';
        onVisibilityChange(name, entry.startTime);
      }
    });
    observer.observe({ type: 'visibility-state', buffered: false } as PerformanceObserverInit);
    return () => {
      try {
        observer.disconnect();
      } catch {
        // ignore disconnect failure
      }
    };
  } catch {
    return () => undefined;
  }
}

function mapSignalToReason(signal: IncidentSignalKind): string {
  switch (signal) {
    case 'VISIBILITY_HIDDEN':
      return 'BERPINDAH_TAB_ATAU_MINIMIZE';
    case 'WINDOW_BLUR':
      return 'JENDELA_KEHILANGAN_FOKUS';
    case 'FULLSCREEN_EXIT':
      return 'KELUAR_MODE_LAYAR_PENUH';
    case 'PAGE_HIDE':
      return 'NAVIGASI_ATAU_HALAMAN_TERSEMBUNYI';
    case 'RETURN_VISIBLE':
      return 'KEMBALI_AKTIF';
  }
}

/**
 * Single authoritative local-first incident FSM for an active OFFICIAL exam attempt (#089, #126, F02, F06).
 * Prevents concurrent dual poll timers, coalesces simultaneous OS/browser signals into one UUID episode,
 * and drops late callbacks from stale reset generations.
 */
export class ExamIncidentController {
  private readonly coalesceWindowMs: number;
  private readonly nowFn: () => number;
  private readonly uuidFn: () => string;
  private readonly onStateChange?: (snapshot: IncidentControllerSnapshot) => void;

  private state: ExamIncidentLifecycleState = 'PRECHECK';
  private generation: AttemptGenerationContext | null = null;
  private activeIncident: LocalHeldIncidentEpisode | null = null;
  private retryCount = 0;
  private nextRetryDelayMs: number | null = null;

  constructor(options?: IncidentControllerOptions) {
    this.coalesceWindowMs = Math.max(150, options?.coalesceWindowMs ?? 600);
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.uuidFn = options?.uuidFn ?? defaultUuidV4;
    this.onStateChange = options?.onStateChange;
  }

  public getSnapshot(): IncidentControllerSnapshot {
    const isConcealed =
      this.state === 'HELD_LOCAL' ||
      this.state === 'PENDING_SERVER' ||
      this.state === 'OFFLINE_AMBIGUOUS' ||
      this.state === 'SERVER_BLOCKED' ||
      this.state === 'TERMINAL';

    return {
      state: this.state,
      generation: this.generation ? { ...this.generation } : null,
      activeIncident: this.activeIncident ? { ...this.activeIncident, signals: [...this.activeIncident.signals] } : null,
      isConcealed,
      retryCount: this.retryCount,
      nextRetryDelayMs: this.nextRetryDelayMs,
    };
  }

  private notify(): void {
    this.onStateChange?.(this.getSnapshot());
  }

  private matchesGeneration(gen: AttemptGenerationContext): boolean {
    if (!this.generation) return false;
    return (
      this.generation.attemptId === gen.attemptId &&
      this.generation.resetCount === gen.resetCount &&
      (this.generation.answerResetAt ?? null) === (gen.answerResetAt ?? null) &&
      (this.generation.continuityNonce ?? null) === (gen.continuityNonce ?? null)
    );
  }

  public arm(gen: AttemptGenerationContext): IncidentControllerSnapshot {
    const changedGen = !this.matchesGeneration(gen);
    this.generation = { ...gen };
    if (changedGen) {
      this.activeIncident = null;
      this.retryCount = 0;
      this.nextRetryDelayMs = null;
    }
    if (this.state !== 'TERMINAL') {
      this.state = 'ARMED';
    }
    this.notify();
    return this.getSnapshot();
  }

  public recordSuspiciousSignal(
    signal: Exclude<IncidentSignalKind, 'RETURN_VISIBLE'>,
    gen: AttemptGenerationContext
  ): LocalHeldIncidentEpisode | null {
    if (!this.matchesGeneration(gen)) return null;
    if (this.state === 'PRECHECK' || this.state === 'TERMINAL') return null;

    const now = this.nowFn();
    const current = this.activeIncident;

    // Coalesce burst signals arriving together into the active episode
    if (
      current &&
      !current.serverAcked &&
      (this.state === 'HELD_LOCAL' ||
        now - current.lastSignalAtMs <= this.coalesceWindowMs ||
        this.state === 'PENDING_SERVER')
    ) {
      if (!current.signals.includes(signal)) {
        current.signals.push(signal);
      }
      current.lastSignalAtMs = now;
      this.notify();
      return { ...current, signals: [...current.signals] };
    }

    const episode: LocalHeldIncidentEpisode = {
      incidentId: this.uuidFn(),
      attemptId: gen.attemptId,
      resetCount: gen.resetCount,
      answerResetAt: gen.answerResetAt ?? null,
      continuityNonce: gen.continuityNonce ?? null,
      primaryReason: mapSignalToReason(signal),
      signals: [signal],
      startedAtMs: now,
      lastSignalAtMs: now,
      returnedAtMs: null,
      durationMs: 0,
      serverAcked: false,
    };

    this.activeIncident = episode;
    this.retryCount = 0;
    this.nextRetryDelayMs = null;
    this.state = 'HELD_LOCAL';
    this.notify();
    return { ...episode, signals: [...episode.signals] };
  }

  public markReturnedVisible(gen: AttemptGenerationContext): LocalHeldIncidentEpisode | null {
    if (!this.matchesGeneration(gen) || !this.activeIncident) return null;
    const now = this.nowFn();
    this.activeIncident.returnedAtMs = now;
    this.activeIncident.durationMs = Math.max(0, now - this.activeIncident.startedAtMs);
    if (!this.activeIncident.signals.includes('RETURN_VISIBLE')) {
      this.activeIncident.signals.push('RETURN_VISIBLE');
    }
    this.notify();
    return { ...this.activeIncident, signals: [...this.activeIncident.signals] };
  }

  public markPendingServer(gen: AttemptGenerationContext, incidentId: string): boolean {
    if (!this.matchesGeneration(gen) || !this.activeIncident) return false;
    if (this.activeIncident.incidentId !== incidentId) return false;
    if (this.state === 'TERMINAL' || this.state === 'SERVER_BLOCKED') return false;
    this.state = 'PENDING_SERVER';
    this.notify();
    return true;
  }

  public resolveFromServer(
    gen: AttemptGenerationContext,
    outcome:
      | { kind: 'GRACE_ACTIVE' | 'UNLOCKED' | 'RELEASED'; incidentId?: string }
      | { kind: 'BLOCKED'; incidentId?: string }
      | { kind: 'STOPPED' | 'SUBMITTED' }
      | { kind: 'TRANSIENT_FAILURE'; incidentId?: string },
    backoffRandomFn?: () => number
  ): IncidentControllerSnapshot {
    if (!this.matchesGeneration(gen)) return this.getSnapshot();

    if (outcome.kind === 'STOPPED' || outcome.kind === 'SUBMITTED') {
      this.state = 'TERMINAL';
      this.activeIncident = null;
      this.nextRetryDelayMs = null;
      this.notify();
      return this.getSnapshot();
    }

    if (outcome.kind === 'BLOCKED') {
      if (this.activeIncident && (!outcome.incidentId || this.activeIncident.incidentId === outcome.incidentId)) {
        this.activeIncident.serverAcked = true;
      }
      this.state = 'SERVER_BLOCKED';
      this.retryCount = 0;
      this.nextRetryDelayMs = null;
      this.notify();
      return this.getSnapshot();
    }

    if (outcome.kind === 'RELEASED' || outcome.kind === 'UNLOCKED') {
      this.activeIncident = null;
      this.retryCount = 0;
      this.nextRetryDelayMs = null;
      this.state = 'ARMED';
      this.notify();
      return this.getSnapshot();
    }

    if (outcome.kind === 'GRACE_ACTIVE') {
      if (this.activeIncident) {
        this.activeIncident.serverAcked = true;
      }
      this.state = 'PENDING_SERVER';
      this.notify();
      return this.getSnapshot();
    }

    // TRANSIENT_FAILURE -> hold OFFLINE_AMBIGUOUS with exponential backoff + jitter
    this.retryCount += 1;
    this.nextRetryDelayMs = computeIncidentBackoffMs(this.retryCount - 1, {
      randomFn: backoffRandomFn,
    });
    this.state = 'OFFLINE_AMBIGUOUS';
    this.notify();
    return this.getSnapshot();
  }
}
