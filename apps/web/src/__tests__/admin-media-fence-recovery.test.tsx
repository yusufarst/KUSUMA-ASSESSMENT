import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminServerHealthPanel } from '@/components/admin/AdminServerHealthPanel';

function healthPayload(examState: 'INACTIVE' | 'ACTIVE' | 'UNKNOWN' = 'INACTIVE') {
  return {
    ok: true,
    serverNow: '2026-12-06T10:35:00Z',
    examState,
    runtime: {
      operationalAuthorization: 'UNVERIFIED',
      maintenanceMode: false,
      nodeVersion: 'v24.18.0',
      platform: 'linux',
      processUptimeSeconds: 120,
      processRssBytes: 64 * 1024 * 1024,
      processHeapUsedBytes: 32 * 1024 * 1024,
    },
    host: {
      cpuStatus: 'MEASURED',
      cpuUsagePercent: 12.5,
      cpuCores: 4,
      loadAvg1m: 0.25,
      loadAvg5m: 0.2,
      loadAvg15m: 0.15,
      memTotalBytes: 8 * 1024 * 1024 * 1024,
      memFreeBytes: 4 * 1024 * 1024 * 1024,
      memUsedBytes: 4 * 1024 * 1024 * 1024,
      memUsedPct: 50,
      swap: { status: 'UNAVAILABLE', swapTotalBytes: null, swapFreeBytes: null },
      uptimeSeconds: 3600,
    },
    disk: {
      status: 'AVAILABLE',
      freeInodes: 100000,
      totalBytes: 100 * 1024 * 1024 * 1024,
      freeBytes: 80 * 1024 * 1024 * 1024,
      usedBytes: 20 * 1024 * 1024 * 1024,
      usedPct: 20,
    },
    database: { status: 'OK', pingLatencyMs: 1.5, poolTotal: 2, poolIdle: 2, poolWaiting: 0 },
    media: {
      configured: true,
      status: 'OK',
      delivery: 'local',
      store: { objectCount: 12 },
      freeBytes: 1024 * 1024 * 1024,
      minFreeBytes: 64 * 1024 * 1024,
      journalPending: {},
      journalCorrupt: 0,
    },
    realtime: { activeStreams: 0, channels: 0, droppedEvents: 0 },
    hostSnapshot: { status: 'UNAVAILABLE', reason: 'NOT_CONFIGURED', collectedAt: null, ageSeconds: null, services: null, backup: null, tls: null, mounts: null },
  };
}

describe('AdminServerHealthPanel — Media Maintenance Fence Inspection & Recovery (A01/A09)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('displays clear fence status cleanly when no maintenance fence is active', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/admin/server-health')) {
          return new Response(JSON.stringify(healthPayload('INACTIVE')), { status: 200 });
        }
        if (url.includes('/api/media/reconcile/fence')) {
          return new Response(JSON.stringify({ ok: true, active: false, fence_id: null }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      })
    );

    render(<AdminServerHealthPanel accessToken="tok-adm-1" />);
    await screen.findByText(/Ringkasan layanan ujian/i);
    expect(screen.getByText(/Bersih \(tidak ada pengunci tertinggal\)/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Pulihkan Penanda Media/i })).toBeNull();
  });

  it('blocks takeover submit in UI when another Admin owner session is still ACTIVE', async () => {
    const fenceUuid = '11111111-1111-4111-8111-000000000101';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/admin/server-health')) {
          return new Response(JSON.stringify(healthPayload('UNKNOWN')), { status: 200 });
        }
        if (url.includes('/api/media/reconcile/fence')) {
          return new Response(
            JSON.stringify({
              ok: true,
              active: true,
              fence_id: fenceUuid,
              actor_session_active: true,
              owned_by_caller_session: false,
            }),
            { status: 200 }
          );
        }
        return new Response('{}', { status: 404 });
      })
    );

    render(<AdminServerHealthPanel accessToken="tok-adm-2" />);
    await screen.findByRole('button', { name: /Pulihkan Penanda Media/i });
    expect(screen.getAllByText(new RegExp(fenceUuid)).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: /Pulihkan Penanda Media/i }));

    expect(screen.getByText(/Sesi Pemilik Penanda Masih Aktif/i)).toBeTruthy();
    const submitBtn = screen.getByRole('button', { name: /Ya, Pulihkan & Selaraskan Media/i }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
  });

  it('submits confirmed takeover + X-Reauth-Password + Idempotency-Key when owner session is revoked', async () => {
    const fenceUuid = '22222222-2222-4222-8222-000000000202';
    let recoverCallHeaders: Record<string, string> | null = null;
    let recoverCallBody: Record<string, unknown> | null = null;
    let recovered = false;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/admin/server-health')) {
          return new Response(JSON.stringify(healthPayload(recovered ? 'INACTIVE' : 'UNKNOWN')), { status: 200 });
        }
        if (url.includes('/api/media/reconcile/fence')) {
          return new Response(
            JSON.stringify({
              ok: true,
              active: !recovered,
              fence_id: recovered ? null : fenceUuid,
              actor_session_active: false,
              owned_by_caller_session: false,
            }),
            { status: 200 }
          );
        }
        if (url.includes('/api/media/reconcile/recover')) {
          recoverCallHeaders = (init?.headers ?? {}) as Record<string, string>;
          recoverCallBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          recovered = true;
          return new Response(
            JSON.stringify({
              ok: true,
              recovered: true,
              mode: 'REVOKED_SESSION_TAKEOVER',
              examined: 3,
            }),
            { status: 200 }
          );
        }
        return new Response('{}', { status: 404 });
      })
    );

    render(<AdminServerHealthPanel accessToken="tok-adm-2" />);
    await screen.findByRole('button', { name: /Pulihkan Penanda Media/i });
    expect(screen.getAllByText(new RegExp(fenceUuid)).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: /Pulihkan Penanda Media/i }));

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.change(screen.getByLabelText(/Alasan Pemulihan/i), {
      target: { value: 'Worker media crash setelah sesi admin dicabut' },
    });
    fireEvent.change(screen.getByLabelText(/Konfirmasi Kata Sandi Admin/i), {
      target: { value: 'AdminSecret#2026' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Ya, Pulihkan & Selaraskan Media/i }));

    await waitFor(() => {
      expect(screen.getByText(/Penanda pemeliharaan media berhasil dipulihkan \(3 entri jurnal diperiksa\)/i)).toBeTruthy();
    });
    expect(recoverCallHeaders?.['X-Action-Confirmed']).toBe('true');
    expect(recoverCallHeaders?.['X-Reauth-Password']).toBe('AdminSecret#2026');
    expect(recoverCallHeaders?.['Idempotency-Key']).toBeTruthy();
    expect(recoverCallBody).toMatchObject({
      expected_fence_id: fenceUuid,
      takeover_revoked_session: true,
      _confirm: true,
    });
  });
});
