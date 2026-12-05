import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  DoorOpen,
  Filter,
  Layers,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Users,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Select } from '@/components/ui/input';
import {
  fetchAdminMatrixSlotGroupBreakdown,
  type MatrixSlotGroupBreakdown,
} from '@/lib/adminApi';
import type {
  AuthoritativeGradeReadiness,
  AuthoritativePhysicalRoomReadiness,
  AuthoritativePhysicalRoomSessionSlot,
  AuthoritativeReadinessIssue,
  AuthoritativeReadinessReport,
  AuthoritativeSessionReadiness,
} from '@/lib/periodScope';
import { cn } from '@/lib/utils';

const MATRIX_FILTER_STORAGE_KEY = 'mas_v4_matrix_filters_v1';

interface SavedMatrixFilters {
  dateFilter: string;
  sessionFilter: string;
  gradeFilter: string;
  rombelFilter: string;
  subjectFilter: string;
  physicalRoomFilter: string;
  groupFilter: string;
}

const DEFAULT_MATRIX_FILTERS: SavedMatrixFilters = {
  dateFilter: 'UPCOMING',
  sessionFilter: 'ALL',
  gradeFilter: 'ALL',
  rombelFilter: 'ALL',
  subjectFilter: 'ALL',
  physicalRoomFilter: 'ALL',
  groupFilter: 'ALL',
};

function readSavedMatrixFilters(storageKey: string): SavedMatrixFilters {
  if (typeof window === 'undefined') return DEFAULT_MATRIX_FILTERS;
  try {
    const raw = window.sessionStorage?.getItem(storageKey);
    if (!raw) return DEFAULT_MATRIX_FILTERS;
    const parsed = JSON.parse(raw) as Partial<SavedMatrixFilters>;
    return {
      dateFilter: typeof parsed.dateFilter === 'string' && parsed.dateFilter ? parsed.dateFilter : 'UPCOMING',
      sessionFilter: typeof parsed.sessionFilter === 'string' && parsed.sessionFilter ? parsed.sessionFilter : 'ALL',
      gradeFilter: typeof parsed.gradeFilter === 'string' && parsed.gradeFilter ? parsed.gradeFilter : 'ALL',
      rombelFilter: typeof parsed.rombelFilter === 'string' && parsed.rombelFilter ? parsed.rombelFilter : 'ALL',
      subjectFilter: typeof parsed.subjectFilter === 'string' && parsed.subjectFilter ? parsed.subjectFilter : 'ALL',
      physicalRoomFilter:
        typeof parsed.physicalRoomFilter === 'string' && parsed.physicalRoomFilter
          ? parsed.physicalRoomFilter
          : 'ALL',
      groupFilter: typeof parsed.groupFilter === 'string' && parsed.groupFilter ? parsed.groupFilter : 'ALL',
    };
  } catch {
    return DEFAULT_MATRIX_FILTERS;
  }
}

function formatIndonesianExamDate(dateStr: string): string {
  if (!dateStr) return '-';
  const dt = new Date(`${dateStr}T00:00:00+07:00`);
  if (Number.isNaN(dt.getTime())) return dateStr;
  try {
    return new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta',
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(dt);
  } catch {
    return dateStr;
  }
}

interface AdminReadinessInsightsProps {
  auth: AuthoritativeReadinessReport;
  accessToken?: string;
  storageScope?: string;
  operationalCounts?: {
    activeStaffCount: number;
    activeTeachersCount: number;
    activeProctorsCount: number;
    activeQuestionsCount: number;
  };
  topIssues?: AuthoritativeReadinessIssue[];
  totalIssueCount?: number;
}

export const AdminReadinessInsights: React.FC<AdminReadinessInsightsProps> = ({
  auth,
  accessToken,
  storageScope,
  operationalCounts,
  topIssues,
  totalIssueCount,
}) => {
  const [selectedGradeCard, setSelectedGradeCard] = useState<string | null>(() => {
    const incomplete = auth.by_grade.find((g) => g.blocker_count > 0);
    return incomplete ? incomplete.grade : auth.by_grade[0]?.grade ?? null;
  });

  const storageKey = storageScope ? `${MATRIX_FILTER_STORAGE_KEY}:${storageScope}:${auth.period?.period_id ?? 'ALL'}` : MATRIX_FILTER_STORAGE_KEY;
  const [initialFilters] = useState<SavedMatrixFilters>(() => readSavedMatrixFilters(storageKey));
  const [dateFilter, setDateFilter] = useState<string>(initialFilters.dateFilter);
  const [sessionFilter, setSessionFilter] = useState<string>(initialFilters.sessionFilter);
  const [gradeFilter, setGradeFilter] = useState<string>(initialFilters.gradeFilter);
  const [rombelFilter, setRombelFilter] = useState<string>(initialFilters.rombelFilter);
  const [subjectFilter, setSubjectFilter] = useState<string>(initialFilters.subjectFilter);
  const [physicalRoomFilter, setPhysicalRoomFilter] = useState<string>(initialFilters.physicalRoomFilter);
  const [groupFilter, setGroupFilter] = useState<string>(initialFilters.groupFilter);

  const [moreFiltersOpen, setMoreFiltersOpen] = useState<boolean>(
    () =>
      initialFilters.rombelFilter !== 'ALL' ||
      initialFilters.subjectFilter !== 'ALL' ||
      initialFilters.groupFilter !== 'ALL'
  );

  const [selectedCell, setSelectedCell] = useState<{
    physicalRoom: AuthoritativePhysicalRoomReadiness;
    session: AuthoritativeSessionReadiness;
    slot: AuthoritativePhysicalRoomSessionSlot | null;
  } | null>(null);
  const [slotBreakdownCache, setSlotBreakdownCache] = useState<
    Record<string, Record<string, MatrixSlotGroupBreakdown>>
  >({});
  const [loadingBreakdownKey, setLoadingBreakdownKey] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const payload: SavedMatrixFilters = {
        dateFilter,
        sessionFilter,
        gradeFilter,
        rombelFilter,
        subjectFilter,
        physicalRoomFilter,
        groupFilter,
      };
      window.sessionStorage?.setItem(storageKey, JSON.stringify(payload));
    } catch {
      // ignore storage errors
    }
  }, [storageKey, dateFilter, sessionFilter, gradeFilter, rombelFilter, subjectFilter, physicalRoomFilter, groupFilter]);

  const ov = auth.overall;
  const physicalRooms = useMemo(() => auth.by_physical_room ?? [], [auth.by_physical_room]);
  const placementGroups = useMemo(() => auth.by_placement_group ?? [], [auth.by_placement_group]);
  const slots = useMemo(
    () => auth.physical_room_session_slots ?? [],
    [auth.physical_room_session_slots]
  );

  const dateOptions = useMemo(() => auth.by_date.map((d) => d.exam_date), [auth.by_date]);

  const todayWib = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' }).format(new Date());
  const sessionOptions = useMemo(
    () => auth.by_session.filter((s) => dateFilter === 'ALL' || (dateFilter === 'UPCOMING' ? s.exam_date >= todayWib : s.exam_date === dateFilter)).slice().sort((a, b) => a.exam_date.localeCompare(b.exam_date) || a.sesi_id.localeCompare(b.sesi_id, 'id', { numeric: true })),
    [auth.by_session, dateFilter, todayWib]
  );

  const rombelOptions = useMemo(
    () => auth.by_rombel.filter((r) => gradeFilter === 'ALL' || r.grade === gradeFilter),
    [auth.by_rombel, gradeFilter]
  );

  const subjectOptions = useMemo(
    () =>
      auth.by_subject.filter((sub) => gradeFilter === 'ALL' || sub.grades.includes(gradeFilter)),
    [auth.by_subject, gradeFilter]
  );

  const groupOptions = useMemo(
    () =>
      placementGroups.filter(
        (g) => physicalRoomFilter === 'ALL' || g.physical_room_id === physicalRoomFilter
      ),
    [placementGroups, physicalRoomFilter]
  );

  const secondaryActiveCount =
    (rombelFilter !== 'ALL' ? 1 : 0) +
    (subjectFilter !== 'ALL' ? 1 : 0) +
    (groupFilter !== 'ALL' ? 1 : 0);

  const activeFilterCount =
    (dateFilter !== 'ALL' ? 1 : 0) +
    (sessionFilter !== 'ALL' ? 1 : 0) +
    (gradeFilter !== 'ALL' ? 1 : 0) +
    (physicalRoomFilter !== 'ALL' ? 1 : 0) +
    secondaryActiveCount;

  const hasActiveFilter = activeFilterCount > 0;

  const resetFilters = () => {
    setDateFilter('ALL');
    setSessionFilter('ALL');
    setGradeFilter('ALL');
    setRombelFilter('ALL');
    setSubjectFilter('ALL');
    setPhysicalRoomFilter('ALL');
    setGroupFilter('ALL');
  };

  const filteredPhysicalRooms = useMemo(() => {
    return physicalRooms.filter((pr) => {
      if (physicalRoomFilter !== 'ALL' && pr.physical_room_id !== physicalRoomFilter) return false;
      if (
        groupFilter !== 'ALL' &&
        pr.group_a_ruang_id !== groupFilter &&
        pr.group_b_ruang_id !== groupFilter
      ) {
        return false;
      }
      if (gradeFilter !== 'ALL' && !pr.grades.includes(gradeFilter)) return false;
      if (
        rombelFilter !== 'ALL' &&
        !pr.group_a_rombels.includes(rombelFilter) &&
        !pr.group_b_rombels.includes(rombelFilter)
      ) {
        return false;
      }
      return true;
    });
  }, [physicalRooms, physicalRoomFilter, groupFilter, gradeFilter, rombelFilter]);

  const visibleSessions = useMemo(() => {
    return sessionOptions.filter((s) => sessionFilter === 'ALL' || s.sesi_id === sessionFilter);
  }, [sessionOptions, sessionFilter]);

  const slotMap = useMemo(() => {
    const map = new Map<string, AuthoritativePhysicalRoomSessionSlot>();
    for (const sl of slots) {
      map.set(`${sl.physical_room_id}::${sl.sesi_id}`, sl);
    }
    return map;
  }, [slots]);

  const filteredStats = useMemo(() => {
    const visibleRoomIds = new Set(filteredPhysicalRooms.map((r) => r.physical_room_id));
    const visibleSessionIds = new Set(visibleSessions.map((s) => s.sesi_id));
    const matchingSlots = slots.filter(
      (sl) => visibleRoomIds.has(sl.physical_room_id) && visibleSessionIds.has(sl.sesi_id)
    );
    const activeSlots = matchingSlots.filter((sl) => !sl.is_intentionally_unused);
    const unusedSlots = matchingSlots.filter((sl) => sl.is_intentionally_unused);
    const supervisedSlots = activeSlots.filter((sl) => sl.effective_proctor_count >= 1);
    const overcapacitySlots = activeSlots.filter((sl) => sl.is_overcapacity);
    return {
      matchingSessions: visibleSessions.length,
      matchingPhysicalRooms: filteredPhysicalRooms.length,
      activeSlotCount: activeSlots.length,
      supervisedSlotCount: supervisedSlots.length,
      unusedSlotCount: unusedSlots.length,
      overcapacityCount: overcapacitySlots.length,
      matchingSubjectCount: subjectOptions.filter(
        (s) => subjectFilter === 'ALL' || s.subject === subjectFilter
      ).length,
      matchingRombels: rombelOptions.filter(
        (r) => rombelFilter === 'ALL' || r.rombel === rombelFilter
      ),
    };
  }, [
    filteredPhysicalRooms,
    visibleSessions,
    slots,
    subjectOptions,
    subjectFilter,
    rombelOptions,
    rombelFilter,
  ]);

  const activeGradeObject: AuthoritativeGradeReadiness | null =
    auth.by_grade.find((g) => g.grade === selectedGradeCard) ?? null;

  const handleOpenMatrixCell = async (
    pr: AuthoritativePhysicalRoomReadiness,
    ses: AuthoritativeSessionReadiness,
    slot: AuthoritativePhysicalRoomSessionSlot | null
  ) => {
    setSelectedCell({ physicalRoom: pr, session: ses, slot });
    const cacheKey = `${pr.physical_room_id}::${ses.sesi_id}`;
    if (!accessToken || slot?.is_intentionally_unused || slotBreakdownCache[cacheKey]) {
      return;
    }
    const groupIds = [pr.group_a_ruang_id, pr.group_b_ruang_id].filter(
      (g): g is string => Boolean(g)
    );
    if (groupIds.length === 0) return;

    setLoadingBreakdownKey(cacheKey);
    try {
      const breakdown = await fetchAdminMatrixSlotGroupBreakdown(accessToken, ses.sesi_id, groupIds);
      setSlotBreakdownCache((prev) => ({ ...prev, [cacheKey]: breakdown }));
    } catch {
      // Popup still renders full room, group, capacity, and proctor summary cleanly
    } finally {
      setLoadingBreakdownKey((cur) => (cur === cacheKey ? null : cur));
    }
  };

  const selectedCellCacheKey = selectedCell
    ? `${selectedCell.physicalRoom.physical_room_id}::${selectedCell.session.sesi_id}`
    : '';
  const selectedBreakdown = selectedCellCacheKey ? slotBreakdownCache[selectedCellCacheKey] : undefined;

  const selectedCellProctors = useMemo(() => {
    const raw = selectedCell?.slot?.assigned_proctors ?? [];
    const merged = new Map<
      string,
      { id_pengawas: string; nama: string; groupLabels: string[] }
    >();
    for (const p of raw) {
      const existing = merged.get(p.id_pengawas);
      if (existing) {
        if (!existing.groupLabels.includes(p.nama_kelompok)) {
          existing.groupLabels.push(p.nama_kelompok);
        }
      } else {
        merged.set(p.id_pengawas, {
          id_pengawas: p.id_pengawas,
          nama: p.nama,
          groupLabels: [p.nama_kelompok],
        });
      }
    }
    return Array.from(merged.values());
  }, [selectedCell]);

  const selectedCellIssues = useMemo(() => {
    if (!selectedCell) return [];
    const { physicalRoom: pr, session: ses } = selectedCell;
    const grpIds = new Set(
      [pr.group_a_ruang_id, pr.group_b_ruang_id].filter((g): g is string => Boolean(g))
    );
    return (auth.issues ?? []).filter(
      (issue) =>
        issue.sesi_id === ses.sesi_id &&
        ((issue.ruang_id && grpIds.has(issue.ruang_id)) ||
          issue.rombel === pr.group_a_rombels[0] ||
          issue.rombel === pr.group_b_rombels[0])
    );
  }, [auth.issues, selectedCell]);

  const resolvedStaffTotal = operationalCounts?.activeStaffCount || ov.expected_proctors || 0;
  const resolvedTeacherTotal = operationalCounts?.activeTeachersCount ?? 0;
  const resolvedProctorTotal = operationalCounts?.activeProctorsCount || ov.ready_proctors || 0;
  const resolvedQuestionTotal = operationalCounts?.activeQuestionsCount ?? 0;
  const issuesToRender = topIssues ?? [];

  return (
    <div className="space-y-4">
      {/* 4. One Unified Operational Summary */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--fg-muted)]">
            <Building2 className="h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
            <span>Ruang Fisik Aktual</span>
          </div>
          <p className="mt-0.5 text-sm font-bold tabular-nums text-[var(--fg-primary)]">
            {ov.physical_rooms_count ?? physicalRooms.length}{' '}
            <span className="text-[11px] font-normal text-[var(--fg-secondary)]">
              ruang · {ov.total_physical_capacity ?? 0} kursi
            </span>
          </p>
        </div>

        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--fg-muted)]">
            <Layers className="h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
            <span>Kelompok Penempatan</span>
          </div>
          <p className="mt-0.5 text-sm font-bold tabular-nums text-[var(--fg-primary)]">
            {ov.placement_groups_count ?? placementGroups.length}{' '}
            <span className="text-[11px] font-normal text-[var(--fg-secondary)]">
              kelompok (A + B tetap)
            </span>
          </p>
        </div>

        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--fg-muted)]">
            <Users className="h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
            <span>Rombel &amp; Peserta Unik</span>
          </div>
          <p className="mt-0.5 text-sm font-bold tabular-nums text-[var(--fg-primary)]">
            {ov.rombel_count ?? auth.by_rombel.length}{' '}
            <span className="text-[11px] font-normal text-[var(--fg-secondary)]">
              rombel · {ov.unique_students_placed ?? ov.actual_accounts} siswa
            </span>
          </p>
        </div>

        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--fg-muted)]">
            <Users className="h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
            <span>Guru &amp; Staf Aktif</span>
          </div>
          <p className="mt-0.5 text-sm font-bold tabular-nums text-[var(--fg-primary)]">
            {resolvedStaffTotal}{' '}
            <span className="text-[11px] font-normal text-[var(--fg-secondary)]">
              {resolvedTeacherTotal > 0
                ? `(${resolvedTeacherTotal} guru · ${resolvedProctorTotal} pengawas)`
                : `pengawas (${ov.ready_proctors ?? resolvedProctorTotal} siap)`}
            </span>
          </p>
        </div>

        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--fg-muted)]">
            <CalendarClock className="h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
            <span>Paket &amp; Sesi Ujian</span>
          </div>
          <p className="mt-0.5 text-sm font-bold tabular-nums text-[var(--fg-primary)]">
            {ov.actual_packages}/{ov.expected_packages}{' '}
            <span className="text-[11px] font-normal text-[var(--fg-secondary)]">
              paket{resolvedQuestionTotal > 0 ? ` · ${resolvedQuestionTotal.toLocaleString('id-ID')} soal` : ''} · {ov.actual_sessions} sesi
            </span>
          </p>
        </div>

        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--fg-muted)]">
            <ShieldCheck className="h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
            <span>Slot Ruang Fisik Terawasi</span>
          </div>
          <p className="mt-0.5 text-sm font-bold tabular-nums text-[var(--fg-primary)]">
            {ov.actual_physical_room_slots ?? ov.actual_proctor_slots}/
            {ov.expected_physical_room_slots ?? ov.expected_proctor_slots}{' '}
            <span className="text-[11px] font-normal text-[var(--fg-secondary)]">
              slot{ov.unused_physical_room_slots ? ` (+${ov.unused_physical_room_slots} sesi terbatas)` : ''}
            </span>
          </p>
        </div>
      </div>

      {/* 5. Interactive Grade -> Rombel drilldown */}
      {auth.by_grade.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-semibold text-[var(--fg-primary)]">
              Rincian Jenjang &amp; Rombel (klik jenjang untuk membuka rombel)
            </p>
            <span className="text-[11px] text-[var(--fg-muted)]">
              {ov.actual_participants.toLocaleString('id-ID')}/{ov.expected_participants.toLocaleString('id-ID')} penempatan lintas sesi · 5 mapel dikelola Admin Sekolah
            </span>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {auth.by_grade.map((gradeItem) => {
              const isSelected = selectedGradeCard === gradeItem.grade;
              return (
                <button
                  key={gradeItem.grade}
                  type="button"
                  onClick={() =>
                    setSelectedGradeCard((prev) =>
                      prev === gradeItem.grade ? null : gradeItem.grade
                    )
                  }
                  aria-expanded={isSelected}
                  className={cn(
                    'rounded-lg border px-3 py-2 text-left transition-colors',
                    isSelected
                      ? 'border-[var(--brand-primary)] bg-[var(--brand-tint)]/45'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--brand-primary)]'
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--fg-primary)]">
                      {isSelected ? (
                        <ChevronDown className="h-3.5 w-3.5 text-[var(--brand-primary)]" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 text-[var(--fg-muted)]" />
                      )}
                      Kelas {gradeItem.grade}
                    </span>
                    <Badge variant={gradeItem.is_fully_ready ? 'success' : 'warning'}>
                      {gradeItem.completion_pct}%
                    </Badge>
                  </div>
                  <p className="mt-0.5 text-[11px] tabular-nums text-[var(--fg-secondary)]">
                    {gradeItem.expected_students ? `${gradeItem.expected_students} siswa · ` : ''}
                    {gradeItem.actual_participants}/{gradeItem.expected_participants} penempatan ·{' '}
                    {gradeItem.actual_packages}/{gradeItem.expected_packages} paket
                    {gradeItem.blocker_count > 0 ? ` · ${gradeItem.blocker_count} celah` : ''}
                  </p>
                </button>
              );
            })}
          </div>

          {activeGradeObject && activeGradeObject.rombels.length > 0 && (
            <div className="grid grid-cols-2 gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 lg:grid-cols-4">
              {activeGradeObject.rombels.map((rb) => (
                <Link
                  key={rb.rombel}
                  to={`/admin/peserta?kelas=${encodeURIComponent(rb.rombel)}`}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/35 px-2.5 py-1.5 transition-colors hover:border-[var(--brand-primary)]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[var(--fg-primary)]">
                      {rb.rombel}
                    </span>
                    <Badge variant={rb.blocker_count === 0 ? 'success' : 'warning'}>
                      {rb.completion_pct}%
                    </Badge>
                  </div>
                  <p className="mt-0.5 text-[11px] tabular-nums text-[var(--fg-secondary)]">
                    {rb.active_accounts}/{rb.expected_students} siswa · Hari 1: {rb.first_day_actual}/
                    {rb.first_day_expected}
                  </p>
                  <p className="text-[10px] text-[var(--fg-muted)]">
                    {(rb.physical_rooms ?? []).join(', ') || '-'} · Kelompok{' '}
                    {(rb.placement_groups ?? []).join(', ') || '-'}
                  </p>
                </Link>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 6. Actionable unresolved issues (only when blockers/findings exist) */}
      {issuesToRender.length > 0 && (
        <div className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)]/35 p-3">
          <p className="text-xs font-semibold text-[var(--fg-primary)]">
            Perlu Dilengkapi ({totalIssueCount ?? ov.blocker_count ?? issuesToRender.length} temuan)
          </p>
          <ul className="mt-1.5 space-y-1">
            {issuesToRender.map((issue) => (
              <li key={issue.issue_id} className="text-[11px] text-[var(--fg-secondary)]">
                <Link
                  to={issue.route || '/admin/peserta'}
                  className="inline-flex flex-wrap items-center gap-1.5 hover:text-[var(--brand-primary)] hover:underline"
                >
                  <Badge variant={issue.scope === 'DAY_1' ? 'warning' : 'neutral'}>
                    {issue.scope === 'DAY_1' ? 'Hari 1' : 'Periode'}
                  </Badge>
                  <span>{issue.message_id}</span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 7. Filterable Physical Room x Session Supervision Matrix */}
      {physicalRooms.length > 0 && (
        <Card className="p-3.5 sm:p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--fg-primary)]">
                <Filter className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
                <span>Matriks Kesiapan Ruang Fisik &amp; Pengawasan</span>
              </h3>
              <p className="text-[11px] text-[var(--fg-secondary)]">
                Klik sel pada matriks untuk membuka rincian kelompok A + B, paket soal, pengawas, kapasitas, dan pintasan kelola.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                variant={moreFiltersOpen || secondaryActiveCount > 0 ? 'secondary' : 'outline'}
                size="xs"
                aria-expanded={moreFiltersOpen}
                onClick={() => setMoreFiltersOpen((v) => !v)}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  Filter Lainnya{secondaryActiveCount > 0 ? ` (${secondaryActiveCount})` : ''}
                </span>
              </Button>
              {hasActiveFilter && (
                <Button type="button" variant="outline" size="xs" onClick={resetFilters}>
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Reset Filter ({activeFilterCount})</span>
                </Button>
              )}
            </div>
          </div>

          {/* Primary Matrix Filters (1 clean row) */}
          <div className="mt-2.5 grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-4">
            <Select
              aria-label="Filter tanggal ujian"
              value={dateFilter}
              onChange={(e) => {
                setDateFilter(e.target.value);
                setSessionFilter('ALL');
              }}
            >
              <option value="UPCOMING">Hari ini dan mendatang</option>
              <option value="ALL">Semua Tanggal ({dateOptions.length})</option>
              {dateOptions.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </Select>

            <Select
              aria-label="Filter sesi ujian"
              value={sessionFilter}
              onChange={(e) => setSessionFilter(e.target.value)}
            >
              <option value="ALL">Semua Sesi ({sessionOptions.length})</option>
              {sessionOptions.map((s) => (
                <option key={s.sesi_id} value={s.sesi_id}>
                  {s.kode_sesi} · {s.nama_sesi}
                </option>
              ))}
            </Select>

            <Select
              aria-label="Filter ruang fisik"
              value={physicalRoomFilter}
              onChange={(e) => {
                setPhysicalRoomFilter(e.target.value);
                setGroupFilter('ALL');
              }}
            >
              <option value="ALL">Semua Ruang Fisik ({physicalRooms.length})</option>
              {physicalRooms.map((pr) => (
                <option key={pr.physical_room_id} value={pr.physical_room_id}>
                  {pr.nama_ruang_fisik} ({pr.group_a_nama} + {pr.group_b_nama})
                </option>
              ))}
            </Select>

            <Select
              aria-label="Filter jenjang kelas"
              value={gradeFilter}
              onChange={(e) => {
                setGradeFilter(e.target.value);
                setRombelFilter('ALL');
                setSubjectFilter('ALL');
              }}
            >
              <option value="ALL">Semua Jenjang</option>
              {(auth.by_grade.length > 0
                ? auth.by_grade.map((g) => g.grade)
                : ['X', 'XI', 'XII']
              ).map((g) => (
                <option key={g} value={g}>
                  Kelas {g}
                </option>
              ))}
            </Select>
          </div>

          {/* Expandable Secondary Matrix Filters */}
          {moreFiltersOpen && (
            <div className="mt-1.5 grid grid-cols-1 gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 p-2 sm:grid-cols-3">
              <Select
                aria-label="Filter rombel"
                value={rombelFilter}
                onChange={(e) => setRombelFilter(e.target.value)}
              >
                <option value="ALL">Semua Rombel ({rombelOptions.length})</option>
                {rombelOptions.map((r) => (
                  <option key={r.rombel} value={r.rombel}>
                    {r.rombel} ({r.expected_students})
                  </option>
                ))}
              </Select>

              <Select
                aria-label="Filter mata pelajaran"
                value={subjectFilter}
                onChange={(e) => setSubjectFilter(e.target.value)}
              >
                <option value="ALL">Semua Mapel ({subjectOptions.length})</option>
                {subjectOptions.map((sub) => (
                  <option key={sub.subject} value={sub.subject}>
                    {sub.subject} ({sub.actual_packages}/{sub.expected_packages})
                  </option>
                ))}
              </Select>

              <Select
                aria-label="Filter kelompok penempatan"
                value={groupFilter}
                onChange={(e) => setGroupFilter(e.target.value)}
              >
                <option value="ALL">Semua Kelompok ({groupOptions.length})</option>
                {groupOptions.map((g) => (
                  <option key={g.ruang_id} value={g.ruang_id}>
                    {g.nama_ruang} ({g.kode_ruang}) · {g.primary_rombel ?? '-'}
                  </option>
                ))}
              </Select>
            </div>
          )}

          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
            <Badge variant="neutral">
              {filteredStats.matchingPhysicalRooms} ruang fisik × {filteredStats.matchingSessions} sesi
            </Badge>
            <Badge
              variant={
                filteredStats.supervisedSlotCount === filteredStats.activeSlotCount ? 'success' : 'warning'
              }
            >
              Pengawas: {filteredStats.supervisedSlotCount}/{filteredStats.activeSlotCount} slot aktif
            </Badge>
            {filteredStats.unusedSlotCount > 0 && (
              <Badge variant="neutral">
                {filteredStats.unusedSlotCount} slot sesi terbatas (tidak terpakai)
              </Badge>
            )}
            <Badge variant="info">
              {filteredStats.matchingRombels.length} rombel · {filteredStats.matchingSubjectCount} mapel aktif
            </Badge>
          </div>

          <div className="mt-2.5 overflow-x-auto rounded-lg border border-[var(--border-subtle)]">
            <table className="w-full border-collapse text-left text-[11px]">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--fg-secondary)]">
                  <th className="sticky left-0 z-20 min-w-[155px] border-r border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1.5 font-semibold">
                    Ruang Fisik (A + B)
                  </th>
                  {visibleSessions.map((ses) => (
                    <th key={ses.sesi_id} className="min-w-[82px] px-1.5 py-1.5 text-center font-semibold">
                      <div>{ses.kode_sesi}</div>
                      <div className="text-[10px] font-normal text-[var(--fg-muted)]">
                        {ses.exam_date.slice(5)}
                      </div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filteredPhysicalRooms.map((pr: AuthoritativePhysicalRoomReadiness) => (
                  <tr
                    key={pr.physical_room_id}
                    className="border-b border-[var(--border-subtle)] last:border-b-0 hover:bg-[var(--bg-canvas)]/60"
                  >
                    <td className="sticky left-0 z-10 border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 align-middle">
                      <Link
                        to={`/admin/ruang?physical_room_id=${encodeURIComponent(pr.physical_room_id)}`}
                        className="font-semibold text-[var(--fg-primary)] hover:text-[var(--brand-primary)] hover:underline"
                      >
                        {pr.nama_ruang_fisik}
                      </Link>
                      <div className="text-[10px] leading-tight text-[var(--fg-muted)]">
                        {pr.group_a_nama} ({pr.group_a_students}) + {pr.group_b_nama} ({pr.group_b_students})
                      </div>
                      <div className="text-[10px] leading-tight text-[var(--fg-muted)]">
                        Kap {pr.kapasitas_fisik} · {pr.grades.join('/')}
                      </div>
                    </td>
                    {visibleSessions.map((ses) => {
                      const sl = slotMap.get(`${pr.physical_room_id}::${ses.sesi_id}`) ?? null;
                      const ariaLabel = `Detail kesiapan ${pr.nama_ruang_fisik} pada ${ses.kode_sesi} (${ses.exam_date})`;

                      if (!sl) {
                        return (
                          <td key={ses.sesi_id} className="px-1 py-1 text-center text-[var(--fg-muted)]">
                            -
                          </td>
                        );
                      }

                      if (sl.is_intentionally_unused) {
                        return (
                          <td key={ses.sesi_id} className="px-1 py-1 text-center">
                            <button
                              type="button"
                              aria-label={ariaLabel}
                              title="Slot sesi terbatas (sengaja tidak dipakai) — klik untuk rincian slot"
                              onClick={() => void handleOpenMatrixCell(pr, ses, sl)}
                              className="inline-flex h-6 items-center justify-center rounded border border-transparent bg-[var(--bg-subtle)] px-1.5 text-[10px] font-medium text-[var(--fg-muted)] transition-colors hover:border-[var(--border-control)] hover:text-[var(--fg-primary)]"
                            >
                              Terbatas
                            </button>
                          </td>
                        );
                      }

                      const needsAction = sl.effective_proctor_count === 0 || sl.is_overcapacity;
                      const proctorTooltip = sl.assigned_proctors
                        .map((p) => `${p.nama} (${p.nama_kelompok})`)
                        .join('; ');

                      return (
                        <td key={ses.sesi_id} className="px-1 py-1 text-center">
                          <button
                            type="button"
                            aria-label={ariaLabel}
                            onClick={() => void handleOpenMatrixCell(pr, ses, sl)}
                            title={
                              needsAction
                                ? sl.is_overcapacity
                                  ? `Kelebihan kapasitas: ${sl.required_seats}/${sl.physical_capacity} — klik untuk rincian`
                                  : 'Belum ada pengawas pada ruang fisik ini — klik untuk rincian'
                                : proctorTooltip
                                  ? `${proctorTooltip} (${sl.group_a_required}+${sl.group_b_required} kursi) — klik untuk rincian`
                                  : `${sl.required_seats}/${sl.physical_capacity} kursi — klik untuk rincian`
                            }
                            className={cn(
                              'inline-flex h-6 items-center justify-center rounded border px-1.5 text-[10px] tabular-nums transition-colors whitespace-nowrap',
                              needsAction
                                ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] font-semibold text-[var(--status-warning)] hover:border-[var(--brand-primary)]'
                                : 'border-[var(--status-success-border)] bg-[var(--status-success-bg)]/70 font-medium text-[var(--fg-primary)] hover:border-[var(--brand-primary)]'
                            )}
                          >
                            {needsAction
                              ? sl.is_overcapacity
                                ? `Penuh ${sl.required_seats}/${sl.physical_capacity}`
                                : `0P · ${sl.required_seats}k`
                              : `${sl.effective_proctor_count}P · ${sl.required_seats}/${sl.physical_capacity}`}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* Interactive Matrix Cell Detail Popup */}
      <NativeDialog
        open={Boolean(selectedCell)}
        onOpenChange={(next) => {
          if (!next) setSelectedCell(null);
        }}
        className="mas-dialog-wide"
        title={
          selectedCell
            ? `Rincian Kesiapan — ${selectedCell.physicalRoom.nama_ruang_fisik} · ${selectedCell.session.kode_sesi}`
            : 'Rincian Kesiapan Ruang Fisik & Sesi'
        }
        description={
          selectedCell
            ? `${selectedCell.session.nama_sesi} · ${formatIndonesianExamDate(selectedCell.session.exam_date)} · ${selectedCell.session.jam_mulai}–${selectedCell.session.jam_selesai} WIB`
            : undefined
        }
      >
        {selectedCell && (
          <div className="space-y-3.5 text-xs">
            {/* Status Header Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 px-3 py-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="brand">{selectedCell.physicalRoom.nama_ruang_fisik}</Badge>
                <Badge variant="neutral" className="font-mono">
                  {selectedCell.physicalRoom.physical_room_id} · {selectedCell.session.sesi_id}
                </Badge>
                <Badge variant="neutral">
                  {selectedCell.physicalRoom.kapasitas_status === 'ADMIN_VERIFIED'
                    ? 'Kapasitas Terkonfirmasi'
                    : 'Kapasitas Sementara (A+B)'}
                </Badge>
              </div>
              {selectedCell.slot?.is_intentionally_unused ? (
                <Badge variant="neutral">Sesi Terbatas — Tidak Digunakan</Badge>
              ) : selectedCell.slot?.is_overcapacity ? (
                <Badge variant="danger" dot>
                  Melebihi Kapasitas Fisik
                </Badge>
              ) : (selectedCell.slot?.effective_proctor_count ?? 0) === 0 ? (
                <Badge variant="warning" dot>
                  Belum Ada Pengawas
                </Badge>
              ) : (
                <Badge variant="success" dot>
                  Siap &amp; Terawasi
                </Badge>
              )}
            </div>

            {/* Participant & Capacity Summary */}
            {selectedCell.slot && (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <div className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-2">
                  <p className="text-[11px] text-[var(--fg-muted)]">Peserta Terjadwal</p>
                  <p className="mt-0.5 text-sm font-bold tabular-nums text-[var(--fg-primary)]">
                    {selectedCell.slot.required_seats} siswa
                  </p>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-2">
                  <p className="text-[11px] text-[var(--fg-muted)]">Kapasitas Fisik</p>
                  <p className="mt-0.5 text-sm font-bold tabular-nums text-[var(--fg-primary)]">
                    {selectedCell.slot.physical_capacity} kursi
                  </p>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-2">
                  <p className="text-[11px] text-[var(--fg-muted)]">Alokasi Sesi</p>
                  <p className="mt-0.5 text-sm font-bold tabular-nums text-[var(--fg-primary)]">
                    {selectedCell.slot.allocated_seats} ({selectedCell.slot.allocation_mode === 'MANUAL' ? 'Manual' : 'Otomatis'})
                  </p>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-2">
                  <p className="text-[11px] text-[var(--fg-muted)]">Sisa Kursi Fisik</p>
                  <p
                    className={cn(
                      'mt-0.5 text-sm font-bold tabular-nums',
                      selectedCell.slot.is_overcapacity
                        ? 'text-[var(--status-danger)]'
                        : 'text-[var(--fg-primary)]'
                    )}
                  >
                    {selectedCell.slot.is_overcapacity
                      ? `Kurang ${selectedCell.slot.over_physical_seats}`
                      : `${selectedCell.slot.remaining_physical_seats} kursi`}
                  </p>
                </div>
              </div>
            )}

            {/* Placement Group A & B Breakdown */}
            <div className="space-y-1.5">
              <p className="font-semibold text-[var(--fg-primary)]">
                Komposisi Kelompok Penempatan &amp; Paket Soal (A + B)
              </p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {[
                  {
                    slotLabel: 'Kelompok A',
                    ruangId: selectedCell.physicalRoom.group_a_ruang_id,
                    nama: selectedCell.physicalRoom.group_a_nama,
                    rombels: selectedCell.physicalRoom.group_a_rombels,
                    required: selectedCell.slot?.group_a_required ?? 0,
                  },
                  {
                    slotLabel: 'Kelompok B',
                    ruangId: selectedCell.physicalRoom.group_b_ruang_id,
                    nama: selectedCell.physicalRoom.group_b_nama,
                    rombels: selectedCell.physicalRoom.group_b_rombels,
                    required: selectedCell.slot?.group_b_required ?? 0,
                  },
                ].map((grp) => {
                  const grpBreakdown = grp.ruangId ? selectedBreakdown?.[grp.ruangId] : undefined;
                  const isLoadingGrp = loadingBreakdownKey === selectedCellCacheKey;
                  return (
                    <div
                      key={grp.slotLabel}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-[var(--fg-primary)]">
                          {grp.nama ?? grp.slotLabel}{' '}
                          {grp.ruangId ? (
                            <span className="font-mono text-[11px] text-[var(--fg-muted)]">
                              ({grp.ruangId})
                            </span>
                          ) : null}
                        </span>
                        <Badge variant="neutral">{grp.required} siswa</Badge>
                      </div>
                      <p className="mt-0.5 text-[11px] text-[var(--fg-secondary)]">
                        Rombel: <strong>{grp.rombels.join(', ') || '-'}</strong>
                      </p>

                      {selectedCell.slot?.is_intentionally_unused ? (
                        <p className="mt-1.5 text-[11px] text-[var(--fg-muted)]">
                          Tidak dijadwalkan pada slot sesi terbatas ini.
                        </p>
                      ) : isLoadingGrp ? (
                        <p className="mt-1.5 text-[11px] text-[var(--fg-muted)]">
                          Memuat rincian mapel &amp; paket soal...
                        </p>
                      ) : grpBreakdown && grpBreakdown.packages.length > 0 ? (
                        <ul className="mt-1.5 space-y-1 border-t border-[var(--border-subtle)] pt-1.5">
                          {grpBreakdown.packages.map((pk) => (
                            <li
                              key={pk.paket_id}
                              className="flex items-center justify-between gap-2 text-[11px]"
                            >
                              <span className="truncate text-[var(--fg-primary)]">
                                <span className="font-mono font-semibold">{pk.paket_id}</span> · {pk.mapel}
                              </span>
                              <span className="shrink-0 tabular-nums text-[var(--fg-secondary)]">
                                {pk.count} siswa
                              </span>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="mt-1.5 text-[11px] text-[var(--fg-muted)]">
                          {grp.required > 0
                            ? 'Gunakan pintasan "Lihat Peserta Ujian" di bawah untuk daftar per siswa.'
                            : '0 peserta pada kelompok ini di sesi terpilih.'}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Proctor Coverage */}
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/35 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <p className="font-semibold text-[var(--fg-primary)]">
                  Pengawas Ruang Fisik ({selectedCellProctors.length})
                </p>
                <span className="text-[11px] text-[var(--fg-muted)]">
                  Cakupan seluruh {selectedCell.physicalRoom.nama_ruang_fisik} (A + B)
                </span>
              </div>
              {selectedCell.slot?.is_intentionally_unused ? (
                <p className="mt-1 text-[11px] text-[var(--fg-secondary)]">
                  Ruang tidak dipakai pada sesi terbatas ini; pengawasan tidak diwajibkan.
                </p>
              ) : selectedCellProctors.length === 0 ? (
                <p className="mt-1 text-[11px] text-[var(--status-warning)]">
                  Belum ada pengawas aktif ditugaskan pada sesi dan ruang fisik ini.
                </p>
              ) : (
                <ul className="mt-1.5 flex flex-wrap gap-1.5">
                  {selectedCellProctors.map((proc) => (
                    <li key={proc.id_pengawas}>
                      <Badge variant="success">
                        {proc.nama} ({proc.id_pengawas} · {proc.groupLabels.join(' + ')})
                      </Badge>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {/* Readiness Findings */}
            {selectedCell.slot?.is_intentionally_unused ? (
              <div className="flex items-start gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 p-2.5 text-[11px] text-[var(--fg-secondary)]">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--fg-muted)]" aria-hidden="true" />
                <span>
                  Slot tidak terpakai — rombel penghuni ruang fisik ini tidak dijadwalkan pada sesi terbatas tersebut (bukan kendala kesiapan).
                </span>
              </div>
            ) : selectedCellIssues.length > 0 ? (
              <div className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-2.5">
                <p className="flex items-center gap-1.5 font-semibold text-[var(--status-warning)]">
                  <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Temuan Kesiapan Terkait ({selectedCellIssues.length})</span>
                </p>
                <ul className="mt-1 space-y-1 text-[11px] text-[var(--fg-primary)]">
                  {selectedCellIssues.map((iss) => (
                    <li key={iss.issue_id}>• {iss.message_id}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {/* 4 Direct Management Navigation Shortcuts */}
            <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--border-subtle)] pt-3">
              <Link
                to={`/admin/peserta?sesi_id=${encodeURIComponent(selectedCell.session.sesi_id)}&physical_room_id=${encodeURIComponent(selectedCell.physicalRoom.physical_room_id)}`}
                onClick={() => setSelectedCell(null)}
                className={buttonVariants({ variant: 'primary', size: 'xs' })}
              >
                <Users className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Lihat Peserta Ujian</span>
              </Link>
              <Link
                to={`/admin/penugasan-pengawas?sesi_id=${encodeURIComponent(selectedCell.session.sesi_id)}&physical_room_id=${encodeURIComponent(selectedCell.physicalRoom.physical_room_id)}`}
                onClick={() => setSelectedCell(null)}
                className={buttonVariants({ variant: 'outline', size: 'xs' })}
              >
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Kelola Penugasan Pengawas</span>
              </Link>
              <Link
                to={`/admin/ruang?physical_room_id=${encodeURIComponent(selectedCell.physicalRoom.physical_room_id)}&sesi_id=${encodeURIComponent(selectedCell.session.sesi_id)}`}
                onClick={() => setSelectedCell(null)}
                className={buttonVariants({ variant: 'outline', size: 'xs' })}
              >
                <DoorOpen className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Kelola Ruang dan Kapasitas</span>
              </Link>
              <Link
                to={`/admin/sesi?sesi_id=${encodeURIComponent(selectedCell.session.sesi_id)}`}
                onClick={() => setSelectedCell(null)}
                className={buttonVariants({ variant: 'outline', size: 'xs' })}
              >
                <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Lihat Sesi dan Jadwal</span>
              </Link>
            </div>
          </div>
        )}
      </NativeDialog>
    </div>
  );
};
