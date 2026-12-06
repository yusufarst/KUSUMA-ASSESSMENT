import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { confirmedStaffHandler } from '@/lib/acx/acxClient';
import { BookmarkPlus, BookOpen, Copy, FileText, ListChecks, Lock, Pencil, Plus, RefreshCw, Trash2, Upload } from 'lucide-react';
import { PackageCompletenessDialog, PackageDuplicateDialog } from '@/components/admin/PackageToolsDialogs';
import {
  AdminBulkActionBar,
  AdminFeedbackBanner,
  AdminPaginationBar,
  LiveRefreshButton,
  TableActionGroup,
} from '@/components/admin/AdminSharedHelpers';
import {
  type PackageStructuralTemplate,
  deleteCustomPackageTemplate,
  listAvailablePackageTemplates,
  saveCustomPackageTemplate,
} from '@/lib/packageTemplates';
import { useTableSelectionState } from '@/lib/useTableSelectionState';
import { useSessionFilterState } from '@/hooks/useSessionFilterState';
import { AdminSmartImportDialog } from '@/components/admin/AdminSmartImportDialog';
import { ConsequenceConfirmDialog } from '@/components/patterns/ConsequenceConfirmDialog';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { ActionMenu } from '@/components/patterns/ActionMenu';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { ResponsiveToolbar } from '@/components/patterns/ResponsiveToolbar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import {
  InsforgeApiError,
  fetchAllInsforgeRecords,
  queryInsforgeRecords,
} from '@/lib/insforge';
import {
  type AdminPackagesPaginatedResult,
  type AdminQuestionPackageRecord,
  bulkUpdateAdminPackageStatus,
  extractAdminErrorInfo,
  listAdminPackagesPaginated,
  saveAdminPackageMetadata,
} from '@/lib/adminApi';
import { cn } from '@/lib/utils';

function suggestPackageCode(
  mapel: string,
  namaPaket: string,
  existingIds: Set<string>
): string {
  const source = (mapel || namaPaket || 'PKT')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '')
    .slice(0, 4) || 'PKT';
  for (let i = 1; i <= 999; i += 1) {
    const candidate = `PKT-${source}-${String(i).padStart(2, '0')}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }
  return `PKT-${source}-${Date.now().toString().slice(-4)}`;
}

interface AdminPackagesPanelProps {
  accessToken: string;
  onOpenQuestionBank?: (paketId: string) => void;
  teacherMode?: {
    staffId: string;
    assignedMapel: string[];
  };
}

export const AdminPackagesPanel: React.FC<AdminPackagesPanelProps> = ({
  accessToken,
  onOpenQuestionBank,
  teacherMode,
}) => {
  const isTeacherMode = Boolean(teacherMode);
  const teacherSubjects = teacherMode?.assignedMapel ?? [];
  const hasRestrictedSubjects =
    isTeacherMode && teacherSubjects.length > 0 && !teacherSubjects.includes('*');
  const [packages, setPackages] = useState<AdminQuestionPackageRecord[]>([]);
  const [filters, updateFilters] = useSessionFilterState(
    isTeacherMode ? 'guru-packages' : 'admin-packages',
    {
      search: '',
      statusFilter: 'ALL',
      gradeFilter: 'ALL',
      mapelFilter: 'ALL',
    },
    {
      statusFilter: (v) => v === 'ALL' || v === 'AKTIF' || v === 'DRAFT' || v === 'NONAKTIF',
      gradeFilter: (v) => v === 'ALL' || v === 'X' || v === 'XI' || v === 'XII',
    }
  );
  const search = filters.search;
  const statusFilter = filters.statusFilter as 'ALL' | 'AKTIF' | 'DRAFT' | 'NONAKTIF';
  const gradeFilter = filters.gradeFilter as 'ALL' | 'X' | 'XI' | 'XII';
  const mapelFilter = filters.mapelFilter;
  const setSearch = useCallback((v: string) => updateFilters({ search: v }), [updateFilters]);
  const setStatusFilter = useCallback(
    (v: 'ALL' | 'AKTIF' | 'DRAFT' | 'NONAKTIF') => {
      setPage(1);
      updateFilters({ statusFilter: v });
    },
    [updateFilters]
  );
  const setGradeFilter = useCallback(
    (v: 'ALL' | 'X' | 'XI' | 'XII') => {
      setPage(1);
      updateFilters({ gradeFilter: v });
    },
    [updateFilters]
  );
  const templateScope = teacherMode?.staffId || 'admin';
  const [pageSize, setPageSize] = useState<25 | 50 | 100>(25);
  const [page, setPage] = useState(1);
  const [debouncedSearch, setDebouncedSearch] = useState(() => search.trim());
  const [totalCount, setTotalCount] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [facets, setFacets] = useState<AdminPackagesPaginatedResult['facets']>({
    totalForGradeTabs: 0,
    gradeCounts: { X: 0, XI: 0, XII: 0, UMUM: 0 },
    statusCounts: { ALL: 0, AKTIF: 0, DRAFT: 0, NONAKTIF: 0 },
    distinctMapel: [],
  });
  const requestSeqRef = useRef(0);
  const [availableTemplates, setAvailableTemplates] = useState<PackageStructuralTemplate[]>(() =>
    listAvailablePackageTemplates(templateScope)
  );
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [templateSaveName, setTemplateSaveName] = useState('');
  const templateSelectField = useId();
  const templateNameField = useId();
  const pageSizeField = useId();

  useEffect(() => {
    const trimmed = search.trim();
    if (!trimmed) {
      setDebouncedSearch((prev) => {
        if (prev !== '') setPage(1);
        return '';
      });
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedSearch((prev) => {
        if (prev !== trimmed) setPage(1);
        return trimmed;
      });
    }, 150);
    return () => window.clearTimeout(timer);
  }, [search]);

  const setMapelFilter = useCallback(
    (v: string) => {
      setPage(1);
      updateFilters({ mapelFilter: v });
    },
    [updateFilters]
  );
  const selection = useTableSelectionState(`${search}|${statusFilter}|${gradeFilter}|${mapelFilter}`);
  const [bulkStatusConfirm, setBulkStatusConfirm] = useState<'AKTIF' | 'DRAFT' | 'NONAKTIF' | null>(null);

  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);

  // Modal state
  const [modalOpen, setModalOpen] = useState(false);

  useEffect(() => {
    setAvailableTemplates(listAvailablePackageTemplates(templateScope));
  }, [templateScope, modalOpen]);
  const [modalMode, setModalMode] = useState<'create' | 'edit'>('create');
  const [editingMeta, setEditingMeta] = useState<AdminQuestionPackageRecord | null>(null);
  const [deactivateTarget, setDeactivateTarget] = useState<AdminQuestionPackageRecord | null>(null);
  const [importTargetPkg, setImportTargetPkg] = useState<AdminQuestionPackageRecord | null>(null);
  const [completenessTarget, setCompletenessTarget] = useState<AdminQuestionPackageRecord | null>(null);
  const [duplicateTarget, setDuplicateTarget] = useState<AdminQuestionPackageRecord | null>(null);
  const [importExistingIds, setImportExistingIds] = useState<string[]>([]);

  const handleOpenImportFromCatalog = async (pkg: AdminQuestionPackageRecord) => {
    setImportExistingIds([]);
    setImportTargetPkg(pkg);
    try {
      const existing = await queryInsforgeRecords<{ id_soal: string }>(
        `questions?select=id_soal&paket_id=eq.${encodeURIComponent(pkg.paket_id)}&archived_at=is.null`,
        accessToken
      );
      setImportExistingIds(existing.map((r) => r.id_soal));
    } catch (err) {
      if (err instanceof InsforgeApiError) {
        setFeedbackError(extractAdminErrorInfo(err));
      }
    }
  };

  const [fPaketId, setFPaketId] = useState('');
  const [fNamaPaket, setFNamaPaket] = useState('');
  const [fMapel, setFMapel] = useState('');
  const [fDeskripsi, setFDeskripsi] = useState('');
  const [fDurasi, setFDurasi] = useState('90');
  const [fModeDefault, setFModeDefault] = useState<'OFFICIAL' | 'PRACTICE' | 'BOTH'>('BOTH');
  const [fShowScore, setFShowScore] = useState(false);
  const [fAllowPracticeReview, setFAllowPracticeReview] = useState(false);
  const [fStatus, setFStatus] = useState<'AKTIF' | 'DRAFT' | 'NONAKTIF'>('DRAFT');
  const [fGrade, setFGrade] = useState<'X' | 'XI' | 'XII' | 'UMUM'>('X');
  const [fAcademicYear, setFAcademicYear] = useState('2026/2027');
  const [fSemester, setFSemester] = useState<'GANJIL' | 'GENAP' | 'LAINNYA'>('GANJIL');
  const [fExamType, setFExamType] = useState('ASAS');
  const [fVariant, setFVariant] = useState('UTAMA');

  const searchId = useId();
  const mapelId = useId();
  const fPaketIdField = useId();
  const fNamaPaketField = useId();
  const fMapelField = useId();
  const fDeskripsiField = useId();
  const fDurasiField = useId();
  const fModeField = useId();
  const fStatusField = useId();
  const fGradeField = useId();
  const fYearField = useId();
  const fSemesterField = useId();
  const fExamTypeField = useId();
  const fVariantField = useId();
  const fShowScoreField = useId();

  const loadData = useCallback(async () => {
    const reqId = ++requestSeqRef.current;
    setLoading(true);
    setLoadFailed(false);
    setFeedbackError(null);
    try {
      const res = await listAdminPackagesPaginated(accessToken, {
        page,
        pageSize,
        search: debouncedSearch,
        status: statusFilter,
        grade: gradeFilter,
        mapel: mapelFilter,
        teacherMode: isTeacherMode,
      });
      if (reqId !== requestSeqRef.current) return;
      if (res.totalPages > 0 && page > res.totalPages) {
        setPage(res.totalPages);
        return;
      }
      setPackages(res.rows);
      setTotalCount(res.totalCount);
      setTotalPages(res.totalPages);
      setFacets(res.facets);
    } catch (err) {
      if (reqId !== requestSeqRef.current) return;
      setLoadFailed(true);
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      if (reqId === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [accessToken, page, pageSize, debouncedSearch, statusFilter, gradeFilter, mapelFilter, isTeacherMode]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const distinctMapel = useMemo(() => {
    if (facets.distinctMapel.length > 0) return facets.distinctMapel;
    return Array.from(new Set(packages.map((p) => p.mapel))).sort((a, b) => a.localeCompare(b, 'id'));
  }, [facets.distinctMapel, packages]);

  const openCreateModal = () => {
    setModalMode('create');
    setEditingMeta(null);
    setFPaketId('');
    setFNamaPaket('');
    setFMapel(hasRestrictedSubjects ? (teacherSubjects[0] ?? '') : '');
    setFDeskripsi('');
    setFDurasi('90');
    setFModeDefault('BOTH');
    setFShowScore(false);
    setFAllowPracticeReview(false);
    setFStatus('DRAFT');
    setFGrade(gradeFilter === 'ALL' ? 'X' : gradeFilter);
    setFAcademicYear('2026/2027');
    setFSemester('GANJIL');
    setFExamType('ASAS');
    setFVariant('UTAMA');
    setModalOpen(true);
  };

  const openEditModal = (pkg: AdminQuestionPackageRecord) => {
    setModalMode('edit');
    setEditingMeta(pkg);
    setFPaketId(pkg.paket_id);
    setFNamaPaket(pkg.nama_paket);
    setFMapel(pkg.mapel);
    setFDeskripsi(pkg.deskripsi);
    setFDurasi(String(pkg.durasi_menit));
    setFModeDefault(pkg.mode_default);
    setFShowScore(pkg.show_score_after_submit);
    setFAllowPracticeReview(Boolean(pkg.allow_practice_review));
    setFStatus(pkg.status);
    setFGrade((pkg.grade as 'X' | 'XI' | 'XII' | 'UMUM') || 'UMUM');
    setFAcademicYear(pkg.academic_year || '2026/2027');
    setFSemester((pkg.semester as 'GANJIL' | 'GENAP' | 'LAINNYA') || 'GANJIL');
    setFExamType(pkg.exam_type || 'ASAS');
    setFVariant(pkg.package_variant || 'UTAMA');
    setModalOpen(true);
  };

  const handleSavePackage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    let existingIdSet = new Set(packages.map((p) => p.paket_id.toUpperCase()));
    if (modalMode === 'create' && !fPaketId.trim() && totalCount > packages.length) {
      try {
        const allIds = await fetchAllInsforgeRecords<{ paket_id: string }>(
          'question_packages?select=paket_id&archived_at=is.null&order=paket_id.asc',
          accessToken,
          200
        );
        existingIdSet = new Set(allIds.map((p) => p.paket_id.toUpperCase()));
      } catch {
        // Fallback ke daftar ID halaman aktif jika fetch kode penuh sementara gagal
      }
    }
    const resolvedPaketId =
      modalMode === 'create' && !fPaketId.trim()
        ? suggestPackageCode(fMapel, fNamaPaket, existingIdSet)
        : fPaketId.trim().toUpperCase();
    try {
      await saveAdminPackageMetadata(
        accessToken,
        modalMode,
        {
          paket_id: resolvedPaketId,
          nama_paket: fNamaPaket,
          mapel: fMapel,
          deskripsi: fDeskripsi,
          durasi_menit: Number(fDurasi) || 90,
          mode_default: fModeDefault,
          show_score_after_submit: fShowScore,
          allow_practice_review: fModeDefault === 'OFFICIAL' ? false : fAllowPracticeReview,
          status: fStatus,
          grade: fGrade,
          academic_year: fAcademicYear.trim() || null,
          semester: fSemester,
          exam_type: fExamType.trim() || null,
          package_variant: fVariant.trim() || null,
        },
        {
          teacherMode: isTeacherMode,
          ownerStaffId: teacherMode?.staffId,
        }
      );
      setFeedbackSuccess(`Metadata paket soal "${fNamaPaket.trim()}" (${resolvedPaketId}) berhasil disimpan.`);
      setModalOpen(false);
      await loadData();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDeactivate = async () => {
    if (!deactivateTarget || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await saveAdminPackageMetadata(
        accessToken,
        'edit',
        {
          paket_id: deactivateTarget.paket_id,
          nama_paket: deactivateTarget.nama_paket,
          mapel: deactivateTarget.mapel,
          deskripsi: deactivateTarget.deskripsi,
          durasi_menit: deactivateTarget.durasi_menit,
          mode_default: deactivateTarget.mode_default,
          show_score_after_submit: deactivateTarget.show_score_after_submit,
          status: 'NONAKTIF',
        },
        {
          teacherMode: isTeacherMode,
          ownerStaffId: teacherMode?.staffId,
        }
      );
      setFeedbackSuccess(`Paket soal "${deactivateTarget.nama_paket}" dinonaktifkan dengan aman.`);
      setDeactivateTarget(null);
      await loadData();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
      setDeactivateTarget(null);
    } finally {
      setSubmitting(false);
    }
  };

  const handleBulkPackageStatus = async () => {
    if (!bulkStatusConfirm || selection.selectedKeys.size === 0 || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const res = await bulkUpdateAdminPackageStatus(accessToken, {
        paketIds: Array.from(selection.selectedKeys),
        status: bulkStatusConfirm,
        teacherMode: isTeacherMode,
      });
      setFeedbackSuccess(
        `Status ${res.updatedCount} paket diperbarui ke ${bulkStatusConfirm}${
          res.skippedCount > 0 ? ` (${res.skippedCount} dilewati karena 0 soal atau ujian sedang berlangsung)` : ''
        }.`
      );
      selection.clearSelection();
      setBulkStatusConfirm(null);
      await loadData();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
      setBulkStatusConfirm(null);
    } finally {
      setSubmitting(false);
    }
  };

  const gradeCounts = facets.gradeCounts;
  const totalForGradeTabs = facets.totalForGradeTabs;
  const totalForStatusPills = facets.statusCounts.ALL;
  const activeCount = facets.statusCounts.AKTIF;
  const draftCount = facets.statusCounts.DRAFT;
  const nonaktifCount = facets.statusCounts.NONAKTIF;
  const safePage = Math.min(page, totalPages);
  const paginatedPackages = packages;

  const selectedTemplateObj = useMemo(
    () => availableTemplates.find((t) => t.id === selectedTemplateId) ?? null,
    [availableTemplates, selectedTemplateId]
  );

  const handleApplyTemplate = (templateId: string) => {
    setSelectedTemplateId(templateId);
    const tpl = availableTemplates.find((t) => t.id === templateId);
    if (!tpl) return;
    setFDurasi(String(tpl.durasi_menit));
    setFModeDefault(tpl.mode_default);
    setFShowScore(tpl.show_score_after_submit);
    setFAllowPracticeReview(tpl.mode_default === 'OFFICIAL' ? false : tpl.allow_practice_review);
    setFGrade(tpl.grade);
    setFSemester(tpl.semester);
    setFExamType(tpl.exam_type);
    setFVariant(tpl.package_variant);
  };

  const handleSaveTemplateFromForm = () => {
    const cleanName =
      templateSaveName.trim() ||
      `${fExamType.trim() || 'ASAS'} ${fVariant.trim() || 'UTAMA'} (${Number(fDurasi) || 90}m)`;
    const saved = saveCustomPackageTemplate(
      {
        name: cleanName,
        durasi_menit: Math.max(1, Math.min(600, Number(fDurasi) || 90)),
        mode_default: fModeDefault,
        show_score_after_submit: fShowScore,
        allow_practice_review: fModeDefault === 'OFFICIAL' ? false : fAllowPracticeReview,
        grade: fGrade,
        semester: fSemester,
        exam_type: fExamType.trim() || 'ASAS',
        package_variant: fVariant.trim() || 'UTAMA',
      },
      templateScope
    );
    if (saved) {
      setAvailableTemplates(listAvailablePackageTemplates(templateScope));
      setSelectedTemplateId(saved.id);
      setTemplateSaveName('');
    }
  };

  const handleDeleteCustomTemplate = () => {
    if (!selectedTemplateObj || selectedTemplateObj.source !== 'CUSTOM') return;
    deleteCustomPackageTemplate(selectedTemplateObj.id, templateScope);
    setAvailableTemplates(listAvailablePackageTemplates(templateScope));
    setSelectedTemplateId('');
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

      {/* Grade Tabs (Semua / Kelas X / XI / XII) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label="Filter paket soal per jenjang kelas"
          className="mas-tablist-scroll flex max-w-full flex-nowrap gap-1.5 overflow-x-auto pb-0.5"
        >
          {[
            { id: 'ALL' as const, label: `Semua Jenjang (${totalForGradeTabs})` },
            { id: 'X' as const, label: `Kelas X (${gradeCounts.X})` },
            { id: 'XI' as const, label: `Kelas XI (${gradeCounts.XI})` },
            { id: 'XII' as const, label: `Kelas XII (${gradeCounts.XII})` },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={gradeFilter === tab.id}
              onClick={() => setGradeFilter(tab.id)}
              className={cn(
                'min-h-[38px] shrink-0 whitespace-nowrap rounded-lg border px-3 text-xs font-medium transition-colors',
                gradeFilter === tab.id
                  ? 'border-[var(--brand-primary)] bg-[var(--brand-primary)] text-[var(--brand-primary-fg)] font-semibold'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--fg-secondary)] hover:border-[var(--brand-primary)]'
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <LiveRefreshButton loading={loading} onClick={() => void loadData()} label="Muat Ulang" />
      </div>

      {/* Status Filter Pills (contextual to active Grade + Mapel + Search) */}
      <div className="mas-tablist-scroll flex max-w-full flex-nowrap gap-1.5 overflow-x-auto pb-0.5">
        {[
          { id: 'ALL' as const, label: `Semua Status (${totalForStatusPills})` },
          { id: 'AKTIF' as const, label: `Aktif (${activeCount})` },
          { id: 'DRAFT' as const, label: `Draft (${draftCount})` },
          { id: 'NONAKTIF' as const, label: `Nonaktif (${nonaktifCount})` },
        ].map((pill) => (
          <button
            key={pill.id}
            type="button"
            onClick={() => setStatusFilter(pill.id)}
            className={cn(
              'min-h-[34px] shrink-0 whitespace-nowrap rounded-full border px-3 text-xs font-medium transition-colors',
              statusFilter === pill.id
                ? 'border-[var(--brand-primary)] bg-[var(--brand-tint)] text-[var(--brand-primary)] font-semibold'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--fg-secondary)]'
            )}
          >
            {pill.label}
          </button>
        ))}
      </div>

      <Card className="overflow-hidden">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
          <div className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
            <div>
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Katalog Paket Soal
              </h2>
              <p className="text-xs text-[var(--fg-muted)]">
                Paket memerlukan minimal 1 soal aktif sebelum dapat diaktifkan.
              </p>
            </div>
          </div>
        </div>

        <ResponsiveToolbar
          ariaLabel="Alat pencarian dan pengelolaan paket soal"
          search={{
            id: searchId,
            label: 'Cari paket soal',
            value: search,
            onChange: setSearch,
            placeholder: 'Cari kode paket, nama paket, atau mapel...',
          }}
          activeFilterCount={mapelFilter !== 'ALL' ? 1 : 0}
          filters={
            <Select
              id={mapelId}
              aria-label="Filter mata pelajaran"
              value={mapelFilter}
              onChange={(e) => setMapelFilter(e.target.value)}
              className="w-full sm:w-auto sm:min-w-[190px]"
            >
              <option value="ALL">Semua Mata Pelajaran</option>
              {distinctMapel.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </Select>
          }
          primaryAction={
            <Button
              type="button"
              size="sm"
              variant="primary"
              onClick={openCreateModal}
              className="whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Tambah Paket</span>
            </Button>
          }
        />

        {loading && paginatedPackages.length === 0 ? (
          <div
            role="status"
            aria-live="polite"
            className="flex min-h-[240px] items-center justify-center p-5 text-sm text-[var(--fg-secondary)]"
          >
            Memuat katalog paket soal...
          </div>
        ) : paginatedPackages.length === 0 && !loading ? (
          loadFailed && packages.length === 0 && feedbackError ? (
            <div className="space-y-3 p-5">
              <HumanReadableErrorAlert
                whatHappened={feedbackError.title}
                whatToDoNext={feedbackError.hint}
              />
              <div>
                <Button type="button" size="sm" variant="outline" onClick={() => void loadData()}>
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Muat Ulang Katalog</span>
                </Button>
              </div>
            </div>
          ) : (
            <div className="p-5">
              <GuidedEmptyState
                title="Belum ada paket soal pada filter ini"
                explanation="Buat paket soal baru dengan status awal DRAFT atau ubah filter jenjang/status."
                actionLabel="Buat Paket Soal Baru"
                onAction={openCreateModal}
              />
            </div>
          )
        ) : (
          <>
            <AdminBulkActionBar
              selectedCount={selection.selectedKeys.size}
              pageSelectedCount={paginatedPackages.filter((p) => selection.selectedKeys.has(p.paket_id)).length}
              pageTotalCount={paginatedPackages.length}
              totalFilteredCount={totalCount}
              allFilteredMode={selection.allFilteredMode}
              onClearSelection={selection.clearSelection}
              itemLabel="paket soal"
            >
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={submitting}
                onClick={() => setBulkStatusConfirm('AKTIF')}
              >
                Aktifkan Paket
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={submitting}
                onClick={() => setBulkStatusConfirm('DRAFT')}
              >
                Jadikan DRAFT
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={submitting}
                onClick={() => setBulkStatusConfirm('NONAKTIF')}
              >
                Nonaktifkan
              </Button>
            </AdminBulkActionBar>
            <ResponsiveDataTable
              caption="Katalog metadata paket soal ujian dan latihan"
              rows={paginatedPackages}
              rowNumberOffset={(safePage - 1) * pageSize}
              isPaginatedSubset={totalCount > paginatedPackages.length}
              getRowKey={(p) => p.paket_id}
              selection={{
                selectedKeys: selection.selectedKeys,
                onToggleRow: selection.toggleRow,
                onToggleAllPage: selection.toggleAllPage,
                rowSelectionLabel: (p) => `Pilih paket ${p.nama_paket}`,
              }}
              columns={[
              {
                key: 'nama',
                header: 'Paket Soal',
                isRowHeader: true,
                render: (p) => (
                  <div>
                    <p className="font-semibold text-[var(--fg-primary)]">{p.nama_paket}</p>
                    <p className="font-mono text-[11px] text-[var(--fg-muted)]">
                      {p.paket_id} · Mode {p.mode_default}
                      {p.grade ? ` · Kelas ${p.grade}` : ''}
                      {p.exam_type ? ` · ${p.exam_type}` : ''}
                      {p.academic_year ? ` ${p.academic_year}` : ''}
                      {p.package_variant ? ` · ${p.package_variant}` : ''}
                    </p>
                  </div>
                ),
              },
              {
                key: 'mapel',
                header: 'Mata Pelajaran',
                render: (p) => p.mapel,
              },
              {
                key: 'soal',
                header: 'Butir Soal & Durasi',
                headerClassName: 'w-[155px]',
                render: (p) => (
                  <div className="text-xs tabular-nums">
                    <p>
                      <strong>{p.active_question_count} soal aktif</strong>
                      {p.total_question_count !== p.active_question_count
                        ? ` (${p.total_question_count} total)`
                        : ''}
                    </p>
                    <p className="text-[11px] text-[var(--fg-muted)]">{p.durasi_menit} menit</p>
                  </div>
                ),
              },
              {
                key: 'status',
                header: 'Status',
                headerClassName: 'w-[120px]',
                render: (p) => (
                  <div className="flex flex-wrap gap-1.5">
                    <Badge
                      variant={
                        p.status === 'AKTIF' ? 'success' : p.status === 'DRAFT' ? 'warning' : 'neutral'
                      }
                      dot
                    >
                      {p.status}
                    </Badge>
                    {p.active_attempt_count > 0 && (
                      <Badge variant="info">{p.active_attempt_count} sedang ujian</Badge>
                    )}
                  </div>
                ),
              },
              {
                key: 'actions',
                header: 'Aksi',
                headerClassName: 'w-[220px] text-right',
                cellClassName: 'text-right',
                render: (p) => (
                  <TableActionGroup>
                    {onOpenQuestionBank && (
                      <Button
                        type="button"
                        size="xs"
                        variant="primary"
                        onClick={() => onOpenQuestionBank(p.paket_id)}
                      >
                        <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Kelola Soal</span>
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      aria-label={`Ubah paket ${p.nama_paket}`}
                      onClick={() => openEditModal(p)}
                    >
                      {p.active_attempt_count > 0 ? (
                        <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      <span>Ubah</span>
                    </Button>
                    {p.status !== 'NONAKTIF' && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        aria-label={`Hapus atau nonaktifkan paket ${p.nama_paket}`}
                        disabled={p.active_attempt_count > 0}
                        onClick={() => setDeactivateTarget(p)}
                        className="text-[var(--status-danger)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Hapus</span>
                      </Button>
                    )}
                    <ActionMenu
                      size="xs"
                      triggerLabel={`Aksi lain paket ${p.nama_paket}`}
                      items={[
                        {
                          id: 'import',
                          label: 'Impor Soal (DOCX/Excel)',
                          icon: <Upload className="h-3.5 w-3.5" aria-hidden="true" />,
                          onSelect: () => void handleOpenImportFromCatalog(p),
                        },
                        {
                          id: 'completeness',
                          label: 'Periksa Kelengkapan',
                          icon: <ListChecks className="h-3.5 w-3.5" aria-hidden="true" />,
                          onSelect: () => setCompletenessTarget(p),
                        },
                        {
                          id: 'duplicate',
                          label: 'Duplikat Paket (DRAFT)',
                          icon: <Copy className="h-3.5 w-3.5" aria-hidden="true" />,
                          onSelect: () => setDuplicateTarget(p),
                        },
                      ]}
                    />
                  </TableActionGroup>
                ),
              },
            ]}
          />
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-4 py-2 text-xs sm:px-5">
            <label htmlFor={pageSizeField} className="flex items-center gap-2 text-[var(--fg-secondary)]">
              <span>Baris per halaman:</span>
              <Select
                id={pageSizeField}
                aria-label="Jumlah paket per halaman"
                value={String(pageSize)}
                onChange={(e) => {
                  setPage(1);
                  setPageSize((Number(e.target.value) as 25 | 50 | 100) || 25);
                }}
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
            totalCount={totalCount}
            itemLabel="paket soal"
            loading={loading}
            onPageChange={setPage}
          />
          </>
        )}
      </Card>

      <PackageCompletenessDialog accessToken={accessToken} pkg={completenessTarget} onClose={() => setCompletenessTarget(null)} />
      <PackageDuplicateDialog
        accessToken={accessToken}
        pkg={duplicateTarget}
        existingIds={packages.map((x) => x.paket_id)}
        teacherMode={teacherMode ? { staffId: teacherMode.staffId } : undefined}
        onClose={() => setDuplicateTarget(null)}
        onDone={(msg) => {
          setDuplicateTarget(null);
          setFeedbackSuccess(msg);
          void loadData();
        }}
      />

      <NativeDialog
        open={modalOpen}
        onOpenChange={setModalOpen}
        title={modalMode === 'create' ? 'Tambah Metadata Paket Soal Baru' : `Kelola Paket — ${fPaketId}`}
        description={
          modalMode === 'create'
            ? 'Paket baru diawali status DRAFT hingga butir soal terisi pada pengisian Bank Soal.'
            : editingMeta && editingMeta.active_question_count === 0
              ? 'Paket ini memiliki 0 soal aktif sehingga aktivasi ke status AKTIF diblokir otomatis.'
              : 'Perbarui nama paket, mata pelajaran, durasi standar, mode default, atau status paket.'
        }
      >
        <form onSubmit={confirmedStaffHandler({ kind: modalMode === 'create' ? 'CREATE' : 'EDIT', action: modalMode === 'create' ? 'Simpan paket soal baru' : 'Simpan perubahan paket soal', target: fNamaPaket.trim() || fPaketId.trim() || 'Paket soal' }, handleSavePackage)} className="space-y-3.5">
          <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor={templateSelectField} className="text-xs font-semibold">
                Templat Struktur Paket Soal
              </Label>
              {selectedTemplateObj && (
                <span className="text-[11px] text-[var(--fg-muted)]">
                  {selectedTemplateObj.description}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                id={templateSelectField}
                aria-label="Pilih templat struktur paket soal"
                value={selectedTemplateId}
                onChange={(e) => handleApplyTemplate(e.target.value)}
                className="min-w-0 flex-1 text-xs"
              >
                <option value="">-- Terapkan templat bawaan / tersimpan (opsional) --</option>
                {availableTemplates.map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>
                    {tpl.source === 'CUSTOM' ? `[Tersimpan] ${tpl.name}` : tpl.name}
                  </option>
                ))}
              </Select>
              {selectedTemplateObj?.source === 'CUSTOM' && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={handleDeleteCustomTemplate}
                  aria-label="Hapus templat tersimpan ini"
                  className="text-[var(--status-danger)]"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Hapus Templat</span>
                </Button>
              )}
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto]">
              <Input
                id={templateNameField}
                aria-label="Nama templat paket baru"
                placeholder="Nama templat baru jika ingin menyimpan setelan saat ini..."
                value={templateSaveName}
                onChange={(e) => setTemplateSaveName(e.target.value)}
                className="h-8 text-xs"
              />
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={handleSaveTemplateFromForm}
              >
                <BookmarkPlus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Simpan Sebagai Templat</span>
              </Button>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={fPaketIdField}>
                Kode Paket (opsional otomatis)
              </Label>
              <Input
                id={fPaketIdField}
                disabled={modalMode === 'edit'}
                placeholder="Otomatis jika dikosongkan"
                value={fPaketId}
                onChange={(e) => setFPaketId(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={fMapelField} requiredMark>
                Mata Pelajaran
              </Label>
              {hasRestrictedSubjects ? (
                <Select
                  id={fMapelField}
                  required
                  value={fMapel}
                  onChange={(e) => setFMapel(e.target.value)}
                >
                  {teacherSubjects.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                  {fMapel && !teacherSubjects.includes(fMapel) && (
                    <option value={fMapel}>{fMapel}</option>
                  )}
                </Select>
              ) : (
                <Input
                  id={fMapelField}
                  required
                  placeholder="Contoh: INFORMATIKA"
                  value={fMapel}
                  onChange={(e) => setFMapel(e.target.value)}
                />
              )}
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor={fNamaPaketField} requiredMark>
              Nama Paket Soal
            </Label>
            <Input
              id={fNamaPaketField}
              required
              placeholder="Contoh: Try Out Informatika XII"
              value={fNamaPaket}
              onChange={(e) => setFNamaPaket(e.target.value)}
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor={fDeskripsiField}>Deskripsi Ringkas</Label>
            <Input
              id={fDeskripsiField}
              placeholder="Keterangan singkat tujuan paket ujian/latihan..."
              value={fDeskripsi}
              onChange={(e) => setFDeskripsi(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor={fDurasiField} requiredMark>
                Durasi (Menit)
              </Label>
              <Input
                id={fDurasiField}
                type="number"
                min={1}
                max={600}
                required
                value={fDurasi}
                onChange={(e) => setFDurasi(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={fModeField}>Mode Penggunaan</Label>
              <Select
                id={fModeField}
                value={fModeDefault}
                onChange={(e) => setFModeDefault(e.target.value as 'OFFICIAL' | 'PRACTICE' | 'BOTH')}
              >
                <option value="BOTH">BOTH (Resmi &amp; Latihan)</option>
                <option value="OFFICIAL">OFFICIAL (Resmi Saja)</option>
                <option value="PRACTICE">PRACTICE (Latihan Saja)</option>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor={fStatusField}>Status Paket</Label>
              <Select
                id={fStatusField}
                value={fStatus}
                onChange={(e) => setFStatus(e.target.value as 'AKTIF' | 'DRAFT' | 'NONAKTIF')}
              >
                <option value="DRAFT">DRAFT</option>
                <option value="AKTIF">AKTIF</option>
                <option value="NONAKTIF">NONAKTIF</option>
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
            <div className="space-y-1">
              <Label htmlFor={fGradeField}>Jenjang Kelas</Label>
              <Select
                id={fGradeField}
                value={fGrade}
                onChange={(e) => setFGrade(e.target.value as 'X' | 'XI' | 'XII' | 'UMUM')}
              >
                <option value="X">Kelas X</option>
                <option value="XI">Kelas XI</option>
                <option value="XII">Kelas XII</option>
                <option value="UMUM">UMUM</option>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor={fYearField}>Tahun Pelajaran</Label>
              <Input
                id={fYearField}
                placeholder="2026/2027"
                value={fAcademicYear}
                onChange={(e) => setFAcademicYear(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={fSemesterField}>Semester</Label>
              <Select
                id={fSemesterField}
                value={fSemester}
                onChange={(e) => setFSemester(e.target.value as 'GANJIL' | 'GENAP' | 'LAINNYA')}
              >
                <option value="GANJIL">GANJIL</option>
                <option value="GENAP">GENAP</option>
                <option value="LAINNYA">LAINNYA</option>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor={fExamTypeField}>Jenis Ujian &amp; Varian</Label>
              <div className="grid grid-cols-2 gap-1.5">
                <Input
                  id={fExamTypeField}
                  placeholder="ASAS"
                  aria-label="Jenis Ujian"
                  value={fExamType}
                  onChange={(e) => setFExamType(e.target.value)}
                />
                <Input
                  id={fVariantField}
                  placeholder="UTAMA"
                  aria-label="Varian Paket"
                  value={fVariant}
                  onChange={(e) => setFVariant(e.target.value)}
                />
              </div>
            </div>
          </div>

          <label htmlFor={fShowScoreField} className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
            <input
              id={fShowScoreField}
              type="checkbox"
              checked={fShowScore}
              onChange={(e) => setFShowScore(e.target.checked)}
            />
            <span>Tampilkan skor setelah selesai (digunakan pada mode Latihan Mandiri / paket terbuka).</span>
          </label>

          {fModeDefault !== 'OFFICIAL' && (
            <label className="flex items-start gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-2.5 text-xs text-[var(--fg-secondary)]">
              <input
                type="checkbox"
                checked={fAllowPracticeReview}
                onChange={(e) => setFAllowPracticeReview(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                Izinkan siswa melihat kunci &amp; pembahasan setelah mengumpulkan <strong>Latihan Mandiri</strong> (dikunci otomatis jika soal/paket terhubung ke Ujian Resmi).
              </span>
            </label>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setModalOpen(false)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              Simpan Metadata Paket
            </Button>
          </div>
        </form>
      </NativeDialog>

      <ConsequenceConfirmDialog
        open={Boolean(deactivateTarget)}
        onOpenChange={(open) => !open && setDeactivateTarget(null)}
        title={`Nonaktifkan Paket "${deactivateTarget?.nama_paket ?? ''}"?`}
        summary="Paket soal akan disembunyikan dari daftar aktif tanpa merusak riwayat nilai dan jawaban peserta yang pernah ada."
        consequences={[
          'Peserta baru tidak lagi melihat paket ini di daftar aktif.',
          'Anda tetap dapat mengaktifkannya kembali lewat tombol Ubah.',
        ]}
        confirmLabel="Ya, Nonaktifkan"
        riskTone="destructive"
        onConfirm={() => handleConfirmDeactivate()}
      />

      {importTargetPkg && (
        <AdminSmartImportDialog
          open={Boolean(importTargetPkg)}
          onOpenChange={(next) => {
            if (!next) {
              setImportTargetPkg(null);
              setImportExistingIds([]);
            }
          }}
          accessToken={accessToken}
          paketId={importTargetPkg.paket_id}
          namaPaket={importTargetPkg.nama_paket}
          existingQuestionIds={importExistingIds}
          defaultNextUrutan={(importTargetPkg.total_question_count || 0) + 1}
          isLockedByActiveExam={importTargetPkg.active_attempt_count > 0}
          teacherMode={isTeacherMode}
          onSuccessCommit={async (res) => {
            setFeedbackSuccess(
              `Berhasil mengimpor ${res.committedCount} soal ke paket "${importTargetPkg.paket_id}".`
            );
            await loadData();
          }}
        />
      )}

      <ConsequenceConfirmDialog
        open={Boolean(bulkStatusConfirm)}
        onOpenChange={(open) => !open && setBulkStatusConfirm(null)}
        title={`Ubah Status ${selection.selectedKeys.size} Paket Menjadi ${bulkStatusConfirm ?? ''}?`}
        summary="Paket kosong (0 soal aktif) dilewati saat aktivasi, dan paket yang sedang diujikan dilewati saat penonaktifan."
        consequences={[
          'Riwayat nilai dan jawaban peserta yang pernah ada tetap aman.',
        ]}
        confirmLabel={`Ya, Ubah ke ${bulkStatusConfirm ?? ''}`}
        riskTone={bulkStatusConfirm === 'NONAKTIF' ? 'warning' : 'primary'}
        onConfirm={() => handleBulkPackageStatus()}
      />
    </div>
  );
};
