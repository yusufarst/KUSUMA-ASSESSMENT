import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders } from '@/App';
import { AdminRoomsAndSessionsPanel } from '@/components/admin/AdminRoomsAndSessionsPanel';
import {
  callAuthoritativeReadinessRpc,
  clearInFlightAdminReadinessRequests,
  fetchAdminDashboardReadiness,
  fetchAdminReadinessSummary,
  fetchAdminRoomSessionReadiness,
} from '@/lib/adminApi';
import { SESSION_STORAGE_KEY } from '@/features/auth/AuthContext';
import { AdminPrepPage } from '@/pages/admin/AdminPrepPage';
import type { AuthoritativeReadinessReport } from '@/lib/periodScope';
import type { AuthSession } from '@/types/domain';

function makeSignedLookingJwt(sub: string, suffix: string): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const payload = btoa(
    JSON.stringify({
      sub,
      role: 'ADMIN',
      exp: Math.floor((Date.now() + 3_600_000) / 1000),
    })
  )
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${header}.${payload}.sig-${suffix}`;
}

function makeReport(): AuthoritativeReadinessReport {
  return {
    available: true,
    period: {
      period_id: 'ASAS-2026-GANJIL',
      nama_periode: 'ASAS Ganjil 2026/2027',
      academic_year: '2026/2027',
      semester: 'GANJIL',
      exam_type: 'ASAS',
    },
    methodology: 'physical_room_architecture_v3',
    overall: {
      status: 'READY',
      completion_pct: 100,
      is_fully_ready: true,
      blocker_count: 0,
      expected_participants: 6260,
      actual_participants: 6260,
      expected_packages: 61,
      actual_packages: 61,
      expected_sessions: 16,
      actual_sessions: 16,
      expected_proctor_slots: 184,
      actual_proctor_slots: 184,
      expected_accounts: 427,
      actual_accounts: 427,
      expected_proctors: 28,
      ready_proctors: 28,
      capacity_violations: 0,
      schedule_conflicts: 0,
      pending_activation_accounts: 0,
      total_physical_capacity: 427,
      total_cumulative_placements: 6260,
      peak_concurrent_required_seats: 427,
      physical_rooms_count: 12,
      placement_groups_count: 24,
      rombel_count: 12,
      unique_students_placed: 427,
      expected_physical_room_slots: 184,
      actual_physical_room_slots: 184,
      unused_physical_room_slots: 8,
    },
    first_day: {
      exam_date: '2026-11-26',
      status: 'READY',
      completion_pct: 100,
      is_fully_ready: true,
      blocker_count: 0,
      expected_participants: 854,
      actual_participants: 854,
      expected_sessions: 2,
      actual_sessions: 2,
      expected_packages: 9,
      actual_packages: 9,
      expected_proctor_slots: 24,
      actual_proctor_slots: 24,
      sessions: [],
    },
    by_grade: [],
    by_rombel: [],
    by_date: [],
    by_session: [],
    by_subject: [],
    by_room: [],
    by_physical_room: [
      {
        physical_room_id: 'PR-01',
        room_number: 1,
        kode_ruang_fisik: 'RUANG-01',
        nama_ruang_fisik: 'RUANG 1',
        kapasitas_fisik: 36,
        kapasitas_status: 'ADMIN_VERIFIED',
        status: 'AKTIF',
        group_a_ruang_id: 'R1',
        group_a_kode: 'R1',
        group_a_nama: 'RUANG 1A',
        group_a_students: 18,
        group_a_rombels: ['XII/A'],
        group_b_ruang_id: 'R2',
        group_b_kode: 'R2',
        group_b_nama: 'RUANG 1B',
        group_b_students: 18,
        group_b_rombels: ['XI/A'],
        grades: ['XII', 'XI'],
        unique_students: 36,
        peak_concurrent_seats: 36,
        peak_allocated_seats: 36,
        min_remaining_physical_seats: 0,
        cumulative_placements: 540,
        active_sessions_used: 15,
        unused_sessions_count: 1,
        has_manual_allocation: false,
        overcapacity_slots: 0,
        blocker_count: 0,
      },
    ],
    physical_room_session_slots: [],
    room_session_slots: [],
    issues: [],
  };
}

describe('Phase 6B.1C — readiness request deduplication and keystroke/session isolation', () => {
  beforeEach(() => {
    clearInFlightAdminReadinessRequests();
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  afterEach(() => {
    clearInFlightAdminReadinessRequests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('loads the dashboard from four authorized reads and preserves complete legacy fallback', async () => {
    const report = makeReport();
    let authoritative = true;
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requests.push(url.pathname + url.search);
      if (url.pathname.endsWith('/rpc_admin_exam_readiness_summary')) {
        return new Response(JSON.stringify({ ...report, available: authoritative }), { status: 200 });
      }
      return new Response(JSON.stringify([{ kapasitas: 36 }]), { status: 200, headers: { 'Content-Range': '0-0/12' } });
    }));

    const result = await fetchAdminDashboardReadiness('jwt-dashboard');
    expect(requests).toHaveLength(4);
    expect(result.activeQuestionsCount).toBe(12);
    expect(result.authoritative?.period?.period_id).toBe(report.period?.period_id);
    expect(requests.every((url) => !url.includes('limit=500'))).toBe(true);

    authoritative = false;
    requests.length = 0;
    const fallback = await fetchAdminDashboardReadiness('jwt-dashboard');
    expect(fallback.authoritative).toBeNull();
    expect(fallback).toHaveProperty('totalStudentsCount', 12);
    expect(requests.filter((url) => url.includes('/rpc_admin_exam_readiness'))).toHaveLength(1);
    expect(requests.filter((url) => url.includes('/questions?'))).toHaveLength(1);
  });

  it('deduplicates concurrent rpc_admin_exam_readiness calls in-flight without stale caching', async () => {
    let rpcCalls = 0;
    const report = makeReport();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_admin_exam_readiness')) {
          rpcCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return new Response(JSON.stringify(report), { status: 200 });
        }
        return new Response('[]', { status: 200, headers: { 'Content-Range': '0-0/0' } });
      })
    );

    const [summary, roomReadiness] = await Promise.all([
      fetchAdminReadinessSummary('jwt-concurrent-a'),
      fetchAdminRoomSessionReadiness('jwt-concurrent-a'),
    ]);

    expect(rpcCalls).toBe(1);
    expect(summary.authoritative?.methodology).toBe('physical_room_architecture_v3');
    expect(roomReadiness?.overall.expected_participants).toBe(6260);

    // Next sequential call after resolution runs fresh (0ms stale cache after mutation)
    await fetchAdminRoomSessionReadiness('jwt-concurrent-a');
    expect(rpcCalls).toBe(2);
  });

  it('skips rpc_admin_exam_readiness on /admin/sesi and avoids re-fetching on roomSearch/filter changes', async () => {
    let readinessCalls = 0;
    const report = makeReport();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_admin_exam_readiness')) {
          readinessCalls += 1;
          return new Response(JSON.stringify(report), { status: 200 });
        }
        if (url.includes('rpc_admin_list_exam_session_summaries')) {
          return new Response(JSON.stringify({ error: 'FORBIDDEN_RPC' }), { status: 403 });
        }
        if (url.includes('physical_rooms?')) {
          return new Response(
            JSON.stringify([
              {
                physical_room_id: 'PR-01',
                room_number: 1,
                kode_ruang_fisik: 'RUANG-01',
                nama_ruang_fisik: 'RUANG 1',
                kapasitas_fisik: 36,
                kapasitas_status: 'ADMIN_VERIFIED',
                group_a_ruang_id: 'R1',
                group_b_ruang_id: 'R2',
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('exam_sessions?')) {
          return new Response(
            JSON.stringify([
              {
                id: 's1',
                sesi_id: 'Sesi1-ASAS26',
                kode_sesi: 'Sesi1',
                nama_sesi: 'ASAS HARI 1A',
                tanggal: '2026-11-26',
                jam_mulai: '07:25',
                jam_selesai: '08:55',
                durasi_menit: 90,
                token: 'MLT01A',
                show_score_after_submit: false,
                status: 'AKTIF',
                period_id: 'ASAS-2026-GANJIL',
              },
            ]),
            { status: 200 }
          );
        }
        return new Response('[]', { status: 200 });
      })
    );

    const { rerender } = render(<AdminRoomsAndSessionsPanel accessToken="jwt-room" section="sessions" />);
    await waitFor(() => {
      expect(screen.getByText('ASAS HARI 1A')).toBeInTheDocument();
    });
    expect(readinessCalls).toBe(0);

    fireEvent.change(screen.getByLabelText('Filter status sesi'), { target: { value: 'DRAFT' } });
    expect(screen.queryByText('ASAS HARI 1A')).not.toBeInTheDocument();
    expect(readinessCalls).toBe(0);

    rerender(<AdminRoomsAndSessionsPanel accessToken="jwt-room" section="rooms" />);
    await waitFor(() => {
      expect(screen.getByText('RUANG 1')).toBeInTheDocument();
    });
    expect(readinessCalls).toBe(1);

    // Switch to secondary compatibility group view and simulate typing search + toggling status filter
    fireEvent.click(screen.getByRole('button', { name: /Detail Kelompok Internal/i }));
    const searchInput = screen.getByPlaceholderText('Cari kode atau nama ruang ujian...');
    for (const val of ['R', 'RU', 'RUA', 'RUAN', 'RUANG']) {
      fireEvent.change(searchInput, { target: { value: val } });
    }
    fireEvent.click(screen.getByRole('button', { name: 'NONAKTIF' }));
    expect(readinessCalls).toBe(1);

    // Manual Segarkan triggers a fresh readiness load
    fireEvent.click(screen.getAllByRole('button', { name: /Segarkan/i })[0]!);
    await waitFor(() => {
      expect(readinessCalls).toBe(2);
    });
  });

  it('does not re-fire rpc_admin_exam_readiness on silent JWT token rotation for the same admin user', async () => {
    let readinessCalls = 0;
    const report = makeReport();
    const initialJwt = makeSignedLookingJwt('uid-admin-1', 'first');
    const rotatedJwt = makeSignedLookingJwt('uid-admin-1', 'second');

    const baseSession: AuthSession = {
      mode: 'INSFORGE_LIVE',
      userId: 'uid-admin-1',
      role: 'ADMIN',
      linkedEntityId: 'ADM-01',
      displayName: 'Admin Uji',
      kelas: null,
      mustChangePassword: false,
      credentialState: 'ACTIVE',
      accessToken: initialJwt,
      refreshToken: 'rt-1',
      accessTokenExpiresAt: Date.now() + 3_600_000,
      emailMasked: true,
      isSyntheticPreview: false,
      isTeacher: false,
      isProctor: false,
      assignedMapel: [],
    };
    window.sessionStorage.setItem('mas-v4-auth-session-v1', JSON.stringify(baseSession));

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_admin_exam_readiness')) {
          readinessCalls += 1;
          return new Response(JSON.stringify(report), { status: 200 });
        }
        return new Response('[]', { status: 200, headers: { 'Content-Range': '0-0/0' } });
      })
    );

    const { rerender } = render(
      <AdminRoomsAndSessionsPanel accessToken={initialJwt} section="rooms" />
    );
    await waitFor(() => {
      expect(readinessCalls).toBe(1);
    });

    // Silent JWT rotation for the same sub must not trigger another readiness RPC
    rerender(<AdminRoomsAndSessionsPanel accessToken={rotatedJwt} section="rooms" />);
    await new Promise((r) => setTimeout(r, 25));
    expect(readinessCalls).toBe(1);

    // Mounted AdminPrepPage dashboard also loads cleanly once without extra bursts
    const prepView = render(
      <AppProviders>
        <MemoryRouter>
          <AdminPrepPage section="dashboard" />
        </MemoryRouter>
      </AppProviders>
    );

    await waitFor(() => {
      expect(readinessCalls).toBe(2);
    });

    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({ ...baseSession, accessToken: rotatedJwt })
    );
    window.dispatchEvent(new Event('storage'));
    prepView.rerender(
      <AppProviders>
        <MemoryRouter>
          <AdminPrepPage section="dashboard" />
        </MemoryRouter>
      </AppProviders>
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(readinessCalls).toBe(2);
  });

  it('never shares in-flight readiness RPCs across distinct users/tokens and clears state on logout', async () => {
    const tokensSeen: string[] = [];
    const jwtUserA = makeSignedLookingJwt('uid-admin-a', 'a');
    const jwtUserB = makeSignedLookingJwt('uid-admin-b', 'b');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const authHdr = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '');
        if (url.includes('rpc_admin_exam_readiness')) {
          tokensSeen.push(authHdr);
          await new Promise((r) => setTimeout(r, 25));
          const rpt = makeReport();
          rpt.overall.expected_participants = authHdr.includes(jwtUserA) ? 111 : 222;
          return new Response(JSON.stringify(rpt), { status: 200 });
        }
        return new Response('[]', { status: 200 });
      })
    );

    const [resA, resB] = await Promise.all([
      callAuthoritativeReadinessRpc(jwtUserA),
      callAuthoritativeReadinessRpc(jwtUserB),
    ]);

    expect(tokensSeen).toHaveLength(2);
    expect(resA?.overall.expected_participants).toBe(111);
    expect(resB?.overall.expected_participants).toBe(222);

    // Clearing on logout forces a new independent request even if called concurrently right after
    const p1 = callAuthoritativeReadinessRpc(jwtUserA);
    clearInFlightAdminReadinessRequests();
    const p2 = callAuthoritativeReadinessRpc(jwtUserA);
    await Promise.all([p1, p2]);
    expect(tokensSeen).toHaveLength(4);
  });

  it('prevents late readiness responses from overwriting a newer user after account switch and filters extended room fields without extra RPCs', async () => {
    const jwtA = makeSignedLookingJwt('uid-switch-a', 'a');
    const jwtB = makeSignedLookingJwt('uid-switch-b', 'b');
    let resolveDelayedA!: (res: Response) => void;
    let readinessCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const authHdr = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '');
        if (url.includes('rpc_admin_exam_readiness')) {
          readinessCalls += 1;
          if (authHdr.includes(jwtA)) {
            return await new Promise<Response>((resolve) => {
              resolveDelayedA = resolve;
            });
          }
          const rptB = makeReport();
          rptB.by_physical_room = [
            {
              ...rptB.by_physical_room![0]!,
              physical_room_id: 'PR-B',
              kode_ruang_fisik: 'RUANG-B',
              nama_ruang_fisik: 'RUANG B BARU',
              group_a_nama: 'KELOMPOK B1',
              group_a_rombels: ['XII/B'],
            },
          ];
          return new Response(JSON.stringify(rptB), { status: 200 });
        }
        if (url.includes('physical_rooms?')) {
          if (authHdr.includes(jwtA)) {
            return new Response(
              JSON.stringify([
                {
                  physical_room_id: 'PR-A',
                  room_number: 1,
                  kode_ruang_fisik: 'RUANG-A',
                  nama_ruang_fisik: 'RUANG LAMA A',
                  kapasitas_fisik: 36,
                  kapasitas_status: 'ADMIN_VERIFIED',
                  group_a_ruang_id: 'RA1',
                  group_b_ruang_id: 'RA2',
                  status: 'AKTIF',
                },
              ]),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify([
              {
                physical_room_id: 'PR-B',
                room_number: 2,
                kode_ruang_fisik: 'RUANG-B',
                nama_ruang_fisik: 'RUANG B BARU',
                kapasitas_fisik: 36,
                kapasitas_status: 'ADMIN_VERIFIED',
                group_a_ruang_id: 'RB1',
                group_b_ruang_id: 'RB2',
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('rooms?')) {
          return new Response(
            JSON.stringify([
              {
                id: 'rm-1',
                ruang_id: 'RB1',
                kode_ruang: 'KR-B1',
                nama_ruang: 'KELOMPOK B1',
                kapasitas: 18,
                status: 'AKTIF',
                physical_room_id: 'PR-B',
                nama_ruang_fisik: 'RUANG B BARU',
                primary_rombel: 'XII/B',
                assigned_participant_count: 18,
                assigned_proctor_count: 1,
                active_attempt_count: 0,
              },
            ]),
            { status: 200 }
          );
        }
        return new Response('[]', { status: 200, headers: { 'Content-Range': '0-0/0' } });
      })
    );

    const { rerender } = render(<AdminRoomsAndSessionsPanel accessToken={jwtA} section="rooms" />);
    await waitFor(() => {
      expect(readinessCalls).toBe(1);
    });

    // Account switch to User B before A resolves
    rerender(<AdminRoomsAndSessionsPanel accessToken={jwtB} section="rooms" />);
    await waitFor(() => {
      expect(screen.getByText('RUANG B BARU')).toBeInTheDocument();
    });
    expect(readinessCalls).toBe(2);

    // Late A response arrives now -> must NOT overwrite User B's screen
    const rptA = makeReport();
    rptA.by_physical_room![0]!.nama_ruang_fisik = 'RUANG LAMA A';
    resolveDelayedA(new Response(JSON.stringify(rptA), { status: 200 }));
    await new Promise((r) => setTimeout(r, 25));
    expect(screen.getByText('RUANG B BARU')).toBeInTheDocument();
    expect(screen.queryByText('RUANG LAMA A')).not.toBeInTheDocument();

    // Extended client-side search on physical_room_id / kode_ruang / rombel works in secondary group view & carries back with 0 extra RPCs
    fireEvent.click(screen.getByRole('button', { name: /Detail Kelompok Internal/i }));
    const searchInput = screen.getByPlaceholderText('Cari kode atau nama ruang ujian...');
    fireEvent.change(searchInput, { target: { value: 'KR-B1' } });
    expect(screen.getByText('KELOMPOK B1')).toBeInTheDocument();
    fireEvent.change(searchInput, { target: { value: 'PR-B' } });
    expect(screen.getByText('KELOMPOK B1')).toBeInTheDocument();
    fireEvent.change(searchInput, { target: { value: 'XII/B' } });
    expect(screen.getByText('KELOMPOK B1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Kembali ke Ruang Fisik/i }));
    expect(screen.getByText('RUANG B BARU')).toBeInTheDocument();
    expect(readinessCalls).toBe(2);

    // PrepPage cross-account storage switch check too
    const prepSessA: AuthSession = {
      mode: 'INSFORGE_LIVE',
      userId: 'uid-prep-a',
      role: 'ADMIN',
      linkedEntityId: 'ADM-A',
      displayName: 'Admin A',
      kelas: null,
      mustChangePassword: false,
      credentialState: 'ACTIVE',
      accessToken: makeSignedLookingJwt('uid-prep-a', '1'),
      refreshToken: 'rt-a',
      accessTokenExpiresAt: Date.now() + 3_600_000,
      emailMasked: true,
      isSyntheticPreview: false,
      isTeacher: false,
      isProctor: false,
      assignedMapel: [],
    };
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(prepSessA));
    const prepView = render(
      <AppProviders>
        <MemoryRouter>
          <AdminPrepPage section="dashboard" />
        </MemoryRouter>
      </AppProviders>
    );
    await waitFor(() => {
      expect(readinessCalls).toBe(3);
    });
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: SESSION_STORAGE_KEY,
        newValue: JSON.stringify({
          ...prepSessA,
          userId: 'uid-prep-b',
          linkedEntityId: 'ADM-B',
          accessToken: jwtB,
        }),
      })
    );
    await waitFor(() => {
      expect(readinessCalls).toBe(4);
    });
    prepView.unmount();
  });
});
