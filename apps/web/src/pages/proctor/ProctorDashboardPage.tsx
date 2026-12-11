import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { confirmedStaffHandler, runWithStaffConfirmation } from '@/lib/acx/acxClient';
import { UnlockAuthorizationCard } from '@/components/unlock/UnlockAuthorizationCard';
import { DeviceRecoveryDialog } from '@/components/recovery/DeviceRecoveryDialog';
import { AttemptGovernanceDialog } from '@/components/proctor/AttemptGovernanceDialog';
import { SeatingLayoutGrid, type SeatCell } from '@/components/proctor/SeatingLayoutGrid';
import { cancelExamUnlockRpc, issueExamUnlockRpc, type ExamUnlockIssueResponse } from '@/lib/sl6/unlockApi';
import { UNLOCK_REASON_OPTIONS, isValidUnlockReason } from '@/lib/sl10GovernanceApi';
import {
  Activity,
  BarChart3,
  CheckCircle2,
  Clock,
  Filter,
  History,
  KeyRound,
  Monitor,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Smartphone,
  StopCircle,
  WifiOff,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { AnnouncementBanner } from '@/components/announcements/AnnouncementBanner';
import { TableActionGroup } from '@/components/admin/AdminSharedHelpers';
import { RoleShell } from '@/components/layout/RoleShell';
import { ActionMenu } from '@/components/patterns/ActionMenu';
import { ConsequenceConfirmDialog } from '@/components/patterns/ConsequenceConfirmDialog';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { useLiveAnnouncer } from '@/components/patterns/LiveAnnouncer';
import { PageHeaderWithContext } from '@/components/patterns/PageHeaderWithContext';
import { DeviceMonitoringHelp } from '@/components/patterns/DeviceMonitoringHelp';
import { ProctorScheduleHistoryPanel } from '@/components/proctor/ProctorScheduleHistoryPanel';
import { RevisionNoticeDeliveryPanel } from '@/components/proctor/RevisionNoticeDeliveryPanel';
import { RoomAdministrationPanel } from '@/components/proctor/RoomAdministrationPanel';
import { TokenProjectorDialog } from '@/components/proctor/TokenProjectorDialog';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import { AccessibleTabs } from '@/components/ui/tabs';
import { useAuth } from '@/features/auth/AuthContext';
import { useSessionFilterState } from '@/hooks/useSessionFilterState';
import { useI18n } from '@/i18n/I18nContext';
import {
  compareClassesCanonically,
  compareGroupRoomsNumerically,
  compareStudentsCanonically,
  getGradeOrderRank,
} from '@/lib/canonicalSort';
import { fetchRealtimeEventsRpc } from '@/lib/examApi';
import {
  computeNextPollDelayMs,
  evaluateProctorOutboxBatch,
  makeExamSessionChannelName,
} from '@/lib/examOutbox';
import { InsforgeApiError } from '@/lib/insforge';
import { resolveMonitoringVisualStatus } from '@/lib/monitoringStatusModel';
import { selectDefaultOfficialSession } from '@/lib/officialSessionSelection';
import {
  readScopedUiState,
  writeScopedUiState,
  type ScopedUiContextKey,
} from '@/lib/scrollPreservation';
import { getAuthoritativeServerNowMs } from '@/lib/serverClock';
import { openRealtimeStream, type RealtimeStreamStatus } from '@/lib/sl5/realtimeStream';
import { recordStaffRevisionEvents } from '@/lib/sl5/revisionNoticeDelivery';
import {
  fetchProctorAssignments,
  fetchProctorOfficialRoomData,
  fetchProctorPracticeData,
  resetParticipantAttemptRpc,
  stopParticipantAttemptRpc,
  type LivePracticeParticipantRow,
  type LiveProctorParticipantRow,
  type LiveProctorRoomSummary,
  type LiveViolationLogEntry,
  type ProctorOfficialAssignment,
  type ProctorPracticeAssignment,
} from '@/lib/proctorApi';
import { cn } from '@/lib/utils';
import { AccessDeniedPage } from '@/pages/AccessDeniedPage';
import type { ProctorParticipantStatus } from '@/types/domain';

type StatusQuickFilter = 'ALL' | 'NEED_HELP' | 'IN_PROGRESS' | 'NOT_STARTED' | 'SUBMITTED' | 'STOPPED';
type PracticeFilter = 'ALL' | 'IN_PROGRESS' | 'SUBMITTED' | 'NOT_STARTED';

const PROCTOR_CHECKLIST_ITEMS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'identity', label: 'Periksa kartu peserta & kesesuaian denah kursi ruang.' },
  { id: 'token', label: 'Siapkan token sesi 6 karakter / proyektor layar jika diperlukan.' },
  { id: 'attendance', label: 'Catat status kehadiran manual di tab Administrasi Ruang.' },
  { id: 'handover', label: 'Lengkapi catatan kejadian atau serah terima sebelum finalisasi Berita Acara.' },
];

interface UnifiedParticipantRow {
  rowKey: string;
  attempt_id: string | null;
  id_siswa: string;
  nis: string;
  nama: string;
  kelas: string;
  paketLabel: string;
  ruang_id: string;
  nama_ruang_kelompok?: string;
  nama_ruang_fisik?: string | null;
  grade_label?: string;
  mapel_label?: string;
  status: ProctorParticipantStatus;
  attempt_raw_status?: string;
  pending_reason?: string | null;
  pending_grace_until?: string | null;
  is_blocked?: boolean;
  is_stopped?: boolean;
  last_heartbeat_at?: string | null;
  violation_count: number;
  violation_tokens_used: number;
  reentry_tokens_used: number;
  started_at_wib: string | null;
  last_activity_wib: string | null;
  authorized_progress_text: string | null;
  is_completed_selesai: boolean;
  violationHistory: LiveViolationLogEntry[];
}

/**
 * Isolated 30-second countdown warning banner so periodic clock ticks never re-render
 * the parent ProctorDashboardPage, participant table, or seat map.
 */
const SessionEndingWarningBanner = React.memo(function SessionEndingWarningBanner({
  assignment,
}: {
  assignment: ProctorOfficialAssignment | null;
}) {
  const [nowServerMs, setNowServerMs] = useState<number>(() => getAuthoritativeServerNowMs());

  useEffect(() => {
    setNowServerMs(getAuthoritativeServerNowMs());
    const id = window.setInterval(() => {
      setNowServerMs(getAuthoritativeServerNowMs());
    }, 30_000);
    return () => window.clearInterval(id);
  }, []);

  if (
    !assignment ||
    assignment.session_status !== 'AKTIF' ||
    !assignment.tanggal ||
    !assignment.jam_selesai
  ) {
    return null;
  }
  const rawTime = assignment.jam_selesai.trim();
  const hms = /^\d{2}:\d{2}$/.test(rawTime) ? `${rawTime}:00` : rawTime;
  const endMs = Date.parse(`${assignment.tanggal}T${hms}+07:00`);
  if (Number.isNaN(endMs)) return null;
  const diffMs = endMs - nowServerMs;
  if (diffMs <= 0 || diffMs > 10 * 60 * 1000) return null;
  const minutesLeft = Math.max(1, Math.ceil(diffMs / 60_000));

  return (
    <Alert variant="warning" title="Waktu Sesi Hampir Berakhir">
      Sesi {assignment.nama_sesi} berakhir dalam {minutesLeft} menit ({assignment.jam_selesai} WIB).
      Ingatkan peserta untuk memeriksa kelengkapan dan mengumpulkan jawaban sebelum waktu habis.
    </Alert>
  );
});

function formatStatusLabel(status: ProctorParticipantStatus): {
  label: string;
  variant: 'neutral' | 'brand' | 'success' | 'warning' | 'danger' | 'info';
  priority: number;
} {
  switch (status) {
    case 'BLOCKED_VIOLATION':
      return { label: 'Terblokir (Butuh Buka Blokir)', variant: 'danger', priority: 0 };
    case 'NEED_REENTRY_CODE':
      return { label: 'Butuh Kode Masuk Lagi', variant: 'warning', priority: 1 };
    case 'GRACE_25S':
      return { label: 'Peringatan 25 Detik', variant: 'warning', priority: 2 };
    case 'IN_PROGRESS':
      return { label: 'Sedang Mengerjakan', variant: 'info', priority: 3 };
    case 'NOT_STARTED':
      return { label: 'Belum Mulai', variant: 'neutral', priority: 4 };
    case 'SUBMITTED':
      return { label: 'Sudah Selesai', variant: 'success', priority: 5 };
    case 'STOPPED':
      return { label: 'Dihentikan', variant: 'danger', priority: 6 };
    default:
      return { label: 'Belum Mulai', variant: 'neutral', priority: 4 };
  }
}

function toLiveUnifiedRow(p: LiveProctorParticipantRow): UnifiedParticipantRow {
  return {
    rowKey: p.participantKey,
    attempt_id: p.attempt_id,
    id_siswa: p.id_siswa,
    nis: p.nis,
    nama: p.nama,
    kelas: p.kelas,
    paketLabel: p.nama_paket !== p.paket_id ? `${p.nama_paket} (${p.mapel})` : p.mapel,
    ruang_id: p.ruang_id,
    nama_ruang_kelompok: p.nama_ruang_kelompok ?? p.ruang_id,
    nama_ruang_fisik: p.nama_ruang_fisik ?? null,
    grade_label: p.grade_label ?? (p.kelas.match(/^(XII|XI|X)\b/i)?.[1]?.toUpperCase() || '-'),
    mapel_label: p.mapel,
    status: p.status,
    attempt_raw_status: p.attempt_raw_status,
    pending_reason: p.pending_reason,
    pending_grace_until: p.pending_grace_until,
    is_blocked: p.is_blocked,
    is_stopped: p.is_stopped,
    last_heartbeat_at: p.last_heartbeat_at,
    violation_count: p.violation_count,
    violation_tokens_used: p.violation_tokens_used,
    reentry_tokens_used: p.reentry_tokens_used,
    started_at_wib: p.started_at_wib,
    last_activity_wib: p.last_activity_wib,
    authorized_progress_text: p.authorized_progress_text,
    is_completed_selesai: p.is_completed_selesai,
    violationHistory: p.violationHistory,
  };
}

export interface ProctorDashboardPageProps {
  section?: 'monitoring' | 'tokens';
}

export const ProctorDashboardPage: React.FC<ProctorDashboardPageProps> = ({
  section = 'monitoring',
}) => {
  const { session, logout } = useAuth();
  const { t } = useI18n();
  const { announcePolite } = useLiveAnnouncer();
  const navigate = useNavigate();

  const isLive = Boolean(session?.mode === 'INSFORGE_LIVE' && session?.accessToken);

  const [filters, updateFilters] = useSessionFilterState(
    'proctor-dashboard',
    {
      mode: 'OFFICIAL',
      statusFilter: section === 'tokens' ? 'NEED_HELP' : 'ALL',
      practiceStatusFilter: 'ALL',
      groupFilter: 'ALL',
      gradeFilter: 'ALL',
      rombelFilter: 'ALL',
      mapelFilter: 'ALL',
      searchText: '',
    },
    {
      mode: (v) => v === 'OFFICIAL' || v === 'PRACTICE',
      statusFilter: (v) =>
        v === 'ALL' ||
        v === 'NEED_HELP' ||
        v === 'IN_PROGRESS' ||
        v === 'NOT_STARTED' ||
        v === 'SUBMITTED' ||
        v === 'STOPPED',
      practiceStatusFilter: (v) => v === 'ALL' || v === 'IN_PROGRESS' || v === 'SUBMITTED',
    }
  );
  const mode = filters.mode as 'OFFICIAL' | 'PRACTICE';
  const statusFilter = filters.statusFilter as StatusQuickFilter;
  const practiceStatusFilter = filters.practiceStatusFilter as PracticeFilter;
  const groupFilter = filters.groupFilter;
  const gradeFilter = filters.gradeFilter;
  const rombelFilter = filters.rombelFilter;
  const mapelFilter = filters.mapelFilter;
  const searchText = filters.searchText;
  const setMode = useCallback((v: 'OFFICIAL' | 'PRACTICE') => updateFilters({ mode: v }), [updateFilters]);
  const setStatusFilter = useCallback(
    (v: StatusQuickFilter) => updateFilters({ statusFilter: v }),
    [updateFilters]
  );
  const setPracticeStatusFilter = useCallback(
    (v: PracticeFilter) => updateFilters({ practiceStatusFilter: v }),
    [updateFilters]
  );
  const setGroupFilter = useCallback((v: string) => updateFilters({ groupFilter: v }), [updateFilters]);
  const setGradeFilter = useCallback((v: string) => updateFilters({ gradeFilter: v }), [updateFilters]);
  const setRombelFilter = useCallback((v: string) => updateFilters({ rombelFilter: v }), [updateFilters]);
  const setMapelFilter = useCallback((v: string) => updateFilters({ mapelFilter: v }), [updateFilters]);
  const setSearchText = useCallback((v: string) => updateFilters({ searchText: v }), [updateFilters]);
  useEffect(() => {
    if (section === 'tokens') {
      updateFilters({ statusFilter: 'NEED_HELP' });
    }
  }, [section, updateFilters]);
  const [roomSearch, setRoomSearch] = useState('');
  const [roomProgressOpen, setRoomProgressOpen] = useState(false);
  const [tokenProjectorOpen, setTokenProjectorOpen] = useState(false);
  const [proctorTab, setProctorTab] = useState<'monitoring' | 'room_admin' | 'schedule'>('monitoring');
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [seatCols, setSeatCols] = useState<number>(6);
  const [seatAnimationsEnabled, setSeatAnimationsEnabled] = useState<boolean>(true);
  const [sseStreamStatus, setSseStreamStatus] = useState<RealtimeStreamStatus>('CONNECTING');

  // Live InsForge state
  const [loadingAssignments, setLoadingAssignments] = useState(false);
  const [loadingRoomData, setLoadingRoomData] = useState(false);
  const [loadError, setLoadError] = useState<{ title: string; recovery: string } | null>(null);
  const [actionError, setActionError] = useState<{ title: string; recovery: string } | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const [officialAssignments, setOfficialAssignments] = useState<ProctorOfficialAssignment[]>([]);
  const [practiceAssignments, setPracticeAssignments] = useState<ProctorPracticeAssignment[]>([]);
  const [selectedSesiId, setSelectedSesiId] = useState<string>('');
  const selectedSesiIdRef = useRef<string>('');
  useEffect(() => {
    selectedSesiIdRef.current = selectedSesiId;
  }, [selectedSesiId]);
  const [selectedLiveRoom, setSelectedLiveRoom] = useState<string>('');
  const [selectedPracticeAssignmentId, setSelectedPracticeAssignmentId] = useState<string>('');
  const [checklistState, setChecklistState] = useState<Record<string, boolean>>({});
  const proctorChecklistScope = session?.userId && selectedSesiId && selectedLiveRoom
    ? `mas-v4-pgw-checklist-v1:${session.userId}:${selectedSesiId}:${selectedLiveRoom}`
    : '';
  useEffect(() => {
    if (!proctorChecklistScope || typeof window === 'undefined') {
      setChecklistState({});
      return;
    }
    try {
      const raw = window.localStorage?.getItem(proctorChecklistScope);
      setChecklistState(raw ? (JSON.parse(raw) as Record<string, boolean>) : {});
    } catch {
      setChecklistState({});
    }
  }, [proctorChecklistScope]);
  const toggleChecklistItem = (itemId: string) => {
    setChecklistState((prev) => {
      const next = { ...prev, [itemId]: !prev[itemId] };
      if (proctorChecklistScope && typeof window !== 'undefined') {
        try {
          window.localStorage?.setItem(proctorChecklistScope, JSON.stringify(next));
        } catch {
          // ignore storage quota errors
        }
      }
      return next;
    });
  };
  const checkedChecklistCount = PROCTOR_CHECKLIST_ITEMS.filter((item) => Boolean(checklistState[item.id])).length;

  const [liveParticipants, setLiveParticipants] = useState<LiveProctorParticipantRow[]>([]);
  const [liveRoomSummaries, setLiveRoomSummaries] = useState<LiveProctorRoomSummary[]>([]);
  const [livePracticeRows, setLivePracticeRows] = useState<LivePracticeParticipantRow[]>([]);
  const [lastSyncedWib, setLastSyncedWib] = useState<string | null>(null);
  const [outboxStaleWarning, setOutboxStaleWarning] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true
  );

  // Control dialogs & in-flight guards
  const [busyAttemptId, setBusyAttemptId] = useState<string | null>(null);
  const actionInFlightRef = useRef<Set<string>>(new Set());
  const outboxCursorRef = useRef<number>(0);
  const outboxBarRef = useRef<HTMLDivElement | null>(null);
  const seenOutboxIdsRef = useRef<Set<number>>(new Set());
  const pollFailuresRef = useRef<number>(0);
  const lastRoomReconcileMsRef = useRef<number>(0);
  const lastWakeReconcileMsRef = useRef<number>(0);
  const roomSnapshotInFlightRef = useRef<boolean>(false);

  const updateOutboxTelemetryDom = useCallback((cursorId: number, lastRttMs: number | null) => {
    const el = outboxBarRef.current;
    if (!el) return;
    el.setAttribute('data-proctor-outbox-cursor', String(cursorId));
    el.setAttribute('data-proctor-outbox-rtt-ms', lastRttMs !== null ? String(lastRttMs) : '');
  }, []);

  const [historyTarget, setHistoryTarget] = useState<{
    nama: string;
    subtitle: string;
    items: LiveViolationLogEntry[];
    emptyText: string;
  } | null>(null);
  const [issuedModal, setIssuedModal] = useState<{
    participantName: string;
    attemptId: string;
    kind: 'REENTRY' | 'VIOLATION';
    violationNumber?: number;
    issued: ExamUnlockIssueResponse;
    issuedClientMs: number;
  } | null>(null);
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [unlockReasonCode, setUnlockReasonCode] = useState<string>('PROCTOR_INSPECTION_CLEARED');
  const [unlockReasonNote, setUnlockReasonNote] = useState('');
  const [governanceTarget, setGovernanceTarget] = useState<{
    attemptId: string;
    idSiswa: string;
    studentName: string;
    ruangId: string;
  } | null>(null);
  const [recoveryTarget, setRecoveryTarget] = useState<{ attemptId: string; nama: string } | null>(null);
  const [resetTarget, setResetTarget] = useState<UnifiedParticipantRow | null>(null);
  const [stopTarget, setStopTarget] = useState<UnifiedParticipantRow | null>(null);

  const sesiFilterId = useId();
  const ruangFilterId = useId();
  const practiceSelectId = useId();
  const searchInputId = useId();
  const statusSelectId = useId();
  const roomSearchId = useId();

  useEffect(() => {
    document.title = `${t.proctor.title} | ${t.appName}`;
  }, [t.appName, t.proctor.title]);

  const handleAuthFailure = useCallback(
    (msg: string) => {
      logout(msg);
      navigate('/login', { replace: true });
    },
    [logout, navigate]
  );

  // Deduplicated authorized sessions & rooms
  const authorizedSessions = useMemo(() => {
    const map = new Map<
      string,
      {
        sesi_id: string;
        nama_sesi: string;
        jam_mulai: string | null;
        session_status: ProctorOfficialAssignment['session_status'];
      }
    >();
    for (const a of officialAssignments) {
      if (!map.has(a.sesi_id)) {
        map.set(a.sesi_id, {
          sesi_id: a.sesi_id,
          nama_sesi: a.nama_sesi,
          jam_mulai: a.jam_mulai,
          session_status: a.session_status,
        });
      }
    }
    return Array.from(map.values());
  }, [officialAssignments]);

  const authorizedRoomsInSession = useMemo(() => {
    const inSession = officialAssignments.filter((a) => a.sesi_id === selectedSesiId);
    const seen = new Set<string>();
    return inSession.filter((a) => {
      const dedupeKey = a.physical_room_id || a.ruang_id;
      if (seen.has(dedupeKey)) return false;
      seen.add(dedupeKey);
      return true;
    });
  }, [officialAssignments, selectedSesiId]);

  const activeOfficialAssignment = useMemo(
    () =>
      officialAssignments.find(
        (a) =>
          a.sesi_id === selectedSesiId &&
          (a.ruang_id === selectedLiveRoom ||
            Boolean(a.companion_ruang_ids?.includes(selectedLiveRoom)))
      ) ?? null,
    [officialAssignments, selectedLiveRoom, selectedSesiId]
  );

  const activePracticeAssignment = useMemo(
    () =>
      practiceAssignments.find((a) => a.id_penugasan === selectedPracticeAssignmentId) ??
      practiceAssignments[0] ??
      null,
    [practiceAssignments, selectedPracticeAssignmentId]
  );

  const loadAssignments = useCallback(async () => {
    if (!isLive || !session?.accessToken) return;
    setLoadingAssignments(true);
    setLoadError(null);
    try {
      const data = await fetchProctorAssignments(session.accessToken);
      setOfficialAssignments(data.officialAssignments);
      setPracticeAssignments(data.practiceAssignments);

      if (data.officialAssignments.length > 0) {
        const preferred =
          selectDefaultOfficialSession(data.officialAssignments) ??
          data.officialAssignments[0];
        const targetSesiId =
          selectedSesiIdRef.current &&
          data.officialAssignments.some((a) => a.sesi_id === selectedSesiIdRef.current)
            ? selectedSesiIdRef.current
            : preferred.sesi_id;
        setSelectedSesiId(targetSesiId);
        setSelectedLiveRoom((prev) =>
          prev &&
          data.officialAssignments.some(
            (a) =>
              a.sesi_id === targetSesiId &&
              (a.ruang_id === prev || Boolean(a.companion_ruang_ids?.includes(prev)))
          )
            ? prev
            : data.officialAssignments.find((a) => a.sesi_id === targetSesiId)?.ruang_id ??
              preferred.ruang_id
        );
      } else if (data.practiceAssignments.length > 0) {
        setMode('PRACTICE');
      }

      if (data.practiceAssignments.length > 0) {
        setSelectedPracticeAssignmentId((prev) =>
          prev && data.practiceAssignments.some((p) => p.id_penugasan === prev)
            ? prev
            : data.practiceAssignments[0].id_penugasan
        );
      }
    } catch (err) {
      if (err instanceof InsforgeApiError) {
        if (err.isAuthExpired) {
          handleAuthFailure(err.userMessage);
          return;
        }
        setLoadError({ title: err.userMessage, recovery: err.recoveryHint });
      } else {
        setLoadError({
          title: 'Gagal memuat daftar penugasan pengawas.',
          recovery: 'Periksa koneksi jaringan lalu tekan Muat Ulang.',
        });
      }
    } finally {
      setLoadingAssignments(false);
    }
  }, [handleAuthFailure, isLive, session?.accessToken, setMode]);

  const loadOfficialRoomSnapshot = useCallback(
    async (sesiId: string, ruangId: string, showSpinner = false) => {
      if (!isLive || !session?.accessToken || !sesiId || !ruangId) return;
      if (roomSnapshotInFlightRef.current && !showSpinner) return;
      roomSnapshotInFlightRef.current = true;
      if (showSpinner) setLoadingRoomData(true);
      try {
        const res = await fetchProctorOfficialRoomData(session.accessToken, {
          sesiId,
          ruangId,
          officialAssignments,
        });
        setLiveParticipants(res.participants);
        setLiveRoomSummaries(res.roomSummaries);
        setLastSyncedWib(res.fetchedAtWib);
        setOutboxStaleWarning(null);
        setLoadError(null);
        lastRoomReconcileMsRef.current = Date.now();
      } catch (err) {
        if (err instanceof InsforgeApiError) {
          if (err.isAuthExpired) {
            handleAuthFailure(err.userMessage);
            return;
          }
          setOutboxStaleWarning(`${err.userMessage} (${err.recoveryHint})`);
        } else {
          setOutboxStaleWarning(
            'Sinkronisasi data ruang tertunda karena jaringan. Tekan Muat Ulang untuk mencoba lagi.'
          );
        }
      } finally {
        roomSnapshotInFlightRef.current = false;
        if (showSpinner) setLoadingRoomData(false);
      }
    },
    [handleAuthFailure, isLive, officialAssignments, session?.accessToken]
  );

  const loadPracticeSnapshot = useCallback(
    async (assignment: ProctorPracticeAssignment | null, showSpinner = false) => {
      if (!isLive || !session?.accessToken || !assignment) return;
      if (showSpinner) setLoadingRoomData(true);
      try {
        const res = await fetchProctorPracticeData(session.accessToken, assignment);
        setLivePracticeRows(res.participants);
        setLastSyncedWib(res.fetchedAtWib);
        setOutboxStaleWarning(null);
        setLoadError(null);
      } catch (err) {
        if (err instanceof InsforgeApiError) {
          if (err.isAuthExpired) {
            handleAuthFailure(err.userMessage);
            return;
          }
          setOutboxStaleWarning(`${err.userMessage} (${err.recoveryHint})`);
        } else {
          setOutboxStaleWarning('Gagal memuat daftar peserta Latihan Mandiri.');
        }
      } finally {
        if (showSpinner) setLoadingRoomData(false);
      }
    },
    [handleAuthFailure, isLive, session?.accessToken]
  );

  useEffect(() => {
    if (isLive) {
      void loadAssignments();
    }
  }, [isLive, loadAssignments]);

  // Network listeners for live status recovery
  useEffect(() => {
    if (!isLive) return;
    const onOnline = () => {
      setIsOnline(true);
      if (mode === 'OFFICIAL' && selectedSesiId && selectedLiveRoom) {
        void loadOfficialRoomSnapshot(selectedSesiId, selectedLiveRoom, false);
      } else if (mode === 'PRACTICE' && activePracticeAssignment) {
        void loadPracticeSnapshot(activePracticeAssignment, false);
      }
    };
    const onOffline = () => {
      setIsOnline(false);
      setOutboxStaleWarning(
        'Koneksi internet terputus. Data pemantauan terakhir tetap ditampilkan sampai tersambung kembali.'
      );
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [
    activePracticeAssignment,
    isLive,
    loadOfficialRoomSnapshot,
    loadPracticeSnapshot,
    mode,
    selectedLiveRoom,
    selectedSesiId,
  ]);

  // Ensure selectedLiveRoom belongs to selectedSesiId when session changes
  useEffect(() => {
    if (!isLive || !selectedSesiId) return;
    const valid = authorizedRoomsInSession.some((r) => r.ruang_id === selectedLiveRoom);
    if (!valid && authorizedRoomsInSession.length > 0) {
      setSelectedLiveRoom(authorizedRoomsInSession[0].ruang_id);
    }
  }, [authorizedRoomsInSession, isLive, selectedLiveRoom, selectedSesiId]);

  // Reset outbox cursor & load snapshot when room/session or practice assignment changes
  useEffect(() => {
    if (!isLive) return;
    if (mode === 'OFFICIAL' && selectedSesiId && selectedLiveRoom) {
      outboxCursorRef.current = 0;
      seenOutboxIdsRef.current.clear();
      pollFailuresRef.current = 0;
      updateOutboxTelemetryDom(0, null);
      void loadOfficialRoomSnapshot(selectedSesiId, selectedLiveRoom, true);
    } else if (mode === 'PRACTICE' && activePracticeAssignment) {
      void loadPracticeSnapshot(activePracticeAssignment, true);
    }
  }, [
    activePracticeAssignment,
    isLive,
    loadOfficialRoomSnapshot,
    loadPracticeSnapshot,
    mode,
    selectedLiveRoom,
    selectedSesiId,
    updateOutboxTelemetryDom,
  ]);

  // RC11 Unified Realtime (SSE primary + bounded adaptive fallback polling + anti-storm wake cooldown)
  useEffect(() => {
    if (
      !isLive ||
      !session?.accessToken ||
      mode !== 'OFFICIAL' ||
      !selectedSesiId ||
      !selectedLiveRoom ||
      !activeOfficialAssignment ||
      activeOfficialAssignment.session_status !== 'AKTIF'
    ) {
      setSseStreamStatus('CLOSED');
      return;
    }

    let cancelled = false;
    let pollTimeoutId: number | null = null;
    let sseCoalesceTimeoutId: number | null = null;
    let wakeJitterTimeoutId: number | null = null;
    let currentSseStatus: RealtimeStreamStatus = 'CONNECTING';
    const pollChannels = Array.from(
      new Set(
        activeOfficialAssignment.companion_ruang_ids &&
          activeOfficialAssignment.companion_ruang_ids.length > 0
          ? activeOfficialAssignment.companion_ruang_ids
          : [selectedLiveRoom]
      )
    );
    const primaryChannel = pollChannels[0]!;
    const channelName = makeExamSessionChannelName(selectedSesiId, primaryChannel);

    const scheduleCoalescedRefresh = () => {
      if (cancelled || sseCoalesceTimeoutId !== null) return;
      sseCoalesceTimeoutId = window.setTimeout(() => {
        sseCoalesceTimeoutId = null;
        if (!cancelled) {
          void loadOfficialRoomSnapshot(selectedSesiId, selectedLiveRoom, false);
        }
      }, 250);
    };

    const streamHandle = openRealtimeStream({
      channel: channelName,
      getAccessToken: () => session.accessToken ?? null,
      onStatus: (nextStatus) => {
        if (cancelled) return;
        currentSseStatus = nextStatus;
        setSseStreamStatus(nextStatus);
        if (nextStatus === 'OPEN') {
          pollFailuresRef.current = 0;
          setOutboxStaleWarning(null);
        }
      },
      onEvent: (evt) => {
        if (cancelled) return;
        if (evt.id && /^\d+$/.test(evt.id)) {
          const idNum = Number(evt.id);
          if (idNum > outboxCursorRef.current) {
            outboxCursorRef.current = idNum;
            updateOutboxTelemetryDom(idNum, null);
          }
        }
        if (evt.event === 'connected') return;
        if (evt.event === 'question_revised_staff' && evt.data && typeof evt.data === 'object') {
          recordStaffRevisionEvents([
            {
              event_name: evt.event,
              payload: evt.data as Record<string, unknown>,
              created_at: new Date().toISOString(),
            },
          ]);
        }
        scheduleCoalescedRefresh();
      },
    });

    const runOutboxTick = async (forceReconcile = false) => {
      if (cancelled || !session?.accessToken) return;
      try {
        const res = await fetchRealtimeEventsRpc(session.accessToken, {
          channelName,
          afterId: outboxCursorRef.current,
          limit: 50,
        });
        if (cancelled) return;
        // F30: remember revision ids from `question_revised_staff` for the read-only delivery status panel.
        recordStaffRevisionEvents(res.events);

        pollFailuresRef.current = 0;
        const evalRes = evaluateProctorOutboxBatch({
          events: res.events ?? [],
          expectedChannel: channelName,
          expectedSesiId: selectedSesiId,
          expectedRuangId: primaryChannel,
          currentCursorId: outboxCursorRef.current,
          seenEventIds: seenOutboxIdsRef.current,
        });

        if (evalRes.nextCursorId > outboxCursorRef.current) {
          outboxCursorRef.current = evalRes.nextCursorId;
        }
        updateOutboxTelemetryDom(
          outboxCursorRef.current,
          typeof res.measuredLatencyMs === 'number' ? res.measuredLatencyMs : null
        );
        setOutboxStaleWarning(null);

        const elapsedSinceRefresh = Date.now() - lastRoomReconcileMsRef.current;
        if (
          forceReconcile ||
          evalRes.needsAuthoritativeRefresh ||
          elapsedSinceRefresh >= 45_000
        ) {
          await loadOfficialRoomSnapshot(selectedSesiId, selectedLiveRoom, false);
        }
      } catch (err) {
        if (err instanceof InsforgeApiError && err.isAuthExpired) {
          handleAuthFailure(err.userMessage);
          return;
        }
        pollFailuresRef.current += 1;
        setOutboxStaleWarning(
          'Pembaruan otomatis melambat karena gangguan jaringan. Anda masih dapat menekan Muat Ulang.'
        );
        if (forceReconcile) {
          await loadOfficialRoomSnapshot(selectedSesiId, selectedLiveRoom, false);
        }
      }

      if (!cancelled) {
        const isHidden = typeof document !== 'undefined' ? document.hidden : false;
        const sseHealthy = currentSseStatus === 'OPEN';
        const nextDelayMs = computeNextPollDelayMs({
          consecutiveFailures: pollFailuresRef.current,
          isHidden,
          config: sseHealthy
            ? { baseIntervalMs: 45_000, hiddenIntervalMs: 60_000, maxBackoffMs: 60_000 }
            : { baseIntervalMs: 9_000, hiddenIntervalMs: 25_000, maxBackoffMs: 45_000 },
        });
        pollTimeoutId = window.setTimeout(() => {
          void runOutboxTick(false);
        }, nextDelayMs);
      }
    };

    const initialDelay = computeNextPollDelayMs({
      consecutiveFailures: 0,
      isHidden: typeof document !== 'undefined' ? document.hidden : false,
      config: { baseIntervalMs: 9_000, hiddenIntervalMs: 25_000, maxBackoffMs: 45_000 },
    });
    pollTimeoutId = window.setTimeout(() => {
      void runOutboxTick(false);
    }, initialDelay);

    // Anti-storm wake/focus reconcile: 8s cooldown + small jitter
    const onWakeReconcile = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const now = Date.now();
      if (now - lastWakeReconcileMsRef.current < 8_000) return;
      lastWakeReconcileMsRef.current = now;
      streamHandle.nudge();
      if (wakeJitterTimeoutId !== null) window.clearTimeout(wakeJitterTimeoutId);
      const jitterMs = Math.floor(Math.random() * 600);
      wakeJitterTimeoutId = window.setTimeout(() => {
        wakeJitterTimeoutId = null;
        if (cancelled) return;
        if (pollTimeoutId !== null) window.clearTimeout(pollTimeoutId);
        void runOutboxTick(true);
      }, jitterMs);
    };

    document.addEventListener('visibilitychange', onWakeReconcile);
    window.addEventListener('focus', onWakeReconcile);

    return () => {
      cancelled = true;
      streamHandle.close();
      if (pollTimeoutId !== null) window.clearTimeout(pollTimeoutId);
      if (sseCoalesceTimeoutId !== null) window.clearTimeout(sseCoalesceTimeoutId);
      if (wakeJitterTimeoutId !== null) window.clearTimeout(wakeJitterTimeoutId);
      document.removeEventListener('visibilitychange', onWakeReconcile);
      window.removeEventListener('focus', onWakeReconcile);
    };
  }, [
    activeOfficialAssignment,
    handleAuthFailure,
    isLive,
    loadOfficialRoomSnapshot,
    mode,
    selectedLiveRoom,
    selectedSesiId,
    session?.accessToken,
    updateOutboxTelemetryDom,
  ]);

  const activeRoomId = selectedLiveRoom;

  const currentRoomParticipants: UnifiedParticipantRow[] = useMemo(
    () => liveParticipants.map(toLiveUnifiedRow),
    [liveParticipants]
  );
  // SL6 F02 + RC11: seat order = official canonical order with stable 1-based physical seat numbers (never renumbered).
  const [roomView, setRoomView] = useState<'LIST' | 'SEATS'>('LIST');

  // RC11 Scoped UI & scroll preservation (cleared on logout/role-switch/401/403)
  const uiScopeCtx: ScopedUiContextKey = useMemo(
    () => ({
      userId: session?.userId ?? null,
      role: session?.role ?? null,
      routeKey: section === 'tokens' ? 'proctor-tokens' : 'proctor-dashboard',
      sessionId: selectedSesiId || null,
      roomId: selectedLiveRoom || null,
    }),
    [section, selectedLiveRoom, selectedSesiId, session?.role, session?.userId]
  );

  useEffect(() => {
    const saved = readScopedUiState(uiScopeCtx);
    if (!saved) return;
    if (saved.viewMode === 'list') setRoomView('LIST');
    else if (saved.viewMode === 'seat') setRoomView('SEATS');
    if (typeof saved.seatCols === 'number') setSeatCols(saved.seatCols);
    if (typeof saved.animationsEnabled === 'boolean') setSeatAnimationsEnabled(saved.animationsEnabled);
    if (typeof saved.scrollY === 'number' && saved.scrollY > 0 && typeof window !== 'undefined') {
      window.requestAnimationFrame(() => {
        window.scrollTo({ top: saved.scrollY!, behavior: 'auto' });
      });
    }
  }, [uiScopeCtx]);

  useEffect(() => {
    writeScopedUiState(uiScopeCtx, {
      viewMode: roomView === 'SEATS' ? 'seat' : 'list',
      seatCols,
      animationsEnabled: seatAnimationsEnabled,
    });
  }, [roomView, seatAnimationsEnabled, seatCols, uiScopeCtx]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let rafId: number | null = null;
    const onScroll = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        writeScopedUiState(uiScopeCtx, { scrollY: window.scrollY });
      });
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [uiScopeCtx]);

  const seatCells: SeatCell[] = useMemo(() => {
    const nowMs = getAuthoritativeServerNowMs();
    return [...currentRoomParticipants]
      .sort((a, b) =>
        compareStudentsCanonically(
          { kelas: a.kelas, nama: a.nama, nis: a.nis },
          { kelas: b.kelas, nama: b.nama, nis: b.nis }
        )
      )
      .map((p, idx) => {
        const meta = formatStatusLabel(p.status);
        const resolved = resolveMonitoringVisualStatus({
          status: p.status,
          attemptStatus: p.attempt_raw_status,
          isBlocked: p.is_blocked,
          isStopped: p.is_stopped,
          pendingReason: p.pending_reason,
          pendingGraceUntil: p.pending_grace_until,
          violationCount: p.violation_count,
          lastHeartbeatAt: p.last_heartbeat_at,
          serverNowMs: nowMs,
          clientDataStale: Boolean(outboxStaleWarning || !isOnline),
        });
        return {
          key: p.rowKey,
          seatNumber: idx + 1,
          nama: p.nama,
          kelas: p.kelas,
          groupLabel: p.nama_ruang_kelompok ?? p.ruang_id,
          statusLabel: meta.label,
          tone: meta.variant,
          resolved,
          violationCount: p.violation_count,
        };
      });
  }, [currentRoomParticipants, isOnline, outboxStaleWarning]);

  const needsAttentionCount = useMemo(
    () =>
      currentRoomParticipants.filter(
        (p) =>
          p.status === 'NEED_REENTRY_CODE' ||
          p.status === 'BLOCKED_VIOLATION' ||
          p.status === 'GRACE_25S'
      ).length,
    [currentRoomParticipants]
  );

  const activeCount = useMemo(
    () => currentRoomParticipants.filter((p) => p.status === 'IN_PROGRESS').length,
    [currentRoomParticipants]
  );

  const notStartedCount = useMemo(
    () => currentRoomParticipants.filter((p) => p.status === 'NOT_STARTED').length,
    [currentRoomParticipants]
  );

  const stoppedCount = useMemo(
    () => currentRoomParticipants.filter((p) => p.status === 'STOPPED').length,
    [currentRoomParticipants]
  );

  const doneCount = useMemo(
    () =>
      currentRoomParticipants.filter(
        (p) => p.status === 'SUBMITTED' || p.status === 'STOPPED'
      ).length,
    [currentRoomParticipants]
  );

  const completionPct =
    currentRoomParticipants.length > 0
      ? Math.round((doneCount / currentRoomParticipants.length) * 100)
      : 0;

  const availableGroupFilters = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of currentRoomParticipants) {
      map.set(p.ruang_id, p.nama_ruang_kelompok || p.ruang_id);
    }
    return Array.from(map.entries()).sort((a, b) =>
      compareGroupRoomsNumerically(
        { ruang_id: a[0], nama_ruang: a[1] },
        { ruang_id: b[0], nama_ruang: b[1] }
      )
    );
  }, [currentRoomParticipants]);

  const availableGradeFilters = useMemo(
    () =>
      Array.from(new Set(currentRoomParticipants.map((p) => p.grade_label).filter(Boolean) as string[])).sort(
        (a, b) => getGradeOrderRank(a) - getGradeOrderRank(b) || a.localeCompare(b, 'id')
      ),
    [currentRoomParticipants]
  );

  const availableRombelFilters = useMemo(
    () =>
      Array.from(
        new Set(
          currentRoomParticipants
            .filter((p) => gradeFilter === 'ALL' || p.grade_label === gradeFilter)
            .map((p) => p.kelas)
            .filter(Boolean)
        )
      ).sort(compareClassesCanonically),
    [currentRoomParticipants, gradeFilter]
  );

  const availableMapelFilters = useMemo(
    () =>
      Array.from(new Set(currentRoomParticipants.map((p) => p.mapel_label).filter(Boolean) as string[])).sort(
        (a, b) => a.localeCompare(b, 'id')
      ),
    [currentRoomParticipants]
  );

  const sortedAndFilteredOfficial = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    const matched = currentRoomParticipants.filter((p) => {
      if (groupFilter !== 'ALL' && p.ruang_id !== groupFilter) return false;
      if (gradeFilter !== 'ALL' && p.grade_label !== gradeFilter) return false;
      if (rombelFilter !== 'ALL' && p.kelas !== rombelFilter) return false;
      if (mapelFilter !== 'ALL' && p.mapel_label !== mapelFilter) return false;
      if (
        statusFilter === 'NEED_HELP' &&
        p.status !== 'NEED_REENTRY_CODE' &&
        p.status !== 'BLOCKED_VIOLATION' &&
        p.status !== 'GRACE_25S'
      ) {
        return false;
      }
      if (statusFilter === 'IN_PROGRESS' && p.status !== 'IN_PROGRESS') return false;
      if (statusFilter === 'NOT_STARTED' && p.status !== 'NOT_STARTED') return false;
      if (statusFilter === 'STOPPED' && p.status !== 'STOPPED') return false;
      if (
        statusFilter === 'SUBMITTED' &&
        p.status !== 'SUBMITTED' &&
        p.status !== 'STOPPED'
      ) {
        return false;
      }
      if (!q) return true;
      return (
        p.nama.toLowerCase().includes(q) ||
        p.nis.toLowerCase().includes(q) ||
        p.kelas.toLowerCase().includes(q) ||
        p.paketLabel.toLowerCase().includes(q)
      );
    });

    return [...matched].sort(
      (a, b) =>
        formatStatusLabel(a.status).priority - formatStatusLabel(b.status).priority ||
        (b.violation_count ?? 0) - (a.violation_count ?? 0) ||
        compareStudentsCanonically(a, b)
    );
  }, [
    currentRoomParticipants,
    groupFilter,
    gradeFilter,
    rombelFilter,
    mapelFilter,
    searchText,
    statusFilter,
  ]);

  const filteredPracticeRows = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return livePracticeRows.filter((p) => {
      if (practiceStatusFilter !== 'ALL' && p.status !== practiceStatusFilter) return false;
      if (!q) return true;
      return (
        p.nama.toLowerCase().includes(q) ||
        p.nis.toLowerCase().includes(q) ||
        p.kelas.toLowerCase().includes(q) ||
        p.nama_paket.toLowerCase().includes(q)
      );
    });
  }, [livePracticeRows, practiceStatusFilter, searchText]);

  const modalRoomSummaries: LiveProctorRoomSummary[] = useMemo(() => {
    const q = roomSearch.trim().toLowerCase();
    return liveRoomSummaries.filter(
      (r) => !q || r.nama_ruang.toLowerCase().includes(q) || r.ruang_id.toLowerCase().includes(q)
    );
  }, [liveRoomSummaries, roomSearch]);

  // Guard unauthenticated or unauthorized access AFTER hooks
  if (!session) return null;
  if (!isLive || (session.role !== 'PENGAWAS' && session.role !== 'ADMIN')) {
    return <AccessDeniedPage />;
  }

  const runLiveAttemptAction = async (
    attemptId: string,
    fn: () => Promise<void>
  ): Promise<void> => {
    if (actionInFlightRef.current.has(attemptId)) return;
    actionInFlightRef.current.add(attemptId);
    setBusyAttemptId(attemptId);
    setActionError(null);
    setActionNotice(null);
    try {
      await fn();
    } catch (err) {
      if (err instanceof InsforgeApiError) {
        if (err.isAuthExpired) {
          handleAuthFailure(err.userMessage);
          return;
        }
        setActionError({ title: err.userMessage, recovery: err.recoveryHint });
      } else {
        setActionError({
          title: 'Permintaan kontrol ujian gagal dijalankan.',
          recovery: 'Periksa koneksi Anda lalu muat ulang daftar peserta.',
        });
      }
    } finally {
      actionInFlightRef.current.delete(attemptId);
      setBusyAttemptId((cur) => (cur === attemptId ? null : cur));
    }
  };

  const handleIssueToken = async (p: UnifiedParticipantRow, kind: 'REENTRY' | 'VIOLATION') => {
    if (!session.accessToken || !p.attempt_id) return;
    if (!isValidUnlockReason(unlockReasonCode, unlockReasonNote)) {
      setActionError({
        title: 'Alasan buka kunci belum lengkap.',
        recovery: 'Pilih alasan terstruktur (dan isi keterangan min. 5 karakter untuk Alasan Terverifikasi Lainnya).',
      });
      return;
    }
    await runLiveAttemptAction(p.attempt_id, async () => {
      // One single-use authorization: 6-digit code + QR (server step 31); 90 s keeps a photographed QR short-lived.
      const res = await issueExamUnlockRpc(session.accessToken!, {
        attemptId: p.attempt_id!,
        purpose: kind,
        reasonCode: unlockReasonCode,
        reasonNote: unlockReasonNote,
      });
      setIssuedModal({
        participantName: p.nama,
        attemptId: p.attempt_id!,
        kind,
        violationNumber: kind === 'VIOLATION' ? Math.min(3, res.violation_tokens_used + 1) : undefined,
        issued: res,
        issuedClientMs: Date.now(),
      });
      announcePolite(`Kode dan QR ${kind === 'REENTRY' ? 'Masuk Lagi' : 'Buka Blokir'} diterbitkan untuk ${p.nama}.`);
      await loadOfficialRoomSnapshot(selectedSesiId, selectedLiveRoom, false);
    });
  };

  const handleReissueUnlock = async () => {
    const cur = issuedModal;
    if (!cur || !session.accessToken) return;
    if (!isValidUnlockReason(unlockReasonCode, unlockReasonNote)) {
      setActionError({
        title: 'Alasan buka kunci belum lengkap.',
        recovery: 'Pilih alasan terstruktur (dan isi keterangan min. 5 karakter untuk Alasan Terverifikasi Lainnya).',
      });
      return;
    }
    setUnlockBusy(true);
    try {
      await runWithStaffConfirmation(
        {
          kind: 'TOKEN',
          action: 'Terbitkan ulang kode dan QR buka kunci',
          target: cur.participantName,
          consequences: ['Kode dan QR sebelumnya langsung tidak berlaku.'],
        },
        async () => {
          const res = await issueExamUnlockRpc(session.accessToken!, {
            attemptId: cur.attemptId,
            purpose: cur.kind,
            reasonCode: unlockReasonCode,
            reasonNote: unlockReasonNote,
          });
          setIssuedModal({ ...cur, issued: res, issuedClientMs: Date.now() });
          announcePolite(`Kode dan QR baru diterbitkan untuk ${cur.participantName}.`);
        }
      );
    } catch (err) {
      setActionError({
        title: err instanceof InsforgeApiError ? err.userMessage : 'Kode baru gagal diterbitkan.',
        recovery: err instanceof InsforgeApiError ? err.recoveryHint : 'Periksa koneksi lalu coba lagi.',
      });
    } finally {
      setUnlockBusy(false);
    }
  };

  const handleCancelUnlock = async () => {
    const cur = issuedModal;
    if (!cur || !session.accessToken) return;
    setUnlockBusy(true);
    try {
      const outcome = await runWithStaffConfirmation(
        {
          kind: 'TOKEN',
          action: 'Batalkan kode dan QR buka kunci',
          target: cur.participantName,
          consequences: ['Kode dan QR ini tidak dapat dipakai lagi. Peserta tetap terkunci sampai diterbitkan kode baru.'],
          tone: 'destructive',
        },
        () => cancelExamUnlockRpc(session.accessToken!, cur.attemptId)
      );
      if (outcome.ran) {
        setIssuedModal(null);
        setActionNotice('Otorisasi buka kunci dibatalkan.');
        await loadOfficialRoomSnapshot(selectedSesiId, selectedLiveRoom, false);
      }
    } catch (err) {
      setActionError({
        title: err instanceof InsforgeApiError ? err.userMessage : 'Pembatalan gagal.',
        recovery: err instanceof InsforgeApiError ? err.recoveryHint : 'Periksa koneksi lalu coba lagi.',
      });
    } finally {
      setUnlockBusy(false);
    }
  };

  const handleConfirmReset = async () => {
    if (!resetTarget) return;
    const target = resetTarget;
    setResetTarget(null);

    if (!session.accessToken || !target.attempt_id) return;
    await runLiveAttemptAction(target.attempt_id, async () => {
      await resetParticipantAttemptRpc(session.accessToken!, {
        attemptId: target.attempt_id!,
        reason: 'RESET_PENGAWAS_DASHBOARD',
      });
      setActionNotice(`Peserta ${target.nama} berhasil direset ke status belum mulai.`);
      announcePolite(`Peserta ${target.nama} berhasil direset.`);
      await loadOfficialRoomSnapshot(selectedSesiId, selectedLiveRoom, false);
    });
  };

  const handleConfirmStop = async () => {
    if (!stopTarget) return;
    const target = stopTarget;
    setStopTarget(null);
    if (!isLive || !session.accessToken || !target.attempt_id) return;

    await runLiveAttemptAction(target.attempt_id, async () => {
      await stopParticipantAttemptRpc(session.accessToken!, {
        attemptId: target.attempt_id!,
        reason: 'DIHENTIKAN_PENGAWAS_RUANG',
      });
      setActionNotice(`Pengerjaan ${target.nama} telah dihentikan dan hasilnya dicatat.`);
      announcePolite(`Pengerjaan ${target.nama} dihentikan.`);
      await loadOfficialRoomSnapshot(selectedSesiId, selectedLiveRoom, false);
    });
  };

  const handleManualRefresh = () => {
    if (!isLive || loadingAssignments || loadingRoomData) return;
    setActionError(null);
    setActionNotice(null);
    if (mode === 'OFFICIAL' && selectedSesiId && selectedLiveRoom) {
      void loadOfficialRoomSnapshot(selectedSesiId, selectedLiveRoom, true);
    } else if (mode === 'PRACTICE' && activePracticeAssignment) {
      void loadPracticeSnapshot(activePracticeAssignment, true);
    } else {
      void loadAssignments();
    }
  };

  const activeFilterCount =
    (groupFilter !== 'ALL' ? 1 : 0) +
    (gradeFilter !== 'ALL' ? 1 : 0) +
    (rombelFilter !== 'ALL' ? 1 : 0) +
    (mapelFilter !== 'ALL' ? 1 : 0) +
    (statusFilter !== 'ALL' ? 1 : 0);

  return (
    <RoleShell>
      <div className="space-y-4">
        <PageHeaderWithContext
          breadcrumb={section === 'tokens' ? 'Pengawas › Kode Pengawas' : t.proctor.breadcrumb}
          roleLabel={t.roleLabels[session.role]}
          title={section === 'tokens' ? 'Kode Pengawas & Tindak Lanjut' : t.proctor.title}
          whatCanIDoHere={
            section === 'tokens'
              ? 'Bantu peserta dengan Kode Masuk Lagi atau Kode Buka Blokir. Buka blokir paling banyak tiga kali.'
              : t.proctor.desc
          }
          actionBar={
            <div className="flex flex-wrap items-center justify-between gap-2">
              <AccessibleTabs
                ariaLabel="Pilih mode pengawasan"
                activeTab={mode}
                onTabChange={(next) => {
                  setMode(next);
                  setSearchText('');
                  setActionError(null);
                  setActionNotice(null);
                }}
                options={[
                  { id: 'OFFICIAL', label: t.proctor.modeOfficial },
                  { id: 'PRACTICE', label: t.proctor.modePractice },
                ]}
              />
              <div className="flex flex-wrap items-center gap-1.5">
                {mode === 'OFFICIAL' && isLive && activeOfficialAssignment?.session_status === 'AKTIF' && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setTokenProjectorOpen(true)}
                    title="Proyeksikan Token Sesi"
                    aria-label="Proyeksikan Token"
                    className="whitespace-nowrap shrink-0"
                  >
                    <Monitor className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
                    <span>Token</span>
                  </Button>
                )}
                {mode === 'OFFICIAL' && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setRoomProgressOpen(true)}
                    title="Lihat Progres Ruang"
                    aria-label="Progres Ruang"
                    className="whitespace-nowrap shrink-0"
                  >
                    <BarChart3 className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
                    <span>Progres</span>
                  </Button>
                )}
                {isLive && (
                  <Button
                    variant="outline"
                    size="sm"
                    aria-busy={loadingAssignments || loadingRoomData}
                    aria-label="Muat Ulang"
                    title="Muat ulang data pengawasan"
                    onClick={handleManualRefresh}
                    className="whitespace-nowrap shrink-0 px-2.5"
                  >
                    <RefreshCw
                      className={cn(
                        'h-4 w-4 shrink-0',
                        (loadingAssignments || loadingRoomData) && 'animate-spin'
                      )}
                      aria-hidden="true"
                    />
                    <span className="sr-only">Muat Ulang</span>
                  </Button>
                )}
              </div>
            </div>
          }
        />

        {isLive && loadError && (
          <HumanReadableErrorAlert
            whatHappened={loadError.title}
            whatToDoNext={loadError.recovery}
            retryLabel="Coba Lagi"
            onRetry={() => void loadAssignments()}
          />
        )}

        {isLive && outboxStaleWarning && (
          <Alert variant="warning" title="Keterlambatan Pembaruan Jaringan">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-2">
                {!isOnline && <WifiOff className="h-4 w-4 shrink-0" aria-hidden="true" />}
                <span>{outboxStaleWarning}</span>
              </span>
              <Button size="sm" variant="outline" onClick={handleManualRefresh}>
                Segarkan Sekarang
              </Button>
            </div>
          </Alert>
        )}

        {actionError && (
          <HumanReadableErrorAlert whatHappened={actionError.title} whatToDoNext={actionError.recovery} />
        )}

        {actionNotice && (
          <Alert variant="success" title="Tindakan Berhasil">
            {actionNotice}
          </Alert>
        )}

        <AnnouncementBanner />

        <SessionEndingWarningBanner assignment={activeOfficialAssignment} />

        <RevisionNoticeDeliveryPanel accessToken={session.accessToken} enabled={isLive && mode === 'OFFICIAL'} />

        {loadingAssignments && officialAssignments.length === 0 && practiceAssignments.length === 0 ? (
          <Card className="p-6">
            <p className="text-sm text-[var(--fg-secondary)]">
              Memuat daftar sesi, ruang, dan penugasan pengawas...
            </p>
          </Card>
        ) : mode === 'PRACTICE' ? (
          practiceAssignments.length === 0 ? (
            <GuidedEmptyState
              title={t.proctor.practiceEmptyTitle}
              explanation="Anda belum memiliki penugasan pengawasan paket Latihan Mandiri aktif saat ini."
              actionLabel={officialAssignments.length > 0 ? 'Buka Pantau Ujian Resmi' : 'Muat Ulang Penugasan'}
              onAction={() =>
                officialAssignments.length > 0 ? setMode('OFFICIAL') : void loadAssignments()
              }
            />
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={practiceSelectId}>Paket &amp; Kelas Latihan Ditugaskan</Label>
                  <Select
                    id={practiceSelectId}
                    value={activePracticeAssignment?.id_penugasan ?? ''}
                    onChange={(e) => setSelectedPracticeAssignmentId(e.target.value)}
                  >
                    {practiceAssignments.map((pa) => (
                      <option key={pa.id_penugasan} value={pa.id_penugasan}>
                        {pa.nama_paket} ({pa.mapel}) — Kelas {pa.kelas}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="flex items-end justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-xs text-[var(--fg-secondary)]">
                  <span>Mode: Latihan Mandiri (tanpa blokir token)</span>
                  {lastSyncedWib && <span>Diperbarui {lastSyncedWib}</span>}
                </div>
              </div>

              <Card className="overflow-hidden">
                <div className="flex flex-col gap-2.5 border-b border-[var(--border-subtle)] px-4 py-3 sm:flex-row sm:items-center sm:px-5">
                  <div role="search" className="relative flex-1">
                    <Label htmlFor={searchInputId} className="sr-only">
                      Cari Nama atau NIS
                    </Label>
                    <Search
                      className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--fg-muted)]"
                      aria-hidden="true"
                    />
                    <Input
                      id={searchInputId}
                      type="search"
                      value={searchText}
                      onChange={(e) => setSearchText(e.target.value)}
                      placeholder="Cari nama peserta, NIS, atau kelas..."
                      className="pl-9"
                    />
                  </div>
                  <div className="w-full sm:w-48">
                    <Label htmlFor={statusSelectId} className="sr-only">
                      Filter Status Latihan
                    </Label>
                    <Select
                      id={statusSelectId}
                      aria-label="Filter status latihan"
                      value={practiceStatusFilter}
                      onChange={(e) => setPracticeStatusFilter(e.target.value as PracticeFilter)}
                    >
                      <option value="ALL">Semua Status ({livePracticeRows.length})</option>
                      <option value="IN_PROGRESS">Sedang Latihan</option>
                      <option value="SUBMITTED">Sudah Selesai</option>
                      <option value="NOT_STARTED">Belum Mulai</option>
                    </Select>
                  </div>
                </div>

                {filteredPracticeRows.length === 0 ? (
                  <div className="p-5">
                    <GuidedEmptyState
                      title="Belum ada peserta sesuai filter ini"
                      explanation="Atur ulang filter atau muat ulang daftar peserta latihan mandiri."
                      actionLabel="Tampilkan Semua"
                      onAction={() => {
                        setPracticeStatusFilter('ALL');
                        setSearchText('');
                      }}
                    />
                  </div>
                ) : (
                  <ResponsiveDataTable<LivePracticeParticipantRow>
                    caption="Daftar pemantauan Latihan Mandiri sesuai kelas dan paket yang ditugaskan"
                    rows={filteredPracticeRows}
                    getRowKey={(p) => p.rowKey}
                    showRowNumbers={false}
                    className="rounded-none border-0"
                    columns={[
                      {
                        key: 'no',
                        header: 'No.',
                        headerClassName: 'w-12 text-center',
                        cellClassName: 'text-center tabular-nums-strict text-[var(--fg-muted)]',
                        render: (_p, idx) => idx + 1,
                      },
                      {
                        key: 'nama',
                        header: 'Peserta',
                        isRowHeader: true,
                        render: (p) => (
                          <div className="space-y-0.5">
                            <p className="font-semibold text-[var(--fg-primary)]">{p.nama}</p>
                            <p className="text-[11px] text-[var(--fg-muted)]">
                              NIS {p.nis} • {p.kelas}
                            </p>
                          </div>
                        ),
                      },
                      {
                        key: 'paket',
                        header: 'Paket & Hasil',
                        render: (p) => (
                          <div className="space-y-0.5 text-xs">
                            <p className="font-medium text-[var(--fg-primary)]">{p.nama_paket}</p>
                            <p className="text-[11px] text-[var(--fg-muted)]">
                              {p.score_text
                                ? `Nilai: ${p.score_text}${p.authorized_progress_text ? ` • ${p.authorized_progress_text}` : ''}`
                                : p.started_at_wib
                                  ? `Mulai: ${p.started_at_wib}`
                                  : 'Belum memulai'}
                            </p>
                          </div>
                        ),
                      },
                      {
                        key: 'status',
                        header: 'Status',
                        render: (p) => (
                          <Badge
                            variant={
                              p.status === 'SUBMITTED'
                                ? 'success'
                                : p.status === 'IN_PROGRESS'
                                  ? 'info'
                                  : 'neutral'
                            }
                            dot
                          >
                            {p.status === 'SUBMITTED'
                              ? 'Sudah Selesai'
                              : p.status === 'IN_PROGRESS'
                                ? 'Sedang Latihan'
                                : 'Belum Mulai'}
                          </Badge>
                        ),
                      },
                      {
                        key: 'warnings',
                        header: 'Pengingat Fokus',
                        render: (p) => (
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() =>
                              setHistoryTarget({
                                nama: p.nama,
                                subtitle: `NIS ${p.nis} • Pengingat fokus latihan: ${p.practiceWarningCount}`,
                                items: p.warningHistory,
                                emptyText: 'Belum ada pengingat fokus tercatat pada latihan ini.',
                              })
                            }
                            className="px-2 text-xs text-[var(--fg-secondary)]"
                          >
                            <History className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Catatan ({p.practiceWarningCount})</span>
                          </Button>
                        ),
                      },
                    ]}
                  />
                )}
              </Card>
            </div>
          )
        ) : isLive && officialAssignments.length === 0 ? (
          <GuidedEmptyState
            title="Belum Ada Penugasan Ruang Ujian Resmi"
            explanation="Akun pengawas Anda belum ditugaskan ke sesi dan ruang ujian resmi mana pun saat ini."
            actionLabel={
              practiceAssignments.length > 0 ? 'Pantau Latihan Mandiri' : 'Muat Ulang Penugasan'
            }
            onAction={() =>
              practiceAssignments.length > 0 ? setMode('PRACTICE') : void loadAssignments()
            }
          />
        ) : (
          <>
            {isLive && (
              <AccessibleTabs
                ariaLabel="Menu ruang pengawas"
                activeTab={proctorTab}
                onTabChange={setProctorTab}
                options={[
                  { id: 'monitoring', label: 'Pemantauan Langsung' },
                  { id: 'room_admin', label: 'Administrasi Ruang' },
                  { id: 'schedule', label: 'Jadwal Mengawas', badge: officialAssignments.length },
                ]}
              />
            )}

            {isLive && proctorTab === 'schedule' ? (
              <ProctorScheduleHistoryPanel
                assignments={officialAssignments}
                activeSesiId={selectedSesiId}
                activeRoomId={selectedLiveRoom}
                onSelectSlot={(sesiId, ruangId) => {
                  setSelectedSesiId(sesiId);
                  setSelectedLiveRoom(ruangId);
                  setStatusFilter('ALL');
                  setProctorTab('monitoring');
                }}
              />
            ) : (
            <>
            {/* Session & Authorized Room Selectors + Metrics Strip */}
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={sesiFilterId}>Jadwal Sesi</Label>
                  <Select
                    id={sesiFilterId}
                    value={selectedSesiId}
                    onChange={(e) => {
                      setSelectedSesiId(e.target.value);
                      setStatusFilter('ALL');
                    }}
                  >
                    {authorizedSessions.map((s) => (
                      <option key={s.sesi_id} value={s.sesi_id}>
                        {s.nama_sesi} ({s.session_status})
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor={ruangFilterId}>Ruang Fisik Tugas</Label>
                  <Select
                    id={ruangFilterId}
                    value={selectedLiveRoom}
                    onChange={(e) => {
                      setSelectedLiveRoom(e.target.value);
                      setStatusFilter('ALL');
                      setGroupFilter('ALL');
                      setGradeFilter('ALL');
                      setRombelFilter('ALL');
                      setMapelFilter('ALL');
                    }}
                  >
                    {authorizedRoomsInSession.map((rm) => (
                      <option key={rm.id_penugasan} value={rm.ruang_id}>
                        {rm.nama_ruang_fisik
                          ? `${rm.nama_ruang_fisik} (${(rm.companion_group_labels ?? [rm.nama_ruang]).join(' + ')})`
                          : `${rm.nama_ruang} (${rm.ruang_id})`}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>
            </div>

              {isLive && proctorTab === 'room_admin' && activeOfficialAssignment ? (
                <RoomAdministrationPanel
                  accessToken={session.accessToken ?? ''}
                  sesiId={selectedSesiId}
                  ruangId={selectedLiveRoom}
                  roomLabel={
                    activeOfficialAssignment.nama_ruang_fisik
                      ? `${activeOfficialAssignment.nama_ruang_fisik} (${(activeOfficialAssignment.companion_group_labels ?? [activeOfficialAssignment.nama_ruang]).join(' + ')})`
                      : `${activeOfficialAssignment.nama_ruang} (${activeOfficialAssignment.ruang_id})`
                  }
                />
              ) : (
              <>
              <details className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40 px-3.5 py-2.5 text-xs">
                <summary className="flex cursor-pointer select-none flex-wrap items-center justify-between gap-2 font-semibold text-[var(--fg-primary)]">
                  <span>Daftar Periksa Persiapan Pengawas ({checkedChecklistCount}/{PROCTOR_CHECKLIST_ITEMS.length})</span>
                  <Badge variant={checkedChecklistCount === PROCTOR_CHECKLIST_ITEMS.length ? 'success' : 'neutral'}>
                    {checkedChecklistCount === PROCTOR_CHECKLIST_ITEMS.length ? 'Siap Memulai' : 'Opsional · Lokal Perangkat'}
                  </Badge>
                </summary>
                <ul className="mt-2.5 space-y-1.5 text-[var(--fg-secondary)]">
                  {PROCTOR_CHECKLIST_ITEMS.map((item) => (
                    <li key={item.id}>
                      <label className="flex min-h-[28px] cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          className="h-4 w-4 rounded border-[var(--border-control)] accent-[var(--brand-primary)]"
                          checked={Boolean(checklistState[item.id])}
                          onChange={() => toggleChecklistItem(item.id)}
                        />
                        <span>{item.label}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </details>
              <div className="space-y-3">
              <div
                ref={outboxBarRef}
                className="flex flex-wrap items-center justify-between gap-2"
                data-proctor-outbox-cursor="0"
                data-proctor-outbox-rtt-ms=""
                data-proctor-sse-status={sseStreamStatus}
              >
                <div
                  className="flex flex-wrap items-center gap-2"
                  role="group"
                  aria-label="Ringkasan status peserta ruang"
                >
                  {(
                    [
                      {
                        id: 'ALL',
                        label: 'Peserta',
                        count: currentRoomParticipants.length,
                        dot: 'bg-[var(--fg-muted)]',
                      },
                      {
                        id: 'NEED_HELP',
                        label: 'Butuh Bantuan',
                        count: needsAttentionCount,
                        dot: 'bg-[var(--status-danger)]',
                      },
                      {
                        id: 'IN_PROGRESS',
                        label: 'Sedang Mengerjakan',
                        count: activeCount,
                        dot: 'bg-[var(--status-info)]',
                      },
                      {
                        id: 'NOT_STARTED',
                        label: 'Belum Mulai',
                        count: notStartedCount,
                        dot: 'bg-[var(--fg-muted)]',
                      },
                      {
                        id: 'SUBMITTED',
                        label: 'Sudah Selesai',
                        count: doneCount,
                        dot: 'bg-[var(--status-success)]',
                      },
                      {
                        id: 'STOPPED',
                        label: 'Dihentikan',
                        count: stoppedCount,
                        dot: 'bg-[var(--status-danger)]',
                      },
                    ] as const
                  ).map((pill) => {
                    const active = statusFilter === pill.id;
                    return (
                      <button
                        key={pill.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setStatusFilter(pill.id)}
                        className={cn(
                          'inline-flex min-h-[40px] items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
                          active
                            ? 'border-[var(--brand-tint-border)] bg-[var(--brand-tint)] font-semibold text-[var(--brand-primary)] shadow-xs'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--fg-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--fg-primary)]'
                        )}
                      >
                        <span className={cn('h-2 w-2 rounded-full', pill.dot)} aria-hidden="true" />
                        <span className="tabular-nums-strict font-semibold">{pill.count}</span>
                        <span>{pill.label}</span>
                      </button>
                    );
                  })}
                </div>

                {isLive && (
                  <p className="text-xs tabular-nums text-[var(--fg-muted)]">
                    {activeOfficialAssignment?.session_status === 'AKTIF'
                      ? sseStreamStatus === 'OPEN'
                        ? 'Pembaruan langsung aktif'
                        : 'Pembaruan otomatis aktif'
                      : `Sesi ${activeOfficialAssignment?.session_status ?? ''}`}
                    {lastSyncedWib ? ` • Diperbarui ${lastSyncedWib}` : ''}
                  </p>
                )}
              </div>

              <div
                role="progressbar"
                aria-label={`Progres penyelesaian ruang ${completionPct}%`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={completionPct}
                className="h-1 w-full overflow-hidden rounded-full bg-[var(--border-subtle)]"
              >
                <div
                  className="h-full rounded-full bg-[var(--brand-primary)] transition-[width]"
                  style={{ width: `${completionPct}%` }}
                />
              </div>
            </div>

            {/* Single Unified Monitoring Table (no duplicate urgent cards) */}
            <Card className="overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:px-5">
                <h2
                  id="proctor-triage-heading"
                  className="flex items-center gap-2 text-[15px] font-semibold text-[var(--fg-primary)]"
                >
                  <span>
                    {t.proctor.triageHeading} ({needsAttentionCount})
                  </span>
                </h2>
                <p className="text-xs text-[var(--fg-muted)]">
                  Kode Masuk Lagi tidak memotong jatah blokir 3×.
                </p>
              </div>

              {/* RC11 Integrated Search & Single-Row Desktop Filter Bar (Cari → Kelompok → Jenjang → Rombel → Mapel → Status) */}
              <div className="space-y-2.5 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
                <div className="flex items-center gap-2 lg:hidden">
                  <div role="search" className="relative flex-1">
                    <Label htmlFor={`${searchInputId}-mobile`} className="sr-only">
                      Cari Nama atau NIS
                    </Label>
                    <Search
                      className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--fg-muted)]"
                      aria-hidden="true"
                    />
                    <Input
                      id={`${searchInputId}-mobile`}
                      type="search"
                      value={searchText}
                      onChange={(e) => setSearchText(e.target.value)}
                      placeholder="Cari nama, NIS, kelas, mapel..."
                      className="pl-9"
                    />
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant={mobileFiltersOpen || activeFilterCount > 0 ? 'secondary' : 'outline'}
                    aria-expanded={mobileFiltersOpen}
                    aria-label="Tampilkan atau sembunyikan filter peserta"
                    onClick={() => setMobileFiltersOpen((v) => !v)}
                    className="shrink-0"
                  >
                    <Filter className="h-4 w-4" aria-hidden="true" />
                    <span>Filter{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}</span>
                  </Button>
                </div>

                <div
                  className={cn(
                    'grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-3 lg:grid lg:grid-cols-12 lg:items-center',
                    mobileFiltersOpen ? 'grid' : 'hidden'
                  )}
                >
                  <div role="search" className="relative hidden lg:col-span-3 lg:block">
                    <Label htmlFor={searchInputId} className="sr-only">
                      Cari Nama atau NIS
                    </Label>
                    <Search
                      className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--fg-muted)]"
                      aria-hidden="true"
                    />
                    <Input
                      id={searchInputId}
                      type="search"
                      value={searchText}
                      onChange={(e) => setSearchText(e.target.value)}
                      placeholder="Cari peserta, NIS, kelas..."
                      className="pl-9"
                    />
                  </div>
                  <div className="lg:col-span-2">
                    <Select
                      aria-label="Filter kelompok penempatan"
                      value={groupFilter}
                      onChange={(e) => setGroupFilter(e.target.value)}
                    >
                      <option value="ALL">Semua Kelompok</option>
                      {availableGroupFilters.map(([gid, gname]) => (
                        <option key={gid} value={gid}>
                          {gname}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div className="lg:col-span-1">
                    <Select
                      aria-label="Filter jenjang peserta"
                      value={gradeFilter}
                      onChange={(e) => {
                        setGradeFilter(e.target.value);
                        setRombelFilter('ALL');
                      }}
                    >
                      <option value="ALL">Jenjang</option>
                      {availableGradeFilters.map((g) => (
                        <option key={g} value={g}>
                          Kelas {g}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div className="lg:col-span-2">
                    <Select
                      aria-label="Filter rombel peserta"
                      value={rombelFilter}
                      onChange={(e) => setRombelFilter(e.target.value)}
                    >
                      <option value="ALL">Semua Rombel</option>
                      {availableRombelFilters.map((rb) => (
                        <option key={rb} value={rb}>
                          {rb}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div className="lg:col-span-2">
                    <Select
                      aria-label="Filter mata pelajaran ruang fisik"
                      value={mapelFilter}
                      onChange={(e) => setMapelFilter(e.target.value)}
                    >
                      <option value="ALL">Semua Mapel</option>
                      {availableMapelFilters.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div className="lg:col-span-2">
                    <Label htmlFor={statusSelectId} className="sr-only">
                      Filter Status Peserta
                    </Label>
                    <Select
                      id={statusSelectId}
                      aria-label="Filter status peserta"
                      value={statusFilter}
                      onChange={(e) => setStatusFilter(e.target.value as StatusQuickFilter)}
                    >
                      <option value="ALL">Semua Status</option>
                      <option value="NEED_HELP">Butuh Bantuan</option>
                      <option value="IN_PROGRESS">Sedang Mengerjakan</option>
                      <option value="NOT_STARTED">Belum Mulai</option>
                      <option value="SUBMITTED">Sudah Selesai</option>
                      <option value="STOPPED">Dihentikan</option>
                    </Select>
                  </div>
                </div>
              </div>

              {isLive && (
                <div className="flex flex-wrap items-end gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2">
                  <div className="min-w-[230px] flex-1 space-y-1">
                    <Label htmlFor={`${searchInputId}-unlock-reason`} className="text-[11px]">
                      Alasan Terstruktur Buka Kunci / Masuk Lagi
                    </Label>
                    <Select
                      id={`${searchInputId}-unlock-reason`}
                      aria-label="Alasan pembukaan kunci"
                      value={unlockReasonCode}
                      onChange={(e) => setUnlockReasonCode(e.target.value)}
                    >
                      {UNLOCK_REASON_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </Select>
                  </div>
                  {unlockReasonCode === 'OTHER_VERIFIED' && (
                    <div className="min-w-[220px] flex-1 space-y-1">
                      <Label htmlFor={`${searchInputId}-unlock-note`} className="text-[11px]">
                        Keterangan Khusus (Min. 5 Karakter)
                      </Label>
                      <Input
                        id={`${searchInputId}-unlock-note`}
                        value={unlockReasonNote}
                        onChange={(e) => setUnlockReasonNote(e.target.value)}
                        placeholder="Jelaskan alasan terverifikasi..."
                        maxLength={500}
                      />
                    </div>
                  )}
                </div>
              )}

              {isLive && currentRoomParticipants.length > 0 ? (
                <div className="flex justify-end gap-1 border-b border-[var(--border-subtle)] px-3 py-2" role="group" aria-label="Tampilan peserta">
                  <Button size="xs" variant={roomView === 'LIST' ? 'secondary' : 'ghost'} aria-pressed={roomView === 'LIST'} onClick={() => setRoomView('LIST')}>
                    Daftar
                  </Button>
                  <Button size="xs" variant={roomView === 'SEATS' ? 'secondary' : 'ghost'} aria-pressed={roomView === 'SEATS'} onClick={() => setRoomView('SEATS')}>
                    Denah Kursi
                  </Button>
                </div>
              ) : null}
              {isLive && roomView === 'SEATS' && seatCells.length > 0 ? (
                <SeatingLayoutGrid
                  seats={seatCells}
                  cols={seatCols}
                  onColsChange={setSeatCols}
                  animationsEnabled={seatAnimationsEnabled}
                  onAnimationsChange={setSeatAnimationsEnabled}
                  clientDataStale={Boolean(outboxStaleWarning || !isOnline)}
                  lastUpdatedLabel={lastSyncedWib}
                  onSelect={(key) => {
                    const row = currentRoomParticipants.find((r) => r.rowKey === key);
                    if (!row) return;
                    if (row.attempt_id) {
                      setGovernanceTarget({
                        attemptId: row.attempt_id,
                        idSiswa: row.id_siswa,
                        studentName: row.nama,
                        ruangId: row.ruang_id,
                      });
                    } else {
                      setSearchText(row.nama);
                      setRoomView('LIST');
                    }
                  }}
                />
              ) : loadingRoomData && currentRoomParticipants.length === 0 ? (
                <div className="p-5 text-sm text-[var(--fg-secondary)]">
                  Memuat daftar peserta di ruang ini...
                </div>
              ) : sortedAndFilteredOfficial.length === 0 ? (
                <div className="p-5">
                  <GuidedEmptyState
                    title="Belum ada peserta pada ruang atau filter ini"
                    explanation="Atur ulang filter pencarian atau pilih ruang lain yang ditugaskan kepada Anda."
                    actionLabel="Reset Filter Status"
                    onAction={() => {
                      setStatusFilter('ALL');
                      setGroupFilter('ALL');
                      setGradeFilter('ALL');
                      setRombelFilter('ALL');
                      setMapelFilter('ALL');
                      setSearchText('');
                    }}
                  />
                </div>
              ) : (
                <ResponsiveDataTable<UnifiedParticipantRow>
                  caption="Daftar pemantauan peserta ujian dengan prioritas yang membutuhkan bantuan di atas"
                  rows={sortedAndFilteredOfficial}
                  getRowKey={(p) => p.rowKey}
                  showRowNumbers={false}
                  className="rounded-none border-0"
                  columns={[
                    {
                      key: 'no',
                      header: 'No.',
                      headerClassName: 'w-12 text-center',
                      cellClassName: 'text-center tabular-nums-strict text-[var(--fg-muted)]',
                      render: (_p, idx) => idx + 1,
                    },
                    {
                      key: 'nama',
                      header: 'Peserta & Ujian',
                      isRowHeader: true,
                      render: (p) => (
                        <div className="space-y-0.5">
                          <p className="font-semibold text-[var(--fg-primary)]">{p.nama}</p>
                          <p className="text-[11px] text-[var(--fg-muted)]">
                            NIS {p.nis} • {p.kelas}
                            {p.nama_ruang_fisik || p.nama_ruang_kelompok
                              ? ` • ${p.nama_ruang_fisik ? `${p.nama_ruang_fisik} (` : ''}${p.nama_ruang_kelompok ?? p.ruang_id}${p.nama_ruang_fisik ? ')' : ''}`
                              : ''}
                          </p>
                          <p className="text-[11px] text-[var(--fg-secondary)]">{p.paketLabel}</p>
                        </div>
                      ),
                    },
                    {
                      key: 'aktivitas',
                      header: t.proctor.lastActivityLabel,
                      render: (p) => (
                        <div className="space-y-0.5 text-xs">
                          <span className="inline-flex items-center gap-1 font-medium text-[var(--fg-primary)]">
                            <Activity className="h-3 w-3 text-[var(--fg-muted)]" aria-hidden="true" />
                            <span>{p.last_activity_wib ?? t.proctor.noActivityYet}</span>
                          </span>
                          <p className="text-[11px] text-[var(--fg-muted)]">
                            Mulai: {p.started_at_wib ?? 'Belum'}
                            {p.authorized_progress_text ? ` • ${p.authorized_progress_text}` : ''}
                          </p>
                        </div>
                      ),
                    },
                    {
                      key: 'status',
                      header: 'Status',
                      render: (p) => {
                        const resolved = resolveMonitoringVisualStatus({
                          status: p.status,
                          attemptStatus: p.attempt_raw_status,
                          isBlocked: p.is_blocked,
                          isStopped: p.is_stopped,
                          pendingReason: p.pending_reason,
                          pendingGraceUntil: p.pending_grace_until,
                          violationCount: p.violation_count,
                          lastHeartbeatAt: p.last_heartbeat_at,
                          clientDataStale: Boolean(outboxStaleWarning || !isOnline),
                        });
                        return (
                          <Badge variant={resolved.tone} dot>
                            {resolved.label}
                          </Badge>
                        );
                      },
                    },
                    {
                      key: 'catatan',
                      header: 'Pelanggaran',
                      render: (p) => (
                        <div className="space-y-1">
                          <div className="flex items-center gap-2">
                            <span className="tabular-nums-strict text-xs font-medium text-[var(--fg-primary)]">
                              {p.violation_count}/3
                            </span>
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() =>
                                setHistoryTarget({
                                  nama: p.nama,
                                  subtitle: `NIS ${p.nis} • Pelanggaran ${p.violation_count}/3`,
                                  items: p.violationHistory,
                                  emptyText: 'Belum ada catatan pelanggaran untuk peserta ini.',
                                })
                              }
                              className="px-2 text-xs text-[var(--fg-secondary)]"
                            >
                              <History className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Riwayat ({p.violationHistory.length})</span>
                            </Button>
                          </div>
                          {isLive && (
                            <p className="text-[11px] text-[var(--fg-muted)]">
                              Buka Blokir {p.violation_tokens_used}/3 • Masuk Lagi {p.reentry_tokens_used}×
                            </p>
                          )}
                        </div>
                      ),
                    },
                    {
                      key: 'aksi',
                      header: 'Aksi',
                      headerClassName: 'text-right',
                      cellClassName: 'text-right',
                      render: (p) => {
                        const isBusy = Boolean(p.attempt_id && busyAttemptId === p.attempt_id);
                        const canStop =
                          isLive &&
                          Boolean(p.attempt_id) &&
                          (p.status === 'IN_PROGRESS' ||
                            p.status === 'GRACE_25S' ||
                            p.status === 'NEED_REENTRY_CODE' ||
                            p.status === 'BLOCKED_VIOLATION');
                        return (
                          <TableActionGroup>
                            {p.status === 'NEED_REENTRY_CODE' && (
                              <Button
                                size="xs"
                                variant="primary"
                                loading={isBusy}
                                onClick={confirmedStaffHandler({ kind: 'TOKEN', action: 'Terbitkan kode masuk ulang peserta', target: p.nama }, () => handleIssueToken(p, 'REENTRY'))}
                              >
                                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>{t.proctor.giveReentryCode}</span>
                              </Button>
                            )}
                            {p.status === 'BLOCKED_VIOLATION' &&
                              (p.violation_tokens_used < 3 || !isLive ? (
                                <Button
                                  size="xs"
                                  variant="warning"
                                  loading={isBusy}
                                  onClick={confirmedStaffHandler({ kind: 'TOKEN', action: 'Terbitkan kode buka blokir pelanggaran', target: p.nama }, () => handleIssueToken(p, 'VIOLATION'))}
                                >
                                  <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                                  <span>{t.proctor.giveUnblockCode}</span>
                                </Button>
                              ) : (
                                <Badge variant="danger">Kuota Blokir Habis (3/3)</Badge>
                              ))}

                            {isLive && p.attempt_id ? (
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() =>
                                  setGovernanceTarget({
                                    attemptId: p.attempt_id!,
                                    idSiswa: p.id_siswa,
                                    studentName: p.nama,
                                    ruangId: p.ruang_id,
                                  })
                                }
                              >
                                <span>Tinjau</span>
                              </Button>
                            ) : null}

                            {isLive && p.is_completed_selesai ? (
                              <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--fg-secondary)]">
                                <ShieldAlert className="h-3 w-3" aria-hidden="true" />
                                <span>{t.proctor.completedLockedLabel}</span>
                              </span>
                            ) : (
                              <ActionMenu
                                size="xs"
                                triggerLabel={`Tindakan untuk ${p.nama}`}
                                items={[
                                  ...(session.role === 'ADMIN' && isLive && p.attempt_id && !p.is_completed_selesai
                                    ? [
                                        {
                                          id: 'device-recovery',
                                          label: 'Pindah Perangkat',
                                          icon: <Smartphone className="h-3.5 w-3.5" aria-hidden="true" />,
                                          disabled: isBusy,
                                          onSelect: () => setRecoveryTarget({ attemptId: p.attempt_id!, nama: p.nama }),
                                        },
                                      ]
                                    : []),
                                  ...((!isLive || Boolean(p.attempt_id))
                                    ? [
                                        {
                                          id: 'reset',
                                          label: t.proctor.resetAttempt,
                                          icon: <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />,
                                          disabled: isBusy,
                                          tone: 'warning' as const,
                                          onSelect: () => setResetTarget(p),
                                        },
                                      ]
                                    : []),
                                  ...(canStop
                                    ? [
                                        {
                                          id: 'stop',
                                          label: t.proctor.stopAttempt,
                                          icon: <StopCircle className="h-3.5 w-3.5" aria-hidden="true" />,
                                          disabled: isBusy,
                                          tone: 'danger' as const,
                                          onSelect: () => setStopTarget(p),
                                        },
                                      ]
                                    : []),
                                ]}
                              />
                            )}
                          </TableActionGroup>
                        );
                      },
                    },
                  ]}
                />
              )}
            </Card>
              </>
              )}
            </>
            )}
          </>
        )}
      </div>

      {/* Room Progress Modal */}
      <NativeDialog
        open={roomProgressOpen}
        onOpenChange={setRoomProgressOpen}
        title="Progres Pengawasan per Ruang"
        description={`${modalRoomSummaries.length} ruang ditugaskan • ${currentRoomParticipants.length} peserta di ruang aktif`}
        closedBy="any"
      >
        <div className="space-y-4">
          <div className="relative">
            <Label htmlFor={roomSearchId} className="sr-only">
              Cari ruang ujian
            </Label>
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--fg-muted)]"
              aria-hidden="true"
            />
            <Input
              id={roomSearchId}
              type="search"
              value={roomSearch}
              onChange={(e) => setRoomSearch(e.target.value)}
              placeholder="Cari nama ruang ujian..."
              className="pl-9"
            />
          </div>

          <div className="space-y-2.5">
            {modalRoomSummaries.map((room) => {
              const isCurrent = room.ruang_id === activeRoomId;
              return (
                <div
                  key={room.ruang_id}
                  className={cn(
                    'flex flex-col gap-3 rounded-xl border p-3.5 sm:flex-row sm:items-center sm:justify-between',
                    isCurrent
                      ? 'border-[var(--brand-tint-border)] bg-[var(--brand-tint)]/35'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]'
                  )}
                >
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-[var(--fg-primary)]">
                          {room.nama_ruang}
                        </span>
                        {isCurrent && <Badge variant="brand">Aktif Saat Ini</Badge>}
                      </div>
                      <span className="tabular-nums-strict text-xs font-semibold text-[var(--fg-primary)]">
                        {room.pct}%
                      </span>
                    </div>

                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--border-subtle)]">
                      <div
                        className="h-full rounded-full bg-[var(--brand-primary)]"
                        style={{ width: `${room.pct}%` }}
                      />
                    </div>

                    <p className="flex flex-wrap items-center gap-2 text-xs text-[var(--fg-secondary)]">
                      <span>Kebutuhan {room.total}</span>
                      <span className="text-[var(--status-success)]">Selesai {room.done}</span>
                      <span className="text-[var(--status-danger)]">Butuh Bantuan {room.help}</span>
                      <span className="inline-flex items-center gap-1 text-[var(--fg-muted)]">
                        <Clock className="h-3 w-3" aria-hidden="true" />
                        <span>Kapasitas Fisik {room.kapasitas}</span>
                      </span>
                    </p>
                  </div>

                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => {
                      setSelectedLiveRoom(room.ruang_id);
                      setRoomProgressOpen(false);
                    }}
                  >
                    Buka Ruang
                  </Button>
                </div>
              );
            })}
          </div>

          <div className="flex justify-end pt-1">
            <Button variant="outline" onClick={() => setRoomProgressOpen(false)}>
              Tutup
            </Button>
          </div>
        </div>
      </NativeDialog>

      {/* Participant Activity / Violation History Modal */}
      <NativeDialog
        open={Boolean(historyTarget)}
        onOpenChange={(open) => !open && setHistoryTarget(null)}
        title={`Riwayat Aktivitas — ${historyTarget?.nama ?? ''}`}
        description={historyTarget?.subtitle}
        closedBy="any"
      >
        {historyTarget && (
          <div className="space-y-4">
            {historyTarget.items.length === 0 ? (
              <p className="flex items-center gap-2 rounded-lg border border-[var(--status-success-border)] bg-[var(--status-success-bg)] p-3 text-xs font-medium text-[var(--status-success)]">
                <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{historyTarget.emptyText}</span>
              </p>
            ) : (
              <ul className="space-y-2 text-xs">
                {historyTarget.items.map((h) => (
                  <li
                    key={h.id_pelanggaran}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3"
                  >
                    <p className="font-semibold text-[var(--fg-primary)]">
                      {h.waktuWib} — {h.jenisLabel}
                    </p>
                    <p className="mt-0.5 text-[var(--fg-secondary)]">{h.tindakanLabel}</p>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex justify-end">
              <Button variant="outline" onClick={() => setHistoryTarget(null)}>
                Tutup
              </Button>
            </div>
          </div>
        )}
      </NativeDialog>

      <DeviceRecoveryDialog
        open={Boolean(recoveryTarget)}
        accessToken={session.accessToken ?? ''}
        attemptId={recoveryTarget?.attemptId ?? null}
        participantName={recoveryTarget?.nama ?? ''}
        onClose={() => setRecoveryTarget(null)}
      />

      {activeOfficialAssignment && (
        <TokenProjectorDialog
          open={tokenProjectorOpen}
          onOpenChange={setTokenProjectorOpen}
          accessToken={session.accessToken ?? ''}
          sesiId={activeOfficialAssignment.sesi_id}
          namaSesi={activeOfficialAssignment.nama_sesi}
          sessionStatus={activeOfficialAssignment.session_status}
          roomLabel={
            activeOfficialAssignment.nama_ruang_fisik
              ? `${activeOfficialAssignment.nama_ruang_fisik} (${(activeOfficialAssignment.companion_group_labels ?? [activeOfficialAssignment.nama_ruang]).join(' + ')})`
              : `${activeOfficialAssignment.nama_ruang} (${activeOfficialAssignment.ruang_id})`
          }
          tanggal={activeOfficialAssignment.tanggal}
          jamMulai={activeOfficialAssignment.jam_mulai}
          jamSelesai={activeOfficialAssignment.jam_selesai}
        />
      )}

      {/* Jumbo 6-Digit Token Modal */}
      <NativeDialog
        open={Boolean(issuedModal)}
        onOpenChange={(open) => !open && setIssuedModal(null)}
        title={
          issuedModal?.kind === 'REENTRY'
            ? 'Kode Masuk Lagi (6 Angka)'
            : `Kode Buka Blokir Pelanggaran Ke-${issuedModal?.violationNumber ?? 1}/3`
        }
        description={`Tunjukkan QR atau bacakan kode kepada ${issuedModal?.participantName ?? 'peserta'}.`}
        closedBy="any"
      >
        {issuedModal && (
          <UnlockAuthorizationCard
            participantName={issuedModal.participantName}
            issued={issuedModal.issued}
            issuedClientMs={issuedModal.issuedClientMs}
            busy={unlockBusy}
            onReissue={() => void handleReissueUnlock()}
            onCancel={() => void handleCancelUnlock()}
            onClose={() => setIssuedModal(null)}
          />
        )}
      </NativeDialog>

      {/* Safe Reset Confirmation */}
      <ConsequenceConfirmDialog
        open={Boolean(resetTarget)}
        onOpenChange={(open) => !open && setResetTarget(null)}
        title={`Ulangi Ujian (Reset) untuk ${resetTarget?.nama ?? 'Peserta'}?`}
        summary="Tindakan ini mengembalikan status pengerjaan peserta agar dapat masuk kembali dari awal."
        consequences={[
          'Status blokir dan hitungan pelanggaran peserta dikembalikan ke 0 dari 3.',
          'Siswa dapat langsung masuk dengan kode sesi dan mengerjakan ulang dari awal.',
          'Seluruh catatan pelanggaran historis tetap tersimpan dalam laporan audit.',
        ]}
        confirmLabel="Ya, Reset Peserta"
        riskTone="destructive"
        onConfirm={() => handleConfirmReset()}
      />

      {/* Safe Force-Stop Confirmation */}
      <ConsequenceConfirmDialog
        open={Boolean(stopTarget)}
        onOpenChange={(open) => !open && setStopTarget(null)}
        title={`Hentikan Ujian untuk ${stopTarget?.nama ?? 'Peserta'}?`}
        summary="Tindakan ini segera menghentikan sesi peserta dan mencatat hasil sebagai DIBERHENTIKAN."
        consequences={[
          'Peserta tidak dapat melanjutkan pengerjaan kecuali direset ulang.',
          'Seluruh jawaban terakhir yang sudah tersimpan di server tetap dinilai otomatis.',
          'Catatan penghentian dicatat permanen dalam riwayat pelanggaran pengawas.',
        ]}
        confirmLabel="Ya, Hentikan Ujian"
        riskTone="destructive"
        onConfirm={() => handleConfirmStop()}
      />

      {section !== 'tokens' && <DeviceMonitoringHelp />}

      {session?.accessToken && (
        <AttemptGovernanceDialog
          open={Boolean(governanceTarget)}
          onOpenChange={(open) => !open && setGovernanceTarget(null)}
          accessToken={session.accessToken}
          attemptId={governanceTarget?.attemptId ?? null}
          idSiswa={governanceTarget?.idSiswa ?? ''}
          studentName={governanceTarget?.studentName ?? ''}
          sesiId={selectedSesiId}
          ruangId={governanceTarget?.ruangId || selectedLiveRoom}
          onActionCompleted={() => {
            if (isLive && selectedSesiId && selectedLiveRoom) {
              void loadOfficialRoomSnapshot(selectedSesiId, selectedLiveRoom, false);
            }
          }}
        />
      )}
    </RoleShell>
  );
};
