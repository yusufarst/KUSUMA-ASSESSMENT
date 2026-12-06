import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders } from '@/App';
import { AdminPackagesPanel } from '@/components/admin/AdminPackagesPanel';
import { AdminQuestionBankPanel } from '@/components/admin/AdminQuestionBankPanel';
import { RoleShell } from '@/components/layout/RoleShell';
import { listAdminPackages, listAdminPackagesPaginated, listAdminQuestionsPaginated } from '@/lib/adminApi';
import { LoginPage } from '@/pages/LoginPage';

function makePackages(total: number) {
  return Array.from({ length: total }, (_, idx) => {
    const num = String(idx + 1).padStart(4, '0');
    return {
      id: `pkg-uuid-${num}`,
      paket_id: `PKT-${num}`,
      nama_paket: `Paket Skala Besar ${num}`,
      mapel: idx % 2 === 0 ? 'INFORMATIKA' : 'MATEMATIKA',
      deskripsi: 'Uji paginasi server 1050',
      durasi_menit: 90,
      mode_default: 'BOTH' as const,
      show_score_after_submit: true,
      allow_practice_review: false,
      status: idx % 5 === 0 ? ('DRAFT' as const) : ('AKTIF' as const),
      period_id: 'PERIODE-AKTIF',
      grade: (['X', 'XI', 'XII'] as const)[idx % 3]!,
      academic_year: '2026/2027',
      semester: 'GANJIL' as const,
      exam_type: 'ASAS',
      package_variant: 'UTAMA',
      active_question_count: 20,
      total_question_count: 20,
      active_attempt_count: 0,
      total_attempt_count: 0,
    };
  });
}

function makeQuestions(total: number) {
  return Array.from({ length: total }, (_, idx) => {
    const num = String(idx + 1).padStart(4, '0');
    return {
      id: `q-uuid-${num}`,
      package_id: 'pkg-uuid-0001',
      paket_id: 'PKT-0001',
      id_soal: `Q-${num}`,
      urutan: idx + 1,
      jenis_soal: idx % 10 === 0 ? ('PGK' as const) : ('PG' as const),
      pertanyaan_html: `<p>Pertanyaan skala besar nomor ${num}</p>`,
      opsi_a: 'A',
      opsi_b: 'B',
      opsi_c: 'C',
      opsi_d: 'D',
      opsi_e: 'E',
      kunci_jawaban: 'A',
      media_keys: [],
      poin: 1,
      status: idx >= 1000 ? ('NONAKTIF' as const) : ('AKTIF' as const),
      created_at: '2026-12-06T00:00:00Z',
      updated_at: '2026-12-06T00:00:00Z',
    };
  });
}

function getButtonByText(label: string | RegExp): HTMLButtonElement {
  const matches = screen.getAllByText(label);
  for (const el of matches) {
    const btn = el.closest('button');
    if (btn) return btn as HTMLButtonElement;
  }
  throw new Error(`Tombol dengan teks ${String(label)} tidak ditemukan.`);
}

describe('RC6 Regressions: True Server-Side Pagination (>1000 rows), Cross-Page Selection & CLS Layout Guards', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('handles >1050 packages in AdminPackagesPanel via /api/admin/catalog/packages (page 1 -> page 42 PKT-1050, cross-page bulk action, filter resets selection)', async () => {
    const all1050 = makePackages(1050);
    const bulkPatchedIn: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/admin/catalog/packages')) {
          const parsed = new URL(url, 'http://localhost');
          const page = Number(parsed.searchParams.get('page') ?? '1');
          const pageSize = Number(parsed.searchParams.get('pageSize') ?? '25');
          const grade = parsed.searchParams.get('grade') ?? 'ALL';
          const status = parsed.searchParams.get('status') ?? 'ALL';
          const search = (parsed.searchParams.get('search') ?? '').trim().toLowerCase();

          let list = all1050;
          if (search) {
            list = list.filter((p) => p.paket_id.toLowerCase().includes(search) || p.nama_paket.toLowerCase().includes(search));
          }
          const gCounts = {
            X: list.filter((p) => p.grade === 'X').length,
            XI: list.filter((p) => p.grade === 'XI').length,
            XII: list.filter((p) => p.grade === 'XII').length,
            UMUM: 0,
          };
          const afterGrade = grade === 'ALL' ? list : list.filter((p) => p.grade === grade);
          const sCounts = {
            ALL: afterGrade.length,
            AKTIF: afterGrade.filter((p) => p.status === 'AKTIF').length,
            DRAFT: afterGrade.filter((p) => p.status === 'DRAFT').length,
            NONAKTIF: 0,
          };
          const finalRows = status === 'ALL' ? afterGrade : afterGrade.filter((p) => p.status === status);
          const offset = (page - 1) * pageSize;

          return new Response(
            JSON.stringify({
              rows: finalRows.slice(offset, offset + pageSize),
              totalCount: finalRows.length,
              page,
              pageSize,
              totalPages: Math.max(1, Math.ceil(finalRows.length / pageSize)),
              activePeriodId: 'PERIODE-AKTIF',
              facets: {
                totalForGradeTabs: list.length,
                gradeCounts: gCounts,
                statusCounts: sCounts,
                distinctMapel: ['INFORMATIKA', 'MATEMATIKA'],
              },
            }),
            { status: 200 }
          );
        }

        if (url.includes('/records/exam_periods')) {
          return new Response(JSON.stringify([{ period_id: 'PERIODE-AKTIF', is_current: true }]), { status: 200 });
        }
        if (url.includes('/records/question_packages')) {
          if (init?.method === 'PATCH') {
            bulkPatchedIn.push(decodeURIComponent(url));
            return new Response(null, { status: 204 });
          }
          const parsed = new URL(url, 'http://localhost');
          const paketFilter = parsed.searchParams.get('paket_id');
          if (paketFilter?.startsWith('in.(') && paketFilter.endsWith(')')) {
            const want = new Set(paketFilter.slice(4, -1).split(','));
            return new Response(JSON.stringify(all1050.filter((p) => want.has(p.paket_id))), { status: 200 });
          }
          const limit = Number(parsed.searchParams.get('limit') ?? '200');
          const offset = Number(parsed.searchParams.get('offset') ?? '0');
          return new Response(JSON.stringify(all1050.slice(offset, offset + limit)), { status: 200 });
        }
        if (url.includes('/rpc/rpc_list_package_question_counts') || url.includes('/rpc/rpc_package_attempt_summary')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { p_paket_ids?: string[] };
          const ids = body.p_paket_ids ?? [];
          expect(ids.length).toBeLessThanOrEqual(250);
          return new Response(
            JSON.stringify(
              ids.map((id) => ({
                paket_id: id,
                active_question_count: 20,
                total_question_count: 20,
                active_attempt_count: 0,
                total_attempt_count: 0,
              }))
            ),
            { status: 200 }
          );
        }
        return new Response('[]', { status: 200 });
      })
    );

    render(
      <AppProviders>
        <AdminPackagesPanel accessToken="tok-adm-1" />
      </AppProviders>
    );

    await screen.findByText('Paket Skala Besar 0001');
    expect(getButtonByText('Semua Jenjang (1050)')).toBeTruthy();

    // 1. Cross-page bulk action at fast pageSize=25 (page 1 PKT-0001 + page 2 PKT-0026)
    fireEvent.click(screen.getByLabelText('Pilih paket Paket Skala Besar 0001'));
    const nextP2Btn = getButtonByText('Berikutnya');
    await waitFor(() => {
      expect(nextP2Btn.disabled).toBe(false);
    });
    fireEvent.click(nextP2Btn);
    await screen.findByText('Paket Skala Besar 0026');
    fireEvent.click(screen.getByLabelText('Pilih paket Paket Skala Besar 0026'));
    expect((await screen.findAllByText(/2\s+paket soal\s+terpilih/i)).length).toBeGreaterThanOrEqual(1);
    fireEvent.click(getButtonByText('Jadikan DRAFT'));
    fireEvent.click(await screen.findByText('Ya, Ubah ke DRAFT'));
    await waitFor(() => {
      expect(bulkPatchedIn.some((u) => u.includes('PKT-0001') && u.includes('PKT-0026'))).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryAllByText(/2\s+paket soal\s+terpilih/i)).toHaveLength(0);
    });

    // 2. Changing filter resets selection safely
    fireEvent.click(screen.getByLabelText('Pilih paket Paket Skala Besar 0026'));
    expect((await screen.findAllByText(/1\s+paket soal\s+terpilih/i)).length).toBeGreaterThanOrEqual(1);
    fireEvent.click(getButtonByText(/Kelas X/i));
    await waitFor(() => {
      expect(screen.queryAllByText(/paket soal\s+terpilih/i)).toHaveLength(0);
    });
    fireEvent.click(getButtonByText('Semua Jenjang (1050)'));
    await screen.findByText('Paket Skala Besar 0001');

    // 3. Jump to last page via pageSize=100 -> page 11 shows PKT-1050 (unreachable under old limit=500)
    fireEvent.change(screen.getByLabelText('Jumlah paket per halaman'), { target: { value: '100' } });
    await screen.findByText('Paket Skala Besar 0100');
    for (let i = 1; i < 11; i += 1) {
      const nextBtn = getButtonByText('Berikutnya');
      await waitFor(() => {
        expect(nextBtn.disabled).toBe(false);
      });
      fireEvent.click(nextBtn);
      await screen.findByText(`Paket Skala Besar ${String(i * 100 + 1).padStart(4, '0')}`);
    }
    await screen.findByText('Paket Skala Besar 1050');
    expect(
      screen.getByText((_content, node) => node?.tagName === 'P' && /Halaman\s*11\s*dari\s*11\s*\(1050 paket soal\)/.test(node.textContent ?? ''))
    ).toBeTruthy();

    // 4. Confirm direct paginated page=42 & full listAdminPackages both expose record 1050 without 500-cap pruning
    const page42 = await listAdminPackagesPaginated('tok-adm-1', { page: 42, pageSize: 25 });
    expect(page42.totalPages).toBe(42);
    expect(page42.totalCount).toBe(1050);
    expect(page42.rows[page42.rows.length - 1]?.paket_id).toBe('PKT-1050');

    const fullList = await listAdminPackages('tok-adm-1');
    expect(fullList).toHaveLength(1050);
    expect(fullList[1049]!.paket_id).toBe('PKT-1050');
  }, 45_000);

  it('handles >1050 questions in AdminQuestionBankPanel with zero refetch on checkbox toggle and accurate cross-page active guard', async () => {
    const all1050 = makeQuestions(1050);
    let questionApiCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/admin/catalog/questions')) {
          questionApiCalls += 1;
          const parsed = new URL(url, 'http://localhost');
          const page = Number(parsed.searchParams.get('page') ?? '1');
          const pageSize = Number(parsed.searchParams.get('pageSize') ?? '25');
          const offset = (page - 1) * pageSize;
          return new Response(
            JSON.stringify({
              packageMeta: {
                id: 'pkg-uuid-0001',
                paket_id: 'PKT-0001',
                nama_paket: 'Paket Uji 1050',
                mapel: 'INFORMATIKA',
                deskripsi: '',
                durasi_menit: 90,
                mode_default: 'BOTH',
                show_score_after_submit: true,
                status: 'AKTIF',
                active_question_count: 1000,
                total_question_count: 1050,
                active_attempt_count: 0,
                total_attempt_count: 0,
              },
              rows: all1050.slice(offset, offset + pageSize),
              totalCount: all1050.length,
              page,
              pageSize,
              totalPages: Math.max(1, Math.ceil(all1050.length / pageSize)),
              activeAttemptCount: 0,
              summary: {
                totalInPackage: 1050,
                activeQuestionCount: 1000,
                inactiveQuestionCount: 50,
                maxUrutan: 1050,
              },
            }),
            { status: 200 }
          );
        }
        return new Response('[]', { status: 200 });
      })
    );

    render(
      <AppProviders>
        <AdminQuestionBankPanel accessToken="tok-adm-1" paketId="PKT-0001" />
      </AppProviders>
    );

    await screen.findByText('Q-0001');
    const callsAfterMount = questionApiCalls;

    // Toggling row selection MUST NOT trigger a network refetch
    fireEvent.click(screen.getByLabelText('Pilih soal Q-0001'));
    expect((await screen.findAllByText(/1\s+butir soal\s+terpilih/i)).length).toBeGreaterThanOrEqual(1);
    expect(questionApiCalls).toBe(callsAfterMount);

    // Move to page 11 after choosing pageSize=100 -> reaches Q-1050
    fireEvent.change(screen.getByLabelText('Jumlah butir soal per halaman'), { target: { value: '100' } });
    await screen.findByText('Q-0100');
    for (let i = 1; i < 11; i += 1) {
      const nextBtn = getButtonByText('Berikutnya');
      await waitFor(() => {
        expect(nextBtn.disabled).toBe(false);
      });
      fireEvent.click(nextBtn);
      await screen.findByText(`Q-${String(i * 100 + 1).padStart(4, '0')}`);
    }
    await screen.findByText('Q-1050');

    // Cross-page question selection retains Q-0001 + Q-1050 with zero refetch
    const callsOnPage11 = questionApiCalls;
    fireEvent.click(screen.getByLabelText('Pilih soal Q-1050'));
    expect((await screen.findAllByText(/2\s+butir soal\s+terpilih/i)).length).toBeGreaterThanOrEqual(1);
    expect(questionApiCalls).toBe(callsOnPage11);
  }, 45_000);

  it('never swallows 403 authorization rejections behind the 404 fallback in paginated loaders', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({ error: 'FORBIDDEN_ROLE', code: 'FORBIDDEN_ROLE', message: 'Akses ditolak' }),
          { status: 403, headers: { 'content-type': 'application/json' } }
        )
      )
    );

    await expect(listAdminPackagesPaginated('tok-siswa', { page: 1, pageSize: 25 })).rejects.toMatchObject({
      status: 403,
    });
    await expect(listAdminQuestionsPaginated('tok-siswa', 'PKT-0001', { page: 1, pageSize: 25 })).rejects.toMatchObject({
      status: 403,
    });
  });

  it('CLS guards: RoleShell initializes active sidebar group open on first render & LoginPage renders offline alert below the login Card', async () => {
    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-adm-1',
        role: 'ADMIN',
        linkedEntityId: 'ADM-01',
        displayName: 'Admin Uji',
        kelas: null,
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'tok-adm-1',
        refreshToken: null,
        accessTokenExpiresAt: Date.now() + 3_600_000,
        emailMasked: true,
        isSyntheticPreview: false,
        isTeacher: false,
        isProctor: false,
        assignedMapel: [],
      })
    );

    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/admin/paket-soal']}>
          <RoleShell>
            <main>
              <h1>Konten Paket Soal</h1>
            </main>
          </RoleShell>
        </MemoryRouter>
      </AppProviders>
    );

    const groupBtn = screen.getByRole('button', { name: /Akademik & Soal/i });
    expect(groupBtn.getAttribute('aria-expanded')).toBe('true');

    cleanup();
    window.sessionStorage.clear();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'offline' }), { status: 503 }))
    );

    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/login']}>
          <LoginPage />
        </MemoryRouter>
      </AppProviders>
    );

    const offlineBanner = await screen.findByText('Koneksi ke Server Belum Tersambung');
    const heading = screen.getByRole('heading', { level: 1 });
    // Heading sits inside <Card>, so alert must follow the heading in DOM order (below Card)
    const relation = heading.compareDocumentPosition(offlineBanner);
    expect(relation & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
