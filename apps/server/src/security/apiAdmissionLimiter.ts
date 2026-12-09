import { RPC_REGISTRY } from '../gateway/rpcRegistry.js';
import type { ApprovedAppRole } from '../auth/types.js';

export type ApiCostClass =
  | 'AUTH_LOGIN'
  | 'AUTH_REFRESH'
  | 'ENTRY_TOKEN'
  | 'ANSWER_SAVE'
  | 'SUBMIT_RECOVERY'
  | 'INTEGRITY_EVENT'
  | 'READ_CHEAP'
  | 'SNAPSHOT_EXPORT'
  | 'ADMIN_MONITORING'
  | 'PROCTOR_MONITORING'
  | 'STAFF_CATALOG'
  | 'MEDIA_STREAM'
  | 'SSE_OPEN'
  | 'UNKNOWN_RPC';

export interface ClassBudgetConfig {
  readonly actorMaxPerWindow: number;
  readonly windowMs: number;
  readonly ipMaxPerWindow: number;
  readonly maxInFlight: number;
  readonly reservedCriticalSlots?: number;
}

interface CounterBucket {
  count: number;
  windowStartMs: number;
  lockedUntilMs: number;
  lastTouchedMs: number;
}

export interface AdmissionDecision {
  readonly allowed: boolean;
  readonly className: ApiCostClass;
  readonly retryAfterSeconds: number;
  readonly reason?: 'ACTOR_RATE_LIMITED' | 'IP_RATE_LIMITED' | 'CONCURRENCY_SATURATED';
  readonly release: () => void;
}

const DEFAULT_BUDGETS: Readonly<Record<ApiCostClass, ClassBudgetConfig>> = Object.freeze({
  AUTH_LOGIN: { actorMaxPerWindow: 20, windowMs: 60_000, ipMaxPerWindow: 600, maxInFlight: 64 },
  AUTH_REFRESH: { actorMaxPerWindow: 24, windowMs: 60_000, ipMaxPerWindow: 800, maxInFlight: 80 },
  ENTRY_TOKEN: { actorMaxPerWindow: 15, windowMs: 60_000, ipMaxPerWindow: 500, maxInFlight: 64 },
  ANSWER_SAVE: { actorMaxPerWindow: 90, windowMs: 60_000, ipMaxPerWindow: 4_000, maxInFlight: 140, reservedCriticalSlots: 20 },
  SUBMIT_RECOVERY: { actorMaxPerWindow: 30, windowMs: 60_000, ipMaxPerWindow: 2_000, maxInFlight: 100, reservedCriticalSlots: 30 },
  INTEGRITY_EVENT: { actorMaxPerWindow: 60, windowMs: 60_000, ipMaxPerWindow: 3_000, maxInFlight: 90 },
  READ_CHEAP: { actorMaxPerWindow: 180, windowMs: 60_000, ipMaxPerWindow: 6_000, maxInFlight: 180 },
  SNAPSHOT_EXPORT: { actorMaxPerWindow: 60, windowMs: 60_000, ipMaxPerWindow: 2_000, maxInFlight: 14, reservedCriticalSlots: 4 },
  ADMIN_MONITORING: { actorMaxPerWindow: 60, windowMs: 60_000, ipMaxPerWindow: 2_000, maxInFlight: 8 },
  PROCTOR_MONITORING: { actorMaxPerWindow: 60, windowMs: 60_000, ipMaxPerWindow: 2_000, maxInFlight: 16 },
  STAFF_CATALOG: { actorMaxPerWindow: 60, windowMs: 60_000, ipMaxPerWindow: 2_000, maxInFlight: 10 },
  MEDIA_STREAM: { actorMaxPerWindow: 120, windowMs: 60_000, ipMaxPerWindow: 5_000, maxInFlight: 96 },
  SSE_OPEN: { actorMaxPerWindow: 16, windowMs: 60_000, ipMaxPerWindow: 1_200, maxInFlight: 64, reservedCriticalSlots: 8 },
  UNKNOWN_RPC: { actorMaxPerWindow: 12, windowMs: 60_000, ipMaxPerWindow: 120, maxInFlight: 16 },
});

const NOOP_RELEASE = () => {};

/**
 * Normalize request URL/method into a bounded `ApiCostClass` before heavy auth/DB work (F08/#064).
 */
export function classifyApiRequest(method: string, url: string, verifiedRole?: ApprovedAppRole): ApiCostClass {
  const pathOnly = url.split('?')[0] ?? '/';
  const verb = method.toUpperCase();
  if (verb === 'POST') {
    if (pathOnly === '/api/database/rpc/rpc_get_proctor_room_snapshot') {
      if (verifiedRole === 'PENGAWAS') return 'PROCTOR_MONITORING';
      if (verifiedRole === 'ADMIN') return 'ADMIN_MONITORING';
    }
    if (pathOnly === '/api/database/rpc/rpc_get_admin_monitoring_snapshot' && verifiedRole === 'ADMIN') {
      return 'ADMIN_MONITORING';
    }
  }
  if (
    verb === 'GET' && (verifiedRole === 'ADMIN' || verifiedRole === 'GURU') &&
    (pathOnly === '/api/admin/catalog/packages' || pathOnly === '/api/admin/catalog/questions')
  ) return 'STAFF_CATALOG';
  if (pathOnly.startsWith('/api/auth/login')) return 'AUTH_LOGIN';
  if (pathOnly.startsWith('/api/auth/refresh')) return 'AUTH_REFRESH';
  if (pathOnly.startsWith('/api/exam/continuity/reconcile-answers') || pathOnly.startsWith('/api/exam/proctor-token/redeem')) {
    return 'SUBMIT_RECOVERY';
  }
  if (pathOnly.startsWith('/api/exam/integrity/events')) return 'INTEGRITY_EVENT';
  if (pathOnly.startsWith('/api/media/')) return 'MEDIA_STREAM';
  if (pathOnly.startsWith('/api/realtime/')) return 'SSE_OPEN';

  if (pathOnly.startsWith('/api/database/rpc/')) {
    const fnName = pathOnly.slice('/api/database/rpc/'.length).trim();
    if (fnName === 'rpc_save_answer_batch') return 'ANSWER_SAVE';
    if (
      fnName === 'rpc_submit_exam_attempt' ||
      fnName === 'rpc_reconcile_supervised_answers' ||
      fnName === 'rpc_redeem_proctor_token' ||
      fnName === 'rpc_sl6_redeem_exam_unlock_qr' ||
      fnName === 'rpc_claim_exam_writer_lease'
    ) {
      return 'SUBMIT_RECOVERY';
    }
    if (fnName === 'rpc_report_violation_pending' || fnName === 'rpc_release_violation_grace' || fnName === 'rpc_finalize_violation_grace' || fnName === 'rpc_record_exam_integrity_event') {
      return 'INTEGRITY_EVENT';
    }
    if (fnName === 'rpc_resolve_student_session_token' || fnName === 'rpc_start_official_exam') {
      return 'ENTRY_TOKEN';
    }
    if (
      fnName.includes('snapshot') ||
      fnName.includes('monitoring') ||
      fnName.includes('violation_history') ||
      fnName.includes('analysis') ||
      fnName.includes('audit') ||
      fnName.includes('results')
    ) {
      return Object.prototype.hasOwnProperty.call(RPC_REGISTRY, fnName) ? 'SNAPSHOT_EXPORT' : 'UNKNOWN_RPC';
    }
    if (Object.prototype.hasOwnProperty.call(RPC_REGISTRY, fnName)) return 'READ_CHEAP';
    return 'UNKNOWN_RPC';
  }

  if (verb === 'GET' && pathOnly.startsWith('/api/database/records/')) {
    return 'READ_CHEAP';
  }
  if (pathOnly.startsWith('/api/scoring/') || pathOnly.startsWith('/api/admin/') || pathOnly.startsWith('/api/lcr/')) {
    return 'SNAPSHOT_EXPORT';
  }
  return 'READ_CHEAP';
}

/**
 * Bounded O(1)-amortized admission limiter with per-verified-actor quotas, NAT-friendly per-IP ceilings,
 * per-class in-flight concurrency tracking, and lock-preserving incremental eviction.
 */
export class ApiAdmissionLimiter {
  private readonly actorBuckets = new Map<string, CounterBucket>();
  private readonly ipBuckets = new Map<string, CounterBucket>();
  private readonly inFlightByClass = new Map<ApiCostClass, number>();
  private readonly maxEntries: number;
  private readonly nowFn: () => number;
  private readonly budgets: Readonly<Record<ApiCostClass, ClassBudgetConfig>>;

  constructor(options?: {
    maxEntries?: number;
    nowFn?: () => number;
    budgets?: Partial<Record<ApiCostClass, ClassBudgetConfig>>;
  }) {
    this.maxEntries = Math.max(200, Math.min(30_000, options?.maxEntries ?? 10_000));
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.budgets = { ...DEFAULT_BUDGETS, ...(options?.budgets ?? {}) };
  }

  /**
   * Amortized O(1) incremental prune: probes at most 16 oldest entries in Map insertion order,
   * never evicting actively locked/cooling buckets ahead of unlocked stale ones.
   */
  private incrementalEvict(store: Map<string, CounterBucket>, nowMs: number, windowMs: number): void {
    if (store.size < this.maxEntries) return;
    let inspected = 0;
    let oldestKey: string | undefined;
    const unlockedCandidates: string[] = [];
    for (const [k, b] of store.entries()) {
      if (oldestKey === undefined) oldestKey = k;
      inspected += 1;
      if (b.lockedUntilMs <= nowMs && nowMs - b.windowStartMs > windowMs) {
        store.delete(k);
        if (store.size < this.maxEntries) return;
      } else if (b.lockedUntilMs <= nowMs) {
        unlockedCandidates.push(k);
      }
      if (inspected >= 16) break;
    }
    for (const k of unlockedCandidates) {
      store.delete(k);
      if (store.size < this.maxEntries) return;
    }
    if (store.size >= this.maxEntries && oldestKey !== undefined) {
      store.delete(oldestKey);
    }
  }

  private hitBucket(
    store: Map<string, CounterBucket>,
    key: string,
    maxCount: number,
    windowMs: number,
    nowMs: number
  ): { allowed: boolean; retryAfterSeconds: number } {
    const existing = store.get(key);
    if (existing && existing.lockedUntilMs > nowMs) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((existing.lockedUntilMs - nowMs) / 1000)),
      };
    }

    if (!existing) {
      this.incrementalEvict(store, nowMs, windowMs);
      store.set(key, { count: 1, windowStartMs: nowMs, lockedUntilMs: 0, lastTouchedMs: nowMs });
      return { allowed: true, retryAfterSeconds: 0 };
    }

    store.delete(key);
    const windowExpired = nowMs - existing.windowStartMs >= windowMs;
    const nextCount = windowExpired ? 1 : existing.count + 1;
    const nextStart = windowExpired ? nowMs : existing.windowStartMs;
    const exceeded = nextCount > maxCount;
    const lockedUntilMs = exceeded ? nextStart + windowMs : 0;

    store.set(key, {
      count: nextCount,
      windowStartMs: nextStart,
      lockedUntilMs,
      lastTouchedMs: nowMs,
    });

    if (exceeded) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 1000)),
      };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  admit(args: {
    className: ApiCostClass;
    actorKey?: string | null;
    ipKey?: string | null;
    isStaff?: boolean;
    isCriticalPriority?: boolean;
  }): AdmissionDecision {
    const nowMs = this.nowFn();
    const budget = this.budgets[args.className];
    // Independent in-flight slots keep catalog and export work out of the monitoring budget.
    // The original rate family still charges each actor and IP across all four classes.
    const rateClass =
      args.className === 'ADMIN_MONITORING' || args.className === 'PROCTOR_MONITORING' || args.className === 'STAFF_CATALOG'
        ? 'SNAPSHOT_EXPORT'
        : args.className;
    const rateBudget = this.budgets[rateClass];
    const currentInFlight = this.inFlightByClass.get(args.className) ?? 0;

    const reserved = budget.reservedCriticalSlots ?? 0;
    const nonCriticalCap = Math.max(1, budget.maxInFlight - reserved);
    const hasPriority = Boolean(args.isStaff || args.isCriticalPriority || args.className === 'SUBMIT_RECOVERY');
    const effectiveCap = hasPriority ? budget.maxInFlight : nonCriticalCap;

    if (currentInFlight >= effectiveCap) {
      return {
        allowed: false,
        className: args.className,
        retryAfterSeconds: 2,
        reason: 'CONCURRENCY_SATURATED',
        release: NOOP_RELEASE,
      };
    }

    const cleanActor = typeof args.actorKey === 'string' && args.actorKey.trim()
      ? args.actorKey.trim().slice(0, 96)
      : '';
    if (cleanActor) {
      const actorRes = this.hitBucket(
        this.actorBuckets,
        `${rateClass}:a:${cleanActor}`,
        args.isStaff ? rateBudget.actorMaxPerWindow * 2 : rateBudget.actorMaxPerWindow,
        rateBudget.windowMs,
        nowMs
      );
      if (!actorRes.allowed) {
        return {
          allowed: false,
          className: args.className,
          retryAfterSeconds: actorRes.retryAfterSeconds,
          reason: 'ACTOR_RATE_LIMITED',
          release: NOOP_RELEASE,
        };
      }
    }

    const cleanIp = typeof args.ipKey === 'string' && args.ipKey.trim()
      ? args.ipKey.trim().slice(0, 64)
      : 'UNKNOWN';
    const ipRes = this.hitBucket(
      this.ipBuckets,
      `${rateClass}:ip:${cleanIp}`,
      rateBudget.ipMaxPerWindow,
      rateBudget.windowMs,
      nowMs
    );
    if (!ipRes.allowed) {
      return {
        allowed: false,
        className: args.className,
        retryAfterSeconds: ipRes.retryAfterSeconds,
        reason: 'IP_RATE_LIMITED',
        release: NOOP_RELEASE,
      };
    }

    this.inFlightByClass.set(args.className, currentInFlight + 1);
    let released = false;
    return {
      allowed: true,
      className: args.className,
      retryAfterSeconds: 0,
      release: () => {
        if (released) return;
        released = true;
        const cur = this.inFlightByClass.get(args.className) ?? 0;
        this.inFlightByClass.set(args.className, Math.max(0, cur - 1));
      },
    };
  }

  stats(): { actorBuckets: number; ipBuckets: number; totalInFlight: number } {
    let totalInFlight = 0;
    for (const v of this.inFlightByClass.values()) totalInFlight += v;
    return {
      actorBuckets: this.actorBuckets.size,
      ipBuckets: this.ipBuckets.size,
      totalInFlight,
    };
  }

  resetAll(): void {
    this.actorBuckets.clear();
    this.ipBuckets.clear();
    this.inFlightByClass.clear();
  }
}
