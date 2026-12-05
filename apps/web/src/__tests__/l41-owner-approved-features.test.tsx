import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnnouncementBanner } from '@/components/announcements/AnnouncementBanner';
import { QuickNavPaletteDialog } from '@/components/layout/QuickNavPaletteDialog';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { TokenProjectorDialog } from '@/components/proctor/TokenProjectorDialog';
import { PracticeReviewDialog } from '@/components/student/PracticeReviewDialog';
import { StudentExamCardDialog } from '@/components/student/StudentExamCardDialog';
import { useAuth, useOptionalAuth } from '@/features/auth/AuthContext';
import { computePackageItemAnalysis } from '@/lib/itemAnalysis';
import { evaluatePackageQuality, hasUnbalancedTexDelimiters } from '@/lib/questionQualityCheck';
import { shouldCacheStaticRequest, shouldCacheStaticResponse } from '@/lib/swCachePolicy';
import {
  AUTO_STOP_VIOLATION_THRESHOLD,
  MAX_UNLOCKABLE_VIOLATIONS,
  formatViolationPolicyDisplay,
} from '@/lib/violationPolicy';

vi.mock('@/features/auth/AuthContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/auth/AuthContext')>();
  return {
    ...actual,
    useAuth: vi.fn(),
    useOptionalAuth: vi.fn(),
  };
});

describe('MAS V4 L41P Owner-Approved Features & Guardrails', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    const mockedAuth = {
      session: {
        mode: 'INSFORGE_LIVE',
        userId: 'uid-user-1',
        role: 'SISWA',
        linkedEntityId: 'SIS-1001',
        displayName: 'Siswa Contoh L41',
        kelas: 'XII-A',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-test-token',
        emailMasked: true,
        isSyntheticPreview: false,
      },
      login: vi.fn(),
      logout: vi.fn(),
      switchRole: vi.fn(),
      setActiveAttemptSelection: vi.fn(),
      clearMustChangePassword: vi.fn(),
    } as unknown as ReturnType<typeof useAuth>;
    vi.mocked(useAuth).mockReturnValue(mockedAuth);
    vi.mocked(useOptionalAuth).mockReturnValue(mockedAuth);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('enforces strict static-only SW cache allowlist (never caches APIs, HTML, tokens, or private media)', () => {
    const origin = 'https://assessment.example.invalid';
    expect(shouldCacheStaticRequest({ url: '/assets/index-abc123.js', origin })).toBe(true);
    expect(shouldCacheStaticRequest({ url: '/icons/sman1mlati-logo-original.png', origin })).toBe(true);
    expect(shouldCacheStaticRequest({ url: '/api/announcements/active', origin })).toBe(false);
    expect(shouldCacheStaticRequest({ url: '/functions/exam-media-guard?key=k1', origin })).toBe(false);
    expect(shouldCacheStaticRequest({ url: '/_mas_internal_media/test.png', origin })).toBe(false);
    expect(shouldCacheStaticRequest({ url: '/index.html', origin })).toBe(false);
    expect(shouldCacheStaticRequest({ url: '/assets/app.js?token=abc', origin })).toBe(false);
    expect(shouldCacheStaticRequest({ url: '/assets/app.js', origin, hasAuthHeader: true })).toBe(false);
    expect(shouldCacheStaticRequest({ url: 'https://evil.example/assets/a.js', origin })).toBe(false);
    expect(shouldCacheStaticResponse({ ok: true, status: 200, type: 'basic' })).toBe(true);
    expect(shouldCacheStaticResponse({ ok: true, status: 200, type: 'opaque' })).toBe(false);
  });

  it('maintains 3 unlockable + 4th auto-stop violation policy display consistency', () => {
    expect(MAX_UNLOCKABLE_VIOLATIONS).toBe(3);
    expect(AUTO_STOP_VIOLATION_THRESHOLD).toBe(4);
    expect(formatViolationPolicyDisplay(0).unlockBadge).toBe('Buka Blokir 0/3');
    expect(formatViolationPolicyDisplay(3).thresholdBadge).toBe('3/4');
    expect(formatViolationPolicyDisplay(4).summaryText).toContain('Henti Otomatis');
  });

  it('computes Classical Test Theory item analysis safely across PG, PGK, BS, ties, zero-variance, and N<15 warning', () => {
    const participants = Array.from({ length: 8 }, (_, idx) => ({
      attempt_id: `att-${idx + 1}`,
      kelas: 'XII-A',
      nilai: idx < 4 ? 100 : 20,
      score_version_no: 1,
      items: {
        Q1: {
          ans: idx < 4 ? 'A' : 'B',
          st: idx < 4 ? 'CORRECT' : 'INCORRECT',
          ep: idx < 4 ? 1 : 0,
          mp: 1,
          bon: false,
        },
        Q2: {
          ans: 'A,B',
          st: 'CORRECT',
          ep: 1,
          mp: 1,
          bon: false,
        }, // zero variance
        Q3: {
          ans: idx < 5 ? 'B,S' : 'S,B',
          st: idx < 5 ? 'CORRECT' : 'INCORRECT',
          ep: idx < 5 ? 1 : 0,
          mp: 1,
          bon: true,
        },
      },
    }));

    const analysis = computePackageItemAnalysis({
      in_progress_count: 1,
      questions: [
        { question_id: 'q1', id_soal: 'Q1', urutan: 1, jenis_soal: 'PG', poin: 1, status: 'AKTIF', bonus_active: false, revision_count: 0, kunci_jawaban: 'A' },
        { question_id: 'q2', id_soal: 'Q2', urutan: 2, jenis_soal: 'PGK', poin: 1, status: 'AKTIF', bonus_active: false, revision_count: 0, kunci_jawaban: 'A,B' },
        { question_id: 'q3', id_soal: 'Q3', urutan: 3, jenis_soal: 'BS', poin: 1, status: 'AKTIF', bonus_active: true, revision_count: 1, kunci_jawaban: 'B,S' },
      ],
      participants,
    });

    expect(analysis.smallSample).toBe(true);
    expect(analysis.smallSampleMessage).toContain('N = 8');
    const q1 = analysis.items.find((i) => i.idSoal === 'Q1')!;
    expect(q1.difficultyP).toBe(0.5);
    expect(q1.discriminationD).toBe(1);
    expect(q1.itemTotalR).toBe(1);

    const q2 = analysis.items.find((i) => i.idSoal === 'Q2')!;
    expect(q2.difficultyP).toBe(1);
    expect(q2.discriminationD).toBe(0);
    expect(q2.itemTotalR).toBeNull(); // zero variance guard

    const q3 = analysis.items.find((i) => i.idSoal === 'Q3')!;
    expect(q3.bonusActive).toBe(true);
    expect(q3.statementRates?.[0]?.statementNo).toBe(1);
  });

  it('detects unbalanced TeX safely without flagging currency strings like Rp / $100', () => {
    expect(hasUnbalancedTexDelimiters('Harga buku $100 atau Rp 50.000 tidak masalah.')).toBe(false);
    expect(hasUnbalancedTexDelimiters('Hitung nilai $\\frac{1}{2}$ dengan tepat.')).toBe(false);
    expect(hasUnbalancedTexDelimiters('Rumus belum ditutup $x^2 + y^2')).toBe(true);

    const report = evaluatePackageQuality([
      {
        id_soal: 'S1',
        jenis_soal: 'PG',
        pertanyaan_html: '<p>Pertanyaan lengkap $x^2</p>',
        opsi_a: 'Pilihan sama',
        opsi_b: 'Pilihan sama',
        opsi_c: 'Lainnya',
        opsi_d: '',
        opsi_e: '',
        kunci_jawaban: 'Z',
      },
    ]);
    const codes = report.map((f) => f.code);
    expect(codes).toContain('DUPLICATE_OPTIONS');
    expect(codes).toContain('INVALID_KEY');
    expect(codes).toContain('UNBALANCED_TEX');
  });

  it('supports accessible sorting and column visibility in ResponsiveDataTable', () => {
    interface Row {
      id: string;
      nama: string;
      nilai: number;
    }
    const rows: Row[] = [
      { id: '1', nama: 'Budi', nilai: 70 },
      { id: '2', nama: 'Adi', nilai: 90 },
    ];
    render(
      <ResponsiveDataTable<Row>
        caption="Tabel Skor Uji"
        tableId="test-scores"
        userId="uid-1"
        rows={rows}
        getRowKey={(r) => r.id}
        columns={[
          { key: 'nama', header: 'Nama', isRowHeader: true, sortValue: (r) => r.nama, render: (r) => r.nama },
          { key: 'nilai', header: 'Nilai', sortValue: (r) => r.nilai, render: (r) => r.nilai },
        ]}
      />
    );

    const sortBtn = screen.getByRole('button', { name: /^Nilai$/i });
    fireEvent.click(sortBtn);
    const renderedRows = screen.getAllByRole('row');
    expect(renderedRows[1]?.textContent).toContain('Budi');
    fireEvent.click(sortBtn);
    const descRows = screen.getAllByRole('row');
    expect(descRows[1]?.textContent).toContain('Adi');
  });

  it('QuickNavPaletteDialog filters entries and persists per-user/role favorites', () => {
    const onNavigate = vi.fn();
    render(
      <QuickNavPaletteDialog
        open
        onOpenChange={vi.fn()}
        userId="u-admin"
        role="ADMIN"
        onNavigate={onNavigate}
        entries={[
          { id: 'kesehatan', label: 'Kesehatan Server', groupLabel: 'Operasional', to: '/admin/kesehatan' },
          { id: 'audit', label: 'Log Audit', groupLabel: 'Keamanan', to: '/admin/audit' },
        ]}
      />
    );

    const searchInput = screen.getByPlaceholderText(/Ketik nama menu, rute, atau fitur/i);
    fireEvent.change(searchInput, { target: { value: 'Kesehatan' } });
    expect(screen.getByText('Kesehatan Server')).toBeInTheDocument();
    expect(screen.queryByText('Log Audit')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Sematkan Kesehatan Server ke favorit/i }));
    expect(window.localStorage.getItem('mas-v4-quicknav-favs:u-admin:ADMIN')).toContain('kesehatan');
    const navBtn = screen.getByText('Kesehatan Server').closest('button');
    expect(navBtn).not.toBeNull();
    fireEvent.click(navBtn!);
    expect(onNavigate).toHaveBeenCalledWith('/admin/kesehatan');
  });

  it('AnnouncementBanner limits to max 2 banners and persists scoped dismissal across reopening', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            enabled: true,
            items: [
              { id: 'a1', title: 'Pengumuman 1', body_text: 'Isi 1', severity: 'INFO', target_role: 'ALL', updated_at: '2026-12-04T00:00:00Z' },
              { id: 'a2', title: 'Pengumuman 2', body_text: 'Isi 2', severity: 'IMPORTANT', target_role: 'SISWA', updated_at: '2026-12-04T00:00:00Z' },
              { id: 'a3', title: 'Pengumuman 3', body_text: 'Isi 3', severity: 'URGENT', target_role: 'ALL', updated_at: '2026-12-04T00:00:00Z' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );

    render(<AnnouncementBanner />);
    await waitFor(() => {
      expect(screen.getByText('Pengumuman 1')).toBeInTheDocument();
    });
    expect(screen.getByText('Pengumuman 2')).toBeInTheDocument();
    expect(screen.queryByText('Pengumuman 3')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Tutup pengumuman Pengumuman 1/i }));
    expect(screen.queryByText('Pengumuman 1')).not.toBeInTheDocument();
    expect(
      window.localStorage.getItem('mas-v4-ann-dismissed:uid-user-1:SISWA:a1:2026-12-04T00:00:00Z')
    ).toBe('1');
  });

  it('StudentExamCardDialog renders identity, motto, and schedule cleanly without passwords or session tokens', () => {
    render(
      <StudentExamCardDialog
        open
        onOpenChange={vi.fn()}
        studentName="Ahmad Fulan"
        studentNisOrId="241099"
        kelas="XI-B"
        schoolName="SMA Negeri 1 Mlati"
        schoolMotto="Berakhlak Mulia, Unggul dalam Prestasi, dan Berdaya Juang Tinggi"
        assignments={[
          {
            pesertaId: 'p1',
            sesiId: 'S1',
            paketId: 'MTK-11',
            namaPaket: 'Matematika XI',
            mapel: 'Matematika',
            ruangId: 'R1',
            ruangNama: 'Ruang 1A',
            ruangFisikNama: 'Ruang 1',
            durasiMenit: 90,
            showScoreAfterSubmit: false,
            attemptId: null,
            attemptStatus: 'NOT_STARTED',
            startedAt: null,
            deadlineAt: null,
            isBlocked: false,
            isStopped: false,
            pendingReason: null,
            violationCount: 0,
            violationTokensUsed: 0,
            reentryTokensUsed: 0,
            tanggal: '2027-06-01',
            jamMulai: '07:30',
            jamSelesai: '09:00',
          },
        ]}
      />
    );

    expect(screen.getByText(/KARTU PESERTA ASESMEN RESMI/i)).toBeInTheDocument();
    expect(screen.getByText(/Berakhlak Mulia, Unggul dalam Prestasi/i)).toBeInTheDocument();
    expect(screen.getByText('Ahmad Fulan')).toBeInTheDocument();
    expect(screen.queryByText(/Token Sesi:/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/PIN:/i)).not.toBeInTheDocument();
  });

  it('TokenProjectorDialog only shows ACTIVE session entry tokens and blocks DRAFT sessions', () => {
    render(
      <TokenProjectorDialog
        open
        onOpenChange={vi.fn()}
        accessToken="jwt-proctor"
        sesiId="S2"
        namaSesi="Sesi 2"
        sessionStatus="DRAFT"
        roomLabel="Ruang 1"
      />
    );
    expect(screen.getByText(/Token sesi masa mendatang \(status DRAFT\) disembunyikan/i)).toBeInTheDocument();
  });

  it('PracticeReviewDialog clearly handles SHARED_WITH_OFFICIAL_EXAM item hiding', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            attempt_id: 'att-p1',
            paket_id: 'LAT-1',
            nama_paket: 'Latihan Biologi',
            mapel: 'Biologi',
            nilai: 85,
            jumlah_benar: 17,
            jumlah_salah: 3,
            tidak_dijawab: 0,
            items: [
              {
                id_soal: 'SOAL-01',
                urutan: 1,
                jenis_soal: 'PG',
                pertanyaan_html: '<p>Pertanyaan tersembunyi</p>',
                poin: 1,
                earned_points: 1,
                item_status: 'CORRECT',
                student_answer: 'A',
                reused_in_official_exam: true,
                kunci_jawaban: null,
                pembahasan: null,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );

    render(
      <PracticeReviewDialog
        open
        onOpenChange={vi.fn()}
        accessToken="jwt-student"
        attemptId="att-p1"
      />
    );

    await waitFor(() => {
      expect(screen.getByText(/SHARED_WITH_OFFICIAL_EXAM/i)).toBeInTheDocument();
    });
  });

  it('keeps active exam screen (/siswa/ujian) strictly isolated from announcements and PWA banners', () => {
    const examPagePath = path.resolve(process.cwd(), 'src/pages/student/RepresentativeExamPage.tsx');
    const source = fs.readFileSync(examPagePath, 'utf8');
    expect(source).not.toMatch(/AnnouncementBanner/);
    expect(source).not.toMatch(/PwaInstallControl/);
    expect(source).not.toMatch(/\/api\/announcements/);
    expect(source).toContain('Pintasan Keyboard Ujian');
  });
});
