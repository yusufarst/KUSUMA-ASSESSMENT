import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { evaluateProctorOutboxBatch, makeExamSessionChannelName } from '@/lib/examOutbox';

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

describe('MAS V4 Phase 5A — Live Proctor Monitoring & Exam Control', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('enforces room-scoped outbox cursor monotonicity, dedup, and cross-room payload rejection', () => {
    const channel = makeExamSessionChannelName('SES-1', 'RNG-1');
    const seen = new Set<number>([5]);

    const res = evaluateProctorOutboxBatch({
      expectedChannel: channel,
      expectedSesiId: 'SES-1',
      expectedRuangId: 'RNG-1',
      currentCursorId: 5,
      seenEventIds: seen,
      events: [
        {
          id: 4,
          channel_name: channel,
          event_name: 'participant_attempt_changed',
          payload: { sesi_id: 'SES-1', ruang_id: 'RNG-1' },
          created_at: '2026-11-21T02:00:00Z',
        },
        {
          id: 5,
          channel_name: channel,
          event_name: 'participant_attempt_changed',
          payload: { sesi_id: 'SES-1', ruang_id: 'RNG-1' },
          created_at: '2026-11-21T02:00:01Z',
        },
        {
          id: 6,
          channel_name: makeExamSessionChannelName('SES-1', 'RNG-OTHER'),
          event_name: 'participant_attempt_changed',
          payload: { sesi_id: 'SES-1', ruang_id: 'RNG-OTHER' },
          created_at: '2026-11-21T02:00:02Z',
        },
        {
          id: 7,
          channel_name: channel,
          event_name: 'participant_attempt_changed',
          payload: { sesi_id: 'SES-1', ruang_id: 'RNG-OTHER' },
          created_at: '2026-11-21T02:00:03Z',
        },
        {
          id: 8,
          channel_name: channel,
          event_name: 'participant_violation_changed',
          payload: { sesi_id: 'SES-1', ruang_id: 'RNG-1' },
          created_at: '2026-11-21T02:00:05Z',
        },
      ],
    });

    expect(res.nextCursorId).toBe(8);
    expect(res.acceptedEventIds).toEqual([8]);
    expect(res.rejectedCount).toBe(4);
    expect(res.needsAuthoritativeRefresh).toBe(true);
  });

  it('loads authorized Official & Practice assignments, separates REENTRY/VIOLATION tokens, guards finished SELESAI reset, and blocks duplicate clicks', async () => {
    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-pgw-1',
        role: 'PENGAWAS',
        linkedEntityId: 'PGW-5A-01',
        displayName: 'Pengawas Ruang 1',
        kelas: null,
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-pgw-5a',
        emailMasked: true,
        isSyntheticPreview: false,
      })
    );

    const issuedTokens: Array<{ attemptId: string; purpose: string }> = [];
    let resetCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};

        if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-pgw-1',
              has_role: true,
              role: 'PENGAWAS',
              linked_entity_id: 'PGW-5A-01',
              display_name: 'Pengawas Ruang 1',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }

        if (url.includes('/records/proctor_session_assignments')) {
          return new Response(
            JSON.stringify([
              {
                id_penugasan: 'PGS-1',
                sesi_id: 'SES-5A',
                id_pengawas: 'PGW-5A-01',
                ruang_id: 'RNG-5A',
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }

        if (url.includes('/records/practice_proctor_assignments')) {
          return new Response(
            JSON.stringify([
              {
                id_penugasan: 'PPA-1',
                id_pengawas: 'PGW-5A-01',
                paket_id: 'PKT-PRAC-5A',
                kelas: 'XII/A',
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }

        if (url.includes('/records/exam_sessions')) {
          return new Response(
            JSON.stringify([
              {
                sesi_id: 'SES-5A',
                nama_sesi: 'Sesi Live 5A',
                tanggal: '2026-11-21',
                jam_mulai: '07:30',
                jam_selesai: '09:00',
                durasi_menit: 90,
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }

        if (url.includes('/records/rooms')) {
          return new Response(
            JSON.stringify([
              {
                ruang_id: 'RNG-5A',
                nama_ruang: 'Lab Komputer 5A',
                kapasitas: 36,
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }

        if (url.includes('/records/question_packages')) {
          return new Response(
            JSON.stringify([
              {
                paket_id: 'PKT-5A',
                nama_paket: 'Ujian Informatika 5A',
                mapel: 'Informatika',
                durasi_menit: 90,
                status: 'AKTIF',
              },
              {
                paket_id: 'PKT-PRAC-5A',
                nama_paket: 'Latihan Informatika 5A',
                mapel: 'Informatika',
                durasi_menit: 30,
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }

        if (url.includes('/records/exam_participants')) {
          return new Response(
            JSON.stringify([
              { peserta_id: 'PST-1', sesi_id: 'SES-5A', id_siswa: 'SIS-1', paket_id: 'PKT-5A', mapel: 'Informatika', ruang_id: 'RNG-5A', status: 'AKTIF', pilihan_status: 'AKTIF' },
              { peserta_id: 'PST-2', sesi_id: 'SES-5A', id_siswa: 'SIS-2', paket_id: 'PKT-5A', mapel: 'Informatika', ruang_id: 'RNG-5A', status: 'AKTIF', pilihan_status: 'AKTIF' },
              { peserta_id: 'PST-3', sesi_id: 'SES-5A', id_siswa: 'SIS-3', paket_id: 'PKT-5A', mapel: 'Informatika', ruang_id: 'RNG-5A', status: 'AKTIF', pilihan_status: 'AKTIF' },
              { peserta_id: 'PST-4', sesi_id: 'SES-5A', id_siswa: 'SIS-4', paket_id: 'PKT-5A', mapel: 'Informatika', ruang_id: 'RNG-5A', status: 'AKTIF', pilihan_status: 'AKTIF' },
            ]),
            { status: 200 }
          );
        }

        if (url.includes('/records/practice_package_assignments')) {
          return new Response(
            JSON.stringify([
              { id_penugasan: 'PKL-1', id_siswa: 'SIS-1', paket_id: 'PKT-PRAC-5A', status: 'AKTIF' },
            ]),
            { status: 200 }
          );
        }

        if (url.includes('/records/students')) {
          return new Response(
            JSON.stringify([
              { id_siswa: 'SIS-1', nis: '1001', nama: 'Siswa Reentry', kelas: 'XII/A', status: 'AKTIF' },
              { id_siswa: 'SIS-2', nis: '1002', nama: 'Siswa Terblokir Quota Habis', kelas: 'XII/A', status: 'AKTIF' },
              { id_siswa: 'SIS-3', nis: '1003', nama: 'Siswa Selesai Final', kelas: 'XII/A', status: 'AKTIF' },
              { id_siswa: 'SIS-4', nis: '1004', nama: 'Siswa Belum Mulai', kelas: 'XII/A', status: 'AKTIF' },
            ]),
            { status: 200 }
          );
        }

        if (url.includes('/records/exam_attempts')) {
          if (url.includes('mode=eq.PRACTICE')) {
            return new Response(
              JSON.stringify([
                {
                  id: 'att-prac-1',
                  attempt_code: 'PRAC:1',
                  mode: 'PRACTICE',
                  sesi_id: null,
                  paket_id: 'PKT-PRAC-5A',
                  id_siswa: 'SIS-1',
                  ruang_id: null,
                  status: 'SUBMITTED',
                  started_at: '2026-11-21T01:00:00Z',
                  submitted_at: '2026-11-21T01:20:00Z',
                  reset_count: 0,
                  updated_at: '2026-11-21T01:20:00Z',
                },
              ]),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify([
              { id: 'att-1', attempt_code: 'SES:1', mode: 'OFFICIAL', sesi_id: 'SES-5A', paket_id: 'PKT-5A', id_siswa: 'SIS-1', ruang_id: 'RNG-5A', status: 'IN_PROGRESS', started_at: '2026-11-21T01:00:00Z', reset_count: 0, updated_at: '2026-11-21T01:05:00Z' },
              { id: 'att-2', attempt_code: 'SES:2', mode: 'OFFICIAL', sesi_id: 'SES-5A', paket_id: 'PKT-5A', id_siswa: 'SIS-2', ruang_id: 'RNG-5A', status: 'IN_PROGRESS', started_at: '2026-11-21T01:01:00Z', reset_count: 0, updated_at: '2026-11-21T01:06:00Z' },
              { id: 'att-3', attempt_code: 'SES:3', mode: 'OFFICIAL', sesi_id: 'SES-5A', paket_id: 'PKT-5A', id_siswa: 'SIS-3', ruang_id: 'RNG-5A', status: 'SUBMITTED', started_at: '2026-11-21T01:02:00Z', submitted_at: '2026-11-21T01:40:00Z', reset_count: 0, updated_at: '2026-11-21T01:40:00Z' },
            ]),
            { status: 200 }
          );
        }

        if (url.includes('/records/violation_states')) {
          return new Response(
            JSON.stringify([
              { attempt_id: 'att-1', violation_count: 0, violation_tokens_used: 0, reentry_tokens_used: 0, is_blocked: true, is_stopped: false, pending_reason: 'REENTRY_REQUIRED', last_heartbeat_at: '2026-11-21T01:04:00Z', updated_at: '2026-11-21T01:05:00Z' },
              { attempt_id: 'att-2', violation_count: 3, violation_tokens_used: 3, reentry_tokens_used: 0, is_blocked: true, is_stopped: false, pending_reason: 'VIOLATION_TOKEN_REQUIRED', last_heartbeat_at: '2026-11-21T01:05:30Z', updated_at: '2026-11-21T01:06:00Z' },
              { attempt_id: 'att-3', violation_count: 1, violation_tokens_used: 1, reentry_tokens_used: 0, is_blocked: false, is_stopped: false, pending_reason: null, last_heartbeat_at: '2026-11-21T01:40:00Z', updated_at: '2026-11-21T01:40:00Z' },
            ]),
            { status: 200 }
          );
        }

        if (url.includes('/records/violation_logs')) {
          return new Response(
            JSON.stringify([
              {
                id_pelanggaran: 'PLG-1',
                attempt_id: 'att-prac-1',
                sesi_id: null,
                paket_id: 'PKT-PRAC-5A',
                id_siswa: 'SIS-1',
                jenis: 'TAB_SWITCH_HIDDEN',
                tingkat: 'PRACTICE_WARNING',
                keterangan: 'Peringatan fokus mode latihan mandiri',
                tindakan: 'PERINGATAN_SAJA',
                created_at: '2026-11-21T01:10:00Z',
              },
            ]),
            { status: 200 }
          );
        }

        if (url.includes('/records/exam_results')) {
          return new Response(
            JSON.stringify([
              {
                id_hasil: 'HSL-1',
                attempt_id: url.includes('mode=eq.PRACTICE') ? 'att-prac-1' : 'att-3',
                mode: url.includes('mode=eq.PRACTICE') ? 'PRACTICE' : 'OFFICIAL',
                sesi_id: url.includes('mode=eq.PRACTICE') ? null : 'SES-5A',
                paket_id: url.includes('mode=eq.PRACTICE') ? 'PKT-PRAC-5A' : 'PKT-5A',
                id_siswa: url.includes('mode=eq.PRACTICE') ? 'SIS-1' : 'SIS-3',
                jumlah_benar: 4,
                jumlah_salah: 1,
                tidak_dijawab: 0,
                nilai: 80,
                status: 'SELESAI',
              },
            ]),
            { status: 200 }
          );
        }

        // SL6 F01: staff issuance now returns ONE single-use authorization (6-digit code + QR credential).
        if (url.endsWith('/rpc/rpc_sl6_issue_exam_unlock')) {
          issuedTokens.push({ attemptId: body.p_attempt_id, purpose: body.p_purpose });
          await new Promise((r) => setTimeout(r, 40));
          return new Response(
            JSON.stringify({
              attempt_id: body.p_attempt_id,
              purpose: body.p_purpose,
              token_code: '654321',
              qr_payload: 'MGU1.654321.0123456789ABCDEF0123456789ABCDEF',
              ttl_seconds: 90,
              replaced_previous: false,
              credential: 'TOKEN_AND_QR_SINGLE_USE',
              expires_at: '2026-11-21T02:06:30Z',
              violation_tokens_used: 0,
              reentry_tokens_used: 0,
              server_now: '2026-11-21T02:05:00Z',
            }),
            { status: 200 }
          );
        }

        if (url.endsWith('/rpc/rpc_reset_participant_attempt')) {
          resetCalls += 1;
          return new Response(
            JSON.stringify({
              reset: true,
              attempt_id: body.p_attempt_id,
              reset_count: 1,
              answer_reset_at: '2026-11-21T02:06:00Z',
              answers_cleared: 2,
              server_now: '2026-11-21T02:06:00Z',
            }),
            { status: 200 }
          );
        }

        if (url.endsWith('/rpc/rpc_fetch_realtime_events')) {
          return new Response(
            JSON.stringify({ events: [], server_now: '2026-11-21T02:05:00Z' }),
            { status: 200 }
          );
        }

        return new Response(JSON.stringify([]), { status: 200 });
      })
    );

    renderAppAt('/pengawas');

    await waitFor(() => {
      expect(screen.getByText('Siswa Reentry')).toBeInTheDocument();
      expect(screen.getByText('Siswa Terblokir Quota Habis')).toBeInTheDocument();
      expect(screen.getByText('Siswa Selesai Final')).toBeInTheDocument();
      expect(screen.getByText('Siswa Belum Mulai')).toBeInTheDocument();
    });

    // Never render misleading ONLINE/OFFLINE indicators in live mode
    expect(screen.queryByText(/^Online$/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Offline$/i)).not.toBeInTheDocument();

    // Triage count excludes non-blocked & submitted participants (=2 needing attention)
    expect(screen.getByRole('heading', { name: /Butuh Bantuan Pengawas Segera \(2\)/i })).toBeInTheDocument();

    // 3/3 quota exhausted renders badge instead of unblock button
    expect(screen.getByText('Kuota Blokir Habis (3/3)')).toBeInTheDocument();

    // Completed SELESAI exam cannot be reset by Proctor
    expect(screen.getByText(/Selesai \(Reset hanya Admin\)/i)).toBeInTheDocument();

    // Authorized progress shown on completed exam result (4+1 = 5/5 terjawab)
    expect(screen.getByText(/5\/5 terjawab/i)).toBeInTheDocument();

    // Duplicate click guard: double click Beri Kode Masuk Lagi rapidly -> single RPC call & jumbo code modal
    const reentryBtn = screen.getByRole('button', { name: /Beri Kode Masuk Lagi/i });
    fireEvent.click(reentryBtn);
    fireEvent.click(reentryBtn);

    // SL6 ACX-GATE-01: issuing a token first asks for an explicit confirmation naming the action and the student;
    // nothing is sent before the user confirms, and the double click still produces exactly one dialog/RPC.
    const confirmDialog = await screen.findByRole('dialog');
    expect(confirmDialog.textContent).toContain('Terbitkan kode masuk ulang peserta');
    expect(issuedTokens).toEqual([]);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Ya, terbitkan kode' }));

    await waitFor(() => {
      expect(screen.getByText('654321')).toBeInTheDocument();
    });
    expect(screen.getByRole('img', { name: 'QR Code buka kunci ujian sekali pakai' })).toBeInTheDocument();
    expect(issuedTokens).toEqual([{ attemptId: 'att-1', purpose: 'REENTRY' }]);
    fireEvent.click(screen.getByRole('button', { name: /Selesai & Tutup/i }));

    // Confirm Reset triggers rpc_reset_participant_attempt cleanly on att-1 via ActionMenu
    fireEvent.click(screen.getByRole('button', { name: 'Tindakan untuk Siswa Reentry' }));
    fireEvent.click(await screen.findByRole('button', { name: /Ulangi dari Awal \(Reset\)/i }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Ya, Reset Peserta' })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Ya, Reset Peserta' }));
    await waitFor(() => {
      expect(resetCalls).toBe(1);
    });

    // Switch to Live Practice Monitoring tab -> shows live PRACTICE roster, score 80.00, and 1 warning
    fireEvent.click(screen.getByRole('tab', { name: /Pantau Latihan Mandiri/i }));
    await waitFor(() => {
      expect(screen.getByText(/Nilai: 80\.00/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Catatan \(1\)/i })).toBeInTheDocument();
    });
  });

  it('denies non-proctor roles from /pengawas cleanly with AccessDeniedPage', async () => {
    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-stu-only',
        role: 'SISWA',
        linkedEntityId: 'SIS-ONLY',
        displayName: 'Siswa Biasa',
        kelas: 'XII/A',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-stu-only',
        emailMasked: true,
        isSyntheticPreview: false,
      })
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            user_id: 'uid-stu-only',
            has_role: true,
            role: 'SISWA',
            linked_entity_id: 'SIS-ONLY',
            display_name: 'Siswa Biasa',
            must_change_password: false,
            credential_state: 'ACTIVE',
          }),
          { status: 200 }
        )
      )
    );

    renderAppAt('/pengawas');
    await waitFor(() => {
      expect(screen.getByText(/Halaman Ini Khusus untuk Peran Lain/i)).toBeInTheDocument();
    });
  });
});
