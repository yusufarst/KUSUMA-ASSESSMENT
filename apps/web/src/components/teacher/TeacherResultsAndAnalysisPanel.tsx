import React, { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { BarChart3, BookOpen, Calculator, CopyPlus, Download, FileSpreadsheet, Filter } from 'lucide-react';
import { PackageDuplicateDialog } from '@/components/admin/PackageToolsDialogs';
import { AdminFeedbackBanner, LiveRefreshButton } from '@/components/admin/AdminSharedHelpers';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input, Label, Select } from '@/components/ui/input';
import { AccessibleTabs } from '@/components/ui/tabs';
import {
  extractAdminErrorInfo,
  fetchPackageItemAnalysisRpc,
  fetchTeacherPackageResultsRpc,
  listAdminPackages,
  type AdminQuestionPackageRecord,
  type PackageItemAnalysisPayload,
  type TeacherPackageResultsResponse,
  type TeacherResultRow,
} from '@/lib/adminApi';
import { sanitizeSpreadsheetTextCell, triggerBlobDownload } from '@/lib/excelSecurity';
import { computePackageItemAnalysis } from '@/lib/itemAnalysis';

export interface TeacherResultsAndAnalysisPanelProps {
  accessToken: string;
  role: 'ADMIN' | 'GURU';
  staffId?: string;
}

type AnalysisTab = 'results' | 'items' | 'remedial';

function csvCell(val: unknown): string {
  return `"${sanitizeSpreadsheetTextCell(val).replace(/"/g, '""')}"`;
}

export const TeacherResultsAndAnalysisPanel: React.FC<TeacherResultsAndAnalysisPanelProps> = ({
  accessToken,
  role,
  staffId,
}) => {
  const [activeTab, setActiveTab] = useState<AnalysisTab>('results');
  const [modeFilter, setModeFilter] = useState<'ALL' | 'OFFICIAL' | 'PRACTICE'>('ALL');
  const [mapelFilter, setMapelFilter] = useState<string>('ALL');
  const [paketFilter, setPaketFilter] = useState<string>('ALL');
  const [kelasFilter, setKelasFilter] = useState<string>('ALL');
  const [kkmThreshold, setKkmThreshold] = useState<number>(75);
  const [kkmDirty, setKkmDirty] = useState<boolean>(false);
  const [remedialBucket, setRemedialBucket] = useState<'BELOW_KKM' | 'PASSED_KKM'>('BELOW_KKM');

  const [resultsData, setResultsData] = useState<TeacherPackageResultsResponse | null>(null);
  const [loadingResults, setLoadingResults] = useState<boolean>(true);
  const [resultsError, setResultsError] = useState<{ title: string; hint: string } | null>(null);

  const [analysisPaketId, setAnalysisPaketId] = useState<string>('');
  const [analysisMode, setAnalysisMode] = useState<'OFFICIAL' | 'PRACTICE' | 'ALL'>('OFFICIAL');
  const [analysisPayload, setAnalysisPayload] = useState<PackageItemAnalysisPayload | null>(null);
  const [loadingAnalysis, setLoadingAnalysis] = useState<boolean>(false);
  const [analysisError, setAnalysisError] = useState<{ title: string; hint: string } | null>(null);

  const [duplicateSourcePkg, setDuplicateSourcePkg] = useState<AdminQuestionPackageRecord | null>(null);
  const [allPackageIds, setAllPackageIds] = useState<string[]>([]);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);

  const baseId = useId();

  const loadResults = useCallback(async () => {
    setLoadingResults(true);
    setResultsError(null);
    try {
      const res = await fetchTeacherPackageResultsRpc(accessToken, {
        mode: modeFilter,
        mapel: mapelFilter,
        paketId: paketFilter,
        kelas: kelasFilter,
        limit: 250,
      });
      setResultsData(res);
      if (!kkmDirty && typeof res.kkm_threshold === 'number' && Number.isFinite(res.kkm_threshold)) {
        setKkmThreshold(res.kkm_threshold);
      }
      if (!analysisPaketId && Array.isArray(res.packages) && res.packages.length > 0) {
        setAnalysisPaketId(res.packages[0]!.paket_id);
      }
    } catch (err) {
      setResultsError(extractAdminErrorInfo(err));
    } finally {
      setLoadingResults(false);
    }
  }, [accessToken, analysisPaketId, kelasFilter, kkmDirty, mapelFilter, modeFilter, paketFilter]);

  useEffect(() => {
    void loadResults();
  }, [loadResults]);

  const handleRunItemAnalysis = async () => {
    if (!analysisPaketId || loadingAnalysis) return;
    setLoadingAnalysis(true);
    setAnalysisError(null);
    try {
      const payload = await fetchPackageItemAnalysisRpc(accessToken, {
        paketId: analysisPaketId,
        kelas: kelasFilter,
        mode: analysisMode,
      });
      setAnalysisPayload(payload);
    } catch (err) {
      setAnalysisError(extractAdminErrorInfo(err));
    } finally {
      setLoadingAnalysis(false);
    }
  };

  const analysisSummary = useMemo(
    () => (analysisPayload ? computePackageItemAnalysis(analysisPayload) : null),
    [analysisPayload]
  );

  const distinctMapels = useMemo(() => {
    const s = new Set<string>();
    for (const p of resultsData?.packages ?? []) {
      if (p.mapel) s.add(p.mapel);
    }
    return Array.from(s).sort((a, b) => a.localeCompare(b, 'id'));
  }, [resultsData?.packages]);

  const distinctClasses = useMemo(() => {
    const s = new Set<string>();
    for (const r of resultsData?.rows ?? []) {
      if (r.kelas) s.add(r.kelas);
    }
    return Array.from(s).sort((a, b) => a.localeCompare(b, 'id'));
  }, [resultsData?.rows]);

  const rows = useMemo(() => resultsData?.rows ?? [], [resultsData?.rows]);
  const remedialRows = useMemo(
    () =>
      rows.filter((r) =>
        remedialBucket === 'BELOW_KKM' ? Number(r.nilai) < kkmThreshold : Number(r.nilai) >= kkmThreshold
      ),
    [kkmThreshold, remedialBucket, rows]
  );

  const handleOpenRemedialPackage = async () => {
    const targetPaketId = paketFilter !== 'ALL' ? paketFilter : analysisPaketId || resultsData?.packages?.[0]?.paket_id;
    if (!targetPaketId) return;
    try {
      const pkgs = await listAdminPackages(accessToken, { teacherMode: role === 'GURU' });
      setAllPackageIds(pkgs.map((p) => p.paket_id));
      const matched = pkgs.find((p) => p.paket_id === targetPaketId) ?? null;
      if (matched) setDuplicateSourcePkg(matched);
    } catch (err) {
      setResultsError(extractAdminErrorInfo(err));
    }
  };

  const handleExportCsv = (targetRows: readonly TeacherResultRow[], filePrefix: string) => {
    const header = ['NIS', 'Nama_Siswa', 'Kelas', 'Mode', 'Mapel', 'Kode_Paket', 'Benar', 'Salah', 'Kosong', 'Nilai', 'Status_KKM'].join(',');
    const body = targetRows.map((r) =>
      [
        csvCell(r.nis),
        csvCell(r.nama),
        csvCell(r.kelas),
        csvCell(r.mode),
        csvCell(r.mapel),
        csvCell(r.paket_id),
        csvCell(r.jumlah_benar),
        csvCell(r.jumlah_salah),
        csvCell(r.tidak_dijawab),
        csvCell(r.nilai),
        csvCell(Number(r.nilai) >= kkmThreshold ? `TUNTAS (>=${kkmThreshold})` : `REMEDIAL (<${kkmThreshold})`),
      ].join(',')
    );
    triggerBlobDownload(
      new Blob([`\uFEFF${[header, ...body].join('\r\n')}`], { type: 'text/csv;charset=utf-8;' }),
      `${filePrefix}-${new Date().toISOString().slice(0, 10)}.csv`
    );
  };

  return (
    <div className="space-y-4">
      <AdminFeedbackBanner
        successMessage={feedbackSuccess}
        errorInfo={resultsError ?? analysisError}
        onDismiss={() => {
          setFeedbackSuccess(null);
          setResultsError(null);
          setAnalysisError(null);
        }}
      />

      <AccessibleTabs<AnalysisTab>
        ariaLabel="Subbagian hasil dan analisis butir"
        activeTab={activeTab}
        onTabChange={setActiveTab}
        options={[
          { id: 'results', label: 'Hasil Siswa', icon: <FileSpreadsheet className="h-3.5 w-3.5" aria-hidden="true" /> },
          { id: 'items', label: 'Analisis Butir', icon: <BarChart3 className="h-3.5 w-3.5" aria-hidden="true" /> },
          { id: 'remedial', label: 'Remedial & Pengayaan', icon: <Filter className="h-3.5 w-3.5" aria-hidden="true" /> },
        ]}
      />

      {resultsData?.restricted_by_policy ? (
        <Alert variant="warning" title="Penayangan Hasil Guru Ditunda Sementara">
          {resultsData.policy_message ||
            'Kebijakan sekolah menunda tayangan hasil Guru selama sesi ujian resmi masih berlangsung.'}
        </Alert>
      ) : (
        <>
          <Card className="p-4 text-xs">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <div className="space-y-1">
                <Label htmlFor={`${baseId}-mode`}>Mode Ujian</Label>
                <Select
                  id={`${baseId}-mode`}
                  value={modeFilter}
                  onChange={(e) => setModeFilter(e.target.value as 'ALL' | 'OFFICIAL' | 'PRACTICE')}
                >
                  <option value="ALL">Semua (Resmi + Latihan)</option>
                  <option value="OFFICIAL">Ujian Resmi</option>
                  <option value="PRACTICE">Latihan Mandiri</option>
                </Select>
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${baseId}-mapel`}>Mata Pelajaran</Label>
                <Select
                  id={`${baseId}-mapel`}
                  value={mapelFilter}
                  onChange={(e) => setMapelFilter(e.target.value)}
                >
                  <option value="ALL">Semua Mapel Terotorisasi</option>
                  {distinctMapels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${baseId}-paket`}>Paket Soal</Label>
                <Select
                  id={`${baseId}-paket`}
                  value={paketFilter}
                  onChange={(e) => {
                    setPaketFilter(e.target.value);
                    if (e.target.value !== 'ALL') setAnalysisPaketId(e.target.value);
                  }}
                >
                  <option value="ALL">Semua Paket</option>
                  {(resultsData?.packages ?? []).map((p) => (
                    <option key={p.paket_id} value={p.paket_id}>
                      {p.paket_id} — {p.nama_paket}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${baseId}-kelas`}>Kelas</Label>
                <Select
                  id={`${baseId}-kelas`}
                  value={kelasFilter}
                  onChange={(e) => setKelasFilter(e.target.value)}
                >
                  <option value="ALL">Semua Kelas</option>
                  {distinctClasses.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="flex items-end gap-2">
                <LiveRefreshButton loading={loadingResults} onClick={() => void loadResults()} />
              </div>
            </div>
          </Card>

          {activeTab === 'results' && (
            <Card className="overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-semibold text-[var(--fg-primary)]">
                    Rekap Nilai ({resultsData?.total_rows ?? rows.length})
                  </span>
                  {resultsData?.summary && (
                    <>
                      <Badge variant="info">Rata-rata: {resultsData.summary.avg_nilai ?? '—'}</Badge>
                      <Badge variant="success">Tuntas: {resultsData.summary.passed_kkm}</Badge>
                      <Badge variant="warning">Belum Tuntas: {resultsData.summary.below_kkm}</Badge>
                    </>
                  )}
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={rows.length === 0}
                  onClick={() => handleExportCsv(rows, 'hasil-siswa')}
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Ekspor CSV</span>
                </Button>
              </div>

              {rows.length === 0 ? (
                <div className="p-4">
                  <GuidedEmptyState
                    title="Belum ada hasil nilai siswa pada cakupan filter ini"
                    explanation="Nilai muncul setelah peserta mengumpulkan ujian resmi atau latihan pada mapel Anda."
                    actionLabel="Muat Ulang"
                    onAction={() => void loadResults()}
                  />
                </div>
              ) : (
                <ResponsiveDataTable
                  caption="Rekap nilai peserta per mapel dan paket"
                  rows={rows}
                  getRowKey={(r) => r.result_id}
                  enableSorting
                  enableColumnControls
                  tableId="teacher-package-results"
                  columns={[
                    {
                      key: 'student',
                      header: 'Siswa',
                      isRowHeader: true,
                      essential: true,
                      sortValue: (r) => r.nama,
                      render: (r) => (
                        <div className="text-xs">
                          <p className="font-semibold text-[var(--fg-primary)]">{r.nama}</p>
                          <p className="text-[11px] text-[var(--fg-muted)]">
                            NIS {r.nis} · {r.kelas}
                          </p>
                        </div>
                      ),
                    },
                    {
                      key: 'paket',
                      header: 'Paket & Mode',
                      sortValue: (r) => r.paket_id,
                      render: (r) => (
                        <div className="text-xs">
                          <p className="font-medium text-[var(--fg-primary)]">{r.paket_id}</p>
                          <p className="text-[11px] text-[var(--fg-muted)]">
                            {r.mapel} · {r.mode === 'OFFICIAL' ? 'Resmi' : 'Latihan'}
                          </p>
                        </div>
                      ),
                    },
                    {
                      key: 'breakdown',
                      header: 'B / S / K',
                      render: (r) => (
                        <span className="font-mono text-xs tabular-nums">
                          {r.jumlah_benar} / {r.jumlah_salah} / {r.tidak_dijawab}
                        </span>
                      ),
                    },
                    {
                      key: 'nilai',
                      header: 'Nilai',
                      essential: true,
                      sortValue: (r) => Number(r.nilai),
                      render: (r) => (
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-sm font-bold tabular-nums text-[var(--fg-primary)]">
                            {Number(r.nilai).toFixed(2)}
                          </span>
                          <Badge variant={Number(r.nilai) >= kkmThreshold ? 'success' : 'warning'}>
                            {Number(r.nilai) >= kkmThreshold ? 'Tuntas' : 'Remedial'}
                          </Badge>
                        </div>
                      ),
                    },
                  ]}
                />
              )}
            </Card>
          )}

          {activeTab === 'items' && (
            <div className="space-y-4">
              <Card className="p-4 text-xs">
                <div className="flex flex-wrap items-end gap-3">
                  <div className="min-w-[220px] flex-1 space-y-1">
                    <Label htmlFor={`${baseId}-ana-pkg`}>Pilih Paket untuk Analisis Butir</Label>
                    <Select
                      id={`${baseId}-ana-pkg`}
                      value={analysisPaketId}
                      onChange={(e) => setAnalysisPaketId(e.target.value)}
                    >
                      {(resultsData?.packages ?? []).map((p) => (
                        <option key={p.paket_id} value={p.paket_id}>
                          {p.paket_id} — {p.nama_paket}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div className="w-48 space-y-1">
                    <Label htmlFor={`${baseId}-ana-mode`}>Sumber Percobaan</Label>
                    <Select
                      id={`${baseId}-ana-mode`}
                      value={analysisMode}
                      onChange={(e) => setAnalysisMode(e.target.value as 'OFFICIAL' | 'PRACTICE' | 'ALL')}
                    >
                      <option value="OFFICIAL">Ujian Resmi</option>
                      <option value="PRACTICE">Latihan Mandiri</option>
                      <option value="ALL">Semua Mode</option>
                    </Select>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    loading={loadingAnalysis}
                    disabled={!analysisPaketId}
                    onClick={() => void handleRunItemAnalysis()}
                  >
                    <Calculator className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Hitung Analisis Butir</span>
                  </Button>
                </div>
                <p className="mt-2 text-[11px] text-[var(--fg-muted)]">
                  Dihitung sesuai permintaan (on-demand) maksimal 2.000 peserta selesai; tidak berjalan otomatis selama ujian berlangsung.
                </p>
              </Card>

              {analysisError && (
                <HumanReadableErrorAlert whatHappened={analysisError.title} whatToDoNext={analysisError.hint} />
              )}

              {analysisSummary && (
                <>
                  {analysisSummary.inProgressCount > 0 && (
                    <Alert variant="warning" title="Sesi Masih Berlangsung">
                      Masih ada {analysisSummary.inProgressCount} peserta berstatus IN_PROGRESS. Statistik hanya menghitung{' '}
                      {analysisSummary.totalFinalized} peserta yang sudah selesai.
                    </Alert>
                  )}
                  {analysisSummary.smallSampleMessage && (
                    <Alert variant="info" title="Catatan Ukuran Sampel">
                      {analysisSummary.smallSampleMessage}
                    </Alert>
                  )}
                  <Card className="overflow-hidden">
                    <ResponsiveDataTable
                      caption="Hasil analisis statistik klasik per butir soal"
                      rows={analysisSummary.items}
                      getRowKey={(item) => item.questionId}
                      enableSorting
                      columns={[
                        {
                          key: 'soal',
                          header: 'No / ID Soal',
                          isRowHeader: true,
                          essential: true,
                          sortValue: (i) => i.urutan,
                          render: (i) => (
                            <div className="space-y-0.5 text-xs">
                              <div className="flex flex-wrap items-center gap-1">
                                <span className="font-semibold">
                                  #{i.urutan} ({i.idSoal})
                                </span>
                                <Badge variant="neutral">{i.jenisSoal}</Badge>
                                {i.bonusActive && <Badge variant="info">Bonus</Badge>}
                                {i.revisionCount > 0 && <Badge variant="warning">Rev {i.revisionCount}</Badge>}
                              </div>
                            </div>
                          ),
                        },
                        {
                          key: 'difficulty',
                          header: 'Kesukaran (P)',
                          sortValue: (i) => i.difficultyP ?? -1,
                          render: (i) => (
                            <div className="space-y-0.5 text-xs tabular-nums">
                              <span className="font-mono font-semibold">
                                {i.difficultyP !== null ? i.difficultyP.toFixed(2) : '—'}
                              </span>
                              <p className="text-[11px] text-[var(--fg-muted)]">{i.difficultyLabel}</p>
                            </div>
                          ),
                        },
                        {
                          key: 'disc',
                          header: 'Daya Pembeda (D) / r_it',
                          sortValue: (i) => i.itemTotalR ?? i.discriminationD ?? -2,
                          render: (i) => (
                            <div className="space-y-0.5 text-xs tabular-nums">
                              <p className="font-mono">
                                D={i.discriminationD !== null ? i.discriminationD.toFixed(2) : '—'} · r=
                                {i.itemTotalR !== null ? i.itemTotalR.toFixed(2) : '—'}
                              </p>
                              <Badge
                                variant={
                                  i.qualityFlag === 'BAIK'
                                    ? 'success'
                                    : i.qualityFlag === 'PERLU TINJAUAN'
                                      ? 'warning'
                                      : 'neutral'
                                }
                              >
                                {i.qualityFlag}
                              </Badge>
                            </div>
                          ),
                        },
                        {
                          key: 'distractor',
                          header: 'Sebaran Opsi / Pernyataan',
                          render: (i) =>
                            i.statementRates ? (
                              <div className="flex flex-wrap gap-1 text-[11px]">
                                {i.statementRates.map((st) => (
                                  <Badge key={st.statementNo} variant="neutral">
                                    P{st.statementNo} ({st.expected}): {st.accuracyPct}%
                                  </Badge>
                                ))}
                              </div>
                            ) : (
                              <div className="space-y-0.5 text-[11px] text-[var(--fg-secondary)]">
                                <p className="font-mono">
                                  {i.optionRates
                                    .filter((o) => o.count > 0 || o.option !== 'KOSONG')
                                    .map((o) => `${o.option}:${o.ratePct}%`)
                                    .join(' · ')}
                                </p>
                                {i.pgkBreakdown && (
                                  <p className="text-[10px] text-[var(--fg-muted)]">
                                    Penuh {i.pgkBreakdown.fullPct}% · Parsial {i.pgkBreakdown.partialPct}% · Nol{' '}
                                    {i.pgkBreakdown.zeroPct}%
                                  </p>
                                )}
                              </div>
                            ),
                        },
                      ]}
                    />
                  </Card>
                </>
              )}
            </div>
          )}

          {activeTab === 'remedial' && (
            <div className="space-y-4">
              <Card className="p-4 text-xs">
                <div className="flex flex-wrap items-end justify-between gap-3">
                  <div className="flex flex-wrap items-end gap-3">
                    <div className="w-40 space-y-1">
                      <Label htmlFor={`${baseId}-kkm`}>Ambang KKM / KKTP</Label>
                      <Input
                        id={`${baseId}-kkm`}
                        type="number"
                        min={0}
                        max={100}
                        value={kkmThreshold}
                        onChange={(e) => {
                          setKkmDirty(true);
                          setKkmThreshold(Math.max(0, Math.min(100, Number(e.target.value) || 0)));
                        }}
                      />
                    </div>
                    <div className="w-56 space-y-1">
                      <Label htmlFor={`${baseId}-bucket`}>Kelompok Sasaran</Label>
                      <Select
                        id={`${baseId}-bucket`}
                        value={remedialBucket}
                        onChange={(e) => setRemedialBucket(e.target.value as 'BELOW_KKM' | 'PASSED_KKM')}
                      >
                        <option value="BELOW_KKM">Kandidat Remedial (&lt; {kkmThreshold})</option>
                        <option value="PASSED_KKM">Kandidat Pengayaan (&ge; {kkmThreshold})</option>
                      </Select>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={remedialRows.length === 0}
                      onClick={() =>
                        handleExportCsv(
                          remedialRows,
                          remedialBucket === 'BELOW_KKM' ? 'kandidat-remedial' : 'kandidat-pengayaan'
                        )
                      }
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Unduh Daftar ({remedialRows.length})</span>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="primary"
                      disabled={(resultsData?.packages?.length ?? 0) === 0}
                      onClick={() => void handleOpenRemedialPackage()}
                    >
                      <CopyPlus className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Buat Draf Paket Remedial</span>
                    </Button>
                  </div>
                </div>
              </Card>

              <Card className="overflow-hidden">
                {remedialRows.length === 0 ? (
                  <div className="p-4">
                    <GuidedEmptyState
                      title="Tidak ada siswa pada kelompok ambang KKM ini"
                      explanation={`Ubah nilai KKM (${kkmThreshold}) atau filter paket/kelas untuk melihat kelompok kandidat lainnya.`}
                    />
                  </div>
                ) : (
                  <ResponsiveDataTable
                    caption="Daftar siswa kandidat remedial atau pengayaan"
                    rows={remedialRows}
                    getRowKey={(r) => `${r.result_id}-rem`}
                    enableSorting
                    columns={[
                      {
                        key: 'nama',
                        header: 'Nama & NIS',
                        isRowHeader: true,
                        sortValue: (r) => r.nama,
                        render: (r) => (
                          <div className="text-xs">
                            <p className="font-semibold text-[var(--fg-primary)]">{r.nama}</p>
                            <p className="text-[11px] text-[var(--fg-muted)]">
                              NIS {r.nis} · {r.kelas}
                            </p>
                          </div>
                        ),
                      },
                      {
                        key: 'paket',
                        header: 'Paket & Mapel',
                        render: (r) => (
                          <span className="text-xs">
                            {r.paket_id} ({r.mapel})
                          </span>
                        ),
                      },
                      {
                        key: 'nilai',
                        header: 'Nilai',
                        sortValue: (r) => Number(r.nilai),
                        render: (r) => (
                          <Badge variant={Number(r.nilai) >= kkmThreshold ? 'success' : 'warning'}>
                            {Number(r.nilai).toFixed(2)}
                          </Badge>
                        ),
                      },
                    ]}
                  />
                )}
              </Card>
            </div>
          )}
        </>
      )}

      <PackageDuplicateDialog
        accessToken={accessToken}
        pkg={duplicateSourcePkg}
        existingIds={allPackageIds}
        teacherMode={role === 'GURU' && staffId ? { staffId } : undefined}
        onClose={() => setDuplicateSourcePkg(null)}
        onDone={(msg) => {
          setDuplicateSourcePkg(null);
          setFeedbackSuccess(msg);
        }}
      />
      {role === 'GURU' && (
        <p className="flex items-center gap-1.5 text-[11px] text-[var(--fg-muted)]">
          <BookOpen className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>Draf paket remedial berstatus DRAFT dapat diisi soal baru dan dijadwalkan ulang oleh Admin tanpa mengganggu nilai resmi periode aktif.</span>
        </p>
      )}
    </div>
  );
};

export default TeacherResultsAndAnalysisPanel;
