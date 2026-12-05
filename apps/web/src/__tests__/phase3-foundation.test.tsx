import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { SpecialContentRenderer } from '@/components/exam/SpecialContentRenderer';
import { I18nProvider } from '@/i18n/I18nContext';
import { LiveAnnouncerProvider } from '@/components/patterns/LiveAnnouncer';
import { ThemeProvider } from '@/lib/theme';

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

async function assertZeroAxeViolations(container: HTMLElement) {
  const results = await axe.run(container, {
    rules: {
      'color-contrast': { enabled: false },
    },
  });
  expect(results.violations).toEqual([]);
}

function seedSession(overrides: Record<string, unknown>) {
  window.sessionStorage.setItem(
    'mas-v4-auth-session-v1',
    JSON.stringify({
      mode: 'INSFORGE_LIVE',
      userId: 'uid-test-1',
      role: 'SISWA',
      linkedEntityId: 'SIS-001',
      displayName: 'Siswa Resmi',
      kelas: 'XII IPA 1',
      mustChangePassword: false,
      credentialState: 'ACTIVE',
      accessToken: 'jwt-valid-test',
      emailMasked: true,
      isSyntheticPreview: false,
      ...overrides,
    })
  );
}

function stubAuthAndEmptyRecords(role: 'SISWA' | 'PENGAWAS' | 'ADMIN', linkedEntityId: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/public-config')) {
        return new Response(
          JSON.stringify({ disableSignup: true, passwordMinLength: 8, requireNumber: true }),
          { status: 200 }
        );
      }
      if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
        return new Response(
          JSON.stringify({
            user_id: 'uid-test-1',
            has_role: true,
            role,
            linked_entity_id: linkedEntityId,
            display_name: `Pengguna ${role}`,
            must_change_password: false,
            credential_state: 'ACTIVE',
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    })
  );
}

describe('MAS V4 Production Foundation — Sanitized UI, Strict Live Auth & Accessibility', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders official login screen with zero preview/demo/mock shortcuts and zero axe violations', async () => {
    stubAuthAndEmptyRecords('SISWA', 'SIS-001');
    const user = userEvent.setup();
    const { container } = renderAppAt('/login');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Masuk ke KUSUMA ASSESSMENT/i })).toBeInTheDocument();
    });

    expect(screen.queryByText(/Pratinjau/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Contoh Lokal/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Sintetis/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Demo/i)).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /Staf Sekolah/i }));
    expect(screen.queryByPlaceholderText(/ADM-STAGING-01/i)).not.toBeInTheDocument();

    await assertZeroAxeViolations(container);
  });

  it('redirects unauthenticated users and rejects non-live synthetic/tokenless sessions across all protected routes', async () => {
    stubAuthAndEmptyRecords('SISWA', 'SIS-001');

    for (const route of [
      '/siswa',
      '/siswa/persiapan',
      '/siswa/ujian',
      '/pengawas',
      '/admin/persiapan',
      '/admin/materi',
      '/admin/pelaksanaan',
      '/admin/hasil',
      '/ubah-sandi-awal',
    ]) {
      window.sessionStorage.clear();
      const { unmount } = renderAppAt(route);
      await waitFor(() => {
        expect(screen.getByRole('heading', { name: /Masuk ke KUSUMA ASSESSMENT/i })).toBeInTheDocument();
      });
      unmount();
    }

    // Removed legacy preview path never renders exam content
    window.sessionStorage.clear();
    const { unmount: unmountLegacyRoute } = renderAppAt('/siswa/ujian-contoh');
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: /Halaman Ini Khusus untuk Peran Lain/i })
      ).toBeInTheDocument();
    });
    expect(screen.queryByText(/Pratinjau Sintetis Lokal/i)).not.toBeInTheDocument();
    unmountLegacyRoute();

    // Synthetic session or missing accessToken must never unlock any portal
    seedSession({ mode: 'SYNTHETIC_PREVIEW', accessToken: null, role: 'ADMIN' });
    const { unmount: unmountSynth } = renderAppAt('/admin/persiapan');
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Masuk ke KUSUMA ASSESSMENT/i })).toBeInTheDocument();
    });
    unmountSynth();
  });

  it('enforces cross-role AccessDeniedPage for PENGAWAS on Admin routes and SISWA on Proctor routes', async () => {
    stubAuthAndEmptyRecords('PENGAWAS', 'PGW-01');
    seedSession({ role: 'PENGAWAS', linkedEntityId: 'PGW-01' });

    const { container, unmount } = renderAppAt('/admin/persiapan');
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: /Halaman Ini Khusus untuk Peran Lain/i })
      ).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: /Kembali ke Beranda Peran Saya/i })).toBeInTheDocument();
    await assertZeroAxeViolations(container);
    unmount();

    window.sessionStorage.clear();
    stubAuthAndEmptyRecords('SISWA', 'SIS-001');
    seedSession({ role: 'SISWA', linkedEntityId: 'SIS-001' });
    const { container: c2 } = renderAppAt('/pengawas');
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: /Halaman Ini Khusus untuk Peran Lain/i })
      ).toBeInTheDocument();
    });
    await assertZeroAxeViolations(c2);
  });

  it('renders SpecialContentRenderer diagram lightbox and sanitized script controls without preview wording', async () => {
    const user = userEvent.setup();
    render(
      <ThemeProvider>
        <I18nProvider>
          <LiveAnnouncerProvider>
            <SpecialContentRenderer
              script="latin"
              fontSize="standard"
              question={{
                id: 'Q-LATEX-1',
                id_soal: 'Q-LATEX-1',
                urutan: 1,
                jenis_soal: 'PG',
                pertanyaan_html: '<p>Perhatikan grafik fungsi berikut.</p>',
                opsi_a: 'A',
                opsi_b: 'B',
                opsi_c: 'C',
                opsi_d: 'D',
                opsi_e: '',
                poin: 1,
                hasDiagramMedia: true,
                diagramCaption: 'Grafik fungsi kuadrat',
              }}
            />
          </LiveAnnouncerProvider>
        </I18nProvider>
      </ThemeProvider>
    );

    await user.click(screen.getByRole('button', { name: /Perbesar Diagram/i }));
    expect(screen.getByText('Tampilan Perbesar Diagram Soal')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tutup Diagram' })).toBeInTheDocument();
    expect(screen.queryByText(/Pratinjau/i)).not.toBeInTheDocument();
  });

  it('renders responsive Admin sidebar navigation and sanitized Room Registry without synthetic or legacy labels', async () => {
    stubAuthAndEmptyRecords('ADMIN', 'ADM-01');
    seedSession({ role: 'ADMIN', linkedEntityId: 'ADM-01', displayName: 'Administrator Sekolah' });

    const { container } = renderAppAt('/admin/ruang');

    await waitFor(() => {
      expect(screen.getByText('Daftar Ruang Ujian Sekolah')).toBeInTheDocument();
    });

    expect(screen.getByRole('link', { name: /^Beranda$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Data Pengguna/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Akademik & Soal/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Persiapan Ujian/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Pelaksanaan/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Hasil & Laporan/i })).toBeInTheDocument();

    const fullText = container.textContent ?? '';
    expect(fullText).not.toMatch(/Pratinjau|Sintetis|Contoh Lokal|#arng|V3\.12|InsForge|503/i);

    fireEvent.click(screen.getByRole('button', { name: /Akademik & Soal/i }));
    fireEvent.click(screen.getByRole('link', { name: /^Bank Soal$/i }));
    await waitFor(() => {
      expect(container.textContent ?? '').not.toMatch(/Pratinjau|Fail-Closed|503|bucket|exam-media|InsForge/i);
    });

    await assertZeroAxeViolations(container);
  });

  it('requests fullscreen synchronously on Mulai Ujian when supported and enters exam cleanly', async () => {
    const attemptId = '00000000-0000-4000-8000-000000000099';
    const serverNow = new Date().toISOString();
    const futureDeadline = new Date(Date.now() + 3_600_000).toISOString();
    const origFsEnabled = Object.getOwnPropertyDescriptor(document, 'fullscreenEnabled');
    const origReqFs = Object.getOwnPropertyDescriptor(document.documentElement, 'requestFullscreen');

    const callOrder: string[] = [];
    const reqFsMock = vi.fn(() => {
      callOrder.push('requestFullscreen');
      return Promise.resolve();
    });

    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: true });
    Object.defineProperty(document.documentElement, 'requestFullscreen', {
      configurable: true,
      value: reqFsMock,
    });

    try {
      seedSession({
        role: 'SISWA',
        linkedEntityId: 'SIS-FS-1',
        displayName: 'Siswa Layar Penuh',
        pendingSessionToken: 'TOKEN26',
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
            return new Response(
              JSON.stringify({
                user_id: 'uid-test-1',
                has_role: true,
                role: 'SISWA',
                linked_entity_id: 'SIS-FS-1',
                display_name: 'Siswa Layar Penuh',
                must_change_password: false,
                credential_state: 'ACTIVE',
              }),
              { status: 200 }
            );
          }
          if (url.endsWith('/rpc/rpc_resolve_student_session_token')) {
            return new Response(
              JSON.stringify({
                authorized: true,
                period_id: 'ASAS-2026-GANJIL',
                peserta_id: 'PST-FS-1',
                sesi_id: 'SES-FS-1',
                kode_sesi: 'SES-FS-1',
                nama_sesi: 'Sesi FS 1',
                tanggal: '2026-11-26',
                jam_mulai: '07:30:00',
                jam_selesai: '09:00:00',
                durasi_menit: 60,
                show_score_after_submit: false,
                paket_id: 'PKT-FS-1',
                nama_paket: 'Paket Ujian',
                mapel: 'Informatika',
                ruang_id: 'RNG-FS-1',
                ruang_nama: 'Lab 1',
                physical_room_id: 'PR-01',
                ruang_fisik_nama: 'RUANG 1',
                attempt_id: null,
                attempt_status: 'NOT_STARTED',
                started_at: null,
                deadline_at: null,
                is_blocked: false,
                is_stopped: false,
                pending_reason: null,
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
          if (url.includes('/api/database/records/exam_participants')) {
            return new Response(
              JSON.stringify([
                {
                  peserta_id: 'PST-FS-1',
                  sesi_id: 'SES-FS-1',
                  paket_id: 'PKT-FS-1',
                  mapel: 'Informatika',
                  ruang_id: 'RNG-FS-1',
                  status: 'AKTIF',
                  pilihan_status: 'AKTIF',
                },
              ]),
              { status: 200 }
            );
          }
          if (url.includes('/api/database/records/rooms')) {
            return new Response(
              JSON.stringify([{ ruang_id: 'RNG-FS-1', nama_ruang: 'Lab 1', status: 'AKTIF' }]),
              { status: 200 }
            );
          }
          if (url.includes('/api/database/records/question_packages')) {
            return new Response(
              JSON.stringify([
                {
                  paket_id: 'PKT-FS-1',
                  nama_paket: 'Paket Ujian',
                  mapel: 'Informatika',
                  durasi_menit: 60,
                  mode_default: 'OFFICIAL',
                  show_score_after_submit: false,
                  status: 'AKTIF',
                },
              ]),
              { status: 200 }
            );
          }
          if (url.endsWith('/rpc/rpc_start_official_exam')) {
            callOrder.push('rpc_start_official_exam');
            return new Response(
              JSON.stringify({
                allowed: true,
                attempt_id: attemptId,
                continuity_nonce: 'nonce-fs-1',
                sesi_id: 'SES-FS-1',
                paket_id: 'PKT-FS-1',
                mapel: 'Informatika',
                ruang_id: 'RNG-FS-1',
                durasi_menit: 60,
                started_at: serverNow,
                deadline_at: futureDeadline,
                server_now: serverNow,
              }),
              { status: 200 }
            );
          }
          if (url.endsWith('/rpc/rpc_get_attempt_state')) {
            return new Response(
              JSON.stringify({
                attempt_id: attemptId,
                mode: 'OFFICIAL',
                sesi_id: 'SES-FS-1',
                paket_id: 'PKT-FS-1',
                id_siswa: 'SIS-FS-1',
                ruang_id: 'RNG-FS-1',
                status: 'IN_PROGRESS',
                started_at: serverNow,
                deadline_at: futureDeadline,
                reset_count: 0,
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
          if (url.endsWith('/rpc/rpc_get_attempt_questions')) {
            return new Response(
              JSON.stringify({
                attempt_id: attemptId,
                mode: 'OFFICIAL',
                paket_id: 'PKT-FS-1',
                started_at: serverNow,
                deadline_at: futureDeadline,
                answer_reset_at: null,
                reset_count: 0,
                server_now: serverNow,
                questions: [
                  {
                    id: 'q-fs-1',
                    id_soal: 'SOAL-FS-1',
                    jenis_soal: 'PG',
                    pertanyaan_html: '<p>Soal uji layar penuh</p>',
                    opsi_a: 'Pilihan A',
                    opsi_b: 'Pilihan B',
                    opsi_c: '',
                    opsi_d: '',
                    opsi_e: '',
                    poin: 1,
                  },
                ],
                saved_answers: [],
              }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify([]), { status: 200 });
        })
      );

      const user = userEvent.setup();
      renderAppAt('/siswa/persiapan');

      await waitFor(() => {
        expect(screen.getByText('Ringkasan Peserta & Jadwal Ujian')).toBeInTheDocument();
      });

      await user.click(screen.getByLabelText(/Nama, NIS, kelas, dan mata pelajaran saya benar/i));
      await user.click(screen.getByRole('button', { name: /Mulai \/ Lanjutkan Ujian Resmi/i }));

      await waitFor(() => {
        expect(screen.getByRole('heading', { name: /Soal Nomor 1 dari 1/i })).toBeInTheDocument();
      });

      expect(reqFsMock).toHaveBeenCalledTimes(1);
      expect(callOrder[0]).toBe('requestFullscreen');
    } finally {
      if (origFsEnabled) Object.defineProperty(document, 'fullscreenEnabled', origFsEnabled);
      else delete (document as { fullscreenEnabled?: boolean }).fullscreenEnabled;
      if (origReqFs) Object.defineProperty(document.documentElement, 'requestFullscreen', origReqFs);
      else delete (document.documentElement as { requestFullscreen?: unknown }).requestFullscreen;
    }
  });

  it('degrades gracefully when fullscreen is unsupported (iOS Safari fallback) and reveals optional PWA install only on prompt', async () => {
    const attemptId = '00000000-0000-4000-8000-000000000098';
    const serverNow = new Date().toISOString();
    const futureDeadline = new Date(Date.now() + 3_600_000).toISOString();
    const origFsEnabled = Object.getOwnPropertyDescriptor(document, 'fullscreenEnabled');
    const origReqFs = Object.getOwnPropertyDescriptor(document.documentElement, 'requestFullscreen');

    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: false });
    Object.defineProperty(document.documentElement, 'requestFullscreen', {
      configurable: true,
      value: undefined,
    });

    try {
      seedSession({
        role: 'SISWA',
        linkedEntityId: 'SIS-IOS-1',
        displayName: 'Siswa Safari iOS',
        pendingSessionToken: 'TOKEN26',
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
            return new Response(
              JSON.stringify({
                user_id: 'uid-test-1',
                has_role: true,
                role: 'SISWA',
                linked_entity_id: 'SIS-IOS-1',
                display_name: 'Siswa Safari iOS',
                must_change_password: false,
                credential_state: 'ACTIVE',
              }),
              { status: 200 }
            );
          }
          if (url.endsWith('/rpc/rpc_resolve_student_session_token')) {
            return new Response(
              JSON.stringify({
                authorized: true,
                period_id: 'ASAS-2026-GANJIL',
                peserta_id: 'PST-IOS-1',
                sesi_id: 'SES-IOS-1',
                kode_sesi: 'SES-IOS-1',
                nama_sesi: 'Sesi iOS 1',
                tanggal: '2026-11-26',
                jam_mulai: '07:30:00',
                jam_selesai: '09:00:00',
                durasi_menit: 60,
                show_score_after_submit: false,
                paket_id: 'PKT-IOS-1',
                nama_paket: 'Biologi',
                mapel: 'Biologi',
                ruang_id: 'RNG-IOS-1',
                ruang_nama: 'Ruang 2',
                physical_room_id: 'PR-02',
                ruang_fisik_nama: 'RUANG 2',
                attempt_id: null,
                attempt_status: 'NOT_STARTED',
                started_at: null,
                deadline_at: null,
                is_blocked: false,
                is_stopped: false,
                pending_reason: null,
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
          if (url.includes('/api/database/records/exam_participants')) {
            return new Response(
              JSON.stringify([
                {
                  peserta_id: 'PST-IOS-1',
                  sesi_id: 'SES-IOS-1',
                  paket_id: 'PKT-IOS-1',
                  mapel: 'Biologi',
                  ruang_id: 'RNG-IOS-1',
                  status: 'AKTIF',
                  pilihan_status: 'AKTIF',
                },
              ]),
              { status: 200 }
            );
          }
          if (url.includes('/api/database/records/rooms')) {
            return new Response(
              JSON.stringify([{ ruang_id: 'RNG-IOS-1', nama_ruang: 'Ruang 2', status: 'AKTIF' }]),
              { status: 200 }
            );
          }
          if (url.includes('/api/database/records/question_packages')) {
            return new Response(
              JSON.stringify([
                {
                  paket_id: 'PKT-IOS-1',
                  nama_paket: 'Biologi',
                  mapel: 'Biologi',
                  durasi_menit: 60,
                  mode_default: 'OFFICIAL',
                  show_score_after_submit: false,
                  status: 'AKTIF',
                },
              ]),
              { status: 200 }
            );
          }
          if (url.endsWith('/rpc/rpc_start_official_exam')) {
            return new Response(
              JSON.stringify({
                allowed: true,
                attempt_id: attemptId,
                continuity_nonce: 'nonce-ios-1',
                sesi_id: 'SES-IOS-1',
                paket_id: 'PKT-IOS-1',
                mapel: 'Biologi',
                ruang_id: 'RNG-IOS-1',
                durasi_menit: 60,
                started_at: serverNow,
                deadline_at: futureDeadline,
                server_now: serverNow,
              }),
              { status: 200 }
            );
          }
          if (url.endsWith('/rpc/rpc_get_attempt_state')) {
            return new Response(
              JSON.stringify({
                attempt_id: attemptId,
                mode: 'OFFICIAL',
                sesi_id: 'SES-IOS-1',
                paket_id: 'PKT-IOS-1',
                id_siswa: 'SIS-IOS-1',
                ruang_id: 'RNG-IOS-1',
                status: 'IN_PROGRESS',
                started_at: serverNow,
                deadline_at: futureDeadline,
                reset_count: 0,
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
          if (url.endsWith('/rpc/rpc_get_attempt_questions')) {
            return new Response(
              JSON.stringify({
                attempt_id: attemptId,
                mode: 'OFFICIAL',
                paket_id: 'PKT-IOS-1',
                started_at: serverNow,
                deadline_at: futureDeadline,
                answer_reset_at: null,
                reset_count: 0,
                server_now: serverNow,
                questions: [
                  {
                    id: 'q-ios-1',
                    id_soal: 'SOAL-IOS-1',
                    jenis_soal: 'PG',
                    pertanyaan_html: '<p>Soal mode aman iOS Safari</p>',
                    opsi_a: 'Benar',
                    opsi_b: 'Salah',
                    opsi_c: '',
                    opsi_d: '',
                    opsi_e: '',
                    poin: 1,
                  },
                ],
                saved_answers: [],
              }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify([]), { status: 200 });
        })
      );

      const user = userEvent.setup();
      renderAppAt('/siswa/persiapan');

      await waitFor(() => {
        expect(screen.getByText('Ringkasan Peserta & Jadwal Ujian')).toBeInTheDocument();
      });

      // Install button must remain hidden until beforeinstallprompt fires
      expect(screen.queryByRole('button', { name: /Pasang Aplikasi/i })).not.toBeInTheDocument();

      const promptSpy = vi.fn().mockResolvedValue(undefined);
      const installEvt = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
        prompt: promptSpy,
        userChoice: Promise.resolve({ outcome: 'accepted', platform: 'web' }),
      });
      fireEvent(window, installEvt);

      const installBtn = await screen.findByRole('button', { name: /Pasang Aplikasi/i });
      expect(installBtn).toBeVisible();
      await user.click(installBtn);

      expect(promptSpy).toHaveBeenCalledTimes(1);
      await waitFor(() => {
        expect(screen.getByText(/Aplikasi KUSUMA ASSESSMENT berhasil dipasang ke perangkat/i)).toBeInTheDocument();
      });

      await user.click(screen.getByLabelText(/Nama, NIS, kelas, dan mata pelajaran saya benar/i));
      await user.click(screen.getByRole('button', { name: /Mulai \/ Lanjutkan Ujian Resmi/i }));

      await waitFor(() => {
        expect(screen.getByRole('heading', { name: /Soal Nomor 1 dari 1/i })).toBeInTheDocument();
      });
      expect(screen.queryByRole('button', { name: /Layar Penuh/i })).not.toBeInTheDocument();
    } finally {
      if (origFsEnabled) Object.defineProperty(document, 'fullscreenEnabled', origFsEnabled);
      else delete (document as { fullscreenEnabled?: boolean }).fullscreenEnabled;
      if (origReqFs) Object.defineProperty(document.documentElement, 'requestFullscreen', origReqFs);
      else delete (document.documentElement as { requestFullscreen?: unknown }).requestFullscreen;
    }
  });
});
