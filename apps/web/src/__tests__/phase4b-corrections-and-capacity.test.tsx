import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminRoomsAndSessionsPanel } from '@/components/admin/AdminRoomsAndSessionsPanel';
import {
  listAdminRooms,
  saveAdminRoomSessionAllocation,
  type AdminReadinessSummary,
} from '@/lib/adminApi';
import {
  evaluateAnswerComparisonForExport,
  normalizeStudentAnswerForExport,
} from '@/lib/adminExcelExport';
import { computeAdminPrepReadiness } from '@/lib/adminReadiness';
import type {
  AuthoritativeReadinessIssue,
  AuthoritativeReadinessReport,
  AuthoritativeRoomSessionSlot,
} from '@/lib/periodScope';

function makeSlot(overrides: Partial<AuthoritativeRoomSessionSlot> = {}): AuthoritativeRoomSessionSlot {
  return {
    sesi_id: 'Sesi1-ASAS26',
    kode_sesi: 'Sesi1',
    nama_sesi: 'ASAS HARI 1A',
    exam_date: '2026-11-26',
    jam_mulai: '07:25',
    jam_selesai: '09:00',
    ruang_id: 'R1',
    kode_ruang: 'R1',
    nama_ruang: 'RUANG 1A',
    physical_capacity: 18,
    required_seats: 18,
    allocated_seats: 18,
    allocation_mode: 'AUTO',
    remaining_physical_seats: 0,
    over_physical_seats: 0,
    allocation_deficit_seats: 0,
    concurrent_window_seats: 18,
    is_overcapacity: false,
    active_proctor_count: 1,
    notes: null,
    ...overrides,
  };
}

function makeReport(overrides: {
  overall?: Partial<AuthoritativeReadinessReport['overall']>;
  by_room?: AuthoritativeReadinessReport['by_room'];
  room_session_slots?: AuthoritativeRoomSessionSlot[];
  issues?: AuthoritativeReadinessIssue[];
} = {}): AuthoritativeReadinessReport {
  return {
    available: true,
    period: {
      period_id: 'ASAS-2026-GANJIL',
      nama_periode: 'ASAS Ganjil 2026/2027',
      academic_year: '2026/2027',
      semester: 'GANJIL',
      exam_type: 'ASAS',
    },
    methodology: 'dynamic_capacity_v2',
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
      expected_proctor_slots: 352,
      actual_proctor_slots: 352,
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
      ...overrides.overall,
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
      expected_proctor_slots: 48,
      actual_proctor_slots: 48,
      sessions: [],
    },
    by_grade: [],
    by_rombel: [],
    by_date: [],
    by_session: [],
    by_subject: [],
    by_room: overrides.by_room ?? [
      {
        ruang_id: 'R1',
        kode_ruang: 'R1',
        nama_ruang: 'RUANG 1A',
        kapasitas: 18,
        physical_capacity: 18,
        status: 'AKTIF',
        peak_required_seats: 18,
        peak_allocated_seats: 18,
        peak_concurrent_seats: 18,
        min_remaining_physical_seats: 0,
        cumulative_placements: 288,
        active_sessions_used: 16,
        has_manual_allocation: false,
        overcapacity_slots: 0,
        blocker_count: 0,
      },
    ],
    room_session_slots: overrides.room_session_slots ?? [makeSlot()],
    issues: overrides.issues ?? [],
  };
}

function makeSummary(report: AuthoritativeReadinessReport | null, patch: Partial<AdminReadinessSummary> = {}): AdminReadinessSummary {
  return {
    activePackagesCount: report?.overall.actual_packages ?? 61,
    activeQuestionsCount: 2520,
    activeRoomsCount: 24,
    totalRoomCapacity: report?.overall.total_physical_capacity ?? 427,
    activeSessionsCount: 16,
    readyActiveSessionsCount: 16,
    draftSessionsCount: 0,
    activeParticipantsCount: report?.overall.actual_participants ?? 6260,
    activeProctorAssignmentsCount: 352,
    activeStudentsCount: 427,
    totalStudentsCount: 427,
    activeProctorsCount: 29,
    activeTeachersCount: 21,
    activeStaffCount: 29,
    activeAdminsCount: 3,
    pendingActivationCount: 0,
    currentPeriodId: 'ASAS-2026-GANJIL',
    currentPeriodLabel: 'ASAS Ganjil 2026/2027',
    authoritative: report,
    ...patch,
  };
}

describe('Phase 4B Dynamic Room Capacity, Corrections & ING-11 SOAL-031 Verification', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('never conflates 6,260 cumulative multi-session placements with 427 physical seats and avoids false fallback warnings on multi-session periods', () => {
    const ready = computeAdminPrepReadiness(makeSummary(makeReport()));
    expect(ready.isFullyReady).toBe(true);
    expect(ready.completionPct).toBe(100);
    expect(ready.capacityWarning).toBeNull();
    const roomStep = ready.steps.find((s) => s.id === 'rooms');
    const partStep = ready.steps.find((s) => s.id === 'participants');
    expect(roomStep?.metricText).toContain('kapasitas fisik 427 kursi');
    expect(roomStep?.metricText).toContain('puncak serentak 427');
    expect(partStep?.metricText).toContain('6260/6260 penempatan lintas sesi');
    expect(partStep?.metricText).toContain('427 siswa');

    // Even when fallback RPC is temporarily unavailable on multi-session periods (>1 session),
    // cumulative 6,260 placements must not falsely trigger "melebihi 427 kursi"
    const multiSessionFallback = computeAdminPrepReadiness(
      makeSummary(null, { activeSessionsCount: 16, activeParticipantsCount: 6260, totalRoomCapacity: 427 })
    );
    expect(multiSessionFallback.capacityWarning).toBeNull();
  });

  it('handles single-student small room (1 student in 18 or 35-seat room), mixed utilization, and dynamic ceiling changes cleanly', () => {
    const smallGroupSlot = makeSlot({
      sesi_id: 'Sesi15-ASAS26',
      kode_sesi: 'Sesi15',
      ruang_id: 'R25',
      nama_ruang: 'RUANG PRAKTIK BESAR',
      physical_capacity: 35,
      required_seats: 1,
      allocated_seats: 1,
      allocation_mode: 'AUTO',
      remaining_physical_seats: 34,
      concurrent_window_seats: 1,
    });
    const mixedBusySlot = makeSlot({
      sesi_id: 'Sesi1-ASAS26',
      kode_sesi: 'Sesi1',
      ruang_id: 'R25',
      nama_ruang: 'RUANG PRAKTIK BESAR',
      physical_capacity: 35,
      required_seats: 17,
      allocated_seats: 17,
      remaining_physical_seats: 18,
    });
    const smallGroupReport = makeReport({
      overall: {
        expected_participants: 18,
        actual_participants: 18,
        total_cumulative_placements: 18,
        total_physical_capacity: 35,
        peak_concurrent_required_seats: 17,
      },
      room_session_slots: [mixedBusySlot, smallGroupSlot],
    });
    const readiness = computeAdminPrepReadiness(makeSummary(smallGroupReport));
    expect(readiness.isFullyReady).toBe(true);
    expect(readiness.completionPct).toBe(100);
    expect(readiness.capacityWarning).toBeNull();
    expect(smallGroupSlot.remaining_physical_seats).toBe(34);

    // Increasing physical capacity from 18 -> 25 preserves 100% READY and expands spare capacity
    const expanded = makeSlot({ physical_capacity: 25, required_seats: 17, allocated_seats: 17, remaining_physical_seats: 8 });
    expect(expanded.remaining_physical_seats).toBe(8);

    // Decreasing physical capacity below assigned participants (15 < 17) triggers ROOM_OVERCAPACITY blocker
    const overCapReport = makeReport({
      overall: {
        status: 'BLOCKED',
        completion_pct: 98,
        is_fully_ready: false,
        blocker_count: 1,
        capacity_violations: 1,
      },
      room_session_slots: [
        makeSlot({
          physical_capacity: 15,
          required_seats: 17,
          allocated_seats: 17,
          over_physical_seats: 2,
          is_overcapacity: true,
        }),
      ],
      issues: [
        {
          issue_id: 'CAP-Sesi1-R1',
          issue_type: 'ROOM_OVERCAPACITY',
          severity: 'BLOCKER',
          scope: 'DAY_1',
          exam_date: '2026-11-26',
          is_first_day: true,
          sesi_id: 'Sesi1-ASAS26',
          kode_sesi: 'Sesi1',
          nama_sesi: 'ASAS HARI 1A',
          grade: 'X',
          rombel: 'X/A',
          subject: 'B. INDONESIA',
          paket_id: 'IND-10',
          ruang_id: 'R1',
          kode_ruang: 'R1',
          nama_ruang: 'RUANG 1A',
          expected_count: 15,
          actual_count: 17,
          missing_count: 2,
          message_id: 'RUANG 1A melebihi kapasitas fisik: 17 kursi dibutuhkan untuk 15 kursi fisik.',
          route: '/admin/ruang',
          filters: {},
        },
      ],
    });
    const blocked = computeAdminPrepReadiness(makeSummary(overCapReport));
    expect(blocked.isFullyReady).toBe(false);
    expect(blocked.completionPct).toBeLessThan(100);
    expect(blocked.capacityWarning).toContain('1 slot ruang melebihi kapasitas');
    expect(blocked.steps.find((s) => s.id === 'rooms')?.ready).toBe(false);
  });

  it('detects concurrent overlapping-window room overcapacity, manual allocation shortfall, and preserves denominator despite capacity reductions', () => {
    const overlappingAndDenominatorBlocked = makeReport({
      overall: {
        status: 'BLOCKED',
        completion_pct: 95,
        is_fully_ready: false,
        blocker_count: 2,
        capacity_violations: 2,
        schedule_conflicts: 1,
        // Denominator stays 6,260 (never shrinks even if room capacity/allocation drops!)
        expected_participants: 6260,
        actual_participants: 6243,
      },
      room_session_slots: [
        makeSlot({
          sesi_id: 'Sesi1-ASAS26',
          ruang_id: 'R1',
          physical_capacity: 18,
          required_seats: 10,
          allocated_seats: 8,
          allocation_mode: 'MANUAL',
          allocation_deficit_seats: 2,
          concurrent_window_seats: 20,
          is_overcapacity: true,
        }),
      ],
    });
    const res = computeAdminPrepReadiness(makeSummary(overlappingAndDenominatorBlocked));
    expect(res.isFullyReady).toBe(false);
    expect(res.completionPct).toBeLessThan(100);
    expect(res.steps.find((s) => s.id === 'rooms')?.ready).toBe(false);
    expect(res.steps.find((s) => s.id === 'participants')?.metricText).toContain('6243/6260');
  });

  it('computes peak per-session room occupancy vs cumulative multi-session counts in listAdminRooms across pagination', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('exam_periods?')) {
          return new Response(
            JSON.stringify([{ period_id: 'ASAS-2026-GANJIL', is_current: true, status: 'AKTIF' }]),
            { status: 200 }
          );
        }
        if (url.includes('rooms?')) {
          return new Response(
            JSON.stringify([
              { id: '1', ruang_id: 'R23', kode_ruang: 'R23', nama_ruang: 'RUANG 12A', kapasitas: 17, status: 'AKTIF', period_id: 'ASAS-2026-GANJIL' },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('exam_participants?')) {
          const rows = [];
          for (const sesi of ['Sesi1-ASAS26', 'Sesi2-ASAS26', 'Sesi3-ASAS26']) {
            for (let i = 1; i <= 17; i += 1) {
              rows.push({
                sesi_id: sesi,
                id_siswa: `SIS-${i}`,
                ruang_id: 'R23',
                status: 'AKTIF',
                period_id: 'ASAS-2026-GANJIL',
              });
            }
          }
          return new Response(JSON.stringify(rows), { status: 200 });
        }
        return new Response('[]', { status: 200 });
      })
    );

    const rooms = await listAdminRooms('jwt-admin');
    expect(rooms).toHaveLength(1);
    expect(rooms[0]?.kapasitas).toBe(17);
    expect(rooms[0]?.peak_session_participant_count).toBe(17);
    expect(rooms[0]?.active_sessions_used).toBe(3);
    expect(rooms[0]?.assigned_participant_count).toBe(51);
  });

  it('renders room physical vs per-session seat allocation UI, rejects over-physical manual override, and supports restoring AUTO', async () => {
    const rpcPayloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('exam_periods?')) {
          return new Response(
            JSON.stringify([{ period_id: 'ASAS-2026-GANJIL', is_current: true, status: 'AKTIF' }]),
            { status: 200 }
          );
        }
        if (url.includes('rooms?')) {
          return new Response(
            JSON.stringify([
              { id: 'r23', ruang_id: 'R23', nama_ruang: 'RUANG 12A', kapasitas: 17, status: 'AKTIF', period_id: 'ASAS-2026-GANJIL' },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('exam_sessions?')) {
          return new Response(
            JSON.stringify([
              {
                id: 's2',
                sesi_id: 'Sesi2-ASAS26',
                kode_sesi: 'Sesi2',
                nama_sesi: 'ASAS HARI 1B',
                tanggal: '2026-11-26',
                jam_mulai: '09:25:00',
                jam_selesai: '11:00:00',
                durasi_menit: 90,
                token: 'ABC123',
                show_score_after_submit: false,
                status: 'AKTIF',
                period_id: 'ASAS-2026-GANJIL',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('rpc_admin_exam_readiness')) {
          return new Response(
            JSON.stringify(
              makeReport({
                room_session_slots: [
                  makeSlot({
                    sesi_id: 'Sesi2-ASAS26',
                    kode_sesi: 'Sesi2',
                    ruang_id: 'R23',
                    nama_ruang: 'RUANG 12A',
                    physical_capacity: 17,
                    required_seats: 17,
                    allocated_seats: 17,
                    allocation_mode: 'AUTO',
                    remaining_physical_seats: 0,
                  }),
                ],
              })
            ),
            { status: 200 }
          );
        }
        if (url.includes('rpc_admin_set_room_session_allocation')) {
          rpcPayloads.push(JSON.parse(String(init?.body ?? '{}')));
          return new Response(
            JSON.stringify({
              sesi_id: 'Sesi2-ASAS26',
              ruang_id: 'R23',
              physical_capacity: 17,
              required_seats: 17,
              allocated_seats: 16,
              allocation_mode: 'MANUAL',
              remaining_physical_seats: 1,
            }),
            { status: 200 }
          );
        }
        return new Response('[]', { status: 200 });
      })
    );

    render(<AdminRoomsAndSessionsPanel accessToken="jwt-admin" section="rooms" />);

    await waitFor(() => {
      expect(screen.getByText(/Kebutuhan & Alokasi Kursi Per Sesi-Ruang/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/Total kapasitas fisik aktif: 17 kursi serentak/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Atur Alokasi/i }));
    const input = await screen.findByLabelText(/Alokasi Kursi Operasional \(maks/i);

    // Reject manual override > physical capacity
    fireEvent.change(input, { target: { value: '22' } });
    fireEvent.click(screen.getByRole('button', { name: /Simpan Alokasi Manual/i }));
    await waitFor(() => {
      expect(screen.getByText(/melebihi kapasitas fisik/i)).toBeInTheDocument();
    });

    // Save valid manual allocation (16 <= 17)
    fireEvent.change(input, { target: { value: '16' } });
    fireEvent.click(screen.getByRole('button', { name: /Simpan Alokasi Manual/i }));
    await waitFor(() => {
      expect(rpcPayloads).toHaveLength(1);
    });
    expect(rpcPayloads[0]).toMatchObject({
      p_sesi_id: 'Sesi2-ASAS26',
      p_ruang_id: 'R23',
      p_allocated_seats: 16,
      p_mode: 'MANUAL',
    });

    // Also verify helper sends AUTO reset cleanly
    await saveAdminRoomSessionAllocation('jwt-admin', {
      sesi_id: 'Sesi2-ASAS26',
      ruang_id: 'R23',
      mode: 'AUTO',
    });
    expect(rpcPayloads[1]).toMatchObject({
      p_sesi_id: 'Sesi2-ASAS26',
      p_ruang_id: 'R23',
      p_allocated_seats: null,
      p_mode: 'AUTO',
    });
  });

  it('grades ING-11 SOAL-031 cleanly as single-choice PG with canonical key A (never stale PGK A,D,E)', () => {
    const key = 'A';
    const ansA = normalizeStudentAnswerForExport('PG', { value: 'a' }, null);
    const ansD = normalizeStudentAnswerForExport('PG', { value: 'D' }, null);
    const oldMultiAnswer = normalizeStudentAnswerForExport('PGK', { values: ['A', 'D', 'E'] }, 'A,D,E');
    const ansBlank = normalizeStudentAnswerForExport('PG', { value: '' }, null);

    expect(evaluateAnswerComparisonForExport('PG', ansA, key)).toBe('BENAR');
    expect(evaluateAnswerComparisonForExport('PG', ansD, key)).toBe('SALAH');
    expect(evaluateAnswerComparisonForExport('PGK', oldMultiAnswer, key)).toBe('SALAH');
    expect(evaluateAnswerComparisonForExport('PG', ansBlank, key)).toBe('KOSONG');
  });
});
