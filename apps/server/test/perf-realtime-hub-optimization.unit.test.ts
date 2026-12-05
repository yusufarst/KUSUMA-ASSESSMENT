import { describe, expect, it } from 'vitest';
import type { AuthenticatedContext } from '../src/auth/service.js';
import { RealtimeHub, type SseSink } from '../src/realtime/hub.js';

function makeAuthCtx(sessionId: string, role: 'SISWA' | 'PENGAWAS' | 'ADMIN' = 'SISWA'): AuthenticatedContext {
  return {
    session: {
      userId: `u-${sessionId}`,
      sessionId,
      role,
      linkedEntityId: sessionId,
      displayName: `User ${sessionId}`,
      mustChangePassword: false,
      credentialState: 'ACTIVE',
      isTeacher: false,
      isProctor: role === 'PENGAWAS',
      assignedMapel: [],
      accountEnv: 'OFFICIAL',
      authVersion: 1,
      sessionVersion: 1,
      lastReauthAt: null,
      deviceId: 'dev-1',
      clientType: 'WEB_BROWSER',
    },
    claimContext: {
      userId: `u-${sessionId}`,
      sessionId,
      authVersion: 1,
      sessionVersion: 1,
      accountEnv: 'OFFICIAL',
    },
  };
}

function makeFakeSink(): { sink: SseSink; chunks: string[]; closed: () => boolean } {
  const chunks: string[] = [];
  let isClosed = false;
  return {
    chunks,
    closed: () => isClosed,
    sink: {
      write(chunk: string) {
        if (isClosed) return false;
        chunks.push(chunk);
        return true;
      },
      end() {
        isClosed = true;
      },
      isClosed: () => isClosed,
      onDrain() {
        // noop
      },
    },
  };
}

describe('FD-PERF-02: RealtimeHub batched validation, single-stream wake, bounded fan-out jitter, and immediate revocation', () => {
  it('validates 100 concurrent idle streams with 1 single batch query per tick and immediately revokes invalid sessions with 0 post-revoke events', async () => {
    let fetcherCalls = 0;
    const batchSizes: number[] = [];
    const revokedSet = new Set<string>(['S-17', 'S-42', 'S-99']);

    const hub = new RealtimeHub({
      fetcher: async ({ cursor }) => {
        fetcherCalls += 1;
        return { events: [], nextCursor: cursor === 'HEAD' ? '10:0' : cursor, hasMore: false, resyncRequired: false };
      },
      sessionBatchValidator: async (batch) => {
        batchSizes.push(batch.length);
        return batch.filter((s) => revokedSet.has(s.sessionId)).map((s) => s.sessionId);
      },
      batchValidateIntervalMs: 60_000,
      staffSessionCheckMs: 5_000,
      studentSessionCheckMs: 5_000,
      fallbackFetchMs: 300_000,
      keepaliveMs: 60_000,
      notifyJitterMinMs: 0,
      notifyJitterMaxMs: 0,
    });

    const sinks = new Map<string, ReturnType<typeof makeFakeSink>>();
    try {
      for (let i = 0; i < 100; i += 1) {
        const sid = `S-${i}`;
        const fsink = makeFakeSink();
        sinks.set(sid, fsink);
        hub.attach({
          authCtx: makeAuthCtx(sid, i < 10 ? 'PENGAWAS' : 'SISWA'),
          channel: 'exam_session:SESI-1:PR-01',
          cursor: '10:0',
          sink: fsink.sink,
        });
      }
      expect(hub.stats().streams).toBe(100);
      expect(fetcherCalls).toBe(0);

      // Simulate due age and run 1 single batched validation tick
      const revokedCount = await hub.runBatchSessionValidation(Date.now() + 30_000);
      expect(revokedCount).toBe(3);
      expect(batchSizes).toEqual([100]);
      expect(fetcherCalls).toBe(0); // Idle streams did NOT trigger 100 rpc_sl5_fetch_realtime_events calls!
      expect(hub.stats().streams).toBe(97);

      // Every revoked session received session_revoked and closed cleanly; subsequent notify emits 0 events to them
      for (const badId of ['S-17', 'S-42', 'S-99']) {
        const s = sinks.get(badId)!;
        expect(s.closed()).toBe(true);
        expect(s.chunks.some((c) => c.startsWith('event: session_revoked'))).toBe(true);
        const beforeLen = s.chunks.length;
        hub.notifyChannel('exam_session:SESI-1:PR-01');
        await new Promise((r) => setTimeout(r, 20));
        expect(s.chunks.length).toBe(beforeLen);
      }

      // Immediate push revocation via revokeSession
      const pushRevoked = hub.revokeSession('S-5');
      expect(pushRevoked).toBe(1);
      expect(sinks.get('S-5')!.closed()).toBe(true);
      expect(hub.stats().streams).toBe(96);
    } finally {
      hub.close();
    }
  });

  it('wakeStream wakes only the targeted stream while notifyChannel applies bounded stagger jitter when >1 subscriber shares a channel', async () => {
    const fetchLog: Array<{ sid: string; at: number }> = [];
    const hub = new RealtimeHub({
      fetcher: async ({ authCtx, cursor }) => {
        fetchLog.push({ sid: authCtx.claimContext.sessionId, at: performance.now() });
        return { events: [], nextCursor: cursor, hasMore: false, resyncRequired: false };
      },
      staffRevalidateMs: 60_000,
      studentRevalidateMs: 60_000,
      keepaliveMs: 60_000,
      notifyJitterMinMs: 25,
      notifyJitterMaxMs: 60,
      random: () => 0.5,
    });

    try {
      const s1 = makeFakeSink();
      const s2 = makeFakeSink();
      const s3 = makeFakeSink();
      const id1 = hub.attach({ authCtx: makeAuthCtx('A1'), channel: 'exam_session:S1:PR-1', cursor: '1:0', sink: s1.sink });
      hub.attach({ authCtx: makeAuthCtx('A2'), channel: 'exam_session:S1:PR-1', cursor: '1:0', sink: s2.sink });
      hub.attach({ authCtx: makeAuthCtx('A3'), channel: 'exam_session:S1:PR-1', cursor: '1:0', sink: s3.sink });

      hub.wakeStream(id1);
      await new Promise((r) => setTimeout(r, 15));
      expect(fetchLog.map((x) => x.sid)).toEqual(['A1']);

      fetchLog.length = 0;
      const t0 = performance.now();
      hub.notifyChannel('exam_session:S1:PR-1');
      // At t=5ms (before jitter min 25ms), fan-out should not have fired all fetches yet
      await new Promise((r) => setTimeout(r, 5));
      expect(fetchLog.length).toBe(0);
      await new Promise((r) => setTimeout(r, 75));
      expect(fetchLog.map((x) => x.sid).sort()).toEqual(['A1', 'A2', 'A3']);
      expect(fetchLog[0]!.at - t0).toBeGreaterThanOrEqual(20);
    } finally {
      hub.close();
    }
  });
});
