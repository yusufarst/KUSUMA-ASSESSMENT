import React, { useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  KeyRound,
  ShieldAlert,
  Upload,
  XCircle,
} from 'lucide-react';
import { ConsequenceConfirmDialog } from '@/components/patterns/ConsequenceConfirmDialog';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import { extractAdminErrorInfo } from '@/lib/adminApi';
import { triggerBlobDownload } from '@/lib/excelSecurity';
import type {
  MasterEntityKind,
  MasterImportCommitResult,
  MasterImportCommitStrategy,
  MasterImportParsePlan,
  MasterImportProgress,
  MasterRowDisposition,
  StagedMasterRow,
} from '@/lib/masterImport/types';

export interface AdminMasterImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accessToken: string;
  defaultEntity?: MasterEntityKind | 'AUTO';
  onSuccessCommit: () => Promise<void>;
}

const ENTITY_OPTIONS: Array<{ value: MasterEntityKind | 'AUTO'; label: string }> = [
  { value: 'AUTO', label: 'Deteksi Otomatis Multi-Sheet (.xlsx)' },
  { value: 'SISWA', label: 'Siswa / Peserta Didik (SISWA)' },
  { value: 'PENGAWAS', label: 'Pengawas Ruang (PENGAWAS)' },
  { value: 'RUANG', label: 'Ruang Ujian (RUANG)' },
  { value: 'SESI_UJIAN', label: 'Jadwal Sesi Ujian (SESI_UJIAN)' },
  { value: 'PENUGASAN_PENGAWAS', label: 'Penugasan Pengawas (PENUGASAN_PENGAWAS)' },
  { value: 'PESERTA_UJIAN', label: 'Penempatan Peserta Ujian (PESERTA_UJIAN)' },
];

export const AdminMasterImportDialog: React.FC<AdminMasterImportDialogProps> = ({
  open,
  onOpenChange,
  accessToken,
  defaultEntity = 'AUTO',
  onSuccessCommit,
}) => {
  const [entityOverride, setEntityOverride] = useState<MasterEntityKind | 'AUTO'>(defaultEntity);
  const [strategy, setStrategy] = useState<MasterImportCommitStrategy>('INSERT_ONLY');
  const [parsing, setParsing] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [progress, setProgress] = useState<MasterImportProgress | null>(null);
  const [plan, setPlan] = useState<MasterImportParsePlan | null>(null);
  const [rows, setRows] = useState<StagedMasterRow[]>([]);
  const [filterDisp, setFilterDisp] = useState<'ALL' | MasterRowDisposition>('ALL');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [commitResult, setCommitResult] = useState<MasterImportCommitResult | null>(null);
  const [errorBanner, setErrorBanner] = useState<{ title: string; hint: string } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const submittingRef = useRef(false);

  const entitySelectId = useId();
  const strategySelectId = useId();
  const fileInputId = useId();

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen && abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    onOpenChange(nextOpen);
  };

  const handleDownloadTemplate = async () => {
    setErrorBanner(null);
    try {
      const { generateMasterImportTemplateXlsx } = await import('@/lib/masterImport/committer');
      const blob = await generateMasterImportTemplateXlsx();
      triggerBlobDownload(blob, 'Template_Master_Data_MAS_V4.xlsx');
    } catch (err) {
      setErrorBanner(extractAdminErrorInfo(err));
    }
  };

  const handleDownloadReceipts = async () => {
    if (!commitResult?.provisionReceipts.length) return;
    const { generateOneTimeCredentialSlipCsv } = await import('@/lib/masterImport/committer');
    const blob = generateOneTimeCredentialSlipCsv(commitResult.provisionReceipts);
    triggerBlobDownload(blob, `Slip_PIN_Aktivasi_${new Date().toISOString().slice(0, 10)}.csv`);
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setErrorBanner(null);
    setCommitResult(null);
    setPlan(null);
    setRows([]);
    setParsing(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const [{ fetchMasterServerSnapshot }, { parseMasterWorkbookFile }] = await Promise.all([
        import('@/lib/masterImport/committer'),
        import('@/lib/masterImport/parser'),
      ]);

      setProgress({
        phase: 'PARSING',
        entityLabel: 'Server',
        processed: 0,
        total: 1,
        message: 'Mengambil referensi data aktif dari server sekolah untuk pemeriksaan duplikasi & relasi data...',
      });

      const snapshot = await fetchMasterServerSnapshot(accessToken);
      const parsedPlan = await parseMasterWorkbookFile({
        file,
        snapshot,
        strategy,
        entityOverride,
        signal: controller.signal,
        onProgress: setProgress,
      });

      setPlan(parsedPlan);
      setRows(parsedPlan.rows);
      setFilterDisp('ALL');
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        setErrorBanner({
          title: 'Pembacaan berkas dibatalkan.',
          hint: 'Pilih ulang berkas Excel/CSV apabila ingin melanjutkan impor.',
        });
      } else {
        setErrorBanner(extractAdminErrorInfo(err));
      }
    } finally {
      abortRef.current = null;
      setParsing(false);
    }
  };

  const handleStrategyChange = async (nextStrategy: MasterImportCommitStrategy) => {
    setStrategy(nextStrategy);
    if (!plan) return;
    try {
      const [{ fetchMasterServerSnapshot }, { revalidateMasterImportPlan }] = await Promise.all([
        import('@/lib/masterImport/committer'),
        import('@/lib/masterImport/parser'),
      ]);
      const snapshot = await fetchMasterServerSnapshot(accessToken);
      const nextPlan = revalidateMasterImportPlan(rows, snapshot, nextStrategy, {
        fileName: plan.fileName,
        detectedSheets: plan.detectedSheets,
        ignoredSheets: plan.ignoredSheets,
      });
      setPlan(nextPlan);
      setRows(nextPlan.rows);
    } catch (err) {
      setErrorBanner(extractAdminErrorInfo(err));
    }
  };

  const toggleRowIncluded = (rowKey: string) => {
    setRows((prev) =>
      prev.map((row) =>
        row.rowKey === rowKey && row.disposition !== 'ERROR'
          ? { ...row, includeInCommit: !row.includeInCommit }
          : row
      )
    );
  };

  const counts = useMemo(() => {
    let validNew = 0;
    let update = 0;
    let skip = 0;
    let warning = 0;
    let error = 0;
    let selectedCommit = 0;
    for (const r of rows) {
      if (r.disposition === 'NEW') validNew += 1;
      else if (r.disposition === 'UPDATE') update += 1;
      else if (r.disposition === 'SKIP_EXISTING') skip += 1;
      else if (r.disposition === 'WARNING') warning += 1;
      else if (r.disposition === 'ERROR') error += 1;
      if (r.includeInCommit && r.disposition !== 'ERROR') selectedCommit += 1;
    }
    return { total: rows.length, validNew, update, skip, warning, error, selectedCommit };
  }, [rows]);

  const filteredRows = useMemo(() => {
    if (filterDisp === 'ALL') return rows;
    return rows.filter((r) => r.disposition === filterDisp);
  }, [filterDisp, rows]);

  const handleCommit = async () => {
    if (!plan || submittingRef.current || counts.selectedCommit === 0) return;
    submittingRef.current = true;
    setCommitting(true);
    setErrorBanner(null);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const { commitMasterImportPlan } = await import('@/lib/masterImport/committer');
      const result = await commitMasterImportPlan({
        accessToken,
        plan: { ...plan, rows },
        signal: controller.signal,
        onProgress: setProgress,
      });
      setCommitResult(result);
      await onSuccessCommit();
    } catch (err) {
      setErrorBanner(extractAdminErrorInfo(err));
    } finally {
      abortRef.current = null;
      submittingRef.current = false;
      setCommitting(false);
    }
  };

  const progressPct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.processed / progress.total) * 100))
      : 0;

  return (
    <>
      <NativeDialog
        open={open}
        onOpenChange={handleClose}
        className="mas-dialog-xl"
        closedBy={committing ? 'none' : 'closerequest'}
        title="Impor Massal Master Data (.xlsx / .csv)"
        description="Impor aman untuk Ruang, Sesi Ujian, Pengawas, Siswa (NIS terjaga awalan nol), Penugasan Pengawas, dan Peserta Ujian dengan pemeriksaan relasi data & duplikasi sebelum disimpan."
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
            <div className="space-y-0.5 text-xs">
              <p className="font-semibold text-[var(--fg-primary)]">
                Urutan Relasi &amp; Keamanan Kredensial Terjamin
              </p>
              <p className="text-[var(--fg-secondary)]">
                Data master diperiksa sebelum disimpan; kode paket yang belum jelas seperti{' '}
                <code>EKO-11</code> ditolak untuk diperiksa dan akun baru menerima PIN aktivasi acak
                sekali-lihat tanpa menyimpan sandi polos.
              </p>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => void handleDownloadTemplate()}>
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Unduh Template Master (.xlsx)</span>
            </Button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
            <div className="space-y-1 sm:col-span-5">
              <Label htmlFor={entitySelectId}>Mode Pembacaan Sheet</Label>
              <Select
                id={entitySelectId}
                value={entityOverride}
                disabled={parsing || committing}
                onChange={(e) => setEntityOverride(e.target.value as MasterEntityKind | 'AUTO')}
              >
                {ENTITY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
            </div>

            <div className="space-y-1 sm:col-span-4">
              <Label htmlFor={strategySelectId}>Penanganan Data Sudah Ada</Label>
              <Select
                id={strategySelectId}
                value={strategy}
                disabled={parsing || committing}
                onChange={(e) =>
                  void handleStrategyChange(e.target.value as MasterImportCommitStrategy)
                }
              >
                <option value="INSERT_ONLY">Tambah Data Baru Saja (Lewati Duplikat)</option>
                <option value="UPSERT_SAFE">Tambah + Perbarui Metadata Aman</option>
              </Select>
            </div>

            <div className="space-y-1 sm:col-span-3">
              <Label htmlFor={fileInputId}>Pilih Berkas Excel / CSV</Label>
              <Input
                id={fileInputId}
                type="file"
                accept=".xlsx,.csv"
                disabled={parsing || committing}
                onChange={(e) => void handleFileChange(e)}
                className="cursor-pointer file:mr-2 file:rounded file:border-0 file:bg-[var(--brand-tint)] file:px-2.5 file:py-1 file:text-xs file:font-semibold file:text-[var(--brand-primary)]"
              />
            </div>
          </div>

          {(parsing || committing || progress) && (
            <div className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span role="status" className="font-medium text-[var(--fg-primary)]">
                  {progress?.message ?? 'Memproses...'}
                </span>
                <span className="tabular-nums-strict font-semibold text-[var(--brand-primary)]">
                  {progressPct}%
                </span>
              </div>
              <progress
                className="mas-progress"
                aria-label="Kemajuan pemrosesan impor master data"
                max={100}
                value={progressPct}
              />
            </div>
          )}

          {errorBanner && (
            <Alert variant="danger" role="alert" title={errorBanner.title}>
              <p className="text-xs text-[var(--fg-secondary)]">{errorBanner.hint}</p>
            </Alert>
          )}

          {plan && (
            <div className="space-y-3">
              {plan.ambiguousPackageNotes.length > 0 && (
                <Alert variant="warning" role="alert" title="Kode Paket Ambigu / Tidak Terdaftar Dihentikan">
                  <ul className="list-disc space-y-0.5 pl-4 text-xs text-[var(--fg-secondary)]">
                    {plan.ambiguousPackageNotes.map((msg) => (
                      <li key={msg}>{msg}</li>
                    ))}
                  </ul>
                </Alert>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter hasil validasi master">
                  {(
                    [
                      { id: 'ALL', label: 'Semua', count: counts.total },
                      { id: 'NEW', label: 'Siap Tambah', count: counts.validNew },
                      { id: 'UPDATE', label: 'Siap Perbarui', count: counts.update },
                      { id: 'WARNING', label: 'Perlu Perhatian', count: counts.warning },
                      { id: 'SKIP_EXISTING', label: 'Sudah Ada (Lewati)', count: counts.skip },
                      { id: 'ERROR', label: 'Bermasalah', count: counts.error },
                    ] as const
                  ).map((pill) => (
                    <button
                      key={pill.id}
                      type="button"
                      onClick={() => setFilterDisp(pill.id)}
                      className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium ${
                        filterDisp === pill.id
                          ? 'border-[var(--brand-tint-border)] bg-[var(--brand-tint)] font-semibold text-[var(--brand-primary)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--fg-secondary)]'
                      }`}
                    >
                      <span>{pill.label}</span>
                      <span className="tabular-nums-strict font-bold">{pill.count}</span>
                    </button>
                  ))}
                </div>

                <span className="text-xs text-[var(--fg-muted)]">
                  Dipilih disimpan: <strong className="tabular-nums text-[var(--fg-primary)]">{counts.selectedCommit}</strong> baris
                </span>
              </div>

              <div className="max-h-72 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="sticky top-0 bg-[var(--bg-subtle)] text-[11px] uppercase tracking-wide text-[var(--fg-secondary)]">
                    <tr>
                      <th className="w-10 border-b border-[var(--border-subtle)] px-2.5 py-2 text-center">Pilih</th>
                      <th className="w-28 border-b border-[var(--border-subtle)] px-2.5 py-2">Entitas</th>
                      <th className="w-14 border-b border-[var(--border-subtle)] px-2.5 py-2">Baris</th>
                      <th className="border-b border-[var(--border-subtle)] px-2.5 py-2">Ringkasan Data</th>
                      <th className="w-36 border-b border-[var(--border-subtle)] px-2.5 py-2">Status &amp; Validasi</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRows.slice(0, 250).map((r) => {
                      const hasErr = r.disposition === 'ERROR';
                      return (
                        <tr key={r.rowKey} className="border-b border-[var(--border-subtle)] last:border-b-0">
                          <td className="px-2.5 py-2 text-center align-top">
                            <input
                              type="checkbox"
                              checked={r.includeInCommit && !hasErr}
                              disabled={hasErr || committing}
                              aria-label={`Sertakan ${r.summaryTitle}`}
                              onChange={() => toggleRowIncluded(r.rowKey)}
                            />
                          </td>
                          <td className="px-2.5 py-2 align-top font-mono text-[11px] text-[var(--fg-secondary)]">
                            {r.sheetName}
                          </td>
                          <td className="px-2.5 py-2 align-top tabular-nums-strict text-[var(--fg-muted)]">
                            #{r.sourceRowNumber}
                          </td>
                          <td className="px-2.5 py-2 align-top">
                            <p className="font-semibold text-[var(--fg-primary)]">{r.summaryTitle}</p>
                            <p className="text-[11px] text-[var(--fg-secondary)]">{r.summaryDetail}</p>
                            {r.issues.length > 0 && (
                              <ul className="mt-1 space-y-0.5 text-[11px] text-[var(--status-danger)]">
                                {r.issues.map((issue) => (
                                  <li key={issue} className="flex items-start gap-1">
                                    <XCircle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                                    <span>{issue}</span>
                                  </li>
                                ))}
                              </ul>
                            )}
                            {r.warnings.length > 0 && (
                              <ul className="mt-1 space-y-0.5 text-[11px] text-[var(--status-warning)]">
                                {r.warnings.map((w) => (
                                  <li key={w} className="flex items-start gap-1">
                                    <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                                    <span>{w}</span>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </td>
                          <td className="px-2.5 py-2 align-top">
                            {r.disposition === 'NEW' && (
                              <Badge variant="success" dot>
                                Baru
                              </Badge>
                            )}
                            {r.disposition === 'UPDATE' && (
                              <Badge variant="info" dot>
                                Perbarui
                              </Badge>
                            )}
                            {r.disposition === 'WARNING' && (
                              <Badge variant="warning" dot>
                                Peringatan
                              </Badge>
                            )}
                            {r.disposition === 'SKIP_EXISTING' && (
                              <Badge variant="neutral">Sudah Ada</Badge>
                            )}
                            {r.disposition === 'ERROR' && (
                              <Badge variant="danger" dot>
                                Ditolak
                              </Badge>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {filteredRows.length > 250 && (
                  <p className="border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 text-[11px] text-[var(--fg-muted)]">
                    Menampilkan 250 dari {filteredRows.length} baris dalam ringkasan pemeriksaan; seluruh baris terpilih tetap
                    diproses berbatch saat disimpan.
                  </p>
                )}
              </div>
            </div>
          )}

          {commitResult && (
            <div className="space-y-3">
              <Alert
                variant={commitResult.failedCount > 0 ? 'warning' : 'success'}
                role="status"
                title={`Hasil Eksekusi Impor (${commitResult.batchCount} batch)`}
              >
                <div className="space-y-1 text-xs text-[var(--fg-secondary)]">
                  <p>
                    <CheckCircle2 className="mr-1 inline h-3.5 w-3.5 text-[var(--status-success)]" aria-hidden="true" />
                    Ditambahkan: <strong>{commitResult.insertedCount}</strong> · Diperbarui:{' '}
                    <strong>{commitResult.updatedCount}</strong> · Dilewati:{' '}
                    <strong>{commitResult.skippedCount}</strong> · Gagal:{' '}
                    <strong>{commitResult.failedCount}</strong>
                  </p>
                  {commitResult.errors.length > 0 && (
                    <ul className="list-disc pl-4 text-[var(--status-danger)]">
                      {commitResult.errors.slice(0, 10).map((e) => (
                        <li key={e.rowKey}>
                          {e.entityKind} baris #{e.sourceRowNumber}: {e.message}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </Alert>

              {commitResult.provisionReceipts.length > 0 && (
                <div className="space-y-2 rounded-lg border border-[var(--status-info-border)] bg-[var(--status-info-bg)] p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-[var(--fg-primary)]">
                      <KeyRound className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
                      <span>
                        Daftar PIN Aktivasi Awal Sekali-Lihat ({commitResult.provisionReceipts.length} akun baru)
                      </span>
                    </div>
                    <Button type="button" size="sm" variant="primary" onClick={() => void handleDownloadReceipts()}>
                      <FileSpreadsheet className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Unduh Slip PIN (.csv)</span>
                    </Button>
                  </div>
                  <p className="text-[var(--fg-secondary)]">
                    Unduh atau salin daftar ini sebelum menutup dialog. Kata sandi terenkripsi penuh dan tidak pernah
                    dapat dibaca ulang setelah jendela ditutup.
                  </p>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3">
            <div className="flex items-center gap-1.5 text-[11px] text-[var(--fg-muted)]">
              <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>Angka nol di depan NIS (mis. 009501) dijaga sebagai teks tetap.</span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {committing && abortRef.current && (
                <Button type="button" variant="outline" onClick={() => abortRef.current?.abort()}>
                  Batalkan Impor
                </Button>
              )}
              <Button type="button" variant="outline" disabled={committing} onClick={() => handleClose(false)}>
                Tutup
              </Button>
              <Button
                type="button"
                variant="primary"
                disabled={!plan || counts.selectedCommit === 0 || committing || parsing}
                onClick={() => setConfirmOpen(true)}
              >
                <Upload className="h-4 w-4" aria-hidden="true" />
                <span>Simpan {counts.selectedCommit} Baris ke Server</span>
              </Button>
            </div>
          </div>
        </div>
      </NativeDialog>

      <ConsequenceConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Konfirmasi Impor Master Data ke Server Live?"
        summary={`Anda akan memproses ${counts.selectedCommit} baris valid dari berkas ${plan?.fileName ?? 'pilihan'}.`}
        consequences={[
          `${counts.validNew + counts.warning} baris baru akan ditambahkan sesuai urutan dependensi (Ruang → Sesi → Pengawas → Siswa → Penugasan → Peserta).`,
          `${strategy === 'UPSERT_SAFE' ? counts.update : 0} baris yang sudah ada hanya akan diperbarui metadata amannya — kata sandi aktif maupun yang sudah diubah pengguna tidak pernah direset ulang.`,
          `Hanya akun baru yang belum terdaftar yang diprovisi lewat Edge auth-resolve-login dengan sandi awal sementara.`,
        ]}
        confirmLabel="Lanjutkan Impor Sekarang"
        riskTone="warning"
        onConfirm={() => handleCommit()}
      />
    </>
  );
};
