import { useState } from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  MONITORING_LEGEND_ITEMS,
  resolveMonitoringVisualStatus,
} from '@/lib/monitoringStatusModel';
import {
  clearAllScopedUiStates,
  readScopedUiState,
  writeScopedUiState,
  type ScopedUiContextKey,
} from '@/lib/scrollPreservation';
import { AccessibleTabs } from '@/components/ui/tabs';
import { SeatingLayoutGrid, type SeatCell } from '@/components/proctor/SeatingLayoutGrid';

describe('SL11 RC11 — Unified Monitoring Status Model (10 states + terminal precedence)', () => {
  const baseNow = Date.parse('2026-12-08T08:00:00.000Z');

  it('resolves all 10 semantic states deterministically without contradicting authoritative signals', () => {
    expect(
      resolveMonitoringVisualStatus({ status: 'NOT_STARTED', attemptStatus: 'NOT_STARTED', serverNowMs: baseNow }).code
    ).toBe('BELUM_MULAI');

    expect(
      resolveMonitoringVisualStatus({
        status: 'IN_PROGRESS',
        attemptStatus: 'IN_PROGRESS',
        lastHeartbeatAt: '2026-12-08T07:59:40.000Z',
        serverNowMs: baseNow,
      }).code
    ).toBe('SEDANG_MENGERJAKAN');

    expect(
      resolveMonitoringVisualStatus({
        status: 'GRACE_25S',
        attemptStatus: 'IN_PROGRESS',
        pendingGraceUntil: '2026-12-08T08:00:20.000Z',
        serverNowMs: baseNow,
      }).code
    ).toBe('PERINGATAN');

    expect(
      resolveMonitoringVisualStatus({
        status: 'NEED_REENTRY_CODE',
        attemptStatus: 'IN_PROGRESS',
        pendingReason: 'NEED_REENTRY_CODE',
        serverNowMs: baseNow,
      }).code
    ).toBe('BUTUH_BANTUAN');

    expect(
      resolveMonitoringVisualStatus({
        status: 'BLOCKED_VIOLATION',
        attemptStatus: 'IN_PROGRESS',
        isBlocked: true,
        pendingReason: 'VIOLATION_TOKEN_REQUIRED',
        violationCount: 3,
        serverNowMs: baseNow,
      }).code
    ).toBe('TERKUNCI');

    expect(
      resolveMonitoringVisualStatus({
        status: 'IN_PROGRESS',
        attemptStatus: 'IN_PROGRESS',
        lastHeartbeatAt: '2026-12-08T07:57:00.000Z', // 180s stale (>90s threshold)
        serverNowMs: baseNow,
      }).code
    ).toBe('KONEKSI_TERPUTUS');

    expect(
      resolveMonitoringVisualStatus({
        status: 'IN_PROGRESS',
        attemptStatus: 'IN_PROGRESS',
        authoritativeReconnecting: true,
        serverNowMs: baseNow,
      }).code
    ).toBe('MENGHUBUNGKAN_KEMBALI');

    expect(
      resolveMonitoringVisualStatus({ status: 'SUBMITTED', attemptStatus: 'SUBMITTED', serverNowMs: baseNow }).code
    ).toBe('SUDAH_SELESAI');

    expect(
      resolveMonitoringVisualStatus({ status: 'STOPPED', attemptStatus: 'STOPPED', serverNowMs: baseNow }).code
    ).toBe('DIHENTIKAN');

    expect(
      resolveMonitoringVisualStatus({
        clientDataStale: true,
        serverNowMs: baseNow,
      }).code
    ).toBe('DATA_KEDALUWARSA');

    const staleWithKnown = resolveMonitoringVisualStatus({
      status: 'NOT_STARTED',
      attemptStatus: 'NOT_STARTED',
      clientDataStale: true,
      serverNowMs: baseNow,
    });
    expect(staleWithKnown.code).toBe('BELUM_MULAI');
    expect(staleWithKnown.dimensions.freshness).toBe('STALE');

    expect(MONITORING_LEGEND_ITEMS).toHaveLength(5);
  });

  it('enforces strict terminal-state precedence over obsolete lock, grace, or stale heartbeat', () => {
    const submittedWithStaleFlags = resolveMonitoringVisualStatus({
      status: 'BLOCKED_VIOLATION',
      attemptStatus: 'SUBMITTED',
      isBlocked: true,
      pendingReason: 'VIOLATION_TOKEN_REQUIRED',
      pendingGraceUntil: '2026-12-08T08:00:20.000Z',
      lastHeartbeatAt: '2026-12-08T07:00:00.000Z',
      serverNowMs: baseNow,
    });
    expect(submittedWithStaleFlags.code).toBe('SUDAH_SELESAI');

    const timedOutWithStaleFlags = resolveMonitoringVisualStatus({
      status: 'NEED_REENTRY_CODE',
      attemptStatus: 'TIMED_OUT',
      isBlocked: true,
      lastHeartbeatAt: '2026-12-08T07:00:00.000Z',
      serverNowMs: baseNow,
    });
    expect(timedOutWithStaleFlags.code).toBe('SUDAH_SELESAI');

    const stoppedWithStaleFlags = resolveMonitoringVisualStatus({
      status: 'IN_PROGRESS',
      attemptStatus: 'STOPPED',
      isBlocked: true,
      isStopped: true,
      lastHeartbeatAt: '2026-12-08T07:00:00.000Z',
      serverNowMs: baseNow,
    });
    expect(stoppedWithStaleFlags.code).toBe('DIHENTIKAN');
  });
});

describe('SL11 RC11 — AccessibleTabs Scroll Preservation Fix', () => {
  it('never triggers scrollIntoView on parent rerender with fresh inline options array', () => {
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;

    function Host() {
      const [tick, setTick] = useState(0);
      const [tab, setTab] = useState<'a' | 'b'>('a');
      return (
        <div>
          <button type="button" onClick={() => setTick((t) => t + 1)}>
            Rerender {tick}
          </button>
          <AccessibleTabs
            ariaLabel="Tab uji"
            activeTab={tab}
            onTabChange={setTab}
            options={[
              { id: 'a', label: 'Tab A', badge: tick },
              { id: 'b', label: 'Tab B' },
            ]}
          />
        </div>
      );
    }

    render(<Host />);
    fireEvent.click(screen.getByRole('button', { name: /Rerender 0/i }));
    fireEvent.click(screen.getByRole('button', { name: /Rerender 1/i }));
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();

    // Switching tabs must still work via click & keyboard without vertical scrollIntoView
    const tabB = screen.getByRole('tab', { name: /Tab B/i });
    fireEvent.click(tabB);
    expect(tabB).toHaveAttribute('aria-selected', 'true');
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
  });
});

describe('SL11 RC11 — Live Interactive Seat Map (Nordic Navy Pure White)', () => {
  it('renders MEJA PENGAWAS, zero-padded stable seat numbers, animation toggle, and transition-only classes', () => {
    const baseSeats: SeatCell[] = [
      {
        key: 'p1',
        seatNumber: 1,
        nama: 'Adinda Kusuma',
        kelas: 'X-1',
        groupLabel: 'R01',
        statusLabel: 'Belum Mulai',
        tone: 'neutral',
        resolved: resolveMonitoringVisualStatus({ status: 'NOT_STARTED', attemptStatus: 'NOT_STARTED' }),
      },
      {
        key: 'p2',
        seatNumber: 2,
        nama: 'Bima Pratama',
        kelas: 'X-1',
        groupLabel: 'R01',
        statusLabel: 'Sedang Mengerjakan',
        tone: 'info',
        resolved: resolveMonitoringVisualStatus({ status: 'IN_PROGRESS', attemptStatus: 'IN_PROGRESS' }),
      },
    ];

    const { rerender, container } = render(<SeatingLayoutGrid seats={baseSeats} />);
    expect(screen.getByText('MEJA PENGAWAS')).toBeInTheDocument();
    expect(screen.getByText('01')).toBeInTheDocument();
    expect(screen.getByText('02')).toBeInTheDocument();

    // Initial render: zero transition classes
    expect(container.querySelector('.mas-seat-active-enter')).toBeNull();
    expect(container.querySelector('.mas-seat-attention-pulse')).toBeNull();

    // Rerender with identical status (unchanged poll): STILL zero transition replay
    rerender(<SeatingLayoutGrid seats={[...baseSeats]} />);
    expect(container.querySelector('.mas-seat-active-enter')).toBeNull();
    expect(container.querySelector('.mas-seat-attention-pulse')).toBeNull();

    // Transition p1 -> SEDANG_MENGERJAKAN & p2 -> TERKUNCI (seat numbers remain 01 and 02)
    const updatedSeats: SeatCell[] = [
      {
        ...baseSeats[0]!,
        statusLabel: 'Sedang Mengerjakan',
        tone: 'info',
        resolved: resolveMonitoringVisualStatus({ status: 'IN_PROGRESS', attemptStatus: 'IN_PROGRESS' }),
      },
      {
        ...baseSeats[1]!,
        statusLabel: 'Terkunci',
        tone: 'danger',
        resolved: resolveMonitoringVisualStatus({
          status: 'BLOCKED_VIOLATION',
          attemptStatus: 'IN_PROGRESS',
          isBlocked: true,
        }),
      },
    ];
    rerender(<SeatingLayoutGrid seats={updatedSeats} />);
    expect(container.querySelector('.mas-seat-active-enter')).not.toBeNull();
    expect(container.querySelector('.mas-seat-attention-pulse')).not.toBeNull();

    // Physical seat numbers remain 1 and 2 (no reordering/renumbering on status change)
    const items = container.querySelectorAll('li[data-seat-number]');
    expect(items[0]?.getAttribute('data-seat-number')).toBe('1');
    expect(items[1]?.getAttribute('data-seat-number')).toBe('2');

    // Next unchanged poll clears transition class
    rerender(<SeatingLayoutGrid seats={[...updatedSeats]} />);
    expect(container.querySelector('.mas-seat-active-enter')).toBeNull();
    expect(container.querySelector('.mas-seat-attention-pulse')).toBeNull();

    // Animation toggle turns data-seat-motion off
    const toggle = screen.getByRole('checkbox', { name: /Aktifkan animasi status denah kursi/i });
    fireEvent.click(toggle);
    expect(screen.getByTestId('seating-layout')).toHaveAttribute('data-seat-motion', 'off');
  });
});

describe('SL11 RC11 — Scoped Scroll & UI Preservation Hygiene', () => {
  beforeEach(() => {
    clearAllScopedUiStates();
  });

  it('scopes non-sensitive UI state by user/role/route/session/room and wipes cleanly on logout', () => {
    const ctxA: ScopedUiContextKey = {
      userId: 'PGW-01',
      role: 'PENGAWAS',
      routeKey: 'proctor-dashboard',
      sessionId: 'SESI-1',
      roomId: 'R01',
    };
    const ctxB: ScopedUiContextKey = {
      userId: 'ADMIN-01',
      role: 'ADMIN',
      routeKey: 'admin-monitoring',
      sessionId: 'SESI-1',
      roomId: 'ALL',
    };

    writeScopedUiState(ctxA, { scrollY: 420, viewMode: 'seat', seatCols: 6, animationsEnabled: false });
    writeScopedUiState(ctxB, { scrollY: 850, viewMode: 'list', pageIndex: 2 });

    expect(readScopedUiState(ctxA)).toMatchObject({ scrollY: 420, viewMode: 'seat', seatCols: 6, animationsEnabled: false });
    expect(readScopedUiState(ctxB)).toMatchObject({ scrollY: 850, viewMode: 'list', pageIndex: 2 });

    clearAllScopedUiStates();
    expect(readScopedUiState(ctxA)).toBeNull();
    expect(readScopedUiState(ctxB)).toBeNull();
  });
});

describe('SL11 RC11 — AdminLiveMonitoringPanel Single-RPC + Explicit Cross-Page Selection', () => {
  it('fetches monitoring via single rpc_get_admin_monitoring_snapshot and displays explicit page-scoped selection semantics', async () => {
    vi.resetModules();

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/rpc/rpc_get_admin_monitoring_snapshot')) {
        return new Response(
          JSON.stringify({
            sesi_id: 'SESI-RC11',
            period_id: 'PER-1',
            snapshot_revision: '2026-12-08T08:00:00.000Z',
            server_now: '2026-12-08T08:00:00.000Z',
            page: 1,
            page_size: 50,
            total_matching: 120,
            total_pages: 3,
            sessions: [
              {
                sesi_id: 'SESI-RC11',
                nama_sesi: 'Sesi Uji RC11',
                tanggal: '2026-12-08',
                jam_mulai: '07:30',
                jam_selesai: '09:30',
                durasi_menit: 120,
                status: 'AKTIF',
              },
            ],
            rooms: [
              {
                ruang_id: 'R01',
                nama_ruang: 'Ruang 01',
                kapasitas: 40,
                status: 'AKTIF',
              },
            ],
            summary: {
              total: 120,
              notStarted: 10,
              inProgress: 80,
              needHelp: 7,
              completed: 22,
              stopped: 1,
              totalViolations: 3,
            },
            participants: [
              {
                rowKey: 'SESI-RC11:R01:S001',
                peserta_id: 'P001',
                attempt_id: '11111111-1111-4111-8111-111111111111',
                sesi_id: 'SESI-RC11',
                nama_sesi: 'Sesi Uji RC11',
                ruang_id: 'R01',
                nama_ruang: 'Ruang 01',
                id_siswa: 'S001',
                nis: '20260001',
                nama: 'Peserta Satu',
                kelas: 'X-1',
                paket_id: 'PKT-1',
                nama_paket: 'Matematika X',
                mapel: 'Matematika',
                status: 'IN_PROGRESS',
                attempt_status: 'IN_PROGRESS',
                is_blocked: false,
                is_stopped: false,
                pending_reason: null,
                pending_grace_until: null,
                violation_count: 0,
                violation_tokens_used: 0,
                reentry_tokens_used: 0,
                started_at: '2026-12-08T07:30:00.000Z',
                submitted_at: null,
                last_heartbeat_at: '2026-12-08T07:59:50.000Z',
                latest_violation_summary: null,
              },
              {
                rowKey: 'SESI-RC11:R01:S002',
                peserta_id: 'P002',
                attempt_id: '22222222-2222-4222-8222-222222222222',
                sesi_id: 'SESI-RC11',
                nama_sesi: 'Sesi Uji RC11',
                ruang_id: 'R01',
                nama_ruang: 'Ruang 01',
                id_siswa: 'S002',
                nis: '20260002',
                nama: 'Peserta Dua',
                kelas: 'X-1',
                paket_id: 'PKT-1',
                nama_paket: 'Matematika X',
                mapel: 'Matematika',
                status: 'BLOCKED_VIOLATION',
                attempt_status: 'IN_PROGRESS',
                is_blocked: true,
                is_stopped: false,
                pending_reason: 'VIOLATION_TOKEN_REQUIRED',
                pending_grace_until: null,
                violation_count: 3,
                violation_tokens_used: 1,
                reentry_tokens_used: 0,
                started_at: '2026-12-08T07:30:00.000Z',
                submitted_at: null,
                last_heartbeat_at: '2026-12-08T07:59:45.000Z',
                latest_violation_summary: 'Pindah tab',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json', 'X-Mas-Monitoring-Cache': 'MISS' } }
        );
      }
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    vi.stubGlobal('fetch', fetchMock);

    const { AdminLiveMonitoringPanel } = await import('@/components/admin/AdminLiveMonitoringPanel');
    render(<AdminLiveMonitoringPanel accessToken="synthetic-admin-jwt" />);

    await waitFor(() => {
      expect(screen.getByText('Peserta Satu')).toBeInTheDocument();
      expect(screen.getByText('Peserta Dua')).toBeInTheDocument();
    });

    // Verify SINGLE RPC was called (no 11-request REST waterfall)
    const rpcCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('rpc_get_admin_monitoring_snapshot'));
    const restWaterfallCalls = fetchMock.mock.calls.filter(
      (c) => String(c[0]).includes('/records/exam_attempts') || String(c[0]).includes('/records/violation_logs')
    );
    expect(rpcCalls.length).toBeGreaterThanOrEqual(1);
    expect(restWaterfallCalls.length).toBe(0);

    // Explicit cross-page selection semantics
    const selectPageBtn = screen.getByRole('button', { name: /Pilih Halaman Ini/i });
    fireEvent.click(selectPageBtn);
    const scopeIndicator = screen.getByTestId('admin-selection-scope-indicator');
    expect(scopeIndicator).toHaveTextContent(/Terpilih \(halaman ini\): 2/i);
    expect(scopeIndicator).toHaveTextContent(/Cocok total: 120/i);

    // Pagination indicator shows total matching across pages
    expect(screen.getByText(/Halaman 1 \/ 3/i)).toBeInTheDocument();

    vi.unstubAllGlobals();
  });
});
