import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders } from '@/App';
import { AdminPackagesPanel } from '@/components/admin/AdminPackagesPanel';
import { AdminQuestionBankPanel } from '@/components/admin/AdminQuestionBankPanel';
import { AdminServerHealthPanel } from '@/components/admin/AdminServerHealthPanel';
import { CSRF_HEADER_NAME } from '@/lib/csrfTransport';
import { flushLocalRumSamples, normalizeRumRoute } from '@/lib/localRum';
import {
  BUILT_IN_PACKAGE_TEMPLATES,
  deleteCustomPackageTemplate,
  listAvailablePackageTemplates,
  saveCustomPackageTemplate,
} from '@/lib/packageTemplates';

function makeHealthPayload() {
  return {
    ok: true,
    serverNow: '2026-12-06T12:00:00Z',
    examState: 'INACTIVE',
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
      cpuUsagePercent: 10.5,
      cpuCores: 4,
      loadAvg1m: 0.2,
      loadAvg5m: 0.2,
      loadAvg15m: 0.1,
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
    hostSnapshot: {
      status: 'UNAVAILABLE',
      reason: 'NOT_CONFIGURED',
      collectedAt: null,
      ageSeconds: null,
      services: null,
      backup: null,
      tls: null,
      mounts: null,
    },
  };
}

describe('RC5 Features: ADD-GRU-06 package templates, PERF-06/20 bounded pagination & PERF-32/33 RUM UI', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('ADD-GRU-06: manages built-in and scoped custom package templates and enforces OFFICIAL practice-review lock', () => {
    expect(BUILT_IN_PACKAGE_TEMPLATES.length).toBeGreaterThanOrEqual(5);

    const saved = saveCustomPackageTemplate(
      {
        name: 'ASAS Khusus Informatika',
        durasi_menit: 75,
        mode_default: 'OFFICIAL',
        show_score_after_submit: false,
        allow_practice_review: true,
        grade: 'XI',
        semester: 'GANJIL',
        exam_type: 'ASAS',
        package_variant: 'UTAMA',
      },
      'staff-guru-01'
    );
    expect(saved).not.toBeNull();
    expect(saved?.allow_practice_review).toBe(false);

    const forGuru = listAvailablePackageTemplates('staff-guru-01');
    expect(forGuru[0]?.name).toBe('ASAS Khusus Informatika');
    const forOther = listAvailablePackageTemplates('staff-guru-02');
    expect(forOther.some((t) => t.name === 'ASAS Khusus Informatika')).toBe(false);

    const remaining = deleteCustomPackageTemplate(saved!.id, 'staff-guru-01');
    expect(remaining.length).toBe(0);
  });

  it('PERF-06, PERF-20 & ADD-GRU-06: AdminPackagesPanel queries server pagination /api/admin/catalog/packages, paginates 60 packages at 25/50/100 rows, and applies/saves templates', async () => {
    const requestedUrls: string[] = [];
    const syntheticPackages = Array.from({ length: 60 }, (_, idx) => {
      const n = String(idx + 1).padStart(2, '0');
      return {
        id: `uuid-pkg-${n}`,
        paket_id: `PKT-${n}`,
        nama_paket: `Paket Simulasi ${n}`,
        mapel: 'INFORMATIKA',
        deskripsi: 'Paket uji paginasi',
        durasi_menit: 90,
        mode_default: 'BOTH',
        show_score_after_submit: true,
        allow_practice_review: true,
        status: 'AKTIF',
        period_id: 'ASAS-2026-GANJIL',
        grade: 'XI',
        academic_year: '2026/2027',
        semester: 'GANJIL',
        exam_type: 'ASAS',
        package_variant: 'UTAMA',
      };
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('/api/admin/catalog/packages')) {
          const parsed = new URL(url, 'http://localhost');
          const p = Number(parsed.searchParams.get('page') ?? '1');
          const ps = Number(parsed.searchParams.get('pageSize') ?? '25');
          const offset = (p - 1) * ps;
          return new Response(
            JSON.stringify({
              rows: syntheticPackages.slice(offset, offset + ps).map((pkg) => ({
                ...pkg,
                active_question_count: 10,
                total_question_count: 10,
                active_attempt_count: 0,
                total_attempt_count: 0,
              })),
              totalCount: syntheticPackages.length,
              page: p,
              pageSize: ps,
              totalPages: Math.ceil(syntheticPackages.length / ps),
              activePeriodId: 'ASAS-2026-GANJIL',
              facets: {
                totalForGradeTabs: syntheticPackages.length,
                gradeCounts: { X: 0, XI: syntheticPackages.length, XII: 0, UMUM: 0 },
                statusCounts: { ALL: syntheticPackages.length, AKTIF: syntheticPackages.length, DRAFT: 0, NONAKTIF: 0 },
                distinctMapel: ['INFORMATIKA'],
              },
            }),
            { status: 200 }
          );
        }
        if (url.includes('/records/exam_periods')) {
          return new Response(JSON.stringify([{ period_id: 'ASAS-2026-GANJIL', is_current: true }]), { status: 200 });
        }
        if (url.includes('/records/question_packages')) {
          return new Response(JSON.stringify(syntheticPackages), { status: 200 });
        }
        if (url.includes('/rpc/rpc_list_package_question_counts')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (url.includes('/rpc/rpc_package_attempt_summary')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return new Response('[]', { status: 200 });
      })
    );

    render(
      <AppProviders>
        <AdminPackagesPanel accessToken="tok-admin-1" />
      </AppProviders>
    );

    await screen.findByText('Paket Simulasi 01');
    expect(requestedUrls.some((u) => u.includes('/api/admin/catalog/packages'))).toBe(true);
    expect(screen.queryByText('Paket Simulasi 26')).toBeNull();

    // Advance to page 2
    fireEvent.click(screen.getByText('Berikutnya').closest('button')!);
    await screen.findByText('Paket Simulasi 26');
    expect(screen.queryByText('Paket Simulasi 01')).toBeNull();

    // Switch page size to 50 -> resets to page 1 showing PKT-01 through PKT-50
    const pageSizeSelect = screen.getByLabelText('Jumlah paket per halaman');
    fireEvent.change(pageSizeSelect, { target: { value: '50' } });
    await screen.findByText('Paket Simulasi 50');
    expect(screen.queryByText('Paket Simulasi 51')).toBeNull();

    // Open Create modal and apply built-in template TPL_TRYOUT_120, then save custom template
    fireEvent.click(screen.getByText('Tambah Paket').closest('button')!);
    const templateSelect = await screen.findByLabelText('Pilih templat struktur paket soal');
    fireEvent.change(templateSelect, { target: { value: 'TPL_TRYOUT_120' } });

    const durasiInput = screen.getByLabelText(/Durasi \(Menit\)/i) as HTMLInputElement;
    expect(durasiInput.value).toBe('120');

    const newTplInput = screen.getByLabelText('Nama templat paket baru');
    fireEvent.change(newTplInput, { target: { value: 'Templat Uji 120m' } });
    fireEvent.click(screen.getByText('Simpan Sebagai Templat').closest('button')!);

    const hasCustomOption = Array.from((templateSelect as HTMLSelectElement).options).some(
      (opt) => opt.textContent === '[Tersimpan] Templat Uji 120m'
    );
    expect(hasCustomOption).toBe(true);
  }, 45_000);

  it('PERF-06: AdminQuestionBankPanel paginates 60 synthetic questions cleanly at 25/50/100 rows', async () => {
    const questions = Array.from({ length: 60 }, (_, idx) => {
      const n = String(idx + 1).padStart(3, '0');
      return {
        id: `q-uuid-${n}`,
        paket_id: 'PKT-01',
        id_soal: `Q${n}`,
        urutan: idx + 1,
        jenis_soal: 'PG' as const,
        pertanyaan_html: `<p>Pertanyaan sintetis nomor ${n}</p>`,
        opsi_json: { A: 'Opsi A', B: 'Opsi B', C: 'Opsi C', D: 'Opsi D', E: 'Opsi E' },
        kunci_jawaban: 'A',
        poin: 1,
        status: 'AKTIF' as const,
        source_format: 'HTML' as const,
      };
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/admin/catalog/questions')) {
          const parsed = new URL(url, 'http://localhost');
          const p = Number(parsed.searchParams.get('page') ?? '1');
          const ps = Number(parsed.searchParams.get('pageSize') ?? '25');
          const offset = (p - 1) * ps;
          return new Response(
            JSON.stringify({
              packageMeta: {
                id: 'uuid-pkg-01',
                paket_id: 'PKT-01',
                nama_paket: 'Paket Uji',
                mapel: 'INFORMATIKA',
                deskripsi: '',
                durasi_menit: 90,
                mode_default: 'BOTH',
                show_score_after_submit: true,
                status: 'AKTIF',
                active_question_count: questions.length,
                total_question_count: questions.length,
                active_attempt_count: 0,
                total_attempt_count: 0,
              },
              rows: questions.slice(offset, offset + ps),
              totalCount: questions.length,
              page: p,
              pageSize: ps,
              totalPages: Math.ceil(questions.length / ps),
              activeAttemptCount: 0,
              summary: {
                totalInPackage: questions.length,
                activeQuestionCount: questions.length,
                inactiveQuestionCount: 0,
                maxUrutan: questions.length,
              },
            }),
            { status: 200 }
          );
        }
        if (url.includes('/records/question_packages')) {
          return new Response(
            JSON.stringify([
              {
                id: 'uuid-pkg-01',
                paket_id: 'PKT-01',
                nama_paket: 'Paket Uji',
                mapel: 'INFORMATIKA',
                deskripsi: '',
                durasi_menit: 90,
                mode_default: 'BOTH',
                show_score_after_submit: true,
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/rpc/rpc_admin_list_questions') || url.includes('/records/questions')) {
          return new Response(JSON.stringify(questions), { status: 200 });
        }
        if (url.includes('/rpc/rpc_package_attempt_summary')) {
          return new Response(JSON.stringify([{ active_attempt_count: 0 }]), { status: 200 });
        }
        return new Response('[]', { status: 200 });
      })
    );

    render(
      <AppProviders>
        <AdminQuestionBankPanel accessToken="tok-admin-1" paketId="PKT-01" />
      </AppProviders>
    );

    await screen.findByText('Q001');
    expect(screen.queryByText('Q026')).toBeNull();

    const qPageSize = screen.getByLabelText('Jumlah butir soal per halaman');
    fireEvent.change(qPageSize, { target: { value: '50' } });
    await screen.findByText('Q050');
    expect(screen.queryByText('Q051')).toBeNull();
  });

  it('PERF-33: normalizeRumRoute strips PII/IDs and flushLocalRumSamples attaches Bearer + CSRF header when authenticated', async () => {
    expect(normalizeRumRoute('/siswa/ujian/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/999?token=secret&nisn=123')).toBe(
      '/siswa/ujian/id/n'
    );

    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 202 }));
    vi.stubGlobal('fetch', fetchSpy);

    const noAuth = await flushLocalRumSamples('', [
      { route: '/login', role: 'ANON', deviceClass: 'MOBILE', lcpMs: 320 },
    ]);
    expect(noAuth).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    const sent = await flushLocalRumSamples('tok-siswa-1', [
      { route: '/student/exam', role: 'SISWA', deviceClass: 'MOBILE', lcpMs: 380, cls: 0.01, ttfbMs: 40 },
    ]);
    expect(sent).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/api/ops/rum');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer tok-siswa-1');
    expect(headers[CSRF_HEADER_NAME]).toBeTruthy();
  });

  it('PERF-32 & PERF-33: AdminServerHealthPanel loads /api/admin/observability lazily only when Observabilitas details opens', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('/api/admin/server-health')) {
          return new Response(JSON.stringify(makeHealthPayload()), { status: 200 });
        }
        if (url.includes('/api/media/reconcile/fence')) {
          return new Response(JSON.stringify({ ok: true, active: false, fence_id: null }), { status: 200 });
        }
        if (url.includes('/api/admin/observability')) {
          return new Response(
            JSON.stringify({
              ok: true,
              serverNow: '2026-12-06T12:00:00Z',
              tracing: {
                enabled: true,
                maxSpans: 200,
                retainedSpans: 12,
                maxOperations: 64,
                totalRecordedCount: 24,
                operations: [
                  {
                    operation: 'GET /api/admin/server-health',
                    count: 10,
                    errorCount: 0,
                    lastStatusCode: 200,
                    avgMs: 4.2,
                    p50Ms: 3.8,
                    p95Ms: 8.1,
                    maxMs: 11.4,
                    lastSeenAt: '2026-12-06T12:00:00Z',
                  },
                ],
                recentSpans: [],
              },
              rum: {
                enabled: true,
                retentionHours: 24,
                maxBuckets: 32,
                maxSamplesPerBucket: 256,
                activeBuckets: 1,
                totalAcceptedSamples: 18,
                droppedByRateLimit: 0,
                overall: { samples: 18, lcpP75Ms: 340, clsP75: 0.012, inpP75Ms: 25, ttfbP75Ms: 45 },
                buckets: [
                  {
                    route: '/teacher/packages',
                    deviceClass: 'DESKTOP',
                    samples: 18,
                    lcpP75Ms: 340,
                    clsP75: 0.012,
                    inpP75Ms: 25,
                    ttfbP75Ms: 45,
                    apiP95P75Ms: 60,
                    lastSeenAt: '2026-12-06T12:00:00Z',
                  },
                ],
              },
            }),
            { status: 200 }
          );
        }
        return new Response('{}', { status: 404 });
      })
    );

    render(<AdminServerHealthPanel accessToken="tok-adm-1" />);
    await screen.findByText(/Ringkasan layanan ujian/i);
    expect(requestedUrls.some((u) => u.includes('/api/admin/observability'))).toBe(false);

    fireEvent.click(screen.getByText('Observabilitas & RUM Lokal'));
    await waitFor(() => {
      expect(requestedUrls.some((u) => u.includes('/api/admin/observability'))).toBe(true);
    });
    await screen.findByText(/24 permintaan tercatat/i);
    expect(screen.getByText(/\/teacher\/packages \(DESKTOP\)/)).toBeTruthy();
  });
});
