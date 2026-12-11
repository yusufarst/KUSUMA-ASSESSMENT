import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Download,
  FileBarChart2,
  FileSpreadsheet,
  Search,
} from 'lucide-react';
import { AdminFeedbackBanner, AdminPaginationBar, LiveRefreshButton } from '@/components/admin/AdminSharedHelpers';
import { AdminPostExamReviewPanel } from '@/components/admin/AdminPostExamReviewPanel';
import { useSessionFilterState } from '@/hooks/useSessionFilterState';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input, Label, Select } from '@/components/ui/input';
import { extractAdminErrorInfo } from '@/lib/adminApi';
import type {
  ExportableExamResultRow,
  ExportableViolationLogRow,
  SixSheetExportProgress,
} from '@/lib/adminExcelExport';
import {
  fetchAdminResultViolations,
  fetchAdminResultsDashboardData,
  type CrossRoomMeta,
  type CrossRoomSessionMeta,
} from '@/lib/adminOperationsApi';
import {
  compareClassesCanonically,
  comparePhysicalRoomsNumerically,
} from '@/lib/canonicalSort';
import { triggerBlobDownload } from '@/lib/excelSecurity';

interface AdminLiveResultsPanelProps {
  accessToken: string;
  section?: 'all' | 'results' | 'exports';
  periodId?: string;
}

const PAGE_SIZE = 25;
const wibDateTimeShort = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

function formatWibDateTimeShort(iso: string | null | undefined): string {
  if (!iso) return '-';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  try {
    return wibDateTimeShort.format(dt).replaceAll('.', ':');
  } catch {
    return iso;
  }
}

export const AdminLiveResultsPanel: React.FC<AdminLiveResultsPanelProps> = ({
  accessToken,
  section = 'all',
  periodId,
}) => {
  const [results, setResults] = useState<ExportableExamResultRow[]>([]);
  const [sessions, setSessions] = useState<CrossRoomSessionMeta[]>([]);
  const [rooms, setRooms] = useState<CrossRoomMeta[]>([]);
  const [packages, setPackages] = useState<
    Array<{
      paket_id: string;
      nama_paket: string;
      mapel: string;
      period_id?: string | null;
      archived_at?: string | null;
    }>
  >([]);
  const [currentPeriodId, setCurrentPeriodId] = useState<string | null>(null);

  const [filters, updateFilters, resetSessionFilters] = useSessionFilterState(
    'admin-live-results',
    {
      modeFilter: 'ALL',
      periodFilter: 'ACTIVE_ONLY',
      sesiFilter: 'ALL',
      kelasFilter: 'ALL',
      physicalRoomFilter: 'ALL',
      ruangFilter: 'ALL',
      paketFilter: 'ALL',
      statusFilter: 'ALL',
      searchText: '',
    },
    {
      modeFilter: (v) => v === 'ALL' || v === 'OFFICIAL' || v === 'PRACTICE',
      periodFilter: (v) => v === 'ALL' || v === 'ACTIVE_ONLY' || v === 'ARCHIVED_ONLY',
      statusFilter: (v) => v === 'ALL' || v === 'SELESAI' || v === 'DIBERHENTIKAN',
    },
    currentPeriodId
  );
  const modeFilter = filters.modeFilter as 'ALL' | 'OFFICIAL' | 'PRACTICE';
  const periodFilter = periodId !== undefined ? 'ALL' : filters.periodFilter as 'ALL' | 'ACTIVE_ONLY' | 'ARCHIVED_ONLY';
  const sesiFilter = filters.sesiFilter;
  const kelasFilter = filters.kelasFilter;
  const physicalRoomFilter = filters.physicalRoomFilter;
  const ruangFilter = filters.ruangFilter;
  const paketFilter = filters.paketFilter;
  const statusFilter = filters.statusFilter as 'ALL' | 'SELESAI' | 'DIBERHENTIKAN';
  const searchText = filters.searchText;
  const setModeFilter = useCallback(
    (v: 'ALL' | 'OFFICIAL' | 'PRACTICE') => updateFilters({ modeFilter: v }),
    [updateFilters]
  );
  const setPeriodFilter = useCallback(
    (v: 'ALL' | 'ACTIVE_ONLY' | 'ARCHIVED_ONLY') => updateFilters({ periodFilter: v }),
    [updateFilters]
  );
  const setSesiFilter = useCallback((v: string) => updateFilters({ sesiFilter: v }), [updateFilters]);
  const setKelasFilter = useCallback((v: string) => updateFilters({ kelasFilter: v }), [updateFilters]);
  const setPhysicalRoomFilter = useCallback(
    (v: string) => updateFilters({ physicalRoomFilter: v }),
    [updateFilters]
  );
  const setRuangFilter = useCallback((v: string) => updateFilters({ ruangFilter: v }), [updateFilters]);
  const setPaketFilter = useCallback((v: string) => updateFilters({ paketFilter: v }), [updateFilters]);
  const setStatusFilter = useCallback(
    (v: 'ALL' | 'SELESAI' | 'DIBERHENTIKAN') => updateFilters({ statusFilter: v }),
    [updateFilters]
  );
  const setSearchText = useCallback((v: string) => updateFilters({ searchText: v }), [updateFilters]);
  const [page, setPage] = useState<number>(1);

  const [loading, setLoading] = useState<boolean>(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [audit, setAudit] = useState<{ status: 'loading' | 'error' } | { status: 'ready'; rows: ExportableViolationLogRow[] }>({ status: 'loading' });
  const [exporting, setExporting] = useState<boolean>(false);
  const [exportProgress, setExportProgress] = useState<SixSheetExportProgress | null>(null);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const loadSeqRef = useRef(0);

  const modeSelectId = useId();
  const sesiSelectId = useId();
  const kelasSelectId = useId();
  const ruangSelectId = useId();
  const paketSelectId = useId();
  const statusSelectId = useId();
  const searchInputId = useId();

  const loadData = useCallback(async () => {
    const request = ++loadSeqRef.current;
    setLoading(true);
    setFeedbackError(null);
    if (section !== 'exports') {
      setAudit({ status: 'loading' });
      void fetchAdminResultViolations(accessToken, periodId).then(
        (rows) => { if (request === loadSeqRef.current) setAudit({ status: 'ready', rows }); },
        () => { if (request === loadSeqRef.current) setAudit({ status: 'error' }); },
      );
    }
    try {
      const payload = await fetchAdminResultsDashboardData(accessToken, { includeViolations: false, periodId });
      if (request !== loadSeqRef.current) return;
      setResults(payload.results);
      setSessions(payload.sessions);
      setRooms(payload.rooms);
      setPackages(payload.packages);
      setCurrentPeriodId(payload.currentPeriodId ?? null);
      setHasLoaded(true);
    } catch (err) {
      if (request === loadSeqRef.current) setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      if (request === loadSeqRef.current) setLoading(false);
    }
  }, [accessToken, section, periodId]);

  useEffect(() => {
    void loadData();
    return () => {
      loadSeqRef.current += 1;
      abortRef.current?.abort();
    };
  }, [loadData]);

  const archivedOrLegacySessionIds = useMemo(
    () =>
      new Set(
        sessions
          .filter(
            (s) =>
              Boolean(s.archived_at) ||
              (currentPeriodId && s.period_id && s.period_id !== currentPeriodId)
          )
          .map((s) => s.sesi_id)
      ),
    [sessions, currentPeriodId]
  );

  const isLegacyRecord = useCallback(
    (rec: { sesi_id: string | null; period_id?: string | null }) => {
      if (rec.period_id && currentPeriodId && rec.period_id !== currentPeriodId) return true;
      return Boolean(rec.sesi_id && archivedOrLegacySessionIds.has(rec.sesi_id));
    },
    [archivedOrLegacySessionIds, currentPeriodId]
  );

  const distinctClasses = useMemo(
    () => Array.from(new Set(results.map((r) => r.kelas).filter(Boolean))).sort(compareClassesCanonically),
    [results]
  );

  const distinctPhysicalRooms = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of rooms) {
      if (r.physical_room_id) {
        map.set(r.physical_room_id, r.nama_ruang_fisik || r.physical_room_id);
      }
    }
    return Array.from(map.entries()).sort((a, b) =>
      comparePhysicalRoomsNumerically(
        { physical_room_id: a[0], nama_ruang_fisik: a[1] },
        { physical_room_id: b[0], nama_ruang_fisik: b[1] }
      )
    );
  }, [rooms]);

  const roomById = useMemo(() => new Map(rooms.map((r) => [r.ruang_id, r])), [rooms]);

  const filteredResults = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return results.filter((r) => {
      const isLegacy = isLegacyRecord(r);
      if (periodFilter === 'ACTIVE_ONLY' && isLegacy) return false;
      if (periodFilter === 'ARCHIVED_ONLY' && !isLegacy) return false;
      if (modeFilter !== 'ALL' && r.mode !== modeFilter) return false;
      if (sesiFilter !== 'ALL' && (r.sesi_id ?? 'LATIHAN') !== sesiFilter) return false;
      if (kelasFilter !== 'ALL' && r.kelas !== kelasFilter) return false;
      if (physicalRoomFilter !== 'ALL') {
        const rmMeta = r.ruang_id ? roomById.get(r.ruang_id) : undefined;
        if (rmMeta?.physical_room_id !== physicalRoomFilter) return false;
      }
      if (ruangFilter !== 'ALL' && (r.ruang_id ?? '-') !== ruangFilter) return false;
      if (paketFilter !== 'ALL' && r.paket_id !== paketFilter) return false;
      if (statusFilter !== 'ALL' && r.status !== statusFilter) return false;
      if (!q) return true;
      return (
        r.nama.toLowerCase().includes(q) ||
        r.nis.toLowerCase().includes(q) ||
        r.id_siswa.toLowerCase().includes(q) ||
        r.mapel.toLowerCase().includes(q) ||
        r.paket_id.toLowerCase().includes(q)
      );
    });
  }, [
    isLegacyRecord,
    kelasFilter,
    modeFilter,
    paketFilter,
    periodFilter,
    physicalRoomFilter,
    results,
    roomById,
    ruangFilter,
    searchText,
    sesiFilter,
    statusFilter,
  ]);

  const filterViolations = useCallback((violations: ExportableViolationLogRow[]) => {
    const q = searchText.trim().toLowerCase();
    const scopedSessions = periodId === undefined ? null : new Set(sessions.map((session) => session.sesi_id));
    return violations.filter((v) => {
      if (scopedSessions && (v.period_id !== periodId || (v.sesi_id && !scopedSessions.has(v.sesi_id)))) return false;
      const isLegacy = isLegacyRecord(v);
      if (periodFilter === 'ACTIVE_ONLY' && isLegacy) return false;
      if (periodFilter === 'ARCHIVED_ONLY' && !isLegacy) return false;
      if (sesiFilter !== 'ALL' && (v.sesi_id ?? 'LATIHAN') !== sesiFilter) return false;
      if (kelasFilter !== 'ALL' && v.kelas !== kelasFilter) return false;
      if (physicalRoomFilter !== 'ALL') {
        const rmMeta = v.ruang_id ? roomById.get(v.ruang_id) : undefined;
        if (rmMeta?.physical_room_id !== physicalRoomFilter) return false;
      }
      if (ruangFilter !== 'ALL' && (v.ruang_id ?? '-') !== ruangFilter) return false;
      if (paketFilter !== 'ALL' && v.paket_id !== paketFilter) return false;
      if (!q) return true;
      return (
        v.nama.toLowerCase().includes(q) ||
        v.id_siswa.toLowerCase().includes(q) ||
        v.keterangan.toLowerCase().includes(q)
      );
    });
  }, [isLegacyRecord, kelasFilter, paketFilter, periodFilter, periodId, physicalRoomFilter, roomById, ruangFilter, searchText, sesiFilter, sessions]);
  const filteredViolations = useMemo(
    () => audit.status === 'ready' && hasLoaded ? filterViolations(audit.rows) : [],
    [audit, filterViolations, hasLoaded]
  );

  const totalPages = Math.max(1, Math.ceil(filteredResults.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedResults = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredResults.slice(start, start + PAGE_SIZE);
  }, [filteredResults, safePage]);

  const summary = useMemo(() => {
    if (filteredResults.length === 0) {
      return { total: 0, avg: '0.00', max: '0.00', min: '0.00', selesai: 0, stopped: 0, totalBlank: 0 };
    }
    let sum = 0;
    let maxVal = -Infinity;
    let minVal = Infinity;
    let selesai = 0;
    let stopped = 0;
    let totalBlank = 0;
    for (const r of filteredResults) {
      const score = Number(r.nilai) || 0;
      sum += score;
      if (score > maxVal) maxVal = score;
      if (score < minVal) minVal = score;
      if (r.status === 'SELESAI') selesai += 1;
      else stopped += 1;
      totalBlank += Number(r.tidak_dijawab) || 0;
    }
    return {
      total: filteredResults.length,
      avg: (sum / filteredResults.length).toFixed(2),
      max: maxVal.toFixed(2),
      min: minVal.toFixed(2),
      selesai,
      stopped,
      totalBlank,
    };
  }, [filteredResults]);

  const handleExportSixSheets = async () => {
    if (exporting || filteredResults.length === 0) return;
    setExporting(true);
    setFeedbackError(null);
    setFeedbackSuccess(null);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const [{ buildSixSheetAnalysisWorkbook }, violations] = await Promise.all([
        import('@/lib/adminExcelExport'),
        fetchAdminResultViolations(accessToken, periodId),
      ]);
      controller.signal.throwIfAborted();
      const { blob, sheetNames, excludedViolationCount } = await buildSixSheetAnalysisWorkbook({
        accessToken,
        results: filteredResults,
        violations: filterViolations(violations),
        periodId,
        signal: controller.signal,
        onProgress: setExportProgress,
      });
      const stamp = new Date().toISOString().slice(0, 10);
      triggerBlobDownload(blob, `Hasil_Asesmen_${periodId ?? 'Lengkap'}_${stamp}.xlsx`);
      setFeedbackSuccess(
        `Berhasil mengekspor workbook Excel 6 sheet (${sheetNames.join(', ')}) untuk ${filteredResults.length} hasil ujian.` +
        (excludedViolationCount ? ` ${excludedViolationCount} catatan pelanggaran tidak dapat dicocokkan dengan hasil terpilih.` : '')
      );
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        setFeedbackError({
          title: 'Ekspor workbook dibatalkan.',
          hint: 'Klik Unduh Excel 6 Sheet kapan saja untuk memulai ulang.',
        });
      } else {
        setFeedbackError(extractAdminErrorInfo(err));
      }
    } finally {
      abortRef.current = null;
      setExporting(false);
    }
  };

  const progressPct =
    exportProgress && exportProgress.total > 0
      ? Math.min(100, Math.round((exportProgress.processed / exportProgress.total) * 100))
      : 0;

  return (
    <div className="space-y-4">
      <AdminFeedbackBanner
        successMessage={feedbackSuccess}
        errorInfo={feedbackError}
        onDismiss={() => {
          setFeedbackSuccess(null);
          setFeedbackError(null);
        }}
      />

      {/* Aggregate KPI Cards */}
      {hasLoaded ? <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Card className="p-3.5">
          <p className="text-[11px] font-medium text-[var(--fg-muted)]">Total Rekaman Hasil</p>
          <p className="mt-1 text-xl font-bold tabular-nums-strict text-[var(--fg-primary)]">
            {summary.total}
          </p>
        </Card>
        <Card className="p-3.5">
          <p className="text-[11px] font-medium text-[var(--fg-muted)]">Rata-Rata Nilai</p>
          <p className="mt-1 text-xl font-bold tabular-nums-strict text-[var(--brand-primary)]">
            {summary.avg}
          </p>
        </Card>
        <Card className="p-3.5">
          <p className="text-[11px] font-medium text-[var(--fg-muted)]">Nilai Tertinggi</p>
          <p className="mt-1 text-xl font-bold tabular-nums-strict text-[var(--status-success)]">
            {summary.max}
          </p>
        </Card>
        <Card className="p-3.5">
          <p className="text-[11px] font-medium text-[var(--fg-muted)]">Nilai Terendah</p>
          <p className="mt-1 text-xl font-bold tabular-nums-strict text-[var(--fg-primary)]">
            {summary.min}
          </p>
        </Card>
        <Card className="p-3.5">
          <p className="text-[11px] font-medium text-[var(--fg-muted)]">Selesai / Dihentikan</p>
          <p className="mt-1 text-base font-bold tabular-nums-strict text-[var(--fg-primary)]">
            {summary.selesai} / <span className="text-[var(--status-danger)]">{summary.stopped}</span>
          </p>
        </Card>
        <Card className="p-3.5">
          <p className="text-[11px] font-medium text-[var(--fg-muted)]">Butir Kosong (Termasuk BS)</p>
          <p className="mt-1 text-xl font-bold tabular-nums-strict text-[var(--fg-secondary)]">
            {summary.totalBlank}
          </p>
        </Card>
      </div> : loading && <p role="status" className="text-sm text-[var(--fg-secondary)]">Memuat ringkasan hasil…</p>}

      {/* Main Results & 6-Sheet Export Card */}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
          <div>
            <div className="flex items-center gap-2">
              <FileBarChart2 className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Rekap Nilai &amp; Ekspor Laporan Excel
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-[var(--fg-muted)]">
              Unduh laporan Excel 6 lembar kerja lengkap beserta analisis butir soal.
            </p>
          </div>

          <div className="flex flex-nowrap items-center gap-2 shrink-0">
            <LiveRefreshButton loading={loading} onClick={() => void loadData()} label="Muat Ulang" />
            {exporting && abortRef.current && (
              <Button type="button" size="sm" variant="outline" onClick={() => abortRef.current?.abort()}>
                Batal Ekspor
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={exporting || filteredResults.length === 0}
              onClick={() => void handleExportSixSheets()}
              className="whitespace-nowrap shrink-0"
            >
              <Download className="h-4 w-4" aria-hidden="true" />
              <span>{exporting ? 'Menyusun...' : 'Unduh Excel (.xlsx)'}</span>
            </Button>
          </div>
        </div>

        {(exporting || exportProgress) && (
          <div className="space-y-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2.5 sm:px-5">
            <div className="flex items-center justify-between text-xs">
              <span role="status" className="font-medium text-[var(--fg-primary)]">
                {exportProgress?.message ?? 'Menyiapkan workbook...'}
              </span>
              <span className="tabular-nums-strict font-semibold text-[var(--brand-primary)]">
                {progressPct}%
              </span>
            </div>
            <progress
              className="mas-progress"
              aria-label="Kemajuan pembuatan laporan Excel 6 sheet"
              max={100}
              value={progressPct}
            />
          </div>
        )}

        {/* Filter Controls */}
        <div className="grid grid-cols-1 gap-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-3 sm:grid-cols-12 sm:px-5">
          <div className="space-y-1 sm:col-span-4">
            <Label htmlFor={searchInputId}>Cari Peserta, NIS, atau Paket</Label>
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--fg-muted)]"
                aria-hidden="true"
              />
              <Input
                id={searchInputId}
                type="search"
                value={searchText}
                onChange={(e) => {
                  setSearchText(e.target.value);
                  setPage(1);
                }}
                placeholder="Nama siswa, NIS, atau kode paket..."
                className="pl-9"
              />
            </div>
          </div>

          {periodId === undefined ? <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={`${modeSelectId}-period`}>Periode</Label>
            <Select
              id={`${modeSelectId}-period`}
              value={periodFilter}
              onChange={(e) => {
                setPeriodFilter(e.target.value as 'ALL' | 'ACTIVE_ONLY' | 'ARCHIVED_ONLY');
                setPage(1);
              }}
            >
              <option value="ACTIVE_ONLY">Periode Aktif Saat Ini</option>
              <option value="ALL">Semua Periode (Termasuk Riwayat)</option>
              <option value="ARCHIVED_ONLY">Riwayat / Arsip Lama Saja</option>
            </Select>
          </div> : <p className="self-center text-sm sm:col-span-2">Ujian {periodId}</p>}

          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={modeSelectId}>Mode</Label>
            <Select
              id={modeSelectId}
              value={modeFilter}
              onChange={(e) => {
                setModeFilter(e.target.value as 'ALL' | 'OFFICIAL' | 'PRACTICE');
                setPage(1);
              }}
            >
              <option value="ALL">Semua Mode</option>
              <option value="OFFICIAL">Ujian Resmi</option>
              <option value="PRACTICE">Latihan Mandiri</option>
            </Select>
          </div>

          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={sesiSelectId}>Sesi Ujian</Label>
            <Select
              id={sesiSelectId}
              value={sesiFilter}
              onChange={(e) => {
                setSesiFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="ALL">Semua Sesi</option>
              <option value="LATIHAN">LATIHAN</option>
              {sessions
                .filter((s) =>
                  periodFilter === 'ACTIVE_ONLY'
                    ? !s.archived_at && (!currentPeriodId || !s.period_id || s.period_id === currentPeriodId)
                    : periodFilter === 'ARCHIVED_ONLY'
                      ? Boolean(s.archived_at) || (Boolean(currentPeriodId) && Boolean(s.period_id) && s.period_id !== currentPeriodId)
                      : true
                )
                .map((s) => (
                  <option key={s.sesi_id} value={s.sesi_id}>
                    {s.nama_sesi} ({s.sesi_id})
                  </option>
                ))}
            </Select>
          </div>

          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={kelasSelectId}>Kelas</Label>
            <Select
              id={kelasSelectId}
              value={kelasFilter}
              onChange={(e) => {
                setKelasFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="ALL">Semua Kelas</option>
              {distinctClasses.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </Select>
          </div>

          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={ruangSelectId}>Ruang Fisik / Kelompok</Label>
            <Select
              id={ruangSelectId}
              value={physicalRoomFilter !== 'ALL' ? `PHYS:${physicalRoomFilter}` : ruangFilter}
              onChange={(e) => {
                const v = e.target.value;
                if (v.startsWith('PHYS:')) {
                  setPhysicalRoomFilter(v.slice(5));
                  setRuangFilter('ALL');
                } else {
                  setPhysicalRoomFilter('ALL');
                  setRuangFilter(v);
                }
                setPage(1);
              }}
            >
              <option value="ALL">Semua Ruang</option>
              {distinctPhysicalRooms.length > 0 && (
                <optgroup label="Ruang Fisik (12)">
                  {distinctPhysicalRooms.map(([pid, pname]) => (
                    <option key={pid} value={`PHYS:${pid}`}>
                      {pname} ({pid})
                    </option>
                  ))}
                </optgroup>
              )}
              <optgroup label="Kelompok Penempatan (24)">
                {rooms.map((r) => (
                  <option key={r.ruang_id} value={r.ruang_id}>
                    {r.nama_ruang} ({r.ruang_id})
                  </option>
                ))}
              </optgroup>
            </Select>
          </div>

          <div className="space-y-1 sm:col-span-6">
            <Label htmlFor={paketSelectId}>Paket / Mata Pelajaran</Label>
            <Select
              id={paketSelectId}
              value={paketFilter}
              onChange={(e) => {
                setPaketFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="ALL">Semua Paket Soal</option>
              {packages
                .filter((p) =>
                  periodFilter === 'ACTIVE_ONLY'
                    ? !p.archived_at && (!currentPeriodId || !p.period_id || p.period_id === currentPeriodId)
                    : periodFilter === 'ARCHIVED_ONLY'
                      ? Boolean(p.archived_at) ||
                        (Boolean(currentPeriodId) && Boolean(p.period_id) && p.period_id !== currentPeriodId)
                      : true
                )
                .map((p) => (
                  <option key={p.paket_id} value={p.paket_id}>
                    {p.paket_id} — {p.mapel} ({p.nama_paket})
                  </option>
                ))}
            </Select>
          </div>

          <div className="space-y-1 sm:col-span-6">
            <Label htmlFor={statusSelectId}>Status Akhir</Label>
            <Select
              id={statusSelectId}
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value as 'ALL' | 'SELESAI' | 'DIBERHENTIKAN');
                setPage(1);
              }}
            >
              <option value="ALL">Semua Status</option>
              <option value="SELESAI">Selesai Normal (SELESAI)</option>
              <option value="DIBERHENTIKAN">Dihentikan (DIBERHENTIKAN)</option>
            </Select>
          </div>
        </div>

        {section !== 'exports' &&
          (filteredResults.length === 0 && !loading ? (
            <div className="p-5">
              <GuidedEmptyState
                title="Belum ada hasil ujian pada filter ini"
                explanation="Rekaman nilai muncul otomatis setelah peserta mengumpulkan ujian atau dihentikan pengawas."
                actionLabel="Reset Semua Filter"
                onAction={() => {
                  resetSessionFilters();
                  setPeriodFilter('ALL');
                  setPhysicalRoomFilter('ALL');
                  setPage(1);
                }}
              />
            </div>
          ) : (
            <>
              <ResponsiveDataTable<ExportableExamResultRow>
                caption="Daftar rekap nilai hasil ujian live"
                rows={pagedResults}
                getRowKey={(r) => r.id_hasil}
                showRowNumbers={false}
                className="rounded-none border-0"
                columns={[
                  {
                    key: 'no',
                    header: 'No.',
                    headerClassName: 'w-12 text-center',
                    cellClassName: 'text-center tabular-nums-strict text-[var(--fg-muted)]',
                    render: (_r, idx) => (safePage - 1) * PAGE_SIZE + idx + 1,
                  },
                  {
                    key: 'peserta',
                    header: 'Peserta',
                    isRowHeader: true,
                    render: (r) => (
                      <div className="space-y-0.5">
                        <p className="font-semibold text-[var(--fg-primary)]">{r.nama}</p>
                        <p className="text-[11px] tabular-nums-strict text-[var(--fg-muted)]">
                          NIS {r.nis || '-'} · {r.kelas}
                        </p>
                      </div>
                    ),
                  },
                  {
                    key: 'paket',
                    header: 'Paket / Sesi',
                    render: (r) => (
                      <div className="space-y-0.5 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="font-medium text-[var(--fg-primary)]">{r.mapel}</p>
                          {isLegacyRecord(r) && (
                            <Badge variant="neutral">Riwayat Arsip</Badge>
                          )}
                        </div>
                        <p className="font-mono text-[11px] text-[var(--fg-muted)]">
                          {r.paket_id} · {r.sesi_id || 'LATIHAN'}
                          {r.ruang_id
                            ? ` · ${roomById.get(r.ruang_id)?.nama_ruang_fisik ? `${roomById.get(r.ruang_id)!.nama_ruang_fisik} (` : ''}${r.ruang_id}${roomById.get(r.ruang_id)?.nama_ruang_fisik ? ')' : ''}`
                            : ''}
                        </p>
                      </div>
                    ),
                  },
                  {
                    key: 'bsk',
                    header: 'B / S / K',
                    cellClassName: 'tabular-nums-strict text-xs whitespace-nowrap',
                    render: (r) =>
                      `${Number(r.jumlah_benar ?? 0)} / ${Number(r.jumlah_salah ?? 0)} / ${Number(
                        r.tidak_dijawab ?? 0
                      )}`,
                  },
                  {
                    key: 'nilai',
                    header: 'Nilai',
                    cellClassName: 'tabular-nums-strict font-semibold',
                    render: (r) => (
                      <Badge variant={Number(r.nilai) >= 75 ? 'success' : 'neutral'}>
                        {Number(r.nilai).toFixed(2)}
                      </Badge>
                    ),
                  },
                  {
                    key: 'waktu',
                    header: 'Selesai (WIB)',
                    cellClassName: 'tabular-nums-strict text-xs whitespace-nowrap text-[var(--fg-secondary)]',
                    render: (r) => formatWibDateTimeShort(r.waktu_selesai),
                  },
                  {
                    key: 'status',
                    header: 'Status',
                    render: (r) => (
                      <Badge variant={r.status === 'SELESAI' ? 'success' : 'danger'} dot>
                        {r.status}
                      </Badge>
                    ),
                  },
                ]}
              />

              <AdminPaginationBar
                page={safePage}
                totalPages={totalPages}
                totalCount={filteredResults.length}
                itemLabel="hasil ujian"
                onPageChange={setPage}
              />
            </>
          ))}

        {section !== 'results' && (
          /* 6-Sheet Parity Documentation Footer */
          <div className="grid grid-cols-1 gap-3 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-3 text-xs sm:grid-cols-3 sm:px-5">
            <div className="flex items-start gap-2">
              <FileSpreadsheet className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
              <div>
                <p className="font-semibold text-[var(--fg-primary)]">1. Rekap Nilai &amp; 2. Jawaban Detail</p>
                <p className="text-[var(--fg-secondary)]">Skor akhir per peserta serta rincian jawaban &amp; poin tiap butir soal.</p>
              </div>
            </div>
            <div className="flex items-start gap-2">
              <FileSpreadsheet className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
              <div>
                <p className="font-semibold text-[var(--fg-primary)]">3. Matriks Jawaban &amp; 4. Analisis Butir</p>
                <p className="text-[var(--fg-secondary)]">Matriks jawaban peserta per butir soal beserta tingkat kesukaran.</p>
              </div>
            </div>
            <div className="flex items-start gap-2">
              <FileSpreadsheet className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
              <div>
                <p className="font-semibold text-[var(--fg-primary)]">5. Bank Soal &amp; 6. Riwayat Pelanggaran</p>
                <p className="text-[var(--fg-secondary)]">Naskah soal, kunci jawaban resmi, serta catatan pelanggaran sesuai filter.</p>
              </div>
            </div>
          </div>
        )}
      </Card>

      {section !== 'exports' && (
        <AdminPostExamReviewPanel
          accessToken={accessToken}
          packages={packages}
          selectedPaketId={paketFilter}
          selectedSesiId={sesiFilter}
          selectedRuangId={ruangFilter}
          selectedPeriodId={currentPeriodId}
        />
      )}

      {section !== 'exports' && (
        /* Violations Audit Subtable */
        <Card className="overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-[var(--status-warning)]" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-[var(--fg-primary)]">
                Log Audit Pelanggaran &amp; Kontrol{audit.status === 'ready' && hasLoaded ? ` (${filteredViolations.length})` : ''}
              </h3>
            </div>
          </div>

          {audit.status === 'error' ? (
            <p role="alert" className="p-4 text-xs">Catatan pelanggaran belum dapat dimuat.</p>
          ) : audit.status !== 'ready' || !hasLoaded ? (
            <p role="status" className="p-4 text-xs">{loading || audit.status === 'loading' ? 'Memuat catatan pelanggaran…' : 'Ringkasan hasil diperlukan untuk menerapkan filter.'}</p>
          ) : filteredViolations.length === 0 ? (
            <p className="p-4 text-xs text-[var(--fg-muted)]">
              Tidak ada catatan pelanggaran pada filter yang dipilih.
            </p>
          ) : (
            <ResponsiveDataTable<ExportableViolationLogRow>
              caption="Daftar riwayat pelanggaran sesuai filter hasil ujian"
              rows={filteredViolations.slice(0, 50)}
              getRowKey={(v) => v.id_pelanggaran}
              className="rounded-none border-0"
              columns={[
                {
                  key: 'waktu',
                  header: 'Waktu (WIB)',
                  cellClassName: 'tabular-nums-strict text-xs whitespace-nowrap text-[var(--fg-secondary)]',
                  render: (v) => formatWibDateTimeShort(v.created_at),
                },
                {
                  key: 'peserta',
                  header: 'Peserta',
                  isRowHeader: true,
                  render: (v) => (
                    <div>
                      <p className="font-semibold text-[var(--fg-primary)]">{v.nama}</p>
                      <p className="text-[11px] text-[var(--fg-muted)]">
                        {v.kelas} · {v.ruang_id || '-'}
                      </p>
                    </div>
                  ),
                },
                {
                  key: 'jenis',
                  header: 'Jenis & Tingkat',
                  render: (v) => (
                    <Badge variant="warning">
                      {v.jenis} · {v.tingkat}
                    </Badge>
                  ),
                },
                {
                  key: 'ket',
                  header: 'Keterangan & Tindakan',
                  render: (v) => (
                    <div className="text-xs">
                      <p className="text-[var(--fg-primary)]">{v.keterangan || '-'}</p>
                      <p className="text-[11px] text-[var(--fg-muted)]">{v.tindakan}</p>
                    </div>
                  ),
                },
              ]}
            />
          )}
        </Card>
      )}
    </div>
  );
};
