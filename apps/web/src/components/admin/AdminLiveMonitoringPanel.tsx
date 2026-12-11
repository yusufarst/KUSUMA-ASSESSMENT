import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { confirmedStaffHandler, runWithStaffConfirmation } from '@/lib/acx/acxClient';
import { SeatingLayoutGrid, type SeatCell } from '@/components/proctor/SeatingLayoutGrid';
import { DeviceRecoveryDialog } from '@/components/recovery/DeviceRecoveryDialog';
import { AttemptGovernanceDialog } from '@/components/proctor/AttemptGovernanceDialog';
import { UnlockAuthorizationCard } from '@/components/unlock/UnlockAuthorizationCard';
import { cancelExamUnlockRpc, issueExamUnlockRpc, type ExamUnlockIssueResponse } from '@/lib/sl6/unlockApi';
import {
  AUDIT_STREAM_OPTIONS,
  UNLOCK_REASON_OPTIONS,
  adminCreateAuditCheckpointRpc,
  adminGetFlaggedEscalationsRpc,
  adminRotateSessionTokenV2Rpc,
  adminVerifyAuditCheckpointsRpc,
  isValidUnlockReason,
  type AuditCheckpointStream,
  type AuditCheckpointVerifyResponse,
  type FlaggedEscalationRow,
} from '@/lib/sl10GovernanceApi';
import {
  Activity,
  CheckSquare,
  History,
  KeyRound,
  LayoutGrid,
  List,
  RotateCcw,
  Search,
  ShieldAlert,
  Smartphone,
  Square,
  StopCircle,
} from 'lucide-react';
import {
  AdminFeedbackBanner,
  LiveRefreshButton,
  TableActionGroup,
} from '@/components/admin/AdminSharedHelpers';
import { useSessionFilterState } from '@/hooks/useSessionFilterState';
import { ConsequenceConfirmDialog } from '@/components/patterns/ConsequenceConfirmDialog';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import { extractAdminErrorInfo } from '@/lib/adminApi';
import {
  adminResetParticipantsBatch,
  adminStopParticipantsBatch,
  fetchAdminCrossRoomMonitoring,
  fetchParticipantAuditTrail,
  type CrossRoomMeta,
  type CrossRoomMonitoringSummary,
  type CrossRoomSessionMeta,
  type LiveAdminMonitoringParticipantRow,
  type ParticipantAuditTrailPayload,
} from '@/lib/adminOperationsApi';
import { comparePhysicalRoomsNumerically } from '@/lib/canonicalSort';
import { resolveMonitoringVisualStatus } from '@/lib/monitoringStatusModel';
import { selectDefaultOfficialSession } from '@/lib/officialSessionSelection';
import {
  clearAllScopedUiStates,
  readScopedUiState,
  writeScopedUiState,
} from '@/lib/scrollPreservation';
import { InsforgeApiError } from '@/lib/insforge';
import { useOptionalAuth } from '@/features/auth/AuthContext';
import { cn } from '@/lib/utils';
import { formatViolationPolicyDisplay } from '@/lib/violationPolicy';

interface AdminLiveMonitoringPanelProps {
  accessToken: string;
  periodId?: string;
}

type AdminSupervisionFilter = 'ALL' | 'HELP' | 'IN_PROGRESS' | 'NOT_STARTED' | 'DONE';

export const AdminLiveMonitoringPanel: React.FC<AdminLiveMonitoringPanelProps> = ({ accessToken, periodId }) => {
  const [sessions, setSessions] = useState<CrossRoomSessionMeta[]>([]);
  const [rooms, setRooms] = useState<CrossRoomMeta[]>([]);
  const [rows, setRows] = useState<LiveAdminMonitoringParticipantRow[]>([]);
  const [summary, setSummary] = useState<CrossRoomMonitoringSummary>({
    total: 0,
    inProgress: 0,
    needsHelp: 0,
    notStarted: 0,
    completed: 0,
    stopped: 0,
    totalViolations: 0,
  });
  const [fetchedAtWib, setFetchedAtWib] = useState<string>('');

  const [filters, updateFilters, resetSessionFilters] = useSessionFilterState(
    periodId ? `admin-live-monitoring-${periodId}` : 'admin-live-monitoring',
    {
      sesiFilter: 'ALL',
      physicalRoomFilter: 'ALL',
      ruangFilter: 'ALL',
      statusFilter: 'ALL',
      searchText: '',
    },
    {
      statusFilter: (v) =>
        v === 'ALL' ||
        v === 'IN_PROGRESS' ||
        v === 'NEED_HELP' ||
        v === 'NOT_STARTED' ||
        v === 'COMPLETED' ||
        v === 'STOPPED',
    }
  );
  const sesiFilter = filters.sesiFilter;
  const hasAutoSelectedSessionRef = useRef<boolean>(false);
  const physicalRoomFilter = filters.physicalRoomFilter;
  const ruangFilter = filters.ruangFilter;
  const statusFilter = filters.statusFilter as AdminSupervisionFilter;
  const searchText = filters.searchText;
  const setSesiFilter = useCallback((v: string) => updateFilters({ sesiFilter: v }), [updateFilters]);
  const setPhysicalRoomFilter = useCallback(
    (v: string) => updateFilters({ physicalRoomFilter: v }),
    [updateFilters]
  );
  const setRuangFilter = useCallback((v: string) => updateFilters({ ruangFilter: v }), [updateFilters]);
  const setStatusFilter = useCallback(
    (v: AdminSupervisionFilter) => updateFilters({ statusFilter: v }),
    [updateFilters]
  );
  const setSearchText = useCallback((v: string) => updateFilters({ searchText: v }), [updateFilters]);
  const [autoRefresh, setAutoRefresh] = useState<boolean>(true);

  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [clientDataStale, setClientDataStale] = useState<boolean>(false);
  const [serverNowMs, setServerNowMs] = useState<number>(() => Date.now());
  const [pageIndex, setPageIndex] = useState<number>(0);
  const PAGE_SIZE = 50;
  const [totalMatching, setTotalMatching] = useState<number>(0);
  const [fromUnifiedRpc, setFromUnifiedRpc] = useState<boolean>(false);
  const [debouncedSearch, setDebouncedSearch] = useState<string>(searchText);
  const auth = useOptionalAuth();
  const scopedCtx = useMemo(
    () => ({
      userId: auth?.session?.userId ?? null,
      role: auth?.session?.role ?? 'ADMIN',
      routeKey: 'admin-live-monitoring',
      sessionId: sesiFilter,
      roomId: ruangFilter,
    }),
    [auth?.session?.role, auth?.session?.userId, ruangFilter, sesiFilter]
  );
  const [seatCols, setSeatCols] = useState<number>(() => readScopedUiState(scopedCtx)?.seatCols ?? 6);
  const [animationsEnabled, setAnimationsEnabled] = useState<boolean>(
    () => readScopedUiState(scopedCtx)?.animationsEnabled ?? true
  );
  const hasRestoredScrollRef = useRef<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);
  const [issuedTokenReceipt, setIssuedTokenReceipt] = useState<{
    nama: string;
    attemptId: string;
    purpose: 'REENTRY' | 'VIOLATION';
    issued: ExamUnlockIssueResponse;
    issuedClientMs: number;
  } | null>(null);
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [unlockReasonCode, setUnlockReasonCode] = useState<string>('PROCTOR_INSPECTION_CLEARED');
  const [unlockReasonNote, setUnlockReasonNote] = useState('');
  const [governanceTarget, setGovernanceTarget] = useState<LiveAdminMonitoringParticipantRow | null>(null);
  const [escalations, setEscalations] = useState<FlaggedEscalationRow[]>([]);
  const [escalationsLoading, setEscalationsLoading] = useState(false);
  const [rotateNewToken, setRotateNewToken] = useState('');
  const [rotateTtlSeconds, setRotateTtlSeconds] = useState('3600');
  const [rotateOverlapSeconds, setRotateOverlapSeconds] = useState('120');
  const [rotateBusy, setRotateBusy] = useState(false);
  const [checkpointStream, setCheckpointStream] = useState<AuditCheckpointStream>('violation');
  const [checkpointVerifyResult, setCheckpointVerifyResult] = useState<AuditCheckpointVerifyResponse | null>(null);
  const [checkpointBusy, setCheckpointBusy] = useState(false);

  // Confirm dialogs state
  const [resetTargets, setResetTargets] = useState<LiveAdminMonitoringParticipantRow[] | null>(null);
  const [allowResetCompleted, setAllowResetCompleted] = useState(false);
  const [resetReason, setResetReason] = useState('Reset bersih oleh Administrator');

  const [stopTargets, setStopTargets] = useState<LiveAdminMonitoringParticipantRow[] | null>(null);
  const [stopReason, setStopReason] = useState('Dihentikan oleh Administrator');

  // Audit trail modal
  const [auditTarget, setAuditTarget] = useState<LiveAdminMonitoringParticipantRow | null>(null);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditTrail, setAuditTrail] = useState<ParticipantAuditTrailPayload | null>(null);
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');
  const [recoveryTarget, setRecoveryTarget] = useState<LiveAdminMonitoringParticipantRow | null>(null);

  const sesiSelectId = useId();
  const ruangSelectId = useId();
  const searchInputId = useId();
  const autoPollId = useId();
  const stopReasonId = useId();
  const resetCompletedCheckId = useId();
  const resetReasonId = useId();

  useEffect(() => {
    const id = window.setTimeout(() => {
      setDebouncedSearch(searchText);
      setPageIndex(0);
    }, 180);
    return () => window.clearTimeout(id);
  }, [searchText]);

  useEffect(() => {
    setPageIndex(0);
  }, [sesiFilter, physicalRoomFilter, ruangFilter, statusFilter]);

  const loadData = useCallback(
    async (silent = false) => {
      if (!silent) {
        if (rows.length === 0) setLoading(true);
        setIsRefreshing(true);
      }
      try {
        const res = await fetchAdminCrossRoomMonitoring(accessToken, {
          periodId,
          sesiId: sesiFilter,
          physicalRoomId: physicalRoomFilter,
          ruangId: ruangFilter,
          statusFilter,
          search: debouncedSearch,
          limit: PAGE_SIZE,
          offset: pageIndex * PAGE_SIZE,
        });
        setSessions(res.sessions);
        setRooms(res.rooms);
        setRows(res.participants);
        setSummary(res.summary);
        setFetchedAtWib(res.fetchedAtWib);
        setTotalMatching(res.totalMatching);
        setFromUnifiedRpc(res.fromUnifiedRpc);
        if (typeof res.serverNowMs === 'number') setServerNowMs(res.serverNowMs);
        setClientDataStale(false);
        setFeedbackError(null);
        if (
          sesiFilter !== 'ALL' &&
          res.sessions.length > 0 &&
          !res.sessions.some((s) => s.sesi_id === sesiFilter)
        ) {
          setSesiFilter('ALL');
        } else if (!hasAutoSelectedSessionRef.current && sesiFilter === 'ALL' && res.sessions.length > 1) {
          hasAutoSelectedSessionRef.current = true;
          const preferredSession = selectDefaultOfficialSession(res.sessions);
          if (preferredSession?.sesi_id) {
            setSesiFilter(preferredSession.sesi_id);
          }
        }
      } catch (err) {
        if (err instanceof InsforgeApiError && (err.status === 401 || err.status === 403 || err.isAuthExpired)) {
          clearAllScopedUiStates();
          setRows([]);
        } else {
          setClientDataStale(true);
        }
        setFeedbackError(extractAdminErrorInfo(err));
      } finally {
        setLoading(false);
        setIsRefreshing(false);
      }
    },
    [accessToken, debouncedSearch, pageIndex, periodId, physicalRoomFilter, rows.length, ruangFilter, sesiFilter, setSesiFilter, statusFilter]
  );

  // Scoped scroll restoration on initial reload when actor + scope still match
  useEffect(() => {
    if (hasRestoredScrollRef.current || loading || rows.length === 0) return;
    hasRestoredScrollRef.current = true;
    const saved = readScopedUiState(scopedCtx);
    if (saved && typeof saved.scrollY === 'number' && saved.scrollY > 0) {
      window.requestAnimationFrame(() => {
        window.scrollTo({ top: saved.scrollY, behavior: 'auto' });
      });
    }
  }, [loading, rows.length, scopedCtx]);

  useEffect(() => {
    let t: number | null = null;
    const onScroll = () => {
      if (t !== null) window.clearTimeout(t);
      t = window.setTimeout(() => {
        writeScopedUiState(scopedCtx, { scrollY: window.scrollY });
      }, 250);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      if (t !== null) window.clearTimeout(t);
      window.removeEventListener('scroll', onScroll);
    };
  }, [scopedCtx]);

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  useEffect(() => {
    if (!autoRefresh) return;
    let cancelled = false;
    let timerId: number | null = null;

    const scheduleNext = () => {
      if (cancelled) return;
      const isHidden = typeof document !== 'undefined' && document.hidden;
      const base = isHidden ? 30_000 : 15_000;
      const jitter = Math.round((Math.random() * 0.3 - 0.15) * base);
      timerId = window.setTimeout(async () => {
        if (!cancelled) {
          await loadData(true);
          scheduleNext();
        }
      }, base + jitter);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [autoRefresh, loadData]);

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

  const filteredRows = useMemo(() => {
    if (fromUnifiedRpc) {
      // Server RPC already filtered & paginated authoritatively
      return rows;
    }
    const q = searchText.trim().toLowerCase();
    return rows.filter((row) => {
      if (physicalRoomFilter !== 'ALL' && row.physical_room_id !== physicalRoomFilter) return false;
      if (
        statusFilter === 'HELP' &&
        !['BLOCKED_VIOLATION', 'GRACE_25S', 'NEED_REENTRY_CODE'].includes(row.status)
      ) {
        return false;
      }
      if (statusFilter === 'IN_PROGRESS' && row.status !== 'IN_PROGRESS') return false;
      if (statusFilter === 'NOT_STARTED' && row.status !== 'NOT_STARTED') return false;
      if (statusFilter === 'DONE' && !['SUBMITTED', 'STOPPED'].includes(row.status)) return false;

      if (!q) return true;
      return (
        row.nama.toLowerCase().includes(q) ||
        row.nis.toLowerCase().includes(q) ||
        row.kelas.toLowerCase().includes(q) ||
        row.mapel.toLowerCase().includes(q) ||
        row.ruang_id.toLowerCase().includes(q) ||
        row.nama_ruang.toLowerCase().includes(q) ||
        (row.nama_ruang_fisik ?? '').toLowerCase().includes(q)
      );
    });
  }, [fromUnifiedRpc, physicalRoomFilter, rows, searchText, statusFilter]);

  const effectiveTotalMatching = fromUnifiedRpc ? totalMatching : filteredRows.length;
  const totalPages = Math.max(1, Math.ceil(effectiveTotalMatching / PAGE_SIZE));
  const visibleRows = useMemo(() => {
    if (fromUnifiedRpc) return filteredRows;
    const start = pageIndex * PAGE_SIZE;
    return filteredRows.slice(start, start + PAGE_SIZE);
  }, [filteredRows, fromUnifiedRpc, pageIndex]);

  const actionableFilteredRows = useMemo(
    () => visibleRows.filter((r) => Boolean(r.attempt_id)),
    [visibleRows]
  );

  const selectedRows = useMemo(
    () => visibleRows.filter((r) => selectedKeys.has(r.rowKey) && Boolean(r.attempt_id)),
    [visibleRows, selectedKeys]
  );

  const seatCells = useMemo<SeatCell[]>(() => {
    return visibleRows.map((r, idx) => {
      const resolved = resolveMonitoringVisualStatus({
        status: r.status,
        attemptStatus: r.attempt_raw_status,
        isBlocked: r.is_blocked,
        isStopped: r.is_stopped,
        pendingReason: r.pending_reason,
        pendingGraceUntil: r.pending_grace_until,
        violationCount: r.violation_count,
        lastHeartbeatAt: r.last_heartbeat_at,
        serverNowMs,
        clientDataStale,
      });
      return {
        key: r.rowKey,
        seatNumber: pageIndex * PAGE_SIZE + idx + 1,
        nama: r.nama,
        kelas: r.kelas,
        groupLabel: `${r.nama_ruang_fisik || r.nama_ruang} (${r.ruang_id})`,
        statusLabel: resolved.shortLabel,
        tone: resolved.tone,
        resolved,
        violationCount: r.violation_count,
      };
    });
  }, [clientDataStale, pageIndex, serverNowMs, visibleRows]);

  const completionPct =
    summary.total > 0
      ? Math.round(((summary.completed + summary.stopped) / summary.total) * 100)
      : 0;

  const toggleSelectRow = (rowKey: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
      return next;
    });
  };

  const selectAllActionable = () => {
    setSelectedKeys(new Set(actionableFilteredRows.map((r) => r.rowKey)));
  };

  const clearSelection = () => setSelectedKeys(new Set());

  const openResetDialog = (targets: LiveAdminMonitoringParticipantRow[]) => {
    if (targets.length === 0) return;
    setAllowResetCompleted(false);
    setResetReason('Reset bersih oleh Administrator');
    setResetTargets(targets);
  };

  const openStopDialog = (targets: LiveAdminMonitoringParticipantRow[]) => {
    if (targets.length === 0) return;
    setStopReason('Dihentikan oleh Administrator');
    setStopTargets(targets);
  };

  const hasCompletedInReset = Boolean(resetTargets?.some((t) => t.is_completed_selesai));

  const executeReset = async () => {
    if (!resetTargets || resetTargets.length === 0 || submitting) return;
    if (hasCompletedInReset && !allowResetCompleted) {
      setFeedbackError({
        title: 'Reset hasil SELESAI memerlukan konfirmasi eksplisit Administrator.',
        hint: 'Buka ulang dialog Reset dan centang kotak konfirmasi izin penghapusan hasil SELESAI terlebih dahulu.',
      });
      setResetTargets(null);
      return;
    }
    const targetsWithAttempt = resetTargets.filter((t) => Boolean(t.attempt_id));
    if (targetsWithAttempt.length === 0) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const res = await adminResetParticipantsBatch(
        accessToken,
        targetsWithAttempt.map((t) => ({ attemptId: t.attempt_id!, nama: t.nama })),
        { reason: resetReason, allowResetCompleted }
      );
      if (res.failed.length > 0) {
        setFeedbackError({
          title: `Reset selesai sebagian (${res.succeeded.length} berhasil, ${res.failed.length} ditolak/gagal).`,
          hint: res.failed[0].message,
        });
      }
      if (res.succeeded.length > 0) {
        setFeedbackSuccess(
          `${res.succeeded.length} peserta berhasil direset. Riwayat pelanggaran terdahulu tetap diarsipkan pada log audit.`
        );
      }
      clearSelection();
      await loadData(false);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
      setResetTargets(null);
    }
  };

  const executeStop = async () => {
    if (!stopTargets || stopTargets.length === 0 || submitting) return;
    if (!stopReason.trim()) {
      setFeedbackError({
        title: 'Alasan penghentian wajib diisi untuk jejak audit.',
        hint: 'Ulangi tindakan Hentikan dan tulis alasan penghentian yang jelas.',
      });
      setStopTargets(null);
      return;
    }
    const targetsWithAttempt = stopTargets.filter((t) => Boolean(t.attempt_id));
    if (targetsWithAttempt.length === 0) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const res = await adminStopParticipantsBatch(
        accessToken,
        targetsWithAttempt.map((t) => ({ attemptId: t.attempt_id!, nama: t.nama })),
        { reason: stopReason }
      );
      if (res.failed.length > 0) {
        setFeedbackError({
          title: `Hentikan selesai sebagian (${res.succeeded.length} berhasil, ${res.failed.length} gagal).`,
          hint: res.failed[0].message,
        });
      }
      if (res.succeeded.length > 0) {
        setFeedbackSuccess(
          `${res.succeeded.length} peserta telah dihentikan paksa (DIBERHENTIKAN) dengan nilai final dari jawaban tersimpan.`
        );
      }
      clearSelection();
      await loadData(false);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
      setStopTargets(null);
    }
  };

  const handleIssueToken = async (row: LiveAdminMonitoringParticipantRow) => {
    if (!row.attempt_id || submitting) return;
    if (!isValidUnlockReason(unlockReasonCode, unlockReasonNote)) {
      setFeedbackError({
        title: 'Alasan buka kunci belum lengkap.',
        hint: 'Pilih alasan terstruktur (dan isi keterangan min. 5 karakter untuk Alasan Terverifikasi Lainnya).',
      });
      return;
    }
    const purpose: 'REENTRY' | 'VIOLATION' =
      row.status === 'BLOCKED_VIOLATION' ? 'VIOLATION' : 'REENTRY';
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const res = await issueExamUnlockRpc(accessToken, {
        attemptId: row.attempt_id,
        purpose,
        reasonCode: unlockReasonCode,
        reasonNote: unlockReasonNote,
      });
      setIssuedTokenReceipt({ nama: row.nama, attemptId: row.attempt_id, purpose, issued: res, issuedClientMs: Date.now() });
      await loadData(false);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleReissueUnlock = async () => {
    const cur = issuedTokenReceipt;
    if (!cur) return;
    if (!isValidUnlockReason(unlockReasonCode, unlockReasonNote)) {
      setFeedbackError({
        title: 'Alasan buka kunci belum lengkap.',
        hint: 'Pilih alasan terstruktur (dan isi keterangan min. 5 karakter untuk Alasan Terverifikasi Lainnya).',
      });
      return;
    }
    setUnlockBusy(true);
    try {
      await runWithStaffConfirmation(
        { kind: 'TOKEN', action: 'Terbitkan ulang kode dan QR buka kunci', target: cur.nama, consequences: ['Kode dan QR sebelumnya langsung tidak berlaku.'] },
        async () => {
          const res = await issueExamUnlockRpc(accessToken, {
            attemptId: cur.attemptId,
            purpose: cur.purpose,
            reasonCode: unlockReasonCode,
            reasonNote: unlockReasonNote,
          });
          setIssuedTokenReceipt({ ...cur, issued: res, issuedClientMs: Date.now() });
        }
      );
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setUnlockBusy(false);
    }
  };

  const handleCancelUnlock = async () => {
    const cur = issuedTokenReceipt;
    if (!cur) return;
    setUnlockBusy(true);
    try {
      const out = await runWithStaffConfirmation(
        {
          kind: 'TOKEN',
          action: 'Batalkan kode dan QR buka kunci',
          target: cur.nama,
          consequences: ['Kode dan QR ini tidak dapat dipakai lagi. Peserta tetap terkunci sampai diterbitkan kode baru.'],
          tone: 'destructive',
        },
        () => cancelExamUnlockRpc(accessToken, cur.attemptId)
      );
      if (out.ran) {
        setIssuedTokenReceipt(null);
        setFeedbackSuccess('Otorisasi buka kunci dibatalkan.');
        await loadData(false);
      }
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setUnlockBusy(false);
    }
  };

  const handleLoadEscalations = async () => {
    setEscalationsLoading(true);
    setFeedbackError(null);
    try {
      const res = await adminGetFlaggedEscalationsRpc(accessToken, {
        sesiId: sesiFilter !== 'ALL' ? sesiFilter : null,
        limit: 50,
      });
      setEscalations(Array.isArray(res.items) ? res.items : []);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setEscalationsLoading(false);
    }
  };

  const handleRotateSessionToken = async () => {
    if (sesiFilter === 'ALL') {
      setFeedbackError({
        title: 'Pilih satu sesi ujian terlebih dahulu.',
        hint: 'Rotasi Kode Masuk Ujian hanya dapat dijalankan pada satu sesi tertentu.',
      });
      return;
    }
    const cleanTok = rotateNewToken.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{4,32}$/.test(cleanTok)) {
      setFeedbackError({
        title: 'Format Kode Masuk Ujian tidak valid.',
        hint: 'Gunakan 4–32 karakter (A–Z, 0–9, - atau _).',
      });
      return;
    }
    const ttlNum = rotateTtlSeconds.trim() ? Math.max(60, Math.min(86_400, Number(rotateTtlSeconds) || 3600)) : null;
    const overlapNum = Math.max(0, Math.min(1800, Number(rotateOverlapSeconds) || 120));
    setRotateBusy(true);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      const out = await adminRotateSessionTokenV2Rpc(accessToken, {
        sesiId: sesiFilter,
        newToken: cleanTok,
        ttlSeconds: ttlNum,
        overlapSeconds: overlapNum,
      });
      setRotateNewToken('');
      setFeedbackSuccess(`Kode Masuk Ujian sesi ${out.sesi_id} dirotasi (jendela transisi ${overlapNum} detik).`);
      await loadData(false);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setRotateBusy(false);
    }
  };

  const handleCreateCheckpoint = async () => {
    setCheckpointBusy(true);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      const res = await adminCreateAuditCheckpointRpc(accessToken, { streamName: checkpointStream });
      setFeedbackSuccess(`Checkpoint log ${checkpointStream} dibuat (${res.record_count ?? 0} entri).`);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setCheckpointBusy(false);
    }
  };

  const handleVerifyCheckpoints = async () => {
    setCheckpointBusy(true);
    setFeedbackError(null);
    try {
      const res = await adminVerifyAuditCheckpointsRpc(accessToken, checkpointStream);
      setCheckpointVerifyResult(res);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setCheckpointBusy(false);
    }
  };

  const handleOpenAuditDetail = async (row: LiveAdminMonitoringParticipantRow) => {
    setAuditTarget(row);
    setAuditLoading(true);
    setAuditTrail(null);
    try {
      const data = await fetchParticipantAuditTrail(accessToken, {
        idSiswa: row.id_siswa,
        sesiId: row.sesi_id,
        paketId: row.paket_id,
      });
      setAuditTrail(data);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
      setAuditTarget(null);
    } finally {
      setAuditLoading(false);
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

      <NativeDialog
        open={Boolean(issuedTokenReceipt)}
        onOpenChange={(open) => !open && setIssuedTokenReceipt(null)}
        title={issuedTokenReceipt?.purpose === 'VIOLATION' ? 'Kode & QR Buka Blokir Pelanggaran' : 'Kode & QR Masuk Lagi'}
        description={`Tunjukkan QR atau bacakan kode kepada ${issuedTokenReceipt?.nama ?? 'peserta'}.`}
        closedBy="any"
      >
        {issuedTokenReceipt && (
          <UnlockAuthorizationCard
            participantName={issuedTokenReceipt.nama}
            issued={issuedTokenReceipt.issued}
            issuedClientMs={issuedTokenReceipt.issuedClientMs}
            busy={unlockBusy}
            onReissue={() => void handleReissueUnlock()}
            onCancel={() => void handleCancelUnlock()}
            onClose={() => setIssuedTokenReceipt(null)}
          />
        )}
      </NativeDialog>

      {/* Summary Bar & Filter Pills */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter status peserta lintas ruang">
            {(
              [
                { id: 'ALL', label: 'Semua Peserta', count: summary.total },
                { id: 'HELP', label: 'Butuh Bantuan', count: summary.needsHelp },
                { id: 'IN_PROGRESS', label: 'Sedang Mengerjakan', count: summary.inProgress },
                { id: 'NOT_STARTED', label: 'Belum Mulai', count: summary.notStarted },
                { id: 'DONE', label: 'Selesai / Dihentikan', count: summary.completed + summary.stopped },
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
                    'inline-flex min-h-[38px] items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
                    active
                      ? 'border-[var(--brand-tint-border)] bg-[var(--brand-tint)] font-semibold text-[var(--brand-primary)] shadow-xs'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--fg-secondary)] hover:bg-[var(--bg-subtle)]'
                  )}
                >
                  <span className="tabular-nums-strict font-bold">{pill.count}</span>
                  <span>{pill.label}</span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--fg-muted)]">
            <span>Pelanggaran total: <strong className="tabular-nums text-[var(--fg-primary)]">{summary.totalViolations}</strong></span>
            {fetchedAtWib && <span role="status">· Sinkron: {fetchedAtWib}</span>}
          </div>
        </div>

        <progress
          className="mas-progress"
          aria-label={`Progres penyelesaian lintas ruang ${completionPct}%`}
          max={100}
          value={completionPct}
        />
      </div>

      <Card className="overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5">
          <div>
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Pemantauan Peserta Lintas Ruang (Live)
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-[var(--fg-muted)]">
              Pantau status pengerjaan peserta lintas ruang secara langsung.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={autoPollId} className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--fg-secondary)]">
              <input
                id={autoPollId}
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
              />
              <span>Auto-segarkan 15d</span>
            </label>
            <LiveRefreshButton loading={isRefreshing} onClick={() => void loadData(false)} />
          </div>
        </div>

        {/* Filters Row */}
        <div className="grid grid-cols-1 gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-3 sm:grid-cols-12 sm:px-5">
          <div className="space-y-1 sm:col-span-4">
            <Label htmlFor={sesiSelectId}>Filter Sesi Ujian</Label>
            <Select
              id={sesiSelectId}
              value={sesiFilter}
              onChange={(e) => {
                hasAutoSelectedSessionRef.current = true;
                setSesiFilter(e.target.value);
              }}
            >
              <option value="ALL">Semua Sesi ({sessions.length})</option>
              {sessions.map((s) => (
                <option key={s.sesi_id} value={s.sesi_id}>
                  {s.nama_sesi} ({s.sesi_id})
                </option>
              ))}
            </Select>
          </div>

          <div className="space-y-1 sm:col-span-3">
            <Label htmlFor={ruangSelectId}>Filter Ruang Fisik / Kelompok</Label>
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
              }}
            >
              <option value="ALL">Semua Ruang</option>
              {distinctPhysicalRooms.length > 0 && (
                <optgroup label={`Ruang Fisik (${distinctPhysicalRooms.length})`}>
                  {distinctPhysicalRooms.map(([pid, pname]) => (
                    <option key={pid} value={`PHYS:${pid}`}>
                      {pname} ({pid})
                    </option>
                  ))}
                </optgroup>
              )}
              <optgroup label={`Kelompok Penempatan (${rooms.length})`}>
                {rooms.map((r) => (
                  <option key={r.ruang_id} value={r.ruang_id}>
                    {r.nama_ruang} ({r.ruang_id})
                  </option>
                ))}
              </optgroup>
            </Select>
          </div>

          <div className="space-y-1 sm:col-span-5">
            <Label htmlFor={searchInputId}>Cari Nama, NIS, Kelas, atau Mapel</Label>
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--fg-muted)]"
                aria-hidden="true"
              />
              <Input
                id={searchInputId}
                type="search"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="Ketik NIS, nama peserta, atau kelas..."
                className="pl-9"
              />
            </div>
          </div>
        </div>

        {/* Structured Unlock Reason Bar */}
        <div className="flex flex-wrap items-end gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2 sm:px-5">
          <div className="min-w-[240px] flex-1 space-y-1">
            <Label htmlFor={`${searchInputId}-unlock-reason`}>Alasan Terstruktur Buka Kunci / Token</Label>
            <Select
              id={`${searchInputId}-unlock-reason`}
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
              <Label htmlFor={`${searchInputId}-unlock-note`}>Keterangan Khusus (Min. 5 Karakter)</Label>
              <Input
                id={`${searchInputId}-unlock-note`}
                value={unlockReasonNote}
                onChange={(e) => setUnlockReasonNote(e.target.value)}
                placeholder="Tuliskan keterangan terverifikasi..."
                maxLength={500}
              />
            </div>
          )}
        </div>

        {/* Bulk Operations Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-2.5 sm:px-5">
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" onClick={selectAllActionable}>
              <CheckSquare className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Pilih Halaman Ini ({actionableFilteredRows.length})</span>
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={clearSelection} disabled={selectedKeys.size === 0}>
              <Square className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Batal Pilih</span>
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-[var(--fg-muted)]" data-testid="admin-selection-scope-indicator">
              Terpilih (halaman ini): <strong className="tabular-nums text-[var(--fg-primary)]">{selectedRows.length}</strong>
              {' · '}
              Cocok total: <strong className="tabular-nums text-[var(--fg-primary)]">{effectiveTotalMatching}</strong>
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={selectedRows.length === 0 || submitting}
              onClick={() => openResetDialog(selectedRows)}
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Reset Terpilih</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={selectedRows.length === 0 || submitting}
              onClick={() => openStopDialog(selectedRows)}
            >
              <StopCircle className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Hentikan Terpilih</span>
            </Button>
            <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5">
              <Button
                type="button"
                size="xs"
                variant={viewMode === 'list' ? 'primary' : 'ghost'}
                aria-pressed={viewMode === 'list'}
                onClick={() => setViewMode('list')}
              >
                <List className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Daftar</span>
              </Button>
              <Button
                type="button"
                size="xs"
                variant={viewMode === 'grid' ? 'primary' : 'ghost'}
                aria-pressed={viewMode === 'grid'}
                onClick={() => setViewMode('grid')}
              >
                <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Denah</span>
              </Button>
            </div>
          </div>
        </div>

        {visibleRows.length === 0 && !loading ? (
          <div className="p-5">
            <GuidedEmptyState
              title="Belum ada peserta ujian sesuai filter"
              explanation="Pastikan peserta sudah ditempatkan pada sesi/ruang yang dipilih atau ubah filter pencarian."
              actionLabel="Tampilkan Semua Peserta"
              onAction={() => {
                resetSessionFilters();
                setPageIndex(0);
              }}
            />
          </div>
        ) : viewMode === 'grid' ? (
          <SeatingLayoutGrid
            seats={seatCells}
            cols={seatCols}
            onColsChange={(nextCols) => {
              setSeatCols(nextCols);
              writeScopedUiState(scopedCtx, { seatCols: nextCols });
            }}
            animationsEnabled={animationsEnabled}
            onAnimationsChange={(nextAnim) => {
              setAnimationsEnabled(nextAnim);
              writeScopedUiState(scopedCtx, { animationsEnabled: nextAnim });
            }}
            clientDataStale={clientDataStale}
            lastUpdatedLabel={fetchedAtWib || null}
            onSelect={(rowKey) => {
              const found = visibleRows.find((r) => r.rowKey === rowKey);
              if (!found) return;
              if (found.attempt_id) {
                setRecoveryTarget(found);
              } else {
                setSearchText(found.nama);
                setViewMode('list');
              }
            }}
          />
        ) : (
          <div className="table-region-wrapper rounded-none border-0" tabIndex={0} role="region" aria-label="Tabel pelaksanaan peserta lintas ruang">
            <table className="mas-responsive-table text-xs">
              <thead>
                <tr>
                  <th scope="col" className="w-10 text-center">
                    <span className="sr-only">Pilih</span>
                  </th>
                  <th scope="col" className="w-10 text-center">
                    No.
                  </th>
                  <th scope="col">Peserta</th>
                  <th scope="col">Sesi, Ruang Fisik &amp; Kelompok</th>
                  <th scope="col">Status &amp; Pelanggaran</th>
                  <th scope="col">Waktu &amp; Aktivitas Server</th>
                  <th scope="col">Aksi</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row, rowIdx) => {
                  const hasAttempt = Boolean(row.attempt_id);
                  const checked = selectedKeys.has(row.rowKey);
                  const resolved = resolveMonitoringVisualStatus({
                    status: row.status,
                    attemptStatus: row.attempt_raw_status,
                    isBlocked: row.is_blocked,
                    isStopped: row.is_stopped,
                    pendingReason: row.pending_reason,
                    pendingGraceUntil: row.pending_grace_until,
                    violationCount: row.violation_count,
                    lastHeartbeatAt: row.last_heartbeat_at,
                    serverNowMs,
                    clientDataStale,
                  });
                  return (
                    <tr key={row.rowKey}>
                      <td data-label="Pilih" className="text-center">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={!hasAttempt}
                          aria-label={`Pilih ${row.nama}`}
                          onChange={() => toggleSelectRow(row.rowKey)}
                        />
                      </td>
                      <td data-label="No." className="text-center font-mono tabular-nums text-[var(--fg-muted)]">
                        {pageIndex * PAGE_SIZE + rowIdx + 1}
                      </td>
                      <th scope="row">
                        <div className="space-y-0.5">
                          <p className="font-semibold text-[var(--fg-primary)]">{row.nama}</p>
                          <p className="text-[11px] tabular-nums-strict text-[var(--fg-muted)]">
                            NIS {row.nis} · {row.kelas}
                          </p>
                        </div>
                      </th>
                      <td data-label="Sesi & Ruang">
                        <div className="space-y-0.5">
                          <p className="font-medium text-[var(--fg-primary)]">{row.mapel}</p>
                          <p className="text-[11px] text-[var(--fg-secondary)]">
                            {row.sesi_id} · {row.nama_ruang_fisik ? `${row.nama_ruang_fisik} (` : ''}
                            {row.nama_ruang} ({row.ruang_id}){row.nama_ruang_fisik ? ')' : ''}
                          </p>
                        </div>
                      </td>
                      <td data-label="Status & Pelanggaran">
                        <div className="space-y-1">
                          <Badge variant={resolved.tone}>{resolved.label}</Badge>
                          <p className="text-[11px] tabular-nums-strict text-[var(--fg-secondary)]">
                            Pelanggaran:{' '}
                            <strong>{formatViolationPolicyDisplay(row.violation_count).thresholdBadge}</strong>{' '}
                            <span className="text-[var(--fg-muted)]">
                              ({formatViolationPolicyDisplay(row.violation_count).unlockBadge})
                            </span>
                            {row.result_score_text ? ` · ${row.result_score_text}` : ''}
                          </p>
                        </div>
                      </td>
                      <td data-label="Waktu & Aktivitas Server">
                        <div className="space-y-0.5 tabular-nums-strict text-[11px] text-[var(--fg-secondary)]">
                          <p>Mulai: {row.started_at_wib ?? 'Belum login'}</p>
                          <p>
                            Aktivitas Terakhir:{' '}
                            {row.last_activity_wib
                              ? `${row.last_activity_wib}${row.last_activity_event ? ` (${row.last_activity_event})` : ''}`
                              : 'Menunggu masuk'}
                          </p>
                        </div>
                      </td>
                      <td data-label="Aksi" className="text-right">
                        <TableActionGroup>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => void handleOpenAuditDetail(row)}
                          >
                            <History className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Log</span>
                          </Button>
                          {hasAttempt && (row.status === 'BLOCKED_VIOLATION' || row.status === 'NEED_REENTRY_CODE') && (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={submitting}
                              onClick={confirmedStaffHandler({ kind: 'TOKEN', action: 'Terbitkan kode masuk ulang peserta', target: row.nama }, () => handleIssueToken(row))}
                            >
                              <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Token</span>
                            </Button>
                          )}
                          {hasAttempt && (
                            <>
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={submitting}
                                onClick={() => setGovernanceTarget(row)}
                              >
                                <span>Tinjau</span>
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={submitting}
                                onClick={() => setRecoveryTarget(row)}
                              >
                                <Smartphone className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>Perangkat</span>
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={submitting}
                                onClick={() => openResetDialog([row])}
                              >
                                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>Reset</span>
                              </Button>
                              {row.status !== 'STOPPED' && row.status !== 'SUBMITTED' && (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="destructive"
                                  disabled={submitting}
                                  onClick={() => openStopDialog([row])}
                                >
                                  <StopCircle className="h-3.5 w-3.5" aria-hidden="true" />
                                  <span>Hentikan</span>
                                </Button>
                              )}
                            </>
                          )}
                        </TableActionGroup>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {totalPages > 1 && (
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5 text-xs text-[var(--fg-secondary)]"
                data-testid="admin-monitoring-pagination"
              >
                <span>
                  Menampilkan {pageIndex * PAGE_SIZE + 1}–{Math.min((pageIndex + 1) * PAGE_SIZE, effectiveTotalMatching)} dari{' '}
                  <strong className="tabular-nums text-[var(--fg-primary)]">{effectiveTotalMatching}</strong> peserta cocok
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={pageIndex <= 0}
                    onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
                  >
                    Sebelumnya
                  </Button>
                  <span className="tabular-nums font-medium text-[var(--fg-primary)]">
                    Halaman {pageIndex + 1} / {totalPages}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={pageIndex + 1 >= totalPages}
                    onClick={() => setPageIndex((p) => Math.min(totalPages - 1, p + 1))}
                  >
                    Berikutnya
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </Card>

      {/* Reset Consequence Confirm Dialog */}
      <ConsequenceConfirmDialog
        open={Boolean(resetTargets)}
        onOpenChange={(v) => {
          if (!v) setResetTargets(null);
        }}
        title={`Reset Bersih ${resetTargets?.length ?? 0} Peserta?`}
        summary="Tindakan ini mengembalikan sesi pengerjaan peserta ke kondisi nol."
        consequences={[
          'Status blokir/hentikan dihapus, hitungan pelanggaran dan kuota token dikembalikan ke 0.',
          'Jawaban sementara/draft dihapus dan hasil status DIBERHENTIKAN dibersihkan.',
          'Seluruh catatan pelanggaran historis tetap dipertahankan di violation_logs bersama entri RESET_ADMIN.',
        ]}
        confirmLabel="Konfirmasi Reset Peserta"
        riskTone="warning"
        onConfirm={() => executeReset()}
        extraContent={
          <div className="space-y-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 text-xs">
            <div className="space-y-1">
              <Label htmlFor={resetReasonId}>Alasan / Catatan Audit Reset</Label>
              <Input
                id={resetReasonId}
                value={resetReason}
                onChange={(e) => setResetReason(e.target.value)}
                placeholder="Mis. Kendala perangkat ruang ujian"
              />
            </div>

            {hasCompletedInReset && (
              <div className="rounded border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] p-2.5 text-[var(--status-danger)]">
                <p className="flex items-center gap-1.5 font-semibold">
                  <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Perhatian: Terdapat peserta berstatus SELESAI dalam pilihan Anda</span>
                </p>
                <label htmlFor={resetCompletedCheckId} className="mt-1.5 flex items-start gap-2 text-[var(--fg-primary)]">
                  <input
                    id={resetCompletedCheckId}
                    type="checkbox"
                    checked={allowResetCompleted}
                    onChange={(e) => setAllowResetCompleted(e.target.checked)}
                  />
                  <span>
                    Konfirmasi eksplisit Admin: izinkan penghapusan hasil SELESAI agar peserta dapat mengulang ujian.
                  </span>
                </label>
              </div>
            )}
          </div>
        }
      />

      {/* Stop Consequence Confirm Dialog */}
      <ConsequenceConfirmDialog
        open={Boolean(stopTargets)}
        onOpenChange={(v) => {
          if (!v) setStopTargets(null);
        }}
        title={`Hentikan Paksa ${stopTargets?.length ?? 0} Peserta?`}
        summary="Peserta tidak dapat mengakses soal lagi setelah dihentikan."
        consequences={[
          'Status kontrol langsung dikunci menjadi DIBERHENTIKAN.',
          'Seluruh jawaban terakhir yang masuk tetap dinilai menggunakan aturan server termasuk soal BS kosong sebagai KOSONG.',
          'Jika sewaktu-waktu diperlukan pembukaan kembali, Admin/Pengawas harus melakukan Reset.',
        ]}
        confirmLabel="Konfirmasi Hentikan Paksa"
        riskTone="destructive"
        onConfirm={() => executeStop()}
        extraContent={
          <div className="space-y-1 text-xs">
            <Label htmlFor={stopReasonId} requiredMark>
              Alasan Penghentian (Wajib untuk Audit)
            </Label>
            <Input
              id={stopReasonId}
              value={stopReason}
              onChange={(e) => setStopReason(e.target.value)}
              placeholder="Mis. Pelanggaran tata tertib ruang"
              required
            />
          </div>
        }
      />

      <details className="mx-4 mb-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 text-xs sm:mx-5">
        <summary className="cursor-pointer font-semibold text-[var(--fg-primary)]">
          Tata Kelola Lanjutan Administrator (Eskalasi Pelanggaran, Rotasi Kode Sesi Terjadwal &amp; Checkpoint Audit)
        </summary>
        <div className="mt-3 space-y-4">
          <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-semibold text-[var(--fg-primary)]">Daftar Eskalasi Pengawas ke Administrator</p>
              <Button type="button" size="xs" variant="outline" disabled={escalationsLoading} onClick={() => void handleLoadEscalations()}>
                {escalationsLoading ? 'Memuat...' : 'Muat Eskalasi'}
              </Button>
            </div>
            {escalations.length === 0 ? (
              <p className="text-[11px] text-[var(--fg-muted)]">Belum ada eskalasi dimuat atau belum ada eskalasi aktif.</p>
            ) : (
              <ul className="max-h-40 space-y-1.5 overflow-y-auto">
                {escalations.map((esc) => (
                  <li key={esc.review_id} className="rounded border border-[var(--border-subtle)] px-2.5 py-1.5">
                    <strong>{esc.nama}</strong> ({esc.kelas}) · {esc.sesi_id || '-'} / {esc.ruang_id || '-'} · <code>{esc.reason_code}</code>
                    <p className="text-[11px] text-[var(--fg-secondary)]">{esc.reason_note}</p>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <p className="font-semibold text-[var(--fg-primary)]">Rotasi Kode Masuk Ujian Terjadwal (Memerlukan Re-Autentikasi Kata Sandi)</p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
              <Input
                aria-label="Kode Masuk Ujian baru"
                value={rotateNewToken}
                onChange={(e) => setRotateNewToken(e.target.value)}
                placeholder="Kode baru (4–32 kar)"
                maxLength={32}
              />
              <Input
                aria-label="Masa berlaku TTL detik"
                type="number"
                min={60}
                max={86400}
                value={rotateTtlSeconds}
                onChange={(e) => setRotateTtlSeconds(e.target.value)}
                placeholder="TTL detik (mis. 3600)"
              />
              <Input
                aria-label="Jendela transisi kode lama detik"
                type="number"
                min={0}
                max={1800}
                value={rotateOverlapSeconds}
                onChange={(e) => setRotateOverlapSeconds(e.target.value)}
                placeholder="Transisi detik (120)"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={rotateBusy}
                onClick={confirmedStaffHandler(
                  {
                    kind: 'TOKEN',
                    action: 'Rotasi Kode Masuk Ujian terjadwal',
                    target: sesiFilter === 'ALL' ? 'Sesi aktif' : sesiFilter,
                    consequences: ['Kode baru langsung aktif dengan masa tenggang kode lama sesuai pengaturan.'],
                  },
                  handleRotateSessionToken
                )}
              >
                Rotasi Kode Sesi
              </Button>
            </div>
          </div>

          <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <p className="font-semibold text-[var(--fg-primary)]">Checkpoint &amp; Verifikasi Rantai Integritas Audit Log</p>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                aria-label="Stream log audit"
                value={checkpointStream}
                onChange={(e) => setCheckpointStream(e.target.value as AuditCheckpointStream)}
              >
                {AUDIT_STREAM_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={checkpointBusy}
                onClick={confirmedStaffHandler(
                  { kind: 'EDIT', action: 'Buat checkpoint integritas log audit', target: checkpointStream },
                  handleCreateCheckpoint
                )}
              >
                Buat Checkpoint
              </Button>
              <Button type="button" size="xs" variant="outline" disabled={checkpointBusy} onClick={() => void handleVerifyCheckpoints()}>
                Verifikasi Rantai
              </Button>
            </div>
            {checkpointVerifyResult && (
              <p className="text-[11px] text-[var(--fg-secondary)]">
                Stream <code>{checkpointVerifyResult.stream_name}</code>: {checkpointVerifyResult.verified ? 'UTUH / TERVERIFIKASI' : 'TERDETEKSI ANOMALI'} ({checkpointVerifyResult.checked_checkpoints} checkpoint).
              </p>
            )}
          </div>
        </div>
      </details>

      {/* Audit Detail Dialog */}
      <DeviceRecoveryDialog
        open={Boolean(recoveryTarget)}
        accessToken={accessToken}
        attemptId={recoveryTarget?.attempt_id ?? null}
        participantName={recoveryTarget?.nama ?? ''}
        onClose={() => setRecoveryTarget(null)}
      />
      <AttemptGovernanceDialog
        open={Boolean(governanceTarget)}
        onOpenChange={(open) => !open && setGovernanceTarget(null)}
        accessToken={accessToken}
        attemptId={governanceTarget?.attempt_id ?? null}
        idSiswa={governanceTarget?.id_siswa ?? ''}
        studentName={governanceTarget?.nama ?? ''}
        sesiId={governanceTarget?.sesi_id ?? ''}
        ruangId={governanceTarget?.ruang_id ?? ''}
        isAdmin
        onActionCompleted={() => void loadData(false)}
      />
      <NativeDialog
        open={Boolean(auditTarget)}
        onOpenChange={(v) => {
          if (!v) setAuditTarget(null);
        }}
        className="mas-dialog-wide"
        title={`Riwayat Pelanggaran & Aktivitas — ${auditTarget?.nama ?? ''}`}
        description={
          auditTarget
            ? `${auditTarget.sesi_id} · ${auditTarget.ruang_id} · ${auditTarget.mapel} (NIS ${auditTarget.nis})`
            : undefined
        }
      >
        {auditLoading ? (
          <p className="py-4 text-xs text-[var(--fg-muted)]">Memuat catatan log audit server...</p>
        ) : auditTrail ? (
          <div className="space-y-4 text-xs">
            <div>
              <h3 className="mb-1.5 font-semibold text-[var(--fg-primary)]">
                Log Pelanggaran &amp; Kontrol ({auditTrail.violations.length})
              </h3>
              {auditTrail.violations.length === 0 ? (
                <p className="text-[var(--fg-muted)]">Belum ada catatan pelanggaran maupun reset.</p>
              ) : (
                <ul className="max-h-48 space-y-1.5 overflow-auto rounded-lg border border-[var(--border-subtle)] p-2.5">
                  {auditTrail.violations.map((v) => (
                    <li key={v.id_pelanggaran} className="border-b border-[var(--border-subtle)] pb-1.5 last:border-b-0 last:pb-0">
                      <span className="font-mono text-[11px] text-[var(--fg-muted)]">{v.waktuWib}</span> ·{' '}
                      <strong className="text-[var(--fg-primary)]">{v.jenis}</strong> ({v.tindakan})
                      <p className="text-[var(--fg-secondary)]">{v.keterangan}</p>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <h3 className="mb-1.5 font-semibold text-[var(--fg-primary)]">
                Log Aktivitas Terakhir ({auditTrail.activities.length})
              </h3>
              {auditTrail.activities.length === 0 ? (
                <p className="text-[var(--fg-muted)]">Belum ada log aktivitas sesi tercatat.</p>
              ) : (
                <ul className="max-h-48 space-y-1 overflow-auto rounded-lg border border-[var(--border-subtle)] p-2.5">
                  {auditTrail.activities.map((a) => (
                    <li key={a.id} className="flex flex-wrap justify-between gap-2 border-b border-[var(--border-subtle)] pb-1 last:border-b-0 last:pb-0">
                      <span>
                        <strong>{a.aktivitas}</strong> — {a.keterangan || '-'}
                      </span>
                      <span className="font-mono text-[11px] text-[var(--fg-muted)]">{a.waktuWib}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="flex justify-end">
              <Button type="button" variant="outline" onClick={() => setAuditTarget(null)}>
                Tutup
              </Button>
            </div>
          </div>
        ) : null}
      </NativeDialog>
    </div>
  );
};
