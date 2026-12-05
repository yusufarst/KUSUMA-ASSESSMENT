import crypto from 'node:crypto';
import type { FastifyRequest } from 'fastify';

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
    // Pass 1: Remove expired/stale buckets
    for (const [k, b] of store.entries()) {
      const latest = b.failures[b.failures.length - 1] ?? b.lastTouchedMs;
      if (b.lockedUntilMs <= nowMs && nowMs - latest > 300_000) {
        store.delete(k);
      }
      if (store.size < maxEntries) return;
    }
    // Pass 2: Hard LRU cap eviction so memory never grows unbounded
    for (const k of store.keys()) {
      store.delete(k);
      if (store.size < maxEntries) return;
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

const VALID_IP_REGEX = /^[0-9a-fA-F.:]+$/;

/**
 * Extracts client IP safely:
 * - When `trustProxyHops <= 0` (direct Fastify loopback or untrusted proxy), NEVER reads spoofable headers.
 * - When `trustProxyHops > 0` (behind trusted Nginx loopback proxy), extracts the hop N positions from the right.
 */
export function extractTrustedClientIp(request: Pick<FastifyRequest, 'ip' | 'headers'>, trustProxyHops: number): string {
  const socketIp = typeof request.ip === 'string' && VALID_IP_REGEX.test(request.ip.trim()) ? request.ip.trim() : '127.0.0.1';
  if (trustProxyHops <= 0) {
    return socketIp;
  }

  const rawXff = request.headers['x-forwarded-for'];
  const xffStr = Array.isArray(rawXff) ? rawXff.join(',') : typeof rawXff === 'string' ? rawXff : '';
  if (xffStr) {
    const hops = xffStr
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= 64 && VALID_IP_REGEX.test(s));
    if (hops.length > 0) {
      const idx = Math.max(0, hops.length - trustProxyHops);
      return hops[idx]!;
    }
  }

  const realIp = typeof request.headers['x-real-ip'] === 'string' ? request.headers['x-real-ip'].trim() : '';
  if (realIp && realIp.length <= 64 && VALID_IP_REGEX.test(realIp)) {
    return realIp;
  }

  return socketIp;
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
  return {
    identKey: `ident:${args.roleHint || 'ANY'}:${args.normalizedIdentifier}`,
    deviceKey: `dev:${devHash}`,
    ipKey: `ip:${args.clientIp || 'unknown'}`,
  };
}
