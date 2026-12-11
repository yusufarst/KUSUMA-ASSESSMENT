export type ExamTabLeaseState = 'IDLE' | 'OWNER' | 'FROZEN_DUPLICATE' | 'RELEASING';

export interface ExamTabLeaseSnapshot {
  attemptId: string;
  tabId: string;
  state: ExamTabLeaseState;
  ownerTabId: string | null;
  noticeMessage: string | null;
  usingWebLocks: boolean;
}

export interface ExamTabLeaseOptions {
  heartbeatIntervalMs?: number;
  staleLeaseMs?: number;
  onStateChange?: (snapshot: ExamTabLeaseSnapshot) => void;
}

interface StoredTabHeartbeat {
  tabId: string;
  updatedAtMs: number;
}

type LeaseChannelMessage =
  | { type: 'LEASE_CLAIMED'; attemptId: string; tabId: string; timestampMs: number }
  | { type: 'LEASE_HEARTBEAT'; attemptId: string; tabId: string; timestampMs: number }
  | { type: 'LEASE_RELEASED'; attemptId: string; tabId: string; timestampMs: number }
  | { type: 'LEASE_QUERY'; attemptId: string; tabId: string; timestampMs: number };

const LEASE_CHANNEL_NAME = 'kusuma_exam_tab_lease_v1';
const LEASE_STORAGE_PREFIX = 'kusuma_exam_tab_lease:';
const FROZEN_NOTICE_ID =
  'Ujian sedang aktif di tab lain pada peramban ini. Tab ini dibekukan tanpa penalti pelanggaran.';

function generateTabId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `tab-${crypto.randomUUID()}`;
  }
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function supportsWebLocks(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    Boolean((navigator as { locks?: LockManager }).locks) &&
    typeof (navigator as { locks?: LockManager }).locks?.request === 'function'
  );
}

export interface ExamTabLeaseManager {
  acquire: () => Promise<ExamTabLeaseSnapshot>;
  requestTakeOver: () => Promise<ExamTabLeaseSnapshot>;
  getSnapshot: () => ExamTabLeaseSnapshot;
  subscribe: (listener: (snapshot: ExamTabLeaseSnapshot) => void) => () => void;
  dispose: () => Promise<void>;
}

/**
 * Single-writing-tab coordinator per attempt (#005).
 * Duplicate tabs freeze cleanly with a clear Indonesian notice and zero violation penalty.
 */
export function createExamTabLeaseManager(
  attemptId: string,
  options?: ExamTabLeaseOptions
): ExamTabLeaseManager {
  const tabId = generateTabId();
  const heartbeatIntervalMs = Math.max(1000, options?.heartbeatIntervalMs ?? 3500);
  const staleLeaseMs = Math.max(heartbeatIntervalMs * 2, options?.staleLeaseMs ?? 12000);
  const storageKey = `${LEASE_STORAGE_PREFIX}${attemptId}`;
  const lockName = `kusuma_exam_tab_lease:${attemptId}`;
  const listeners = new Set<(snapshot: ExamTabLeaseSnapshot) => void>();
  if (options?.onStateChange) {
    listeners.add(options.onStateChange);
  }

  let state: ExamTabLeaseState = 'IDLE';
  let ownerTabId: string | null = null;
  let disposed = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let channel: BroadcastChannel | null = null;
  let releaseWebLockFn: (() => void) | null = null;

  const getSnapshot = (): ExamTabLeaseSnapshot => ({
    attemptId,
    tabId,
    state,
    ownerTabId,
    noticeMessage: state === 'FROZEN_DUPLICATE' ? FROZEN_NOTICE_ID : null,
    usingWebLocks: supportsWebLocks(),
  });

  const emit = () => {
    const snap = getSnapshot();
    for (const listener of listeners) {
      try {
        listener(snap);
      } catch {
        // ignore listener failure
      }
    }
  };

  const readStoredHeartbeat = (): StoredTabHeartbeat | null => {
    if (typeof window === 'undefined') return null;
    try {
      const raw = window.localStorage?.getItem(storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<StoredTabHeartbeat>;
      if (typeof parsed.tabId !== 'string' || typeof parsed.updatedAtMs !== 'number') {
        return null;
      }
      return { tabId: parsed.tabId, updatedAtMs: parsed.updatedAtMs };
    } catch {
      return null;
    }
  };

  const writeStoredHeartbeat = (): void => {
    if (typeof window === 'undefined') return;
    try {
      const rec: StoredTabHeartbeat = { tabId, updatedAtMs: Date.now() };
      window.localStorage?.setItem(storageKey, JSON.stringify(rec));
    } catch {
      // ignore storage quota / private browsing errors
    }
  };

  const clearStoredHeartbeatIfOwner = (): void => {
    if (typeof window === 'undefined') return;
    try {
      const existing = readStoredHeartbeat();
      if (existing?.tabId === tabId) {
        window.localStorage?.removeItem(storageKey);
      }
    } catch {
      // ignore
    }
  };

  const postChannel = (msg: LeaseChannelMessage): void => {
    try {
      channel?.postMessage(msg);
    } catch {
      // ignore closed/unavailable channel
    }
  };

  const stopHeartbeat = (): void => {
    if (heartbeatTimer !== null) {
      globalThis.clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const startHeartbeat = (): void => {
    stopHeartbeat();
    writeStoredHeartbeat();
    postChannel({ type: 'LEASE_CLAIMED', attemptId, tabId, timestampMs: Date.now() });
    heartbeatTimer = globalThis.setInterval(() => {
      if (disposed || state !== 'OWNER') return;
      writeStoredHeartbeat();
      postChannel({ type: 'LEASE_HEARTBEAT', attemptId, tabId, timestampMs: Date.now() });
    }, heartbeatIntervalMs);
  };

  const freezeBecauseOtherOwner = (otherTabId: string): void => {
    if (disposed) return;
    stopHeartbeat();
    if (releaseWebLockFn) {
      releaseWebLockFn();
      releaseWebLockFn = null;
    }
    ownerTabId = otherTabId;
    if (state !== 'FROZEN_DUPLICATE') {
      state = 'FROZEN_DUPLICATE';
      emit();
    }
  };

  const becomeOwner = (): void => {
    if (disposed) return;
    ownerTabId = tabId;
    state = 'OWNER';
    startHeartbeat();
    emit();
  };

  const onStorageEvent = (e: StorageEvent) => {
    if (disposed || e.key !== storageKey || state !== 'OWNER') return;
    const rec = readStoredHeartbeat();
    if (rec && rec.tabId !== tabId && Date.now() - rec.updatedAtMs < staleLeaseMs) {
      freezeBecauseOtherOwner(rec.tabId);
    }
  };

  const onPageHide = () => {
    if (disposed || state !== 'OWNER') return;
    clearStoredHeartbeatIfOwner();
    postChannel({ type: 'LEASE_RELEASED', attemptId, tabId, timestampMs: Date.now() });
  };

  const onPageShow = (e: PageTransitionEvent) => {
    if (disposed || !e.persisted || state !== 'OWNER') return;
    void acquireInternal(false);
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorageEvent);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel(LEASE_CHANNEL_NAME);
        channel.addEventListener('message', (event: MessageEvent<LeaseChannelMessage>) => {
          if (disposed) return;
          const msg = event.data;
          if (!msg || msg.attemptId !== attemptId || msg.tabId === tabId) return;

          if (msg.type === 'LEASE_QUERY') {
            if (state === 'OWNER') {
              postChannel({ type: 'LEASE_HEARTBEAT', attemptId, tabId, timestampMs: Date.now() });
            }
            return;
          }

          if (msg.type === 'LEASE_CLAIMED' || msg.type === 'LEASE_HEARTBEAT') {
            if (state === 'OWNER') {
              // Deterministic tie-breaker when BroadcastChannel races: lower tabId freezes, OR claimed wins on explicit takeover
              if (msg.type === 'LEASE_CLAIMED' || msg.tabId > tabId) {
                freezeBecauseOtherOwner(msg.tabId);
              }
            } else {
              ownerTabId = msg.tabId;
            }
            return;
          }

          if (msg.type === 'LEASE_RELEASED' && ownerTabId === msg.tabId) {
            ownerTabId = null;
          }
        });
      } catch {
        channel = null;
      }
    }
  }

  const acquireInternal = async (forceTakeOver: boolean): Promise<ExamTabLeaseSnapshot> => {
    if (disposed) return getSnapshot();

    if (forceTakeOver && releaseWebLockFn) {
      releaseWebLockFn();
      releaseWebLockFn = null;
    }

    const stored = readStoredHeartbeat();
    if (
      !forceTakeOver &&
      stored &&
      stored.tabId !== tabId &&
      Date.now() - stored.updatedAtMs < staleLeaseMs
    ) {
      freezeBecauseOtherOwner(stored.tabId);
      return getSnapshot();
    }

    if (supportsWebLocks() && !forceTakeOver) {
      let resolvedImmediate = false;
      const gotLock = await new Promise<boolean>((resolve) => {
        const locksApi = (navigator as { locks: LockManager }).locks;
        void locksApi
          .request(lockName, { ifAvailable: true }, async (lock) => {
            resolvedImmediate = true;
            if (!lock) {
              resolve(false);
              return;
            }
            resolve(true);
            await new Promise<void>((holdResolve) => {
              releaseWebLockFn = holdResolve;
            });
          })
          .catch(() => {
            if (!resolvedImmediate) resolve(false);
          });
      });

      if (!gotLock) {
        const latestOwner = readStoredHeartbeat()?.tabId ?? 'another-tab';
        freezeBecauseOtherOwner(latestOwner);
        return getSnapshot();
      }
    }

    // Re-check channel / storage for non-WebLock peers if not forcing takeover
    if (!forceTakeOver) {
      postChannel({ type: 'LEASE_QUERY', attemptId, tabId, timestampMs: Date.now() });
      const latestStored = readStoredHeartbeat();
      if (
        latestStored &&
        latestStored.tabId !== tabId &&
        Date.now() - latestStored.updatedAtMs < staleLeaseMs
      ) {
        freezeBecauseOtherOwner(latestStored.tabId);
        return getSnapshot();
      }
    }

    becomeOwner();
    return getSnapshot();
  };

  return {
    acquire: () => acquireInternal(false),
    requestTakeOver: () => acquireInternal(true),
    getSnapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      state = 'RELEASING';
      stopHeartbeat();
      clearStoredHeartbeatIfOwner();
      postChannel({ type: 'LEASE_RELEASED', attemptId, tabId, timestampMs: Date.now() });
      if (releaseWebLockFn) {
        releaseWebLockFn();
        releaseWebLockFn = null;
      }
      if (channel) {
        try {
          channel.close();
        } catch {
          // ignore
        }
        channel = null;
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('storage', onStorageEvent);
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('pageshow', onPageShow);
      }
      listeners.clear();
    },
  };
}
