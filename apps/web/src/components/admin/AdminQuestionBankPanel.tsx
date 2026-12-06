import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AcxCancelledError, confirmedStaffHandler, runWithStaffConfirmation } from '@/lib/acx/acxClient';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  BookOpen,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Upload,
} from 'lucide-react';
import { AdminQuestionEditorDialog } from '@/components/admin/AdminQuestionEditorDialog';
import { CrossPackageQuestionLibraryDialog } from '@/components/admin/CrossPackageQuestionLibraryDialog';
import { DuplicateQuestionsDialog } from '@/components/admin/DuplicateQuestionsDialog';
import {
  AdminBulkActionBar,
  AdminFeedbackBanner,
  AdminPaginationBar,
  TableActionGroup,
} from '@/components/admin/AdminSharedHelpers';
import { useTableSelectionState } from '@/lib/useTableSelectionState';
import { useSessionFilterState } from '@/hooks/useSessionFilterState';
import { AdminSmartImportDialog } from '@/components/admin/AdminSmartImportDialog';
import { OptionCard } from '@/components/exam/OptionCard';
import { SpecialContentRenderer } from '@/components/exam/SpecialContentRenderer';
import { StatementMatrix } from '@/components/exam/StatementMatrix';
import { ConsequenceConfirmDialog } from '@/components/patterns/ConsequenceConfirmDialog';
import { ActionMenu } from '@/components/patterns/ActionMenu';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import { triggerBlobDownload } from '@/lib/excelSecurity';
import {
  type AdminBulkImportResult,
  type AdminQuestionPackageRecord,
  type AdminQuestionRecord,
  type AdminQuestionUpsertInput,
  bulkUpdateAdminQuestionsStatus,
  createAdminQuestion,
  duplicateAdminQuestion,
  extractAdminErrorInfo,
  listAdminQuestions,
  reorderAdminQuestions,
  setAdminQuestionStatus,
  updateAdminQuestion,
} from '@/lib/adminApi';
import {
  normalizeAnswerKeyClient,
  stripHtmlToPlainText,
} from '@/lib/questionSanitizer';
import type { ExamScript, LiveExamQuestion, QuestionType } from '@/types/domain';

export interface AdminQuestionBankPanelProps {
  accessToken: string;
  paketId: string;
  onPackageMutated?: () => void;
  teacherMode?: {
    staffId: string;
    assignedMapel: string[];
  };
}

export const AdminQuestionBankPanel: React.FC<AdminQuestionBankPanelProps> = ({
  accessToken,
  paketId,
  onPackageMutated,
  teacherMode,
}) => {
  const isTeacherMode = Boolean(teacherMode);
  const [packageMeta, setPackageMeta] = useState<AdminQuestionPackageRecord | null>(null);
  const [questions, setQuestions] = useState<AdminQuestionRecord[]>([]);
  const [activeAttemptCount, setActiveAttemptCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reordering, setReordering] = useState(false);

  const [filters, updateFilters] = useSessionFilterState(
    `${isTeacherMode ? 'guru' : 'admin'}-question-bank:${paketId}`,
    {
      search: '',
      typeFilter: 'ALL',
      statusFilter: 'ALL',
    },
    {
      typeFilter: (v) => v === 'ALL' || v === 'PG' || v === 'PGK' || v === 'BS',
      statusFilter: (v) => v === 'ALL' || v === 'AKTIF' || v === 'NONAKTIF',
    }
  );
  const search = filters.search;
  const query = search.trim().toLowerCase();
  const [appliedQuery, setAppliedQuery] = useState(query);
  const searchPending = appliedQuery !== query;
  const typeFilter = filters.typeFilter as 'ALL' | QuestionType;
  const statusFilter = filters.statusFilter as 'ALL' | 'AKTIF' | 'NONAKTIF';
  const setSearch = useCallback((v: string) => updateFilters({ search: v }), [updateFilters]);
  const setTypeFilter = useCallback(
    (v: 'ALL' | QuestionType) => updateFilters({ typeFilter: v }),
    [updateFilters]
  );
  const setStatusFilter = useCallback(
    (v: 'ALL' | 'AKTIF' | 'NONAKTIF') => updateFilters({ statusFilter: v }),
    [updateFilters]
  );
  const selection = useTableSelectionState(`${paketId}|${search}|${typeFilter}|${statusFilter}`);
  const [bulkStatusConfirm, setBulkStatusConfirm] = useState<'AKTIF' | 'NONAKTIF' | null>(null);
  const [bulkSubmitting, setBulkSubmitting] = useState(false);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editorMode, setEditorMode] = useState<'create' | 'edit'>('create');
  const [editingQuestion, setEditingQuestion] = useState<AdminQuestionRecord | null>(null);
  const [smartImportOpen, setSmartImportOpen] = useState(false);

  const [archiveConfirm, setArchiveConfirm] = useState<AdminQuestionRecord | null>(null);
  const [packagePreviewOpen, setPackagePreviewOpen] = useState(false);
  const [duplicatesOpen, setDuplicatesOpen] = useState(false);
  const [crossPkgOpen, setCrossPkgOpen] = useState(false);
  const [previewIdx, setPreviewIdx] = useState(0);
  const [previewScript, setPreviewScript] = useState<ExamScript>('latin');

  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);

  const searchFieldId = useId();
  const typeFieldId = useId();
  const statusFieldId = useId();
  const previewScriptId = useId();
  const pageSizeFieldId = useId();
  const [pageSize, setPageSize] = useState<25 | 50 | 100>(25);
  const [page, setPage] = useState(1);
  const requestSequence = useRef(0);
  const requestScope = useMemo(() => ({ accessToken, paketId, isTeacherMode }), [accessToken, paketId, isTeacherMode]);
  const activeRequestScope = useRef<typeof requestScope | null>(null);

  const loadQuestions = useCallback(async () => {
    if (activeRequestScope.current !== requestScope) return;
    const requestId = ++requestSequence.current;
    setLoading(true);
    setLoadFailed(false);
    setFeedbackError(null);
    try {
      const payload = await listAdminQuestions(requestScope.accessToken, requestScope.paketId, {
        teacherMode: requestScope.isTeacherMode,
      });
      if (requestId !== requestSequence.current) return;
      setPackageMeta(payload.packageMeta);
      setQuestions(payload.questions);
      setActiveAttemptCount(payload.activeAttemptCount);
    } catch (err) {
      if (requestId !== requestSequence.current) return;
      setLoadFailed(true);
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      if (requestId === requestSequence.current) setLoading(false);
    }
  }, [requestScope]);

  useEffect(() => {
    activeRequestScope.current = requestScope;
    void loadQuestions();
    return () => {
      activeRequestScope.current = null;
      requestSequence.current += 1;
    };
  }, [loadQuestions, requestScope]);

  useEffect(() => {
    const timeout = window.setTimeout(() => setAppliedQuery(query), query ? 140 : 0);
    return () => window.clearTimeout(timeout);
  }, [query]);

  const isLockedByActiveExam = activeAttemptCount > 0;
  const activeQuestions = useMemo(
    () => questions.filter((q) => q.status === 'AKTIF'),
    [questions]
  );

  const questionTextById = useMemo(
    () => new Map(questions.map(item => [item.id, stripHtmlToPlainText(item.pertanyaan_html)])),
    [questions]
  );
  const searchableTextById = useMemo(
    () => new Map(questions.map(item => [item.id, [
      item.id_soal.toLowerCase(), questionTextById.get(item.id)?.toLowerCase() ?? '', item.kunci_jawaban.toLowerCase(),
    ]])),
    [questions, questionTextById]
  );
  const filteredQuestions = useMemo(() => {
    return questions.filter((item) => {
      if (typeFilter !== 'ALL' && item.jenis_soal !== typeFilter) return false;
      if (statusFilter !== 'ALL' && item.status !== statusFilter) return false;
      return !appliedQuery || searchableTextById.get(item.id)?.some(text => text.includes(appliedQuery));
    });
  }, [questions, appliedQuery, searchableTextById, typeFilter, statusFilter]);

  useEffect(() => {
    setPage(1);
  }, [paketId, appliedQuery, typeFilter, statusFilter, pageSize]);

  const totalPages = Math.max(1, Math.ceil(filteredQuestions.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paginatedQuestions = useMemo(
    () => filteredQuestions.slice((safePage - 1) * pageSize, safePage * pageSize),
    [filteredQuestions, safePage, pageSize]
  );

  const maxUrutan = useMemo(
    () => questions.reduce((max, item) => Math.max(max, item.urutan), 0),
    [questions]
  );

  const handleSaveEditor = async (input: AdminQuestionUpsertInput) => {
    setFeedbackError(null);
    if (editorMode === 'create') {
      await createAdminQuestion(accessToken, paketId, input, { teacherMode: isTeacherMode });
      setFeedbackSuccess(`Butir soal "${input.id_soal}" berhasil ditambahkan ke paket ${paketId}.`);
    } else if (editingQuestion) {
      await updateAdminQuestion(
        accessToken,
        paketId,
        editingQuestion.id,
        input,
        activeQuestions.length,
        { teacherMode: isTeacherMode }
      );
      setFeedbackSuccess(`Butir soal "${input.id_soal}" berhasil diperbarui.`);
    }
    await loadQuestions();
    onPackageMutated?.();
  };

  /** Editor submit: explicit confirmation first; Cancel keeps the editor open with all unsaved content (ACX-GATE-01). */
  const handleSaveEditorConfirmed = async (input: AdminQuestionUpsertInput) => {
    const outcome = await runWithStaffConfirmation(
      {
        kind: editorMode === 'create' ? 'CREATE' : 'EDIT',
        action: editorMode === 'create' ? 'Simpan butir soal baru' : 'Simpan perubahan butir soal',
        target: `${input.id_soal} — paket ${paketId}`,
      },
      () => handleSaveEditor(input)
    );
    if (!outcome.ran) throw new AcxCancelledError();
  };

  const handleDuplicate = async (source: AdminQuestionRecord) => {
    if (isLockedByActiveExam) return;
    setFeedbackError(null);
    try {
      const createdId = await duplicateAdminQuestion(
        accessToken,
        paketId,
        source,
        questions.map((q) => q.id_soal),
        maxUrutan + 1,
        { teacherMode: isTeacherMode }
      );
      setFeedbackSuccess(`Butir soal "${source.id_soal}" diduplikasi menjadi "${createdId}".`);
      await loadQuestions();
      onPackageMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    }
  };

  const handleToggleStatus = async (q: AdminQuestionRecord, nextStatus: 'AKTIF' | 'NONAKTIF') => {
    setFeedbackError(null);
    try {
      const otherActiveCount = activeQuestions.filter((item) => item.id !== q.id).length;
      await setAdminQuestionStatus(accessToken, paketId, q.id, nextStatus, otherActiveCount, {
        teacherMode: isTeacherMode,
      });
      setFeedbackSuccess(
        nextStatus === 'AKTIF'
          ? `Soal "${q.id_soal}" diaktifkan kembali.`
          : `Soal "${q.id_soal}" dinonaktifkan (diarsipkan).`
      );
      await loadQuestions();
      onPackageMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    }
  };

  const handleMove = async (questionId: string, direction: -1 | 1) => {
    if (reordering || isLockedByActiveExam) return;
    const idx = questions.findIndex((q) => q.id === questionId);
    const swapIdx = idx + direction;
    if (idx < 0 || swapIdx < 0 || swapIdx >= questions.length) return;

    const reordered = [...questions];
    const [moved] = reordered.splice(idx, 1);
    reordered.splice(swapIdx, 0, moved!);

    setReordering(true);
    setFeedbackError(null);
    try {
      await reorderAdminQuestions(
        accessToken,
        paketId,
        reordered.map((q) => q.id),
        { teacherMode: isTeacherMode }
      );
      await loadQuestions();
      setFeedbackSuccess(`Urutan soal pada paket "${paketId}" berhasil disimpan.`);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setReordering(false);
    }
  };

  const handleSmartImportDone = async (res: AdminBulkImportResult) => {
    setFeedbackSuccess(
      `Berhasil mengimpor ${res.committedCount} butir soal dalam ${res.batchCount} batch (${
        res.mode === 'REPLACE_PACKAGE' ? 'Timpa Paket' : 'Tambah & Update'
      }).`
    );
    await loadQuestions();
    onPackageMutated?.();
  };

  const previewQuestionItem: LiveExamQuestion | null = useMemo(() => {
    if (!packagePreviewOpen) return null;
    const src = activeQuestions[previewIdx] ?? questions[previewIdx];
    if (!src) return null;
    return {
      id: src.id,
      id_soal: src.id_soal,
      urutan: src.urutan,
      jenis_soal: src.jenis_soal,
      pertanyaan_html: src.pertanyaan_html,
      opsi_a: src.opsi_a,
      opsi_b: src.opsi_b,
      opsi_c: src.opsi_c,
      opsi_d: src.opsi_d,
      opsi_e: src.opsi_e,
      poin: src.poin,
      media_keys: src.media_keys,
    };
  }, [activeQuestions, packagePreviewOpen, questions, previewIdx]);

  const previewTargetRow = activeQuestions[previewIdx] ?? questions[previewIdx] ?? null;

  const handleExportQuestions = async () => {
    if (questions.length === 0) return;
    setFeedbackError(null);
    try {
      const { exportPackageQuestionsXlsx } = await import('@/lib/adminExcelExport');
      const blob = await exportPackageQuestionsXlsx(questions, paketId);
      triggerBlobDownload(blob, `Bank_Soal_${paketId}.xlsx`);
      setFeedbackSuccess(`Berhasil mengekspor ${questions.length} butir soal paket "${paketId}" ke Excel.`);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    }
  };

  const handleBulkQuestionStatus = async () => {
    if (!bulkStatusConfirm || selection.selectedKeys.size === 0 || bulkSubmitting || isLockedByActiveExam) return;
    setBulkSubmitting(true);
    setFeedbackError(null);
    try {
      const selectedActiveCount = questions.filter(
        (q) => selection.selectedKeys.has(q.id) && q.status === 'AKTIF'
      ).length;
      const res = await bulkUpdateAdminQuestionsStatus(accessToken, {
        paketId,
        questionIds: Array.from(selection.selectedKeys),
        status: bulkStatusConfirm,
        totalActiveQuestionsInPackage: activeQuestions.length,
        selectedActiveCount,
        teacherMode: isTeacherMode,
      });
      setFeedbackSuccess(
        `Status ${res.updatedCount} butir soal pada paket "${paketId}" diubah menjadi ${bulkStatusConfirm}.`
      );
      selection.clearSelection();
      setBulkStatusConfirm(null);
      await loadQuestions();
      onPackageMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
      setBulkStatusConfirm(null);
    } finally {
      setBulkSubmitting(false);
    }
  };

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

      {/* Package Status Summary Banner */}
      <Card className="p-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-[var(--fg-primary)]">
                {packageMeta?.nama_paket ?? paketId}
              </h2>
              <Badge variant="neutral" className="font-mono">
                {paketId}
              </Badge>
              {packageMeta && (
                <Badge
                  variant={
                    packageMeta.status === 'AKTIF'
                      ? 'success'
                      : packageMeta.status === 'DRAFT'
                        ? 'warning'
                        : 'neutral'
                  }
                  dot
                >
                  {packageMeta.status}
                </Badge>
              )}
              {isLockedByActiveExam && (
                <Badge variant="danger">
                  <Lock className="h-3 w-3" aria-hidden="true" />
                  <span>Terkunci ({activeAttemptCount} sedang ujian)</span>
                </Badge>
              )}
            </div>
            <p className="text-xs text-[var(--fg-secondary)]">
              {packageMeta?.mapel ?? 'Mata Pelajaran'} · <strong>{activeQuestions.length} soal aktif</strong>{' '}
              ({questions.length} total butir) · Durasi standar {packageMeta?.durasi_menit ?? 90} menit
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setSmartImportOpen(true)}
              className="whitespace-nowrap shrink-0"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Impor Soal</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={isLockedByActiveExam}
              className="whitespace-nowrap shrink-0"
              onClick={() => {
                setEditorMode('create');
                setEditingQuestion(null);
                setEditorOpen(true);
              }}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Tambah Soal</span>
            </Button>
            <ActionMenu
              triggerLabel="Opsi bank soal"
              items={[
                {
                  id: 'preview-questions',
                  label: `Tampilan Soal (${activeQuestions.length || questions.length})`,
                  icon: <Eye className="h-3.5 w-3.5" aria-hidden="true" />,
                  disabled: questions.length === 0,
                  onSelect: () => {
                    setPreviewIdx(0);
                    setPackagePreviewOpen(true);
                  },
                },
                {
                  id: 'find-duplicates',
                  label: 'Periksa Soal Duplikat',
                  icon: <Copy className="h-3.5 w-3.5" aria-hidden="true" />,
                  disabled: questions.length < 2,
                  onSelect: () => setDuplicatesOpen(true),
                },
                {
                  id: 'copy-cross-pkg',
                  label: 'Ambil Soal dari Paket Lain',
                  icon: <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />,
                  disabled: isLockedByActiveExam,
                  onSelect: () => setCrossPkgOpen(true),
                },
                {
                  id: 'export-xlsx',
                  label: 'Unduh Soal (.xlsx)',
                  icon: <Download className="h-3.5 w-3.5" aria-hidden="true" />,
                  disabled: questions.length === 0,
                  onSelect: () => void handleExportQuestions(),
                },
                {
                  id: 'reload-questions',
                  label: loading ? 'Memuat...' : 'Muat Ulang Soal',
                  onSelect: () => void loadQuestions(),
                },
              ]}
            />
          </div>
        </div>
      </Card>

      {isLockedByActiveExam && (
        <Alert
          variant="danger"
          role="alert"
          title="Pengubahan Soal Dikunci Selama Ujian Berlangsung"
        >
          <p className="text-xs text-[var(--fg-secondary)]">
            Saat ini terdapat <strong>{activeAttemptCount} peserta sedang mengerjakan</strong> paket ini.
            Penambahan, pengubahan soal/kunci, maupun impor ditahan sementara hingga ujian selesai.
          </p>
        </Alert>
      )}

      {/* Search & Filters + Question Bank Table */}
      <Card className="overflow-hidden">
        <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:px-5">
          <BookOpen className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
          <div>
            <h3 className="text-[15px] font-semibold text-[var(--fg-primary)]">
              Daftar Butir Soal ({filteredQuestions.length})
            </h3>
            <p className="text-xs text-[var(--fg-muted)]">
              Kunci jawaban hanya terlihat di halaman pengelola dan tetap tersembunyi bagi siswa.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-3 sm:grid-cols-12 sm:px-5">
          <div className="space-y-1 sm:col-span-6">
            <Label htmlFor={searchFieldId}>Cari ID Soal, Teks Pertanyaan, atau Kunci</Label>
            <Input
              id={searchFieldId}
              placeholder="Contoh: Q01 atau persamaan..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-describedby={searchPending ? `${searchFieldId}-status` : undefined}
            />
            {searchPending && <p id={`${searchFieldId}-status`} role="status" className="text-xs text-[var(--fg-muted)]">Memperbarui hasil pencarian…</p>}
          </div>
          <div className="space-y-1 sm:col-span-3">
            <Label htmlFor={typeFieldId}>Jenis Soal</Label>
            <Select
              id={typeFieldId}
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value as 'ALL' | QuestionType)}
            >
              <option value="ALL">Semua Jenis (PG/PGK/BS)</option>
              <option value="PG">PG (Pilihan Ganda)</option>
              <option value="PGK">PGK (PG Kompleks)</option>
              <option value="BS">BS (Benar/Salah)</option>
            </Select>
          </div>
          <div className="space-y-1 sm:col-span-3">
            <Label htmlFor={statusFieldId}>Status</Label>
            <Select
              id={statusFieldId}
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(e.target.value as 'ALL' | 'AKTIF' | 'NONAKTIF')
              }
            >
              <option value="ALL">Semua Status</option>
              <option value="AKTIF">AKTIF</option>
              <option value="NONAKTIF">NONAKTIF (Arsip)</option>
            </Select>
          </div>
        </div>

        {questions.length === 0 && !loading ? (
          loadFailed && feedbackError ? (
            <div className="space-y-3 p-5">
              <HumanReadableErrorAlert
                whatHappened={feedbackError.title}
                whatToDoNext={feedbackError.hint}
              />
              <div>
                <Button type="button" size="sm" variant="outline" onClick={() => void loadQuestions()}>
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Muat Ulang Soal</span>
                </Button>
              </div>
            </div>
          ) : (
            <div className="p-5">
              <GuidedEmptyState
                title="Paket soal ini belum memiliki butir soal"
                explanation="Tambahkan soal satu per satu lewat Editor Visual atau unggah banyak soal sekaligus dengan Smart Import DOCX / XLSX / CSV / TXT."
                actionLabel={isLockedByActiveExam ? undefined : 'Tambah Soal Pertama'}
                onAction={
                  isLockedByActiveExam
                    ? undefined
                    : () => {
                        setEditorMode('create');
                        setEditingQuestion(null);
                        setEditorOpen(true);
                      }
                }
              />
            </div>
          )
        ) : (
          <>
            <AdminBulkActionBar
              selectedCount={selection.selectedKeys.size}
              pageSelectedCount={
                paginatedQuestions.filter((q) => selection.selectedKeys.has(q.id)).length
              }
              pageTotalCount={paginatedQuestions.length}
              totalFilteredCount={filteredQuestions.length}
              allFilteredMode={selection.allFilteredMode}
              onClearSelection={selection.clearSelection}
              itemLabel="butir soal"
            >
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isLockedByActiveExam || bulkSubmitting || searchPending}
                onClick={() => setBulkStatusConfirm('AKTIF')}
              >
                Aktifkan Soal
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={isLockedByActiveExam || bulkSubmitting || searchPending}
                onClick={() => setBulkStatusConfirm('NONAKTIF')}
              >
                Arsipkan Soal
              </Button>
            </AdminBulkActionBar>
            <ResponsiveDataTable
              caption={`Daftar butir soal pada paket ${paketId}`}
              rows={paginatedQuestions}
              rowNumberOffset={(safePage - 1) * pageSize}
              isPaginatedSubset={filteredQuestions.length > paginatedQuestions.length}
              getRowKey={(q) => q.id}
              selection={{
                selectedKeys: selection.selectedKeys,
                onToggleRow: selection.toggleRow,
                onToggleAllPage: selection.toggleAllPage,
                isRowSelectable: () => !isLockedByActiveExam && !searchPending,
                rowSelectionLabel: (q) => `Pilih soal ${q.id_soal}`,
              }}
              columns={[
              {
                key: 'urutan',
                header: 'Urut',
                render: (q) => {
                  const fullIdx = questions.findIndex((item) => item.id === q.id);
                  return (
                    <div className="flex items-center gap-1 tabular-nums">
                      <span className="w-6 text-xs font-semibold text-[var(--fg-secondary)]">
                        #{q.urutan}
                      </span>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        disabled={isLockedByActiveExam || reordering || fullIdx <= 0}
                        aria-label={`Naikkan urutan ${q.id_soal}`}
                        onClick={confirmedStaffHandler({ kind: 'REORDER', action: 'Naikkan urutan soal', target: q.id_soal }, () => handleMove(q.id, -1))}
                        className="min-h-[44px] min-w-[44px] p-1 sm:h-7 sm:w-7 sm:min-h-[28px] sm:min-w-[28px]"
                      >
                        <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        disabled={
                          isLockedByActiveExam || reordering || fullIdx >= questions.length - 1
                        }
                        aria-label={`Turunkan urutan ${q.id_soal}`}
                        onClick={confirmedStaffHandler({ kind: 'REORDER', action: 'Turunkan urutan soal', target: q.id_soal }, () => handleMove(q.id, 1))}
                        className="min-h-[44px] min-w-[44px] p-1 sm:h-7 sm:w-7 sm:min-h-[28px] sm:min-w-[28px]"
                      >
                        <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  );
                },
              },
              {
                key: 'id_soal',
                header: 'ID & Jenis',
                isRowHeader: true,
                render: (q) => (
                  <div className="space-y-1">
                    <p className="font-mono text-xs font-bold text-[var(--fg-primary)]">
                      {q.id_soal}
                    </p>
                    <div className="flex flex-wrap gap-1">
                      <Badge variant="brand">{q.jenis_soal}</Badge>
                      <Badge variant="neutral">{q.poin} poin</Badge>
                    </div>
                  </div>
                ),
              },
              {
                key: 'stem',
                header: 'Cuplikan Soal',
                render: (q) => {
                  const plain = questionTextById.get(q.id) ?? '';
                  const hasMath = /<math\b|\$\$|\\\[|\\\(/i.test(q.pertanyaan_html);
                  const hasRtl = /[\u0600-\u06FF]/.test(plain);
                  const hasJawa = /[\uA980-\uA9DF]/.test(plain);
                  return (
                    <div className="max-w-md space-y-1">
                      <p className="line-clamp-2 text-xs text-[var(--fg-primary)]">
                        {plain || '(Rumus matematika terstruktur)'}
                      </p>
                      <div className="flex flex-wrap gap-1">
                        {hasMath && <Badge variant="info">Rumus</Badge>}
                        {hasRtl && <Badge variant="brand">Arab RTL</Badge>}
                        {hasJawa && <Badge variant="neutral">Aksara Jawa</Badge>}
                      </div>
                    </div>
                  );
                },
              },
              {
                key: 'kunci',
                header: 'Kunci',
                render: (q) => (
                  <span className="rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-xs font-semibold text-[var(--fg-primary)]">
                    {q.kunci_jawaban}
                  </span>
                ),
              },
              {
                key: 'status',
                header: 'Status',
                render: (q) => (
                  <Badge variant={q.status === 'AKTIF' ? 'success' : 'neutral'} dot>
                    {q.status}
                  </Badge>
                ),
              },
              {
                key: 'actions',
                header: 'Aksi',
                headerClassName: 'text-right',
                cellClassName: 'text-right',
                render: (q) => (
                  <TableActionGroup>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={isLockedByActiveExam}
                      aria-label={`Ubah soal ${q.id_soal}`}
                      onClick={() => {
                        setEditorMode('edit');
                        setEditingQuestion(q);
                        setEditorOpen(true);
                      }}
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Ubah</span>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={isLockedByActiveExam}
                      onClick={confirmedStaffHandler({ kind: 'DUPLICATE', action: 'Duplikasi soal', target: q.id_soal }, () => handleDuplicate(q))}
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Duplikasi</span>
                    </Button>
                    {q.status === 'AKTIF' ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={isLockedByActiveExam}
                        aria-label={`Hapus atau arsipkan soal ${q.id_soal}`}
                        onClick={() => setArchiveConfirm(q)}
                        className="text-[var(--status-danger)]"
                      >
                        <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Hapus</span>
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={isLockedByActiveExam}
                        onClick={() => void handleToggleStatus(q, 'AKTIF')}
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Aktifkan</span>
                      </Button>
                    )}
                  </TableActionGroup>
                ),
              },
            ]}
          />
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-4 py-2 text-xs sm:px-5">
            <label htmlFor={pageSizeFieldId} className="flex items-center gap-2 text-[var(--fg-secondary)]">
              <span>Baris per halaman:</span>
              <Select
                id={pageSizeFieldId}
                aria-label="Jumlah butir soal per halaman"
                value={String(pageSize)}
                onChange={(e) => setPageSize((Number(e.target.value) as 25 | 50 | 100) || 25)}
                className="h-8 w-20 text-xs"
              >
                <option value="25">25</option>
                <option value="50">50</option>
                <option value="100">100</option>
              </Select>
            </label>
          </div>
          <AdminPaginationBar
            page={safePage}
            totalPages={totalPages}
            totalCount={filteredQuestions.length}
            itemLabel="butir soal"
            loading={loading}
            onPageChange={setPage}
          />
          </>
        )}
      </Card>

      {/* Rich-Text Question Authoring Modal */}
      <AdminQuestionEditorDialog
        open={editorOpen}
        onOpenChange={setEditorOpen}
        paketId={paketId}
        mode={editorMode}
        initialQuestion={editingQuestion}
        defaultNextUrutan={maxUrutan + 1}
        isLockedByActiveExam={isLockedByActiveExam}
        accessToken={accessToken}
        onSubmit={handleSaveEditorConfirmed}
      />

      {/* Smart Import DOCX / XLSX / CSV / TXT Modal */}
      <AdminSmartImportDialog
        open={smartImportOpen}
        onOpenChange={setSmartImportOpen}
        accessToken={accessToken}
        paketId={paketId}
        namaPaket={packageMeta?.nama_paket ?? paketId}
        existingQuestionIds={questions.map((q) => q.id_soal)}
        defaultNextUrutan={maxUrutan + 1}
        isLockedByActiveExam={isLockedByActiveExam}
        teacherMode={isTeacherMode}
        onSuccessCommit={handleSmartImportDone}
      />

      {/* Consequence Dialog for Deactivating / Archiving Question */}
      <ConsequenceConfirmDialog
        open={Boolean(archiveConfirm)}
        onOpenChange={(next) => {
          if (!next) setArchiveConfirm(null);
        }}
        title={`Arsipkan Soal ${archiveConfirm?.id_soal ?? ''} (${paketId})`}
        summary="Soal yang dinonaktifkan tetap aman di riwayat database, namun tidak lagi dibagikan kepada peserta ujian baru."
        consequences={[
          `Butir "${archiveConfirm?.id_soal ?? ''}" akan berstatus NONAKTIF dan disembunyikan dari daftar soal peserta.`,
          packageMeta?.status === 'AKTIF' && activeQuestions.length <= 1
            ? 'PERINGATAN: Ini adalah soal aktif terakhir; sistem akan menolak pengarsipan selama status paket masih AKTIF.'
            : 'Anda dapat mengaktifkan kembali soal ini kapan saja sebelum ujian dimulai.',
        ]}
        confirmLabel="Arsipkan Soal"
        riskTone="warning"
        onConfirm={() => {
          if (archiveConfirm) {
            return handleToggleStatus(archiveConfirm, 'NONAKTIF');
          }
          return undefined;
        }}
      />

      <DuplicateQuestionsDialog
        open={duplicatesOpen}
        questions={questions}
        onClose={() => setDuplicatesOpen(false)}
        onOpenQuestion={(idSoal) => {
          const found = questions.find((q) => q.id_soal === idSoal);
          if (!found) return;
          setDuplicatesOpen(false);
          setEditorMode('edit');
          setEditingQuestion(found);
          setEditorOpen(true);
        }}
      />

      <CrossPackageQuestionLibraryDialog
        open={crossPkgOpen}
        onOpenChange={setCrossPkgOpen}
        accessToken={accessToken}
        targetPaketId={paketId}
        existingIds={questions.map((q) => q.id_soal)}
        nextOrderStart={maxUrutan + 1}
        teacherMode={isTeacherMode}
        onCopied={(msg) => {
          setFeedbackSuccess(msg);
          void loadQuestions();
          onPackageMutated?.();
        }}
      />

      {/* Package Student View Preview Dialog */}
      <NativeDialog
        open={packagePreviewOpen}
        onOpenChange={setPackagePreviewOpen}
        className="mas-dialog-wide"
        title={`Tampilan Soal Siswa — ${packageMeta?.nama_paket ?? paketId}`}
        description="Memeriksa tampilan soal sebagaimana diterima peserta di layar ujian (termasuk MathML, KaTeX, Arab RTL, dan Aksara Jawa)."
      >
        {previewQuestionItem && previewTargetRow ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="brand">
                  Nomor {previewIdx + 1} / {(activeQuestions.length || questions.length)}
                </Badge>
                <Badge variant="neutral" className="font-mono">
                  {previewTargetRow.id_soal} · {previewTargetRow.jenis_soal} · {previewTargetRow.poin} poin
                </Badge>
                <Badge variant="success">
                  Kunci Admin: {normalizeAnswerKeyClient(previewTargetRow.jenis_soal, previewTargetRow.kunci_jawaban)}
                </Badge>
              </div>
              <div className="flex items-center gap-2">
                <Label htmlFor={previewScriptId}>Font Aksara:</Label>
                <Select
                  id={previewScriptId}
                  value={previewScript}
                  onChange={(e) => setPreviewScript(e.target.value as ExamScript)}
                  className="min-h-[34px] w-auto py-1 text-xs"
                >
                  <option value="latin">Latin</option>
                  <option value="arab">Arab RTL</option>
                  <option value="jawa-noto">Jawa Noto</option>
                  <option value="jawa-text">Jawa Text</option>
                </Select>
              </div>
            </div>

            <SpecialContentRenderer
              question={previewQuestionItem}
              fontSize="standard"
              script={previewScript}
              accessToken={accessToken}
              scope={accessToken ? { userId: 'admin-preview', attemptId: null } : undefined}
            />

            {previewTargetRow.jenis_soal === 'BS' ? (
              <StatementMatrix
                questionId={`pkg-preview-${previewTargetRow.id}`}
                statements={[
                  previewTargetRow.opsi_a,
                  previewTargetRow.opsi_b,
                  previewTargetRow.opsi_c,
                  previewTargetRow.opsi_d,
                  previewTargetRow.opsi_e,
                ].filter((s) => s.trim().length > 0)}
                values={normalizeAnswerKeyClient('BS', previewTargetRow.kunci_jawaban)
                  .split(',')
                  .map((v) => (v === 'S' ? 'S' : 'B'))}
                onChangeRow={() => {}}
                clearLabel="Kosongkan"
                accessToken={accessToken}
                scope={accessToken ? { userId: 'admin-preview', attemptId: null } : undefined}
              />
            ) : (
              <div className="space-y-2">
                {(['A', 'B', 'C', 'D', 'E'] as const).map((letter) => {
                  const text =
                    previewTargetRow[`opsi_${letter.toLowerCase()}` as keyof AdminQuestionRecord] as string;
                  if (!text || !text.trim()) return null;
                  const keys = normalizeAnswerKeyClient(
                    previewTargetRow.jenis_soal,
                    previewTargetRow.kunci_jawaban
                  ).split(',');
                  return (
                    <OptionCard
                      key={letter}
                      inputId={`pkg-prev-${previewTargetRow.id}-${letter}`}
                      groupName={`pkg-prev-${previewTargetRow.id}`}
                      type={previewTargetRow.jenis_soal === 'PGK' ? 'PGK' : 'PG'}
                      letter={letter}
                      labelText={text}
                      checked={keys.includes(letter)}
                      onToggle={() => {}}
                      fontSize="standard"
                      script={previewScript}
                      lang="id"
                      accessToken={accessToken}
                      scope={accessToken ? { userId: 'admin-preview', attemptId: null } : undefined}
                    />
                  );
                })}
              </div>
            )}

            <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-3">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={previewIdx <= 0}
                onClick={() => setPreviewIdx((i) => Math.max(0, i - 1))}
              >
                Soal Sebelumnya
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={previewIdx >= (activeQuestions.length || questions.length) - 1}
                onClick={() =>
                  setPreviewIdx((i) =>
                    Math.min((activeQuestions.length || questions.length) - 1, i + 1)
                  )
                }
              >
                Soal Berikutnya
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-sm text-[var(--fg-secondary)]">Tidak ada butir soal untuk ditampilkan.</p>
        )}
      </NativeDialog>

      <ConsequenceConfirmDialog
        open={Boolean(bulkStatusConfirm)}
        onOpenChange={(next) => !next && setBulkStatusConfirm(null)}
        title={
          bulkStatusConfirm === 'NONAKTIF'
            ? `Arsipkan ${selection.selectedKeys.size} Butir Soal Terpilih?`
            : `Aktifkan ${selection.selectedKeys.size} Butir Soal Terpilih?`
        }
        summary="Perubahan status soal massal mengikuti perlindungan paket aktif minimal 1 soal."
        consequences={[
          bulkStatusConfirm === 'NONAKTIF'
            ? 'Jika seluruh soal aktif ikut diarsipkan pada paket AKTIF, sistem menolak untuk menjaga konsistensi paket.'
            : 'Seluruh soal terpilih kembali berstatus AKTIF.',
        ]}
        confirmLabel={bulkStatusConfirm === 'NONAKTIF' ? 'Ya, Arsipkan' : 'Ya, Aktifkan'}
        riskTone={bulkStatusConfirm === 'NONAKTIF' ? 'warning' : 'primary'}
        onConfirm={() => handleBulkQuestionStatus()}
      />
    </div>
  );
};
