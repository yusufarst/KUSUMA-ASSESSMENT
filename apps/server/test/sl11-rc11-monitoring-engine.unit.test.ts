import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  APPROVED_MIGRATION_MANIFEST,
  PRODUCTION_MIGRATION_MANIFEST,
  verifyFilesystemMigrationsAgainstManifest,
} from '../src/db/migrationManifest.js';
import { DENIED_RPCS, RPC_REGISTRY } from '../src/gateway/rpcRegistry.js';
import {
  MonitoringProjectionCache,
  buildCanonicalParamsHash,
} from '../src/monitoring/projectionCache.js';
import { RealtimeHub, type SseSink } from '../src/realtime/hub.js';
import { ApiAdmissionLimiter, classifyApiRequest } from '../src/security/apiAdmissionLimiter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');

describe('SL11-RC11 Unified Monitoring Engine & Migration 49 Contracts', () => {
  it('verifies the appended migration against both manifests and preserves the sealed RC11 step', () => {
    expect(APPROVED_MIGRATION_MANIFEST).toHaveLength(54);
    expect(PRODUCTION_MIGRATION_MANIFEST).toHaveLength(54);
    const step49 = APPROVED_MIGRATION_MANIFEST[48]!;
    expect(step49).toMatchObject({
      seqNo: 49,
      migrationName: '0029_sl11_rc11_unified_monitoring_projections.sql',
      sha256: '890c28e47197fd2dc181c32709f7f150cabbbcf73db9a980ffcedc4f58109556',
    });
    expect(APPROVED_MIGRATION_MANIFEST[49]).toMatchObject({
      seqNo: 50,
      migrationName: '0030_rc11_successor_scoped_admin_reads_and_session_guards.sql',
    });

    const loadedStaging = verifyFilesystemMigrationsAgainstManifest({
      migrationsDir: path.join(REPO_ROOT, 'migrations'),
      standaloneMigrationsDir: path.join(REPO_ROOT, 'apps/server/db/standalone-migrations'),
      manifest: APPROVED_MIGRATION_MANIFEST,
    });
    expect(loadedStaging).toHaveLength(54);

    const loadedProd = verifyFilesystemMigrationsAgainstManifest({
      migrationsDir: path.join(REPO_ROOT, 'migrations'),
      standaloneMigrationsDir: path.join(REPO_ROOT, 'apps/server/db/standalone-migrations'),
      productionMigrationsDir: path.join(REPO_ROOT, 'apps/server/db/production-migrations'),
      manifest: PRODUCTION_MIGRATION_MANIFEST,
    });
    expect(loadedProd).toHaveLength(54);
  });

  it('registers RC11 monitoring RPCs with strict role guards and blocks internal scope verifier from direct RPC calls', () => {
    const adminRpc = RPC_REGISTRY.rpc_get_admin_monitoring_snapshot;
    expect(adminRpc).toBeDefined();
    expect(adminRpc?.allowedRoles).toEqual(['ADMIN']);
    expect(adminRpc?.isMutation).toBe(false);

    for (const name of ['rpc_admin_exam_readiness_summary', 'rpc_admin_list_exam_session_summaries']) {
      expect(RPC_REGISTRY[name]).toMatchObject({ allowedRoles: ['ADMIN'], isMutation: false });
    }

    const histRpc = RPC_REGISTRY.rpc_get_attempt_violation_history;
    expect(histRpc).toBeDefined();
    expect(histRpc?.allowedRoles).toEqual(['ADMIN', 'PENGAWAS']);
    expect(histRpc?.isMutation).toBe(false);

    expect(RPC_REGISTRY.rpc_verify_monitoring_scope).toBeUndefined();
    expect(DENIED_RPCS.rpc_verify_monitoring_scope?.category).toBe('INTERNAL_ONLY');
  });

  it('coalesces concurrent equivalent requests with single-flight and serves warm hits within TTL', async () => {
    let now = 1_000_000;
    const cache = new MonitoringProjectionCache({ ttlMs: 3_000, nowFn: () => now });
    let computeCount = 0;

    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    const p1 = cache.getOrCompute({
      key: 'OFFICIAL:ADMIN:S1:ALL',
      tags: ['session:S1', 'admin:all'],
      compute: async () => {
        computeCount += 1;
        await gate;
        return { revision: 'rev-1', total: 427 };
      },
    });
    const p2 = cache.getOrCompute({
      key: 'OFFICIAL:ADMIN:S1:ALL',
      tags: ['session:S1', 'admin:all'],
      compute: async () => {
        computeCount += 1;
        return { revision: 'should-not-run', total: 0 };
      },
    });
    const p3 = cache.getOrCompute({
      key: 'OFFICIAL:ADMIN:S1:ALL',
      tags: ['session:S1', 'admin:all'],
      compute: async () => {
        computeCount += 1;
        return { revision: 'should-not-run', total: 0 };
      },
    });

    release();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(computeCount).toBe(1);
    expect(r1.outcome).toBe('MISS');
    expect(r2.outcome).toBe('COALESCED');
    expect(r3.outcome).toBe('COALESCED');
    expect(r2.value).toEqual({ revision: 'rev-1', total: 427 });

    const r4 = await cache.getOrCompute({
      key: 'OFFICIAL:ADMIN:S1:ALL',
      tags: ['session:S1', 'admin:all'],
      compute: async () => {
        computeCount += 1;
        return { revision: 'rev-2', total: 427 };
      },
    });
    expect(r4.outcome).toBe('HIT');
    expect(computeCount).toBe(1);

    // After TTL expires, recomputes cleanly
    now += 3_500;
    const r5 = await cache.getOrCompute({
      key: 'OFFICIAL:ADMIN:S1:ALL',
      tags: ['session:S1', 'admin:all'],
      compute: async () => {
        computeCount += 1;
        return { revision: 'rev-2', total: 428 };
      },
    });
    expect(r5.outcome).toBe('MISS');
    expect(r5.value).toEqual({ revision: 'rev-2', total: 428 });
    expect(computeCount).toBe(2);
  });

  it('prevents stale in-flight computations from repopulating cache after an invalidation race', async () => {
    const cache = new MonitoringProjectionCache({ ttlMs: 5_000 });
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });

    const slowReq = cache.getOrCompute({
      key: 'OFFICIAL:PENGAWAS:S1:R1A',
      tags: ['session:S1', 'room:S1:R1A', 'admin:all'],
      compute: async () => {
        await slowGate;
        return { version: 'stale-before-mutation' };
      },
    });

    // Invalidation arrives while slowReq is still running in PostgreSQL
    cache.invalidateChannel('exam_session:S1:R1A');

    // Release slow query: must NOT repopulate cache
    releaseSlow();
    const slowRes = await slowReq;
    expect(slowRes.staleInFlightDiscarded).toBe(true);
    expect(cache.stats().staleInFlightDiscarded).toBe(1);
    expect(cache.stats().entries).toBe(0);

    // Next request must miss and compute fresh authoritative data
    const freshRes = await cache.getOrCompute({
      key: 'OFFICIAL:PENGAWAS:S1:R1A',
      tags: ['session:S1', 'room:S1:R1A', 'admin:all'],
      compute: async () => ({ version: 'fresh-after-mutation' }),
    });
    expect(freshRes.outcome).toBe('MISS');
    expect(freshRes.value).toEqual({ version: 'fresh-after-mutation' });
  });

  it('isolates caller cancellation so aborting subscriber A does not break subscriber B', async () => {
    const cache = new MonitoringProjectionCache({ ttlMs: 5_000 });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    const ctrlA = new AbortController();
    const reqA = cache.getOrCompute({
      key: 'OFFICIAL:ADMIN:S1:P0',
      tags: ['session:S1', 'admin:all'],
      signal: ctrlA.signal,
      compute: async () => {
        await gate;
        return { ok: true, rows: 100 };
      },
    });
    const reqB = cache.getOrCompute({
      key: 'OFFICIAL:ADMIN:S1:P0',
      tags: ['session:S1', 'admin:all'],
      compute: async () => ({ ok: false, rows: 0 }),
    });

    ctrlA.abort();
    await expect(reqA).rejects.toMatchObject({ name: 'AbortError' });

    release();
    const resB = await reqB;
    expect(resB.outcome).toBe('COALESCED');
    expect(resB.value).toEqual({ ok: true, rows: 100 });
  });

  it('enforces bounded entry and byte limits via LRU eviction and stable canonical param hashing', async () => {
    const cache = new MonitoringProjectionCache({ maxEntries: 8, maxTotalBytes: 64 * 1024, ttlMs: 10_000 });
    const h1 = buildCanonicalParamsHash({ b: 2, a: 1 });
    const h2 = buildCanonicalParamsHash({ a: 1, b: 2 });
    expect(h1).toBe(h2);

    for (let i = 0; i < 12; i += 1) {
      await cache.getOrCompute({
        key: `k-${i}`,
        tags: ['admin:all'],
        compute: async () => ({ idx: i, pad: 'x'.repeat(256) }),
      });
    }
    const st = cache.stats();
    expect(st.entries).toBeLessThanOrEqual(8);
    expect(st.totalBytes).toBeLessThanOrEqual(64 * 1024);
    expect(st.evictions).toBeGreaterThanOrEqual(4);
  });

  it('classifies RC11 monitoring RPCs under SNAPSHOT_EXPORT and protects DB pool headroom below 24', () => {
    expect(classifyApiRequest('POST', '/api/database/rpc/rpc_get_admin_monitoring_snapshot')).toBe('SNAPSHOT_EXPORT');
    expect(classifyApiRequest('POST', '/api/database/rpc/rpc_get_attempt_violation_history')).toBe('SNAPSHOT_EXPORT');
    expect(classifyApiRequest('POST', '/api/database/rpc/rpc_get_proctor_room_snapshot')).toBe('SNAPSHOT_EXPORT');

    const limiter = new ApiAdmissionLimiter();
    const releases: Array<() => void> = [];
    for (let i = 0; i < 14; i += 1) {
      const dec = limiter.admit({ className: 'SNAPSHOT_EXPORT', actorKey: `adm-${i}`, ipKey: '10.0.0.1', isStaff: true });
      expect(dec.allowed).toBe(true);
      releases.push(dec.release);
    }
    // 15th concurrent SNAPSHOT_EXPORT saturates before exhausting serverPoolMax=24
    const over = limiter.admit({ className: 'SNAPSHOT_EXPORT', actorKey: 'adm-15', ipKey: '10.0.0.1', isStaff: true });
    expect(over.allowed).toBe(false);
    expect(over.reason).toBe('CONCURRENCY_SATURATED');

    // Critical student autosave/submit STILL admitted cleanly while monitoring is saturated
    const studentSave = limiter.admit({ className: 'ANSWER_SAVE', actorKey: 'stu-1', ipKey: '10.0.0.2', isStaff: false });
    expect(studentSave.allowed).toBe(true);
    studentSave.release();
    for (const rel of releases) rel();
  });

  it('wires RealtimeHub channel notifications to cache invalidation and reserves staff SSE capacity within 700 limit', () => {
    const cache = new MonitoringProjectionCache({ ttlMs: 10_000 });
    const spy = vi.spyOn(cache, 'invalidateChannel');
    const hub = new RealtimeHub({
      maxStreams: 20,
      reservedStaffStreams: 4,
      fetcher: async () => ({ events: [], nextCursor: '1:0', hasMore: false, resyncRequired: false }),
      onChannelNotify: (ch) => {
        cache.invalidateChannel(ch);
      },
    });
    const makeSink = (): SseSink => ({
      write: () => true,
      end: () => undefined,
      isClosed: () => false,
      onDrain: () => undefined,
    });
    // Fill all 16 student slots (20 - 4 reserved for staff)
    for (let i = 0; i < 16; i += 1) {
      hub.attach({
        authCtx: {
          session: {
            userId: `stu-${i}`,
            sessionId: `sid-stu-${i}`,
            role: 'SISWA',
            linkedEntityId: `S-${i}`,
            displayName: `Stu ${i}`,
            mustChangePassword: false,
            credentialState: 'ACTIVE',
            isTeacher: false,
            isProctor: false,
            assignedMapel: [],
            accountEnv: 'OFFICIAL',
            authVersion: 1,
            sessionVersion: 1,
            lastReauthAt: null,
            deviceId: 'dev',
            clientType: 'WEB_BROWSER',
          },
          claimContext: { userId: `stu-${i}`, sessionId: `sid-stu-${i}`, role: 'SISWA', accountEnv: 'OFFICIAL', authVersion: 1, sessionVersion: 1 },
        },
        channel: 'exam_session:S1:R1A',
        cursor: '1:0',
        sink: makeSink(),
      });
    }
    // 17th student is cleanly rejected (503) to preserve staff monitoring headroom
    expect(() => hub.assertCapacity('sid-stu-17', 'SISWA')).toThrow();
    // Staff monitoring stream STILL succeeds inside the 4 reserved staff slots!
    expect(() => hub.assertCapacity('sid-adm-1', 'ADMIN')).not.toThrow();
    expect(() => hub.assertCapacity('sid-prw-1', 'PENGAWAS')).not.toThrow();

    hub.notifyChannel('exam_session:S1:R1A');
    expect(spy).toHaveBeenCalledWith('exam_session:S1:R1A');
    hub.close();
  });
});
