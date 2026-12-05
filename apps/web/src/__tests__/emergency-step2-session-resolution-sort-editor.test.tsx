import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { AdminParticipantsPanel } from '@/components/admin/AdminParticipantsPanel';
import { fetchAdminStudentParticipationSummary } from '@/lib/adminApi';
import {
  compareClassesCanonically,
  compareGroupRoomsNumerically,
  comparePhysicalRoomsNumerically,
  compareSessionsChronologically,
  compareStudentsCanonically,
} from '@/lib/canonicalSort';
import {
  clearAllMediaCache,
  ExamMediaError,
  fetchAuthorizedExamMediaBlob,
  getExamMediaCacheStats,
  rememberMediaObjectUrl,
} from '@/lib/examMedia';
import { resetServerClockForTest } from '@/lib/serverClock';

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

describe('MAS V4 Emergency Step 2 — Authoritative Session Resolution, Canonical Sorting, Media Cache & Participant Editor', () => {
  beforeEach(async () => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    resetServerClockForTest();
    await clearAllMediaCache();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await clearAllMediaCache();
  });

  it('enforces deterministic canonical sorting for sessions, physical rooms, placement groups, classes, and students', () => {
    const sessions = [
      { sesi_id: 'Sesi10-ASAS26', kode_sesi: 'Sesi10', tanggal: '2026-12-01', jam_mulai: '09:30' },
      { sesi_id: 'Sesi2-ASAS26', kode_sesi: 'Sesi2', tanggal: '2026-11-26', jam_mulai: '09:30' },
      { sesi_id: 'Sesi1-ASAS26', kode_sesi: 'Sesi1', tanggal: '2026-11-26', jam_mulai: '07:30' },
      { sesi_id: 'Sesi3-ASAS26', kode_sesi: 'Sesi3', tanggal: '2026-11-27', jam_mulai: '07:30' },
    ];
    expect(sessions.sort(compareSessionsChronologically).map((s) => s.sesi_id)).toEqual([
      'Sesi1-ASAS26',
      'Sesi2-ASAS26',
      'Sesi3-ASAS26',
      'Sesi10-ASAS26',
    ]);

    const physicalRooms = [
      { physical_room_id: 'PR-10', room_number: 10, nama_ruang_fisik: 'RUANG 10' },
      { physical_room_id: 'PR-2', room_number: 2, nama_ruang_fisik: 'RUANG 2' },
      { physical_room_id: 'PR-1', room_number: 1, nama_ruang_fisik: 'RUANG 1' },
      { physical_room_id: 'PR-12', room_number: 12, nama_ruang_fisik: 'RUANG 12' },
    ];
    expect(physicalRooms.sort(comparePhysicalRoomsNumerically).map((r) => r.nama_ruang_fisik)).toEqual([
      'RUANG 1',
      'RUANG 2',
      'RUANG 10',
      'RUANG 12',
    ]);

    const groups = [
      { ruang_id: 'R19', nama_ruang: 'RUANG 10A', room_number: 10, group_slot: 'A' },
      { ruang_id: 'R2', nama_ruang: 'RUANG 1B', room_number: 1, group_slot: 'B' },
      { ruang_id: 'R1', nama_ruang: 'RUANG 1A', room_number: 1, group_slot: 'A' },
      { ruang_id: 'R24', nama_ruang: 'RUANG 12B', room_number: 12, group_slot: 'B' },
    ];
    expect(groups.sort(compareGroupRoomsNumerically).map((g) => g.ruang_id)).toEqual([
      'R1',
      'R2',
      'R19',
      'R24',
    ]);

    const classes = ['XII/B', 'XI/A', 'X/D', 'X/A', 'XII/A', 'XI/D'];
    expect(classes.sort(compareClassesCanonically)).toEqual([
      'X/A',
      'X/D',
      'XI/A',
      'XI/D',
      'XII/A',
      'XII/B',
    ]);

    const students = [
      { kelas: 'XII/B', nama: 'Tegar', nis: '3500', id_siswa: '2026-XII-28' },
      { kelas: 'X/A', nama: 'Budi', nis: '3871', id_siswa: '2026-X-02' },
      { kelas: 'X/A', nama: 'Abhi', nis: '3870', id_siswa: '2026-X-01' },
      { kelas: 'XI/A', nama: 'Citra', nis: '3601', id_siswa: '2026-XI-01' },
    ];
    expect(students.sort(compareStudentsCanonically).map((s) => s.nama)).toEqual([
      'Abhi',
      'Budi',
      'Citra',
      'Tegar',
    ]);
  });

  it('resolves student login token authoritatively via server RPC even with shuffled participant rows, honors CHECKIN_WAIT without starting attempts, and rejects invalid tokens cleanly', async () => {
    const user = userEvent.setup();
    let startRpcCalls = 0;
    let resolveMode: 'CHECKIN_WAIT' | 'REJECT_PRE_CHECKIN' = 'REJECT_PRE_CHECKIN';

    const futureStartIso = new Date(Date.now() + 7 * 60_000).toISOString();
    const futureEndIso = new Date(Date.now() + 97 * 60_000).toISOString();
    const checkinOpenIso = new Date(Date.now() - 8 * 60_000).toISOString();
    const nowIso = new Date().toISOString();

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

        if (url.endsWith('/functions/auth-resolve-login')) {
          return new Response(
            JSON.stringify({
              authenticated: true,
              accessToken: 'jwt-abhi-step2',
              user: { id: 'uid-abhi', email_masked: true },
              masProfile: {
                role: 'SISWA',
                linked_entity_id: '2026-X-01',
                display_name: 'ABHI YUNARTO',
                kelas: 'X/A',
                credential_state: 'ACTIVE',
                must_change_password: false,
              },
            }),
            { status: 200 }
          );
        }

        if (url.includes('/rpc/rpc_resolve_student_session_token')) {
          if (resolveMode === 'REJECT_PRE_CHECKIN') {
            return new Response(
              JSON.stringify({
                code: '42501',
                message: 'Check-in ujian belum dibuka (mulai 15 menit sebelum jadwal sesi: 07:15 WIB).',
              }),
              { status: 403 }
            );
          }

          return new Response(
            JSON.stringify({
              authorized: true,
              period_id: 'ASAS-2026-GANJIL',
              peserta_id: 'PST-ASAS26-Sesi1-001',
              sesi_id: 'Sesi1-ASAS26',
              kode_sesi: 'Sesi1',
              nama_sesi: 'Hari 1 · Sesi 1 (07:30–09:00 WIB)',
              tanggal: '2026-11-26',
              jam_mulai: '07:30:00',
              jam_selesai: '09:00:00',
              durasi_menit: 90,
              show_score_after_submit: false,
              paket_id: 'IND-10',
              nama_paket: 'ASAS Ganjil 2026 - BAHASA INDONESIA (X)',
              mapel: 'BAHASA INDONESIA',
              ruang_id: 'R1',
              ruang_nama: 'RUANG 1A',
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
              can_start_now: false,
              timing_phase: 'CHECKIN_WAIT',
              seconds_until_start: 420,
              has_overlapping_active_attempt: false,
              overlapping_sesi_id: null,
              checkin_opens_at: checkinOpenIso,
              official_start_at: futureStartIso,
              official_end_at: futureEndIso,
              server_now: nowIso,
            }),
            { status: 200 }
          );
        }

        if (url.includes('/rpc/rpc_start_official_exam')) {
          startRpcCalls += 1;
          return new Response(JSON.stringify({ code: '42501', message: 'Ujian belum dimulai' }), {
            status: 403,
          });
        }

        // Intentionally return heap-shuffled rows (Sesi3 ING-10 FIRST!) to prove [0] is never blindly picked
        if (url.includes('/api/database/records/exam_participants')) {
          return new Response(
            JSON.stringify([
              {
                peserta_id: 'PST-ASAS26-Sesi3-001',
                sesi_id: 'Sesi3-ASAS26',
                paket_id: 'ING-10',
                mapel: 'BAHASA INGGRIS',
                ruang_id: 'R1',
                status: 'AKTIF',
                pilihan_status: 'AKTIF',
              },
              {
                peserta_id: 'PST-ASAS26-Sesi1-001',
                sesi_id: 'Sesi1-ASAS26',
                paket_id: 'IND-10',
                mapel: 'BAHASA INDONESIA',
                ruang_id: 'R1',
                status: 'AKTIF',
                pilihan_status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }

        return new Response(JSON.stringify([]), { status: 200 });
      })
    );

    renderAppAt('/login');

    const identInput = await screen.findByLabelText(/NIS atau Nama Pengguna/i);
    const passInput = screen.getByLabelText(/Kata Sandi/i, { selector: 'input' });
    // Decoupled login: student enters account credentials cleanly without Kode Masuk Ujian
    expect(screen.queryByLabelText(/Kode Masuk Ujian/i)).not.toBeInTheDocument();

    await user.type(identInput, '3870');
    await user.type(passInput, 'PasswordValid123');
    await user.click(screen.getByRole('button', { name: /^Masuk$/i }));

    // Student lands on /siswa then opens /siswa/persiapan to verify Kode Masuk Ujian
    const enterTokenBtn = await screen.findByRole('button', { name: /Masukkan Token Ujian/i });
    await user.click(enterTokenBtn);

    const tokenInput = await screen.findByLabelText(/Kode Masuk Ujian/i);
    await user.type(tokenInput, 'TOK-S1-TEST');
    await user.click(screen.getByRole('button', { name: /Verifikasi Kode Sesi/i }));

    // 1. Pre-check-in token MUST stay signed in on /siswa/persiapan, show error, and NOT start any exam attempt
    await waitFor(() => {
      expect(screen.getByText(/Check-in ujian belum dibuka/i)).toBeInTheDocument();
    });
    expect(window.sessionStorage.getItem('mas-v4-auth-session-v1')).not.toBeNull();
    expect(startRpcCalls).toBe(0);

    // 2. Now inside 15-min check-in window: resolves Sesi1 / IND-10 (NOT Sesi3 / ING-10!)
    resolveMode = 'CHECKIN_WAIT';
    await user.click(screen.getByRole('button', { name: /Verifikasi Kode Sesi/i }));

    await waitFor(() => {
      expect(screen.getByText(/ASAS Ganjil 2026 - BAHASA INDONESIA \(X\)/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/ING-10/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Persiapan Check-In Berhasil — Menunggu Jam Mulai Resmi/i)).toBeInTheDocument();

    const startBtn = screen.getByRole('button', { name: /Menunggu Dibuka/i });
    expect(startBtn).toBeDisabled();
    expect(startRpcCalls).toBe(0);
  });

  it('sorts Keterkaitan Ujian chronologically even when PostgREST returns heap-shuffled exam_participants', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/database/records/exam_periods')) {
          return new Response(
            JSON.stringify([{ period_id: 'ASAS-2026-GANJIL', is_current: true, status: 'AKTIF' }]),
            { status: 200 }
          );
        }
        if (url.includes('/api/database/records/exam_participants')) {
          return new Response(
            JSON.stringify([
              {
                peserta_id: 'P-10',
                sesi_id: 'Sesi10-ASAS26',
                paket_id: 'MTK-10',
                mapel: 'MATEMATIKA',
                ruang_id: 'R1',
                status: 'AKTIF',
                period_id: 'ASAS-2026-GANJIL',
              },
              {
                peserta_id: 'P-3',
                sesi_id: 'Sesi3-ASAS26',
                paket_id: 'ING-10',
                mapel: 'BAHASA INGGRIS',
                ruang_id: 'R1',
                status: 'AKTIF',
                period_id: 'ASAS-2026-GANJIL',
              },
              {
                peserta_id: 'P-1',
                sesi_id: 'Sesi1-ASAS26',
                paket_id: 'IND-10',
                mapel: 'BAHASA INDONESIA',
                ruang_id: 'R1',
                status: 'AKTIF',
                period_id: 'ASAS-2026-GANJIL',
              },
              {
                peserta_id: 'P-2',
                sesi_id: 'Sesi2-ASAS26',
                paket_id: 'SEJ-10',
                mapel: 'SEJARAH',
                ruang_id: 'R1',
                status: 'AKTIF',
                period_id: 'ASAS-2026-GANJIL',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/api/database/records/exam_sessions')) {
          return new Response(
            JSON.stringify([
              {
                sesi_id: 'Sesi10-ASAS26',
                kode_sesi: 'Sesi10',
                nama_sesi: 'Sesi 10',
                tanggal: '2026-12-01',
                jam_mulai: '09:30:00',
                jam_selesai: '11:00:00',
                period_id: 'ASAS-2026-GANJIL',
              },
              {
                sesi_id: 'Sesi2-ASAS26',
                kode_sesi: 'Sesi2',
                nama_sesi: 'Sesi 2',
                tanggal: '2026-11-26',
                jam_mulai: '09:30:00',
                jam_selesai: '11:00:00',
                period_id: 'ASAS-2026-GANJIL',
              },
              {
                sesi_id: 'Sesi1-ASAS26',
                kode_sesi: 'Sesi1',
                nama_sesi: 'Sesi 1',
                tanggal: '2026-11-26',
                jam_mulai: '07:30:00',
                jam_selesai: '09:00:00',
                period_id: 'ASAS-2026-GANJIL',
              },
              {
                sesi_id: 'Sesi3-ASAS26',
                kode_sesi: 'Sesi3',
                nama_sesi: 'Sesi 3',
                tanggal: '2026-11-27',
                jam_mulai: '07:30:00',
                jam_selesai: '09:00:00',
                period_id: 'ASAS-2026-GANJIL',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/api/database/records/rooms')) {
          return new Response(
            JSON.stringify([
              { ruang_id: 'R1', nama_ruang: 'RUANG 1A', nama_ruang_fisik: 'RUANG 1' },
            ]),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      })
    );

    const summary = await fetchAdminStudentParticipationSummary('jwt-admin', '2026-X-01');
    expect(summary.officialCount).toBe(4);
    expect(summary.sessionsSummary.map((line) => line.split(' ')[0])).toEqual([
      'Sesi1-ASAS26',
      'Sesi2-ASAS26',
      'Sesi3-ASAS26',
      'Sesi10-ASAS26',
    ]);
  });

  it('uses fetch cache:no-store, keeps account-scoped cache hits without duplicate fetches, blocks unauthorized user reuse, and revokes URLs on clearAllMediaCache', async () => {
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    ]);
    const key =
      'packages/IND-10/SOAL-001/11111111-1111-4111-8111-111111111111-diagram-mobile.png';
    const seenInits: Array<{ cache?: RequestCache; auth?: string }> = [];

    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    const createObjSpy = vi.fn(() => 'blob:mock-media-1');
    const revokeObjSpy = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjSpy });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeObjSpy });

    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          const headers = init?.headers as Record<string, string> | undefined;
          seenInits.push({ cache: init?.cache, auth: headers?.Authorization });
          if (headers?.Authorization === 'Bearer tok-user-a') {
            return new Response(pngBytes, {
              status: 200,
              headers: {
                'Content-Type': 'image/png',
                'Cache-Control': 'private, no-store, no-cache, must-revalidate',
                Vary: 'Authorization',
              },
            });
          }
          return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 });
        })
      );

      const blob1 = await fetchAuthorizedExamMediaBlob({
        objectKey: key,
        accessToken: 'tok-user-a',
        scope: { userId: 'user-a', attemptId: 'att-a' },
      });
      expect(blob1.size).toBe(pngBytes.byteLength);
      expect(seenInits).toHaveLength(1);
      expect(seenInits[0]?.cache).toBe('no-store');

      const objUrl = rememberMediaObjectUrl(`user-a|att-a|${key}`, blob1);
      expect(objUrl).toBe('blob:mock-media-1');
      expect(createObjSpy).toHaveBeenCalledTimes(1);

      // Same user & attempt hits local scoped cache without a second network fetch
      const blob2 = await fetchAuthorizedExamMediaBlob({
        objectKey: key,
        accessToken: 'tok-user-a',
        scope: { userId: 'user-a', attemptId: 'att-a' },
      });
      expect(blob2.size).toBe(pngBytes.byteLength);
      expect(seenInits).toHaveLength(1);

      // Different user MUST NOT hit user-a's cache and MUST fail closed on 403
      await expect(
        fetchAuthorizedExamMediaBlob({
          objectKey: key,
          accessToken: 'tok-user-b',
          scope: { userId: 'user-b', attemptId: 'att-b' },
        })
      ).rejects.toBeInstanceOf(ExamMediaError);
      expect(seenInits).toHaveLength(2);
      expect(seenInits[1]?.auth).toBe('Bearer tok-user-b');
      expect(seenInits[1]?.cache).toBe('no-store');

      // Logout cleanup MUST revoke object URLs and empty stats
      await clearAllMediaCache();
      expect(revokeObjSpy).toHaveBeenCalledWith('blob:mock-media-1');
      const stats = await getExamMediaCacheStats();
      expect(stats.entryCount).toBe(0);
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: origCreateObjectUrl,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: origRevokeObjectUrl,
      });
    }
  });

  it('enforces canonical schedule constraints, blank-slot block, mandatory reason, and RPC payload in Edit Penempatan Ujian', async () => {
    const user = userEvent.setup();
    const rpcPayloads: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};

        if (url.includes('/api/database/records/exam_periods')) {
          return new Response(
            JSON.stringify([{ period_id: 'ASAS-2026-GANJIL', is_current: true, status: 'AKTIF' }]),
            { status: 200 }
          );
        }
        if (url.includes('/rpc/rpc_admin_list_participants')) {
          return new Response(
            JSON.stringify({
              total_count: 1,
              page: 1,
              page_size: 20,
              rows: [
                {
                  id: 'row-320',
                  peserta_id: 'PST-ASAS26-Sesi15-320',
                  sesi_id: 'Sesi15-ASAS26',
                  id_siswa: '2026-XII-28',
                  paket_id: 'TIK-12',
                  mapel: 'INFORMATIKA',
                  ruang_id: 'R4',
                  status: 'AKTIF',
                  pilihan_status: 'AKTIF',
                  created_at: '2026-11-25T00:00:00Z',
                  updated_at: '2026-11-26T00:10:00Z',
                  student_nama: 'TEGAR PUTRA PRATAMA',
                  student_nis: '3500',
                  student_kelas: 'XII/B',
                  session_nama: 'Sesi 15',
                  session_kode: 'Sesi15',
                  session_tanggal: '2026-12-04',
                  session_jam_mulai: '07:30:00',
                  session_jam_selesai: '09:00:00',
                  room_nama: 'RUANG 2B',
                  physical_room_id: 'PR-02',
                  room_fisik_nama: 'RUANG 2',
                  has_historical_attempt: false,
                  attempt_status: null,
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (url.includes('/rpc/rpc_admin_update_exam_participant')) {
          rpcPayloads.push(body);
          return new Response(
            JSON.stringify({
              updated: true,
              peserta_id: 'PST-ASAS26-Sesi15-320',
              updated_at: '2026-11-26T00:15:00Z',
            }),
            { status: 200 }
          );
        }
        if (url.includes('/api/database/records/exam_sessions')) {
          return new Response(
            JSON.stringify([
              {
                id: 's4',
                sesi_id: 'Sesi4-ASAS26',
                kode_sesi: 'Sesi4',
                nama_sesi: 'Sesi 4',
                tanggal: '2026-11-27',
                jam_mulai: '09:30:00',
                jam_selesai: '11:00:00',
                token: 'TOK4',
                status: 'AKTIF',
                period_id: 'ASAS-2026-GANJIL',
              },
              {
                id: 's7',
                sesi_id: 'Sesi7-ASAS26',
                kode_sesi: 'Sesi7',
                nama_sesi: 'Sesi 7',
                tanggal: '2026-11-30',
                jam_mulai: '11:30:00',
                jam_selesai: '13:00:00',
                token: 'TOK7',
                status: 'AKTIF',
                period_id: 'ASAS-2026-GANJIL',
              },
              {
                id: 's15',
                sesi_id: 'Sesi15-ASAS26',
                kode_sesi: 'Sesi15',
                nama_sesi: 'Sesi 15',
                tanggal: '2026-12-04',
                jam_mulai: '07:30:00',
                jam_selesai: '09:00:00',
                token: 'TOK15',
                status: 'AKTIF',
                period_id: 'ASAS-2026-GANJIL',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/api/database/records/physical_rooms')) {
          return new Response(
            JSON.stringify([
              {
                physical_room_id: 'PR-01',
                room_number: 1,
                kode_ruang_fisik: 'RUANG 1',
                nama_ruang_fisik: 'RUANG 1',
                kapasitas_fisik: 36,
                kapasitas_status: 'ADMIN_VERIFIED',
                group_a_ruang_id: 'R1',
                group_b_ruang_id: 'R2',
                status: 'AKTIF',
                period_id: 'ASAS-2026-GANJIL',
              },
              {
                physical_room_id: 'PR-02',
                room_number: 2,
                kode_ruang_fisik: 'RUANG 2',
                nama_ruang_fisik: 'RUANG 2',
                kapasitas_fisik: 36,
                kapasitas_status: 'ADMIN_VERIFIED',
                group_a_ruang_id: 'R3',
                group_b_ruang_id: 'R4',
                status: 'AKTIF',
                period_id: 'ASAS-2026-GANJIL',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/api/database/records/rooms')) {
          return new Response(
            JSON.stringify([
              {
                id: 'r1',
                ruang_id: 'R1',
                nama_ruang: 'RUANG 1A',
                kapasitas: 18,
                status: 'AKTIF',
                physical_room_id: 'PR-01',
                nama_ruang_fisik: 'RUANG 1',
                room_number: 1,
                group_slot: 'A',
                period_id: 'ASAS-2026-GANJIL',
              },
              {
                id: 'r4',
                ruang_id: 'R4',
                nama_ruang: 'RUANG 2B',
                kapasitas: 18,
                status: 'AKTIF',
                physical_room_id: 'PR-02',
                nama_ruang_fisik: 'RUANG 2',
                room_number: 2,
                group_slot: 'B',
                period_id: 'ASAS-2026-GANJIL',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/api/database/records/question_packages')) {
          return new Response(
            JSON.stringify([
              {
                id: 'p1',
                paket_id: 'TIK-12',
                nama_paket: 'Informatika XII',
                mapel: 'INFORMATIKA',
                durasi_menit: 90,
                status: 'AKTIF',
                mode_default: 'OFFICIAL',
                show_score_after_submit: false,
                period_id: 'ASAS-2026-GANJIL',
              },
              {
                id: 'p2',
                paket_id: 'PAI-12',
                nama_paket: 'PAI XII',
                mapel: 'PENDIDIKAN AGAMA ISLAM',
                durasi_menit: 90,
                status: 'AKTIF',
                mode_default: 'OFFICIAL',
                show_score_after_submit: false,
                period_id: 'ASAS-2026-GANJIL',
              },
              {
                id: 'p3',
                paket_id: 'PAK-12',
                nama_paket: 'PAK XII',
                mapel: 'PENDIDIKAN AGAMA KRISTEN',
                durasi_menit: 90,
                status: 'AKTIF',
                mode_default: 'OFFICIAL',
                show_score_after_submit: false,
                period_id: 'ASAS-2026-GANJIL',
              },
              {
                id: 'p4',
                paket_id: 'INGL-12',
                nama_paket: 'Inggris Lanjut XII',
                mapel: 'BAHASA INGGRIS LANJUT',
                durasi_menit: 90,
                status: 'AKTIF',
                mode_default: 'OFFICIAL',
                show_score_after_submit: false,
                period_id: 'ASAS-2026-GANJIL',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/api/database/records/expected_exam_requirements')) {
          return new Response(
            JSON.stringify([
              {
                period_id: 'ASAS-2026-GANJIL',
                sesi_id: 'Sesi15-ASAS26',
                rombel: 'XII/B',
                subject_label: 'INFORMATIKA',
                expected_paket_ids: ['TIK-12'],
              },
              {
                period_id: 'ASAS-2026-GANJIL',
                sesi_id: 'Sesi4-ASAS26',
                rombel: 'XII/B',
                subject_label: 'PENDIDIKAN AGAMA',
                expected_paket_ids: ['PAI-12', 'PAK-12'],
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/api/database/records/students')) {
          return new Response(
            JSON.stringify([
              {
                id: 'stu-1',
                id_siswa: '2026-XII-28',
                nis: '3500',
                nama: 'TEGAR PUTRA PRATAMA',
                kelas: 'XII/B',
                username: '3500',
                status: 'AKTIF',
                credential_state: 'ACTIVE',
                initial_pin_printed_at: null,
                auth_user_id: 'uid-tegar',
                created_at: '2026-11-25T00:00:00Z',
                updated_at: '2026-11-25T00:00:00Z',
              },
            ]),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      })
    );

    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/admin/peserta']}>
          <AdminParticipantsPanel accessToken="jwt-admin" />
        </MemoryRouter>
      </AppProviders>
    );

    // Wait for participant row and open Edit Penempatan Ujian
    const editBtn = await screen.findByRole('button', { name: /Edit Penempatan/i });
    await user.click(editBtn);

    // Canonical single-package lock on Sesi15 XII/B -> TIK-12 (INGL-12 cannot be selected)
    expect((await screen.findAllByText(/TIK-12 — INFORMATIKA/i)).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Otomatis terkunci mengikuti jadwal resmi kelas XII\/B/i)).toBeInTheDocument();

    // Switching to unscheduled blank cell Sesi7-ASAS26 blocks save
    const sesiSelect = screen.getByLabelText(/Sesi Ujian Tujuan/i);
    fireEvent.change(sesiSelect, { target: { value: 'Sesi7-ASAS26' } });
    expect(await screen.findByText(/Tidak Ada Jadwal Resmi untuk Rombel Ini/i)).toBeInTheDocument();

    // Switching to religion slot Sesi4-ASAS26 restricts options strictly to PAI-12 and PAK-12
    fireEvent.change(sesiSelect, { target: { value: 'Sesi4-ASAS26' } });
    const paketSelect = await screen.findByLabelText(/Mapel & Paket Soal Resmi/i);
    const optionValues = Array.from((paketSelect as HTMLSelectElement).options).map((o) => o.value);
    expect(optionValues).toEqual(['PAI-12', 'PAK-12']);

    // Switch back to Sesi15-ASAS26 and move to RUANG 1 (R1) with valid reason
    fireEvent.change(sesiSelect, { target: { value: 'Sesi15-ASAS26' } });
    const physSelect = screen.getByLabelText(/Ruang Fisik Utama/i);
    fireEvent.change(physSelect, { target: { value: 'PR-01' } });

    const submitBtn = screen.getByRole('button', { name: /Simpan Perubahan Penempatan/i });
    expect(submitBtn).toBeDisabled(); // reason still empty

    const reasonInput = screen.getByLabelText(/Alasan Koreksi Penempatan/i);
    await user.type(reasonInput, 'Koreksi ruang resmi berita acara');
    expect(submitBtn).toBeEnabled();

    await user.click(submitBtn);

    // SL6 ACX-GATE-01: the save asks for an explicit confirmation first; nothing is sent until the user confirms.
    const confirmDialog = await screen.findByRole('dialog', { name: /Konfirmasi: Simpan perubahan penempatan peserta/i });
    expect(rpcPayloads).toHaveLength(0);
    await user.click(within(confirmDialog).getByRole('button', { name: 'Ya, simpan penugasan' }));

    await waitFor(() => {
      expect(rpcPayloads).toHaveLength(1);
    });
    expect(rpcPayloads[0]).toEqual({
      p_peserta_id: 'PST-ASAS26-Sesi15-320',
      p_target_sesi_id: 'Sesi15-ASAS26',
      p_target_ruang_id: 'R1',
      p_target_paket_id: 'TIK-12',
      p_target_status: 'AKTIF',
      p_reason: 'Koreksi ruang resmi berita acara',
      p_expected_updated_at: '2026-11-26T00:10:00Z',
    });
  });
});
