import fs from 'node:fs';
import path from 'node:path';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExamWatermarkOverlay } from '@/components/exam/ExamWatermarkOverlay';
import {
  attachLoginNonInputProtection,
  attachOfficialExamProtection,
} from '@/lib/contentProtection';
import {
  getOrCreateBrowserDeviceId,
  getOrCreateDeviceBindingIdentity,
  getSyncCachedBrowserDeviceId,
  resetDeviceProfileCacheForTest,
} from '@/lib/deviceProfile';
import { requireSubmissionReceipt } from '@/lib/examApi';
import {
  ExamIncidentController,
  computeIncidentBackoffMs,
  isBenignViewportChange,
} from '@/lib/examIncidentController';
import {
  clearAllMediaCache,
  getExamMediaCacheStats,
  purgeUnauthorizedMediaCache,
  rememberMediaObjectUrl,
  storeCachedMediaBlob,
} from '@/lib/examMedia';
import { validateSaveAnswerBatchEnvelope } from '@/lib/answerAckContract';
import {
  acknowledgeBatchSaved,
  chunkAnswerBatch,
  getAttemptAnswers,
  getAttemptIncidentJournal,
  getCachedAttemptQuestions,
  markAttemptTerminalTombstone,
  purgeAttemptLocalArtifacts,
  putLocalAnswerEdit,
  resetInMemoryExamStorageForTest,
  saveCachedAttemptQuestions,
  saveIncidentJournalEntry,
} from '@/lib/examStorage';
import { createExamTabLeaseManager } from '@/lib/examTabLease';

const WEB_ROOT = path.resolve(__dirname, '../..');

describe('SL10-RC8 Wave 2: Storage F03/F06/F07, Media Purge, Incident FSM, Tab Lease, Protection & Static Config', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetInMemoryExamStorageForTest();
    resetDeviceProfileCacheForTest();
    await clearAllMediaCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('F03/F06/F07: chunkAnswerBatch<=250, semantic item_acks preserve newer n+1 edit, and getCachedAttemptQuestions fails closed on missing identity or tombstone', async () => {
    const items = Array.from({ length: 505 }, (_, i) => ({ id_soal: `Q-${i}` }));
    const chunks = chunkAnswerBatch(items, 250);
    expect(chunks.map((c) => c.length)).toEqual([250, 250, 5]);

    const attemptId = '22222222-2222-4222-8222-222222222001';
    const r1 = await putLocalAnswerEdit({
      attemptId,
      idSoal: 'Q1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'A' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });
    expect(r1.revision).toBe(1);

    // Student changes answer to rev 2 while rev 1 was still in-flight
    const r2 = await putLocalAnswerEdit({
      attemptId,
      idSoal: 'Q1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'B' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });
    expect(r2.revision).toBe(2);

    const envW1 = validateSaveAnswerBatchEnvelope(
      {
        saved: true,
        upserted_count: 1,
        idempotent_replays: 0,
        stale_rejected: 0,
        item_acks: [{ id_soal: 'Q1', revision: 1, status: 'ACCEPTED', server_revision: 1 }],
        accepted_items: [{ id_soal: 'Q1', revision: 1 }],
        replayed_items: [],
        stale_items: [],
        op_id: 'op-w1',
        replayed_op: false,
        writer_lease_epoch: 0,
        reset_count: 0,
        answer_reset_at: null,
        server_now: '2026-12-07T01:00:00.000Z',
      },
      {
        attemptId,
        mode: 'OFFICIAL',
        sentItems: [{ id_soal: 'Q1', revision: 1 }],
        expectedOperationId: 'op-w1',
        expectedResetCount: 0,
        expectedAnswerResetAt: null,
        expectedWriterLeaseEpoch: 0,
      }
    );
    const afterAck1 = await acknowledgeBatchSaved(
      attemptId,
      [{ idSoal: 'Q1', sentRevision: 1 }],
      {
        expectedResetCount: 0,
        expectedAnswerResetAt: null,
        expectedWriterLeaseEpoch: 0,
        expectedOperationId: 'op-w1',
        validatedEnvelope: envW1,
      }
    );
    expect(afterAck1.Q1?.serverConfirmedRevision).toBe(1);
    expect(afterAck1.Q1?.revision).toBe(2);
    expect(afterAck1.Q1?.syncState).toBe('LOCAL_SAVED');

    // Mismatched reset_count must reject ACK cleanly
    const envMismatchReset = validateSaveAnswerBatchEnvelope(
      {
        saved: true,
        upserted_count: 1,
        idempotent_replays: 0,
        stale_rejected: 0,
        item_acks: [{ id_soal: 'Q1', revision: 2, status: 'ACCEPTED', server_revision: 2 }],
        op_id: 'op-w2',
        replayed_op: false,
        writer_lease_epoch: 0,
        reset_count: 1,
        answer_reset_at: null,
        server_now: '2026-12-07T01:01:00.000Z',
      },
      {
        attemptId,
        mode: 'OFFICIAL',
        sentItems: [{ id_soal: 'Q1', revision: 2 }],
        expectedOperationId: 'op-w2',
        expectedResetCount: 0,
        expectedAnswerResetAt: null,
        expectedWriterLeaseEpoch: 0,
      }
    );
    const rejectedAck = await acknowledgeBatchSaved(
      attemptId,
      [{ idSoal: 'Q1', sentRevision: 2 }],
      {
        expectedResetCount: 0,
        expectedAnswerResetAt: null,
        expectedWriterLeaseEpoch: 0,
        expectedOperationId: 'op-w2',
        validatedEnvelope: envMismatchReset,
      }
    );
    expect(rejectedAck.Q1?.serverConfirmedRevision).toBe(1);

    // Fail-closed F07: cached snapshot lacking idSiswa MUST reject when caller asks for idSiswa
    await saveCachedAttemptQuestions({
      attemptId,
      paketId: 'PKT-1',
      resetCount: 0,
      answerResetAt: null,
      questions: [
        {
          id: 'q1',
          id_soal: 'Q1',
          urutan: 1,
          jenis_soal: 'PG',
          pertanyaan_html: '<p>Rahasia</p>',
          opsi_a: 'A',
          opsi_b: 'B',
          opsi_c: '',
          opsi_d: '',
          opsi_e: '',
          media_keys: [],
          poin: 10,
        },
      ],
      startedAt: null,
      deadlineAt: null,
      cachedAtMs: Date.now(),
    });
    const missIdentity = await getCachedAttemptQuestions({
      attemptId,
      idSiswa: 'SIS-01',
      userId: 'uid-1',
      paketId: 'PKT-1',
    });
    expect(missIdentity).toBeNull();

    // Terminal tombstone blocks hydration permanently even for matching identity
    const attTerm = '22222222-2222-4222-8222-222222222002';
    await saveCachedAttemptQuestions({
      attemptId: attTerm,
      idSiswa: 'SIS-02',
      userId: 'uid-2',
      continuityNonce: 'nonce-ok',
      paketId: 'PKT-1',
      resetCount: 0,
      answerResetAt: null,
      questions: [
        {
          id: 'q2',
          id_soal: 'Q2',
          urutan: 1,
          jenis_soal: 'PG',
          pertanyaan_html: '<p>Aktif</p>',
          opsi_a: 'A',
          opsi_b: 'B',
          opsi_c: '',
          opsi_d: '',
          opsi_e: '',
          media_keys: [],
          poin: 10,
        },
      ],
      startedAt: null,
      deadlineAt: null,
      cachedAtMs: Date.now(),
    });
    await markAttemptTerminalTombstone(attTerm, 'SUBMITTED');
    expect(
      await getCachedAttemptQuestions({
        attemptId: attTerm,
        idSiswa: 'SIS-02',
        userId: 'uid-2',
        continuityNonce: 'nonce-ok',
        paketId: 'PKT-1',
      })
    ).toBeNull();

    // Preserve unreconciled drafts when requested, wipe completely otherwise
    await putLocalAnswerEdit({
      attemptId: attTerm,
      idSoal: 'Q2',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'A' },
      isDoubt: false,
      answerResetAt: null,
      resetCount: 0,
    });
    await saveIncidentJournalEntry({
      incidentId: 'inc-1',
      attemptId: attTerm,
      resetCount: 0,
      answerResetAt: null,
      continuityNonce: 'nonce-ok',
      primaryReason: 'WINDOW_BLUR',
      signals: ['WINDOW_BLUR'],
      startedAtMs: 1000,
      lastSignalAtMs: 1000,
      returnedAtMs: null,
      durationMs: 0,
      serverAcked: false,
      updatedAtMs: 1000,
    });
    await purgeAttemptLocalArtifacts(attTerm, { preserveUnreconciled: true });
    expect((await getAttemptAnswers(attTerm)).Q2).toBeDefined();
    expect(await getAttemptIncidentJournal(attTerm)).toHaveLength(0);

    await purgeAttemptLocalArtifacts(attTerm, { preserveUnreconciled: false });
    expect((await getAttemptAnswers(attTerm)).Q2).toBeUndefined();
  });

  it('F07 Media Purge: activeAttemptId null evicts all non-preview blobs + revokes ObjectURLs while preserving preview', async () => {
    const revokeSpy = vi.fn();
    if (typeof URL !== 'undefined') {
      URL.createObjectURL = vi.fn(() => 'blob:test-media-url');
      URL.revokeObjectURL = revokeSpy;
    }

    const tinyPng = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' });
    const scopeExam = { userId: 'uid-s1', attemptId: 'att-1' };
    const scopePreview = { userId: 'uid-s1', attemptId: 'preview' };

    await storeCachedMediaBlob(scopeExam, 'packages/P1/Q1/a-thumb.png', tinyPng);
    await storeCachedMediaBlob(scopePreview, 'packages/P1/Q1/prev-thumb.png', tinyPng);
    rememberMediaObjectUrl('uid-s1::att-1::packages/P1/Q1/a-thumb.png', tinyPng);

    const before = await getExamMediaCacheStats();
    expect(before.entryCount).toBe(2);

    const purgedCount = await purgeUnauthorizedMediaCache({
      activeUserId: 'uid-s1',
      activeAttemptId: null,
    });
    expect(purgedCount).toBe(1);
    expect(revokeSpy).toHaveBeenCalledWith('blob:test-media-url');

    const after = await getExamMediaCacheStats();
    expect(after.entryCount).toBe(1);
  });

  it('#003/#005/#162: deviceProfile generates privacy-safe persistent ID & examTabLease freezes duplicate tab cleanly without penalty', async () => {
    const syncId = getSyncCachedBrowserDeviceId();
    expect(syncId).toMatch(/^bp-/);
    expect(await getOrCreateBrowserDeviceId()).toBe(syncId);

    const identity = await getOrCreateDeviceBindingIdentity();
    expect(identity.deviceId).toBe(syncId);

    const att = '33333333-3333-4333-8333-333333333001';
    const tab1 = createExamTabLeaseManager(att);
    const snap1 = await tab1.acquire();
    expect(snap1.state).toBe('OWNER');

    const tab2 = createExamTabLeaseManager(att);
    const snap2 = await tab2.acquire();
    expect(snap2.state).toBe('FROZEN_DUPLICATE');
    expect(snap2.noticeMessage).toContain('tanpa penalti pelanggaran');

    const tookOver = await tab2.requestTakeOver();
    expect(tookOver.state).toBe('OWNER');

    await tab1.dispose();
    await tab2.dispose();
  });

  it('#089/#126/#145/F06: ExamIncidentController coalesces bursts, suppresses benign resizes, backs off without 250ms storm, and drops stale reset epochs', () => {
    let fakeNow = 10_000;
    const fsm = new ExamIncidentController({
      coalesceWindowMs: 600,
      nowFn: () => fakeNow,
      uuidFn: () => '99999999-9999-4999-8999-999999999001',
    });

    const gen0 = {
      attemptId: '44444444-4444-4444-8444-444444444001',
      resetCount: 0,
      answerResetAt: null,
      continuityNonce: 'c0',
    };
    fsm.arm(gen0);

    const ep1 = fsm.recordSuspiciousSignal('VISIBILITY_HIDDEN', gen0);
    fakeNow += 120;
    const ep2 = fsm.recordSuspiciousSignal('WINDOW_BLUR', gen0);
    expect(ep1?.incidentId).toBe('99999999-9999-4999-8999-999999999001');
    expect(ep2?.incidentId).toBe(ep1?.incidentId);
    expect(ep2?.signals).toEqual(['VISIBILITY_HIDDEN', 'WINDOW_BLUR']);
    expect(fsm.getSnapshot().isConcealed).toBe(true);

    // Benign soft-keyboard shrink & zoom while visible
    expect(
      isBenignViewportChange({
        prevWidth: 390,
        prevHeight: 844,
        nextWidth: 390,
        nextHeight: 510,
        visibilityState: 'visible',
      })
    ).toBe(true);
    expect(
      isBenignViewportChange({
        prevWidth: 1280,
        prevHeight: 720,
        nextWidth: 640,
        nextHeight: 360,
        visibilityState: 'visible',
        scaleChanged: true,
      })
    ).toBe(true);

    // Jittered exponential backoff >= 1500ms, capped at 30000ms
    expect(computeIncidentBackoffMs(0, { randomFn: () => 0.5 })).toBe(1500);
    expect(computeIncidentBackoffMs(1, { randomFn: () => 0.5 })).toBe(3000);
    expect(computeIncidentBackoffMs(8, { randomFn: () => 0.99 })).toBe(30000);

    // Stale reset generation drops outdated callback
    const staleSnap = fsm.resolveFromServer(
      { ...gen0, resetCount: 1 },
      { kind: 'BLOCKED' }
    );
    expect(staleSnap.state).toBe('HELD_LOCAL');

    // requireSubmissionReceipt accepts duplicate=true OR submitted=true, rejects neither
    expect(
      requireSubmissionReceipt(
        {
          submitted: false,
          duplicate: true,
          status: 'SELESAI',
          attempt_id: gen0.attemptId,
          id_hasil: 'H1',
          jumlah_benar: 1,
          jumlah_salah: 0,
          tidak_dijawab: 0,
          nilai: null,
          show_score: false,
          waktu_selesai: '2026-12-07T08:00:00Z',
        },
        gen0.attemptId
      ).attempt_id
    ).toBe(gen0.attemptId);
    expect(() =>
      requireSubmissionReceipt(
        {
          submitted: false,
          status: 'SELESAI',
          attempt_id: gen0.attemptId,
          id_hasil: 'H1',
          jumlah_benar: 0,
          jumlah_salah: 0,
          tidak_dijawab: 0,
          nilai: null,
          show_score: false,
          waktu_selesai: '2026-12-07T08:00:00Z',
        },
        gen0.attemptId
      )
    ).toThrow();
  });

  it('#128-#137/#154-#159: content protection blocks OFFICIAL copy/print/F12 while keeping inputs, zoom, login paste, practice no-op, watermark & static config', async () => {
    const examRoot = document.createElement('div');
    const qBody = document.createElement('p');
    qBody.textContent = 'Soal ujian rahasia';
    const tokenInput = document.createElement('input');
    tokenInput.type = 'text';
    examRoot.appendChild(qBody);
    examRoot.appendChild(tokenInput);
    document.body.appendChild(examRoot);

    const signals: string[] = [];
    const printStates: boolean[] = [];
    const detachOfficial = attachOfficialExamProtection(examRoot, {
      enabled: true,
      onDeterrenceSignal: (s) => signals.push(s),
      onPrintStateChange: (p) => printStates.push(p),
    });

    const copyOnQuestion = new Event('copy', { bubbles: true, cancelable: true });
    qBody.dispatchEvent(copyOnQuestion);
    expect(copyOnQuestion.defaultPrevented).toBe(true);

    const copyInInput = new Event('copy', { bubbles: true, cancelable: true });
    tokenInput.dispatchEvent(copyInInput);
    expect(copyInInput.defaultPrevented).toBe(false);

    const zoomKey = new KeyboardEvent('keydown', { key: '=', ctrlKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(zoomKey);
    expect(zoomKey.defaultPrevented).toBe(false);

    const printKey = new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(printKey);
    expect(printKey.defaultPrevented).toBe(true);

    const f12Key = new KeyboardEvent('keydown', { key: 'F12', bubbles: true, cancelable: true });
    document.dispatchEvent(f12Key);
    expect(f12Key.defaultPrevented).toBe(true);

    window.dispatchEvent(new Event('beforeprint'));
    window.dispatchEvent(new Event('afterprint'));
    expect(printStates).toEqual([true, false]);
    expect(signals).toContain('COPY_BLOCKED');
    expect(signals).toContain('SHORTCUT_PRINT_BLOCKED');
    expect(signals).toContain('SHORTCUT_DEVTOOLS_BLOCKED');
    expect(signals).toContain('PRINT_BEFORE');
    detachOfficial();

    // Practice mode disabled must allow copy freely
    const detachPractice = attachOfficialExamProtection(examRoot, { enabled: false });
    const practiceCopy = new Event('copy', { bubbles: true, cancelable: true });
    qBody.dispatchEvent(practiceCopy);
    expect(practiceCopy.defaultPrevented).toBe(false);
    detachPractice();
    examRoot.remove();

    // Login non-input protection preserves paste & copy on credential inputs
    const loginRoot = document.createElement('main');
    const heading = document.createElement('h1');
    heading.textContent = 'Masuk ke KUSUMA ASSESSMENT';
    const userInput = document.createElement('input');
    loginRoot.appendChild(heading);
    loginRoot.appendChild(userInput);
    document.body.appendChild(loginRoot);

    const detachLogin = attachLoginNonInputProtection(loginRoot);
    const copyHeading = new Event('copy', { bubbles: true, cancelable: true });
    heading.dispatchEvent(copyHeading);
    expect(copyHeading.defaultPrevented).toBe(true);

    const pasteInput = new Event('paste', { bubbles: true, cancelable: true });
    userInput.dispatchEvent(pasteInput);
    expect(pasteInput.defaultPrevented).toBe(false);
    detachLogin();
    loginRoot.remove();

    // Watermark overlay renders pseudonymous code when enabled
    const { container, rerender } = render(
      <ExamWatermarkOverlay enabled={true} watermarkCode="MK-A1B2C3D4" sessionTag="Sesi 1" />
    );
    const layer = screen.getByTestId('exam-watermark-overlay');
    expect(layer).toHaveAttribute('aria-hidden', 'true');
    expect(layer.textContent).toContain('MK-A1B2C3D4');

    rerender(<ExamWatermarkOverlay enabled={false} watermarkCode="MK-A1B2C3D4" />);
    expect(container.firstChild).toBeNull();

    // Static web hardening checks: index.html notranslate, vite F20 full dist closure, _headers clean
    const html = fs.readFileSync(path.join(WEB_ROOT, 'index.html'), 'utf8');
    expect(html).toContain('translate="no"');
    expect(html).toContain('<meta name="google" content="notranslate"');

    const viteCfg = fs.readFileSync(path.join(WEB_ROOT, 'vite.config.ts'), 'utf8');
    expect(viteCfg).toContain('mlatigrade-rc11:');
    expect(viteCfg).toContain('rc11-${versionHash}');
    expect(viteCfg).toContain('collectFilesSorted');

    const headers = fs.readFileSync(path.join(WEB_ROOT, 'public/_headers'), 'utf8');
    expect(headers).not.toContain('fudiyc57.ap-southeast.insforge.app');

    // Wait briefly so any fireEvent async cleanup settles
    await act(async () => {
      await waitFor(() => expect(true).toBe(true));
    });
    expect(typeof fireEvent).toBe('function');
  });
});
