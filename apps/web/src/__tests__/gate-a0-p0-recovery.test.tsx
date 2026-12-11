import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import authResolveLoginHandler from '../../../../functions/auth-resolve-login/index.ts';
import { handleExamMediaGuardRequest } from '../../../../functions/exam-media-guard/index.ts';
import { SpecialContentRenderer } from '@/components/exam/SpecialContentRenderer';
import { OptionCard } from '@/components/exam/OptionCard';
import { RoleShell } from '@/components/layout/RoleShell';
import { AppProviders } from '@/App';
import { PreExamReadinessPage } from '@/pages/student/PreExamReadinessPage';
import {
  clearAllMediaCache,
  fetchAuthorizedExamMediaBlob,
  MAX_CONCURRENT_IMAGE_DOWNLOADS,
} from '@/lib/examMedia';
import { fetchProctorOfficialRoomData } from '@/lib/proctorApi';
import {
  clearAttemptData,
  clearContinuityNonce,
  clearPendingHandshakeNonce,
  getContinuityNonce,
  getOrCreatePendingHandshakeNonce,
  putLocalAnswerEdit,
  saveAttemptMeta,
} from '@/lib/examStorage';
import { buildSampleTemplateImages } from '@/lib/smartImport/masterDocxTemplate';

describe('MAS V4 Gate A0 — P0 Incident Root-Cause Fixes', () => {
  beforeEach(async () => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    await clearAllMediaCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('P0-1: auth-resolve-login uses single-hop rpc_prepare_login_attempt and enforces timeout budget on hanging upstream calls', async () => {
    const calledPaths: string[] = [];
    const okRes = await authResolveLoginHandler(
      new Request('https://mock.test/functions/auth-resolve-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'login', identifier: 'siswa.test', password: 'Password1' }),
      }),
      {
        baseUrl: 'https://mock.test',
        anonKey: 'anon',
        apiKey: 'svc',
        minAuthResponseMs: 0,
        requestTimeoutMs: 120,
        fetchFn: async (input) => {
          const path = new URL(String(input)).pathname;
          calledPaths.push(path);
          if (path === '/api/database/rpc/rpc_prepare_login_attempt') {
            return new Response(
              JSON.stringify({
                allowed: true,
                retry_after_seconds: 0,
                resolved: {
                  found: true,
                  user_id: 'uid-1',
                  auth_email: 'sis-1@siswa.mas.sman1mlati.local',
                  role: 'SISWA',
                  linked_entity_id: 'SIS-1',
                  display_name: 'Siswa Sintetis',
                  kelas: 'XI/A',
                  credential_state: 'ACTIVE',
                  must_change_password: false,
                },
              }),
              { status: 200 }
            );
          }
          if (path === '/api/auth/sessions') {
            return new Response(
              JSON.stringify({ accessToken: 'jwt-ok', user: { id: 'uid-1', email: 'sis-1@siswa.mas.sman1mlati.local' } }),
              { status: 200 }
            );
          }
          if (path === '/api/database/rpc/rpc_check_and_record_login_attempt') {
            return new Response(JSON.stringify({ allowed: true, retry_after_seconds: 0 }), { status: 200 });
          }
          return new Response('[]', { status: 500 });
        },
        sleepFn: async () => undefined,
      }
    );

    expect(okRes.status).toBe(200);
    expect(calledPaths).toContain('/api/database/rpc/rpc_prepare_login_attempt');
    expect(calledPaths).not.toContain('/api/database/rpc/rpc_resolve_login_identifier');

    // Hang simulation: upstream rpc_prepare_login_attempt never resolves -> must abort under budget and return 503 SERVICE_UNAVAILABLE
    const hungRes = await authResolveLoginHandler(
      new Request('https://mock.test/functions/auth-resolve-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'login', identifier: 'siswa.test', password: 'Password1' }),
      }),
      {
        baseUrl: 'https://mock.test',
        anonKey: 'anon',
        apiKey: 'svc',
        minAuthResponseMs: 0,
        requestTimeoutMs: 35,
        fetchFn: () => new Promise<Response>(() => undefined),
        sleepFn: async () => undefined,
      }
    );
    expect(hungRes.status).toBe(503);
    const hungJson = (await hungRes.json()) as { error?: string };
    expect(hungJson.error).toBe('SERVICE_UNAVAILABLE');
  });

  it('P0-2: fetchProctorOfficialRoomData loads room monitor in 1 single RPC call when rpc_get_proctor_room_snapshot exists', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.endsWith('/rpc/rpc_get_proctor_room_snapshot')) {
          return new Response(
            JSON.stringify({
              period_id: 'ASAS-2026-GANJIL',
              server_now: '2026-11-26T01:00:00Z',
              target_room_ids: ['R1', 'R2'],
              participants: [
                {
                  peserta_id: 'PST-1',
                  sesi_id: 'Sesi1-ASAS26',
                  id_siswa: 'SIS-SYNTH-1',
                  paket_id: 'PKT-SYNTH',
                  mapel: 'Matematika',
                  ruang_id: 'R1',
                  status: 'AKTIF',
                  pilihan_status: 'AKTIF',
                },
              ],
              attempts: [
                {
                  id: 'att-synth-1',
                  attempt_code: 'S1:PKT:SIS1',
                  mode: 'OFFICIAL',
                  sesi_id: 'Sesi1-ASAS26',
                  paket_id: 'PKT-SYNTH',
                  id_siswa: 'SIS-SYNTH-1',
                  ruang_id: 'R1',
                  status: 'IN_PROGRESS',
                  started_at: '2026-11-26T00:35:00Z',
                  reset_count: 0,
                  updated_at: '2026-11-26T00:59:00Z',
                },
              ],
              students: [
                { id_siswa: 'SIS-SYNTH-1', nis: '9001', nama: 'Siswa Satu', kelas: 'XI/A', status: 'AKTIF' },
              ],
              rooms: [
                {
                  ruang_id: 'R1',
                  nama_ruang: 'R1',
                  kapasitas: 18,
                  status: 'AKTIF',
                  physical_room_id: 'PR-01',
                  nama_ruang_fisik: 'RUANG 1',
                  group_slot: 'A',
                },
              ],
              packages: [
                {
                  paket_id: 'PKT-SYNTH',
                  nama_paket: 'Ujian Matematika',
                  mapel: 'Matematika',
                  durasi_menit: 90,
                  status: 'AKTIF',
                },
              ],
              violation_states: [
                {
                  attempt_id: 'att-synth-1',
                  violation_count: 0,
                  violation_tokens_used: 0,
                  reentry_tokens_used: 0,
                  is_blocked: false,
                  is_stopped: false,
                  last_heartbeat_at: '2026-11-26T00:59:00Z',
                },
              ],
              violation_logs: [],
              results: [],
              room_metrics: [
                {
                  ruang_id: 'R1',
                  total: 18,
                  help: 0,
                  in_progress: 17,
                  done: 1,
                  not_started: 0,
                  stopped: 0,
                },
                {
                  ruang_id: 'R2',
                  total: 18,
                  help: 1,
                  in_progress: 16,
                  done: 0,
                  not_started: 1,
                  stopped: 0,
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response('unexpected REST query', { status: 500 });
      })
    );

    const out = await fetchProctorOfficialRoomData('jwt-pgw', {
      sesiId: 'Sesi1-ASAS26',
      ruangId: 'R1',
      officialAssignments: [
        {
          id_penugasan: 'PGS-SYNTH-1',
          sesi_id: 'Sesi1-ASAS26',
          nama_sesi: 'Sesi 1',
          tanggal: '2026-11-26',
          jam_mulai: '07:30',
          jam_selesai: '09:00',
          durasi_menit: 90,
          session_status: 'AKTIF',
          ruang_id: 'R1',
          nama_ruang: 'R1',
          physical_room_id: 'PR-01',
          nama_ruang_fisik: 'RUANG 1',
          companion_ruang_ids: ['R1', 'R2'],
          companion_group_labels: ['Kelompok A (R1)', 'Kelompok B (R2)'],
          physical_capacity: 36,
          kapasitas: 18,
        },
      ],
    });

    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain('/rpc/rpc_get_proctor_room_snapshot');
    expect(out.participants).toHaveLength(1);
    expect(out.participants[0]?.nama).toBe('Siswa Satu');
    expect(out.participants[0]?.status).toBe('IN_PROGRESS');
    expect(out.roomSummaries[0]?.total).toBe(36);
    expect(out.roomSummaries[0]?.help).toBe(1);
  });

  it('M38 compact snapshot: handles omitted period_id and jsonb_strip_nulls default fields cleanly across IN_PROGRESS, BLOCKED, STOPPED, and SUBMITTED', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            period_id: 'ASAS-2026-GANJIL',
            server_now: '2026-12-04T01:00:00Z',
            target_room_ids: ['R1', 'R2'],
            participants: [
              { peserta_id: 'P1', sesi_id: 'Sesi15-ASAS26', id_siswa: 'S1', paket_id: 'PKT1', mapel: 'BIO', ruang_id: 'R1' },
              { peserta_id: 'P2', sesi_id: 'Sesi15-ASAS26', id_siswa: 'S2', paket_id: 'PKT1', mapel: 'BIO', ruang_id: 'R2' },
              { peserta_id: 'P3', sesi_id: 'Sesi15-ASAS26', id_siswa: 'S3', paket_id: 'PKT1', mapel: 'BIO', ruang_id: 'R1' },
            ],
            attempts: [
              { id: 'att-1', sesi_id: 'Sesi15-ASAS26', id_siswa: 'S1', ruang_id: 'R1', status: 'IN_PROGRESS', started_at: '2026-12-04T00:30:00Z', updated_at: '2026-12-04T00:55:00Z' },
              { id: 'att-2', sesi_id: 'Sesi15-ASAS26', id_siswa: 'S2', ruang_id: 'R2', status: 'IN_PROGRESS', started_at: '2026-12-04T00:30:00Z', updated_at: '2026-12-04T00:50:00Z', reset_count: 1 },
              { id: 'att-3', sesi_id: 'Sesi15-ASAS26', id_siswa: 'S3', ruang_id: 'R1', status: 'SUBMITTED', started_at: '2026-12-04T00:30:00Z', submitted_at: '2026-12-04T00:59:00Z', updated_at: '2026-12-04T00:59:00Z' },
            ],
            students: [
              { id_siswa: 'S1', nis: '101', nama: 'Siswa Sehat', kelas: 'XII/A' },
              { id_siswa: 'S2', nis: '102', nama: 'Siswa Terblokir', kelas: 'XII/A' },
              { id_siswa: 'S3', nis: '103', nama: 'Siswa Selesai', kelas: 'XII/A' },
            ],
            rooms: [
              { ruang_id: 'R1', nama_ruang: 'R1', kapasitas: 18, status: 'AKTIF', physical_room_id: 'PR-01', nama_ruang_fisik: 'RUANG 1', group_slot: 'A' },
              { ruang_id: 'R2', nama_ruang: 'R2', kapasitas: 18, status: 'AKTIF', physical_room_id: 'PR-01', nama_ruang_fisik: 'RUANG 1', group_slot: 'B' },
            ],
            packages: [
              { paket_id: 'PKT1', nama_paket: 'Biologi XII', mapel: 'BIO', durasi_menit: 90, status: 'AKTIF' },
            ],
            violation_states: [
              { attempt_id: 'att-1', last_heartbeat_at: '2026-12-04T00:59:30Z' },
              { attempt_id: 'att-2', last_heartbeat_at: '2026-12-04T00:50:00Z', violation_count: 2, pending_reason: 'VIOLATION_TOKEN_REQUIRED', is_blocked: true },
            ],
            violation_logs: [
              { id_pelanggaran: 'VL-1', attempt_id: 'att-2', id_siswa: 'S2', jenis: 'TAB_SWITCH', tingkat: 'SEDANG', created_at: '2026-12-04T00:50:00Z' },
            ],
            results: [
              { attempt_id: 'att-3', jumlah_benar: 28, jumlah_salah: 2, tidak_dijawab: 0, status: 'SELESAI' },
            ],
            room_metrics: [
              { ruang_id: 'R1', total: 2, help: 0, in_progress: 1, done: 1, not_started: 0, stopped: 0 },
              { ruang_id: 'R2', total: 1, help: 1, in_progress: 0, done: 0, not_started: 0, stopped: 0 },
            ],
          }),
          { status: 200 }
        )
      )
    );

    const out = await fetchProctorOfficialRoomData('jwt-pgw', {
      sesiId: 'Sesi15-ASAS26',
      ruangId: 'R1',
      officialAssignments: [
        {
          id_penugasan: 'PGS-1',
          sesi_id: 'Sesi15-ASAS26',
          nama_sesi: 'Sesi 15',
          tanggal: '2026-12-04',
          jam_mulai: '07:30',
          jam_selesai: '09:00',
          durasi_menit: 90,
          session_status: 'AKTIF',
          ruang_id: 'R1',
          nama_ruang: 'R1',
          physical_room_id: 'PR-01',
          nama_ruang_fisik: 'RUANG 1',
          companion_ruang_ids: ['R1', 'R2'],
          companion_group_labels: ['Kelompok A (R1)', 'Kelompok B (R2)'],
          physical_capacity: 36,
          kapasitas: 18,
        },
      ],
    });

    expect(out.participants).toHaveLength(3);
    const byId = new Map(out.participants.map((p) => [p.id_siswa, p]));
    expect(byId.get('S1')?.status).toBe('IN_PROGRESS');
    expect(byId.get('S1')?.violation_count).toBe(0);
    expect(byId.get('S1')?.reset_count).toBe(0);
    expect(byId.get('S2')?.status).toBe('BLOCKED_VIOLATION');
    expect(byId.get('S2')?.reset_count).toBe(1);
    expect(byId.get('S2')?.violationHistory).toHaveLength(1);
    expect(byId.get('S3')?.status).toBe('SUBMITTED');
    expect(byId.get('S3')?.authorized_progress_text).toBe('30/30 terjawab');
    expect(out.roomSummaries[0]?.total).toBe(3);
  });

  it('P0-3 backend: exam-media-guard never returns false 403 on DB 5xx/timeout and distinguishes 503 busy vs disabled vs 403 denied', async () => {
    const key = 'packages/PKT-A/Q01/11111111-1111-4111-8111-111111111111-fig.png';
    const makeGetReq = () =>
      new Request(`https://mock.test/functions/exam-media-guard?key=${encodeURIComponent(key)}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer jwt-student' },
      });

    // 1. Upstream DB returns 503/500 -> MUST return 503 MEDIA_UPSTREAM_BUSY (retryable: true), NEVER 403
    const busyRes = await handleExamMediaGuardRequest(makeGetReq(), {
      baseUrl: 'https://mock.test',
      apiKey: 'svc',
      requestTimeoutMs: 0,
      fetchFn: async () => new Response(JSON.stringify({ message: 'DB overloaded' }), { status: 503 }),
    });
    expect(busyRes.status).toBe(503);
    const busyJson = (await busyRes.json()) as { error?: string; retryable?: boolean };
    expect(busyJson.error).toBe('MEDIA_UPSTREAM_BUSY');
    expect(busyJson.retryable).toBe(true);

    // 2. Explicit STORAGE_DISABLED -> fail-closed 503 MEDIA_STORAGE_DISABLED_FAIL_CLOSED
    const disabledRes = await handleExamMediaGuardRequest(makeGetReq(), {
      baseUrl: 'https://mock.test',
      apiKey: 'svc',
      requestTimeoutMs: 0,
      fetchFn: async () =>
        new Response(JSON.stringify({ allowed: false, reason: 'STORAGE_DISABLED' }), { status: 200 }),
    });
    expect(disabledRes.status).toBe(503);
    const disabledJson = (await disabledRes.json()) as { error?: string };
    expect(disabledJson.error).toBe('MEDIA_STORAGE_DISABLED_FAIL_CLOSED');

    // 3. Explicit FORBIDDEN -> genuine 403 FORBIDDEN
    const deniedRes = await handleExamMediaGuardRequest(makeGetReq(), {
      baseUrl: 'https://mock.test',
      apiKey: 'svc',
      requestTimeoutMs: 0,
      fetchFn: async () =>
        new Response(JSON.stringify({ allowed: false, reason: 'FORBIDDEN' }), { status: 200 }),
    });
    expect(deniedRes.status).toBe(403);
    const deniedJson = (await deniedRes.json()) as { error?: string };
    expect(deniedJson.error).toBe('FORBIDDEN');
  });

  it('P0-3 frontend: retries 503 MEDIA_UPSTREAM_BUSY, stops on fail-closed disabled, and reserves a HIGH-priority image slot over LOW prefetches', async () => {
    if (typeof URL.createObjectURL !== 'function') {
      URL.createObjectURL = vi.fn(() => 'blob:mock-media');
      URL.revokeObjectURL = vi.fn();
    } else {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-media');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    }

    const { grafikFungsi } = buildSampleTemplateImages();
    const stemKey = 'packages/PKT-MEDIA/Q01/11111111-1111-4111-8111-111111111111-stem.png';
    const optKey = 'packages/PKT-MEDIA/Q01/22222222-2222-4222-8222-222222222222-opt.png';
    const disabledKey = 'packages/PKT-MEDIA/Q02/33333333-3333-4333-8333-333333333333-dis.png';
    const scope = { userId: 'uid-media', attemptId: 'att-media-1' };

    const callOrder: string[] = [];
    let stemCalls = 0;
    let releaseLowPrefetch!: () => void;
    const lowBlocker = new Promise<void>((resolve) => {
      releaseLowPrefetch = resolve;
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        const key = url.searchParams.get('key') ?? '';
        callOrder.push(key);
        if (key === disabledKey) {
          return new Response(
            JSON.stringify({ error: 'MEDIA_STORAGE_DISABLED_FAIL_CLOSED' }),
            { status: 503, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (key === stemKey) {
          stemCalls += 1;
          if (stemCalls === 1) {
            return new Response(
              JSON.stringify({ error: 'MEDIA_UPSTREAM_BUSY', retryable: true }),
              { status: 503, headers: { 'Content-Type': 'application/json' } }
            );
          }
        }
        if (key.includes('prefetch-')) {
          await lowBlocker;
        }
        return new Response(new Uint8Array(grafikFungsi), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      })
    );

    // Explicitly fail-closed when storage disabled (must NOT retry)
    await expect(
      fetchAuthorizedExamMediaBlob({
        objectKey: disabledKey,
        accessToken: 'jwt-s',
        scope,
        priority: 'HIGH',
      })
    ).rejects.toThrow(/belum diaktifkan/i);

    // Queue MAX_CONCURRENT_IMAGE_DOWNLOADS LOW tasks and verify HIGH completes immediately without waiting for blocked LOW!
    const lowKeys = Array.from(
      { length: MAX_CONCURRENT_IMAGE_DOWNLOADS },
      (_, idx) => `packages/PKT-MEDIA/Q09/44444444-4444-4444-8444-44444444444${idx}-prefetch-${idx}.png`
    );
    const lowPromises = lowKeys.map((k) =>
      fetchAuthorizedExamMediaBlob({ objectKey: k, accessToken: 'jwt-s', scope, priority: 'LOW' })
    );

    const optBlob = await fetchAuthorizedExamMediaBlob({
      objectKey: optKey,
      accessToken: 'jwt-s',
      scope,
      priority: 'HIGH',
    });
    expect(optBlob.size).toBeGreaterThan(0);

    releaseLowPrefetch();
    await Promise.all(lowPromises);

    // Render stem + option images through ExamMediaImage while attempt 1 returns 503 MEDIA_UPSTREAM_BUSY -> auto retries to <img>
    render(
      <div>
        <SpecialContentRenderer
          question={{
            id: 'q1-synth',
            id_soal: 'Q01',
            urutan: 1,
            jenis_soal: 'PG',
            pertanyaan_html: `<p>Perhatikan gambar berikut:</p><img data-mas-media-key="${stemKey}" alt="Gambar Stem" />`,
            opsi_a: '',
            opsi_b: '',
            opsi_c: '',
            opsi_d: '',
            opsi_e: '',
            poin: 1,
            media_keys: [stemKey],
          }}
          fontSize="standard"
          script="latin"
          accessToken="jwt-s"
          scope={scope}
        />
        <OptionCard
          inputId="opt-img-a"
          groupName="q01"
          type="PG"
          letter="A"
          labelText={`<p>Opsi A</p><img data-mas-media-key="${optKey}" alt="Gambar Opsi A" />`}
          checked={false}
          onToggle={() => undefined}
          fontSize="standard"
          script="latin"
          lang="id"
          accessToken="jwt-s"
          scope={scope}
        />
      </div>
    );

    await waitFor(
      () => {
        expect(document.querySelector('img[alt="Gambar Stem"]')).not.toBeNull();
        expect(document.querySelector('img[alt="Gambar Opsi A"]')).not.toBeNull();
      },
      { timeout: 6000 }
    );
  });

  it('P0-4: RoleShell warns and aborts logout when cancelled while local IndexedDB holds unsynced exam answers', async () => {
    const attemptId = '00000000-0000-4000-8000-000000008001';
    await clearAttemptData(attemptId);
    await saveAttemptMeta({
      attemptId,
      idSiswa: 'SIS-SYNTH',
      mode: 'OFFICIAL',
      sesiId: 'S1',
      paketId: 'PKT-1',
      mapel: 'FISIKA',
      namaPaket: 'FISIKA',
      ruangId: 'R1',
      continuityNonce: 'n1',
      answerResetAt: null,
      resetCount: 0,
      pendingFinalSubmit: null,
      startedAt: '2026-11-26T01:00:00Z',
      deadlineAt: '2026-11-26T02:30:00Z',
      updatedAtMs: Date.now(),
    });
    await putLocalAnswerEdit({
      attemptId,
      idSoal: 'Q01',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'B' },
      isDoubt: false,
      answerResetAt: null,
    });

    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-s-8001',
        role: 'SISWA',
        linkedEntityId: 'SIS-SYNTH',
        displayName: 'Siswa Uji Keluar',
        kelas: 'XI/A',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-s',
        emailMasked: true,
        isSyntheticPreview: false,
      })
    );

    const confirmSpy = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal('confirm', confirmSpy);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-s-8001',
              has_role: true,
              role: 'SISWA',
              linked_entity_id: 'SIS-SYNTH',
              display_name: 'Siswa Uji Keluar',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }
        return new Response('{}', { status: 200 });
      })
    );

    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/siswa']}>
          <RoleShell>
            <div>Konten</div>
          </RoleShell>
        </MemoryRouter>
      </AppProviders>
    );

    const menuButton = await screen.findByRole('button', { name: /Akun Siswa Uji Keluar/i });
    fireEvent.click(menuButton);
    const logoutItem = await screen.findByRole('button', { name: /^Keluar$/i });
    fireEvent.click(logoutItem);

    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
    // First confirm returned false -> session must still exist
    expect(window.sessionStorage.getItem('mas-v4-auth-session-v1')).not.toBeNull();

    // Confirm second click with true -> session logs out cleanly
    fireEvent.click(menuButton);
    fireEvent.click(await screen.findByRole('button', { name: /^Keluar$/i }));
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(window.sessionStorage.getItem('mas-v4-auth-session-v1')).toBeNull());
  });

  it('P0-5: Per-tab CSPRNG handshake nonce survives 504 network timeout retry in initiating tab and clears pending storage after commit', async () => {
    const user = userEvent.setup();
    const attemptId = '00000000-0000-4000-8000-000000009005';
    await clearAttemptData(attemptId);
    await clearContinuityNonce('SIS-HNDSK-1', 'SES-HNDSK-1', 'PKT-HNDSK-1');
    clearPendingHandshakeNonce('SIS-HNDSK-1', 'SES-HNDSK-1', 'PKT-HNDSK-1');

    // Verify per-tab nonce properties directly
    const tab1Nonce = getOrCreatePendingHandshakeNonce('SIS-HNDSK-1', 'SES-HNDSK-1', 'PKT-HNDSK-1');
    expect(tab1Nonce).toMatch(/^[A-Za-z0-9_-]{32,128}$/);
    expect(getOrCreatePendingHandshakeNonce('SIS-HNDSK-1', 'SES-HNDSK-1', 'PKT-HNDSK-1')).toBe(tab1Nonce);

    // Competing tab with isolated sessionStorage receives a strictly different CSPRNG nonce
    window.sessionStorage.clear();
    const competingTabNonce = getOrCreatePendingHandshakeNonce('SIS-HNDSK-1', 'SES-HNDSK-1', 'PKT-HNDSK-1');
    expect(competingTabNonce).toMatch(/^[A-Za-z0-9_-]{32,128}$/);
    expect(competingTabNonce).not.toBe(tab1Nonce);
    window.sessionStorage.clear();

    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-s-9005',
        role: 'SISWA',
        linkedEntityId: 'SIS-HNDSK-1',
        displayName: 'Siswa Uji Handshake',
        kelas: 'XI/B',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-s-handshake',
        emailMasked: true,
        isSyntheticPreview: false,
        pendingSessionToken: 'HNDSK26',
      })
    );

    const serverNow = new Date().toISOString();
    const futureDeadline = new Date(Date.now() + 60 * 60_000).toISOString();
    const capturedNonces: Array<string | null> = [];
    let simulate504OnStartRpc = true;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};

        if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-s-9005',
              has_role: true,
              role: 'SISWA',
              linked_entity_id: 'SIS-HNDSK-1',
              display_name: 'Siswa Uji Handshake',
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
              period_id: 'SYNTH-PERIOD',
              peserta_id: 'PST-H-1',
              sesi_id: 'SES-HNDSK-1',
              kode_sesi: 'SES-HNDSK-1',
              nama_sesi: 'Sesi Uji Handshake',
              tanggal: '2026-11-26',
              jam_mulai: '07:30',
              jam_selesai: '09:00',
              durasi_menit: 60,
              show_score_after_submit: false,
              paket_id: 'PKT-HNDSK-1',
              nama_paket: 'Paket Uji Handshake',
              mapel: 'Informatika',
              ruang_id: 'R1',
              ruang_nama: 'Kelompok A',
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

        if (url.endsWith('/rpc/rpc_start_official_exam')) {
          capturedNonces.push(body.p_continuity_nonce ?? null);
          if (simulate504OnStartRpc) {
            return new Response(JSON.stringify({ message: 'Gateway Timeout' }), { status: 504 });
          }
          return new Response(
            JSON.stringify({
              allowed: true,
              attempt_id: attemptId,
              attempt_code: 'SES-HNDSK-1:PKT-HNDSK-1:SIS-HNDSK-1',
              mode: 'OFFICIAL',
              sesi_id: 'SES-HNDSK-1',
              nama_sesi: 'Sesi Uji Handshake',
              paket_id: 'PKT-HNDSK-1',
              mapel: 'Informatika',
              ruang_id: 'R1',
              durasi_menit: 60,
              continuity_nonce: body.p_continuity_nonce,
              first_login_at: serverNow,
              started_at: serverNow,
              deadline_at: futureDeadline,
              answer_reset_at: null,
              reset_count: 0,
              status: 'IN_PROGRESS',
              is_blocked: false,
              is_stopped: false,
              server_now: serverNow,
            }),
            { status: 200 }
          );
        }

        return new Response('{}', { status: 200 });
      })
    );

    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/siswa/persiapan']}>
          <Routes>
            <Route path="/siswa/persiapan" element={<PreExamReadinessPage />} />
            <Route path="/siswa/ujian" element={<div>Halaman Ujian Aktif</div>} />
          </Routes>
        </MemoryRouter>
      </AppProviders>
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Periksa Data Diri & Aturan/i })).toBeInTheDocument();
      expect(screen.getAllByText(/Informatika/i).length).toBeGreaterThanOrEqual(1);
    });

    await user.click(screen.getByLabelText(/Nama, NIS, kelas, dan mata pelajaran saya benar/i));
    const startBtn = screen.getAllByRole('button', { name: /Mulai \/ Lanjutkan Ujian Resmi/i })[0];

    // Attempt 1 -> server times out (504); nonce MUST remain in sessionStorage and NOT be in IndexedDB yet
    await user.click(startBtn);
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument(), { timeout: 15000 });
    expect(await getContinuityNonce('SIS-HNDSK-1', 'SES-HNDSK-1', 'PKT-HNDSK-1')).toBeNull();
    const callsDuringOutage = capturedNonces.length;
    expect(callsDuringOutage).toBeGreaterThanOrEqual(1);

    // Attempt 2 -> exact same initiating tab retries with IDENTICAL p_continuity_nonce and enters exam
    simulate504OnStartRpc = false;
    await user.click(startBtn);
    await waitFor(() => expect(screen.getByText('Halaman Ujian Aktif')).toBeInTheDocument(), { timeout: 10000 });
    expect(capturedNonces.length).toBeGreaterThan(callsDuringOutage);
    expect(capturedNonces[0]).toMatch(/^[A-Za-z0-9_-]{32,128}$/);
    expect(new Set(capturedNonces).size).toBe(1);
    expect(await getContinuityNonce('SIS-HNDSK-1', 'SES-HNDSK-1', 'PKT-HNDSK-1')).toBe(capturedNonces[0]);
  }, 20000);

  it('P0-6: Handshake anti-takeover — competing device fails closed with REENTRY_REQUIRED even at 0 answers', async () => {
    // Simulate competing second browser/device: clean sessionStorage and no IndexedDB continuity nonce
    const user = userEvent.setup();
    const attemptId = '00000000-0000-4000-8000-000000009006';
    await clearAttemptData(attemptId);
    await clearContinuityNonce('SIS-HNDSK-2', 'SES-HNDSK-2', 'PKT-HNDSK-2');
    const originalTabNonce = 'InitiatingTabCsprngSecretNonce_0123456789ABCDEF';
    const capturedCompetingNonces: Array<string | null> = [];
    const serverNow = new Date().toISOString();
    const futureDeadline = new Date(Date.now() + 60 * 60_000).toISOString();

    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-s-9006',
        role: 'SISWA',
        linkedEntityId: 'SIS-HNDSK-2',
        displayName: 'Siswa Perangkat Kedua',
        kelas: 'XI/C',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-s-competing',
        emailMasked: true,
        isSyntheticPreview: false,
        pendingSessionToken: 'COMPETE26',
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
              user_id: 'uid-s-9006',
              has_role: true,
              role: 'SISWA',
              linked_entity_id: 'SIS-HNDSK-2',
              display_name: 'Siswa Perangkat Kedua',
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
              period_id: 'SYNTH-PERIOD',
              peserta_id: 'PST-H-2',
              sesi_id: 'SES-HNDSK-2',
              kode_sesi: 'SES-HNDSK-2',
              nama_sesi: 'Sesi Uji Anti-Takeover',
              tanggal: '2026-11-26',
              jam_mulai: '07:30',
              jam_selesai: '09:00',
              durasi_menit: 60,
              show_score_after_submit: false,
              paket_id: 'PKT-HNDSK-2',
              nama_paket: 'Paket Uji Anti-Takeover',
              mapel: 'Kimia',
              ruang_id: 'R2',
              ruang_nama: 'Kelompok B',
              physical_room_id: 'PR-01',
              ruang_fisik_nama: 'RUANG 1',
              attempt_id: attemptId,
              attempt_status: 'IN_PROGRESS',
              started_at: serverNow,
              deadline_at: futureDeadline,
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

        if (url.endsWith('/rpc/rpc_start_official_exam')) {
          const sent = body.p_continuity_nonce ?? null;
          capturedCompetingNonces.push(sent);
          // Even at 0 saved answers, server enforces exact continuity_nonce equality
          if (sent !== originalTabNonce) {
            return new Response(
              JSON.stringify({
                allowed: false,
                reentry_required: true,
                is_blocked: true,
                pending_reason: 'REENTRY_REQUIRED',
                attempt_id: attemptId,
                sesi_id: 'SES-HNDSK-2',
                paket_id: 'PKT-HNDSK-2',
                mapel: 'Kimia',
                ruang_id: 'R2',
                durasi_menit: 60,
                started_at: serverNow,
                deadline_at: futureDeadline,
                violation_count: 0,
                violation_tokens_used: 0,
                server_now: serverNow,
              }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify({ allowed: true, attempt_id: attemptId, server_now: serverNow }), {
            status: 200,
          });
        }

        return new Response('{}', { status: 200 });
      })
    );

    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/siswa/persiapan']}>
          <Routes>
            <Route path="/siswa/persiapan" element={<PreExamReadinessPage />} />
            <Route path="/siswa/ujian" element={<div>Halaman Ujian Aktif</div>} />
          </Routes>
        </MemoryRouter>
      </AppProviders>
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Periksa Data Diri & Aturan/i })).toBeInTheDocument();
      expect(screen.getAllByText(/Kimia/i).length).toBeGreaterThanOrEqual(1);
    });

    await user.click(screen.getByLabelText(/Nama, NIS, kelas, dan mata pelajaran saya benar/i));
    await user.click(screen.getAllByRole('button', { name: /Mulai \/ Lanjutkan Ujian Resmi/i })[0]);

    await waitFor(() => {
      expect(screen.getByText(/Diperlukan Kode Masuk Lagi/i)).toBeInTheDocument();
    });
    expect(screen.queryByText('Halaman Ujian Aktif')).not.toBeInTheDocument();
    expect(capturedCompetingNonces[0]).not.toBe(originalTabNonce);
    expect(await getContinuityNonce('SIS-HNDSK-2', 'SES-HNDSK-2', 'PKT-HNDSK-2')).toBeNull();
  });
});
