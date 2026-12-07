import crypto from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { extractTrustedClientIp as extractTrustedClientIpSemantic } from './trustedIp.js';

export interface BoundedRateLimitBucket {
  failures: number[];
  lockedUntilMs: number;
  lastTouchedMs: number;
}

export interface BoundedRateLimiter {
  check(keys: Array<{ key: string }>): { allowed: boolean; retryAfterSeconds: number };
  recordFailure(
    keys: Array<{ key: string; maxFailures: number; windowMs: number; cooldownMs: number }>
  ): { allowed: boolean; retryAfterSeconds: number };
  clear(key: string): void;
  size(): number;
}

export function createBoundedRateLimiter(options?: {
  maxEntries?: number;
  nowFn?: () => number;
}): BoundedRateLimiter {
  const maxEntries = Math.max(100, Math.min(20_000, options?.maxEntries ?? 5_000));
  const nowFn = options?.nowFn ?? (() => Date.now());
  const store = new Map<string, BoundedRateLimitBucket>();

  const pruneIfNeeded = (nowMs: number): void => {
    if (store.size < maxEntries) return;
    // Bounded O(1)-amortized incremental sweep: evict expired unlocked first, then unlocked LRU,
    // then oldest key only when 100% of sampled capacity is actively locked (guarantees hard memory cap).
    let inspected = 0;
    let oldestKey: string | undefined;
    const unlockedFallback: string[] = [];
    for (const [k, b] of store.entries()) {
      if (oldestKey === undefined) oldestKey = k;
      inspected += 1;
      const latest = b.failures[b.failures.length - 1] ?? b.lastTouchedMs;
      if (b.lockedUntilMs <= nowMs && nowMs - latest > 300_000) {
        store.delete(k);
        if (store.size < maxEntries) return;
      } else if (b.lockedUntilMs <= nowMs) {
        unlockedFallback.push(k);
      }
      if (inspected >= 16) break;
    }
    for (const k of unlockedFallback) {
      store.delete(k);
      if (store.size < maxEntries) return;
    }
    if (store.size >= maxEntries && oldestKey !== undefined) {
      store.delete(oldestKey);
    }
  };

  return {
    check(keys) {
      const nowMs = nowFn();
      let retrySec = 0;
      let blocked = false;

      for (const { key } of keys) {
        if (!key) continue;
        const bucket = store.get(key);
        if (!bucket) continue;
        if (bucket.lockedUntilMs > nowMs) {
          blocked = true;
          retrySec = Math.max(retrySec, Math.ceil((bucket.lockedUntilMs - nowMs) / 1000));
        }
      }

      return { allowed: !blocked, retryAfterSeconds: blocked ? Math.max(1, retrySec) : 0 };
    },

    recordFailure(keys) {
      const nowMs = nowFn();
      let retrySec = 0;
      let blocked = false;

      for (const spec of keys) {
        if (!spec.key) continue;
        pruneIfNeeded(nowMs);
        const existing = store.get(spec.key);
        if (existing) {
          store.delete(spec.key);
        }
        const recent = (existing?.failures ?? []).filter((ts) => nowMs - ts <= spec.windowMs);
        let lockedUntilMs = existing && existing.lockedUntilMs > nowMs ? existing.lockedUntilMs : 0;

        if (lockedUntilMs > nowMs) {
          blocked = true;
          retrySec = Math.max(retrySec, Math.ceil((lockedUntilMs - nowMs) / 1000));
        } else {
          recent.push(nowMs);
          if (recent.length >= spec.maxFailures) {
            lockedUntilMs = nowMs + spec.cooldownMs;
            blocked = true;
            retrySec = Math.max(retrySec, Math.ceil(spec.cooldownMs / 1000));
          }
        }

        store.set(spec.key, {
          failures: recent,
          lockedUntilMs,
          lastTouchedMs: nowMs,
        });
      }

      return { allowed: !blocked, retryAfterSeconds: blocked ? Math.max(1, retrySec) : 0 };
    },

    clear(key: string) {
      if (key) store.delete(key);
    },

    size: () => store.size,
  };
}

/**
 * Extracts and canonicalizes client IP semantically via `trustedIp.ts` (F23).
 */
export function extractTrustedClientIp(
  request: Pick<FastifyRequest, 'ip' | 'headers'> & { raw?: { socket?: { remoteAddress?: string | undefined } } },
  trustProxyHops: number,
  trustedProxyCidrs?: readonly string[]
): string {
  return extractTrustedClientIpSemantic(request, trustProxyHops, trustedProxyCidrs);
}

export function buildLoginRateLimitKeys(args: {
  roleHint: string;
  normalizedIdentifier: string;
  deviceId: string;
  clientIp: string;
}): {
  identKey: string;
  deviceKey: string;
  ipKey: string;
} {
  const devHash = crypto.createHash('sha256').update(args.deviceId || 'default-device', 'utf8').digest('hex').slice(0, 16);
  const normIp = (args.clientIp || 'UNKNOWN').trim().toLowerCase();
  return {
    identKey: `ident:${args.roleHint || 'ANY'}:${args.normalizedIdentifier}`,
    deviceKey: `dev:${devHash}`,
    ipKey: `ip:${normIp}`,
  };
}
