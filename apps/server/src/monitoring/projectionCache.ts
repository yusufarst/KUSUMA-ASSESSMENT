import crypto from 'node:crypto';

export interface MonitoringCacheConfig {
  readonly maxEntries?: number;
  readonly maxTotalBytes?: number;
  readonly ttlMs?: number;
  readonly maxInFlight?: number;
  readonly nowFn?: () => number;
}

export type MonitoringCacheOutcome = 'HIT' | 'MISS' | 'COALESCED' | 'BYPASS';

export interface MonitoringCacheResult<T> {
  readonly value: T;
  readonly outcome: MonitoringCacheOutcome;
  readonly staleInFlightDiscarded: boolean;
}

export interface MonitoringCacheStats {
  readonly entries: number;
  readonly totalBytes: number;
  readonly maxEntries: number;
  readonly maxTotalBytes: number;
  readonly inFlightCount: number;
  readonly maxInFlight: number;
  readonly ttlMs: number;
  readonly hits: number;
  readonly misses: number;
  readonly coalesced: number;
  readonly staleInFlightDiscarded: number;
  readonly invalidations: number;
  readonly evictions: number;
  readonly bypasses: number;
}

interface CacheEntry {
  readonly key: string;
  readonly value: unknown;
  readonly bytes: number;
  readonly tags: readonly string[];
  readonly expiresAtMs: number;
  readonly epochSnapshot: ReadonlyMap<string, number>;
}

interface InFlightRecord {
  readonly key: string;
  readonly tags: readonly string[];
  readonly startEpochs: ReadonlyMap<string, number>;
  readonly promise: Promise<{ value: unknown; staleDiscarded: boolean }>;
  waiters: number;
}

const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MiB bounded ceiling within 1536 MiB slice
const DEFAULT_TTL_MS = 3_000;
const DEFAULT_MAX_IN_FLIGHT = 32;

function estimateJsonBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
  } catch {
    return 1024;
  }
}

export function buildCanonicalParamsHash(params: Record<string, unknown>): string {
  const keys = Object.keys(params).sort();
  const normalized: Record<string, unknown> = {};
  for (const k of keys) {
    const v = params[k];
    if (v !== undefined) normalized[k] = v;
  }
  return crypto.createHash('sha256').update(JSON.stringify(normalized), 'utf8').digest('hex').slice(0, 24);
}

/**
 * Bounded in-process LRU + single-flight monitoring projection cache.
 *
 * Security & correctness invariants:
 * - Callers MUST authenticate & authorize every actor BEFORE calling getOrCompute.
 * - Never caches errors, 401/403 responses, credentials, or answer keys.
 * - Tracks monotonic invalidation epochs per tag (`global`, `session:<id>`, `room:<sesi>:<ruang>`):
 *   if an invalidation occurs while an in-flight DB computation is running, the finished result
 *   is NEVER stored into the cache (prevents stale in-flight repopulation races).
 * - Cancellation isolation: if one subscriber aborts its AbortSignal, only that caller rejects;
 *   the shared in-flight computation continues cleanly for remaining authorized subscribers.
 */
export class MonitoringProjectionCache {
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly ttlMs: number;
  private readonly maxInFlight: number;
  private readonly nowFn: () => number;

  private readonly entries = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, InFlightRecord>();
  private readonly tagEpochs = new Map<string, number>();

  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private coalesced = 0;
  private staleInFlightDiscarded = 0;
  private invalidations = 0;
  private evictions = 0;
  private bypasses = 0;

  constructor(config: MonitoringCacheConfig = {}) {
    this.maxEntries = Math.max(8, config.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.maxTotalBytes = Math.max(64 * 1024, config.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES);
    this.ttlMs = Math.max(250, config.ttlMs ?? DEFAULT_TTL_MS);
    this.maxInFlight = Math.max(2, config.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT);
    this.nowFn = config.nowFn ?? Date.now;
  }

  private getEpoch(tag: string): number {
    return this.tagEpochs.get(tag) ?? 0;
  }

  private captureEpochs(tags: readonly string[]): Map<string, number> {
    const snap = new Map<string, number>();
    snap.set('global', this.getEpoch('global'));
    for (const t of tags) {
      snap.set(t, this.getEpoch(t));
    }
    return snap;
  }

  private epochsStillValid(snap: ReadonlyMap<string, number>): boolean {
    for (const [tag, expected] of snap.entries()) {
      if (this.getEpoch(tag) !== expected) return false;
    }
    return true;
  }

  private deleteEntry(key: string): boolean {
    const existing = this.entries.get(key);
    if (!existing) return false;
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
    return true;
  }

  private evictIfNeeded(incomingBytes: number): void {
    const now = this.nowFn();
    for (const [k, ent] of this.entries.entries()) {
      if (ent.expiresAtMs <= now || !this.epochsStillValid(ent.epochSnapshot)) {
        this.deleteEntry(k);
      }
    }
    while (
      this.entries.size > 0 &&
      (this.entries.size >= this.maxEntries || this.totalBytes + incomingBytes > this.maxTotalBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      this.deleteEntry(oldestKey);
      this.evictions += 1;
    }
  }

  private store(key: string, value: unknown, tags: readonly string[], startEpochs: ReadonlyMap<string, number>): boolean {
    if (!this.epochsStillValid(startEpochs)) {
      this.staleInFlightDiscarded += 1;
      return false;
    }
    const bytes = estimateJsonBytes(value);
    if (bytes > this.maxTotalBytes) {
      return false;
    }
    this.deleteEntry(key);
    this.evictIfNeeded(bytes);
    const entry: CacheEntry = {
      key,
      value,
      bytes,
      tags: [...new Set(['global', ...tags])],
      expiresAtMs: this.nowFn() + this.ttlMs,
      epochSnapshot: new Map(startEpochs),
    };
    this.entries.set(key, entry);
    this.totalBytes += bytes;
    return true;
  }

  private awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) {
      const err = new Error('Monitoring request cancelled by caller.');
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const err = new Error('Monitoring request cancelled by caller.');
        err.name = 'AbortError';
        reject(err);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  }

  async getOrCompute<T>(args: {
    readonly key: string;
    readonly tags: readonly string[];
    readonly compute: () => Promise<T>;
    readonly signal?: AbortSignal;
    readonly bypassCache?: boolean;
  }): Promise<MonitoringCacheResult<T>> {
    const { key, tags, compute, signal, bypassCache = false } = args;

    if (bypassCache) {
      this.bypasses += 1;
      const value = await this.awaitWithAbort(compute(), signal);
      return { value, outcome: 'BYPASS', staleInFlightDiscarded: false };
    }

    const now = this.nowFn();
    const cached = this.entries.get(key);
    if (cached) {
      if (cached.expiresAtMs > now && this.epochsStillValid(cached.epochSnapshot)) {
        // Refresh LRU recency
        this.entries.delete(key);
        this.entries.set(key, cached);
        this.hits += 1;
        return { value: cached.value as T, outcome: 'HIT', staleInFlightDiscarded: false };
      }
      this.deleteEntry(key);
    }

    const existingFlight = this.inFlight.get(key);
    if (existingFlight && this.epochsStillValid(existingFlight.startEpochs)) {
      this.coalesced += 1;
      existingFlight.waiters += 1;
      try {
        const res = await this.awaitWithAbort(existingFlight.promise, signal);
        return {
          value: res.value as T,
          outcome: 'COALESCED',
          staleInFlightDiscarded: res.staleDiscarded,
        };
      } finally {
        existingFlight.waiters = Math.max(0, existingFlight.waiters - 1);
      }
    }

    if (this.inFlight.size >= this.maxInFlight) {
      this.bypasses += 1;
      const value = await this.awaitWithAbort(compute(), signal);
      return { value, outcome: 'BYPASS', staleInFlightDiscarded: false };
    }

    this.misses += 1;
    const startEpochs = this.captureEpochs(tags);
    const holder: { promise?: Promise<{ value: unknown; staleDiscarded: boolean }> } = {};
    const sharedPromise = (async () => {
      try {
        const value = await compute();
        const stored = this.store(key, value, tags, startEpochs);
        return { value, staleDiscarded: !stored && !this.epochsStillValid(startEpochs) };
      } finally {
        const cur = this.inFlight.get(key);
        if (cur && cur.promise === holder.promise) {
          this.inFlight.delete(key);
        }
      }
    })();
    holder.promise = sharedPromise;

    // Prevent unhandled rejection if the only caller aborts while compute later fails
    sharedPromise.catch(() => undefined);

    const rec: InFlightRecord = {
      key,
      tags,
      startEpochs,
      promise: sharedPromise,
      waiters: 1,
    };
    this.inFlight.set(key, rec);

    try {
      const res = await this.awaitWithAbort(sharedPromise, signal);
      return {
        value: res.value as T,
        outcome: 'MISS',
        staleInFlightDiscarded: res.staleDiscarded,
      };
    } finally {
      rec.waiters = Math.max(0, rec.waiters - 1);
    }
  }

  invalidateTags(tags: readonly string[]): number {
    this.invalidations += 1;
    const tagSet = new Set(tags.filter((t) => typeof t === 'string' && t.length > 0));
    if (tagSet.size === 0) return 0;

    for (const tag of tagSet) {
      this.tagEpochs.set(tag, this.getEpoch(tag) + 1);
    }

    let removed = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (tagSet.has('global') || entry.tags.some((t) => tagSet.has(t))) {
        if (this.deleteEntry(key)) removed += 1;
      }
    }
    return removed;
  }

  invalidateRoom(sesiId: string, ruangId?: string | null): number {
    const cleanSesi = sesiId.trim();
    const cleanRuang = ruangId ? ruangId.trim() : '';
    const tags: string[] = [];
    if (cleanSesi) {
      tags.push(`session:${cleanSesi}`);
      if (cleanRuang) {
        tags.push(`room:${cleanSesi}:${cleanRuang}`);
      }
    }
    tags.push('admin:all');
    return this.invalidateTags(tags);
  }

  invalidateChannel(channelName: string): number {
    const clean = channelName.trim();
    const m = /^exam_session:([^:]+):([^:]+)$/.exec(clean);
    if (m) {
      return this.invalidateRoom(m[1]!, m[2]!);
    }
    return this.invalidateTags(['admin:all']);
  }

  invalidateAll(): number {
    return this.invalidateTags(['global']);
  }

  stats(): MonitoringCacheStats {
    return {
      entries: this.entries.size,
      totalBytes: this.totalBytes,
      maxEntries: this.maxEntries,
      maxTotalBytes: this.maxTotalBytes,
      inFlightCount: this.inFlight.size,
      maxInFlight: this.maxInFlight,
      ttlMs: this.ttlMs,
      hits: this.hits,
      misses: this.misses,
      coalesced: this.coalesced,
      staleInFlightDiscarded: this.staleInFlightDiscarded,
      invalidations: this.invalidations,
      evictions: this.evictions,
      bypasses: this.bypasses,
    };
  }
}
