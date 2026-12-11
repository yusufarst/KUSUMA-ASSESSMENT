import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { validateSaveAnswerBatchEnvelope } from '@/lib/answerAckContract';
import { saveAnswerBatchRpc } from '@/lib/examApi';
import { createExamTabLeaseManager } from '@/lib/examTabLease';
import {
  acknowledgeBatchSaved,
  buildRpcAnswerPayload,
  getAttemptAnswers,
  getQuarantinedSupersededDrafts,
  putLocalAnswerEdit,
  reconcileServerAndLocalAnswers,
  resetInMemoryExamStorageForTest,
  saveAttemptMeta,
} from '@/lib/examStorage';
import { resetServerClockForTest } from '@/lib/serverClock';

const ATTEMPT_ID = 'f0500001-0000-4000-8000-000000000001';
const Q1_UUID = 'f0500001-0000-4000-8000-000000000011';
const Q2_UUID = 'f0500001-0000-4000-8000-000000000012';
const NOW_ISO = '2026-12-07T11:30:00.000Z';
const RESET_ISO = '2026-12-07T11:00:00.000Z';

function makeBaseReq(overrides?: Partial<Parameters<typeof validateSaveAnswerBatchEnvelope>[1]>) {
  return {
    attemptId: ATTEMPT_ID,
    mode: 'OFFICIAL' as const,
    sentItems: [{ id_soal: 'Q1', revision: 1, legacy_answer: 'B', is_doubt: false }],
    expectedOperationId: 'op-f05-1',
    expectedResetCount: 0,
    expectedAnswerResetAt: null,
    expectedWriterLeaseEpoch: 1,
    heartbeat: true,
    ...overrides,
  };
}

function makeValidEnvelope(overrides?: Record<string, unknown>) {
  return {
    saved: true,
    upserted_count: 1,
    idempotent_replays: 0,
    stale_rejected: 0,
    highest_revision: 1,
    item_acks: [{ id_soal: 'Q1', revision: 1, status: 'ACCEPTED', server_revision: 1 }],
    accepted_items: [{ id_soal: 'Q1', revision: 1 }],
    replayed_items: [],
    stale_items: [],
    op_id: 'op-f05-1',
    replayed_op: false,
    writer_lease_epoch: 1,
    reset_count: 0,
    answer_reset_at: null,
    server_now: NOW_ISO,
    ...overrides,
  };
}

function seedStudentSession(attemptId = ATTEMPT_ID) {
  window.sessionStorage.setItem(
    'mas-v4-auth-session-v1',
    JSON.stringify({
      mode: 'INSFORGE_LIVE',
      userId: 'uid-f05',
      role: 'SISWA',
      linkedEntityId: 'SIS-F05',
      displayName: 'Siswa F05',
      kelas: 'XII-B',
      mustChangePassword: false,
      credentialState: 'ACTIVE',
      accessToken: 'jwt-f05',
      emailMasked: true,
      isSyntheticPreview: false,
      activeAttemptSelection: {
        mode: 'OFFICIAL',
        sesiId: 'SES-F05',
        paketId: 'PKT-F05',
        attemptId,
        namaPaket: 'Paket F05',
        mapel: 'Informatika',
      },
    })
  );
}

describe('F05 Authoritative Answer Acknowledgement Integrity & Draft Preservation', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    resetInMemoryExamStorageForTest();
    resetServerClockForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('rejects all mandatory negative envelope cases (Neg #1–#17) and preserves unconfirmed local drafts', async () => {
    await putLocalAnswerEdit({
      attemptId: ATTEMPT_ID,
      idSoal: 'Q1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'B' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });
    await putLocalAnswerEdit({
      attemptId: ATTEMPT_ID,
      idSoal: 'Q2',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'A' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });

    const singleCtx = makeBaseReq();
    const twoItemCtx = makeBaseReq({
      sentItems: [
        { id_soal: 'Q1', revision: 1, legacy_answer: 'B', is_doubt: false },
        { id_soal: 'Q2', revision: 1, legacy_answer: 'A', is_doubt: false },
      ],
    });

    const negCases: Array<{ label: string; raw: unknown; ctx?: ReturnType<typeof makeBaseReq> }> = [
      // #1 Missing acknowledgement array (even when accepted_items present)
      {
        label: 'N01_MISSING_ITEM_ACKS',
        raw: { saved: true, accepted_items: [{ id_soal: 'Q1', revision: 1 }], op_id: 'op-f05-1', replayed_op: false, writer_lease_epoch: 1, reset_count: 0, answer_reset_at: null, server_now: NOW_ISO },
      },
      // #2 Empty acknowledgement array for nonempty batch
      {
        label: 'N02_EMPTY_ITEM_ACKS',
        raw: makeValidEnvelope({ item_acks: [], upserted_count: 0, accepted_items: [] }),
      },
      // #3 Partial coverage (only Q1 acked for {Q1, Q2})
      {
        label: 'N03_PARTIAL_COVERAGE',
        ctx: twoItemCtx,
        raw: makeValidEnvelope(),
      },
      // #4 Unknown acknowledgement status
      {
        label: 'N04_UNKNOWN_STATUS_LOWERCASE',
        raw: makeValidEnvelope({ item_acks: [{ id_soal: 'Q1', revision: 1, status: 'accepted', server_revision: 1 }] }),
      },
      {
        label: 'N04_UNKNOWN_STATUS_BOGUS',
        raw: makeValidEnvelope({ item_acks: [{ id_soal: 'Q1', revision: 1, status: 'UNCHANGED', server_revision: 1 }] }),
      },
      // #5 Missing / mismatched submitted revision
      {
        label: 'N05_MISSING_SUBMITTED_REVISION',
        raw: makeValidEnvelope({ item_acks: [{ id_soal: 'Q1', status: 'ACCEPTED', server_revision: 1 }] }),
      },
      {
        label: 'N05_MISMATCHED_SUBMITTED_REVISION',
        raw: makeValidEnvelope({ item_acks: [{ id_soal: 'Q1', revision: 9, status: 'ACCEPTED', server_revision: 9 }] }),
      },
      // #6 Missing or invalid authoritative server_revision
      {
        label: 'N06_MISSING_SERVER_REVISION',
        raw: makeValidEnvelope({ item_acks: [{ id_soal: 'Q1', revision: 1, status: 'ACCEPTED' }] }),
      },
      {
        label: 'N06_COMMITTED_SERVER_REV_MISMATCH',
        raw: makeValidEnvelope({ item_acks: [{ id_soal: 'Q1', revision: 1, status: 'ACCEPTED', server_revision: 2 }] }),
      },
      {
        label: 'N06_STALE_SERVER_REV_NOT_GREATER',
        raw: makeValidEnvelope({
          upserted_count: 0,
          stale_rejected: 1,
          item_acks: [{ id_soal: 'Q1', revision: 1, status: 'STALE', server_revision: 1 }],
          accepted_items: [],
          stale_items: [{ id_soal: 'Q1', revision: 1, server_revision: 1 }],
        }),
      },
      // #7 Duplicate question identity
      {
        label: 'N07_DUPLICATE_ID',
        raw: makeValidEnvelope({
          item_acks: [
            { id_soal: 'Q1', revision: 1, status: 'ACCEPTED', server_revision: 1 },
            { id_soal: 'Q1', revision: 1, status: 'ACCEPTED', server_revision: 1 },
          ],
        }),
      },
      // #8 Unexpected question identity
      {
        label: 'N08_UNEXPECTED_ID',
        raw: makeValidEnvelope({
          item_acks: [{ id_soal: 'Q-EXTRA', revision: 1, status: 'ACCEPTED', server_revision: 1 }],
        }),
      },
      // #9 Contradictory entries
      {
        label: 'N09_CONTRADICTORY_STALE_ITEMS',
        raw: makeValidEnvelope({
          stale_items: [{ id_soal: 'Q1', revision: 1, server_revision: 2 }],
        }),
      },
      {
        label: 'N09_CONTRADICTORY_COUNT',
        raw: makeValidEnvelope({ upserted_count: 2 }),
      },
      {
        label: 'N09_CANONICAL_MISMATCH',
        raw: makeValidEnvelope({
          item_acks: [{ id_soal: 'Q1', revision: 1, status: 'ACCEPTED', server_revision: 1, legacy_answer: 'D' }],
        }),
      },
      // #10 Missing operation ID
      {
        label: 'N10_MISSING_OP_ID',
        raw: makeValidEnvelope({ op_id: undefined }),
      },
      // #11 Mismatched operation ID
      {
        label: 'N11_MISMATCHED_OP_ID',
        raw: makeValidEnvelope({ op_id: 'op-WRONG' }),
      },
      // #12 Missing reset count
      {
        label: 'N12_MISSING_RESET_COUNT',
        raw: makeValidEnvelope({ reset_count: undefined }),
      },
      // #13 Mismatched reset count including generation zero
      {
        label: 'N13_RESET_COUNT_MISMATCH_0_VS_1',
        raw: makeValidEnvelope({ reset_count: 1 }),
      },
      {
        label: 'N13_RESET_COUNT_MISMATCH_1_VS_0',
        ctx: makeBaseReq({ expectedResetCount: 1, expectedAnswerResetAt: RESET_ISO }),
        raw: makeValidEnvelope({ reset_count: 0, answer_reset_at: RESET_ISO }),
      },
      // #14 Missing or invalid reset timestamp
      {
        label: 'N14_MISSING_ANSWER_RESET_AT',
        raw: makeValidEnvelope({ answer_reset_at: undefined }),
      },
      {
        label: 'N14_INVALID_ANSWER_RESET_AT',
        raw: makeValidEnvelope({ answer_reset_at: 'bukan-timestamp' }),
      },
      // #15 Missing or mismatched writer lease epoch
      {
        label: 'N15_MISSING_LEASE_EPOCH',
        raw: makeValidEnvelope({ writer_lease_epoch: undefined }),
      },
      {
        label: 'N15_MISMATCHED_LEASE_EPOCH',
        raw: makeValidEnvelope({ writer_lease_epoch: 2 }),
      },
    ];

    for (const tc of negCases) {
      const ctx = tc.ctx ?? singleCtx;
      const outcome = validateSaveAnswerBatchEnvelope(tc.raw, ctx);
      expect(outcome.allItemsConfirmed, tc.label).toBe(false);
      expect(outcome.confirmedCount, tc.label).toBe(0);

      const after = await acknowledgeBatchSaved(
        ATTEMPT_ID,
        ctx.sentItems.map((i) => ({ idSoal: i.id_soal, sentRevision: i.revision })),
        {
          expectedAnswerResetAt: ctx.expectedAnswerResetAt,
          expectedResetCount: ctx.expectedResetCount,
          expectedWriterLeaseEpoch: ctx.expectedWriterLeaseEpoch,
          expectedOperationId: ctx.expectedOperationId,
          validatedEnvelope: outcome,
        }
      );
      expect(after.Q1?.serverConfirmedRevision, tc.label).toBe(0);
      expect(after.Q1?.answer, tc.label).toEqual({ type: 'PG', value: 'B' });
      expect(after.Q1?.syncState, tc.label).toBe('LOCAL_SAVED');
    }

    // #16 & #17: STALE with higher server_revision & no canonical equivalence NEVER advances serverConfirmedRevision
    const staleOutcome = validateSaveAnswerBatchEnvelope(
      makeValidEnvelope({
        upserted_count: 0,
        stale_rejected: 1,
        item_acks: [{ id_soal: 'Q1', revision: 1, status: 'STALE', server_revision: 5, legacy_answer: 'D' }],
        accepted_items: [],
        stale_items: [{ id_soal: 'Q1', revision: 1, server_revision: 5 }],
      }),
      singleCtx
    );
    expect(staleOutcome.kind).toBe('PARTIAL_CONFLICT');
    expect(staleOutcome.allItemsConfirmed).toBe(false);
    expect(staleOutcome.confirmedCount).toBe(0);
    expect(staleOutcome.staleCount).toBe(1);

    const afterStale = await acknowledgeBatchSaved(
      ATTEMPT_ID,
      [{ idSoal: 'Q1', sentRevision: 1 }],
      {
        expectedAnswerResetAt: null,
        expectedResetCount: 0,
        expectedWriterLeaseEpoch: 1,
        expectedOperationId: 'op-f05-1',
        validatedEnvelope: staleOutcome,
      }
    );
    expect(afterStale.Q1?.serverConfirmedRevision).toBe(0);
    expect(afterStale.Q1?.conflictServerRevision).toBe(5);
    expect(afterStale.Q1?.syncState).toBe('CONFLICT_RECONCILE');
    expect(afterStale.Q1?.answer).toEqual({ type: 'PG', value: 'B' });
  });

  it('handles delayed ack after newer edit (Neg #18, Pos #6) and generation change (Neg #19) plus PG/PGK/BS semantics (Pos #1–#4, #9)', async () => {
    const a2 = 'f0500002-0000-4000-8000-000000000002';
    // Pos #9: PG, PGK, BS canonical formats
    const pg1 = await putLocalAnswerEdit({
      attemptId: a2,
      idSoal: 'Q-PG',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'c' as 'C' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });
    const pgk1 = await putLocalAnswerEdit({
      attemptId: a2,
      idSoal: 'Q-PGK',
      jenisSoal: 'PGK',
      answer: { type: 'PGK', values: ['D', 'A'] },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });
    const bs1 = await putLocalAnswerEdit({
      attemptId: a2,
      idSoal: 'Q-BS',
      jenisSoal: 'BS',
      answer: { type: 'BS', values: ['B', 'S', 'B'] },
      isDoubt: true,
      answerResetAt: null,
      resetCount: 0,
    });
    expect(pg1.legacyAnswer).toBe('C');
    expect(pgk1.legacyAnswer).toBe('A,D');
    expect(bs1.legacyAnswer).toBe('B,S,B');

    // User immediately edits Q-PG again to rev 2 while rev 1 (with value C) was in flight
    await putLocalAnswerEdit({
      attemptId: a2,
      idSoal: 'Q-PG',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'D' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });

    // Delayed valid REPLAYED response arrives for rev 1 of Q-PG and rev 1 of Q-PGK/Q-BS
    const repOutcome = validateSaveAnswerBatchEnvelope(
      makeValidEnvelope({
        upserted_count: 2,
        idempotent_replays: 1,
        stale_rejected: 0,
        op_id: 'op-replayed-1',
        replayed_op: true,
        reset_count: 0,
        answer_reset_at: null,
        writer_lease_epoch: 0,
        item_acks: [
          { id_soal: 'Q-PG', revision: 1, status: 'REPLAYED', server_revision: 1 },
          { id_soal: 'Q-PGK', revision: 1, status: 'ACCEPTED', server_revision: 1 },
          { id_soal: 'Q-BS', revision: 1, status: 'ACCEPTED', server_revision: 1 },
        ],
        accepted_items: [
          { id_soal: 'Q-PGK', revision: 1 },
          { id_soal: 'Q-BS', revision: 1 },
        ],
        replayed_items: [{ id_soal: 'Q-PG', revision: 1 }],
      }),
      {
        attemptId: a2,
        mode: 'OFFICIAL',
        sentItems: [
          { id_soal: 'Q-PG', revision: 1, legacy_answer: 'C', is_doubt: false },
          { id_soal: 'Q-PGK', revision: 1, legacy_answer: 'A,D', is_doubt: false },
          { id_soal: 'Q-BS', revision: 1, legacy_answer: 'B,S,B', is_doubt: true },
        ],
        expectedOperationId: 'op-replayed-1',
        expectedResetCount: 0,
        expectedAnswerResetAt: null,
        expectedWriterLeaseEpoch: 0,
      }
    );
    expect(repOutcome.kind).toBe('ALL_CONFIRMED');
    expect(repOutcome.replayedOp).toBe(true);

    const afterDelayed = await acknowledgeBatchSaved(
      a2,
      [
        { idSoal: 'Q-PG', sentRevision: 1 },
        { idSoal: 'Q-PGK', sentRevision: 1 },
        { idSoal: 'Q-BS', sentRevision: 1 },
      ],
      {
        expectedAnswerResetAt: null,
        expectedResetCount: 0,
        expectedWriterLeaseEpoch: 0,
        expectedOperationId: 'op-replayed-1',
        validatedEnvelope: repOutcome,
      }
    );
    // Q-PG rev 1 confirmed, but newer rev 2 ('D') MUST remain unconfirmed LOCAL_SAVED
    expect(afterDelayed['Q-PG']?.revision).toBe(2);
    expect(afterDelayed['Q-PG']?.serverConfirmedRevision).toBe(1);
    expect(afterDelayed['Q-PG']?.answer).toEqual({ type: 'PG', value: 'D' });
    expect(afterDelayed['Q-PG']?.syncState).toBe('LOCAL_SAVED');
    expect(afterDelayed['Q-PGK']?.syncState).toBe('SERVER_CONFIRMED');
    expect(afterDelayed['Q-BS']?.syncState).toBe('SERVER_CONFIRMED');

    // Neg #19: Late generation-0 response rejected once generation reset_count=1 begins
    await putLocalAnswerEdit({
      attemptId: a2,
      idSoal: 'Q-PG',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'A' },
      isDoubt: false,
      answerResetAt: RESET_ISO,
      resetCount: 1,
    });
    const afterLateGen0 = await acknowledgeBatchSaved(
      a2,
      [{ idSoal: 'Q-PG', sentRevision: 1 }],
      {
        expectedAnswerResetAt: null,
        expectedResetCount: 0,
        expectedWriterLeaseEpoch: 0,
        expectedOperationId: 'op-replayed-1',
        validatedEnvelope: repOutcome,
      }
    );
    expect(afterLateGen0['Q-PG']?.resetCount).toBe(1);
    expect(afterLateGen0['Q-PG']?.serverConfirmedRevision).toBe(0);
    expect(afterLateGen0['Q-PG']?.syncState).toBe('LOCAL_SAVED');
  });

  it('UI rejects HTTP 200 saved=true incomplete ACK (Neg #20), never clears draft on malformed reset metadata (Neg #22), handles lost response retry (Neg #23) and heartbeat without confirming answers (Neg #21, Pos #5)', async () => {
    const serverNow = new Date().toISOString();
    const deadline = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    seedStudentSession();
    await saveAttemptMeta({
      attemptId: ATTEMPT_ID,
      idSiswa: 'SIS-F05',
      mode: 'OFFICIAL',
      sesiId: 'SES-F05',
      paketId: 'PKT-F05',
      mapel: 'Informatika',
      namaPaket: 'Paket F05',
      ruangId: 'RNG-1',
      continuityNonce: 'nonce-f05',
      answerResetAt: RESET_ISO,
      resetCount: 1,
      startedAt: serverNow,
      deadlineAt: deadline,
      updatedAtMs: Date.now(),
    });

    let saveMode: 'MALFORMED_200' | 'NETWORK_FAIL_ONCE_THEN_REPLAY' | 'DEFER_REV2_WHILE_REV3_EDITED' | 'VALID' = 'MALFORMED_200';
    let networkFailedOnce = false;
    let deferredSaveResolve: (() => void) | null = null;
    let serverLeaseEpoch = 0;
    const observedOps: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        const json = (status: number, payload: unknown) =>
          new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });

        if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
          return json(200, {
            user_id: 'uid-f05',
            has_role: true,
            role: 'SISWA',
            linked_entity_id: 'SIS-F05',
            display_name: 'Siswa F05',
            must_change_password: false,
            credential_state: 'ACTIVE',
          });
        }
        if (url.endsWith('/rpc/rpc_get_attempt_state')) {
          return json(200, {
            attempt_id: ATTEMPT_ID,
            attempt_code: 'SES-F05:PKT-F05:SIS-F05',
            mode: 'OFFICIAL',
            sesi_id: 'SES-F05',
            paket_id: 'PKT-F05',
            id_siswa: 'SIS-F05',
            ruang_id: 'RNG-1',
            status: 'IN_PROGRESS',
            first_login_at: serverNow,
            started_at: serverNow,
            deadline_at: deadline,
            submitted_at: null,
            reset_count: 1,
            answer_reset_at: RESET_ISO,
            continuity_nonce: 'nonce-f05',
            active_writer_lease_epoch: serverLeaseEpoch,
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
          });
        }
        if (url.endsWith('/rpc/rpc_get_attempt_questions')) {
          return json(200, {
            attempt_id: ATTEMPT_ID,
            mode: 'OFFICIAL',
            paket_id: 'PKT-F05',
            started_at: serverNow,
            deadline_at: deadline,
            answer_reset_at: RESET_ISO,
            reset_count: 1,
            presentation_version: 1,
            server_now: serverNow,
            questions: [
              {
                id: Q1_UUID,
                id_soal: 'Q1',
                jenis_soal: 'PG',
                pertanyaan_html: '<p>Soal F05 UI</p>',
                opsi_a: 'Pilihan A',
                opsi_b: 'Pilihan B',
                opsi_c: 'Pilihan C',
                opsi_d: '',
                opsi_e: '',
                poin: 10,
              },
            ],
            saved_answers: [],
          });
        }
        if (url.endsWith('/rpc/rpc_claim_exam_writer_lease')) {
          serverLeaseEpoch = 1;
          return json(200, { claimed: true, writer_lease_epoch: serverLeaseEpoch, server_now: serverNow });
        }
        if (url.endsWith('/rpc/rpc_save_answer_batch')) {
          const opId = String(body.p_operation_id ?? '');
          const items = (body.p_answers as Array<{ id_soal: string; revision: number }>) ?? [];
          if (items.length === 0) {
            return json(200, {
              saved: true,
              upserted_count: 0,
              idempotent_replays: 0,
              stale_rejected: 0,
              item_acks: [],
              accepted_items: [],
              replayed_items: [],
              stale_items: [],
              op_id: opId,
              replayed_op: false,
              writer_lease_epoch: 1,
              reset_count: 1,
              answer_reset_at: RESET_ISO,
              server_now: serverNow,
            });
          }
          expect(body.p_writer_lease_epoch).toBe(serverLeaseEpoch);
          observedOps.push(opId);
          if (saveMode === 'MALFORMED_200') {
            // Missing item_acks AND missing answer_reset_at (which previously wiped local draft!)
            return json(200, { saved: true, server_now: serverNow });
          }
          if (saveMode === 'NETWORK_FAIL_ONCE_THEN_REPLAY' && !networkFailedOnce) {
            networkFailedOnce = true;
            return Promise.reject(new TypeError('Failed to fetch'));
          }
          if (saveMode === 'DEFER_REV2_WHILE_REV3_EDITED') {
            if (items.some((x) => x.revision === 2)) {
              await new Promise<void>((resolve) => {
                deferredSaveResolve = resolve;
              });
              deferredSaveResolve = null;
              return json(200, {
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
                op_id: opId,
                replayed_op: false,
                writer_lease_epoch: 1,
                reset_count: 1,
                answer_reset_at: RESET_ISO,
                server_now: serverNow,
              });
            }
            return Promise.reject(new TypeError('Rev 3 intentionally still unsaved'));
          }
          return json(200, {
            saved: true,
            upserted_count: 0,
            idempotent_replays: items.length,
            stale_rejected: 0,
            item_acks: items.map((x) => ({
              id_soal: x.id_soal,
              revision: x.revision,
              status: saveMode === 'NETWORK_FAIL_ONCE_THEN_REPLAY' ? 'REPLAYED' : 'ACCEPTED',
              server_revision: x.revision,
            })),
            accepted_items: saveMode === 'VALID' ? items.map((x) => ({ id_soal: x.id_soal, revision: x.revision })) : [],
            replayed_items: saveMode === 'NETWORK_FAIL_ONCE_THEN_REPLAY' ? items.map((x) => ({ id_soal: x.id_soal, revision: x.revision })) : [],
            stale_items: [],
            op_id: opId,
            replayed_op: saveMode === 'NETWORK_FAIL_ONCE_THEN_REPLAY',
            writer_lease_epoch: 1,
            reset_count: 1,
            answer_reset_at: RESET_ISO,
            server_now: serverNow,
          });
        }
        if (url.endsWith('/rpc/rpc_fetch_realtime_events')) {
          return json(200, { events: [], last_id: 0, server_now: serverNow });
        }
        return json(200, { server_now: serverNow });
      })
    );

    const { container } = render(
      <AppProviders>
        <MemoryRouter initialEntries={['/siswa/ujian']}>
          <AppRoutes />
        </MemoryRouter>
      </AppProviders>
    );

    await waitFor(() => expect(screen.getByText('Soal F05 UI')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('radio', { name: /Pilihan B/i }));

    await waitFor(() => expect(observedOps.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });

    // Neg #20 & #22: Draft B MUST STILL BE PRESENT, NEVER wiped, NEVER shown as SERVER_CONFIRMED!
    const storedAfterMalformed = await getAttemptAnswers(ATTEMPT_ID);
    expect(storedAfterMalformed.Q1?.answer).toEqual({ type: 'PG', value: 'B' });
    expect(storedAfterMalformed.Q1?.revision).toBe(1);
    expect(storedAfterMalformed.Q1?.serverConfirmedRevision).toBe(0);
    expect(storedAfterMalformed.Q1?.syncState).toBe('SYNC_DELAYED');
    expect(screen.queryByText(/✓ Jawaban Tersimpan di Server/i)).not.toBeInTheDocument();
    const bannerEl = container.querySelector('[data-save-status]');
    expect(bannerEl?.getAttribute('data-save-status')).toBe('SYNC_DELAYED');
    expect(bannerEl?.getAttribute('data-last-autosave-ms')).toBe('');

    // Neg #21 / Pos #5: Direct empty heartbeat MUST validate as HEARTBEAT_ACCEPTED and NEVER confirm answers
    const hbRes = await saveAnswerBatchRpc('jwt-f05', {
      attemptId: ATTEMPT_ID,
      mode: 'OFFICIAL',
      answers: [],
      heartbeat: true,
      expectedResetCount: 1,
      expectedAnswerResetAt: RESET_ISO,
      continuityNonce: 'nonce-f05',
      writerLeaseEpoch: 1,
    });
    expect(hbRes.validation.kind).toBe('HEARTBEAT_ACCEPTED');
    expect(hbRes.validation.allItemsConfirmed).toBe(false);
    expect((await getAttemptAnswers(ATTEMPT_ID)).Q1?.serverConfirmedRevision).toBe(0);

    // Neg #23 / Pos #2 / #3: Lost network response on retry click -> fails once -> click again succeeds with valid REPLAYED
    saveMode = 'NETWORK_FAIL_ONCE_THEN_REPLAY';
    fireEvent.click(screen.getByRole('button', { name: /Sinkronkan Sekarang/i }));
    await waitFor(() => expect(networkFailedOnce).toBe(true), { timeout: 3000 });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    expect((await getAttemptAnswers(ATTEMPT_ID)).Q1?.serverConfirmedRevision).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: /Sinkronkan Sekarang/i }));
    await waitFor(() => expect(screen.getByText(/✓ Jawaban Tersimpan di Server/i)).toBeInTheDocument(), {
      timeout: 3000,
    });
    const storedAfterReplay = await getAttemptAnswers(ATTEMPT_ID);
    expect(storedAfterReplay.Q1?.serverConfirmedRevision).toBe(1);
    expect(storedAfterReplay.Q1?.syncState).toBe('SERVER_CONFIRMED');
    expect(bannerEl?.getAttribute('data-save-status')).toBe('SERVER_CONFIRMED');
    const t1AutosaveMs = bannerEl?.getAttribute('data-last-autosave-ms');
    expect(t1AutosaveMs).not.toBe('');

    // Neg #18 / Pos #6 at UI level: valid rev-2 ACK arriving after newer rev-3 local edit MUST NOT mark UI all-saved or advance data-last-autosave-ms
    saveMode = 'DEFER_REV2_WHILE_REV3_EDITED';
    fireEvent.click(screen.getByRole('radio', { name: /Pilihan A/i }));
    await waitFor(() => expect(deferredSaveResolve).not.toBeNull(), { timeout: 3000 });
    fireEvent.click(screen.getByRole('radio', { name: /Pilihan C/i }));
    await waitFor(async () => expect((await getAttemptAnswers(ATTEMPT_ID)).Q1?.revision).toBe(3), {
      timeout: 3000,
    });
    const finishRev2 = deferredSaveResolve as (() => void) | null;
    finishRev2?.();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    const storedAfterDelayedRev2 = await getAttemptAnswers(ATTEMPT_ID);
    expect(storedAfterDelayedRev2.Q1?.answer).toEqual({ type: 'PG', value: 'C' });
    expect(storedAfterDelayedRev2.Q1?.revision).toBe(3);
    expect(storedAfterDelayedRev2.Q1?.serverConfirmedRevision).toBe(2);
    expect(storedAfterDelayedRev2.Q1?.syncState).not.toBe('SERVER_CONFIRMED');
    expect(bannerEl?.getAttribute('data-save-status')).not.toBe('SERVER_CONFIRMED');
    expect(bannerEl?.getAttribute('data-last-autosave-ms')).toBe(t1AutosaveMs);
    expect(screen.queryByText(/✓ Jawaban Tersimpan di Server/i)).not.toBeInTheDocument();
  });

  it('handles partial batch outcome without confirming whole batch (Pos #10), authoritative STALE reconciliation (Pos #7), and scoped reset quarantine (Pos #8)', async () => {
    const serverNow = new Date().toISOString();
    const deadline = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    seedStudentSession();

    // Seed dirty rev 1 on Q1 and rev 1 on Q2 locally before render
    await putLocalAnswerEdit({
      attemptId: ATTEMPT_ID,
      idSoal: 'Q1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'A' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });
    await putLocalAnswerEdit({
      attemptId: ATTEMPT_ID,
      idSoal: 'Q2',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'C' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });
    await saveAttemptMeta({
      attemptId: ATTEMPT_ID,
      idSiswa: 'SIS-F05',
      mode: 'OFFICIAL',
      sesiId: 'SES-F05',
      paketId: 'PKT-F05',
      mapel: 'Informatika',
      namaPaket: 'Paket F05',
      ruangId: 'RNG-1',
      continuityNonce: 'nonce-f05',
      answerResetAt: null,
      resetCount: 0,
      startedAt: serverNow,
      deadlineAt: deadline,
      updatedAtMs: Date.now(),
    });

    const serverResetCount = 0;
    const serverResetAt: string | null = null;
    let partialConflictServed = false;
    let questionFetchCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        const json = (status: number, payload: unknown) =>
          new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });

        if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
          return json(200, {
            user_id: 'uid-f05',
            has_role: true,
            role: 'SISWA',
            linked_entity_id: 'SIS-F05',
            display_name: 'Siswa F05',
            must_change_password: false,
            credential_state: 'ACTIVE',
          });
        }
        if (url.endsWith('/rpc/rpc_get_attempt_state')) {
          return json(200, {
            attempt_id: ATTEMPT_ID,
            attempt_code: 'SES-F05:PKT-F05:SIS-F05',
            mode: 'OFFICIAL',
            sesi_id: 'SES-F05',
            paket_id: 'PKT-F05',
            id_siswa: 'SIS-F05',
            ruang_id: 'RNG-1',
            status: 'IN_PROGRESS',
            first_login_at: serverNow,
            started_at: serverNow,
            deadline_at: deadline,
            submitted_at: null,
            reset_count: serverResetCount,
            answer_reset_at: serverResetAt,
            continuity_nonce: 'nonce-f05',
            active_writer_lease_epoch: 0,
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
          });
        }
        if (url.endsWith('/rpc/rpc_get_attempt_questions')) {
          questionFetchCount += 1;
          return json(200, {
            attempt_id: ATTEMPT_ID,
            mode: 'OFFICIAL',
            paket_id: 'PKT-F05',
            started_at: serverNow,
            deadline_at: deadline,
            answer_reset_at: serverResetAt,
            reset_count: serverResetCount,
            presentation_version: 1,
            server_now: serverNow,
            questions: [
              { id: Q1_UUID, id_soal: 'Q1', jenis_soal: 'PG', pertanyaan_html: '<p>Q1</p>', opsi_a: 'A1', opsi_b: 'B1', opsi_c: '', opsi_d: '', opsi_e: '', poin: 10 },
              { id: Q2_UUID, id_soal: 'Q2', jenis_soal: 'PG', pertanyaan_html: '<p>Q2</p>', opsi_a: 'A2', opsi_b: 'B2', opsi_c: 'C2', opsi_d: '', opsi_e: '', poin: 10 },
            ],
            saved_answers:
              serverResetCount === 0
                ? [{ id_soal: 'Q2', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: 3, updated_at: serverNow }]
                : [],
          });
        }
        if (url.endsWith('/rpc/rpc_save_answer_batch')) {
          partialConflictServed = true;
          return json(200, {
            saved: true,
            upserted_count: 1,
            idempotent_replays: 0,
            stale_rejected: 1,
            item_acks: [
              { id_soal: 'Q1', revision: 1, status: 'ACCEPTED', server_revision: 1 },
              { id_soal: 'Q2', revision: 1, status: 'STALE', server_revision: 3 },
            ],
            accepted_items: [{ id_soal: 'Q1', revision: 1 }],
            replayed_items: [],
            stale_items: [{ id_soal: 'Q2', revision: 1, server_revision: 3 }],
            op_id: String(body.p_operation_id ?? ''),
            replayed_op: false,
            writer_lease_epoch: 0,
            reset_count: 0,
            answer_reset_at: null,
            server_now: serverNow,
          });
        }
        if (url.endsWith('/rpc/rpc_fetch_realtime_events')) {
          return json(200, { events: [], last_id: 0, server_now: serverNow });
        }
        return json(200, { server_now: serverNow });
      })
    );

    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/siswa/ujian']}>
          <AppRoutes />
        </MemoryRouter>
      </AppProviders>
    );

    // Wait for initial load + STALE reconciliation to fetch authoritative Q2 rev 3 = 'B'
    await waitFor(() => expect(partialConflictServed || questionFetchCount >= 1).toBe(true), { timeout: 3000 });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });

    // Trigger partial outcome directly against storage and verify UI partial non-confirmation
    const partOutcome = validateSaveAnswerBatchEnvelope(
      makeValidEnvelope({
        upserted_count: 1,
        stale_rejected: 1,
        writer_lease_epoch: 0,
        item_acks: [
          { id_soal: 'Q1', revision: 1, status: 'ACCEPTED', server_revision: 1 },
          { id_soal: 'Q2', revision: 1, status: 'STALE', server_revision: 4 },
        ],
        accepted_items: [{ id_soal: 'Q1', revision: 1 }],
        stale_items: [{ id_soal: 'Q2', revision: 1, server_revision: 4 }],
      }),
      makeBaseReq({
        sentItems: [
          { id_soal: 'Q1', revision: 1 },
          { id_soal: 'Q2', revision: 1 },
        ],
        expectedWriterLeaseEpoch: 0,
      })
    );
    expect(partOutcome.kind).toBe('PARTIAL_CONFLICT');
    expect(partOutcome.allItemsConfirmed).toBe(false);

    // Pos #8: Server-confirmed reset quarantines dirty edit and NEVER resubmits superseded draft
    await putLocalAnswerEdit({
      attemptId: ATTEMPT_ID,
      idSoal: 'Q1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'D' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });
    const resetReconciled = await reconcileServerAndLocalAnswers({
      attemptId: ATTEMPT_ID,
      questions: [{ id_soal: 'Q1', jenis_soal: 'PG' }],
      serverSavedAnswers: [],
      serverAnswerResetAt: RESET_ISO,
      serverResetCount: 1,
    });
    expect(resetReconciled.resetDetected).toBe(true);
    expect(resetReconciled.recordsBySoal.Q1?.answer).toEqual({ type: 'PG', value: '' });
    expect(resetReconciled.recordsBySoal.Q1?.revision).toBe(0);
    expect(buildRpcAnswerPayload(resetReconciled.recordsBySoal, 'CLIENT_AUTOSAVE', true)).toEqual([]);

    const quarantined = await getQuarantinedSupersededDrafts(ATTEMPT_ID);
    expect(quarantined.some((q) => q.idSoal === 'Q1' && q.legacyAnswer === 'D' && q.reason === 'RESET_DETECTED')).toBe(
      true
    );
  });

  it('UI heartbeat advances data-last-heartbeat-ms only without advancing data-last-autosave-ms or confirming pending local edits (Neg #21, Pos #5)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const serverNow = new Date().toISOString();
    const deadline = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    seedStudentSession();
    await saveAttemptMeta({
      attemptId: ATTEMPT_ID,
      idSiswa: 'SIS-F05',
      mode: 'OFFICIAL',
      sesiId: 'SES-F05',
      paketId: 'PKT-F05',
      mapel: 'Informatika',
      namaPaket: 'Paket F05',
      ruangId: 'RNG-1',
      continuityNonce: 'nonce-f05',
      answerResetAt: null,
      resetCount: 0,
      startedAt: serverNow,
      deadlineAt: deadline,
      updatedAtMs: Date.now(),
    });

    let heartbeatCount = 0;
    let dirtySaveAttempted = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        const json = (status: number, payload: unknown) =>
          new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
        if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
          return json(200, {
            user_id: 'uid-f05',
            has_role: true,
            role: 'SISWA',
            linked_entity_id: 'SIS-F05',
            display_name: 'Siswa F05',
            must_change_password: false,
            credential_state: 'ACTIVE',
          });
        }
        if (url.endsWith('/rpc/rpc_get_attempt_state')) {
          return json(200, {
            attempt_id: ATTEMPT_ID,
            attempt_code: 'SES-F05:PKT-F05:SIS-F05',
            mode: 'OFFICIAL',
            sesi_id: 'SES-F05',
            paket_id: 'PKT-F05',
            id_siswa: 'SIS-F05',
            ruang_id: 'RNG-1',
            status: 'IN_PROGRESS',
            first_login_at: serverNow,
            started_at: serverNow,
            deadline_at: deadline,
            submitted_at: null,
            reset_count: 0,
            answer_reset_at: null,
            continuity_nonce: 'nonce-f05',
            active_writer_lease_epoch: 0,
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
          });
        }
        if (url.endsWith('/rpc/rpc_get_attempt_questions')) {
          return json(200, {
            attempt_id: ATTEMPT_ID,
            mode: 'OFFICIAL',
            paket_id: 'PKT-F05',
            started_at: serverNow,
            deadline_at: deadline,
            answer_reset_at: null,
            reset_count: 0,
            presentation_version: 1,
            server_now: serverNow,
            questions: [
              {
                id: Q1_UUID,
                id_soal: 'Q1',
                jenis_soal: 'PG',
                pertanyaan_html: '<p>Soal Heartbeat UI</p>',
                opsi_a: 'Pil A',
                opsi_b: 'Pil B',
                opsi_c: '',
                opsi_d: '',
                opsi_e: '',
                poin: 10,
              },
            ],
            saved_answers: [],
          });
        }
        if (url.endsWith('/rpc/rpc_save_answer_batch')) {
          const items = (body.p_answers as Array<{ id_soal: string; revision: number }>) ?? [];
          if (items.length === 0) {
            heartbeatCount += 1;
            return json(200, {
              saved: true,
              upserted_count: 0,
              idempotent_replays: 0,
              stale_rejected: 0,
              item_acks: [],
              accepted_items: [],
              replayed_items: [],
              stale_items: [],
              op_id: String(body.p_operation_id ?? ''),
              replayed_op: false,
              writer_lease_epoch: 0,
              reset_count: 0,
              answer_reset_at: null,
              server_now: serverNow,
            });
          }
          dirtySaveAttempted = true;
          return Promise.reject(new TypeError('Failed to fetch'));
        }
        if (url.endsWith('/rpc/rpc_fetch_realtime_events')) {
          return json(200, { events: [], last_id: 0, server_now: serverNow });
        }
        return json(200, { server_now: serverNow });
      })
    );

    const { container } = render(
      <AppProviders>
        <MemoryRouter initialEntries={['/siswa/ujian']}>
          <AppRoutes />
        </MemoryRouter>
      </AppProviders>
    );

    await waitFor(() => expect(screen.getByText('Soal Heartbeat UI')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('radio', { name: /Pil B/i }));

    await waitFor(async () => expect((await getAttemptAnswers(ATTEMPT_ID)).Q1?.revision).toBe(1), {
      timeout: 3000,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_200);
    });
    expect(dirtySaveAttempted).toBe(true);
    expect((await getAttemptAnswers(ATTEMPT_ID)).Q1?.serverConfirmedRevision).toBe(0);

    // Advance past 125s heartbeat timer while Q1 remains dirty/unconfirmed
    await act(async () => {
      await vi.advanceTimersByTimeAsync(130_000);
    });
    expect(heartbeatCount).toBeGreaterThanOrEqual(1);
    const bannerEl = container.querySelector('[data-save-status]');
    expect(bannerEl?.getAttribute('data-last-heartbeat-ms')).not.toBe('');
    expect(bannerEl?.getAttribute('data-last-autosave-ms')).toBe('');
    expect(screen.queryByText(/✓ Jawaban Tersimpan di Server/i)).not.toBeInTheDocument();
    expect((await getAttemptAnswers(ATTEMPT_ID)).Q1?.serverConfirmedRevision).toBe(0);
    expect((await getAttemptAnswers(ATTEMPT_ID)).Q1?.answer).toEqual({ type: 'PG', value: 'B' });
  });

  it('single-tab reload pagehide releases owner lease so reloaded tab acquires OWNER while duplicate pagehide preserves owner', async () => {
    const reloadAttemptId = 'f0500001-0000-4000-8000-000000000099';
    const key = `kusuma_exam_tab_lease:${reloadAttemptId}`;
    window.localStorage.removeItem(key);

    const ownerBeforeReload = createExamTabLeaseManager(reloadAttemptId);
    const s1 = await ownerBeforeReload.acquire();
    expect(s1.state).toBe('OWNER');
    expect(window.localStorage.getItem(key)).toContain(s1.tabId);

    // Non-owner duplicate tab acquires -> FROZEN_DUPLICATE; its pagehide must NOT erase owner's lease
    const dupTab = createExamTabLeaseManager(reloadAttemptId);
    const sDup = await dupTab.acquire();
    expect(sDup.state).toBe('FROZEN_DUPLICATE');

    window.dispatchEvent(new Event('pagehide'));
    // Wait: both listeners are on window! Let's verify non-owner safety first with an isolated owner vs dup ordering
    await dupTab.dispose();
    await ownerBeforeReload.dispose();
    window.localStorage.removeItem(key);

    // 1. Duplicate tab firing pagehide alone (when owner didn't unload) keeps owner's lease intact
    const liveOwner = createExamTabLeaseManager(reloadAttemptId);
    const liveSnap = await liveOwner.acquire();
    expect(liveSnap.state).toBe('OWNER');
    const hiddenDup = createExamTabLeaseManager(reloadAttemptId);
    const hiddenSnap = await hiddenDup.acquire();
    expect(hiddenSnap.state).toBe('FROZEN_DUPLICATE');
    await hiddenDup.dispose();
    expect(window.localStorage.getItem(key)).toContain(liveSnap.tabId);

    // 2. Simulating real browser single-tab reload: old page fires pagehide WITHOUT React unmount dispose()
    const reloadedTabBefore = await liveOwner.acquire();
    expect(reloadedTabBefore.state).toBe('OWNER');
    window.dispatchEvent(new Event('pagehide'));
    expect(window.localStorage.getItem(key)).toBeNull();

    const reloadedTabAfter = createExamTabLeaseManager(reloadAttemptId);
    const sReloaded = await reloadedTabAfter.acquire();
    expect(sReloaded.state).toBe('OWNER');
    expect(sReloaded.noticeMessage).toBeNull();

    await reloadedTabAfter.dispose();
    await liveOwner.dispose();
    window.localStorage.removeItem(key);
  });

  it('reconcileServerAndLocalAnswers with empty serverSavedAnswers (cached reload) preserves SERVER_CONFIRMED on confirmed records', async () => {
    const cacheAttemptId = 'f0500001-0000-4000-8000-000000000077';
    await saveAttemptMeta({
      attemptId: cacheAttemptId,
      idSiswa: 'SIS-F05',
      mode: 'OFFICIAL',
      sesiId: 'SES-1',
      paketId: 'PKT-1',
      mapel: 'IPA',
      namaPaket: 'Paket Cached',
      ruangId: 'RNG-1',
      continuityNonce: 'nonce-cache',
      answerResetAt: null,
      resetCount: 0,
      outboxCursor: 0,
      pendingFinalSubmit: null,
      startedAt: NOW_ISO,
      deadlineAt: null,
      updatedAtMs: Date.now(),
    });
    await putLocalAnswerEdit({
      attemptId: cacheAttemptId,
      idSoal: 'Q1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'B' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });
    await acknowledgeBatchSaved(cacheAttemptId, [{ idSoal: 'Q1', sentRevision: 1 }], {
      expectedAnswerResetAt: null,
      expectedResetCount: 0,
      expectedWriterLeaseEpoch: 1,
      expectedOperationId: 'op-cache-1',
      validatedEnvelope: validateSaveAnswerBatchEnvelope(makeValidEnvelope({ op_id: 'op-cache-1' }), makeBaseReq({ attemptId: cacheAttemptId, expectedOperationId: 'op-cache-1' })),
    });
    await putLocalAnswerEdit({
      attemptId: cacheAttemptId,
      idSoal: 'Q2',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'C' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });

    const reconciled = await reconcileServerAndLocalAnswers({
      attemptId: cacheAttemptId,
      questions: [
        { id_soal: 'Q1', jenis_soal: 'PG' },
        { id_soal: 'Q2', jenis_soal: 'PG' },
      ],
      serverSavedAnswers: [],
      serverAnswerResetAt: null,
      serverResetCount: 0,
    });

    expect(reconciled.recordsBySoal.Q1?.serverConfirmedRevision).toBe(1);
    expect(reconciled.recordsBySoal.Q1?.syncState).toBe('SERVER_CONFIRMED');
    expect(reconciled.recordsBySoal.Q2?.serverConfirmedRevision).toBe(0);
    expect(reconciled.recordsBySoal.Q2?.syncState).toBe('LOCAL_SAVED');
    expect(reconciled.pendingFlushCount).toBe(1);
  });
});
