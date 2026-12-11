import React, { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { confirmedStaffHandler } from '@/lib/acx/acxClient';
import { BookMarked, Pencil, Plus, RotateCcw, Trash2, Users } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import {
  AdminBulkActionBar,
  AdminFeedbackBanner,
  AdminPaginationBar,
  LiveRefreshButton,
  TableActionGroup,
} from '@/components/admin/AdminSharedHelpers';
import { useTableSelectionState } from '@/lib/useTableSelectionState';
import { useSessionFilterState } from '@/hooks/useSessionFilterState';
import { ConsequenceConfirmDialog } from '@/components/patterns/ConsequenceConfirmDialog';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import { AccessibleTabs } from '@/components/ui/tabs';
import {
  bulkAssignPracticeByClass,
  bulkRemoveParticipantsSafely,
  bulkUpdateParticipantsPackage,
  commitBulkClassPlacement,
  extractAdminErrorInfo,
  fetchAdminStudentClasses,
  listAdminExpectedExamRequirements,
  listAdminPackages,
  listAdminParticipants,
  listAdminPhysicalRooms,
  listAdminPracticeAssignments,
  listAdminRooms,
  listAdminSessions,
  listAdminScheduleSummaries,
  listAdminStudents,
  listAllAdminStudentsForActivation,
  listFilteredParticipantTargets,
  moveStudentStablePlacement,
  placeSingleExamParticipant,
  previewBulkClassPlacement,
  removeExamParticipantSafely,
  togglePracticeAssignmentStatus,
  updateAdminExamParticipantViaRpc,
  type AdminExamSessionRecord,
  type AdminExpectedExamRequirementRecord,
  type AdminParticipantRecord,
  type AdminPhysicalRoomRecord,
  type AdminPracticeAssignmentRecord,
  type AdminQuestionPackageRecord,
  type AdminRoomRecord,
  type AdminStudentRecord,
  type BulkPlacementPreview,
} from '@/lib/adminApi';
import { formatCanonicalRoomOptionLabel } from '@/lib/canonicalSort';

interface AdminParticipantsPanelProps {
  accessToken: string;
  periodId?: string;
  onDataMutated?: () => void;
}

export const AdminParticipantsPanel: React.FC<AdminParticipantsPanelProps> = ({
  accessToken,
  periodId,
  onDataMutated,
}) => {
  const [searchParams] = useSearchParams();
  const [subMode, setSubMode] = useState<'OFFICIAL' | 'PRACTICE'>('OFFICIAL');

  // Official participants state
  const [participants, setParticipants] = useState<AdminParticipantRecord[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [page, setPage] = useState(1);
  const [filters, updateFilters] = useSessionFilterState(periodId ? `admin-participants-${periodId}` : 'admin-participants', {
    filterSesiId: 'ALL',
    filterPhysicalRoomId: 'ALL',
    filterRuangId: 'ALL',
    filterKelas: 'ALL',
    search: '',
  });
  const filterSesiId = filters.filterSesiId;
  const filterPhysicalRoomId = filters.filterPhysicalRoomId;
  const filterRuangId = filters.filterRuangId;
  const filterKelas = filters.filterKelas;
  const search = filters.search;
  const setFilterSesiId = useCallback((v: string) => updateFilters({ filterSesiId: v }), [updateFilters]);
  const setFilterPhysicalRoomId = useCallback(
    (v: string) => updateFilters({ filterPhysicalRoomId: v }),
    [updateFilters]
  );
  const setFilterRuangId = useCallback((v: string) => updateFilters({ filterRuangId: v }), [updateFilters]);
  const setFilterKelas = useCallback((v: string) => updateFilters({ filterKelas: v }), [updateFilters]);
  const setSearch = useCallback((v: string) => updateFilters({ search: v }), [updateFilters]);

  useEffect(() => {
    const qSesi = searchParams.get('sesi_id');
    const qPhys = searchParams.get('physical_room_id');
    const qRuang = searchParams.get('ruang_id');
    const qKelas = searchParams.get('kelas');
    if (qSesi !== null || qPhys !== null || qRuang !== null || qKelas !== null) {
      updateFilters({
        filterSesiId: qSesi || 'ALL',
        filterPhysicalRoomId: qPhys || 'ALL',
        filterRuangId: qRuang || 'ALL',
        filterKelas: qKelas || 'ALL',
      });
      setPage(1);
    }
  }, [searchParams, updateFilters]);

  const selection = useTableSelectionState(
    `${filterSesiId}|${filterPhysicalRoomId}|${filterRuangId}|${filterKelas}|${search}`
  );
  const [selectingAllFiltered, setSelectingAllFiltered] = useState(false);
  const [selectedStudentMap, setSelectedStudentMap] = useState<Record<string, string>>({});
  const [bulkMoveOpen, setBulkMoveOpen] = useState(false);
  const [bulkMoveTargetRuangId, setBulkMoveTargetRuangId] = useState('');
  const [bulkMoveOnlyFuture, setBulkMoveOnlyFuture] = useState(true);
  const [bulkPkgOpen, setBulkPkgOpen] = useState(false);
  const [bulkTargetPaketId, setBulkTargetPaketId] = useState('');
  const [bulkRemoveOpen, setBulkRemoveOpen] = useState(false);
  const bulkMoveRuangFieldId = useId();
  const bulkMoveFutureFieldId = useId();
  const bulkPkgFieldId = useId();
  const physRoomFilterId = useId();
  const kelasFilterId = useId();

  // Shared lookup lists
  const [sessions, setSessions] = useState<AdminExamSessionRecord[]>([]);
  const [physicalRooms, setPhysicalRooms] = useState<AdminPhysicalRoomRecord[]>([]);
  const [rooms, setRooms] = useState<AdminRoomRecord[]>([]);
  const [packages, setPackages] = useState<AdminQuestionPackageRecord[]>([]);
  const [expectedReqs, setExpectedReqs] = useState<AdminExpectedExamRequirementRecord[]>([]);
  const [classes, setClasses] = useState<string[]>([]);
  const [studentsQuickList, setStudentsQuickList] = useState<AdminStudentRecord[]>([]);

  // Practice assignments
  const [practiceRows, setPracticeRows] = useState<AdminPracticeAssignmentRecord[]>([]);

  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);

  // Single placement modal
  const [singleOpen, setSingleOpen] = useState(false);
  const [spSesi, setSpSesi] = useState('');
  const [spStudent, setSpStudent] = useState('');
  const [spStudentFilter, setSpStudentFilter] = useState('');
  const [spPaket, setSpPaket] = useState('');
  const [spRuang, setSpRuang] = useState('');

  // Bulk class placement modal + preview
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bkSesi, setBkSesi] = useState('');
  const [bkKelas, setBkKelas] = useState('');
  const [bkPaket, setBkPaket] = useState('');
  const [bkRuang, setBkRuang] = useState('');
  const [bulkPreview, setBulkPreview] = useState<BulkPlacementPreview | null>(null);
  const [bulkConfirmOpen, setBulkConfirmOpen] = useState(false);

  // Edit Penempatan Ujian modal (safe transactional RPC)
  const [editTarget, setEditTarget] = useState<AdminParticipantRecord | null>(null);
  const [editSesiId, setEditSesiId] = useState('');
  const [editPhysicalRoomId, setEditPhysicalRoomId] = useState('');
  const [editRuangId, setEditRuangId] = useState('');
  const [editPaketId, setEditPaketId] = useState('');
  const [editStatus, setEditStatus] = useState<'AKTIF' | 'NONAKTIF'>('AKTIF');
  const [editReason, setEditReason] = useState('');

  // Remove confirmation
  const [removeTarget, setRemoveTarget] = useState<AdminParticipantRecord | null>(null);

  // Bulk practice assignment form
  const [prKelas, setPrKelas] = useState('');
  const [prPaket, setPrPaket] = useState('');

  const sesiFilterId = useId();
  const ruangFilterId = useId();
  const searchInputId = useId();
  const spSesiId = useId();
  const spStudentId = useId();
  const spPaketId = useId();
  const spRuangId = useId();
  const bkSesiId = useId();
  const bkKelasId = useId();
  const bkPaketId = useId();
  const bkRuangId = useId();
  const editSesiFieldId = useId();
  const editPhysRoomFieldId = useId();
  const editGroupFieldId = useId();
  const editPaketFieldId = useId();
  const editStatusFieldId = useId();
  const editReasonFieldId = useId();
  const prKelasId = useId();
  const prPaketId = useId();

  const loadLookupsAndData = useCallback(async () => {
    setLoading(true);
    try {
      const [
        partPage,
        sessData,
        physRoomData,
        roomData,
        pkgData,
        reqData,
        classData,
        stPage,
        praList,
      ] = await Promise.all([
        listAdminParticipants(accessToken, {
          sesi_id: filterSesiId,
          ruang_id: filterRuangId,
          physical_room_id: filterPhysicalRoomId,
          kelas: filterKelas,
          search,
          page,
          pageSize: 20,
          periodId,
        }),
        periodId === undefined ? listAdminSessions(accessToken) : listAdminScheduleSummaries(accessToken, periodId),
        listAdminPhysicalRooms(accessToken, { periodId }),
        listAdminRooms(accessToken, { periodId }),
        listAdminPackages(accessToken, { periodId }),
        listAdminExpectedExamRequirements(accessToken, periodId),
        fetchAdminStudentClasses(accessToken),
        listAllAdminStudentsForActivation(accessToken)
          .then((all) => all.filter((s) => s.status === 'AKTIF'))
          .catch(() =>
            listAdminStudents(accessToken, { status: 'AKTIF', page: 1, pageSize: 500 }).then((r) => r.rows)
          ),
        periodId === undefined ? listAdminPracticeAssignments(accessToken) : Promise.resolve([]),
      ]);

      setParticipants(partPage.rows);
      setTotalCount(partPage.totalCount);
      setTotalPages(partPage.totalPages);
      setSessions(sessData);
      setPhysicalRooms(physRoomData);
      setRooms(roomData);
      setPackages(pkgData);
      setExpectedReqs(reqData);
      setClasses(classData);
      setStudentsQuickList(stPage);
      setPracticeRows(praList);
      setSelectedStudentMap((prev) => {
        const next = { ...prev };
        for (const p of partPage.rows) {
          next[p.peserta_id] = p.id_siswa;
        }
        return next;
      });

      const defSesi = sessData[0]?.sesi_id || '';
      const defRoom = roomData.find((r) => r.status === 'AKTIF')?.ruang_id || roomData[0]?.ruang_id || '';
      const defPkg = pkgData.find((p) => p.status === 'AKTIF')?.paket_id || '';
      const defCls = classData[0] || '';
      const defStu = stPage[0]?.id_siswa || '';

      setSpSesi((v) => v || defSesi);
      setSpRuang((v) => v || defRoom);
      setSpPaket((v) => v || defPkg);
      setSpStudent((v) => v || defStu);

      setBkSesi((v) => v || defSesi);
      setBkRuang((v) => v || defRoom);
      setBkPaket((v) => v || defPkg);
      setBkKelas((v) => v || defCls);

      setPrKelas((v) => v || defCls);
      setPrPaket((v) => v || defPkg);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setLoading(false);
    }
  }, [accessToken, filterSesiId, filterPhysicalRoomId, filterRuangId, filterKelas, search, page, periodId]);

  useEffect(() => {
    void loadLookupsAndData();
  }, [loadLookupsAndData]);

  const activePackages = useMemo(() => packages.filter((p) => p.status === 'AKTIF'), [packages]);
  const activeRooms = useMemo(() => rooms.filter((r) => r.status === 'AKTIF'), [rooms]);
  const activePhysicalRooms = useMemo(
    () => physicalRooms.filter((pr) => pr.status === 'AKTIF'),
    [physicalRooms]
  );

  const hasCanonicalScheduleDefs = expectedReqs.length > 0;
  const editCanonicalRequirement = useMemo(() => {
    if (!editTarget || !editSesiId) return null;
    return (
      expectedReqs.find(
        (req) => req.sesi_id === editSesiId && req.rombel === editTarget.student_kelas
      ) ?? null
    );
  }, [editSesiId, editTarget, expectedReqs]);

  const editEligiblePackages = useMemo(() => {
    if (!editTarget) return [];
    if (hasCanonicalScheduleDefs) {
      if (!editCanonicalRequirement) return [];
      const allowedSet = new Set(editCanonicalRequirement.expected_paket_ids);
      return activePackages.filter((pk) => allowedSet.has(pk.paket_id));
    }
    return activePackages;
  }, [activePackages, editCanonicalRequirement, editTarget, hasCanonicalScheduleDefs]);

  const editGroupsForSelectedPhysicalRoom = useMemo(() => {
    if (!editPhysicalRoomId) return activeRooms;
    return activeRooms.filter((r) => r.physical_room_id === editPhysicalRoomId);
  }, [activeRooms, editPhysicalRoomId]);

  const openEditPlacementDialog = (p: AdminParticipantRecord) => {
    setEditTarget(p);
    setEditSesiId(p.sesi_id);
    const matchedRoom = rooms.find((r) => r.ruang_id === p.ruang_id);
    setEditPhysicalRoomId(p.physical_room_id || matchedRoom?.physical_room_id || '');
    setEditRuangId(p.ruang_id);
    const req = expectedReqs.find((r) => r.sesi_id === p.sesi_id && r.rombel === p.student_kelas);
    if (req && req.expected_paket_ids.length === 1) {
      setEditPaketId(req.expected_paket_ids[0]!);
    } else if (req && req.expected_paket_ids.includes(p.paket_id)) {
      setEditPaketId(p.paket_id);
    } else if (req && req.expected_paket_ids.length > 0) {
      setEditPaketId(req.expected_paket_ids[0]!);
    } else {
      setEditPaketId(p.paket_id);
    }
    setEditStatus(p.status);
    setEditReason('');
    setFeedbackError(null);
  };

  const handleEditSessionChange = (nextSesiId: string) => {
    setEditSesiId(nextSesiId);
    if (!editTarget) return;
    const req = expectedReqs.find(
      (r) => r.sesi_id === nextSesiId && r.rombel === editTarget.student_kelas
    );
    if (req && req.expected_paket_ids.length === 1) {
      setEditPaketId(req.expected_paket_ids[0]!);
    } else if (req && req.expected_paket_ids.includes(editTarget.paket_id)) {
      setEditPaketId(editTarget.paket_id);
    } else if (req && req.expected_paket_ids.length > 0) {
      setEditPaketId(req.expected_paket_ids[0]!);
    } else {
      setEditPaketId('');
    }
  };

  const handleEditPhysicalRoomChange = (nextPhysId: string) => {
    setEditPhysicalRoomId(nextPhysId);
    const matchingGroups = activeRooms.filter((r) => r.physical_room_id === nextPhysId);
    if (matchingGroups.length > 0) {
      const sameSlot =
        editTarget &&
        matchingGroups.find(
          (g) => g.group_slot === rooms.find((r) => r.ruang_id === editTarget.ruang_id)?.group_slot
        );
      setEditRuangId((sameSlot ?? matchingGroups[0])!.ruang_id);
    }
  };

  const handleSaveEditPlacement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTarget || submitting) return;
    if (editTarget.has_historical_attempt) {
      setFeedbackError({
        title: 'Penempatan terkunci karena peserta sudah memiliki riwayat percobaan atau hasil ujian.',
        hint: 'Peserta dengan riwayat ujian tidak boleh diubah penempatannya melalui editor reguler.',
      });
      return;
    }
    if (hasCanonicalScheduleDefs && !editCanonicalRequirement) {
      setFeedbackError({
        title: `Kelas ${editTarget.student_kelas} tidak memiliki jadwal resmi pada sesi ${editSesiId}.`,
        hint: 'Pilih sesi yang memang dijadwalkan untuk kelas tersebut sesuai jadwal resmi sekolah.',
      });
      return;
    }
    if (editReason.trim().length < 5) {
      setFeedbackError({
        title: 'Alasan perubahan penempatan wajib diisi (minimal 5 karakter).',
        hint: 'Tuliskan alasan operasional yang jelas untuk pencatatan log audit.',
      });
      return;
    }

    setSubmitting(true);
    setFeedbackError(null);
    try {
      const res = await updateAdminExamParticipantViaRpc(accessToken, {
        pesertaId: editTarget.peserta_id,
        targetSesiId: editSesiId,
        targetRuangId: editRuangId,
        targetPaketId: editPaketId || null,
        targetStatus: editStatus,
        reason: editReason.trim(),
        expectedUpdatedAt: editTarget.updated_at ?? null,
      });
      setFeedbackSuccess(
        `Penempatan "${res.student_nama}" diperbarui: ${res.after.sesi_id} · ${res.room_fisik_nama} (${res.after.ruang_id}) · ${res.after.paket_id} (${res.after.status}).`
      );
      setEditTarget(null);
      await loadLookupsAndData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handlePlaceSingle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || !spSesi || !spStudent || !spPaket || !spRuang) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await placeSingleExamParticipant(accessToken, {
        sesi_id: spSesi,
        id_siswa: spStudent,
        paket_id: spPaket,
        ruang_id: spRuang,
        period_id: periodId,
      });
      setFeedbackSuccess(`Siswa "${spStudent}" berhasil ditempatkan pada sesi "${spSesi}".`);
      setSingleOpen(false);
      await loadLookupsAndData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleGenerateBulkPreview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || !bkSesi || !bkKelas || !bkPaket || !bkRuang) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const preview = await previewBulkClassPlacement(accessToken, {
        sesi_id: bkSesi,
        kelas: bkKelas,
        paket_id: bkPaket,
        ruang_id: bkRuang,
        period_id: periodId,
      });
      setBulkPreview(preview);
    } catch (err) {
      setBulkPreview(null);
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCommitBulk = async () => {
    if (submitting || !bkSesi || !bkKelas || !bkPaket || !bkRuang) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const res = await commitBulkClassPlacement(accessToken, {
        sesi_id: bkSesi,
        kelas: bkKelas,
        paket_id: bkPaket,
        ruang_id: bkRuang,
        period_id: periodId,
      });
      setFeedbackSuccess(
        `Penempatan kelas "${bkKelas}" selesai: ${res.insertedCount} siswa ditambahkan${
          res.alreadyPlacedCount > 0 ? ` (${res.alreadyPlacedCount} sudah terdaftar sebelumnya dilewati)` : ''
        }.`
      );
      setBulkOpen(false);
      setBulkPreview(null);
      await loadLookupsAndData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmRemove = async () => {
    if (!removeTarget || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await removeExamParticipantSafely(accessToken, removeTarget);
      setFeedbackSuccess(`Penempatan "${removeTarget.student_nama}" berhasil dilepas.`);
      await loadLookupsAndData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleAssignPracticeClass = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || !prKelas || !prPaket) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const res = await bulkAssignPracticeByClass(accessToken, { kelas: prKelas, paket_id: prPaket });
      setFeedbackSuccess(
        `Paket latihan "${prPaket}" berhasil ditugaskan ke ${res.insertedCount} siswa kelas ${prKelas}.`
      );
      await loadLookupsAndData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSelectAllFilteredParticipants = async () => {
    setSelectingAllFiltered(true);
    try {
      const targets = await listFilteredParticipantTargets(accessToken, {
        sesi_id: filterSesiId,
        ruang_id: filterRuangId,
        physical_room_id: filterPhysicalRoomId,
        kelas: filterKelas,
        search,
        periodId,
      });
      setSelectedStudentMap((prev) => {
        const next = { ...prev };
        for (const t of targets) {
          next[t.peserta_id] = t.id_siswa;
        }
        return next;
      });
      selection.selectAllFiltered(targets.map((t) => t.peserta_id));
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSelectingAllFiltered(false);
    }
  };

  const selectedUniqueStudentIds = Array.from(
    new Set(
      Array.from(selection.selectedKeys)
        .map((pid) => selectedStudentMap[pid])
        .filter(Boolean)
    )
  ) as string[];

  const handleBulkMoveStable = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bulkMoveTargetRuangId || selectedUniqueStudentIds.length === 0 || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const res = await moveStudentStablePlacement(accessToken, {
        studentIds: selectedUniqueStudentIds,
        targetRuangId: bulkMoveTargetRuangId,
        onlyFutureSessions: bulkMoveOnlyFuture,
        periodId,
      });
      setFeedbackSuccess(
        `Koreksi penempatan stabil selesai: ${res.moved_students} siswa (${res.updated_placements} penempatan sesi) dipindahkan ke ${res.target_physical_room_name} / kelompok ${res.target_ruang_id}.`
      );
      selection.clearSelection();
      setBulkMoveOpen(false);
      await loadLookupsAndData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleBulkUpdatePackage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bulkTargetPaketId || selection.selectedKeys.size === 0 || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const res = await bulkUpdateParticipantsPackage(accessToken, {
        pesertaIds: Array.from(selection.selectedKeys),
        targetPaketId: bulkTargetPaketId,
        periodId,
      });
      setFeedbackSuccess(
        `Paket soal untuk ${res.updatedCount} penempatan diubah ke ${bulkTargetPaketId}${
          res.skippedAttemptCount > 0
            ? ` (${res.skippedAttemptCount} dilewati karena sudah memiliki riwayat percobaan)`
            : ''
        }.`
      );
      selection.clearSelection();
      setBulkPkgOpen(false);
      await loadLookupsAndData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleBulkRemoveParticipants = async () => {
    if (selection.selectedKeys.size === 0 || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const res = await bulkRemoveParticipantsSafely(accessToken, {
        pesertaIds: Array.from(selection.selectedKeys),
        periodId,
      });
      setFeedbackSuccess(
        `${res.deletedCount} penempatan peserta dilepas${
          res.skippedHistoricalCount > 0
            ? ` (${res.skippedHistoricalCount} dilewati karena sudah memiliki riwayat ujian)`
            : ''
        }.`
      );
      selection.clearSelection();
      setBulkRemoveOpen(false);
      await loadLookupsAndData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
      setBulkRemoveOpen(false);
    } finally {
      setSubmitting(false);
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

      <div className="flex flex-wrap items-center justify-between gap-2">
        {periodId === undefined ? <AccessibleTabs
          ariaLabel="Mode penugasan peserta"
          activeTab={subMode}
          onTabChange={setSubMode}
          options={[
            { id: 'OFFICIAL', label: `Peserta Ujian Resmi (${totalCount})` },
            { id: 'PRACTICE', label: `Penugasan Latihan Mandiri (${practiceRows.length})` },
          ]}
        /> : <p className="text-sm font-medium">Peserta Ujian Resmi ({totalCount})</p>}
        <LiveRefreshButton loading={loading} onClick={() => void loadLookupsAndData()} />
      </div>

      {subMode === 'OFFICIAL' ? (
        <Card className="overflow-hidden">
          <div className="flex flex-col gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5">
            <div>
              <div className="flex items-center gap-2">
                <Users className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
                <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                  Peserta Ujian Resmi &amp; Penempatan Ruang
                </h2>
              </div>
              <p className="mt-0.5 text-xs text-[var(--fg-muted)]">
                Hanya paket soal berstatus AKTIF yang tersedia agar peserta tidak masuk ke paket kosong.
                Kapasitas ruang dan duplikasi diperiksa sebelum penempatan.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={activePackages.length === 0 || activeRooms.length === 0 || sessions.length === 0}
                onClick={() => setSingleOpen(true)}
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Tambah Satu Siswa</span>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={
                  activePackages.length === 0 ||
                  activeRooms.length === 0 ||
                  sessions.length === 0 ||
                  classes.length === 0
                }
                onClick={() => {
                  setBulkPreview(null);
                  setBulkOpen(true);
                }}
              >
                <Users className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Tempatkan Satu Kelas Sekaligus</span>
              </Button>
            </div>
          </div>

          {activePackages.length === 0 && (
            <div className="px-4 pt-3 sm:px-5">
              <Alert variant="warning">
                Belum ada Paket Soal berstatus <strong>AKTIF</strong>. Tambahkan soal dan aktifkan paket
                pada menu <strong>Bank Soal</strong> sebelum menempatkan peserta.
              </Alert>
            </div>
          )}

          <div className="grid grid-cols-1 gap-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2.5 sm:grid-cols-12 sm:items-end sm:px-5">
            <div className="space-y-1 sm:col-span-4">
              <Label htmlFor={searchInputId}>Cari ID Peserta, ID Siswa, atau Paket</Label>
              <Input
                id={searchInputId}
                placeholder="Cari kode siswa atau paket..."
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(1);
                }}
              />
            </div>
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor={kelasFilterId}>Kelas Rombel</Label>
              <Select
                id={kelasFilterId}
                value={filterKelas}
                onChange={(e) => {
                  setFilterKelas(e.target.value);
                  setPage(1);
                }}
              >
                <option value="ALL">Semua Kelas ({classes.length})</option>
                {classes.map((cls) => (
                  <option key={cls} value={cls}>
                    {cls}
                  </option>
                ))}
              </Select>
            </div>
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor={sesiFilterId}>Filter Sesi</Label>
              <Select
                id={sesiFilterId}
                value={filterSesiId}
                onChange={(e) => {
                  setFilterSesiId(e.target.value);
                  setPage(1);
                }}
              >
                <option value="ALL">Semua Sesi</option>
                {sessions.map((s) => (
                  <option key={s.sesi_id} value={s.sesi_id}>
                    {s.nama_sesi} ({s.sesi_id})
                  </option>
                ))}
              </Select>
            </div>
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor={physRoomFilterId}>Ruang Fisik</Label>
              <Select
                id={physRoomFilterId}
                value={filterPhysicalRoomId}
                onChange={(e) => {
                  setFilterPhysicalRoomId(e.target.value);
                  setFilterRuangId('ALL');
                  setPage(1);
                }}
              >
                <option value="ALL">Semua Ruang Fisik ({physicalRooms.length})</option>
                {physicalRooms.map((pr) => (
                  <option key={pr.physical_room_id} value={pr.physical_room_id}>
                    {pr.nama_ruang_fisik} ({pr.kapasitas_fisik} kursi)
                  </option>
                ))}
              </Select>
            </div>
            <div className="space-y-1 sm:col-span-2">
              <div className="flex items-center justify-between gap-1">
                <Label htmlFor={ruangFilterId}>Kelompok</Label>
                {(filterSesiId !== 'ALL' ||
                  filterPhysicalRoomId !== 'ALL' ||
                  filterRuangId !== 'ALL' ||
                  filterKelas !== 'ALL' ||
                  Boolean(search.trim())) && (
                  <button
                    type="button"
                    onClick={() => {
                      setFilterSesiId('ALL');
                      setFilterPhysicalRoomId('ALL');
                      setFilterRuangId('ALL');
                      setFilterKelas('ALL');
                      setSearch('');
                      setPage(1);
                    }}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--brand-primary)] hover:underline"
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden="true" />
                    <span>Reset</span>
                  </button>
                )}
              </div>
              <Select
                id={ruangFilterId}
                value={filterRuangId}
                onChange={(e) => {
                  setFilterRuangId(e.target.value);
                  setPage(1);
                }}
              >
                <option value="ALL">Semua Kelompok</option>
                {rooms
                  .filter(
                    (r) =>
                      filterPhysicalRoomId === 'ALL' ||
                      r.physical_room_id === filterPhysicalRoomId
                  )
                  .map((r) => (
                    <option key={r.ruang_id} value={r.ruang_id}>
                      {formatCanonicalRoomOptionLabel(r)}
                    </option>
                  ))}
              </Select>
            </div>
          </div>

          {participants.length === 0 && !loading ? (
            <div className="p-5">
              <GuidedEmptyState
                title="Belum ada peserta ditempatkan"
                explanation="Gunakan Tempatkan Satu Kelas Sekaligus atau Tambah Satu Siswa untuk mengisi peserta pada sesi ujian."
              />
            </div>
          ) : (
            <>
              <AdminBulkActionBar
                selectedCount={selection.selectedKeys.size}
                pageSelectedCount={
                  participants.filter((p) => selection.selectedKeys.has(p.peserta_id)).length
                }
                pageTotalCount={participants.length}
                totalFilteredCount={totalCount}
                allFilteredMode={selection.allFilteredMode}
                selectingAllFiltered={selectingAllFiltered}
                onSelectAllFiltered={() => void handleSelectAllFilteredParticipants()}
                onClearSelection={selection.clearSelection}
                itemLabel="peserta ujian"
              >
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={submitting || selectedUniqueStudentIds.length === 0}
                  onClick={() => {
                    setBulkMoveTargetRuangId(activeRooms[0]?.ruang_id ?? '');
                    setBulkMoveOnlyFuture(true);
                    setBulkMoveOpen(true);
                  }}
                >
                  Koreksi Penempatan Stabil ({selectedUniqueStudentIds.length} siswa)
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={submitting || activePackages.length === 0}
                  onClick={() => {
                    setBulkTargetPaketId(activePackages[0]?.paket_id ?? '');
                    setBulkPkgOpen(true);
                  }}
                >
                  Ubah Paket Soal
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={submitting}
                  onClick={() => setBulkRemoveOpen(true)}
                >
                  Lepas Penempatan
                </Button>
              </AdminBulkActionBar>
              <ResponsiveDataTable
                caption="Daftar peserta ujian resmi"
                rows={participants}
                getRowKey={(p) => p.peserta_id}
                rowNumberOffset={(page - 1) * 20}
                selection={{
                  selectedKeys: selection.selectedKeys,
                  onToggleRow: selection.toggleRow,
                  onToggleAllPage: selection.toggleAllPage,
                  rowSelectionLabel: (p) => `Pilih penempatan ${p.student_nama} (${p.sesi_id})`,
                }}
                columns={[
                  {
                    key: 'siswa',
                    header: 'Peserta',
                    isRowHeader: true,
                    render: (p) => (
                      <div>
                        <p className="font-semibold text-[var(--fg-primary)]">{p.student_nama}</p>
                        <p className="font-mono text-[11px] text-[var(--fg-muted)]">
                          {p.id_siswa} · {p.student_kelas} {p.student_nis ? `· NIS ${p.student_nis}` : ''}
                        </p>
                      </div>
                    ),
                  },
                  {
                    key: 'sesi_paket',
                    header: 'Sesi & Paket Soal',
                    render: (p) => (
                      <div className="text-xs">
                        <p className="font-semibold">{p.sesi_id}</p>
                        <p className="text-[var(--fg-muted)]">
                          {p.paket_id} · {p.mapel}
                        </p>
                      </div>
                    ),
                  },
                  {
                    key: 'ruang',
                    header: 'Ruang Fisik & Kelompok',
                    render: (p) => (
                      <div className="text-xs">
                        <p className="font-semibold text-[var(--fg-primary)]">
                          {p.room_fisik_nama || 'Ruang Fisik'}
                        </p>
                        <p className="text-[11px] text-[var(--fg-muted)]">
                          {p.room_nama} <span className="font-mono">({p.ruang_id})</span>
                        </p>
                      </div>
                    ),
                  },
                {
                  key: 'status',
                  header: 'Status',
                  render: (p) => (
                    <div className="flex flex-wrap gap-1">
                      <Badge variant={p.status === 'AKTIF' ? 'success' : 'neutral'} dot>
                        {p.status}
                      </Badge>
                      {p.attempt_status && <Badge variant="info">{p.attempt_status}</Badge>}
                    </div>
                  ),
                },
                {
                  key: 'actions',
                  header: 'Aksi',
                  headerClassName: 'text-right',
                  cellClassName: 'text-right',
                  render: (p) => (
                    <TableActionGroup>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={submitting}
                        onClick={() => openEditPlacementDialog(p)}
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Edit Penempatan Ujian</span>
                      </Button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        disabled={submitting}
                        aria-label={`Lepas peserta ${p.peserta_id}`}
                        onClick={() => setRemoveTarget(p)}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-[var(--status-danger)]" aria-hidden="true" />
                      </Button>
                    </TableActionGroup>
                  ),
                },
              ]}
            />
            </>
          )}

          <AdminPaginationBar
            page={page}
            totalPages={totalPages}
            totalCount={totalCount}
            itemLabel="peserta ujian"
            loading={loading}
            onPageChange={setPage}
          />
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <div className="border-b border-[var(--border-subtle)] px-4 py-3.5 sm:px-5">
            <div className="flex items-center gap-2">
              <BookMarked className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Penugasan Paket Latihan Mandiri (`practice_package_assignments`)
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-[var(--fg-muted)]">
              Pilih kelas &amp; paket soal aktif untuk membuka latihan mandiri serentak bagi siswa kelas tersebut.
            </p>
          </div>

          <form
            onSubmit={confirmedStaffHandler({ kind: 'BULK', action: 'Tugaskan paket latihan ke satu kelas', target: `Kelas ${prKelas} — ${prPaket}` }, handleAssignPracticeClass)}
            className="grid grid-cols-1 gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-3 sm:grid-cols-12 sm:items-end sm:px-5"
          >
            <div className="space-y-1 sm:col-span-4">
              <Label htmlFor={prKelasId}>Kelas Sasaran</Label>
              <Select id={prKelasId} value={prKelas} onChange={(e) => setPrKelas(e.target.value)}>
                {classes.length === 0 && <option value="">Belum ada kelas siswa</option>}
                {classes.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </Select>
            </div>
            <div className="space-y-1 sm:col-span-5">
              <Label htmlFor={prPaketId}>Paket Soal Aktif</Label>
              <Select id={prPaketId} value={prPaket} onChange={(e) => setPrPaket(e.target.value)}>
                {activePackages.length === 0 && <option value="">Belum ada paket aktif</option>}
                {activePackages.map((pk) => (
                  <option key={pk.paket_id} value={pk.paket_id}>
                    {pk.paket_id} — {pk.nama_paket}
                  </option>
                ))}
              </Select>
            </div>
            <div className="sm:col-span-3">
              <Button
                type="submit"
                variant="primary"
                className="w-full"
                loading={submitting}
                disabled={!prKelas || !prPaket}
              >
                Tugaskan ke Kelas
              </Button>
            </div>
          </form>

          {practiceRows.length === 0 ? (
            <div className="p-5">
              <GuidedEmptyState
                title="Belum ada penugasan latihan mandiri"
                explanation="Pilih kelas dan paket aktif di atas untuk membagikan soal latihan kepada siswa."
              />
            </div>
          ) : (
            <ResponsiveDataTable
              caption="Daftar penugasan paket latihan siswa"
              rows={practiceRows}
              getRowKey={(r) => r.id_penugasan}
              columns={[
                {
                  key: 'siswa',
                  header: 'Siswa',
                  isRowHeader: true,
                  render: (r) => (
                    <div>
                      <p className="font-semibold">{r.student_nama}</p>
                      <p className="font-mono text-[11px] text-[var(--fg-muted)]">
                        {r.id_siswa} · {r.student_kelas}
                      </p>
                    </div>
                  ),
                },
                {
                  key: 'paket',
                  header: 'Paket Latihan',
                  render: (r) => (
                    <div>
                      <p className="font-medium">{r.package_name}</p>
                      <p className="font-mono text-[11px] text-[var(--fg-muted)]">{r.paket_id}</p>
                    </div>
                  ),
                },
                {
                  key: 'status',
                  header: 'Status',
                  render: (r) => (
                    <Badge variant={r.status === 'AKTIF' ? 'success' : 'neutral'} dot>
                      {r.status}
                    </Badge>
                  ),
                },
                {
                  key: 'actions',
                  header: 'Aksi',
                  headerClassName: 'text-right',
                  cellClassName: 'text-right',
                  render: (r) => (
                    <TableActionGroup>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={submitting}
                        onClick={confirmedStaffHandler({ kind: 'STATUS', action: r.status === 'AKTIF' ? 'Nonaktifkan penugasan latihan' : 'Aktifkan penugasan latihan', target: r.id_penugasan }, async () => {
                          setSubmitting(true);
                          try {
                            await togglePracticeAssignmentStatus(
                              accessToken,
                              r.id_penugasan,
                              r.status === 'AKTIF' ? 'NONAKTIF' : 'AKTIF'
                            );
                            await loadLookupsAndData();
                          } catch (err) {
                            setFeedbackError(extractAdminErrorInfo(err));
                          } finally {
                            setSubmitting(false);
                          }
                        })}
                      >
                        {r.status === 'AKTIF' ? 'Nonaktifkan' : 'Aktifkan'}
                      </Button>
                    </TableActionGroup>
                  ),
                },
              ]}
            />
          )}
        </Card>
      )}

      {/* Place Single Student Modal */}
      <NativeDialog
        open={singleOpen}
        onOpenChange={setSingleOpen}
        title="Tempatkan Satu Siswa ke Sesi Ujian"
        description="Sistem memastikan tidak ada duplikasi dan kursi ruang mencukupi."
      >
        <form onSubmit={confirmedStaffHandler({ kind: 'ASSIGN', action: 'Tempatkan satu siswa pada sesi ujian', target: spStudent }, handlePlaceSingle)} className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor={spSesiId}>Sesi Ujian</Label>
            <Select id={spSesiId} value={spSesi} onChange={(e) => setSpSesi(e.target.value)}>
              {sessions.map((s) => (
                <option key={s.sesi_id} value={s.sesi_id}>
                  {s.nama_sesi} ({s.sesi_id})
                </option>
              ))}
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={spStudentId}>Siswa Aktif ({studentsQuickList.length})</Label>
            <Input
              aria-label="Filter siswa aktif"
              placeholder="Cari nama, NIS, atau kelas..."
              value={spStudentFilter}
              onChange={(e) => setSpStudentFilter(e.target.value)}
            />
            <Select id={spStudentId} value={spStudent} onChange={(e) => setSpStudent(e.target.value)}>
              {studentsQuickList
                .filter((st) => {
                  const q = spStudentFilter.trim().toLowerCase();
                  if (!q) return true;
                  return (
                    st.nama.toLowerCase().includes(q) ||
                    st.kelas.toLowerCase().includes(q) ||
                    st.id_siswa.toLowerCase().includes(q) ||
                    (st.nis ?? '').toLowerCase().includes(q)
                  );
                })
                .map((st) => (
                  <option key={st.id_siswa} value={st.id_siswa}>
                    {st.nama} — {st.kelas} ({st.id_siswa})
                  </option>
                ))}
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor={spPaketId}>Paket Soal Aktif</Label>
            <Select id={spPaketId} value={spPaket} onChange={(e) => setSpPaket(e.target.value)}>
              {activePackages.map((pk) => (
                <option key={pk.paket_id} value={pk.paket_id}>
                  {pk.paket_id} — {pk.nama_paket} ({pk.mapel})
                </option>
              ))}
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor={spRuangId}>Ruang Tujuan</Label>
            <Select id={spRuangId} value={spRuang} onChange={(e) => setSpRuang(e.target.value)}>
              {activeRooms.map((r) => (
                <option key={r.ruang_id} value={r.ruang_id}>
                  {r.nama_ruang} (Kapasitas {r.kapasitas})
                </option>
              ))}
            </Select>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setSingleOpen(false)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              Simpan Penempatan
            </Button>
          </div>
        </form>
      </NativeDialog>

      {/* Bulk Class Placement Modal with Live Preview */}
      <NativeDialog
        open={bulkOpen}
        onOpenChange={(open) => {
          setBulkOpen(open);
          if (!open) setBulkPreview(null);
        }}
        title="Tempatkan Satu Kelas Sekaligus"
        description="Tinjau ringkasan jumlah siswa, potensi duplikat, dan kapasitas kursi ruang sebelum menulis ke server."
      >
        <form onSubmit={handleGenerateBulkPreview} className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={bkSesiId}>Sesi Ujian</Label>
              <Select id={bkSesiId} value={bkSesi} onChange={(e) => setBkSesi(e.target.value)}>
                {sessions.map((s) => (
                  <option key={s.sesi_id} value={s.sesi_id}>
                    {s.nama_sesi} ({s.sesi_id})
                  </option>
                ))}
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor={bkKelasId}>Kelas</Label>
              <Select id={bkKelasId} value={bkKelas} onChange={(e) => setBkKelas(e.target.value)}>
                {classes.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={bkPaketId}>Paket Soal Aktif</Label>
              <Select id={bkPaketId} value={bkPaket} onChange={(e) => setBkPaket(e.target.value)}>
                {activePackages.map((pk) => (
                  <option key={pk.paket_id} value={pk.paket_id}>
                    {pk.paket_id} — {pk.nama_paket}
                  </option>
                ))}
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor={bkRuangId}>Ruang Ujian</Label>
              <Select id={bkRuangId} value={bkRuang} onChange={(e) => setBkRuang(e.target.value)}>
                {activeRooms.map((r) => (
                  <option key={r.ruang_id} value={r.ruang_id}>
                    {r.nama_ruang} (Kapasitas {r.kapasitas})
                  </option>
                ))}
              </Select>
            </div>
          </div>

          <Button type="submit" variant="secondary" className="w-full" loading={submitting}>
            Periksa Ringkasan Penempatan Kelas
          </Button>

          {bulkPreview && (
            <Alert variant={bulkPreview.exceedsCapacity ? 'danger' : 'info'}>
              <div className="space-y-1 text-xs">
                <p>
                  Kelas <strong>{bulkPreview.kelas}</strong>: {bulkPreview.totalActiveStudentsInClass} siswa
                  aktif · <strong>{bulkPreview.eligibleToAddCount} siswa baru siap ditempatkan</strong> (
                  {bulkPreview.alreadyPlacedCount} sudah terdaftar).
                </p>
                <p>
                  Okupansi ruang: {bulkPreview.currentRoomOccupancy} + {bulkPreview.eligibleToAddCount} ={' '}
                  <strong>{bulkPreview.currentRoomOccupancy + bulkPreview.eligibleToAddCount}</strong> /{' '}
                  {bulkPreview.roomCapacity} kursi.
                </p>
              </div>
            </Alert>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setBulkOpen(false)}>
              Tutup
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={!bulkPreview || bulkPreview.eligibleToAddCount === 0 || bulkPreview.exceedsCapacity}
              onClick={() => setBulkConfirmOpen(true)}
            >
              Terapkan Penempatan Kelas
            </Button>
          </div>
        </form>
      </NativeDialog>

      <ConsequenceConfirmDialog
        open={bulkConfirmOpen}
        onOpenChange={setBulkConfirmOpen}
        title={`Tempatkan ${bulkPreview?.eligibleToAddCount ?? 0} Siswa Kelas ${bkKelas}?`}
        summary={`Penempatan ke sesi ${bkSesi} · paket ${bkPaket} · ruang ${bkRuang}.`}
        consequences={[
          `${bulkPreview?.eligibleToAddCount ?? 0} peserta baru akan ditambahkan ke ruang tersebut.`,
          'Peserta yang sudah terdaftar sebelumnya dilewati agar tidak duplikat.',
        ]}
        confirmLabel="Konfirmasi Penempatan"
        riskTone="primary"
        onConfirm={() => handleCommitBulk()}
      />

      {/* Safe Transactional Edit Penempatan Ujian Modal */}
      <NativeDialog
        open={Boolean(editTarget)}
        onOpenChange={(open) => !open && setEditTarget(null)}
        title={`Edit Penempatan Ujian — ${editTarget?.student_nama ?? ''}`}
        description={
          editTarget
            ? `${editTarget.id_siswa} · Rombel ${editTarget.student_kelas}${
                editTarget.student_nis ? ` · NIS ${editTarget.student_nis}` : ''
              }`
            : ''
        }
      >
        {editTarget && (
          <form onSubmit={confirmedStaffHandler({ kind: 'ASSIGN', action: 'Simpan perubahan penempatan peserta', target: editTarget.id_siswa }, handleSaveEditPlacement)} className="space-y-3.5 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 text-xs">
              <div>
                <p className="font-semibold text-[var(--fg-primary)]">
                  {editTarget.student_nama} ({editTarget.student_kelas})
                </p>
                <p className="font-mono text-[11px] text-[var(--fg-muted)]">
                  ID Peserta: {editTarget.peserta_id} · ID Siswa: {editTarget.id_siswa}
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Badge variant={editTarget.status === 'AKTIF' ? 'success' : 'neutral'} dot>
                  {editTarget.status}
                </Badge>
                <Badge variant={editTarget.has_historical_attempt ? 'danger' : 'info'}>
                  {editTarget.attempt_status
                    ? `Riwayat: ${editTarget.attempt_status}`
                    : 'Belum Memulai'}
                </Badge>
              </div>
            </div>

            {editTarget.has_historical_attempt && (
              <Alert variant="danger" title="Penempatan Terkunci oleh Riwayat Ujian">
                <p className="text-xs">
                  Peserta ini sudah memiliki percobaan atau hasil ujian ({editTarget.attempt_status ?? 'TERCATAT'}). Perubahan sesi, ruang, paket, atau status melalui editor reguler diblokir untuk melindungi integritas nilai.
                </p>
              </Alert>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={editSesiFieldId} requiredMark>
                  Sesi Ujian Tujuan
                </Label>
                <Select
                  id={editSesiFieldId}
                  value={editSesiId}
                  disabled={editTarget.has_historical_attempt}
                  onChange={(e) => handleEditSessionChange(e.target.value)}
                >
                  {sessions.map((s) => (
                    <option key={s.sesi_id} value={s.sesi_id}>
                      {s.kode_sesi || s.sesi_id} · {s.tanggal} ({s.jam_mulai}–{s.jam_selesai})
                    </option>
                  ))}
                </Select>
              </div>

              <div className="space-y-1">
                <Label htmlFor={editStatusFieldId} requiredMark>
                  Status Penempatan
                </Label>
                <Select
                  id={editStatusFieldId}
                  value={editStatus}
                  disabled={editTarget.has_historical_attempt}
                  onChange={(e) => setEditStatus(e.target.value as 'AKTIF' | 'NONAKTIF')}
                >
                  <option value="AKTIF">AKTIF</option>
                  <option value="NONAKTIF">NONAKTIF</option>
                </Select>
              </div>
            </div>

            {hasCanonicalScheduleDefs && !editCanonicalRequirement ? (
              <Alert variant="danger" title="Tidak Ada Jadwal Resmi untuk Rombel Ini">
                <p className="text-xs">
                  Kelas <strong>{editTarget.student_kelas}</strong> tidak dijadwalkan mengikuti sesi{' '}
                  <strong>{editSesiId}</strong> berdasarkan jadwal resmi sekolah. Pilih sesi lain yang sesuai.
                </p>
              </Alert>
            ) : (
              <div className="space-y-1">
                <Label htmlFor={editPaketFieldId} requiredMark>
                  Mapel &amp; Paket Soal Resmi (Diturunkan dari Jadwal Kanonis)
                </Label>
                {hasCanonicalScheduleDefs &&
                editCanonicalRequirement &&
                editCanonicalRequirement.expected_paket_ids.length === 1 ? (
                  <div
                    id={editPaketFieldId}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 text-xs"
                  >
                    <p className="font-semibold text-[var(--fg-primary)]">
                      {editCanonicalRequirement.expected_paket_ids[0]} —{' '}
                      {editCanonicalRequirement.subject_label}
                    </p>
                    <p className="text-[11px] text-[var(--fg-muted)]">
                      Otomatis terkunci mengikuti jadwal resmi kelas {editTarget.student_kelas} pada sesi{' '}
                      {editSesiId}.
                    </p>
                  </div>
                ) : (
                  <Select
                    id={editPaketFieldId}
                    value={editPaketId}
                    disabled={editTarget.has_historical_attempt || editEligiblePackages.length === 0}
                    onChange={(e) => setEditPaketId(e.target.value)}
                  >
                    {editEligiblePackages.map((pk) => (
                      <option key={pk.paket_id} value={pk.paket_id}>
                        {pk.paket_id} — {pk.mapel} ({pk.nama_paket})
                      </option>
                    ))}
                  </Select>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {activePhysicalRooms.length > 0 && (
                <div className="space-y-1">
                  <Label htmlFor={editPhysRoomFieldId} requiredMark>
                    Ruang Fisik Utama (RUANG 1–{activePhysicalRooms.length})
                  </Label>
                  <Select
                    id={editPhysRoomFieldId}
                    value={editPhysicalRoomId}
                    disabled={editTarget.has_historical_attempt}
                    onChange={(e) => handleEditPhysicalRoomChange(e.target.value)}
                  >
                    {activePhysicalRooms.map((pr) => (
                      <option key={pr.physical_room_id} value={pr.physical_room_id}>
                        {pr.nama_ruang_fisik} (Kapasitas {pr.kapasitas_fisik} kursi)
                      </option>
                    ))}
                  </Select>
                </div>
              )}

              <div className="space-y-1">
                <Label htmlFor={editGroupFieldId} requiredMark>
                  Kelompok Penempatan Internal
                </Label>
                <Select
                  id={editGroupFieldId}
                  value={editRuangId}
                  disabled={editTarget.has_historical_attempt}
                  onChange={(e) => setEditRuangId(e.target.value)}
                >
                  {editGroupsForSelectedPhysicalRoom.map((r) => (
                    <option key={r.ruang_id} value={r.ruang_id}>
                      {formatCanonicalRoomOptionLabel(r)}
                    </option>
                  ))}
                </Select>
              </div>
            </div>

            {/* Before / After Preview */}
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 text-xs">
              <p className="mb-1.5 font-semibold text-[var(--fg-primary)]">
                Pratinjau Sebelum → Sesudah
              </p>
              <dl className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                <div>
                  <dt className="text-[11px] text-[var(--fg-muted)]">Sebelum</dt>
                  <dd className="font-mono text-[11px] text-[var(--fg-secondary)]">
                    {editTarget.sesi_id} · {editTarget.room_fisik_nama || editTarget.room_nama} ({editTarget.ruang_id}) ·{' '}
                    {editTarget.paket_id} · {editTarget.status}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-[var(--fg-muted)]">Sesudah</dt>
                  <dd className="font-mono text-[11px] font-semibold text-[var(--fg-primary)]">
                    {editSesiId} ·{' '}
                    {activePhysicalRooms.find((p) => p.physical_room_id === editPhysicalRoomId)
                      ?.nama_ruang_fisik ||
                      activeRooms.find((r) => r.ruang_id === editRuangId)?.nama_ruang ||
                      editRuangId}{' '}
                    ({editRuangId}) · {editPaketId || '-'} · {editStatus}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="space-y-1">
              <Label htmlFor={editReasonFieldId} requiredMark>
                Alasan Koreksi Penempatan (Wajib untuk Audit)
              </Label>
              <Input
                id={editReasonFieldId}
                required
                minLength={5}
                disabled={editTarget.has_historical_attempt}
                placeholder="Contoh: Koreksi ruang fisik / sesi susulan sesuai berita acara panitia"
                value={editReason}
                onChange={(e) => setEditReason(e.target.value)}
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={() => setEditTarget(null)}>
                Batal
              </Button>
              <Button
                type="submit"
                variant="primary"
                loading={submitting}
                disabled={
                  editTarget.has_historical_attempt ||
                  (hasCanonicalScheduleDefs && !editCanonicalRequirement) ||
                  !editSesiId ||
                  !editRuangId ||
                  !editPaketId ||
                  editReason.trim().length < 5
                }
              >
                Simpan Perubahan Penempatan
              </Button>
            </div>
          </form>
        )}
      </NativeDialog>

      <ConsequenceConfirmDialog
        open={Boolean(removeTarget)}
        onOpenChange={(open) => !open && setRemoveTarget(null)}
        title={`Lepas Penempatan ${removeTarget?.student_nama ?? ''}?`}
        summary="Menghapus baris penempatan peserta dari sesi terpilih."
        consequences={[
          'Penghapusan hanya berhasil jika peserta belum pernah memulai ujian pada sesi tersebut.',
          'Jika sudah ada riwayat pengerjaan, ubah status ke NONAKTIF agar arsip aman.',
        ]}
        confirmLabel="Ya, Lepas Penempatan"
        riskTone="destructive"
        onConfirm={() => handleConfirmRemove()}
      />

      <NativeDialog
        open={bulkMoveOpen}
        onOpenChange={setBulkMoveOpen}
        title={`Koreksi Penempatan Stabil (${selectedUniqueStudentIds.length} Siswa)`}
        description="Memindahkan kelompok tetap (ruang fisik dan sub-kelompok) secara seragam tanpa menyentuh paket agama/mapel atau riwayat percobaan."
      >
        <form onSubmit={confirmedStaffHandler({ kind: 'BULK', action: 'Pindahkan penempatan tetap siswa terpilih', target: `${selectedUniqueStudentIds.length} siswa` }, handleBulkMoveStable)} className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor={bulkMoveRuangFieldId} requiredMark>
              Kelompok Penempatan &amp; Ruang Fisik Tujuan
            </Label>
            <Select
              id={bulkMoveRuangFieldId}
              value={bulkMoveTargetRuangId}
              onChange={(e) => setBulkMoveTargetRuangId(e.target.value)}
            >
              {activeRooms.map((r) => (
                <option key={r.ruang_id} value={r.ruang_id}>
                  {r.nama_ruang_fisik || 'Ruang'} — {r.nama_ruang} ({r.ruang_id})
                </option>
              ))}
            </Select>
          </div>
          <label
            htmlFor={bulkMoveFutureFieldId}
            className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]"
          >
            <input
              id={bulkMoveFutureFieldId}
              type="checkbox"
              checked={bulkMoveOnlyFuture}
              onChange={(e) => setBulkMoveOnlyFuture(e.target.checked)}
            />
            <span>Hanya perbarui sesi yang belum berlangsung / belum dikerjakan siswa (disarankan).</span>
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setBulkMoveOpen(false)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              Terapkan Penempatan Stabil
            </Button>
          </div>
        </form>
      </NativeDialog>

      <NativeDialog
        open={bulkPkgOpen}
        onOpenChange={setBulkPkgOpen}
        title={`Ubah Paket Soal Massal (${selection.selectedKeys.size} Penempatan)`}
        description="Hanya penempatan yang belum memiliki percobaan ujian yang diperbarui."
      >
        <form onSubmit={confirmedStaffHandler({ kind: 'BULK', action: 'Ubah paket soal peserta terpilih', target: `${selection.selectedKeys.size} peserta → ${bulkTargetPaketId}` }, handleBulkUpdatePackage)} className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor={bulkPkgFieldId} requiredMark>
              Paket Soal Aktif Tujuan
            </Label>
            <Select
              id={bulkPkgFieldId}
              value={bulkTargetPaketId}
              onChange={(e) => setBulkTargetPaketId(e.target.value)}
            >
              {activePackages.map((pk) => (
                <option key={pk.paket_id} value={pk.paket_id}>
                  {pk.paket_id} — {pk.nama_paket} ({pk.mapel})
                </option>
              ))}
            </Select>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setBulkPkgOpen(false)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              Simpan Perubahan Paket
            </Button>
          </div>
        </form>
      </NativeDialog>

      <ConsequenceConfirmDialog
        open={bulkRemoveOpen}
        onOpenChange={setBulkRemoveOpen}
        title={`Lepas ${selection.selectedKeys.size} Penempatan Terpilih?`}
        summary="Hanya baris penempatan yang belum memiliki riwayat ujian yang akan dihapus."
        consequences={[
          'Baris penempatan dengan riwayat percobaan atau nilai dilewati otomatis.',
        ]}
        confirmLabel="Ya, Lepas Penempatan"
        riskTone="destructive"
        onConfirm={() => handleBulkRemoveParticipants()}
      />
    </div>
  );
};
