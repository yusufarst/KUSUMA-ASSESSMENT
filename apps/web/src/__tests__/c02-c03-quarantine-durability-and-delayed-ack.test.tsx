import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { validateSaveAnswerBatchEnvelope } from '@/lib/answerAckContract';
import {
  acknowledgeBatchSaved,
  atomicQuarantineAndClearAttempt,
  buildRpcAnswerPayload,
  getAttemptAnswers,
  getQuarantineDegradedState,
  getQuarantinedSupersededDrafts,
  getStorageHealthStatus,
  markBatchSyncDelayed,
  markBatchSyncing,
  mergeMonotonicAnswerSnapshots,
  putLocalAnswerEdit,
  reconcileServerAndLocalAnswers,
  resetInMemoryExamStorageForTest,
  retryQuarantineAndClearAttempt,
  saveAttemptMeta,
  type LocalAnswerRecord,
} from '@/lib/examStorage';
import { resetServerClockForTest } from '@/lib/serverClock';

type FaultMode =
  | 'NONE'
  | 'ABORT_QUARANTINE_TX'
  | 'QUOTA_QUARANTINE_TX'
  | 'WRITE_ERROR_QUARANTINE_TX'
  | 'OPEN_ERROR';

interface MockDbHarness {
  stores: Map<string, Map<string, Record<string, unknown>>>;
  faultMode: FaultMode;
  indexedDB: IDBFactory;
  resetStores: () => void;
}

function createTransactionalMockIndexedDb(): MockDbHarness {
  const stores = new Map<string, Map<string, Record<string, unknown>>>([
    ['attempt_meta', new Map()],
    ['continuity_nonces', new Map()],
    ['answer_records', new Map()],
    ['attempt_questions', new Map()],
    ['incident_journal', new Map()],
    ['terminal_tombstones', new Map()],
    ['browser_profile', new Map()],
  ]);
  const keyPaths = new Map<string, string>([
    ['attempt_meta', 'attemptId'],
    ['continuity_nonces', 'scopeKey'],
    ['answer_records', 'key'],
    ['attempt_questions', 'attemptId'],
    ['incident_journal', 'incidentId'],
    ['terminal_tombstones', 'attemptId'],
    ['browser_profile', 'key'],
  ]);

  const harness: MockDbHarness = {
    stores,
    faultMode: 'NONE',
    resetStores: () => {
      for (const m of stores.values()) m.clear();
    },
    indexedDB: {} as IDBFactory,
  };

  const cloneVal = <T,>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

  const createDbObj = (): IDBDatabase => {
    const dbObj: Partial<IDBDatabase> = {
      objectStoreNames: {
        contains: (name: string) => stores.has(name),
        length: stores.size,
        item: () => null,
        [Symbol.iterator]: function* () {
          yield* stores.keys();
        },
      } as unknown as DOMStringList,
      close: () => undefined,
      createObjectStore: (name: string, opts?: IDBObjectStoreParameters) => {
        if (!stores.has(name)) stores.set(name, new Map());
        if (typeof opts?.keyPath === 'string') keyPaths.set(name, opts.keyPath);
        return {
          createIndex: () => ({} as IDBIndex),
        } as unknown as IDBObjectStore;
      },
      transaction: (storeNames: string | string[]) => {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        // Snapshot staging copy so aborting rolls back every store mutation atomically
        const staged = new Map<string, Map<string, Record<string, unknown>>>();
        for (const n of names) {
          const cur = stores.get(n) ?? new Map<string, Record<string, unknown>>();
          const copy = new Map<string, Record<string, unknown>>();
          for (const [k, v] of cur.entries()) copy.set(k, cloneVal(v));
          staged.set(n, copy);
        }

        let txSettled = false;
        let txFailed = false;
        let pendingReqError: DOMException | Error | null = null;
        const tx: Partial<IDBTransaction> = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          error: null,
          abort: () => {
            if (txSettled) return;
            txSettled = true;
            txFailed = true;
            setTimeout(() => {
              tx.onabort?.call(tx as unknown as IDBTransaction, new Event('abort'));
            }, 0);
          },
          objectStore: (storeName: string) => {
            const storeMap = staged.get(storeName);
            const kp = keyPaths.get(storeName) ?? 'key';
            if (!storeMap) throw new Error(`Unknown store ${storeName}`);

            const makeReq = <T,>(fn: () => T): IDBRequest<T> => {
              const req: Partial<IDBRequest<T>> = { onsuccess: null, onerror: null };
              queueMicrotask(() => {
                try {
                  if (txFailed) {
                    const err = pendingReqError ?? new DOMException('Aborted', 'AbortError');
                    (req as { error: DOMException | Error }).error = err;
                    req.onerror?.call(req as unknown as IDBRequest<T>, new Event('error'));
                    return;
                  }
                  const res = fn();
                  (req as { result: T }).result = res;
                  req.onsuccess?.call(req as unknown as IDBRequest<T>, new Event('success'));
                } catch (err) {
                  txFailed = true;
                  pendingReqError = err as DOMException | Error;
                  (tx as { error: DOMException | Error }).error = pendingReqError;
                  (req as { error: DOMException | Error }).error = pendingReqError;
                  req.onerror?.call(req as unknown as IDBRequest<T>, new Event('error'));
                }
              });
              return req as IDBRequest<T>;
            };

            return {
              get: (k: IDBValidKey) =>
                makeReq(() => cloneVal(storeMap.get(String(k)))),
              put: (val: Record<string, unknown>) =>
                makeReq(() => {
                  const key = String(val[kp]);
                  if (
                    storeName === 'browser_profile' &&
                    key.startsWith('quarantined_drafts:') &&
                    harness.faultMode !== 'NONE'
                  ) {
                    if (harness.faultMode === 'QUOTA_QUARANTINE_TX') {
                      throw new DOMException('QuotaExceeded', 'QuotaExceededError');
                    }
                    if (harness.faultMode === 'ABORT_QUARANTINE_TX') {
                      throw new DOMException('Transaction aborted', 'AbortError');
                    }
                    if (harness.faultMode === 'WRITE_ERROR_QUARANTINE_TX') {
                      throw new Error('Disk write error on browser_profile');
                    }
                  }
                  storeMap.set(key, cloneVal(val));
                  return key;
                }),
              delete: (k: IDBValidKey) =>
                makeReq(() => {
                  storeMap.delete(String(k));
                  return undefined;
                }),
              index: () =>
                ({
                  getAll: (attemptKey?: IDBValidKey) =>
                    makeReq(() =>
                      Array.from(storeMap.values())
                        .filter((r) =>
                          attemptKey === undefined ? true : String(r.attemptId) === String(attemptKey)
                        )
                        .map((r) => cloneVal(r))
                    ),
                  getAllKeys: (attemptKey?: IDBValidKey) =>
                    makeReq(() =>
                      Array.from(storeMap.entries())
                        .filter(([, r]) =>
                          attemptKey === undefined ? true : String(r.attemptId) === String(attemptKey)
                        )
                        .map(([k]) => k)
                    ),
                }) as unknown as IDBIndex,
            } as unknown as IDBObjectStore;
          },
        };

        setTimeout(() => {
          if (txSettled) return;
          txSettled = true;
          if (txFailed) {
            if (harness.faultMode === 'ABORT_QUARANTINE_TX') {
              tx.onabort?.call(tx as unknown as IDBTransaction, new Event('abort'));
            } else {
              tx.onerror?.call(tx as unknown as IDBTransaction, new Event('error'));
            }
            return;
          }
          // Commit all staged stores atomically on complete!
          for (const [n, m] of staged.entries()) {
            stores.set(n, m);
          }
          tx.oncomplete?.call(tx as unknown as IDBTransaction, new Event('complete'));
        }, 5);

        return tx as IDBTransaction;
      },
    };
    return dbObj as IDBDatabase;
  };

  harness.indexedDB = {
    open: () => {
      const req: Partial<IDBOpenDBRequest> = {
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        if (harness.faultMode === 'OPEN_ERROR') {
          (req as { error: DOMException }).error = new DOMException(
            'IndexedDB blocked or open failed',
            'UnknownError'
          );
          req.onerror?.call(req as unknown as IDBOpenDBRequest, new Event('error'));
          return;
        }
        const db = createDbObj();
        (req as { result: IDBDatabase }).result = db;
        req.onupgradeneeded?.call(
          req as unknown as IDBOpenDBRequest,
          new Event('upgradeneeded') as IDBVersionChangeEvent
        );
        req.onsuccess?.call(req as unknown as IDBOpenDBRequest, new Event('success'));
      });
      return req as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return harness;
}

function renderExamAppAt(route: string) {
  window.history.pushState({}, '', route);
  return render(
    <AppProviders>
      <MemoryRouter initialEntries={[route]}>
        <AppRoutes />
      </MemoryRouter>
    </AppProviders>
  );
}

describe('C02 & C03 — Atomic IndexedDB Quarantine Durability & Delayed-ACK Race Protection', () => {
  let mockDb: MockDbHarness;

  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    resetInMemoryExamStorageForTest();
    resetServerClockForTest();
    mockDb = createTransactionalMockIndexedDb();
    vi.stubGlobal('indexedDB', mockDb.indexedDB);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetInMemoryExamStorageForTest();
    resetServerClockForTest();
  });

  it('C02.1: atomically quarantines dirty drafts into IDB before clearing originals and survives reload', async () => {
    const attemptId = 'c02-att-atomic-ok';
    await saveAttemptMeta({
      attemptId,
      idSiswa: 'SIS-C02-1',
      mode: 'OFFICIAL',
      sesiId: 'SES-1',
      paketId: 'PKT-1',
      mapel: 'Matematika',
      namaPaket: 'Matematika C02',
      ruangId: 'R-1',
      continuityNonce: 'nonce-ok',
      answerResetAt: null,
      resetCount: 0,
      startedAt: '2026-12-07T01:00:00Z',
      deadlineAt: '2026-12-07T03:00:00Z',
      updatedAtMs: Date.now(),
    });
    await putLocalAnswerEdit({
      attemptId,
      idSoal: 'Q1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'D' },
      isDoubt: true,
      answerResetAt: null,
      resetCount: 0,
    });

    const res = await atomicQuarantineAndClearAttempt(attemptId, 'RESET_DETECTED', {
      clearMetaAndQuestions: true,
      activeGen: { attemptId, answerResetAt: '2026-12-07T02:00:00Z', resetCount: 1 },
    });
    expect(res.ok).toBe(true);
    expect(res.durableInIndexedDb).toBe(true);
    expect(res.clearedOriginals).toBe(true);
    expect(res.quarantinedEntries).toHaveLength(1);
    expect(mockDb.stores.get('answer_records')?.size).toBe(0);
    expect(mockDb.stores.get('attempt_meta')?.size).toBe(0);

    // Simulated reload: wipe RAM maps, retain IDB stores
    resetInMemoryExamStorageForTest();
    const afterReload = await getQuarantinedSupersededDrafts(attemptId);
    expect(afterReload).toHaveLength(1);
    expect(afterReload[0]?.idSoal).toBe('Q1');
    expect(afterReload[0]?.legacyAnswer).toBe('D');
    expect(afterReload[0]?.reason).toBe('RESET_DETECTED');
  });

  it.each<FaultMode>([
    'ABORT_QUARANTINE_TX',
    'QUOTA_QUARANTINE_TX',
    'WRITE_ERROR_QUARANTINE_TX',
    'OPEN_ERROR',
  ])(
    'C02.2 (%s): preserves original records on disk & RAM, refuses false success, blocks superseded submit, and recovers cleanly on retry',
    async (faultMode) => {
      const attemptId = `c02-att-fault-${faultMode}`;
      await saveAttemptMeta({
        attemptId,
        idSiswa: 'SIS-C02-FAULT',
        mode: 'OFFICIAL',
        sesiId: 'SES-1',
        paketId: 'PKT-1',
        mapel: 'Fisika',
        namaPaket: 'Fisika C02',
        ruangId: 'R-2',
        continuityNonce: 'nonce-fault',
        answerResetAt: null,
        resetCount: 0,
        startedAt: '2026-12-07T01:00:00Z',
        deadlineAt: '2026-12-07T03:00:00Z',
        updatedAtMs: Date.now(),
      });
      await putLocalAnswerEdit({
        attemptId,
        idSoal: 'Q1',
        jenisSoal: 'PG',
        answer: { type: 'PG', value: 'B' },
        isDoubt: false,
        answerResetAt: null,
        resetCount: 0,
      });

      if (faultMode === 'OPEN_ERROR') {
        // Simulate page reload closing the previously cached IDB connection before open() is retried under fault
        resetInMemoryExamStorageForTest();
      }
      mockDb.faultMode = faultMode;

      const failRes = await atomicQuarantineAndClearAttempt(attemptId, 'RESET_DETECTED', {
        clearMetaAndQuestions: true,
        activeGen: { attemptId, answerResetAt: '2026-12-07T02:10:00Z', resetCount: 1 },
      });

      expect(failRes.ok).toBe(false);
      expect(failRes.durableInIndexedDb).toBe(false);
      expect(failRes.clearedOriginals).toBe(false);
      expect(failRes.quarantinedEntries).toEqual([]);
      expect(failRes.degradedState?.degraded).toBe(true);
      expect(getStorageHealthStatus()).toBe('MEMORY_FALLBACK_ONLY');

      // Original record MUST remain intact on IDB disk AND quarantine profile MUST NOT hold unpersisted draft
      expect(mockDb.stores.get('answer_records')?.has(`${attemptId}:Q1`)).toBe(true);
      expect(mockDb.stores.get('browser_profile')?.has(`quarantined_drafts:${attemptId}`)).toBe(false);
      expect(await getQuarantinedSupersededDrafts(attemptId)).toEqual([]);

      // In-memory record preserves value with supersededGeneration:true and is BLOCKED from RPC payloads
      if (faultMode !== 'OPEN_ERROR') {
        const memAnswers = await getAttemptAnswers(attemptId);
        expect(memAnswers.Q1?.legacyAnswer).toBe('B');
        expect(memAnswers.Q1?.supersededGeneration).toBe(true);
        expect(
          buildRpcAnswerPayload(memAnswers, 'FINAL_SUBMIT', false, {
            attemptId,
            answerResetAt: '2026-12-07T02:10:00Z',
            resetCount: 1,
          })
        ).toEqual([]);
        expect(buildRpcAnswerPayload(memAnswers, 'CLIENT_AUTOSAVE', true)).toEqual([]);
      }

      // Student saves a new-generation answer Q2 while old Q1 awaits quarantine retry
      const newGenQ2 = await putLocalAnswerEdit({
        attemptId,
        idSoal: 'Q2',
        jenisSoal: 'PG',
        answer: { type: 'PG', value: 'E' },
        isDoubt: false,
        answerResetAt: '2026-12-07T02:10:00Z',
        resetCount: 1,
      });
      expect(newGenQ2.supersededGeneration).toBe(false);

      // Fault resolves -> retry recovery commits Q1 into IDB quarantine, preserves Q2, clears degraded notice
      mockDb.faultMode = 'NONE';
      const recovered = await retryQuarantineAndClearAttempt(attemptId, {
        activeGen: { attemptId, answerResetAt: '2026-12-07T02:10:00Z', resetCount: 1 },
      });
      expect(recovered.ok).toBe(true);
      expect(recovered.durableInIndexedDb).toBe(true);
      expect(getQuarantineDegradedState(attemptId)).toBeNull();
      expect(getStorageHealthStatus()).toBe('INDEXEDDB_OK');
      expect(mockDb.stores.get('answer_records')?.has(`${attemptId}:Q1`)).toBe(false);
      const qAfterRetry = await getQuarantinedSupersededDrafts(attemptId);
      expect(qAfterRetry.some((e) => e.idSoal === 'Q1' && e.legacyAnswer === 'B')).toBe(true);
      const ansAfterRetry = await getAttemptAnswers(attemptId);
      expect(ansAfterRetry.Q1).toBeUndefined();
      expect(ansAfterRetry.Q2?.legacyAnswer).toBe('E');
    }
  );

  it('C02.3: reconcileServerAndLocalAnswers handles atomic STALE_CONFLICT & RESET_DETECTED failure honestly without data loss', async () => {
    const attemptId = 'c02-att-reconcile-conflict';
    await putLocalAnswerEdit({
      attemptId,
      idSoal: 'Q1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'C' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });

    mockDb.faultMode = 'QUOTA_QUARANTINE_TX';
    const conflictOut = await reconcileServerAndLocalAnswers({
      attemptId,
      questions: [{ id_soal: 'Q1', jenis_soal: 'PG' }],
      serverSavedAnswers: [
        {
          id_soal: 'Q1',
          answer_json: { type: 'PG', value: 'A' },
          legacy_answer: 'A',
          is_doubt: false,
          revision: 3,
        },
      ],
      serverAnswerResetAt: null,
      serverResetCount: 0,
    });

    expect(conflictOut.quarantineDurable).toBe(false);
    expect(conflictOut.quarantineFailureReason).toBe('QUOTA_EXCEEDED');
    expect(conflictOut.quarantineDegradedState?.degraded).toBe(true);
    // Preserved original unconfirmed C on IDB disk rather than silently overwriting it!
    const storedOnDisk = mockDb.stores.get('answer_records')?.get(`${attemptId}:Q1`) as
      | LocalAnswerRecord
      | undefined;
    expect(storedOnDisk?.legacyAnswer).toBe('C');
    expect(await getQuarantinedSupersededDrafts(attemptId)).toEqual([]);
  });

  it('C02.4: RepresentativeExamPage renders alert [data-quarantine-degraded="true"] on failed reset quarantine and recovers cleanly when retry button clicked', async () => {
    const attemptId = 'c02-ui-reset-degraded';
    const serverNow = '2026-12-07T02:00:00.000Z';
    const futureDeadline = new Date(Date.now() + 3600_000).toISOString();

    await saveAttemptMeta({
      attemptId,
      idSiswa: 'SIS-C02-UI',
      mode: 'OFFICIAL',
      sesiId: 'SES-UI',
      paketId: 'PKT-UI',
      mapel: 'Biologi',
      namaPaket: 'Biologi UI',
      ruangId: 'R-1',
      continuityNonce: 'nonce-ui',
      answerResetAt: null,
      resetCount: 0,
      startedAt: '2026-12-07T01:00:00Z',
      deadlineAt: futureDeadline,
      updatedAtMs: Date.now(),
    });
    await putLocalAnswerEdit({
      attemptId,
      idSoal: 'Q-UI-1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'D' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });

    mockDb.faultMode = 'ABORT_QUARANTINE_TX';

    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-c02-ui',
        role: 'SISWA',
        linkedEntityId: 'SIS-C02-UI',
        displayName: 'Siswa Karantina',
        kelas: 'XII-B',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-c02-ui',
        emailMasked: true,
        isSyntheticPreview: false,
        activeAttemptSelection: {
          mode: 'OFFICIAL',
          sesiId: 'SES-UI',
          paketId: 'PKT-UI',
          attemptId,
          namaPaket: 'Biologi UI',
          mapel: 'Biologi',
        },
      })
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-c02-ui',
              has_role: true,
              role: 'SISWA',
              linked_entity_id: 'SIS-C02-UI',
              display_name: 'Siswa Karantina',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_get_attempt_state')) {
          return new Response(
            JSON.stringify({
              attempt_id: attemptId,
              attempt_code: 'SES-UI:PKT-UI:SIS-C02-UI',
              mode: 'OFFICIAL',
              sesi_id: 'SES-UI',
              paket_id: 'PKT-UI',
              id_siswa: 'SIS-C02-UI',
              ruang_id: 'R-1',
              status: 'NOT_STARTED',
              first_login_at: serverNow,
              started_at: serverNow,
              deadline_at: futureDeadline,
              submitted_at: null,
              reset_count: 1,
              answer_reset_at: '2026-12-07T02:00:00.000Z',
              server_now: serverNow,
              violation_state: {
                violation_count: 0,
                violation_tokens_used: 0,
                reentry_tokens_used: 0,
                has_active_token: false,
                token_purpose: null,
                token_expires_at: null,
                pending_grace_until: null,
                pending_reason: null,
                is_blocked: false,
                is_stopped: false,
                last_heartbeat_at: serverNow,
                last_violation_reason: null,
              },
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ server_now: serverNow }), { status: 200 });
      })
    );

    renderExamAppAt('/siswa/ujian');

    await waitFor(() => {
      expect(document.querySelector('[data-quarantine-degraded="true"]')).not.toBeNull();
    });
    expect(screen.queryByText(/Seluruh jawaban sebelumnya telah dibersihkan dengan aman/i)).toBeNull();
    expect(mockDb.stores.get('answer_records')?.has(`${attemptId}:Q-UI-1`)).toBe(true);

    // Resolve IDB fault and click Retry
    mockDb.faultMode = 'NONE';
    const retryBtn = screen.getByRole('button', { name: /Coba Pulihkan Karantina/i });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(document.querySelector('[data-quarantine-degraded="true"]')).toBeNull();
    });
    expect(mockDb.stores.get('answer_records')?.has(`${attemptId}:Q-UI-1`)).toBe(false);
    const quarantined = await getQuarantinedSupersededDrafts(attemptId);
    expect(quarantined.some((e) => e.idSoal === 'Q-UI-1' && e.legacyAnswer === 'D')).toBe(true);
  });

  it('C03.1: markBatchSyncDelayed & mergeMonotonicAnswerSnapshots never downgrade newer revisions or wrong generations', async () => {
    const attemptId = 'c03-storage-monotonic';
    const gen0 = { attemptId, answerResetAt: null, resetCount: 0 };

    await putLocalAnswerEdit({
      attemptId,
      idSoal: 'Q1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'A' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });
    const rev2 = await putLocalAnswerEdit({
      attemptId,
      idSoal: 'Q1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'C' },
      isDoubt: true,
      answerResetAt: null,
      resetCount: 0,
    });
    expect(rev2.revision).toBe(2);

    // Delayed batch referencing sentRevision: 1 fails -> MUST NOT downgrade rev 2 to SYNC_DELAYED or CONFLICT_RECONCILE
    const afterDelayedRev1 = await markBatchSyncDelayed(
      attemptId,
      [{ idSoal: 'Q1', sentRevision: 1 }],
      'CONFLICT_RECONCILE',
      gen0
    );
    expect(afterDelayedRev1.Q1?.revision).toBe(2);
    expect(afterDelayedRev1.Q1?.syncState).toBe('LOCAL_SAVED');

    // Wrong generation also ignored
    const afterWrongGen = await markBatchSyncDelayed(
      attemptId,
      [{ idSoal: 'Q1', sentRevision: 2 }],
      'SYNC_DELAYED',
      { attemptId, answerResetAt: '2026-12-07T03:00:00Z', resetCount: 1 }
    );
    expect(afterWrongGen.Q1?.syncState).toBe('LOCAL_SAVED');

    // mergeMonotonicAnswerSnapshots rejects older rev & mismatched generation while accepting safe confirmed advance
    const staleIncoming: Record<string, LocalAnswerRecord> = {
      Q1: {
        ...rev2,
        answer: { type: 'PG', value: 'A' },
        legacyAnswer: 'A',
        revision: 1,
        serverConfirmedRevision: 1,
        syncState: 'CONFLICT_RECONCILE',
      },
      Q_OLD_GEN: {
        ...rev2,
        key: `${attemptId}:Q_OLD_GEN`,
        idSoal: 'Q_OLD_GEN',
        resetCount: 99,
      },
    };
    const merged = mergeMonotonicAnswerSnapshots({ Q1: rev2 }, staleIncoming, gen0);
    expect(merged.Q1?.revision).toBe(2);
    expect(merged.Q1?.legacyAnswer).toBe('C');
    expect(merged.Q1?.serverConfirmedRevision).toBe(1);
    expect(merged.Q1?.syncState).toBe('LOCAL_SAVED');
    expect(merged.Q_OLD_GEN).toBeUndefined();

    // Same-revision acknowledgeBatchSaved validates strict envelope
    const validEnv = validateSaveAnswerBatchEnvelope(
      {
        saved: true,
        upserted_count: 1,
        idempotent_replays: 0,
        stale_rejected: 0,
        item_acks: [{ id_soal: 'Q1', revision: 2, status: 'ACCEPTED', server_revision: 2 }],
        accepted_items: [{ id_soal: 'Q1', revision: 2 }],
        replayed_items: [],
        stale_items: [],
        op_id: 'op-c03-1',
        replayed_op: false,
        writer_lease_epoch: 0,
        reset_count: 0,
        answer_reset_at: null,
        server_now: '2026-12-07T02:00:00Z',
      },
      {
        attemptId,
        mode: 'OFFICIAL',
        sentItems: [{ id_soal: 'Q1', revision: 2 }],
        expectedOperationId: 'op-c03-1',
        expectedResetCount: 0,
        expectedAnswerResetAt: null,
        expectedWriterLeaseEpoch: 0,
      }
    );
    const acked = await acknowledgeBatchSaved(attemptId, [{ idSoal: 'Q1', sentRevision: 2 }], {
      expectedAnswerResetAt: null,
      expectedResetCount: 0,
      expectedWriterLeaseEpoch: 0,
      expectedOperationId: 'op-c03-1',
      validatedEnvelope: validEnv,
    });
    expect(acked.Q1?.syncState).toBe('SERVER_CONFIRMED');
  });

  it.each([
    'DOMAIN_REJECTED',
    'PARTIAL_CONFLICT',
    'CONTEXT_MISMATCH',
    'MALFORMED',
    'NETWORK_CATCH',
  ] as const)(
    'C03.2 (%s): RepresentativeExamPage concurrent delayed save failure (rev 1) NEVER downgrades newer rev 2 edit in UI, and subsequent rev 2 flush confirms SERVER_CONFIRMED',
    async (raceOutcome) => {
      const attemptId = `c03-ui-delayed-${raceOutcome}`;
      const serverNow = new Date().toISOString();
      const futureDeadline = new Date(Date.now() + 3600_000).toISOString();

      window.sessionStorage.setItem(
        'mas-v4-auth-session-v1',
        JSON.stringify({
          mode: 'INSFORGE_LIVE',
          userId: 'uid-c03-ui',
          role: 'SISWA',
          linkedEntityId: 'SIS-C03-UI',
          displayName: 'Siswa Konkuren',
          kelas: 'XII-C',
          mustChangePassword: false,
          credentialState: 'ACTIVE',
          accessToken: 'jwt-c03-ui',
          emailMasked: true,
          isSyntheticPreview: false,
          activeAttemptSelection: {
            mode: 'OFFICIAL',
            sesiId: 'SES-C03',
            paketId: 'PKT-C03',
            attemptId,
            namaPaket: 'Kimia Konkuren',
            mapel: 'Kimia',
          },
        })
      );

      let resolveRev1Batch!: (res: Response) => void;
      let rejectRev1Batch!: (err: Error) => void;
      let lastOpIdRev1 = '';
      let rev1Dispatched = false;
      let rev2Count = 0;

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
            return new Response(
              JSON.stringify({
                user_id: 'uid-c03-ui',
                has_role: true,
                role: 'SISWA',
                linked_entity_id: 'SIS-C03-UI',
                display_name: 'Siswa Konkuren',
                must_change_password: false,
                credential_state: 'ACTIVE',
              }),
              { status: 200 }
            );
          }
          if (url.endsWith('/rpc/rpc_get_attempt_state')) {
            return new Response(
              JSON.stringify({
                attempt_id: attemptId,
                attempt_code: 'SES-C03:PKT-C03:SIS-C03-UI',
                mode: 'OFFICIAL',
                sesi_id: 'SES-C03',
                paket_id: 'PKT-C03',
                id_siswa: 'SIS-C03-UI',
                ruang_id: 'R-1',
                status: 'IN_PROGRESS',
                first_login_at: serverNow,
                started_at: serverNow,
                deadline_at: futureDeadline,
                submitted_at: null,
                reset_count: 0,
                answer_reset_at: null,
                active_writer_lease_epoch: 1,
                server_now: serverNow,
                violation_state: {
                  violation_count: 0,
                  violation_tokens_used: 0,
                  reentry_tokens_used: 0,
                  has_active_token: false,
                  token_purpose: null,
                  token_expires_at: null,
                  pending_grace_until: null,
                  pending_reason: null,
                  is_blocked: false,
                  is_stopped: false,
                  last_heartbeat_at: serverNow,
                  last_violation_reason: null,
                },
              }),
              { status: 200 }
            );
          }
          if (url.endsWith('/rpc/rpc_claim_exam_writer_lease')) {
            return new Response(
              JSON.stringify({ claimed: true, writer_lease_epoch: 1, server_now: serverNow }),
              { status: 200 }
            );
          }
          if (url.endsWith('/rpc/rpc_get_attempt_questions')) {
            return new Response(
              JSON.stringify({
                attempt_id: attemptId,
                mode: 'OFFICIAL',
                paket_id: 'PKT-C03',
                started_at: serverNow,
                deadline_at: futureDeadline,
                answer_reset_at: null,
                reset_count: 0,
                server_now: serverNow,
                questions: [
                  {
                    id: 'q-c03-1',
                    id_soal: 'SOAL-C03-1',
                    jenis_soal: 'PG',
                    pertanyaan_html: '<p>Soal Konkurensi 1</p>',
                    opsi_a: 'Pilihan A',
                    opsi_b: 'Pilihan B',
                    opsi_c: 'Pilihan C',
                    opsi_d: '',
                    opsi_e: '',
                    poin: 10,
                  },
                ],
                saved_answers: [],
              }),
              { status: 200 }
            );
          }
          if (url.endsWith('/rpc/rpc_fetch_realtime_events')) {
            return new Response(JSON.stringify({ events: [], last_id: 0, server_now: serverNow }), {
              status: 200,
            });
          }
          if (url.endsWith('/rpc/rpc_save_answer_batch')) {
            const items = (body.p_answers as Array<{ id_soal: string; revision: number }>) ?? [];
            const rev = items[0]?.revision ?? 0;
            if (rev === 1) {
              rev1Dispatched = true;
              lastOpIdRev1 = String(body.p_operation_id ?? 'op-rev1');
              return await new Promise<Response>((resolve, reject) => {
                resolveRev1Batch = resolve;
                rejectRev1Batch = reject;
              });
            }
            rev2Count += 1;
            return new Response(
              JSON.stringify({
                saved: true,
                upserted_count: items.length,
                idempotent_replays: 0,
                stale_rejected: 0,
                item_acks: items.map((x) => ({
                  id_soal: x.id_soal,
                  revision: x.revision,
                  status: 'ACCEPTED',
                  server_revision: x.revision,
                })),
                accepted_items: items.map((x) => ({ id_soal: x.id_soal, revision: x.revision })),
                replayed_items: [],
                stale_items: [],
                op_id: String(body.p_operation_id ?? 'op-rev2'),
                replayed_op: false,
                writer_lease_epoch: 1,
                reset_count: 0,
                answer_reset_at: null,
                server_now: serverNow,
              }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify({ server_now: serverNow }), { status: 200 });
        })
      );

      renderExamAppAt('/siswa/ujian');
      await waitFor(() => {
        expect(screen.getByText('Soal Konkurensi 1')).toBeInTheDocument();
      });

      // Edit #1 -> Option A (rev 1) and force autosave flush which hangs in-flight
      fireEvent.click(screen.getByText('Pilihan A'));
      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Sinkronkan Sekarang/i })).toBeInTheDocument();
      });
      fireEvent.click(screen.getByRole('button', { name: /Sinkronkan Sekarang/i }));
      await waitFor(() => {
        expect(rev1Dispatched).toBe(true);
      });

      // While rev 1 is in flight, student edits #2 -> Option C (rev 2)
      fireEvent.click(screen.getByText('Pilihan C'));

      await act(async () => {
        if (raceOutcome === 'NETWORK_CATCH') {
          rejectRev1Batch(new TypeError('Failed to fetch'));
        } else if (raceOutcome === 'PARTIAL_CONFLICT') {
          resolveRev1Batch(
            new Response(
              JSON.stringify({
                saved: true,
                upserted_count: 0,
                idempotent_replays: 0,
                stale_rejected: 1,
                item_acks: [
                  { id_soal: 'SOAL-C03-1', revision: 1, status: 'STALE', server_revision: 5 },
                ],
                accepted_items: [],
                replayed_items: [],
                stale_items: [{ id_soal: 'SOAL-C03-1', revision: 1, server_revision: 5 }],
                op_id: lastOpIdRev1,
                replayed_op: false,
                writer_lease_epoch: 1,
                reset_count: 0,
                answer_reset_at: null,
                server_now: serverNow,
              }),
              { status: 200 }
            )
          );
        } else if (raceOutcome === 'CONTEXT_MISMATCH') {
          resolveRev1Batch(
            new Response(
              JSON.stringify({
                saved: true,
                upserted_count: 0,
                idempotent_replays: 0,
                stale_rejected: 0,
                item_acks: [],
                accepted_items: [],
                replayed_items: [],
                stale_items: [],
                op_id: lastOpIdRev1,
                replayed_op: false,
                writer_lease_epoch: 2,
                reset_count: 0,
                answer_reset_at: null,
                server_now: serverNow,
              }),
              { status: 200 }
            )
          );
        } else if (raceOutcome === 'MALFORMED') {
          resolveRev1Batch(
            new Response(
              JSON.stringify({
                saved: true,
                upserted_count: 1,
                item_acks: [],
                op_id: lastOpIdRev1,
                writer_lease_epoch: 1,
                reset_count: 0,
                answer_reset_at: null,
                server_now: serverNow,
              }),
              { status: 200 }
            )
          );
        } else {
          resolveRev1Batch(
            new Response(
              JSON.stringify({
                saved: false,
                error_code: 'EQUAL_REVISION_CONFLICT',
                reason: 'STALE',
                server_now: serverNow,
              }),
              { status: 200 }
            )
          );
        }
        await new Promise((r) => setTimeout(r, 80));
      });

      const storedAfterRace = await getAttemptAnswers(attemptId);
      expect(storedAfterRace['SOAL-C03-1']?.revision).toBe(2);
      expect(storedAfterRace['SOAL-C03-1']?.legacyAnswer).toBe('C');
      expect(storedAfterRace['SOAL-C03-1']?.syncState).not.toBe('SYNC_DELAYED');
      expect(storedAfterRace['SOAL-C03-1']?.syncState).not.toBe('CONFLICT_RECONCILE');

      const statusNode = document.querySelector('[data-save-status]');
      expect(statusNode?.getAttribute('data-save-status')).not.toBe('SYNC_DELAYED');
      expect(statusNode?.getAttribute('data-save-status')).not.toBe('CONFLICT_RECONCILE');

      if (screen.queryByRole('button', { name: /Sinkronkan Sekarang/i })) {
        fireEvent.click(screen.getByRole('button', { name: /Sinkronkan Sekarang/i }));
      }
      await waitFor(() => {
        expect(rev2Count).toBeGreaterThanOrEqual(1);
        expect(document.querySelector('[data-save-status="SERVER_CONFIRMED"]')).not.toBeNull();
      });
    }
  );

  it('C03.3: markBatchSyncing ignores superseded generation & stale revision while overflow batch guards older chunks cleanly', async () => {
    const attemptId = 'c03-syncing-and-generation-guard';
    const gen0 = { attemptId, answerResetAt: null, resetCount: 0 };
    await putLocalAnswerEdit({
      attemptId,
      idSoal: 'Q1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'A' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });
    await putLocalAnswerEdit({
      attemptId,
      idSoal: 'Q1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'B' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });

    // Calling markBatchSyncing for stale rev 1 leaves rev 2 LOCAL_SAVED
    const afterStaleSync = await markBatchSyncing(
      attemptId,
      [{ idSoal: 'Q1', sentRevision: 1 }],
      gen0
    );
    expect(afterStaleSync.Q1?.syncState).toBe('LOCAL_SAVED');

    // Calling markBatchSyncing with wrong generation leaves rev 2 LOCAL_SAVED
    const afterWrongGenSync = await markBatchSyncing(
      attemptId,
      [{ idSoal: 'Q1', sentRevision: 2 }],
      { attemptId, answerResetAt: '2026-12-07T04:00:00Z', resetCount: 1 }
    );
    expect(afterWrongGenSync.Q1?.syncState).toBe('LOCAL_SAVED');

    // Calling markBatchSyncing with matching gen and current rev 2 advances to SYNCING
    const afterValidSync = await markBatchSyncing(
      attemptId,
      [{ idSoal: 'Q1', sentRevision: 2 }],
      gen0
    );
    expect(afterValidSync.Q1?.syncState).toBe('SYNCING');
  });
});
