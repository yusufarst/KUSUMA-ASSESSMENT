import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, FileSpreadsheet, FileText, Lock, Pencil, Upload, Wrench } from 'lucide-react';
import { SmartImportRepairPanel } from '@/components/admin/SmartImportRepairPanel';
import { ConsequenceConfirmDialog } from '@/components/patterns/ConsequenceConfirmDialog';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import { type AdminBulkImportResult, type AdminQuestionUpsertInput, bulkImportQuestionsToPackage } from '@/lib/adminApi';
import { MEDIA_STANDARD_MAX_BYTES, blobToUint8Array, computeSha256Hex } from '@/lib/examMedia';
import { detectAndNormalizeSingleKeyPgk, stripHtmlToPlainText } from '@/lib/questionSanitizer';
import { recomputeSmartImportRows } from '@/lib/smartImport/diagnostics';
import { fieldTitle } from '@/lib/smartImport/fieldLabels';
import {
  deleteSmartImportDraft,
  findPreviousImport,
  loadSmartImportDraft,
  ownerIdFromAccessToken,
  recordImportCommit,
  saveSmartImportDraft,
  type SmartImportDraft,
  type SmartImportHistoryEntry,
} from '@/lib/smartImport/draftStore';
import { attachImageToField, precheckRowBudgets, removeImageFromField, stageRepairAsset, type ImageField } from '@/lib/smartImport/repairOps';
import {
  SCHOOL_EXAMPLE_DOCX_FILENAME,
  SCHOOL_TEMPLATE_DOCX_FILENAME,
  SCHOOL_TEMPLATE_PUBLIC_DIR,
  SCHOOL_TEMPLATE_XLSX_FILENAME,
} from '@/lib/smartImport/schoolTemplateFiles';
import type { SmartImportCandidateRow, SmartImportCommitMode, SmartImportParseResult, SmartImportProgress } from '@/lib/smartImport/types';
import type { QuestionType } from '@/types/domain';

export interface AdminSmartImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accessToken: string;
  paketId: string;
  namaPaket: string;
  existingQuestionIds: string[];
  defaultNextUrutan: number;
  isLockedByActiveExam: boolean;
  teacherMode?: boolean;
  onSuccessCommit: (result: AdminBulkImportResult) => Promise<void>;
}

/** Long repair messages must wrap inside the row instead of widening the table and clipping the action column. */
const ISSUE_BADGE_CLASS = 'max-w-full items-start whitespace-normal rounded-lg text-left';

type ReviewFilter = 'ALL' | 'READY' | 'NEEDS_REPAIR';

function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const formatTime = (ms: number) =>
  new Date(ms).toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

/**
 * SL6 Smart Import review & repair workspace (Admin and Guru). Parsing is local (no paid AI, no upload); the draft is
 * kept on this device until the teacher confirms saving. Only READY questions can be saved; questions needing repair
 * stay in the draft so one broken image/table/formula never forces re-uploading the whole Word document.
 * Subject authorization, ACX confirmation, idempotency and media limits are enforced again by the server.
 */
export const AdminSmartImportDialog: React.FC<AdminSmartImportDialogProps> = ({
  open,
  onOpenChange,
  accessToken,
  paketId,
  namaPaket,
  existingQuestionIds,
  defaultNextUrutan,
  isLockedByActiveExam,
  teacherMode = false,
  onSuccessCommit,
}) => {
  const [parsing, setParsing] = useState(false);
  const [progress, setProgress] = useState<SmartImportProgress | null>(null);
  const [parseResult, setParseResult] = useState<SmartImportParseResult | null>(null);
  const [rows, setRows] = useState<SmartImportCandidateRow[]>([]);
  const [filterMode, setFilterMode] = useState<ReviewFilter>('ALL');
  const [editingRowKey, setEditingRowKey] = useState<string | null>(null);
  const [commitMode, setCommitMode] = useState<SmartImportCommitMode>('MERGE_UPSERT');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [fileSha, setFileSha] = useState<string>('');
  const [previousImport, setPreviousImport] = useState<SmartImportHistoryEntry | null>(null);
  const [draftOffer, setDraftOffer] = useState<SmartImportDraft | null>(null);
  const [draftNote, setDraftNote] = useState<string | null>(null);

  const ownerId = useMemo(() => ownerIdFromAccessToken(accessToken), [accessToken]);
  const abortControllerRef = useRef<AbortController | null>(null);
  const isCommittingRef = useRef(false);
  const fileInputId = useId();
  const modeGroupName = useId();

  const recompute = (next: SmartImportCandidateRow[]) => recomputeSmartImportRows(next, existingQuestionIds);

  // Offer an existing draft for this package (this device, this account) when the dialog opens.
  useEffect(() => {
    if (!open || parseResult) return;
    let cancelled = false;
    void loadSmartImportDraft(ownerId, paketId).then((d) => {
      if (!cancelled) setDraftOffer(d && d.rows.some((r) => !r.committed) ? d : null);
    });
    return () => {
      cancelled = true;
    };
  }, [open, ownerId, paketId, parseResult]);

  // Autosave the draft (debounced) so repairs survive closing the dialog, a refresh or a failed save.
  useEffect(() => {
    if (!parseResult || rows.length === 0) return;
    const handle = setTimeout(() => {
      const { rows: _omit, ...meta } = parseResult;
      void _omit;
      void saveSmartImportDraft({
        key: `${ownerId}::${paketId}`,
        ownerId,
        paketId,
        fileName: parseResult.fileName,
        fileSha256: fileSha,
        savedAt: Date.now(),
        parseResult: meta,
        rows,
      }).then((outcome) =>
        setDraftNote(
          outcome === 'SAVED'
            ? `Draf tersimpan di perangkat ini (${formatTime(Date.now())}).`
            : outcome === 'TOO_LARGE'
              ? 'Draf terlalu besar untuk disimpan di perangkat; selesaikan perbaikan sebelum menutup.'
              : 'Draf tidak dapat disimpan di perangkat ini (penyimpanan browser tidak tersedia).'
        )
      );
    }, 800);
    return () => clearTimeout(handle);
  }, [rows, parseResult, ownerId, paketId, fileSha]);

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen && abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    onOpenChange(nextOpen);
  };

  const resumeDraft = (d: SmartImportDraft) => {
    setParseResult({ ...d.parseResult, rows: d.rows });
    setRows(recompute(d.rows));
    setFileSha(d.fileSha256);
    setPreviousImport(findPreviousImport(paketId, d.fileSha256));
    setDraftOffer(null);
    setInfoMsg(`Melanjutkan draf "${d.fileName}" yang disimpan ${formatTime(d.savedAt)}.`);
  };

  const discardDraft = async () => {
    await deleteSmartImportDraft(ownerId, paketId);
    setDraftOffer(null);
    if (parseResult) {
      setParseResult(null);
      setRows([]);
      setEditingRowKey(null);
    }
    setInfoMsg('Draf dihapus dari perangkat ini.');
  };

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setErrorMsg(null);
    setInfoMsg(null);
    setParseResult(null);
    setRows([]);
    setEditingRowKey(null);
    setDraftOffer(null);
    setParsing(true);

    const ac = new AbortController();
    abortControllerRef.current = ac;

    try {
      const sha = await computeSha256Hex(await blobToUint8Array(file));
      setFileSha(sha);
      setPreviousImport(findPreviousImport(paketId, sha));
      const { parseSmartImportFile } = await import('@/lib/smartImport/parsers');
      const result = await parseSmartImportFile({
        file,
        existingQuestionIds,
        startingOrder: defaultNextUrutan,
        signal: ac.signal,
        onProgress: setProgress,
      });
      setProgress({ phase: 'VALIDATING', processed: 90, total: 100, message: 'Memeriksa ukuran gambar terhadap batas 300 KiB…' });
      const budgeted = recompute(await precheckRowBudgets(result.rows, MEDIA_STANDARD_MAX_BYTES));
      setParseResult({ ...result, rows: budgeted });
      setRows(budgeted);
      setFilterMode(budgeted.some((r) => r.readiness === 'NEEDS_REPAIR') ? 'NEEDS_REPAIR' : 'ALL');
      if (budgeted.length === 0) {
        setErrorMsg('Berkas terbaca, tetapi tidak ada soal yang terdeteksi. Pastikan memakai templat No | Jenis | Isi | Jawaban.');
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setErrorMsg('Pembacaan berkas dibatalkan sebelum selesai.');
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Gagal membaca berkas impor.');
      }
    } finally {
      setParsing(false);
      abortControllerRef.current = null;
    }
  };

  const handleLegacyTemplate = async (kind: 'DOCX' | 'CSV' | 'TXT') => {
    try {
      const mod = await import('@/lib/smartImport/templates');
      if (kind === 'DOCX') triggerBlobDownload(await mod.generateQuestionBankTemplateMasterDocx(), mod.MASTER_DOCX_TEMPLATE_FILENAME);
      else if (kind === 'CSV') triggerBlobDownload(await mod.generateQuestionBankTemplateCsv(), 'template-bank-soal-masv4.csv');
      else triggerBlobDownload(mod.generateQuestionBankTemplateTxt(), 'template-bank-soal-masv4.txt');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Gagal membuat berkas template.');
    }
  };

  const patchRow = (rowKey: string, patch: Partial<SmartImportCandidateRow>) => {
    setRows((prev) => recompute(prev.map((r) => (r.rowKey === rowKey ? { ...r, ...patch } : r))));
  };

  const attachImage = async (rowKey: string, field: ImageField, image: { bytes: Uint8Array; mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; width: number; height: number; fileName: string }) => {
    const row = rows.find((r) => r.rowKey === rowKey);
    if (!row) return;
    const asset = await stageRepairAsset({
      rowKey,
      field,
      bytes: image.bytes,
      mimeType: image.mimeType,
      width: image.width,
      height: image.height,
      altText: `${fieldTitle(field, row.jenis_soal)} soal nomor ${row.displayNumber ?? row.urutan}`,
    });
    if (asset.budgetCheck === 'TOO_LARGE') {
      throw new Error('Gambar tidak dapat dibuat ringan (> 500 KiB) tanpa kehilangan keterbacaan. Pilih gambar yang lebih sederhana atau dipotong.');
    }
    setRows((prev) => recompute(prev.map((r) => (r.rowKey === rowKey ? attachImageToField(r, field, asset) : r))));
  };

  const removeImage = (rowKey: string, field: ImageField, assetId: string) => {
    setRows((prev) => recompute(prev.map((r) => (r.rowKey === rowKey ? removeImageFromField(r, field, assetId) : r))));
  };

  const setExceptionalReason = (rowKey: string, assetId: string, reason: string) => {
    setRows((prev) =>
      recompute(
        prev.map((r) =>
          r.rowKey === rowKey ? { ...r, mediaAssets: r.mediaAssets.map((a) => (a.id === assetId ? { ...a, exceptionalReason: reason.slice(0, 300) } : a)) } : r
        )
      )
    );
  };

  const pending = useMemo(() => rows.filter((r) => !r.committed), [rows]);
  const summary = useMemo(() => {
    const ready = pending.filter((r) => r.readiness === 'READY');
    const needsRepair = pending.filter((r) => r.readiness !== 'READY');
    const selected = pending.filter((r) => r.includeInCommit);
    return {
      total: pending.length,
      ready: ready.length,
      needsRepair: needsRepair.length,
      warnings: pending.filter((r) => (r.repairIssues ?? []).some((i) => i.severity === 'WARNING') || r.validationWarnings.length > 0).length,
      blockingErrors: pending.reduce((s, r) => s + (r.repairIssues ?? []).filter((i) => i.severity === 'BLOCKING').length + r.validationErrors.length, 0),
      selectedCount: selected.length,
      selectedBlocked: selected.filter((r) => r.readiness !== 'READY').length,
      committed: rows.length - pending.length,
      exceptionalImages: selected.flatMap((r) => r.mediaAssets.filter((a) => a.budgetCheck === 'EXCEPTIONAL_NEEDED')).length,
    };
  }, [pending, rows.length]);

  const filteredRows = useMemo(() => {
    if (filterMode === 'READY') return pending.filter((r) => r.readiness === 'READY');
    if (filterMode === 'NEEDS_REPAIR') return pending.filter((r) => r.readiness !== 'READY');
    return pending;
  }, [pending, filterMode]);

  const editingRow = useMemo(() => rows.find((r) => r.rowKey === editingRowKey) ?? null, [rows, editingRowKey]);

  const legacyTypeCount = pending.filter((r) => !r.typeReviewed && (r.repairIssues ?? []).some((i) => i.code === 'TYPE_INFERRED_FROM_LEGACY')).length;
  const markLegacyTypesReviewed = () => {
    setRows((prev) =>
      recompute(prev.map((r) => (!r.committed && (r.importIssues ?? []).some((i) => i.code === 'TYPE_INFERRED_FROM_LEGACY') ? { ...r, typeReviewed: true } : r)))
    );
  };

  const selectReadyOnly = () => {
    setRows((prev) => recompute(prev.map((r) => (r.committed ? r : { ...r, includeInCommit: r.readiness === 'READY' }))));
  };

  const handleConfirmCommit = async () => {
    if (isCommittingRef.current || committing || isLockedByActiveExam) return;
    const selectedRows = pending.filter((r) => r.includeInCommit);
    if (selectedRows.length === 0) {
      setErrorMsg('Pilih minimal 1 soal yang siap disimpan.');
      return;
    }
    if (selectedRows.some((r) => r.readiness !== 'READY')) {
      setErrorMsg('Masih ada soal terpilih yang perlu diperbaiki. Perbaiki dulu, atau tekan "Pilih yang siap saja".');
      return;
    }

    isCommittingRef.current = true;
    setCommitting(true);
    setErrorMsg(null);
    try {
      const payloadRows: AdminQuestionUpsertInput[] = selectedRows.map((r, idx) => {
        const pgkNorm = detectAndNormalizeSingleKeyPgk({ jenis_soal: r.jenis_soal, kunci_jawaban: r.kunci_jawaban, pertanyaan_html: r.pertanyaan_html });
        return {
          id_soal: r.id_soal.trim(),
          urutan: commitMode === 'REPLACE_PACKAGE' ? idx + 1 : r.urutan,
          jenis_soal: pgkNorm.jenis_soal,
          pertanyaan_html: r.pertanyaan_html,
          opsi_a: r.opsi_a,
          opsi_b: r.opsi_b,
          opsi_c: r.opsi_c,
          opsi_d: r.opsi_d,
          opsi_e: r.opsi_e,
          kunci_jawaban: pgkNorm.kunci_jawaban,
          poin: Number(r.poin) || 1,
          status: r.status,
          pendingMediaAssets: r.mediaAssets,
        };
      });

      const res = await bulkImportQuestionsToPackage(accessToken, { paketId, mode: commitMode, rows: payloadRows, teacherMode });
      const savedKeys = new Set(selectedRows.map((r) => r.rowKey));
      const nextRows = rows.map((r) => (savedKeys.has(r.rowKey) ? { ...r, committed: true, includeInCommit: false } : r));
      recordImportCommit({ paketId, fileSha256: fileSha, committedAt: Date.now(), committedCount: selectedRows.length });
      await onSuccessCommit(res);
      const remaining = nextRows.filter((r) => !r.committed);
      if (remaining.length === 0) {
        await deleteSmartImportDraft(ownerId, paketId);
        handleClose(false);
      } else {
        setRows(recompute(nextRows));
        setFilterMode('NEEDS_REPAIR');
        setInfoMsg(`${selectedRows.length} soal tersimpan ke paket. ${remaining.length} soal lain tetap di draf untuk diperbaiki.`);
      }
    } catch (err) {
      setErrorMsg(
        `${err instanceof Error ? err.message : 'Gagal menyimpan hasil impor.'} Draf dan perbaikan Anda tetap tersimpan; ulangi penyimpanan setelah masalah diatasi.`
      );
    } finally {
      setCommitting(false);
      isCommittingRef.current = false;
    }
  };

  const templateHref = (name: string) => `${SCHOOL_TEMPLATE_PUBLIC_DIR}${name}`;

  return (
    <>
      <NativeDialog
        open={open}
        onOpenChange={handleClose}
        className="mas-dialog-xl"
        title={`Smart Import Bank Soal — ${namaPaket} (${paketId})`}
        description="Unggah dokumen Word/Excel berformat No | Jenis | Isi | Jawaban. Semua soal diperiksa; yang bermasalah dapat diperbaiki langsung tanpa mengunggah ulang dokumen."
      >
        <div className="space-y-4">
          {isLockedByActiveExam && (
            <Alert variant="danger" role="alert" title="Penyimpanan Diblokir Sementara (Ujian Aktif)">
              <p className="text-xs text-[var(--fg-secondary)]">
                Paket ini sedang dipakai peserta. Anda tetap dapat membaca dan memperbaiki draf, tetapi penyimpanan ke bank soal dinonaktifkan. Untuk koreksi saat ujian gunakan menu Koreksi Langsung.
              </p>
            </Alert>
          )}
          {errorMsg && <Alert variant="danger" role="alert" title={errorMsg} />}
          {infoMsg && <Alert variant="info" role="status" title={infoMsg} />}

          {draftOffer && !parseResult && (
            <Alert variant="info" role="status" title={`Ada draf impor "${draftOffer.fileName}" (${draftOffer.rows.filter((r) => !r.committed).length} soal) dari ${formatTime(draftOffer.savedAt)}.`}>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="primary" onClick={() => resumeDraft(draftOffer)}>
                  Lanjutkan draf
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={() => setDiscardOpen(true)}>
                  Buang draf
                </Button>
              </div>
            </Alert>
          )}

          <div className="grid grid-cols-1 gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:grid-cols-12">
            <div className="space-y-1.5 lg:col-span-6">
              <Label htmlFor={fileInputId} requiredMark>
                Pilih berkas soal (.docx atau .xlsx)
              </Label>
              <input
                id={fileInputId}
                type="file"
                accept=".docx,.xlsx,.csv,.txt"
                disabled={parsing || committing}
                onChange={handleFileSelected}
                className="block w-full cursor-pointer rounded-md border border-[var(--border-control)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--fg-primary)] file:mr-3 file:rounded-md file:border-0 file:bg-[var(--brand-tint)] file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-[var(--brand-primary)]"
              />
              <details className="text-[11px] text-[var(--fg-secondary)]">
                <summary className="cursor-pointer font-semibold text-[var(--brand-primary)]">Cara mengisi templat</summary>
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  <li>Kolom Jenis: SOAL PG, SOAL PGK, atau SOAL BS untuk baris soal; JAWABAN untuk pilihan; PERNYATAAN untuk soal BS.</li>
                  <li>Kolom Jawaban: 1 = benar, 0 = salah, pada setiap baris JAWABAN/PERNYATAAN. Jangan dikosongkan.</li>
                  <li>PG tepat satu jawaban 1; PGK dua atau lebih jawaban 1; BS 1 = Benar, 0 = Salah. Maksimal 5 pilihan.</li>
                  <li>Gambar, tabel, rumus Word, pangkat dan subskrip boleh langsung di kolom Isi. Gambar dikompres otomatis maks. 300 KiB.</li>
                  <li>Dokumen lama berjenis &quot;SOAL&quot; tetap bisa dibaca; jenisnya ditebak dari tanda 1/0 dan ditandai untuk diperiksa.</li>
                </ul>
              </details>
            </div>
            <div className="space-y-2 lg:col-span-6">
              <p className="text-xs font-semibold text-[var(--fg-primary)]">Unduh templat resmi</p>
              <div className="flex flex-wrap gap-2">
                <a
                  href={templateHref(SCHOOL_TEMPLATE_DOCX_FILENAME)}
                  download={SCHOOL_TEMPLATE_DOCX_FILENAME}
                  className="inline-flex min-h-[32px] items-center gap-1.5 rounded-md bg-[var(--brand-primary)] px-3 text-xs font-semibold text-[var(--brand-primary-fg)]"
                >
                  <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                  Templat Word
                </a>
                <a
                  href={templateHref(SCHOOL_EXAMPLE_DOCX_FILENAME)}
                  download={SCHOOL_EXAMPLE_DOCX_FILENAME}
                  className="inline-flex min-h-[32px] items-center gap-1.5 rounded-md border border-[var(--border-control)] px-3 text-xs font-semibold text-[var(--brand-primary)]"
                >
                  <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                  Contoh pengisian
                </a>
                <a
                  href={templateHref(SCHOOL_TEMPLATE_XLSX_FILENAME)}
                  download={SCHOOL_TEMPLATE_XLSX_FILENAME}
                  className="inline-flex min-h-[32px] items-center gap-1.5 rounded-md border border-[var(--border-control)] px-3 text-xs font-semibold text-[var(--brand-primary)]"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" aria-hidden="true" />
                  Templat Excel
                </a>
              </div>
              <details className="text-[11px] text-[var(--fg-muted)]">
                <summary className="cursor-pointer">Format lama (tetap didukung)</summary>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  <Button type="button" size="xs" variant="outline" onClick={() => void handleLegacyTemplate('DOCX')}>
                    <Download className="h-3 w-3" aria-hidden="true" />
                    <span>Master DOCX lama</span>
                  </Button>
                  <Button type="button" size="xs" variant="outline" onClick={() => void handleLegacyTemplate('CSV')}>
                    <Download className="h-3 w-3" aria-hidden="true" />
                    <span>CSV</span>
                  </Button>
                  <Button type="button" size="xs" variant="outline" onClick={() => void handleLegacyTemplate('TXT')}>
                    <Download className="h-3 w-3" aria-hidden="true" />
                    <span>TXT</span>
                  </Button>
                </div>
              </details>
            </div>
          </div>

          {parsing && progress && (
            <div className="space-y-2 rounded-lg border border-[var(--status-info-border)] bg-[var(--status-info-bg)] p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--status-info)]">{progress.message}</span>
                <Button type="button" size="sm" variant="outline" onClick={() => abortControllerRef.current?.abort()}>
                  Batalkan
                </Button>
              </div>
              <progress max={progress.total || 100} value={progress.processed} className="h-2 w-full overflow-hidden rounded-full" />
            </div>
          )}

          {parseResult && (
            <div className="space-y-3">
              {previousImport && (
                <Alert variant="warning" role="status" title={`Berkas yang sama pernah disimpan ke paket ini pada ${formatTime(previousImport.committedAt)} (${previousImport.committedCount} soal).`}>
                  <p className="text-xs text-[var(--fg-secondary)]">
                    Menyimpan ulang dengan mode &quot;Tambah &amp; perbarui&quot; memperbarui soal ber-ID sama, tidak menggandakan. Periksa dulu agar tidak menimpa perbaikan yang sudah dilakukan di bank soal.
                  </p>
                </Alert>
              )}

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-5" role="group" aria-label="Ringkasan hasil impor">
                {[
                  { label: 'Total soal', value: summary.total, tone: 'text-[var(--fg-primary)]' },
                  { label: 'Siap', value: summary.ready, tone: 'text-[var(--status-success)]' },
                  { label: 'Perlu perbaikan', value: summary.needsRepair, tone: 'text-[var(--status-danger)]' },
                  { label: 'Peringatan', value: summary.warnings, tone: 'text-[var(--status-warning)]' },
                  { label: 'Kesalahan wajib', value: summary.blockingErrors, tone: 'text-[var(--status-danger)]' },
                ].map((c) => (
                  <div key={c.label} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                    <p className="text-[11px] text-[var(--fg-muted)]">{c.label}</p>
                    <p className={`text-base font-bold ${c.tone}`}>{c.value}</p>
                  </div>
                ))}
              </div>
              {summary.committed > 0 && <p className="text-xs text-[var(--fg-muted)]">{summary.committed} soal dari draf ini sudah tersimpan ke paket.</p>}
              {draftNote && <p className="text-[11px] text-[var(--fg-muted)]">{draftNote}</p>}

              {parseResult.parseNotes.length > 0 && (
                <details className="rounded-lg border border-[var(--border-subtle)] p-2 text-xs text-[var(--fg-secondary)]" open={parseResult.parseNotes.some((n) => /belum dimasukkan|tidak diambil|belum dapat/.test(n))}>
                  <summary className="cursor-pointer font-semibold">Catatan pembacaan dokumen ({parseResult.parseNotes.length})</summary>
                  <ul className="mt-1 list-disc pl-4">
                    {parseResult.parseNotes.map((n) => (
                      <li key={n}>{n}</li>
                    ))}
                    {parseResult.unsupportedMathWarnings.map((w) => (
                      <li key={w}>{w}</li>
                    ))}
                  </ul>
                </details>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="Saring soal">
                  {(
                    [
                      { id: 'ALL', label: `Semua (${summary.total})` },
                      { id: 'READY', label: `Siap (${summary.ready})` },
                      { id: 'NEEDS_REPAIR', label: `Perlu Perbaikan (${summary.needsRepair})` },
                    ] as const
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      aria-pressed={filterMode === f.id}
                      onClick={() => setFilterMode(f.id)}
                      className={`min-h-[32px] rounded-md border px-3 text-xs font-medium ${
                        filterMode === f.id
                          ? 'border-[var(--brand-primary)] bg-[var(--brand-tint)] text-[var(--brand-primary)]'
                          : 'border-[var(--border-control)] bg-[var(--bg-surface)] text-[var(--fg-secondary)]'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {legacyTypeCount > 0 && (
                    <Button type="button" size="xs" variant="outline" onClick={markLegacyTypesReviewed}>
                      Tandai jenis lama sudah diperiksa ({legacyTypeCount})
                    </Button>
                  )}
                  <Button type="button" size="xs" variant="outline" onClick={selectReadyOnly}>
                    Pilih yang siap saja
                  </Button>
                  <Button type="button" size="xs" variant="ghost" onClick={() => setDiscardOpen(true)}>
                    Buang draf
                  </Button>
                </div>
              </div>

              <div className="table-region-wrapper max-h-[360px] overflow-auto">
                <table className="mas-responsive-table text-xs">
                  <caption className="sr-only">Pemeriksaan dan perbaikan soal sebelum disimpan</caption>
                  <thead>
                    <tr>
                      <th scope="col" className="w-10">Simpan</th>
                      <th scope="col" className="w-12">No</th>
                      <th scope="col" className="w-24">ID Soal</th>
                      <th scope="col" className="w-20">Jenis</th>
                      <th scope="col">Cuplikan &amp; yang perlu diperbaiki</th>
                      <th scope="col" className="w-24">Kunci</th>
                      <th scope="col" className="w-24 text-right">Aksi</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRows.map((row) => {
                      const issues = row.repairIssues ?? [];
                      return (
                        <tr key={row.rowKey} aria-selected={editingRowKey === row.rowKey}>
                          <td data-label="Simpan">
                            <input
                              type="checkbox"
                              aria-label={`Sertakan soal nomor ${row.displayNumber ?? row.urutan}`}
                              checked={row.includeInCommit}
                              onChange={(e) => patchRow(row.rowKey, { includeInCommit: e.target.checked })}
                              className="h-4 w-4 accent-[var(--brand-primary)]"
                            />
                          </td>
                          <td data-label="No">{row.displayNumber ?? row.urutan}</td>
                          <th scope="row">
                            <Input
                              aria-label={`ID soal nomor ${row.displayNumber ?? row.urutan}`}
                              value={row.id_soal}
                              onChange={(e) => patchRow(row.rowKey, { id_soal: e.target.value })}
                              className="min-h-[32px] px-2 font-mono text-xs"
                            />
                          </th>
                          <td data-label="Jenis">
                            <Select
                              aria-label={`Jenis soal nomor ${row.displayNumber ?? row.urutan}`}
                              value={row.jenis_soal}
                              onChange={(e) => patchRow(row.rowKey, { jenis_soal: e.target.value as QuestionType, typeReviewed: true })}
                              className="min-h-[32px] px-1.5 text-xs"
                            >
                              <option value="PG">PG</option>
                              <option value="PGK">PGK</option>
                              <option value="BS">BS</option>
                            </Select>
                          </td>
                          <td data-label="Cuplikan">
                            <p className="line-clamp-2 text-[var(--fg-primary)]">
                              {stripHtmlToPlainText(row.pertanyaan_html) || (row.mediaAssets.length > 0 ? '(Soal bergambar)' : '(Kosong)')}
                            </p>
                            <div className="mt-1 flex flex-wrap gap-1">
                              {row.readiness === 'READY' && (
                                <Badge variant="success">
                                  <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                                  <span>Siap</span>
                                </Badge>
                              )}
                              {issues.map((i) => (
                                <Badge key={`${i.code}-${i.field}-${i.message}`} variant={i.severity === 'BLOCKING' ? 'danger' : 'warning'} className={ISSUE_BADGE_CLASS}>
                                  {i.severity === 'BLOCKING' ? null : <AlertTriangle className="h-3 w-3" aria-hidden="true" />}
                                  <span>
                                    {fieldTitle(i.field, row.jenis_soal)}: {i.message}
                                  </span>
                                </Badge>
                              ))}
                              {row.validationErrors.map((err) => (
                                <Badge key={err} variant="danger" className={ISSUE_BADGE_CLASS}>
                                  <span>{err}</span>
                                </Badge>
                              ))}
                              {row.mediaAssets.length > 0 && <Badge variant="info">{row.mediaAssets.length} gambar</Badge>}
                              {row.mathCount > 0 && <Badge variant="info">{row.mathCount} rumus</Badge>}
                            </div>
                          </td>
                          <td data-label="Kunci">
                            <span className="font-mono">{row.kunci_jawaban || '—'}</span>
                          </td>
                          <td data-label="Aksi" className="text-right">
                            <Button
                              type="button"
                              size="xs"
                              variant={row.readiness === 'READY' ? 'outline' : 'secondary'}
                              onClick={() => setEditingRowKey((curr) => (curr === row.rowKey ? null : row.rowKey))}
                            >
                              {row.readiness === 'READY' ? <Pencil className="h-3.5 w-3.5" aria-hidden="true" /> : <Wrench className="h-3.5 w-3.5" aria-hidden="true" />}
                              <span>{editingRowKey === row.rowKey ? 'Tutup' : row.readiness === 'READY' ? 'Ubah' : 'Perbaiki'}</span>
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {editingRow && (
                <SmartImportRepairPanel
                  row={editingRow}
                  onPatch={(patch) => patchRow(editingRow.rowKey, patch)}
                  onAttachImage={(field, img) => attachImage(editingRow.rowKey, field, img)}
                  onRemoveImage={(field, assetId) => removeImage(editingRow.rowKey, field, assetId)}
                  onExceptionalReason={(assetId, reason) => setExceptionalReason(editingRow.rowKey, assetId, reason)}
                  onClose={() => setEditingRowKey(null)}
                />
              )}

              <fieldset className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <legend className="px-1 text-xs font-semibold text-[var(--fg-primary)]">Cara menyimpan ke paket {paketId}</legend>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-[var(--border-subtle)] p-2.5 text-xs">
                    <input type="radio" name={modeGroupName} checked={commitMode === 'MERGE_UPSERT'} onChange={() => setCommitMode('MERGE_UPSERT')} className="mt-0.5" />
                    <span>
                      <strong className="block text-[var(--fg-primary)]">Tambah &amp; perbarui ID sama (disarankan)</strong>
                      <span className="text-[var(--fg-secondary)]">Soal lain di paket tetap; soal ber-ID sama diperbarui, tidak digandakan.</span>
                    </span>
                  </label>
                  <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-2.5 text-xs">
                    <input type="radio" name={modeGroupName} checked={commitMode === 'REPLACE_PACKAGE'} onChange={() => setCommitMode('REPLACE_PACKAGE')} className="mt-0.5" />
                    <span>
                      <strong className="block text-[var(--status-warning)]">Timpa seluruh soal di paket ini</strong>
                      <span className="text-[var(--fg-secondary)]">Soal lama di paket diganti dengan soal terpilih.</span>
                    </span>
                  </label>
                </div>
              </fieldset>
            </div>
          )}

          <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-between">
            <Button type="button" variant="outline" onClick={() => handleClose(false)}>
              Tutup (draf tetap tersimpan)
            </Button>
            {parseResult && (
              <Button
                type="button"
                variant="primary"
                disabled={isLockedByActiveExam || summary.selectedCount === 0 || summary.selectedBlocked > 0 || committing}
                loading={committing}
                onClick={() => setConfirmOpen(true)}
              >
                {isLockedByActiveExam && <Lock className="h-3.5 w-3.5" aria-hidden="true" />}
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {summary.selectedBlocked > 0 ? `${summary.selectedBlocked} soal terpilih perlu perbaikan` : `Simpan ${summary.selectedCount} soal siap`}
                </span>
              </Button>
            )}
          </div>
        </div>
      </NativeDialog>

      <ConsequenceConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        acxAction={{ action: `Simpan ${summary.selectedCount} soal hasil impor`, target: `Paket ${paketId} — ${namaPaket}` }}
        title={commitMode === 'REPLACE_PACKAGE' ? `Konfirmasi Timpa Seluruh Soal — ${paketId}` : `Konfirmasi Simpan Hasil Impor — ${paketId}`}
        summary={`Anda akan menyimpan ${summary.selectedCount} soal siap dari ${parseResult?.fileName ?? 'berkas'} ke paket ${namaPaket}.`}
        consequences={[
          commitMode === 'REPLACE_PACKAGE'
            ? `Seluruh soal lama di paket "${paketId}" diganti dengan ${summary.selectedCount} soal terpilih.`
            : `${summary.selectedCount} soal ditambahkan atau memperbarui soal ber-ID sama; soal lain tetap.`,
          `Gambar dikompres otomatis maks. 300 KiB${summary.exceptionalImages > 0 ? `; ${summary.exceptionalImages} gambar diajukan sebagai media pengecualian beralasan (maks. 500 KiB)` : ''}. Server memeriksa ulang hak mata pelajaran dan batas ukuran.`,
          summary.needsRepair > 0
            ? `${summary.needsRepair} soal yang masih perlu perbaikan tidak ikut disimpan dan tetap di draf perangkat ini.`
            : 'Semua soal di draf ini siap disimpan.',
        ]}
        confirmLabel={commitMode === 'REPLACE_PACKAGE' ? 'Ya, timpa & simpan' : 'Ya, simpan soal'}
        riskTone={commitMode === 'REPLACE_PACKAGE' ? 'destructive' : 'primary'}
        onConfirm={() => handleConfirmCommit()}
      />

      <ConsequenceConfirmDialog
        open={discardOpen}
        onOpenChange={setDiscardOpen}
        title="Buang draf impor di perangkat ini?"
        summary={parseResult ? `Draf "${parseResult.fileName}" beserta perbaikan yang sudah Anda buat akan dihapus dari perangkat ini.` : `Draf "${draftOffer?.fileName ?? ''}" akan dihapus dari perangkat ini.`}
        consequences={[
          'Draf hanya tersimpan di peramban perangkat ini; setelah dibuang tidak dapat dipulihkan.',
          'Soal yang sudah disimpan ke bank soal tidak terpengaruh.',
          'Anda dapat mengunggah ulang dokumen sumber kapan saja.',
        ]}
        confirmLabel="Ya, buang draf"
        riskTone="destructive"
        acxAction={false}
        onConfirm={() => discardDraft()}
      />
    </>
  );
};
