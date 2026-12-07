export interface EntryTokenRateLimitStatus {
  allowed: boolean;
  retryAfterSeconds: number;
  reason?: 'STUDENT_SESSION_COOLDOWN' | 'IP_ABUSE_COOLDOWN';
}

interface FailureBucket {
  count: number;
  windowStartedAtMs: number;
  lockedUntilMs: number;
  lastTouchedMs: number;
}

const DEFAULT_MAX_FAILURES = 10;
const DEFAULT_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_IP_MAX_FAILURES = 150;
const DEFAULT_IP_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_IP_COOLDOWN_MS = 2 * 60 * 1000;
const DEFAULT_MAX_USER_ENTRIES = 10_000;
const DEFAULT_MAX_IP_ENTRIES = 2_000;

export interface EntryTokenScopeOptions {
  ipAddress?: string | null;
  sessionScope?: string | null;
}

/**
 * FD-SEC-01: Bounded, in-memory entry-token rate limiter.
 * - Strictly isolates brute-force lockouts per `(userId, sessionScope)` so students sharing a school NAT IP
 *   never experience a collective lockout caused by one neighbor mistyping a token.
 * - Adds a secondary high-threshold NAT-safe per-IP failure bucket (`ip:<ip>`) to blunt automated multi-account
 *   credential/token spraying without penalizing legitimate token admissions or touching the database.
 * - Memory usage is strictly capped and FIFO/expired entries are evicted automatically. Note that limits reset on
 *   server process restart (documented trade-off to avoid per-attempt DB writes).
 */
export class EntryTokenRateLimiter {
  private readonly userBuckets = new Map<string, FailureBucket>();
  private readonly ipBuckets = new Map<string, FailureBucket>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly cooldownMs: number;
  private readonly ipMaxFailures: number;
  private readonly ipWindowMs: number;
  private readonly ipCooldownMs: number;
  private readonly maxUserEntries: number;
  private readonly maxIpEntries: number;

  constructor(options?: {
    maxFailures?: number;
    windowMs?: number;
    cooldownMs?: number;
    ipMaxFailures?: number;
    ipWindowMs?: number;
    ipCooldownMs?: number;
    maxUserEntries?: number;
    maxIpEntries?: number;
  }) {
    this.maxFailures = Math.max(1, options?.maxFailures ?? DEFAULT_MAX_FAILURES);
    this.windowMs = Math.max(1_000, options?.windowMs ?? DEFAULT_WINDOW_MS);
    this.cooldownMs = Math.max(1_000, options?.cooldownMs ?? DEFAULT_COOLDOWN_MS);
    this.ipMaxFailures = Math.max(1, options?.ipMaxFailures ?? DEFAULT_IP_MAX_FAILURES);
    this.ipWindowMs = Math.max(1_000, options?.ipWindowMs ?? DEFAULT_IP_WINDOW_MS);
    this.ipCooldownMs = Math.max(1_000, options?.ipCooldownMs ?? DEFAULT_IP_COOLDOWN_MS);
    this.maxUserEntries = Math.max(50, options?.maxUserEntries ?? DEFAULT_MAX_USER_ENTRIES);
    this.maxIpEntries = Math.max(20, options?.maxIpEntries ?? DEFAULT_MAX_IP_ENTRIES);
  }

  private static normalizeIp(ipAddress?: string | null): string {
    const cleanIp = typeof ipAddress === 'string' && ipAddress.trim() ? ipAddress.trim() : '';
    return cleanIp;
  }

  private static normalizeScope(scope?: string | null): string {
    const cleanScope = typeof scope === 'string' && scope.trim() ? scope.trim() : 'ALL';
    return cleanScope;
  }

  private buildUserKey(userId: string, scope?: string | null): string {
    return `user:${userId}:${EntryTokenRateLimiter.normalizeScope(scope)}`;
  }

  private resolveScopeArgs(
    ipOrOpts?: string | null | EntryTokenScopeOptions,
    maybeNowMs?: number
  ): { ip: string; sessionScope: string; nowMs: number } {
    if (ipOrOpts && typeof ipOrOpts === 'object') {
      return {
        ip: EntryTokenRateLimiter.normalizeIp(ipOrOpts.ipAddress),
        sessionScope: EntryTokenRateLimiter.normalizeScope(ipOrOpts.sessionScope),
        nowMs: maybeNowMs ?? Date.now(),
      };
    }
    return {
      ip: EntryTokenRateLimiter.normalizeIp(ipOrOpts),
      sessionScope: 'ALL',
      nowMs: maybeNowMs ?? Date.now(),
    };
  }

  private pruneBucketMap(
    buckets: Map<string, FailureBucket>,
    maxSize: number,
    windowMs: number,
    nowMs: number
  ): void {
    if (buckets.size < maxSize) return;
    let inspected = 0;
    let oldestKey: string | undefined;
    const unlockedFallback: string[] = [];
    for (const [k, b] of buckets.entries()) {
      if (oldestKey === undefined) oldestKey = k;
      inspected += 1;
      if (b.lockedUntilMs <= nowMs && nowMs - b.windowStartedAtMs > windowMs) {
        buckets.delete(k);
        if (buckets.size < maxSize) return;
      } else if (b.lockedUntilMs <= nowMs) {
        unlockedFallback.push(k);
      }
      if (inspected >= 16) break;
    }
    for (const k of unlockedFallback) {
      buckets.delete(k);
      if (buckets.size < maxSize) return;
    }
    if (buckets.size >= maxSize && oldestKey !== undefined) {
      buckets.delete(oldestKey);
    }
  }

  private checkSingleBucket(
    buckets: Map<string, FailureBucket>,
    key: string,
    windowMs: number,
    nowMs: number
  ): EntryTokenRateLimitStatus {
    const cur = buckets.get(key);
    if (!cur) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (cur.lockedUntilMs > nowMs) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((cur.lockedUntilMs - nowMs) / 1000)),
      };
    }
    if (nowMs - cur.windowStartedAtMs > windowMs) {
      buckets.delete(key);
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  private recordSingleFailure(
    buckets: Map<string, FailureBucket>,
    key: string,
    maxFailures: number,
    windowMs: number,
    cooldownMs: number,
    maxSize: number,
    nowMs: number
  ): EntryTokenRateLimitStatus {
    this.pruneBucketMap(buckets, maxSize, windowMs, nowMs);
    const cur = buckets.get(key);
    if (cur && cur.lockedUntilMs > nowMs) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((cur.lockedUntilMs - nowMs) / 1000)),
      };
    }
    let count = 1;
    let windowStartedAtMs = nowMs;
    if (cur && nowMs - cur.windowStartedAtMs <= windowMs) {
      count = cur.count + 1;
      windowStartedAtMs = cur.windowStartedAtMs;
    }
    if (cur) {
      buckets.delete(key);
    }
    const lockedUntilMs = count >= maxFailures ? nowMs + cooldownMs : 0;
    buckets.set(key, { count, windowStartedAtMs, lockedUntilMs, lastTouchedMs: nowMs });
    if (lockedUntilMs > nowMs) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(cooldownMs / 1000)),
      };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  check(
    userId: string,
    ipOrOpts?: string | null | EntryTokenScopeOptions,
    maybeNowMs?: number
  ): EntryTokenRateLimitStatus {
    const { ip, sessionScope, nowMs } = this.resolveScopeArgs(ipOrOpts, maybeNowMs);
    const userRes = this.checkSingleBucket(
      this.userBuckets,
      this.buildUserKey(userId, sessionScope),
      this.windowMs,
      nowMs
    );
    if (!userRes.allowed) {
      return { ...userRes, reason: 'STUDENT_SESSION_COOLDOWN' };
    }
    if (ip) {
      const ipRes = this.checkSingleBucket(
        this.ipBuckets,
        `ip:${ip}`,
        this.ipWindowMs,
        nowMs
      );
      if (!ipRes.allowed) {
        return { ...ipRes, reason: 'IP_ABUSE_COOLDOWN' };
      }
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  recordFailure(
    userId: string,
    ipOrOpts?: string | null | EntryTokenScopeOptions,
    maybeNowMs?: number
  ): EntryTokenRateLimitStatus {
    const { ip, sessionScope, nowMs } = this.resolveScopeArgs(ipOrOpts, maybeNowMs);
    const userRes = this.recordSingleFailure(
      this.userBuckets,
      this.buildUserKey(userId, sessionScope),
      this.maxFailures,
      this.windowMs,
      this.cooldownMs,
      this.maxUserEntries,
      nowMs
    );
    const ipRes = ip
      ? this.recordSingleFailure(
          this.ipBuckets,
          `ip:${ip}`,
          this.ipMaxFailures,
          this.ipWindowMs,
          this.ipCooldownMs,
          this.maxIpEntries,
          nowMs
        )
      : { allowed: true, retryAfterSeconds: 0 };

    if (!userRes.allowed && (!ipRes.allowed ? userRes.retryAfterSeconds >= ipRes.retryAfterSeconds : true)) {
      return { ...userRes, reason: 'STUDENT_SESSION_COOLDOWN' };
    }
    if (!ipRes.allowed) {
      return { ...ipRes, reason: 'IP_ABUSE_COOLDOWN' };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /**
   * Clears only the legitimate student/session failure bucket on successful entry admission.
   * Deliberately preserves any IP-level abuse counter so one valid user never resets a spray attack from an IP.
   */
  clear(userId: string, ipOrOpts?: string | null | EntryTokenScopeOptions): void {
    const { sessionScope } = this.resolveScopeArgs(ipOrOpts);
    this.userBuckets.delete(this.buildUserKey(userId, sessionScope));
    if (sessionScope !== 'ALL') {
      this.userBuckets.delete(this.buildUserKey(userId, 'ALL'));
    }
  }

  bucketCounts(): { userBuckets: number; ipBuckets: number } {
    return {
      userBuckets: this.userBuckets.size,
      ipBuckets: this.ipBuckets.size,
    };
  }

  resetAll(): void {
    this.userBuckets.clear();
    this.ipBuckets.clear();
  }
}

export const sharedEntryTokenRateLimiter = new EntryTokenRateLimiter();
