import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '@/features/auth/AuthContext';
import { LiveAnnouncerProvider } from '@/components/patterns/LiveAnnouncer';
import { I18nProvider } from '@/i18n/I18nContext';
import { ThemeProvider } from '@/lib/theme';
import { RepresentativeExamPage } from '@/pages/student/RepresentativeExamPage';
import { AppProviders, AppRoutes } from '@/App';
import { validateSaveAnswerBatchEnvelope } from '@/lib/answerAckContract';
import {
  acknowledgeBatchSaved,
  buildRpcAnswerPayload,
  putLocalAnswerEdit,
  reconcileServerAndLocalAnswers,
  resetInMemoryExamStorageForTest,
  saveAttemptMeta,
} from '@/lib/examStorage';
import {
  computeRemainingSeconds,
  resetServerClockForTest,
  updateServerClockAnchor,
} from '@/lib/serverClock';

function renderAppAt(route: string) {
  window.history.pushState({}, '', route);
  return render(
    <AppProviders>
      <MemoryRouter initialEntries={[route]}>
        <AppRoutes />
      </MemoryRouter>
    </AppProviders>
  );
}

describe('MAS V4 Phase 4A — Real Student Exam Engine, Persistence & Timer', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    resetInMemoryExamStorageForTest();
    resetServerClockForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('maintains monotonic revisions in examStorage, blocks stale server ACKs, and invalidates cache on Proctor reset', async () => {
    const attemptId = '00000000-0000-4000-8000-000000000001';
    const r1 = await putLocalAnswerEdit({
      attemptId,
      idSoal: 'Q1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'A' },
      isDoubt: false,
      answerResetAt: null,
    });
    expect(r1.revision).toBe(1);
    expect(r1.syncState).toBe('LOCAL_SAVED');

    // Simulate rapid second edit BEFORE revision 1 batch response returns
    const r2 = await putLocalAnswerEdit({
      attemptId,
      idSoal: 'Q1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'C' },
      isDoubt: true,
      answerResetAt: null,
    });
    expect(r2.revision).toBe(2);
    expect(r2.isDoubt).toBe(true);

    // Delayed ACK arrives for revision 1: must NOT mark revision 2 as SERVER_CONFIRMED
    const envRev1 = validateSaveAnswerBatchEnvelope(
      {
        saved: true,
        upserted_count: 1,
        idempotent_replays: 0,
        stale_rejected: 0,
        item_acks: [{ id_soal: 'Q1', revision: 1, status: 'ACCEPTED', server_revision: 1 }],
        accepted_items: [{ id_soal: 'Q1', revision: 1 }],
        replayed_items: [],
        stale_items: [],
        op_id: 'op-rev1',
        replayed_op: false,
        writer_lease_epoch: 0,
        reset_count: 0,
        answer_reset_at: null,
        server_now: '2026-11-20T01:01:00.000Z',
      },
      {
        attemptId,
        mode: 'OFFICIAL',
        sentItems: [{ id_soal: 'Q1', revision: 1 }],
        expectedOperationId: 'op-rev1',
        expectedResetCount: 0,
        expectedAnswerResetAt: null,
        expectedWriterLeaseEpoch: 0,
      }
    );
    const afterStaleAck = await acknowledgeBatchSaved(attemptId, [{ idSoal: 'Q1', sentRevision: 1 }], {
      expectedAnswerResetAt: null,
      expectedResetCount: 0,
      expectedWriterLeaseEpoch: 0,
      expectedOperationId: 'op-rev1',
      validatedEnvelope: envRev1,
    });
    expect(afterStaleAck.Q1.answer).toEqual({ type: 'PG', value: 'C' });
    expect(afterStaleAck.Q1.revision).toBe(2);
    expect(afterStaleAck.Q1.serverConfirmedRevision).toBe(1);
    expect(afterStaleAck.Q1.syncState).toBe('LOCAL_SAVED');

    // Acknowledge revision 2 -> now transitions honestly to SERVER_CONFIRMED
    const envRev2 = validateSaveAnswerBatchEnvelope(
      {
        saved: true,
        upserted_count: 1,
        idempotent_replays: 0,
        stale_rejected: 0,
        item_acks: [{ id_soal: 'Q1', revision: 2, status: 'ACCEPTED', server_revision: 2 }],
        accepted_items: [{ id_soal: 'Q1', revision: 2 }],
        replayed_items: [],
        stale_items: [],
        op_id: 'op-rev2',
        replayed_op: false,
        writer_lease_epoch: 0,
        reset_count: 0,
        answer_reset_at: null,
        server_now: '2026-11-20T01:02:00.000Z',
      },
      {
        attemptId,
        mode: 'OFFICIAL',
        sentItems: [{ id_soal: 'Q1', revision: 2 }],
        expectedOperationId: 'op-rev2',
        expectedResetCount: 0,
        expectedAnswerResetAt: null,
        expectedWriterLeaseEpoch: 0,
      }
    );
    const afterRev2Ack = await acknowledgeBatchSaved(attemptId, [{ idSoal: 'Q1', sentRevision: 2 }], {
      expectedAnswerResetAt: null,
      expectedResetCount: 0,
      expectedWriterLeaseEpoch: 0,
      expectedOperationId: 'op-rev2',
      validatedEnvelope: envRev2,
    });
    expect(afterRev2Ack.Q1.serverConfirmedRevision).toBe(2);
    expect(afterRev2Ack.Q1.syncState).toBe('SERVER_CONFIRMED');

    // Simulate Proctor clean reset (reset_count incremented & answer_reset_at updated)
    await saveAttemptMeta({
      attemptId,
      idSiswa: 'SIS-SYN-1',
      mode: 'OFFICIAL',
      sesiId: 'SES-1',
      paketId: 'PKT-1',
      mapel: 'Informatika',
      namaPaket: 'Paket 1',
      ruangId: 'RNG-1',
      continuityNonce: 'nonce-1',
      answerResetAt: null,
      resetCount: 0,
      startedAt: '2026-11-20T01:00:00Z',
      deadlineAt: '2026-11-20T02:00:00Z',
      updatedAtMs: Date.now(),
    });

    const reconciledAfterReset = await reconcileServerAndLocalAnswers({
      attemptId,
      questions: [{ id_soal: 'Q1', jenis_soal: 'PG' }],
      serverSavedAnswers: [],
      serverAnswerResetAt: '2026-11-20T01:15:00Z',
      serverResetCount: 1,
    });
    expect(reconciledAfterReset.resetDetected).toBe(true);
    expect(reconciledAfterReset.recordsBySoal.Q1.revision).toBe(0);
    expect(reconciledAfterReset.recordsBySoal.Q1.answer).toEqual({ type: 'PG', value: '' });
  });

  it('keeps server-authoritative countdown immune to local Date.now() rollback manipulation', () => {
    const perfSpy = vi.spyOn(performance, 'now').mockReturnValue(1000);
    updateServerClockAnchor('2026-11-20T08:00:00.000Z');
    const deadlineIso = '2026-11-20T08:10:00.000Z';

    // Simulate 15 seconds monotonic elapsed time even if OS Date.now is rolled back by 2 hours
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-20T06:00:00.000Z'));
    perfSpy.mockReturnValue(16_000);

    expect(computeRemainingSeconds(deadlineIso)).toBe(585);
  });

  it('executes live Student login -> re-entry token redemption -> autosave/offline honesty -> BS/PG/PGK -> submit without leaked scores', async () => {
    const user = userEvent.setup();
    const attemptId = '11111111-1111-4111-8111-111111111111';
    let networkOfflineSim = false;
    let isBlockedServer = true;
    const savedPayloads: Array<{ answers: unknown[] }> = [];

    const futureDeadline = new Date(Date.now() + 45 * 60_000).toISOString();
    const serverNow = new Date().toISOString();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};

        if (url.endsWith('/api/auth/public-config')) {
          return new Response(JSON.stringify({ disableSignup: true, passwordMinLength: 8, requireNumber: true }), {
            status: 200,
          });
        }

        if (url.endsWith('/functions/auth-resolve-login')) {
          return new Response(
            JSON.stringify({
              authenticated: true,
              accessToken: 'jwt-live-student',
              user: { id: 'uid-syn-1', email_masked: true },
              masProfile: {
                role: 'SISWA',
                linked_entity_id: 'SYN-SIS-01',
                display_name: 'Siswa Uji Phase 4A',
                kelas: 'XII/A',
                credential_state: 'ACTIVE',
                must_change_password: false,
              },
            }),
            { status: 200 }
          );
        }

        if (url.includes('/api/database/records/exam_participants')) {
          return new Response(
            JSON.stringify([
              {
                peserta_id: 'PST-SYN-1',
                sesi_id: 'SES-SYN-1',
                paket_id: 'PKT-SYN-1',
                mapel: 'Informatika Uji',
                ruang_id: 'RNG-SYN-1',
                status: 'AKTIF',
                pilihan_status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }

        if (url.includes('/api/database/records/rooms')) {
          return new Response(JSON.stringify([{ ruang_id: 'RNG-SYN-1', nama_ruang: 'Lab Uji 1', status: 'AKTIF' }]), {
            status: 200,
          });
        }

        if (url.includes('/api/database/records/practice_package_assignments')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }

        if (url.includes('/api/database/records/question_packages')) {
          return new Response(
            JSON.stringify([
              {
                paket_id: 'PKT-SYN-1',
                nama_paket: 'Ujian Informatika Integrasi',
                mapel: 'Informatika Uji',
                deskripsi: 'Paket uji',
                durasi_menit: 45,
                mode_default: 'OFFICIAL',
                show_score_after_submit: false,
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }

        if (url.includes('/api/database/records/exam_attempts')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }

        if (url.includes('/api/database/records/violation_states')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }

        if (url.includes('/api/database/records/exam_results')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }

        if (url.endsWith('/rpc/rpc_resolve_student_session_token')) {
          return new Response(
            JSON.stringify({
              authorized: true,
              period_id: 'ASAS-2026-GANJIL',
              peserta_id: 'PST-SYN-1',
              sesi_id: 'SES-SYN-1',
              kode_sesi: 'SES-SYN-1',
              nama_sesi: 'Sesi Integrasi',
              tanggal: '2026-11-26',
              jam_mulai: '07:30',
              jam_selesai: '09:00',
              durasi_menit: 45,
              show_score_after_submit: false,
              paket_id: 'PKT-SYN-1',
              nama_paket: 'Ujian Informatika Integrasi',
              mapel: 'Informatika Uji',
              ruang_id: 'RNG-SYN-1',
              ruang_nama: 'Lab Uji 1',
              physical_room_id: 'PR-01',
              ruang_fisik_nama: 'RUANG 1',
              attempt_id: attemptId,
              attempt_status: 'IN_PROGRESS',
              started_at: serverNow,
              deadline_at: futureDeadline,
              is_blocked: true,
              is_stopped: false,
              pending_reason: 'REENTRY_REQUIRED',
              violation_count: 0,
              violation_tokens_used: 0,
              reentry_tokens_used: 0,
              can_start_now: true,
              timing_phase: 'OPEN',
              seconds_until_start: 0,
              has_overlapping_active_attempt: false,
              overlapping_sesi_id: null,
              checkin_opens_at: serverNow,
              official_start_at: serverNow,
              official_end_at: futureDeadline,
              server_now: serverNow,
            }),
            { status: 200 }
          );
        }

        if (url.endsWith('/rpc/rpc_start_official_exam')) {
          return new Response(
            JSON.stringify({
              allowed: false,
              reentry_required: true,
              is_blocked: true,
              pending_reason: 'REENTRY_REQUIRED',
              attempt_id: attemptId,
              sesi_id: 'SES-SYN-1',
              paket_id: 'PKT-SYN-1',
              mapel: 'Informatika Uji',
              ruang_id: 'RNG-SYN-1',
              durasi_menit: 45,
              started_at: serverNow,
              deadline_at: futureDeadline,
              violation_count: 0,
              violation_tokens_used: 0,
              server_now: serverNow,
            }),
            { status: 200 }
          );
        }

        if (url.endsWith('/rpc/rpc_redeem_proctor_token')) {
          expect(body.p_token_code).toBe('654321');
          isBlockedServer = false;
          return new Response(
            JSON.stringify({
              redeemed: true,
              purpose: 'REENTRY',
              attempt_id: attemptId,
              continuity_nonce: 'nonce-reentry-ok',
              violation_count: 0,
              violation_tokens_used: 0,
              reentry_tokens_used: 1,
              server_now: serverNow,
            }),
            { status: 200 }
          );
        }

        if (url.endsWith('/rpc/rpc_get_attempt_state')) {
          return new Response(
            JSON.stringify({
              attempt_id: attemptId,
              attempt_code: 'SES-SYN-1:PKT-SYN-1:SYN-SIS-01',
              mode: 'OFFICIAL',
              sesi_id: 'SES-SYN-1',
              paket_id: 'PKT-SYN-1',
              id_siswa: 'SYN-SIS-01',
              ruang_id: 'RNG-SYN-1',
              status: 'IN_PROGRESS',
              first_login_at: serverNow,
              started_at: serverNow,
              deadline_at: futureDeadline,
              submitted_at: null,
              reset_count: 0,
              answer_reset_at: null,
              server_now: serverNow,
              violation_state: {
                violation_count: 0,
                violation_tokens_used: 0,
                reentry_tokens_used: 1,
                has_active_token: false,
                token_purpose: null,
                token_expires_at: null,
                pending_grace_until: null,
                pending_reason: null,
                is_blocked: isBlockedServer,
                is_stopped: false,
                last_heartbeat_at: serverNow,
                last_violation_reason: null,
              },
            }),
            { status: 200 }
          );
        }

        if (url.endsWith('/rpc/rpc_get_attempt_questions')) {
          return new Response(
            JSON.stringify({
              attempt_id: attemptId,
              mode: 'OFFICIAL',
              paket_id: 'PKT-SYN-1',
              started_at: serverNow,
              deadline_at: futureDeadline,
              answer_reset_at: null,
              reset_count: 0,
              server_now: serverNow,
              questions: [
                {
                  id: 'q-uuid-1',
                  id_soal: 'SOAL-1',
                  jenis_soal: 'PG',
                  pertanyaan_html: '<p>Pertanyaan PG Live</p>',
                  opsi_a: 'Pilihan Benar Live',
                  opsi_b: 'Pilihan Lain',
                  opsi_c: '',
                  opsi_d: '',
                  opsi_e: '',
                  poin: 10,
                },
                {
                  id: 'q-uuid-2',
                  id_soal: 'SOAL-2',
                  jenis_soal: 'BS',
                  pertanyaan_html: '<p>Pertanyaan BS Live</p>',
                  opsi_a: 'Pernyataan Satu',
                  opsi_b: 'Pernyataan Dua',
                  opsi_c: '',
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

        if (url.endsWith('/rpc/rpc_save_answer_batch')) {
          if (networkOfflineSim) {
            return Promise.reject(new TypeError('Failed to fetch'));
          }
          const items = (body.p_answers as Array<{ id_soal: string; revision: number }>) ?? [];
          savedPayloads.push({ answers: body.p_answers });
          return new Response(
            JSON.stringify({
              saved: true,
              upserted_count: items.length,
              idempotent_replays: 0,
              stale_rejected: 0,
              highest_revision: items.reduce((mx, x) => Math.max(mx, x.revision), 0),
              item_acks: items.map((x) => ({ id_soal: x.id_soal, revision: x.revision, status: 'ACCEPTED', server_revision: x.revision })),
              accepted_items: items.map((x) => ({ id_soal: x.id_soal, revision: x.revision })),
              replayed_items: [],
              stale_items: [],
              op_id: String(body.p_operation_id ?? 'op-4a-1'),
              replayed_op: false,
              writer_lease_epoch: typeof body.p_writer_lease_epoch === 'number' ? body.p_writer_lease_epoch : 0,
              reset_count: typeof body.p_expected_reset_count === 'number' ? body.p_expected_reset_count : 0,
              answer_reset_at: (body.p_expected_answer_reset_at as string | null | undefined) ?? null,
              server_now: serverNow,
            }),
            { status: 200 }
          );
        }

        if (url.endsWith('/rpc/rpc_submit_exam_attempt')) {
          return new Response(
            JSON.stringify({
              submitted: true,
              duplicate: false,
              attempt_id: attemptId,
              id_hasil: 'HSL-SYN-4A-1',
              status: 'SELESAI',
              jumlah_benar: 1,
              jumlah_salah: 0,
              tidak_dijawab: 1,
              show_score: false,
              nilai: null,
              server_now: serverNow,
            }),
            { status: 200 }
          );
        }

        return new Response(JSON.stringify({}), { status: 200 });
      })
    );

    renderAppAt('/login');

    expect(screen.queryByRole('textbox', { name: /Kode Masuk Ujian/i })).not.toBeInTheDocument();
    await user.type(screen.getByLabelText(/NIS atau Nama Pengguna Siswa/i), '009901');
    await user.type(screen.getByLabelText(/Kata Sandi \/ PIN/i), 'Sandiku123');
    await user.click(screen.getByRole('button', { name: /^Masuk$/i }));

    await user.click(await screen.findByRole('button', { name: /Masukkan Token Ujian/i }));
    await user.type(await screen.findByLabelText(/Kode Masuk Ujian/i), 'SES2026');
    await user.click(screen.getByRole('button', { name: /Verifikasi Kode Sesi/i }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Ringkasan Peserta & Jadwal Ujian/i })).toBeInTheDocument();
    });

    await user.click(screen.getByLabelText(/Nama, NIS, kelas, dan mata pelajaran saya benar/i));
    await user.click(screen.getAllByRole('button', { name: /Mulai \/ Lanjutkan Ujian Resmi/i })[0]);

    // Must reveal live Re-entry code screen (REENTRY_REQUIRED)
    await waitFor(() => {
      expect(screen.getByText(/Diperlukan Kode Masuk Lagi/i)).toBeInTheDocument();
    });

    await user.type(screen.getByLabelText(/Kode Masuk Lagi \(6 Angka\)/i), '654321');
    await user.click(screen.getByRole('button', { name: /Buka & Lanjutkan Ujian/i }));

    // Exam loads question 1
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Soal Nomor 1 dari 2/i })).toBeInTheDocument();
    });

    // Simulate offline failure while answering Q1: MUST NOT claim server-confirmed
    networkOfflineSim = true;
    await user.click(screen.getByLabelText(/Pilihan Benar Live/i));
    await waitFor(
      () => {
        expect(screen.getByText(/Menunggu Internet — Jawaban Aman Tersimpan di Perangkat/i)).toBeInTheDocument();
      },
      { timeout: 3000 }
    );
    expect(screen.queryByText(/✓ Jawaban Tersimpan di Server/i)).not.toBeInTheDocument();

    // Restore network and trigger manual/online flush -> MUST transition to server-confirmed
    networkOfflineSim = false;
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });

    await waitFor(
      () => {
        expect(screen.getByText(/✓ Jawaban Tersimpan di Server/i)).toBeInTheDocument();
      },
      { timeout: 3000 }
    );
    expect(savedPayloads.length).toBeGreaterThanOrEqual(1);

    // Next -> Question 2 BS matrix & submit -> verify show_score=false hides numeric grade
    await user.click(screen.getAllByRole('button', { name: /Berikutnya/i })[0]);
    expect(screen.getByRole('heading', { name: /Soal Nomor 2 dari 2/i })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: /Tinjau & Kumpulkan/i })[0]);
    await user.click(screen.getByRole('checkbox', { name: /Identitas saya benar/i }));
    await user.click(screen.getByRole('button', { name: /Ya, Kumpulkan Sekarang/i }));

    await waitFor(() => {
      expect(screen.getByText(/Nilai Ujian Tidak Ditampilkan Langsung/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/Nilai Akhir Anda/i)).not.toBeInTheDocument();

    // Sanity check buildRpcAnswerPayload
    const payloadBuilt = buildRpcAnswerPayload(
      {
        Q1: {
          key: 'k1',
          attemptId: 'a1',
          idSoal: 'Q1',
          jenisSoal: 'PG',
          answer: { type: 'PG', value: 'A' },
          legacyAnswer: 'A',
          isDoubt: false,
          revision: 1,
          serverConfirmedRevision: 1,
          syncState: 'SERVER_CONFIRMED',
          updatedAtMs: 1,
          answerResetAt: null,
        },
      },
      'FINAL_SUBMIT',
      false
    );
    expect(payloadBuilt).toHaveLength(1);
    expect(payloadBuilt[0].source).toBe('FINAL_SUBMIT');
  });

  it('enforces initial arming delay, 25s grace release, and 4th-violation auto-submit merging latest local edits', async () => {
    const user = userEvent.setup();
    const attemptId = '22222222-2222-4222-8222-222222222222';
    const serverNowMs = Date.now();
    const serverNow = new Date(serverNowMs).toISOString();
    const futureDeadline = new Date(serverNowMs + 30 * 60_000).toISOString();

    let reportPendingCalls = 0;
    let releaseCalls = 0;
    let finalizeCalls = 0;
    let capturedFinalAnswers: Array<{ id_soal: string; legacy_answer: string }> = [];

    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-syn-2',
        role: 'SISWA',
        linkedEntityId: 'SYN-SIS-02',
        displayName: 'Siswa Anti Curang',
        kelas: 'XII/B',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-live-guard',
        emailMasked: true,
        isSyntheticPreview: false,
        activeAttemptSelection: {
          mode: 'OFFICIAL',
          sesiId: 'SES-GUARD',
          paketId: 'PKT-GUARD',
          attemptId,
          namaPaket: 'Paket Guard',
          mapel: 'Informatika',
        },
      })
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};

        if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-syn-2',
              has_role: true,
              role: 'SISWA',
              linked_entity_id: 'SYN-SIS-02',
              display_name: 'Siswa Anti Curang',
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
              attempt_code: 'SES-GUARD:PKT-GUARD:SYN-SIS-02',
              mode: 'OFFICIAL',
              sesi_id: 'SES-GUARD',
              paket_id: 'PKT-GUARD',
              id_siswa: 'SYN-SIS-02',
              ruang_id: 'RNG-1',
              status: 'IN_PROGRESS',
              first_login_at: serverNow,
              started_at: serverNow,
              deadline_at: futureDeadline,
              submitted_at: null,
              reset_count: 0,
              answer_reset_at: null,
              server_now: serverNow,
              violation_state: {
                violation_count: 3,
                violation_tokens_used: 3,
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

        if (url.endsWith('/rpc/rpc_get_attempt_questions')) {
          return new Response(
            JSON.stringify({
              attempt_id: attemptId,
              mode: 'OFFICIAL',
              paket_id: 'PKT-GUARD',
              started_at: serverNow,
              deadline_at: futureDeadline,
              answer_reset_at: null,
              reset_count: 0,
              server_now: serverNow,
              questions: [
                {
                  id: 'qg-1',
                  id_soal: 'QG-1',
                  jenis_soal: 'PG',
                  pertanyaan_html: '<p>Soal Uji Guard</p>',
                  opsi_a: 'Jawaban A',
                  opsi_b: 'Jawaban B',
                  opsi_c: '',
                  opsi_d: '',
                  opsi_e: '',
                  poin: 100,
                },
              ],
              saved_answers: [],
            }),
            { status: 200 }
          );
        }

        if (url.endsWith('/rpc/rpc_save_answer_batch')) {
          const items = (body.p_answers as Array<{ id_soal: string; revision: number }>) ?? [];
          return new Response(
            JSON.stringify({
              saved: true,
              upserted_count: items.length,
              idempotent_replays: 0,
              stale_rejected: 0,
              highest_revision: items.reduce((mx, x) => Math.max(mx, x.revision), 0),
              item_acks: items.map((x) => ({ id_soal: x.id_soal, revision: x.revision, status: 'ACCEPTED', server_revision: x.revision })),
              accepted_items: items.map((x) => ({ id_soal: x.id_soal, revision: x.revision })),
              replayed_items: [],
              stale_items: [],
              op_id: String(body.p_operation_id ?? 'op-4a-2'),
              replayed_op: false,
              writer_lease_epoch: typeof body.p_writer_lease_epoch === 'number' ? body.p_writer_lease_epoch : 0,
              reset_count: typeof body.p_expected_reset_count === 'number' ? body.p_expected_reset_count : 0,
              answer_reset_at: (body.p_expected_answer_reset_at as string | null | undefined) ?? null,
              server_now: serverNow,
            }),
            { status: 200 }
          );
        }

        if (url.endsWith('/rpc/rpc_report_violation_pending')) {
          reportPendingCalls += 1;
          const graceIso =
            reportPendingCalls === 1
              ? new Date(Date.now() + 25_000).toISOString()
              : new Date(Date.now() + 450).toISOString();
          return new Response(
            JSON.stringify({
              pending: true,
              mode: 'OFFICIAL',
              pending_grace_until: graceIso,
              violation_count: 3,
              is_blocked: false,
              server_now: new Date().toISOString(),
            }),
            { status: 200 }
          );
        }

        if (url.endsWith('/rpc/rpc_release_violation_grace')) {
          releaseCalls += 1;
          return new Response(
            JSON.stringify({ released: true, expired: false, violation_count: 3, server_now: new Date().toISOString() }),
            { status: 200 }
          );
        }

        if (url.endsWith('/rpc/rpc_finalize_violation_grace')) {
          finalizeCalls += 1;
          capturedFinalAnswers = body.p_final_answers ?? [];
          return new Response(
            JSON.stringify({
              action: 'AUTO_SUBMITTED_STOPPED',
              merged_answers: capturedFinalAnswers.length,
              violation_count: 4,
              is_blocked: true,
              is_stopped: true,
              result: {
                submitted: true,
                duplicate: false,
                attempt_id: attemptId,
                id_hasil: 'HSL-V4-STOP',
                status: 'DIBERHENTIKAN',
                jumlah_benar: 1,
                jumlah_salah: 0,
                tidak_dijawab: 0,
                show_score: false,
                nilai: null,
              },
              server_now: new Date().toISOString(),
            }),
            { status: 200 }
          );
        }

        return new Response(JSON.stringify({}), { status: 200 });
      })
    );

    render(
      <ThemeProvider>
        <I18nProvider>
          <LiveAnnouncerProvider>
            <AuthProvider>
              <MemoryRouter initialEntries={['/siswa/ujian']}>
                <RepresentativeExamPage armingDelayMs={60} />
              </MemoryRouter>
            </AuthProvider>
          </LiveAnnouncerProvider>
        </I18nProvider>
      </ThemeProvider>
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Soal Nomor 1 dari 1/i })).toBeInTheDocument();
    });

    // Trigger blur BEFORE 60ms arming delay completes -> must NOT report violation
    fireEvent.blur(window);
    expect(reportPendingCalls).toBe(0);

    // Choose answer 'B' locally, wait for arming delay (>60ms)
    await user.click(screen.getByLabelText(/Jawaban B/i));
    await new Promise((r) => setTimeout(r, 90));

    // Blur after arming -> opens 25s grace modal; recover via "Kembali ke Layar Ujian Sekarang"
    await act(async () => {
      fireEvent.blur(window);
    });
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Peringatan Fokus Layar Ujian/i })).toBeInTheDocument();
    });
    expect(reportPendingCalls).toBe(1);

    await user.click(screen.getByRole('button', { name: /Kembali ke Layar Ujian Sekarang/i }));
    await waitFor(() => {
      expect(releaseCalls).toBe(1);
      expect(screen.queryByRole('heading', { name: /Peringatan Fokus Layar Ujian/i })).not.toBeInTheDocument();
    });

    // Wait >1500ms dedup cooldown then trigger second violation whose grace expires -> 4th-strike auto-submit!
    await new Promise((r) => setTimeout(r, 1550));
    await act(async () => {
      fireEvent.blur(window);
    });

    await waitFor(
      () => {
        expect(screen.getByText(/Ujian dihentikan dan jawaban dikumpulkan/i)).toBeInTheDocument();
      },
      { timeout: 3000 }
    );
    expect(finalizeCalls).toBe(1);
    expect(capturedFinalAnswers.some((a) => a.id_soal === 'QG-1' && a.legacy_answer === 'B')).toBe(true);
  });
});
