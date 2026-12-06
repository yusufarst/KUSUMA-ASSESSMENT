import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  CloudOff,
  Flag,
  HelpCircle,
  KeyRound,
  LayoutGrid,
  Maximize2,
  RefreshCw,
  Send,
  ShieldAlert,
  Type,
  X,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { OptionCard } from '@/components/exam/OptionCard';
import { SpecialContentRenderer } from '@/components/exam/SpecialContentRenderer';
import { StatementMatrix } from '@/components/exam/StatementMatrix';
import { RevisionNoticeToast } from '@/components/exam/RevisionNoticeToast';
import { ConsequenceConfirmDialog } from '@/components/patterns/ConsequenceConfirmDialog';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { useLiveAnnouncer } from '@/components/patterns/LiveAnnouncer';
import { SkipLink } from '@/components/patterns/SkipLink';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label } from '@/components/ui/input';
import { NativeSheet } from '@/components/ui/sheet';
import { useAuth } from '@/features/auth/AuthContext';
import { useI18n } from '@/i18n/I18nContext';
import {
  fetchRealtimeEventsRpc,
  finalizeViolationGraceRpc,
  getAttemptQuestionsRpc,
  getAttemptStateRpc,
  redeemProctorTokenRpc,
  releaseViolationGraceRpc,
  reportViolationPendingRpc,
  saveAnswerBatchRpc,
  submitExamAttemptRpc,
  requireSubmissionReceipt,
  syncServerTimeRpc,
} from '@/lib/examApi';
import {
  computeNextPollDelayMs,
  evaluateOutboxBatch,
  makeAttemptControlChannelName,
  type OutboxTelemetry,
} from '@/lib/examOutbox';
import {
  acknowledgeBatchSaved,
  broadcastExamTabMessage,
  buildRpcAnswerPayload,
  clearAttemptData,
  createBlankAnswerValue,
  formatCanonicalLegacyAnswer,
  getAttemptAnswers,
  getAttemptMeta,
  getStorageHealthStatus,
  isStudentAnswerFilled,
  markBatchSyncDelayed,
  markBatchSyncing,
  putLocalAnswerEdit,
  getCachedAttemptQuestions,
  saveCachedAttemptQuestions,
  reconcileServerAndLocalAnswers,
  saveAttemptMeta,
  saveContinuityNonce,
  subscribeExamTabMessages,
  subscribeStorageHealth,
  updateAttemptOutboxCursor,
  updateAttemptPendingSubmit,
  type LocalAnswerRecord,
  type StorageHealthStatus,
} from '@/lib/examStorage';
import {
  getLastFullscreenTransitionMs,
  isCurrentlyFullscreen,
  isFullscreenSupported,
  isStandaloneDisplayMode,
  recordFullscreenTransitionEvent,
  requestExamFullscreen,
  exitExamFullscreen,
} from '@/lib/fullscreen';
import { InsforgeApiError, isAuthRefreshInFlight } from '@/lib/insforge';
import { computeGraceRemainingSeconds, computeRemainingSeconds } from '@/lib/serverClock';
import { signalRevisionNoticeEvents } from '@/lib/sl5/studentNotices';
import { redeemExamUnlockQrRpc } from '@/lib/sl6/unlockApi';
import { LazyUnlockQrScanner as UnlockQrScanner } from '@/components/sl6/LazySl6';
import { cn } from '@/lib/utils';
import type {
  ExamFontSize,
  ExamQuestionFixture,
  ExamScript,
  LiveExamQuestion,
  LiveExamSubmissionResult,
  OverallSaveStatus,
  QuestionAnswerState,
  QuestionType,
  RenderableQuestion,
  StudentAnswerValue,
} from '@/types/domain';

const QUESTION_TYPE_LABELS: Record<QuestionType, string> = {
  PG: 'Pilihan Ganda (Pilih 1)',
  PGK: 'Pilihan Ganda Kompleks (Boleh > 1)',
  BS: 'Benar / Salah',
};

const EXAM_FONT_SIZES: readonly ExamFontSize[] = ['standard', 'medium', 'large'];

function getExamFontStorageKey(userId?: string | null, linkedEntityId?: string | null): string {
  const identity = userId?.trim() || linkedEntityId?.trim() || 'guest';
  return `mas_v4_exam_font_size:${identity}`;
}

function readPersistedExamFontSize(storageKey: string): ExamFontSize {
  if (typeof window === 'undefined') return 'standard';
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw === 'standard' || raw === 'medium' || raw === 'large') return raw;
  } catch {
    // ignore storage restriction
  }
  return 'standard';
}

function extractStatementTexts(q: RenderableQuestion): string[] {
  return [q.opsi_a, q.opsi_b, q.opsi_c, q.opsi_d, q.opsi_e].filter((s) => s.trim() !== '');
}

/** Receipt time in WIB from the server timestamp; '-' when the server did not return one. */
function formatReceiptTimeWib(iso: string | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', dateStyle: 'medium', timeStyle: 'medium' }).format(d);
}

function computeOverallSaveStatus(
  records: Record<string, LocalAnswerRecord>,
  isOnline: boolean,
  isSyncingNow: boolean
): OverallSaveStatus {
  const list = Object.values(records);
  if (isSyncingNow) return 'SYNCING';
  const hasUnsynced = list.some((r) => r.revision > r.serverConfirmedRevision);
  if (!hasUnsynced) return list.some((record) => isStudentAnswerFilled(record.answer)) ? 'SERVER_CONFIRMED' : 'IDLE';
  const hasDelayed = list.some(
    (r) => r.revision > r.serverConfirmedRevision && r.syncState === 'SYNC_DELAYED'
  );
  if (!isOnline || hasDelayed) return 'SYNC_DELAYED';
  return 'LOCAL_SAVED';
}

interface LiveBlockViewState {
  reason: 'REENTRY_REQUIRED' | 'VIOLATION_TOKEN_REQUIRED';
  violationCount: number;
  violationTokensUsed: number;
}

export interface RepresentativeExamPageProps {
  armingDelayMs?: number;
}

export const RepresentativeExamPage: React.FC<RepresentativeExamPageProps> = ({
  armingDelayMs = 10_000,
}) => {
  const { session, logout } = useAuth();
  const { t } = useI18n();
  const { announcePolite } = useLiveAnnouncer();
  const navigate = useNavigate();

  const isLive = Boolean(session?.mode === 'INSFORGE_LIVE' && session?.accessToken);
  const selection = session?.activeAttemptSelection ?? null;
  const liveAttemptId = isLive ? selection?.attemptId ?? null : null;
  const examFontStorageKey = getExamFontStorageKey(session?.userId, session?.linkedEntityId);

  // Shared UI state
  const [currentIdx, setCurrentIdx] = useState(0);
  const [fontSize, setFontSize] = useState<ExamFontSize>(() =>
    readPersistedExamFontSize(examFontStorageKey)
  );
  const [script, setScript] = useState<ExamScript>('latin');
  const [displayDialogOpen, setDisplayDialogOpen] = useState(false);
  const [navSheetOpen, setNavSheetOpen] = useState(false);
  const [submitConfirmOpen, changeSubmitConfirmOpen] = useState(false);
  const [identityConfirmed, setIdentityConfirmed] = useState(false);
  const setSubmitConfirmOpen = useCallback((open: boolean) => {
    setIdentityConfirmed(false);
    changeSubmitConfirmOpen(open);
  }, []);
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);

  useEffect(() => {
    setFontSize(readPersistedExamFontSize(examFontStorageKey));
  }, [examFontStorageKey]);

  const updateFontSize = useCallback(
    (next: ExamFontSize) => {
      setFontSize(next);
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(examFontStorageKey, next);
        } catch {
          // ignore storage restriction
        }
      }
    },
    [examFontStorageKey]
  );

  const stepFontSize = useCallback(
    (delta: -1 | 1) => {
      const currentPos = EXAM_FONT_SIZES.indexOf(fontSize);
      const nextPos = Math.max(0, Math.min(EXAM_FONT_SIZES.length - 1, currentPos + delta));
      updateFontSize(EXAM_FONT_SIZES[nextPos] ?? 'standard');
    },
    [fontSize, updateFontSize]
  );

  // Live exam state
  const [liveLoading, setLiveLoading] = useState<boolean>(true);
  const [liveLoadError, setLiveLoadError] = useState<{ title: string; recovery: string } | null>(null);
  const [liveQuestions, setLiveQuestions] = useState<LiveExamQuestion[]>([]);
  const [liveAnswersById, setLiveAnswersById] = useState<Record<string, LocalAnswerRecord>>({});
  const [attemptMode, setAttemptMode] = useState<'OFFICIAL' | 'PRACTICE'>(selection?.mode ?? 'OFFICIAL');
  const examTitle = selection?.mapel || selection?.namaPaket || 'Ujian Sekolah';
  const sessionDisplayLabel = selection?.sesiId
    ? selection.sesiId.replace(/-[A-Z0-9]{4,12}$/i, '').replace(/^Sesi(\d+)$/i, 'Sesi $1')
    : attemptMode === 'PRACTICE'
      ? 'Latihan Mandiri'
      : 'Ujian Resmi';
  const studentIdentity = [session?.displayName, session?.studentNis ? `NIS ${session.studentNis}` : 'NIS belum tersedia', session?.kelas && `Kelas ${session.kelas}`].filter(Boolean).join(' · ');
  const [deadlineAtIso, setDeadlineAtIso] = useState<string | null>(null);
  const [liveRemainingSeconds, setLiveRemainingSeconds] = useState<number>(3600);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true
  );
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncErrorNotice, setSyncErrorNotice] = useState<string | null>(null);
  const [liveGraceUntilIso, setLiveGraceUntilIso] = useState<string | null>(null);
  const [liveGraceLeft, setLiveGraceLeft] = useState(25);
  const [liveViolationCount, setLiveViolationCount] = useState(0);
  const [liveBlockState, setLiveBlockState] = useState<LiveBlockViewState | null>(null);
  const [pendingUnsyncedDraftsCount, setPendingUnsyncedDraftsCount] = useState(0);
  const [unlockCodeInput, setUnlockCodeInput] = useState('');
  const [unlockSubmitting, setUnlockSubmitting] = useState(false);
  const [unlockError, setUnlockError] = useState<{ title: string; recovery: string } | null>(null);
  const [liveFinalResult, setLiveFinalResult] = useState<LiveExamSubmissionResult | null>(null);
  const [submittingExam, setSubmittingExam] = useState(false);
  const [submitRetryPending, setSubmitRetryPending] = useState(false);
  const [isViolationArmed, setIsViolationArmed] = useState(false);
  const [isFullscreenActive, setIsFullscreenActive] = useState<boolean>(() => isCurrentlyFullscreen());
  const [isStandalone, setIsStandalone] = useState<boolean>(() => isStandaloneDisplayMode());
  const [storageHealth, setStorageHealth] = useState<StorageHealthStatus>(() => getStorageHealthStatus());
  const [siblingTabDetected, setSiblingTabDetected] = useState(false);
  const [siblingTabDismissed, setSiblingTabDismissed] = useState(false);
  const [outboxTelemetryView, setOutboxTelemetryView] = useState<OutboxTelemetry>({
    lastCursorId: 0,
    lastMeasuredRttMs: null,
    avgMeasuredRttMs: null,
    sampleCount: 0,
    consecutiveFailures: 0,
    totalAcceptedEvents: 0,
    totalRejectedEvents: 0,
  });

  const unlockInputId = useId();
  const unlockHelpId = useId();

  // Refs preventing stale closures in background flushes, timers, and listeners
  const latestAnswersRef = useRef<Record<string, LocalAnswerRecord>>({});
  const answerResetAtRef = useRef<string | null>(null);
  const resetCountRef = useRef<number>(0);
  const attemptStatusRef = useRef<'NOT_STARTED' | 'IN_PROGRESS' | 'SUBMITTED' | 'STOPPED' | 'TIMED_OUT'>(
    'IN_PROGRESS'
  );
  const deadlineAtRef = useRef<string | null>(null);
  const outboxCursorRef = useRef<number>(0);
  const seenOutboxIdsRef = useRef<Set<number>>(new Set());
  const outboxTelemetryRef = useRef<OutboxTelemetry>({
    lastCursorId: 0,
    lastMeasuredRttMs: null,
    avgMeasuredRttMs: null,
    sampleCount: 0,
    consecutiveFailures: 0,
    totalAcceptedEvents: 0,
    totalRejectedEvents: 0,
  });
  const tabIdRef = useRef<string>(
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `tab-${Math.random().toString(36).slice(2, 10)}`
  );
  const consecutivePollFailuresRef = useRef<number>(0);
  const lastAuthoritativeReconcileMsRef = useRef<number>(0);
  const lastAutosaveSuccessMsRef = useRef<number>(0);
  const reloadAttemptRef = useRef<(() => Promise<void>) | null>(null);
  const flushDebounceRef = useRef<number | null>(null);
  const isFlushingRef = useRef(false);
  const flushRequestedAgainRef = useRef(false);
  const isSubmittingRef = useRef(false);
  const nextAutoSubmitRetryMsRef = useRef(0);
  const violationInFlightRef = useRef(false);
  const lastViolationTriggerMsRef = useRef(0);
  const lastAuthRefreshFocusSuppressMsRef = useRef(0);
  const isArmedRef = useRef(false);
  const graceFinalizingRef = useRef(false);
  const liveBlockStateRef = useRef<LiveBlockViewState | null>(null);
  const liveFinalResultRef = useRef<LiveExamSubmissionResult | null>(null);
  const liveContextRef = useRef({
    sesiId: selection?.sesiId ?? null,
    paketId: selection?.paketId ?? '',
    ruangId: selection?.ruangId ?? null,
    mode: selection?.mode ?? ('OFFICIAL' as 'OFFICIAL' | 'PRACTICE'),
  });

  useEffect(() => {
    latestAnswersRef.current = liveAnswersById;
  }, [liveAnswersById]);

  useEffect(() => {
    liveBlockStateRef.current = liveBlockState;
  }, [liveBlockState]);

  useEffect(() => {
    liveFinalResultRef.current = liveFinalResult;
  }, [liveFinalResult]);

  useEffect(() => {
    isArmedRef.current = isViolationArmed;
  }, [isViolationArmed]);

  useEffect(() => {
    deadlineAtRef.current = deadlineAtIso;
  }, [deadlineAtIso]);

  useEffect(() => {
    setStorageHealth(getStorageHealthStatus());
    return subscribeStorageHealth(() => {
      setStorageHealth(getStorageHealthStatus());
    });
  }, []);

  useEffect(() => {
    document.title = `${t.student.examBreadcrumb} | ${t.appName}`;
  }, [t.appName, t.student.examBreadcrumb]);

  const handleAuthExpiration = useCallback(
    (msg: string) => {
      logout(msg);
      navigate('/login', { replace: true });
    },
    [logout, navigate]
  );

  const flushDirtyAnswers = useCallback(
    async (options?: { keepalive?: boolean }) => {
      if (!isLive || !session?.accessToken || !liveAttemptId || liveFinalResultRef.current || liveBlockStateRef.current) {
        return;
      }
      if (isFlushingRef.current) {
        flushRequestedAgainRef.current = true;
        return;
      }

      const currentSnapshot = latestAnswersRef.current;
      const dirtyItems = buildRpcAnswerPayload(currentSnapshot, 'CLIENT_AUTOSAVE', true);
      if (dirtyItems.length === 0) return;

      const sentMeta = dirtyItems.map((d) => ({ idSoal: d.id_soal, sentRevision: d.revision }));
      const batchResetAt = answerResetAtRef.current;
      isFlushingRef.current = true;
      void import('@/lib/examMedia')
        .then((m) => m.setExamMediaBackgroundPaused(true))
        .catch(() => undefined);
      setIsSyncing(true);
      setSyncErrorNotice(null);

      try {
        const syncingMap = await markBatchSyncing(liveAttemptId, sentMeta);
        setLiveAnswersById((prev) => ({ ...prev, ...syncingMap }));

        const res = await saveAnswerBatchRpc(session.accessToken, {
          attemptId: liveAttemptId,
          answers: dirtyItems,
          heartbeat: true,
          keepalive: options?.keepalive,
        });

        const serverResetAt = res.answer_reset_at ?? null;
        if (serverResetAt !== (batchResetAt ?? null)) {
          await clearAttemptData(liveAttemptId);
          outboxCursorRef.current = 0;
          seenOutboxIdsRef.current.clear();
          void reloadAttemptRef.current?.();
          return;
        }

        if (res.saved) {
          const savedAtMs = Date.now();
          lastAutosaveSuccessMsRef.current = savedAtMs;
          lastAuthoritativeReconcileMsRef.current = savedAtMs;
          const ackMap = await acknowledgeBatchSaved(liveAttemptId, sentMeta, {
            expectedAnswerResetAt: batchResetAt,
            serverAnswerResetAt: serverResetAt,
          });
          setLiveAnswersById((prev) => {
            const next = { ...prev, ...ackMap };
            latestAnswersRef.current = next;
            return next;
          });
          broadcastExamTabMessage({
            type: 'ANSWERS_UPDATED',
            attemptId: liveAttemptId,
            senderTabId: tabIdRef.current,
            timestampMs: Date.now(),
          });
        } else {
          const delayed = await markBatchSyncDelayed(
            liveAttemptId,
            sentMeta.map((s) => s.idSoal)
          );
          setLiveAnswersById((prev) => {
            const next = { ...prev, ...delayed };
            latestAnswersRef.current = next;
            return next;
          });

          if (res.reason === 'DEADLINE_EXPIRED') {
            setSyncErrorNotice('Waktu ujian telah berakhir pada server; mengumpulkan jawaban akhir...');
          } else if (res.reason === 'BLOCKED' || res.reason === 'STOPPED') {
            setSyncErrorNotice('Sesi dikunci atau dihentikan pengawas. Memeriksa status terbaru...');
            void reloadAttemptRef.current?.();
          } else {
            setSyncErrorNotice('Jawaban aman di perangkat dan menunggu konfirmasi server.');
          }
        }
      } catch (err) {
        if (err instanceof InsforgeApiError && err.isAuthExpired) {
          handleAuthExpiration(err.userMessage);
          return;
        }
        const delayed = await markBatchSyncDelayed(
          liveAttemptId,
          sentMeta.map((s) => s.idSoal)
        );
        setLiveAnswersById((prev) => {
          const next = { ...prev, ...delayed };
          latestAnswersRef.current = next;
          return next;
        });
        setSyncErrorNotice(
          err instanceof InsforgeApiError
            ? err.userMessage
            : 'Koneksi ke server melambat. Jawaban Anda aman tersimpan di perangkat.'
        );
      } finally {
        isFlushingRef.current = false;
        void import('@/lib/examMedia')
          .then((m) => m.setExamMediaBackgroundPaused(isSubmittingRef.current))
          .catch(() => undefined);
        setIsSyncing(false);
        if (flushRequestedAgainRef.current) {
          flushRequestedAgainRef.current = false;
          void flushDirtyAnswers();
        }
      }
    },
    [handleAuthExpiration, isLive, liveAttemptId, session?.accessToken]
  );

  const handleFinalizeGrace = useCallback(
    async (reason = 'GRACE_25S_EXPIRED') => {
      if (!isLive || !session?.accessToken || !liveAttemptId || graceFinalizingRef.current || isSubmittingRef.current) {
        return;
      }
      graceFinalizingRef.current = true;
      try {
        const finalPayload = buildRpcAnswerPayload(latestAnswersRef.current, 'VIOLATION_MERGE', false);
        const res = await finalizeViolationGraceRpc(session.accessToken, {
          attemptId: liveAttemptId,
          reason,
          finalAnswers: finalPayload,
        });

        setLiveGraceUntilIso(null);
        if (typeof res.violation_count === 'number') {
          setLiveViolationCount(res.violation_count);
        }

        if (res.action === 'BLOCKED_NEED_TOKEN') {
          const nextBlock: LiveBlockViewState = {
            reason: 'VIOLATION_TOKEN_REQUIRED',
            violationCount: res.violation_count ?? 1,
            violationTokensUsed: res.violation_tokens_used ?? 0,
          };
          liveBlockStateRef.current = nextBlock;
          setLiveBlockState(nextBlock);
          return;
        }

        if (res.action === 'AUTO_SUBMITTED_STOPPED' && res.result) {
          requireSubmissionReceipt(res.result, liveAttemptId);
          liveFinalResultRef.current = res.result;
          setLiveFinalResult(res.result);
          return;
        }

        if (res.action === 'ALREADY_FINALIZED') {
          const submitted = await submitExamAttemptRpc(session.accessToken, {
            attemptId: liveAttemptId,
            finalAnswers: finalPayload,
            status: 'SELESAI',
          });
          liveFinalResultRef.current = submitted;
          setLiveFinalResult(submitted);
        }
      } catch (err) {
        if (err instanceof InsforgeApiError && err.isAuthExpired) {
          handleAuthExpiration(err.userMessage);
          return;
        }
        setSyncErrorNotice(
          err instanceof InsforgeApiError
            ? err.userMessage
            : 'Gagal menyinkronkan status peringatan ke server.'
        );
      } finally {
        graceFinalizingRef.current = false;
      }
    },
    [handleAuthExpiration, isLive, liveAttemptId, session?.accessToken]
  );

  const handleLiveSubmit = useCallback(
    async (cause: 'MANUAL' | 'TIMEOUT' = 'MANUAL') => {
      if (!isLive || !session?.accessToken || !liveAttemptId || isSubmittingRef.current) {
        return;
      }
      isSubmittingRef.current = true;
      void import('@/lib/examMedia')
        .then((m) => m.setExamMediaBackgroundPaused(true))
        .catch(() => undefined);
      setSubmittingExam(true);
      setSubmitConfirmOpen(false);
      setSubmitRetryPending(false);
      setSyncErrorNotice(null);

      try {
        await updateAttemptPendingSubmit(liveAttemptId, cause);
        const finalAnswers = buildRpcAnswerPayload(latestAnswersRef.current, 'FINAL_SUBMIT', false);
        const res = await submitExamAttemptRpc(session.accessToken, {
          attemptId: liveAttemptId,
          finalAnswers,
          status: 'SELESAI',
        });
        await updateAttemptPendingSubmit(liveAttemptId, null);
        void import('@/lib/examMedia')
          .then((m) =>
            m.purgeUnauthorizedMediaCache({
              activeUserId: session.userId,
              activeAttemptId: null,
            })
          )
          .catch(() => undefined);
        liveFinalResultRef.current = res;
        attemptStatusRef.current = 'SUBMITTED';
        setLiveFinalResult(res);
        setSubmitRetryPending(false);
        void exitExamFullscreen();
        broadcastExamTabMessage({
          type: 'ATTEMPT_FINALIZED',
          attemptId: liveAttemptId,
          senderTabId: tabIdRef.current,
          timestampMs: Date.now(),
        });
      } catch (err) {
        if (err instanceof InsforgeApiError && err.isAuthExpired) {
          handleAuthExpiration(err.userMessage);
          return;
        }
        if (cause === 'TIMEOUT') {
          nextAutoSubmitRetryMsRef.current = Date.now() + 8000;
        }
        setSubmitRetryPending(true);
        setSyncErrorNotice(
          cause === 'TIMEOUT'
            ? 'Waktu ujian berakhir namun jaringan belum stabil. Jawaban tetap tersimpan di perangkat — tekan Coba Kirim Ulang.'
            : err instanceof InsforgeApiError
              ? err.userMessage
              : 'Pengumpulan ujian tertunda karena jaringan. Jawaban lokal tetap aman; silakan tekan Kumpulkan lagi.'
        );
      } finally {
        setSubmittingExam(false);
        isSubmittingRef.current = false;
        void import('@/lib/examMedia')
          .then((m) => m.setExamMediaBackgroundPaused(isFlushingRef.current))
          .catch(() => undefined);
      }
    },
    [handleAuthExpiration, isLive, liveAttemptId, session?.accessToken, session?.userId, setSubmitConfirmOpen]
  );

  const loadLiveAttempt = useCallback(async () => {
    if (!isLive || !session?.accessToken || !liveAttemptId) {
      if (isLive) {
        setLiveLoading(false);
        setLiveLoadError({
          title: 'Sesi pengerjaan ujian tidak dipilih.',
          recovery: 'Kembali ke Beranda Siswa untuk memilih Ujian Resmi atau Latihan Mandiri Anda.',
        });
      }
      return;
    }

    if (liveFinalResultRef.current) {
      setLiveLoading(false);
      return;
    }

    setLiveLoading(true);
    setLiveLoadError(null);

    try {
      const state = await getAttemptStateRpc(session.accessToken, liveAttemptId);
      setAttemptMode(state.mode);
      attemptStatusRef.current = state.status;
      lastAuthoritativeReconcileMsRef.current = Date.now();
      const prevMeta = await getAttemptMeta(liveAttemptId);
      const isCleanResetFromMeta =
        prevMeta !== null &&
        ((state.reset_count ?? 0) > (prevMeta.resetCount ?? 0) ||
          (Boolean(state.answer_reset_at) && prevMeta.answerResetAt !== state.answer_reset_at));
      if (isCleanResetFromMeta) {
        outboxCursorRef.current = 0;
        seenOutboxIdsRef.current.clear();
      } else if (prevMeta && typeof prevMeta.outboxCursor === 'number' && prevMeta.outboxCursor > outboxCursorRef.current) {
        outboxCursorRef.current = prevMeta.outboxCursor;
      }

      answerResetAtRef.current = state.answer_reset_at ?? null;
      resetCountRef.current = state.reset_count ?? 0;
      liveContextRef.current = {
        sesiId: state.sesi_id,
        paketId: state.paket_id,
        ruangId: state.ruang_id,
        mode: state.mode,
      };
      deadlineAtRef.current = state.deadline_at;
      setDeadlineAtIso(state.deadline_at);
      if (state.deadline_at) {
        setLiveRemainingSeconds(computeRemainingSeconds(state.deadline_at));
      }
      setLiveViolationCount(state.violation_state.violation_count ?? 0);

      // Inspect IndexedDB & in-memory records before finalized or blocked early-return so local drafts are never forgotten
      const measurePendingLocalDrafts = async (): Promise<number> => {
        try {
          const persistedMap = await getAttemptAnswers(liveAttemptId);
          const merged = new Map<string, LocalAnswerRecord>();
          for (const rec of Object.values(persistedMap)) {
            merged.set(rec.idSoal, rec);
          }
          for (const rec of Object.values(latestAnswersRef.current)) {
            const prev = merged.get(rec.idSoal);
            if (!prev || rec.revision > prev.revision) {
              merged.set(rec.idSoal, rec);
            }
          }
          let count = 0;
          for (const rec of merged.values()) {
            if (rec.revision > rec.serverConfirmedRevision) count += 1;
          }
          return count;
        } catch {
          return Object.values(latestAnswersRef.current).filter(
            (r) => r.revision > r.serverConfirmedRevision
          ).length;
        }
      };

      // Finalized or stopped on server
      if (
        state.status === 'SUBMITTED' ||
        state.status === 'STOPPED' ||
        state.status === 'TIMED_OUT' ||
        state.violation_state.is_stopped
      ) {
        const unsyncedCount = await measurePendingLocalDrafts();
        setPendingUnsyncedDraftsCount(unsyncedCount);
        const res = await submitExamAttemptRpc(session.accessToken, {
          attemptId: liveAttemptId,
          finalAnswers: [],
          status: 'SELESAI',
        });
        liveFinalResultRef.current = res;
        setLiveFinalResult(res);
        setLiveLoading(false);
        return;
      }

      // Not started or reset cleanly by Proctor/Admin -> clear stale local draft & guide student to Readiness
      if (state.status === 'NOT_STARTED') {
        await clearAttemptData(liveAttemptId);
        setPendingUnsyncedDraftsCount(0);
        outboxCursorRef.current = 0;
        seenOutboxIdsRef.current.clear();
        latestAnswersRef.current = {};
        setLiveAnswersById({});
        liveBlockStateRef.current = null;
        setLiveBlockState(null);
        setLiveGraceUntilIso(null);
        broadcastExamTabMessage({
          type: 'ATTEMPT_RESET',
          attemptId: liveAttemptId,
          senderTabId: tabIdRef.current,
          timestampMs: Date.now(),
        });
        setLiveLoading(false);
        setLiveLoadError({
          title:
            (state.reset_count ?? 0) > 0
              ? 'Ujian telah diulang dari awal (reset) oleh pengawas.'
              : 'Sesi ujian Anda belum dimulai.',
          recovery:
            'Seluruh jawaban sebelumnya telah dibersihkan dengan aman. Silakan kembali ke Halaman Persiapan Ujian untuk memulai kembali.',
        });
        return;
      }

      // Blocked waiting for Proctor token
      if (state.violation_state.is_blocked) {
        const unsyncedCount = await measurePendingLocalDrafts();
        setPendingUnsyncedDraftsCount(unsyncedCount);
        const nextBlock: LiveBlockViewState = {
          reason:
            state.violation_state.pending_reason === 'VIOLATION_TOKEN_REQUIRED'
              ? 'VIOLATION_TOKEN_REQUIRED'
              : 'REENTRY_REQUIRED',
          violationCount: state.violation_state.violation_count ?? 0,
          violationTokensUsed: state.violation_state.violation_tokens_used ?? 0,
        };
        liveBlockStateRef.current = nextBlock;
        setLiveBlockState(nextBlock);
        setLiveLoading(false);
        return;
      }
      setPendingUnsyncedDraftsCount(0);

      // Expired 25s grace period awaiting finalization
      if (state.violation_state.pending_grace_until) {
        const left = computeGraceRemainingSeconds(state.violation_state.pending_grace_until);
        if (left <= 0) {
          await handleFinalizeGrace('GRACE_EXPIRED_ON_RELOAD');
          setLiveLoading(false);
          return;
        }
        setLiveGraceUntilIso(state.violation_state.pending_grace_until);
        setLiveGraceLeft(left);
      } else {
        setLiveGraceUntilIso(null);
      }

      // Single-fetch question hydration: reuse valid IndexedDB snapshot on resume/refresh
      const cachedSnap = prevMeta
        ? await getCachedAttemptQuestions({
            attemptId: liveAttemptId,
            idSiswa: session.linkedEntityId,
            userId: session.userId,
            paketId: state.paket_id,
            resetCount: state.reset_count ?? 0,
            answerResetAt: state.answer_reset_at ?? null,
          })
        : null;

      let qData: Awaited<ReturnType<typeof getAttemptQuestionsRpc>>;
      if (cachedSnap) {
        qData = {
          attempt_id: liveAttemptId,
          mode: state.mode,
          paket_id: state.paket_id,
          started_at: state.started_at ?? cachedSnap.startedAt,
          deadline_at: state.deadline_at ?? cachedSnap.deadlineAt,
          answer_reset_at: state.answer_reset_at ?? null,
          reset_count: state.reset_count ?? 0,
          server_now: state.server_now,
          questions: cachedSnap.questions,
          saved_answers: [],
        };
      } else {
        qData = await getAttemptQuestionsRpc(session.accessToken, liveAttemptId);
        lastAuthoritativeReconcileMsRef.current = Date.now();
        await saveCachedAttemptQuestions({
          attemptId: liveAttemptId,
          idSiswa: session.linkedEntityId,
          userId: session.userId,
          paketId: qData.paket_id,
          resetCount: qData.reset_count ?? 0,
          answerResetAt: qData.answer_reset_at ?? null,
          questions: qData.questions,
          startedAt: qData.started_at ?? null,
          deadlineAt: qData.deadline_at ?? null,
          cachedAtMs: Date.now(),
        });
      }
      setLiveQuestions(qData.questions);
      setAttemptMode(qData.mode);
      if (qData.deadline_at) {
        setDeadlineAtIso(qData.deadline_at);
        setLiveRemainingSeconds(computeRemainingSeconds(qData.deadline_at));
      }

      const statementCounts = qData.questions.map((q) => ({
        id_soal: q.id_soal,
        jenis_soal: q.jenis_soal,
        statementCount: q.jenis_soal === 'BS' ? Math.max(1, extractStatementTexts(q).length) : 3,
      }));

      const reconciled = await reconcileServerAndLocalAnswers({
        attemptId: liveAttemptId,
        questions: statementCounts,
        serverSavedAnswers: qData.saved_answers,
        serverAnswerResetAt: qData.answer_reset_at,
        serverResetCount: qData.reset_count,
      });

      await saveAttemptMeta({
        attemptId: liveAttemptId,
        idSiswa: session.linkedEntityId,
        mode: qData.mode,
        sesiId: state.sesi_id,
        paketId: qData.paket_id,
        mapel: selection?.mapel || qData.paket_id,
        namaPaket: selection?.namaPaket || qData.paket_id,
        ruangId: state.ruang_id,
        continuityNonce: prevMeta?.continuityNonce ?? null,
        answerResetAt: qData.answer_reset_at ?? null,
        resetCount: qData.reset_count ?? 0,
        outboxCursor: outboxCursorRef.current,
        pendingFinalSubmit: prevMeta?.pendingFinalSubmit ?? null,
        startedAt: qData.started_at ?? null,
        deadlineAt: qData.deadline_at ?? null,
        updatedAtMs: Date.now(),
      });

      void import('@/lib/examMedia')
        .then((m) =>
          m.purgeUnauthorizedMediaCache({
            activeUserId: session.userId,
            activeAttemptId: liveAttemptId,
          })
        )
        .catch(() => undefined);

      latestAnswersRef.current = reconciled.recordsBySoal;
      liveBlockStateRef.current = null;
      setLiveAnswersById(reconciled.recordsBySoal);
      setLiveBlockState(null);
      setLiveLoading(false);

      if (reconciled.resetDetected) {
        broadcastExamTabMessage({
          type: 'ATTEMPT_RESET',
          attemptId: liveAttemptId,
          senderTabId: tabIdRef.current,
          timestampMs: Date.now(),
        });
      }

      if (reconciled.pendingFlushCount > 0) {
        void flushDirtyAnswers();
      }
      if (prevMeta?.pendingFinalSubmit) {
        void handleLiveSubmit(prevMeta.pendingFinalSubmit);
      }
    } catch (err) {
      if (err instanceof InsforgeApiError && err.isAuthExpired) {
        setLiveLoading(false);
        handleAuthExpiration(err.userMessage);
        return;
      }

      // Offline reload fallback: hydrate attempt & questions cleanly from IndexedDB if cached locally for the same student
      try {
        const [cachedMeta, cachedSnap] = await Promise.all([
          getAttemptMeta(liveAttemptId),
          getCachedAttemptQuestions({
            attemptId: liveAttemptId,
            idSiswa: session.linkedEntityId,
            userId: session.userId,
            paketId: selection?.paketId || undefined,
          }),
        ]);
        const metaMatchesStudent = Boolean(
          cachedMeta &&
            (!cachedMeta.idSiswa ||
              !session.linkedEntityId ||
              cachedMeta.idSiswa === session.linkedEntityId)
        );
        if (cachedMeta && metaMatchesStudent && cachedSnap && cachedSnap.questions.length > 0) {
          answerResetAtRef.current = cachedMeta.answerResetAt ?? cachedSnap.answerResetAt ?? null;
          setAttemptMode(cachedMeta.mode);
          setLiveQuestions(cachedSnap.questions);
          const fallbackDeadline = cachedMeta.deadlineAt ?? cachedSnap.deadlineAt;
          if (fallbackDeadline) {
            setDeadlineAtIso(fallbackDeadline);
            setLiveRemainingSeconds(computeRemainingSeconds(fallbackDeadline));
          }
          const statementCounts = cachedSnap.questions.map((q) => ({
            id_soal: q.id_soal,
            jenis_soal: q.jenis_soal,
            statementCount: q.jenis_soal === 'BS' ? Math.max(1, extractStatementTexts(q).length) : 3,
          }));
          const reconciled = await reconcileServerAndLocalAnswers({
            attemptId: liveAttemptId,
            questions: statementCounts,
            serverSavedAnswers: [],
            serverAnswerResetAt: cachedMeta.answerResetAt ?? cachedSnap.answerResetAt ?? null,
            serverResetCount: cachedMeta.resetCount ?? cachedSnap.resetCount ?? 0,
          });
          latestAnswersRef.current = reconciled.recordsBySoal;
          liveBlockStateRef.current = null;
          setLiveAnswersById(reconciled.recordsBySoal);
          setLiveBlockState(null);
          setLiveLoadError(null);
          setSyncErrorNotice(
            'Mode Luring — Soal dan jawaban tersimpan di perangkat dipulihkan. Jawaban akan tersinkron saat internet kembali.'
          );
          setLiveLoading(false);
          return;
        }
      } catch {
        // Proceed to standard error display when local fallback is unavailable
      }

      setLiveLoading(false);
      if (err instanceof InsforgeApiError) {
        setLiveLoadError({ title: err.userMessage, recovery: err.recoveryHint });
      } else {
        setLiveLoadError({
          title: 'Gagal memuat soal ujian dari server.',
          recovery: 'Periksa koneksi internet Anda lalu tekan Muat Ulang Soal.',
        });
      }
    }
  }, [
    flushDirtyAnswers,
    handleAuthExpiration,
    handleFinalizeGrace,
    handleLiveSubmit,
    isLive,
    liveAttemptId,
    selection?.mapel,
    selection?.namaPaket,
    selection?.paketId,
    session?.accessToken,
    session?.linkedEntityId,
    session?.userId,
  ]);

  useEffect(() => {
    reloadAttemptRef.current = loadLiveAttempt;
  }, [loadLiveAttempt]);

  // Initial load for live exam
  useEffect(() => {
    if (isLive) {
      void loadLiveAttempt();
    }
  }, [isLive, loadLiveAttempt]);

  // Bounded image prefetch (`currentIdx + 1..2`), pausing cleanly while autosave/submit is running
  useEffect(() => {
    if (
      !isLive ||
      !session?.accessToken ||
      !session?.userId ||
      !liveAttemptId ||
      liveQuestions.length === 0
    ) {
      return;
    }
    const nextSlice = liveQuestions.slice(currentIdx + 1, currentIdx + 3);
    if (nextSlice.length === 0) return;
    const htmlSnippets: string[] = [];
    for (const q of nextSlice) {
      htmlSnippets.push(
        q.pertanyaan_html ?? '',
        q.opsi_a ?? '',
        q.opsi_b ?? '',
        q.opsi_c ?? '',
        q.opsi_d ?? '',
        q.opsi_e ?? ''
      );
    }
    const accessToken = session.accessToken;
    const userId = session.userId;
    void import('@/lib/examMedia')
      .then((m) =>
        m.prefetchExamQuestionImages({
          htmlSnippets,
          accessToken,
          scope: { userId, attemptId: liveAttemptId },
        })
      )
      .catch(() => undefined);
  }, [
    currentIdx,
    isLive,
    liveAttemptId,
    liveQuestions,
    session?.accessToken,
    session?.userId,
  ]);

  // Network online/offline listeners, pagehide keepalive flush, & cross-tab BroadcastChannel sync
  useEffect(() => {
    if (!isLive || !liveAttemptId) return;

    const handleOnline = () => {
      setIsOnline(true);
      if (session?.accessToken) {
        void syncServerTimeRpc(session.accessToken).catch(() => undefined);
        void getAttemptStateRpc(session.accessToken, liveAttemptId)
          .then(async (state) => {
            const detectedCleanReset =
              resetCountRef.current < (state.reset_count ?? 0) ||
              (Boolean(state.answer_reset_at) && answerResetAtRef.current !== state.answer_reset_at);
            if (detectedCleanReset) {
              liveFinalResultRef.current = null;
              liveBlockStateRef.current = null;
              outboxCursorRef.current = 0;
              seenOutboxIdsRef.current.clear();
              await clearAttemptData(liveAttemptId);
              await reloadAttemptRef.current?.();
              return;
            }
            if (
              state.status === 'SUBMITTED' ||
              state.status === 'STOPPED' ||
              state.status === 'TIMED_OUT' ||
              state.violation_state.is_stopped ||
              state.violation_state.is_blocked
            ) {
              await reloadAttemptRef.current?.();
              return;
            }
            await flushDirtyAnswers();
            if (submitRetryPending && !isSubmittingRef.current && !liveFinalResultRef.current) {
              await handleLiveSubmit(
                deadlineAtRef.current && computeRemainingSeconds(deadlineAtRef.current) <= 0 ? 'TIMEOUT' : 'MANUAL'
              );
            }
          })
          .catch(() => {
            void flushDirtyAnswers();
          });
      }
    };
    const handleOffline = () => {
      setIsOnline(false);
      setSyncErrorNotice('Jaringan terputus. Jawaban Anda tetap aman tersimpan di perangkat.');
    };
    const handlePageHide = () => {
      void flushDirtyAnswers({ keepalive: true });
      broadcastExamTabMessage({
        type: 'TAB_CLOSED',
        attemptId: liveAttemptId,
        senderTabId: tabIdRef.current,
        timestampMs: Date.now(),
      });
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('pagehide', handlePageHide);

    broadcastExamTabMessage({
      type: 'TAB_OPEN',
      attemptId: liveAttemptId,
      senderTabId: tabIdRef.current,
      timestampMs: Date.now(),
    });

    const unsubTabs = subscribeExamTabMessages(liveAttemptId, tabIdRef.current, (msg) => {
      if (msg.type === 'TAB_OPEN' || msg.type === 'TAB_HEARTBEAT') {
        setSiblingTabDetected(true);
        if (msg.type === 'TAB_OPEN') {
          broadcastExamTabMessage({
            type: 'TAB_HEARTBEAT',
            attemptId: liveAttemptId,
            senderTabId: tabIdRef.current,
            timestampMs: Date.now(),
          });
        }
      } else if (msg.type === 'ANSWERS_UPDATED') {
        setSiblingTabDetected(true);
        void getAttemptAnswers(liveAttemptId).then((stored) => {
          setLiveAnswersById((prev) => {
            const merged = { ...prev };
            for (const [idSoal, rec] of Object.entries(stored)) {
              const cur = merged[idSoal];
              if (!cur || rec.revision > cur.revision || (rec.revision === cur.revision && rec.serverConfirmedRevision > cur.serverConfirmedRevision)) {
                merged[idSoal] = rec;
              }
            }
            latestAnswersRef.current = merged;
            return merged;
          });
        });
      } else if (msg.type === 'ATTEMPT_RESET' || msg.type === 'ATTEMPT_FINALIZED') {
        void reloadAttemptRef.current?.();
      }
    });

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('pagehide', handlePageHide);
      unsubTabs();
    };
  }, [flushDirtyAnswers, handleLiveSubmit, isLive, liveAttemptId, session?.accessToken, submitRetryPending]);

  // Live server-authoritative countdown & auto-timeout enforcement
  useEffect(() => {
    if (!isLive || liveLoading || liveFinalResult || !deadlineAtIso) return;
    const tick = () => {
      const rem = computeRemainingSeconds(deadlineAtIso);
      setLiveRemainingSeconds(rem);
      if (
        rem <= 0 &&
        !liveBlockState &&
        !isSubmittingRef.current &&
        Date.now() >= nextAutoSubmitRetryMsRef.current
      ) {
        void handleLiveSubmit('TIMEOUT');
      }
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [deadlineAtIso, handleLiveSubmit, isLive, liveBlockState, liveFinalResult, liveLoading]);

  // Adaptive cursor-based outbox poller + authoritative server reconciliation
  useEffect(() => {
    if (!isLive || !session?.accessToken || !liveAttemptId || liveFinalResult || liveLoading) return;

    let cancelled = false;
    let pollTimeoutId: number | null = null;
    const channelName = makeAttemptControlChannelName(liveAttemptId);

    const reconcileAuthoritativeState = async () => {
      if (cancelled || !session?.accessToken) return;
      lastAuthoritativeReconcileMsRef.current = Date.now();
      const state = await getAttemptStateRpc(session.accessToken, liveAttemptId);
      if (cancelled) return;

      attemptStatusRef.current = state.status;
      if (state.deadline_at) {
        deadlineAtRef.current = state.deadline_at;
        setDeadlineAtIso(state.deadline_at);
        setLiveRemainingSeconds(computeRemainingSeconds(state.deadline_at));
      }
      setLiveViolationCount(state.violation_state.violation_count ?? 0);

      const detectedCleanReset =
        resetCountRef.current < (state.reset_count ?? 0) ||
        (Boolean(state.answer_reset_at) && answerResetAtRef.current !== state.answer_reset_at);

      if (detectedCleanReset) {
        liveFinalResultRef.current = null;
        liveBlockStateRef.current = null;
        outboxCursorRef.current = 0;
        seenOutboxIdsRef.current.clear();
        await clearAttemptData(liveAttemptId);
        await loadLiveAttempt();
        return;
      }

      if (
        state.status === 'SUBMITTED' ||
        state.status === 'STOPPED' ||
        state.status === 'TIMED_OUT' ||
        state.violation_state.is_stopped
      ) {
        try {
          const persistedMap = await getAttemptAnswers(liveAttemptId);
          const merged = new Map<string, LocalAnswerRecord>();
          for (const rec of Object.values(persistedMap)) merged.set(rec.idSoal, rec);
          for (const rec of Object.values(latestAnswersRef.current)) {
            const prev = merged.get(rec.idSoal);
            if (!prev || rec.revision > prev.revision) merged.set(rec.idSoal, rec);
          }
          let unsynced = 0;
          for (const rec of merged.values()) {
            if (rec.revision > rec.serverConfirmedRevision) unsynced += 1;
          }
          setPendingUnsyncedDraftsCount(unsynced);
        } catch {
          // Ignore storage inspection fallback
        }
        const res = await submitExamAttemptRpc(session.accessToken, {
          attemptId: liveAttemptId,
          finalAnswers: [],
          status: 'SELESAI',
        });
        liveFinalResultRef.current = res;
        setLiveFinalResult(res);
        return;
      }

      if (state.violation_state.is_blocked && !liveBlockStateRef.current) {
        try {
          const persistedMap = await getAttemptAnswers(liveAttemptId);
          const merged = new Map<string, LocalAnswerRecord>();
          for (const rec of Object.values(persistedMap)) merged.set(rec.idSoal, rec);
          for (const rec of Object.values(latestAnswersRef.current)) {
            const prev = merged.get(rec.idSoal);
            if (!prev || rec.revision > prev.revision) merged.set(rec.idSoal, rec);
          }
          let unsynced = 0;
          for (const rec of merged.values()) {
            if (rec.revision > rec.serverConfirmedRevision) unsynced += 1;
          }
          setPendingUnsyncedDraftsCount(unsynced);
        } catch {
          // Ignore storage inspection fallback
        }
        const nextBlock: LiveBlockViewState = {
          reason:
            state.violation_state.pending_reason === 'VIOLATION_TOKEN_REQUIRED'
              ? 'VIOLATION_TOKEN_REQUIRED'
              : 'REENTRY_REQUIRED',
          violationCount: state.violation_state.violation_count ?? 0,
          violationTokensUsed: state.violation_state.violation_tokens_used ?? 0,
        };
        liveBlockStateRef.current = nextBlock;
        setLiveBlockState(nextBlock);
      } else if (!state.violation_state.is_blocked && liveBlockStateRef.current) {
        liveBlockStateRef.current = null;
        setPendingUnsyncedDraftsCount(0);
        await loadLiveAttempt();
      }

      if (Object.values(latestAnswersRef.current).some((r) => r.revision > r.serverConfirmedRevision)) {
        void flushDirtyAnswers();
      }
    };

    const runOutboxTick = async (forceFallbackReconcile = false) => {
      if (cancelled || !session?.accessToken) return;
      // Pause background polling cleanly while active autosave flush or final submit holds priority
      if (!forceFallbackReconcile && (isFlushingRef.current || isSubmittingRef.current)) {
        if (!cancelled) {
          pollTimeoutId = window.setTimeout(() => {
            void runOutboxTick(false);
          }, 1500);
        }
        return;
      }
      const nowTickMs = Date.now();
      const recentAutosaveMs = nowTickMs - lastAutosaveSuccessMsRef.current;
      const sinceReconcileMs = nowTickMs - lastAuthoritativeReconcileMsRef.current;
      if (
        !forceFallbackReconcile &&
        !liveBlockStateRef.current &&
        consecutivePollFailuresRef.current === 0 &&
        recentAutosaveMs < 12_000 &&
        sinceReconcileMs < 20_000
      ) {
        if (!cancelled) {
          const nextSkipDelay = computeNextPollDelayMs({
            consecutiveFailures: 0,
            isHidden: typeof document !== 'undefined' ? document.hidden : false,
          });
          pollTimeoutId = window.setTimeout(() => {
            void runOutboxTick(false);
          }, nextSkipDelay);
        }
        return;
      }
      try {
        const outboxRes = await fetchRealtimeEventsRpc(session.accessToken, {
          channelName,
          afterId: outboxCursorRef.current,
          limit: 50,
        });
        if (cancelled) return;
        // F30: a new `question_revised` event only hints the notice toast to re-fetch (server stays authoritative).
        signalRevisionNoticeEvents(liveAttemptId, outboxRes.events);

        consecutivePollFailuresRef.current = 0;
        const evalResult = evaluateOutboxBatch({
          events: outboxRes.events ?? [],
          expectedChannel: channelName,
          currentCursorId: outboxCursorRef.current,
          seenEventIds: seenOutboxIdsRef.current,
          currentSnapshot: {
            attemptId: liveAttemptId,
            status: attemptStatusRef.current,
            resetCount: resetCountRef.current,
            answerResetAt: answerResetAtRef.current,
            deadlineAt: deadlineAtRef.current,
            isBlocked: Boolean(liveBlockStateRef.current),
            isStopped: attemptStatusRef.current === 'STOPPED',
          },
        });

        if (evalResult.nextCursorId > outboxCursorRef.current) {
          outboxCursorRef.current = evalResult.nextCursorId;
          await updateAttemptOutboxCursor(liveAttemptId, evalResult.nextCursorId);
        }

        const prevTel = outboxTelemetryRef.current;
        const measuredRtt = typeof outboxRes.measuredLatencyMs === 'number' ? outboxRes.measuredLatencyMs : null;
        const nextSamples = measuredRtt !== null ? prevTel.sampleCount + 1 : prevTel.sampleCount;
        const nextAvg =
          measuredRtt === null
            ? prevTel.avgMeasuredRttMs
            : prevTel.avgMeasuredRttMs === null
              ? measuredRtt
              : Math.round((prevTel.avgMeasuredRttMs * prevTel.sampleCount + measuredRtt) / nextSamples);
        const nextTel: OutboxTelemetry = {
          lastCursorId: outboxCursorRef.current,
          lastMeasuredRttMs: measuredRtt ?? prevTel.lastMeasuredRttMs,
          avgMeasuredRttMs: nextAvg,
          sampleCount: nextSamples,
          consecutiveFailures: 0,
          totalAcceptedEvents: prevTel.totalAcceptedEvents + evalResult.acceptedEventIds.length,
          totalRejectedEvents: prevTel.totalRejectedEvents + evalResult.rejectedCount,
        };
        outboxTelemetryRef.current = nextTel;
        setOutboxTelemetryView(nextTel);

        const elapsedSinceReconcile = Date.now() - lastAuthoritativeReconcileMsRef.current;
        if (
          forceFallbackReconcile ||
          evalResult.needsAuthoritativeRefresh ||
          elapsedSinceReconcile >= 30_000
        ) {
          await reconcileAuthoritativeState();
        }
      } catch (err) {
        if (err instanceof InsforgeApiError && err.isAuthExpired) {
          handleAuthExpiration(err.userMessage);
          return;
        }
        consecutivePollFailuresRef.current += 1;
        const nextTel: OutboxTelemetry = {
          ...outboxTelemetryRef.current,
          consecutiveFailures: consecutivePollFailuresRef.current,
        };
        outboxTelemetryRef.current = nextTel;
        setOutboxTelemetryView(nextTel);

        const elapsedSinceReconcile = Date.now() - lastAuthoritativeReconcileMsRef.current;
        if (forceFallbackReconcile || elapsedSinceReconcile >= 30_000) {
          try {
            await reconcileAuthoritativeState();
          } catch (innerErr) {
            if (innerErr instanceof InsforgeApiError && innerErr.isAuthExpired) {
              handleAuthExpiration(innerErr.userMessage);
              return;
            }
          }
        }
      }

      if (!cancelled) {
        const delayMs = computeNextPollDelayMs({
          consecutiveFailures: consecutivePollFailuresRef.current,
          isHidden: typeof document !== 'undefined' ? document.hidden : false,
          lastMeasuredRttMs: outboxTelemetryRef.current.lastMeasuredRttMs,
        });
        pollTimeoutId = window.setTimeout(() => {
          void runOutboxTick(false);
        }, delayMs);
      }
    };

    const initialDelayMs = computeNextPollDelayMs({
      consecutiveFailures: 0,
      isHidden: typeof document !== 'undefined' ? document.hidden : false,
    });
    pollTimeoutId = window.setTimeout(() => {
      void runOutboxTick(false);
    }, initialDelayMs);

    const onWakeReconcile = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (pollTimeoutId !== null) {
        window.clearTimeout(pollTimeoutId);
      }
      void runOutboxTick(true);
    };

    document.addEventListener('visibilitychange', onWakeReconcile);
    window.addEventListener('focus', onWakeReconcile);
    window.addEventListener('online', onWakeReconcile);

    return () => {
      cancelled = true;
      if (pollTimeoutId !== null) {
        window.clearTimeout(pollTimeoutId);
      }
      document.removeEventListener('visibilitychange', onWakeReconcile);
      window.removeEventListener('focus', onWakeReconcile);
      window.removeEventListener('online', onWakeReconcile);
    };
  }, [
    flushDirtyAnswers,
    handleAuthExpiration,
    isLive,
    liveAttemptId,
    liveFinalResult,
    liveLoading,
    loadLiveAttempt,
    session?.accessToken,
  ]);

  // Dirty-only 35-45s jittered autosave watchdog & coalesced ~120s heartbeat (zero traffic when clean)
  useEffect(() => {
    if (
      !isLive ||
      !session?.accessToken ||
      !liveAttemptId ||
      liveLoading ||
      Boolean(liveFinalResult) ||
      Boolean(liveBlockState)
    ) {
      return;
    }

    let cancelled = false;
    let watchdogTimer: number | null = null;
    let heartbeatTimer: number | null = null;

    const scheduleWatchdog = () => {
      if (cancelled) return;
      const jitterMs = 35_000 + Math.floor(Math.random() * 10_000);
      watchdogTimer = window.setTimeout(() => {
        if (cancelled) return;
        const dirty = buildRpcAnswerPayload(latestAnswersRef.current, 'CLIENT_AUTOSAVE', true);
        if (dirty.length > 0 && navigator.onLine !== false) {
          void flushDirtyAnswers();
        }
        scheduleWatchdog();
      }, jitterMs);
    };

    const scheduleHeartbeat = () => {
      if (cancelled) return;
      const jitterMs = 115_000 + Math.floor(Math.random() * 10_000);
      heartbeatTimer = window.setTimeout(() => {
        if (cancelled) return;
        const lastRpcAt = Math.max(
          lastAutosaveSuccessMsRef.current,
          lastAuthoritativeReconcileMsRef.current
        );
        if (Date.now() - lastRpcAt >= 90_000 && navigator.onLine !== false && session.accessToken) {
          lastAuthoritativeReconcileMsRef.current = Date.now();
          void saveAnswerBatchRpc(session.accessToken, {
            attemptId: liveAttemptId,
            answers: [],
            heartbeat: true,
          })
            .then(() => {
              lastAutosaveSuccessMsRef.current = Date.now();
            })
            .catch(() => undefined);
        }
        scheduleHeartbeat();
      }, jitterMs);
    };

    scheduleWatchdog();
    scheduleHeartbeat();

    return () => {
      cancelled = true;
      if (watchdogTimer !== null) window.clearTimeout(watchdogTimer);
      if (heartbeatTimer !== null) window.clearTimeout(heartbeatTimer);
    };
  }, [
    flushDirtyAnswers,
    isLive,
    liveAttemptId,
    liveBlockState,
    liveFinalResult,
    liveLoading,
    session?.accessToken,
  ]);

  // 10-second initial arming delay strictly for active OFFICIAL exams (never for PRACTICE or non-active states)
  useEffect(() => {
    if (!isLive || attemptMode !== 'OFFICIAL' || liveLoading || liveFinalResult || liveBlockState) {
      setIsViolationArmed(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setIsViolationArmed(true);
    }, Math.max(0, armingDelayMs));
    return () => window.clearTimeout(timer);
  }, [armingDelayMs, attemptMode, isLive, liveBlockState, liveFinalResult, liveLoading]);

  // Ensure browser fullscreen exits cleanly when leaving the exam view
  useEffect(() => {
    return () => {
      void exitExamFullscreen();
    };
  }, []);

  // Exam-only anti-cheat guard: strictly active ONLY during in-progress OFFICIAL exams
  useEffect(() => {
    if (
      !isLive ||
      attemptMode !== 'OFFICIAL' ||
      !session?.accessToken ||
      !liveAttemptId ||
      Boolean(liveBlockState) ||
      Boolean(liveFinalResult) ||
      liveLoading
    ) {
      return;
    }

    const triggerFocusEvent = (reason: string) => {
      if (isAuthRefreshInFlight() && reason !== 'TAB_SWITCH_HIDDEN') {
        const nowSupMs = Date.now();
        if (nowSupMs - lastAuthRefreshFocusSuppressMsRef.current >= 20_000) {
          lastAuthRefreshFocusSuppressMsRef.current = nowSupMs;
          return;
        }
      }
      if (liveBlockState || liveFinalResult || isSubmittingRef.current) return;
      if (!isArmedRef.current || liveGraceUntilIso) {
        return;
      }
      const nowMs = Date.now();
      if (violationInFlightRef.current || nowMs - lastViolationTriggerMsRef.current < 1500) {
        return;
      }
      lastViolationTriggerMsRef.current = nowMs;
      violationInFlightRef.current = true;

      void reportViolationPendingRpc(session.accessToken!, {
        attemptId: liveAttemptId,
        reason,
        graceSeconds: 25,
      })
        .then((res) => {
          if (res.pending && res.pending_grace_until) {
            setLiveGraceUntilIso(res.pending_grace_until);
            setLiveGraceLeft(computeGraceRemainingSeconds(res.pending_grace_until));
          } else if (res.already_blocked) {
            setLiveBlockState({
              reason:
                res.pending_reason === 'VIOLATION_TOKEN_REQUIRED'
                  ? 'VIOLATION_TOKEN_REQUIRED'
                  : 'REENTRY_REQUIRED',
              violationCount: res.violation_count ?? 1,
              violationTokensUsed: 0,
            });
          } else if (res.already_finalized) {
            void loadLiveAttempt();
          }
        })
        .catch(() => undefined)
        .finally(() => {
          violationInFlightRef.current = false;
        });
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        triggerFocusEvent('TAB_SWITCH_HIDDEN');
      } else {
        // Re-sync clock immediately when tab regains visibility (handles device sleep)
        void syncServerTimeRpc(session.accessToken!).catch(() => undefined);
      }
    };
    const onWindowBlur = () => {
      if (!document.hidden && Date.now() - getLastFullscreenTransitionMs() < 1200) {
        return;
      }
      triggerFocusEvent('WINDOW_BLUR');
    };

    const onFullscreenChange = () => {
      recordFullscreenTransitionEvent();
      setIsFullscreenActive(isCurrentlyFullscreen());
      setIsStandalone(isStandaloneDisplayMode());
    };

    const preventExamCopyOrContext = (ev: Event) => {
      ev.preventDefault();
    };

    const onBeforeUnload = (ev: BeforeUnloadEvent) => {
      if (isSubmittingRef.current || liveFinalResultRef.current) return;
      ev.preventDefault();
      ev.returnValue = '';
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);
    document.addEventListener('copy', preventExamCopyOrContext);
    document.addEventListener('cut', preventExamCopyOrContext);
    document.addEventListener('contextmenu', preventExamCopyOrContext);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
      document.removeEventListener('copy', preventExamCopyOrContext);
      document.removeEventListener('cut', preventExamCopyOrContext);
      document.removeEventListener('contextmenu', preventExamCopyOrContext);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [
    attemptMode,
    isLive,
    liveAttemptId,
    liveBlockState,
    liveFinalResult,
    liveGraceUntilIso,
    liveLoading,
    loadLiveAttempt,
    session?.accessToken,
  ]);

  // Live 25s grace countdown ticker & server finalization on expiry
  useEffect(() => {
    if (!isLive || !liveGraceUntilIso || liveBlockState || liveFinalResult) return;
    const tick = () => {
      const left = computeGraceRemainingSeconds(liveGraceUntilIso);
      setLiveGraceLeft(left);
      if (left <= 0 && !graceFinalizingRef.current) {
        void handleFinalizeGrace('GRACE_25S_EXPIRED');
      }
    };
    tick();
    const id = window.setInterval(tick, 250);
    return () => window.clearInterval(id);
  }, [handleFinalizeGrace, isLive, liveBlockState, liveFinalResult, liveGraceUntilIso]);

  const activeQuestions: RenderableQuestion[] = liveQuestions;
  const overallSaveStatus = useMemo(
    () => computeOverallSaveStatus(liveAnswersById, isOnline, isSyncing),
    [isOnline, isSyncing, liveAnswersById]
  );
  // SL6 F05: number of answers saved on this device but not yet confirmed by the server.
  const pendingServerCount = useMemo(
    () => Object.values(liveAnswersById).filter((r) => r.revision > r.serverConfirmedRevision).length,
    [liveAnswersById]
  );

  const shortcutActionsRef = useRef<{
    selectPg: (letter: 'A' | 'B' | 'C' | 'D' | 'E') => void;
    toggleDoubt: () => void;
    activeQ: RenderableQuestion;
    optionLetters: ReadonlySet<'A' | 'B' | 'C' | 'D' | 'E'>;
    totalQuestions: number;
  } | null>(null);
  // Cleared every render before conditional early returns; populated only when an active question is mounted.
  shortcutActionsRef.current = null;

  useEffect(() => {
    const onExamKeyDown = (e: KeyboardEvent) => {
      const act = shortcutActionsRef.current;
      if (!act) return;
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (
        displayDialogOpen ||
        navSheetOpen ||
        submitConfirmOpen ||
        shortcutHelpOpen ||
        Boolean(liveGraceUntilIso)
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.id !== 'exam-question-heading') return;
      const lower = e.key.toLowerCase();
      if (e.key === 'ArrowLeft' || lower === 'p') {
        e.preventDefault();
        setCurrentIdx((i) => Math.max(0, i - 1));
        return;
      }
      if (e.key === 'ArrowRight' || lower === 'n') {
        e.preventDefault();
        setCurrentIdx((i) => Math.min(Math.max(0, act.totalQuestions - 1), i + 1));
        return;
      }
      if (lower === 'r' || lower === 'f') {
        e.preventDefault();
        act.toggleDoubt();
        return;
      }
      if (e.key === '?') {
        e.preventDefault();
        setShortcutHelpOpen(true);
        return;
      }
      if (act.activeQ.jenis_soal === 'PG') {
        const option = (['A', 'B', 'C', 'D', 'E'] as const).find(
          (letter, index) => letter.toLowerCase() === lower || String(index + 1) === lower
        );
        if (option && act.optionLetters.has(option)) {
          e.preventDefault();
          act.selectPg(option);
        }
      }
    };
    window.addEventListener('keydown', onExamKeyDown);
    return () => window.removeEventListener('keydown', onExamKeyDown);
  }, [displayDialogOpen, liveGraceUntilIso, navSheetOpen, shortcutHelpOpen, submitConfirmOpen]);

  if (!session || !isLive) return null;

  const scheduleAutosave = () => {
    if (flushDebounceRef.current !== null) {
      window.clearTimeout(flushDebounceRef.current);
    }
    const debounceMs = storageHealth === 'MEMORY_FALLBACK_ONLY' ? 180 : 550;
    flushDebounceRef.current = window.setTimeout(() => {
      void flushDirtyAnswers();
    }, debounceMs);
  };

  const applyAnswerMutation = async (
    q: RenderableQuestion,
    nextAnswer: StudentAnswerValue,
    nextDoubt: boolean,
    announcement: string
  ) => {
    if (!liveAttemptId) return;
    const savedLocal = await putLocalAnswerEdit({
      attemptId: liveAttemptId,
      idSoal: q.id_soal,
      jenisSoal: q.jenis_soal,
      answer: nextAnswer,
      isDoubt: nextDoubt,
      answerResetAt: answerResetAtRef.current,
      resetCount: resetCountRef.current,
    });

    setLiveAnswersById((prev) => {
      const next = { ...prev, [q.id_soal]: savedLocal };
      latestAnswersRef.current = next;
      return next;
    });
    broadcastExamTabMessage({
      type: 'ANSWERS_UPDATED',
      attemptId: liveAttemptId,
      senderTabId: tabIdRef.current,
      timestampMs: Date.now(),
    });
    announcePolite(announcement);
    scheduleAutosave();
  };

  const handleReturnFromLiveGrace = async () => {
    if (!session.accessToken || !liveAttemptId) return;
    if (attemptMode === 'OFFICIAL') {
      void requestExamFullscreen();
    }
    try {
      const res = await releaseViolationGraceRpc(session.accessToken, liveAttemptId);
      if (res.released) {
        setLiveGraceUntilIso(null);
        announcePolite('Kembali ke layar ujian tercatat aman.');
      } else if (res.expired) {
        await handleFinalizeGrace('GRACE_25S_EXPIRED_ON_RETURN');
      } else if (res.is_blocked || res.is_stopped) {
        setLiveGraceUntilIso(null);
        await loadLiveAttempt();
      }
    } catch (err) {
      if (err instanceof InsforgeApiError && err.isAuthExpired) {
        handleAuthExpiration(err.userMessage);
        return;
      }
      setSyncErrorNotice('Gagal mencatat pengembalian layar ujian. Periksa jaringan lalu klik lagi.');
    }
  };

  const handleRedeemInlineToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session.accessToken || !liveAttemptId) return;
    if (!/^\d{6}$/.test(unlockCodeInput.trim())) {
      setUnlockError({
        title: 'Kode pembuka harus 6 angka.',
        recovery: 'Ketik 6 angka yang diberikan oleh Pengawas Ruang.',
      });
      return;
    }
    setUnlockSubmitting(true);
    setUnlockError(null);
    if (attemptMode === 'OFFICIAL') {
      void requestExamFullscreen();
    }
    try {
      const res = await redeemProctorTokenRpc(session.accessToken, {
        attemptId: liveAttemptId,
        tokenCode: unlockCodeInput.trim(),
      });
      if (liveContextRef.current.sesiId && liveContextRef.current.paketId) {
        await saveContinuityNonce(
          session.linkedEntityId,
          liveContextRef.current.sesiId,
          liveContextRef.current.paketId,
          res.continuity_nonce,
          liveAttemptId
        );
      }
      setUnlockCodeInput('');
      liveBlockStateRef.current = null;
      setLiveBlockState(null);
      await loadLiveAttempt();
    } catch (err) {
      if (err instanceof InsforgeApiError && err.isAuthExpired) {
        handleAuthExpiration(err.userMessage);
        return;
      }
      setUnlockError({
        title: err instanceof InsforgeApiError ? err.userMessage : 'Kode gagal diverifikasi.',
        recovery:
          err instanceof InsforgeApiError
            ? err.recoveryHint
            : 'Minta Pengawas Ruang membacakan kode 6 angka terbaru.',
      });
    } finally {
      setUnlockSubmitting(false);
    }
  };

  // SL6 F01: same single-use authorization as the 6-digit code, presented as a QR by the Pengawas Ruang.
  const handleRedeemQrPayload = async (qrPayload: string) => {
    if (!session.accessToken || !liveAttemptId || unlockSubmitting) return;
    setUnlockSubmitting(true);
    setUnlockError(null);
    if (attemptMode === 'OFFICIAL') {
      void requestExamFullscreen();
    }
    try {
      const res = await redeemExamUnlockQrRpc(session.accessToken, { attemptId: liveAttemptId, qrPayload });
      if (liveContextRef.current.sesiId && liveContextRef.current.paketId) {
        await saveContinuityNonce(
          session.linkedEntityId,
          liveContextRef.current.sesiId,
          liveContextRef.current.paketId,
          res.continuity_nonce,
          liveAttemptId
        );
      }
      setUnlockCodeInput('');
      liveBlockStateRef.current = null;
      setLiveBlockState(null);
      await loadLiveAttempt();
    } catch (err) {
      if (err instanceof InsforgeApiError && err.isAuthExpired) {
        handleAuthExpiration(err.userMessage);
        return;
      }
      setUnlockError({
        title: err instanceof InsforgeApiError ? err.userMessage : 'QR Code gagal diverifikasi.',
        recovery:
          err instanceof InsforgeApiError
            ? err.recoveryHint
            : 'Minta Pengawas Ruang menunjukkan QR terbaru atau bacakan kode 6 angka.',
      });
    } finally {
      setUnlockSubmitting(false);
    }
  };

  const handleRequestFullscreenSafe = () => {
    void requestExamFullscreen();
  };

  // Live loading screen
  if (isLive && liveLoading) {
    return (
      <div className="flex min-h-[100dvh] items-center justify-center bg-[var(--bg-canvas)] p-4 text-[var(--fg-primary)]">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle>Menyiapkan Soal &amp; Memeriksa Jawaban...</CardTitle>
            <CardDescription>
              Sedang menyinkronkan waktu server dan memeriksa draf jawaban yang tersimpan di perangkat.
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  // Live fatal load error screen
  if (isLive && liveLoadError) {
    return (
      <div className="min-h-[100dvh] bg-[var(--bg-canvas)] p-4 text-[var(--fg-primary)] sm:p-6">
        <div className="mx-auto max-w-xl space-y-4">
          <HumanReadableErrorAlert whatHappened={liveLoadError.title} whatToDoNext={liveLoadError.recovery} />
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => navigate('/siswa/persiapan')}>
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>Ke Halaman Persiapan</span>
            </Button>
            <Button variant="outline" onClick={() => void loadLiveAttempt()}>
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              <span>Muat Ulang Soal</span>
            </Button>
            <Button variant="ghost" onClick={() => { void exitExamFullscreen(); navigate('/siswa'); }}>
              Kembali ke Beranda Siswa
            </Button>
          </div>
        </div>
      </div>
    );
  }

  // Live Finalized Summary Screen (Manual Submit, Timeout, or 4th Violation Auto-Submit)
  if (isLive && liveFinalResult) {
    const isStopped = liveFinalResult.status === 'DIBERHENTIKAN';
    return (
      <div className="min-h-[100dvh] bg-[var(--bg-canvas)] p-4 text-[var(--fg-primary)] sm:p-6">
        <div className="mx-auto max-w-2xl space-y-5">
          <Card>
            <CardHeader>
              <Badge variant={isStopped ? 'danger' : 'success'} className="w-fit">
                {isStopped ? (
                  <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {isStopped
                    ? 'Ujian dihentikan dan jawaban dikumpulkan'
                    : 'Jawaban telah dikumpulkan'}
                </span>
              </Badge>
              <CardTitle className="pt-2 text-xl">Ringkasan Hasil Pengerjaan</CardTitle>
              <CardDescription>
                Nomor Referensi Hasil: <code>{liveFinalResult.id_hasil || liveFinalResult.attempt_id}</code>
              </CardDescription>
              <dl className="mt-2 grid grid-cols-1 gap-1 rounded-lg border border-[var(--status-success-border)] bg-[var(--status-success-bg)] p-3 text-xs sm:grid-cols-2" data-testid="server-receipt">
                <dt>Peserta</dt><dd className="break-words">{studentIdentity}</dd>
                <dt>Mata pelajaran</dt><dd>{examTitle}</dd>
                <dt>Soal terjawab</dt><dd>{Number.isInteger(liveFinalResult.jumlah_benar) && Number.isInteger(liveFinalResult.jumlah_salah) ? liveFinalResult.jumlah_benar + liveFinalResult.jumlah_salah : 'Belum tersedia'}</dd>
                <dt className="text-[var(--fg-secondary)]">Diterima server</dt>
                <dd className="font-semibold text-[var(--fg-primary)]">{liveFinalResult.submitted || liveFinalResult.duplicate ? 'Ya, tercatat resmi' : 'Menunggu konfirmasi'}</dd>
                <dt className="text-[var(--fg-secondary)]">Waktu tercatat (WIB)</dt>
                <dd className="font-semibold tabular-nums text-[var(--fg-primary)]">{formatReceiptTimeWib(liveFinalResult.waktu_selesai)}</dd>
                <dt className="text-[var(--fg-secondary)]">Kode percobaan</dt>
                <dd className="break-all font-mono text-[var(--fg-primary)]">{liveFinalResult.attempt_id}</dd>
              </dl>
            </CardHeader>
            <CardContent className="space-y-4 text-sm">
              {liveFinalResult.show_score ? (
                <>
                  <div className="rounded-xl border border-[var(--status-success)] bg-[var(--status-success-bg)] p-4 text-center">
                    <p className="text-xs font-semibold text-[var(--status-success)]">Nilai Akhir Anda</p>
                    <p className="tabular-nums-strict mt-1 text-4xl font-bold text-[var(--fg-primary)]">
                      {liveFinalResult.nilai !== null ? Number(liveFinalResult.nilai).toFixed(2) : '-'}
                    </p>
                  </div>
                  <dl className="grid grid-cols-3 gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-4 text-center">
                    <div>
                      <dt className="text-xs text-[var(--fg-secondary)]">Benar</dt>
                      <dd className="tabular-nums-strict text-xl font-bold text-[var(--status-success)]">
                        {liveFinalResult.jumlah_benar}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-[var(--fg-secondary)]">Salah</dt>
                      <dd className="tabular-nums-strict text-xl font-bold text-[var(--status-danger)]">
                        {liveFinalResult.jumlah_salah}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-[var(--fg-secondary)]">Kosong</dt>
                      <dd className="tabular-nums-strict text-xl font-bold text-[var(--fg-primary)]">
                        {liveFinalResult.tidak_dijawab}
                      </dd>
                    </div>
                  </dl>
                </>
              ) : (
                <Alert variant="info" title="Nilai Ujian Tidak Ditampilkan Langsung">
                  Jawaban Anda telah tercatat di sekolah. Nilai resmi
                  tidak ditampilkan setelah pengumpulan sesuai pengaturan ujian sekolah.
                </Alert>
              )}

              {pendingUnsyncedDraftsCount > 0 && (
                <Alert variant="warning" title="Jawaban Lokal Belum Tersinkron Terdeteksi">
                  Terdapat {pendingUnsyncedDraftsCount} jawaban lokal di perangkat ini yang belum tercatat di server saat sesi ditutup. Jangan bersihkan cache/data browser dan laporkan ke Pengawas Ruang atau Operator.
                </Alert>
              )}

              <div className="flex flex-wrap gap-2">
                <Button onClick={() => { void exitExamFullscreen(); navigate('/siswa'); }}>Kembali ke Beranda Siswa</Button>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    );
  }

  // Live Blocked / Waiting Proctor Unlock Token Screen
  if (isLive && liveBlockState) {
    const isViolationBlock = liveBlockState.reason === 'VIOLATION_TOKEN_REQUIRED';
    return (
      <div className="min-h-[100dvh] bg-[var(--bg-canvas)] p-4 text-[var(--fg-primary)] sm:p-6">
        <div className="mx-auto max-w-xl space-y-5">
          <Card className="border-2 border-[var(--status-warning-border)]">
            <CardHeader>
              <Badge variant={isViolationBlock ? 'danger' : 'warning'} className="w-fit">
                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {isViolationBlock
                    ? `Terkunci Pelanggaran (${liveBlockState.violationCount}/3)`
                    : 'Butuh Kode Masuk Lagi'}
                </span>
              </Badge>
              <CardTitle className="pt-2 text-xl">
                {isViolationBlock
                  ? 'Layar Ujian Terkunci Sementara'
                  : 'Lanjutkan Ujian dengan Kode Masuk Lagi'}
              </CardTitle>
              <CardDescription>
                {isViolationBlock
                  ? `Masa toleransi 25 detik habis pada pelanggaran ke-${liveBlockState.violationCount}. Jawaban sebelumnya tetap tersimpan. Minta Pengawas Ruang menerbitkan Kode Buka Blokir.`
                  : 'Sesi dibuka dari perangkat/browser lain atau cache telah dibersihkan. Masukkan Kode Masuk Lagi dari Pengawas untuk melanjutkan tanpa memotong jatah blokir 3×.'}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {pendingUnsyncedDraftsCount > 0 && (
                <Alert variant="info" title="Jawaban Lokal Masih Tersimpan Aman">
                  Terdapat {pendingUnsyncedDraftsCount} jawaban lokal di browser ini yang belum terkirim saat layar terkunci. Jangan hapus cache browser; jawaban akan disinkronkan otomatis setelah Anda memasukkan kode buka blokir.
                </Alert>
              )}
              <UnlockQrScanner disabled={unlockSubmitting} onPayload={(payload) => void handleRedeemQrPayload(payload)} />
              <p className="text-xs font-medium uppercase tracking-wide text-[var(--fg-muted)]">atau ketik kode</p>
              <form onSubmit={handleRedeemInlineToken} className="space-y-4">
                <div className="max-w-xs space-y-1.5">
                  <Label htmlFor={unlockInputId} requiredMark>
                    {isViolationBlock ? 'Kode Buka Blokir (6 Angka)' : 'Kode Masuk Lagi (6 Angka)'}
                  </Label>
                  <p id={unlockHelpId} className="text-xs text-[var(--fg-secondary)]">
                    Ketik 6 angka tanpa spasi sesuai yang disebutkan Pengawas Ruang.
                  </p>
                  <Input
                    id={unlockInputId}
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    aria-describedby={unlockHelpId}
                    value={unlockCodeInput}
                    onChange={(e) => {
                      setUnlockCodeInput(e.target.value.replace(/\D/g, ''));
                      setUnlockError(null);
                    }}
                    placeholder="000000"
                    className="tabular-nums-strict tracking-widest"
                    required
                  />
                </div>
                {unlockError && (
                  <HumanReadableErrorAlert whatHappened={unlockError.title} whatToDoNext={unlockError.recovery} />
                )}
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" loading={unlockSubmitting}>
                    <KeyRound className="h-4 w-4" aria-hidden="true" />
                    <span>Buka Kunci &amp; Lanjutkan Soal</span>
                  </Button>
                  <Button type="button" variant="outline" onClick={() => { void exitExamFullscreen(); navigate('/siswa'); }}>
                    Kembali ke Beranda Siswa
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        </div>
      </div>
    );
  }

  const getQuestionState = (q: RenderableQuestion): QuestionAnswerState => {
    const rec = liveAnswersById[q.id_soal];
    if (rec) return { answer: rec.answer, isDoubt: rec.isDoubt };
    return {
      answer: createBlankAnswerValue(q.jenis_soal, q.jenis_soal === 'BS' ? Math.max(1, extractStatementTexts(q).length) : 3),
      isDoubt: false,
    };
  };

  const totalQuestions = activeQuestions.length;
  const safeIdx = Math.min(currentIdx, Math.max(0, totalQuestions - 1));
  const activeQ: RenderableQuestion | undefined = activeQuestions[safeIdx];

  const answeredCount = activeQuestions.filter((q) => isStudentAnswerFilled(getQuestionState(q).answer)).length;
  const doubtCount = activeQuestions.filter((q) => getQuestionState(q).isDoubt).length;
  const doubtIndices = activeQuestions.flatMap((q, idx) => (getQuestionState(q).isDoubt ? [idx] : []));
  const unansweredIndices = activeQuestions
    .map((q, idx) => (isStudentAnswerFilled(getQuestionState(q).answer) ? -1 : idx))
    .filter((idx) => idx >= 0);

  if (!activeQ) {
    return (
      <div className="flex min-h-[100dvh] items-center justify-center bg-[var(--bg-canvas)] p-4 text-[var(--fg-primary)]">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle>Soal Tidak Tersedia</CardTitle>
            <CardDescription>Paket ini belum memiliki butir soal aktif.</CardDescription>
          </CardHeader>
          <CardContent>
            <Button onClick={() => { void exitExamFullscreen(); navigate('/siswa'); }}>Kembali ke Beranda Siswa</Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const activeState = getQuestionState(activeQ);
  const displayRemainingSec = liveRemainingSeconds;
  const hh = String(Math.floor(displayRemainingSec / 3600)).padStart(2, '0');
  const mm = String(Math.floor((displayRemainingSec % 3600) / 60)).padStart(2, '0');
  const ss = String(displayRemainingSec % 60).padStart(2, '0');

  const timerToneClass =
    displayRemainingSec <= 120
      ? 'border-[var(--status-danger)] bg-[var(--status-danger-bg)] text-[var(--status-danger)]'
      : displayRemainingSec <= 600
        ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning)]'
        : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--fg-primary)]';

  const selectPg = (letter: 'A' | 'B' | 'C' | 'D' | 'E') => {
    void applyAnswerMutation(
      activeQ,
      { type: 'PG', value: letter },
      activeState.isDoubt,
      `Soal ${safeIdx + 1} memilih pilihan ${letter}.`
    );
  };

  const togglePgk = (letter: 'A' | 'B' | 'C' | 'D' | 'E') => {
    const cur = activeState.answer;
    const list = cur.type === 'PGK' ? cur.values : [];
    const exists = list.includes(letter);
    const next = exists ? list.filter((x) => x !== letter) : [...list, letter].sort();
    void applyAnswerMutation(
      activeQ,
      { type: 'PGK', values: next },
      activeState.isDoubt,
      `Pilihan soal ${safeIdx + 1} diperbarui.`
    );
  };

  const changeBsRow = (rowIdx: number, nextVal: 'B' | 'S' | '-') => {
    const stmtCount = Math.max(1, extractStatementTexts(activeQ).length);
    const cur = activeState.answer;
    const arr: Array<'B' | 'S' | '-'> =
      cur.type === 'BS'
        ? Array.from({ length: Math.max(stmtCount, cur.values.length) }, (_, i) => cur.values[i] ?? '-')
        : Array.from({ length: stmtCount }, () => '-' as const);
    arr[rowIdx] = nextVal;
    void applyAnswerMutation(
      activeQ,
      { type: 'BS', values: arr },
      activeState.isDoubt,
      nextVal === '-'
        ? `Pernyataan ${rowIdx + 1} dikosongkan kembali.`
        : `Pernyataan ${rowIdx + 1} memilih ${nextVal === 'B' ? 'Benar' : 'Salah'}.`
    );
  };

  const toggleDoubt = () => {
    void applyAnswerMutation(
      activeQ,
      activeState.answer,
      !activeState.isDoubt,
      !activeState.isDoubt
        ? `Soal ${safeIdx + 1} ditandai ragu-ragu.`
        : `Tanda ragu-ragu soal ${safeIdx + 1} dihapus.`
    );
  };

  const goToQuestion = (idx: number) => {
    setCurrentIdx(idx);
    setNavSheetOpen(false);
  };

  const optionEntries: Array<{ letter: 'A' | 'B' | 'C' | 'D' | 'E'; text: string }> = (
    [
      { letter: 'A', text: activeQ.opsi_a },
      { letter: 'B', text: activeQ.opsi_b },
      { letter: 'C', text: activeQ.opsi_c },
      { letter: 'D', text: activeQ.opsi_d },
      { letter: 'E', text: activeQ.opsi_e },
    ] as const
  ).filter((o): o is { letter: 'A' | 'B' | 'C' | 'D' | 'E'; text: string } => o.text.trim() !== '');

  shortcutActionsRef.current = {
    selectPg,
    toggleDoubt,
    activeQ,
    optionLetters: new Set(optionEntries.map((o) => o.letter)),
    totalQuestions,
  };

  const fullscreenSupported = isFullscreenSupported();

  const liveGraceDialogOpen = Boolean(liveGraceUntilIso) && !liveBlockState && !liveFinalResult;
  const activeGraceDialogOpen = liveGraceDialogOpen;
  const activeGraceSecondsLeft = liveGraceLeft;

  return (
    <div className="flex min-h-[100dvh] flex-col bg-[var(--bg-canvas)] text-[var(--fg-primary)]">
      <SkipLink href="#exam-question-heading" label={t.skipToMain} />

      {/* Single Compact Exam Top Bar */}
      <header className="sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="mx-auto flex min-h-[52px] max-w-[1280px] flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2.5 py-1 sm:px-6">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              void exitExamFullscreen();
              navigate('/siswa');
            }}
            aria-label="Kembali ke Beranda Siswa"
            className="order-1 min-h-[40px] min-w-[32px] shrink-0 px-1.5 sm:min-h-[44px] sm:min-w-[44px] sm:px-2"
          >
            <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="hidden sm:inline">Beranda</span>
          </Button>
          <div className="order-3 min-w-0 basis-full pb-1 sm:order-2 sm:basis-[11rem] sm:flex-1 sm:pb-0">
            <p className="break-words text-xs leading-snug">{studentIdentity}</p>
            <p className="text-xs font-bold leading-tight text-[var(--fg-primary)] sm:text-sm">
              Soal {safeIdx + 1} dari {totalQuestions}
            </p>
            <p className="break-words text-[11px] font-medium leading-tight text-[var(--fg-secondary)]">
              <span>{examTitle}</span>
              <span> • {sessionDisplayLabel}</span>
              <span className="hidden sm:inline"> • Terjawab {answeredCount}/{totalQuestions}</span>
            </p>
          </div>

          <div className="order-2 flex min-w-0 flex-wrap items-center gap-1 sm:order-3 sm:gap-1.5">
            <div
              title={`Sisa waktu ${mm} menit`}
              className={cn(
                'tabular-nums-strict inline-flex min-h-[36px] items-center gap-1 rounded-lg border px-2 text-xs font-semibold sm:gap-1.5 sm:px-2.5 sm:text-sm',
                timerToneClass
              )}
            >
              <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                {hh}:{mm}:{ss}
              </span>
            </div>

            <div className="flex items-center gap-1" role="group" aria-label="Kontrol ukuran huruf soal">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={fontSize === 'standard'}
                onClick={() => stepFontSize(-1)}
                title="Perkecil ukuran huruf soal"
                className="min-h-[38px] min-w-[36px] px-2 text-xs font-bold sm:min-h-[42px] sm:min-w-[40px]"
              >
                A−<span className="sr-only"> — perkecil ukuran huruf soal</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={fontSize === 'large'}
                onClick={() => stepFontSize(1)}
                title="Perbesar ukuran huruf soal"
                className="min-h-[38px] min-w-[36px] px-2 text-xs font-bold sm:min-h-[42px] sm:min-w-[40px]"
              >
                A+<span className="sr-only"> — perbesar ukuran huruf soal</span>
              </Button>
            </div>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setDisplayDialogOpen(true)}
              aria-label="Aa — Pengaturan ukuran huruf dan aksara soal"
              className="min-h-[38px] min-w-[36px] px-2 text-xs sm:min-h-[42px] sm:min-w-[44px] sm:px-2.5"
            >
              <Type className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden font-semibold sm:inline">Aksara</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setShortcutHelpOpen(true)}
              aria-label="Pintasan keyboard ujian (?)"
              title="Pintasan keyboard ujian (?)"
              className="min-h-[38px] min-w-[36px] px-2 text-xs sm:min-h-[42px] sm:min-w-[40px]"
            >
              <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </header>

      {/* Main distraction-free content canvas */}
      <main className="mx-auto flex w-full max-w-[1280px] flex-1 flex-col gap-3 px-2.5 pb-[calc(4.75rem+env(safe-area-inset-bottom,0px))] pt-2 sm:px-6 lg:flex-row lg:items-start lg:gap-5 lg:pb-8 lg:pt-5">
        <div className="min-w-0 flex-1 space-y-2 sm:space-y-3">
          <RevisionNoticeToast
            attemptId={liveAttemptId}
            accessToken={session?.accessToken}
            questions={activeQuestions}
            enabled={isLive}
          />
          <div
            className="space-y-1.5 sm:space-y-2"
            data-outbox-cursor={outboxTelemetryView.lastCursorId}
            data-outbox-rtt-ms={outboxTelemetryView.lastMeasuredRttMs ?? ''}
            data-storage-health={storageHealth}
          >
              <div
                aria-live="polite"
                className={cn(
                  'flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs shadow-xs sm:rounded-xl sm:px-3.5 sm:py-2',
                  overallSaveStatus === 'SERVER_CONFIRMED'
                    ? 'border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-[var(--status-success)]'
                    : overallSaveStatus === 'SYNC_DELAYED'
                      ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--fg-primary)]'
                )}
              >
                <span className="flex items-center gap-2 font-medium">
                  {overallSaveStatus === 'SERVER_CONFIRMED' ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  ) : overallSaveStatus === 'IDLE' ? (
                    <Circle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  ) : overallSaveStatus === 'SYNC_DELAYED' ? (
                    <CloudOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  )}
                  <span>
                    {overallSaveStatus === 'IDLE' && 'Belum ada jawaban'}
                    {overallSaveStatus === 'SERVER_CONFIRMED' && '✓ Jawaban Tersimpan di Server'}
                    {overallSaveStatus === 'SYNCING' && 'Menyimpan jawaban ke server...'}
                    {overallSaveStatus === 'LOCAL_SAVED' &&
                      'Tersimpan di perangkat — menyinkronkan ke server...'}
                    {overallSaveStatus === 'SYNC_DELAYED' &&
                      'Menunggu Internet — Jawaban Aman Tersimpan di Perangkat'}
                  </span>
                  {overallSaveStatus !== 'SERVER_CONFIRMED' && pendingServerCount > 0 ? (
                    <span className="rounded-full border border-current px-1.5 py-0.5 text-[10px] font-semibold tabular-nums" data-testid="pending-server-count">
                      {pendingServerCount} belum di server
                    </span>
                  ) : null}
                </span>

                <div className="flex flex-wrap items-center gap-2">
                  {pendingServerCount > 0 && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void flushDirtyAnswers()}
                      className="text-xs"
                    >
                      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Sinkronkan Sekarang</span>
                    </Button>
                  )}
                  {submitRetryPending && (
                    <Button
                      size="sm"
                      variant="destructive"
                      onClick={() =>
                        void handleLiveSubmit(
                          deadlineAtIso && computeRemainingSeconds(deadlineAtIso) <= 0 ? 'TIMEOUT' : 'MANUAL'
                        )
                      }
                      disabled={submittingExam}
                      className="text-xs"
                    >
                      <Send className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Kirim Ulang Pengumpulan</span>
                    </Button>
                  )}
                  {attemptMode === 'OFFICIAL' && fullscreenSupported && !isFullscreenActive && !isStandalone && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={handleRequestFullscreenSafe}
                      className="text-xs"
                    >
                      <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Layar Penuh</span>
                    </Button>
                  )}
                  {attemptMode === 'OFFICIAL' && (
                    <Badge variant={liveViolationCount > 0 ? 'warning' : 'neutral'} dot>
                      <span>Pelanggaran: {liveViolationCount}/3</span>
                    </Badge>
                  )}
                </div>
              </div>

              {syncErrorNotice && (
                <p className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3 py-2 text-xs font-medium text-[var(--fg-primary)]">
                  {syncErrorNotice}
                </p>
              )}

              {storageHealth === 'MEMORY_FALLBACK_ONLY' && (
                <p
                  role="status"
                  className="flex items-center gap-2 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3 py-2 text-xs font-medium text-[var(--fg-primary)]"
                >
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--status-warning)]" aria-hidden="true" />
                  <span>{t.student.memoryFallbackNotice}</span>
                </p>
              )}

              {siblingTabDetected && !siblingTabDismissed && (
                <div
                  role="status"
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3 py-2 text-xs font-medium text-[var(--fg-primary)]"
                >
                  <span className="flex items-center gap-2">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--status-warning)]" aria-hidden="true" />
                    <span>{t.student.multiTabNotice}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setSiblingTabDismissed(true)}
                    aria-label="Tutup pemberitahuan tab ganda"
                    className="rounded-md p-1 text-[var(--fg-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--fg-primary)]"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}
          </div>

          {/* Unified Question Surface Card */}
          <article
            aria-labelledby="exam-question-heading"
            className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 shadow-xs sm:space-y-3.5 sm:p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] pb-2">
              <h1
                id="exam-question-heading"
                tabIndex={0}
                aria-describedby="exam-shortcut-hint"
                className="rounded text-sm font-bold text-[var(--fg-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-primary)] sm:text-base"
              >
                Soal Nomor {safeIdx + 1} dari {totalQuestions}
              </h1>
              <p id="exam-shortcut-hint" className="sr-only">
                Saat judul soal mendapat fokus, tekan tanda tanya untuk melihat pintasan.
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--fg-secondary)]">
                  {QUESTION_TYPE_LABELS[activeQ.jenis_soal]} • {activeQ.poin} poin
                </span>
                {activeState.isDoubt && (
                  <Badge variant="warning" dot>
                    <Flag className="h-3 w-3" aria-hidden="true" />
                    <span>Ditandai Ragu-ragu</span>
                  </Badge>
                )}
              </div>
            </div>

            <SpecialContentRenderer
              question={activeQ}
              fontSize={fontSize}
              script={script}
              accessToken={session?.accessToken ?? undefined}
              scope={
                session?.userId
                  ? { userId: session.userId, attemptId: liveAttemptId }
                  : undefined
              }
            />

            {/* Answer Controls */}
            {activeQ.jenis_soal === 'PG' && (
              <div role="radiogroup" aria-label={`Pilihan jawaban soal ${safeIdx + 1}`} className="space-y-1.5 sm:space-y-2">
                {optionEntries.map((opt) => (
                  <OptionCard
                    key={opt.letter}
                    inputId={`${activeQ.id_soal}-opt-${opt.letter}`}
                    groupName={`question-${activeQ.id_soal}`}
                    type="PG"
                    letter={opt.letter}
                    labelText={opt.text}
                    checked={activeState.answer.type === 'PG' && activeState.answer.value === opt.letter}
                    onToggle={() => selectPg(opt.letter)}
                    fontSize={fontSize}
                    script={script}
                    lang={activeQ.lang ?? 'id'}
                    accessToken={session?.accessToken ?? undefined}
                    scope={
                      session?.userId
                        ? { userId: session.userId, attemptId: liveAttemptId }
                        : undefined
                    }
                  />
                ))}
              </div>
            )}

            {activeQ.jenis_soal === 'PGK' && (
              <div role="group" aria-label={`Pilihan ganda kompleks soal ${safeIdx + 1}`} className="space-y-1.5 sm:space-y-2">
                {optionEntries.map((opt) => (
                  <OptionCard
                    key={opt.letter}
                    inputId={`${activeQ.id_soal}-opt-${opt.letter}`}
                    groupName={`question-${activeQ.id_soal}`}
                    type="PGK"
                    letter={opt.letter}
                    labelText={opt.text}
                    checked={
                      activeState.answer.type === 'PGK' && activeState.answer.values.includes(opt.letter)
                    }
                    onToggle={() => togglePgk(opt.letter)}
                    fontSize={fontSize}
                    script={script}
                    lang={activeQ.lang ?? 'id'}
                    accessToken={session?.accessToken ?? undefined}
                    scope={
                      session?.userId
                        ? { userId: session.userId, attemptId: liveAttemptId }
                        : undefined
                    }
                  />
                ))}
              </div>
            )}

            {activeQ.jenis_soal === 'BS' && (
              <StatementMatrix
                questionId={activeQ.id_soal}
                statements={extractStatementTexts(activeQ)}
                values={
                  activeState.answer.type === 'BS'
                    ? activeState.answer.values
                    : Array.from({ length: Math.max(1, extractStatementTexts(activeQ).length) }, () => '-')
                }
                clearLabel={t.student.clearStatementChoice}
                fontSize={fontSize}
                accessToken={session?.accessToken ?? undefined}
                scope={
                  session?.userId
                    ? { userId: session.userId, attemptId: liveAttemptId }
                    : undefined
                }
                onChangeRow={changeBsRow}
              />
            )}

            {/* Desktop Footer Actions (Hidden on Mobile where Single Sticky Bar Applies) */}
            <div className="hidden lg:flex lg:flex-wrap lg:items-center lg:justify-between lg:gap-3 lg:border-t lg:border-[var(--border-subtle)] lg:pt-4">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  disabled={safeIdx === 0}
                  onClick={() => setCurrentIdx((i) => Math.max(0, i - 1))}
                >
                  <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                  <span>{t.student.prevQuestion}</span>
                </Button>

                <Button
                  variant={activeState.isDoubt ? 'warning' : 'outline'}
                  aria-pressed={activeState.isDoubt}
                  onClick={toggleDoubt}
                >
                  <Flag className="h-4 w-4" aria-hidden="true" />
                  <span>{t.student.markDoubt}</span>
                </Button>

                {isLive && (
                  <span className="text-xs text-[var(--fg-muted)]">
                    Pilihan Anda: {formatCanonicalLegacyAnswer(activeState.answer) || '-'}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {safeIdx < totalQuestions - 1 ? (
                  <Button onClick={() => setCurrentIdx((i) => Math.min(totalQuestions - 1, i + 1))}>
                    <span>{t.student.nextQuestion}</span>
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </Button>
                ) : (
                  <Button variant="primary" onClick={() => setSubmitConfirmOpen(true)}>
                    <Send className="h-4 w-4" aria-hidden="true" />
                    <span>{t.student.reviewAndFinish}</span>
                  </Button>
                )}
              </div>
            </div>
          </article>
        </div>

        {/* Desktop Right Sidebar Navigator */}
        <aside className="hidden w-[280px] shrink-0 lg:block" aria-label="Navigasi nomor soal">
          <div className="sticky top-[72px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 shadow-xs">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-[var(--fg-primary)]">
                Daftar Soal
              </h2>
              <span className="tabular-nums-strict text-xs font-medium text-[var(--fg-muted)]">
                {answeredCount}/{totalQuestions} dijawab
              </span>
            </div>

            <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-[var(--border-subtle)]">
              <div
                className="h-full rounded-full bg-[var(--brand-primary)] transition-[width]"
                style={{ width: `${totalQuestions > 0 ? Math.round((answeredCount / totalQuestions) * 100) : 0}%` }}
              />
            </div>

            <div className="mt-3.5 grid grid-cols-5 gap-2">
              {activeQuestions.map((q, idx) => {
                const st = getQuestionState(q);
                const filled = isStudentAnswerFilled(st.answer);
                const isCurrent = idx === safeIdx;
                const statusWord = st.isDoubt
                  ? 'Ragu-ragu'
                  : filled
                    ? 'Sudah dijawab'
                    : 'Belum dijawab';

                return (
                  <button
                    key={q.id_soal}
                    type="button"
                    aria-current={isCurrent ? 'step' : undefined}
                    aria-label={`Soal ${idx + 1}, ${statusWord}`}
                    onClick={() => goToQuestion(idx)}
                    className={cn(
                      'relative flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg border text-xs font-semibold transition-colors',
                      st.isDoubt
                        ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning)]'
                        : filled
                          ? 'border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-[var(--status-success)]'
                          : 'border-[var(--border-control)] bg-[var(--bg-surface)] text-[var(--fg-primary)] hover:bg-[var(--bg-subtle)]',
                      isCurrent && 'ring-2 ring-[var(--brand-primary)] ring-offset-1'
                    )}
                  >
                    <span>{idx + 1}</span>
                    {filled && !st.isDoubt && (
                      <Check className="absolute right-0.5 top-0.5 h-2.5 w-2.5" aria-hidden="true" />
                    )}
                    {st.isDoubt && (
                      <Flag className="absolute right-0.5 top-0.5 h-2.5 w-2.5" aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </div>

            <div className="mt-3.5 flex items-center gap-4 border-t border-[var(--border-subtle)] pt-3 text-[11px] text-[var(--fg-secondary)]">
              <span className="flex items-center gap-1.5">
                <Check className="h-3 w-3 text-[var(--status-success)]" aria-hidden="true" />
                <span>Dijawab</span>
              </span>
              <span className="flex items-center gap-1.5">
                <Flag className="h-3 w-3 text-[var(--status-warning)]" aria-hidden="true" />
                <span>Ragu-ragu</span>
              </span>
            </div>

            <Button
              variant="primary"
              className="mt-4 w-full"
              loading={submittingExam}
              onClick={() => setSubmitConfirmOpen(true)}
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t.student.reviewAndFinish}</span>
            </Button>
          </div>
        </aside>
      </main>

      {/* Single Sticky Mobile Bottom Navigation Bar */}
      <nav
        aria-label="Navigasi pengerjaan soal"
        className="fixed inset-x-0 bottom-0 z-20 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom,0px))] shadow-xs sm:px-2 lg:hidden"
      >
        <div className="mx-auto flex max-w-lg items-center justify-between gap-1 sm:gap-1.5">
          <Button
            variant="outline"
            size="sm"
            disabled={safeIdx === 0}
            aria-label={t.student.prevQuestion}
            onClick={() => setCurrentIdx((i) => Math.max(0, i - 1))}
            className="min-h-[44px] min-w-[44px] shrink-0 px-2"
          >
            <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
          </Button>

          <Button
            variant={activeState.isDoubt ? 'warning' : 'outline'}
            size="sm"
            aria-pressed={activeState.isDoubt}
            aria-label={`Ragu — ${t.student.markDoubt}`}
            onClick={toggleDoubt}
            className="min-h-[44px] min-w-[44px] shrink-0 px-2 sm:px-2.5"
          >
            <Flag className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="hidden text-xs font-medium min-[360px]:inline">Ragu</span>
          </Button>

          <Button
            variant="outline"
            size="sm"
            aria-label={`${t.student.openQuestionList}, ${answeredCount} dari ${totalQuestions} soal terjawab`}
            onClick={() => setNavSheetOpen(true)}
            className="min-h-[44px] min-w-0 flex-1 px-1.5 text-xs font-semibold sm:px-2"
          >
            <LayoutGrid className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate sm:hidden">
              Soal ({answeredCount}/{totalQuestions})
            </span>
            <span className="hidden truncate sm:inline">
              {t.student.openQuestionList} ({answeredCount}/{totalQuestions})
            </span>
          </Button>

          {safeIdx < totalQuestions - 1 ? (
            <Button
              size="sm"
              aria-label={`Lanjut — ${t.student.nextQuestion}`}
              onClick={() => setCurrentIdx((i) => Math.min(totalQuestions - 1, i + 1))}
              className="min-h-[44px] shrink-0 px-2.5 sm:px-3"
            >
              <span className="text-xs font-semibold">Lanjut</span>
              <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
            </Button>
          ) : (
            <Button
              variant="primary"
              size="sm"
              loading={submittingExam}
              aria-label={t.student.reviewAndFinish}
              onClick={() => setSubmitConfirmOpen(true)}
              className="min-h-[44px] shrink-0 px-2.5 text-xs font-semibold sm:px-3"
            >
              <Send className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>Tinjau &amp; Kumpul</span>
            </Button>
          )}
        </div>
      </nav>

      {/* Bottom Sheet Drawer for Mobile Question Navigator */}
      <NativeSheet
        open={navSheetOpen}
        onOpenChange={setNavSheetOpen}
        side="bottom"
        title={`Daftar Soal (${answeredCount}/${totalQuestions} Terjawab)`}
      >
        <div className="space-y-4">
          <div className="grid grid-cols-5 gap-2.5">
            {activeQuestions.map((q, idx) => {
              const st = getQuestionState(q);
              const filled = isStudentAnswerFilled(st.answer);
              const isCurrent = idx === safeIdx;
              const statusWord = st.isDoubt
                ? 'Ragu-ragu'
                : filled
                  ? 'Sudah dijawab'
                  : 'Belum dijawab';

              return (
                <button
                  key={q.id_soal}
                  type="button"
                  aria-current={isCurrent ? 'step' : undefined}
                  aria-label={`Pindah ke Soal ${idx + 1}, ${statusWord}`}
                  onClick={() => goToQuestion(idx)}
                  className={cn(
                    'flex min-h-[44px] items-center justify-center gap-1 rounded-lg border text-sm font-bold',
                    st.isDoubt
                      ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning)]'
                      : filled
                        ? 'border-[var(--status-success)] bg-[var(--status-success-bg)] text-[var(--status-success)]'
                        : 'border-[var(--border-control)] bg-[var(--bg-surface)] text-[var(--fg-primary)]',
                    isCurrent && 'ring-2 ring-[var(--brand-primary)] ring-offset-2'
                  )}
                >
                  <span>{idx + 1}</span>
                </button>
              );
            })}
          </div>
          <Button
            className="w-full"
            loading={submittingExam}
            onClick={() => {
              setNavSheetOpen(false);
              setSubmitConfirmOpen(true);
            }}
          >
            <Send className="h-4 w-4" aria-hidden="true" />
            <span>{t.student.reviewAndFinish}</span>
          </Button>
        </div>
      </NativeSheet>

      {/* Progressive Disclosure Aa Reading Settings Dialog */}
      <NativeDialog
        open={displayDialogOpen}
        onOpenChange={setDisplayDialogOpen}
        title="Pengaturan Baca Soal"
        description="Sesuaikan ukuran huruf dan aksara khusus agar nyaman dibaca selama ujian."
        closedBy="any"
      >
        <div className="space-y-5">
          <fieldset className="space-y-2">
            <legend className="text-sm font-bold text-[var(--fg-primary)]">Ukuran Huruf Soal</legend>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: 'standard', label: 'Standar (15px)' },
                  { id: 'medium', label: 'Menengah (17px)' },
                  { id: 'large', label: 'Besar (19px)' },
                ] as const
              ).map((p) => (
                <Button
                  key={p.id}
                  variant={fontSize === p.id ? 'primary' : 'outline'}
                  size="sm"
                  aria-pressed={fontSize === p.id}
                  onClick={() => updateFontSize(p.id)}
                >
                  {p.label}
                </Button>
              ))}
            </div>
          </fieldset>

          <fieldset className="space-y-2">
            <legend className="text-sm font-bold text-[var(--fg-primary)]">Pilihan Aksara Soal</legend>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {(
                [
                  { id: 'latin', label: 'Latin Standar' },
                  { id: 'jawa-noto', label: 'Jawa Noto' },
                  { id: 'jawa-text', label: 'Jawa Text' },
                  { id: 'jawa-ngayogyan', label: 'Ngayogyan' },
                  { id: 'arab', label: 'Arab (Isolasi RTL)' },
                ] as const
              ).map((s) => (
                <Button
                  key={s.id}
                  variant={script === s.id ? 'primary' : 'outline'}
                  size="sm"
                  aria-pressed={script === s.id}
                  onClick={() => setScript(s.id)}
                >
                  {s.label}
                </Button>
              ))}
            </div>
          </fieldset>
        </div>
      </NativeDialog>

      {/* Calm 25-Second Violation Grace Dialog */}
      <NativeDialog
        open={activeGraceDialogOpen}
        onOpenChange={() => {}}
        title="Peringatan Fokus Layar Ujian (Toleransi 25 Detik)"
        description="Tenang, jawaban Anda yang sudah dipilih tetap aman. Segera kembali ke layar ujian sebelum waktu habis."
        closedBy="none"
        preventEscapeNotice="Jendela peringatan ini hanya bisa ditutup dengan tombol Kembali ke Layar Ujian di bawah."
      >
        <div className="space-y-4">
          <div className="rounded-xl border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-4 text-center">
            <p className="text-xs font-semibold uppercase tracking-wide text-[var(--status-warning)]">
              Sisa Waktu Kembali ke Layar Ujian
            </p>
            <p className="tabular-nums-strict mt-1 text-4xl font-bold text-[var(--fg-primary)]">
              00:{String(activeGraceSecondsLeft).padStart(2, '0')}
            </p>
          </div>
          <p className="text-sm text-[var(--fg-secondary)]">
            {`Pelanggaran tercatat sejauh ini: ${liveViolationCount} dari 3 maksimal blokir (ke-4 otomatis dikumpulkan). Menekan tombol di bawah sebelum 25 detik habis memulihkan sesi tanpa memakai jatah token blokir.`}
          </p>
          <Button
            size="lg"
            autoFocus
            className="w-full"
            onClick={() => void handleReturnFromLiveGrace()}
          >
            Kembali ke Layar Ujian Sekarang
          </Button>
        </div>
      </NativeDialog>

      {/* Safe Submission Consequence Dialog with Clickable Unanswered Chips */}
      <ConsequenceConfirmDialog
        open={submitConfirmOpen}
        onOpenChange={setSubmitConfirmOpen}
        title="Konfirmasi Kumpulkan Jawaban"
        summary={`Terjawab: ${answeredCount} dari ${totalQuestions} soal • Ragu-ragu: ${doubtCount} • Belum dijawab: ${unansweredIndices.length}${pendingServerCount > 0 ? ` • ${pendingServerCount} jawaban masih menunggu konfirmasi server dan akan ikut dikirim` : ''}.`}
        consequences={[
          'Semua jawaban tersimpan (termasuk pilihan terakhir di perangkat) akan dikirim dan dinilai secara resmi.',
          'Setelah dikumpulkan, sesi berakhir dan jawaban tidak dapat diubah lagi.',
        ]}
        confirmLabel="Ya, Kumpulkan Sekarang"
        cancelLabel="Periksa Jawaban Lagi"
        riskTone="primary"
        acxAction={false}
        focusTitleOnOpen
        confirmDisabled={!identityConfirmed || submittingExam}
        onConfirm={() => handleLiveSubmit('MANUAL')}
        extraContent={
          (
            <div className="space-y-3">
            <div className="rounded-lg border p-3 text-sm">
              <p className="break-words font-semibold">{studentIdentity}</p>
              <p>{[examTitle, selection?.ruangId, sessionDisplayLabel].filter(Boolean).join(' · ')}</p>
            </div>
            <label className="flex min-h-11 cursor-pointer items-start gap-2 py-2 text-sm">
              <input type="checkbox" checked={identityConfirmed} onChange={(e) => setIdentityConfirmed(e.target.checked)} />
              Identitas saya benar dan saya siap mengumpulkan jawaban.
            </label>
            {unansweredIndices.length > 0 ? (
            <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
              <p className="text-xs font-bold text-[var(--fg-primary)]">
                Soal yang belum dijawab (ketuk nomor untuk langsung memeriksa):
              </p>
              <div className="flex flex-wrap gap-2">
                {unansweredIndices.map((idx) => (
                  <Button
                    key={idx}
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setSubmitConfirmOpen(false);
                      setCurrentIdx(idx);
                    }}
                  >
                    Soal {idx + 1}
                  </Button>
                ))}
              </div>
            </div>
            ) : null}
            {doubtIndices.length > 0 ? (
              <div className="space-y-2 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-3" data-testid="doubt-chips">
                <p className="text-xs font-bold text-[var(--fg-primary)]">Soal yang ditandai ragu-ragu:</p>
                <div className="flex flex-wrap gap-2">
                  {doubtIndices.map((idx) => (
                    <Button
                      key={`ragu-${idx}`}
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setSubmitConfirmOpen(false);
                        setCurrentIdx(idx);
                      }}
                    >
                      Soal {idx + 1}
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}
            </div>
          )
        }
      />

      <NativeDialog
        open={shortcutHelpOpen}
        onOpenChange={setShortcutHelpOpen}
        title="Pintasan Keyboard Ujian"
        description="Gunakan pintasan ini saat fokus berada pada judul soal. Tekan Tab untuk berpindah ke pilihan jawaban."
        closedBy="any"
      >
        <div className="space-y-3 text-xs text-[var(--fg-secondary)]">
          <ul className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
            <li className="flex items-center justify-between gap-2">
              <span>Soal sebelumnya / berikutnya</span>
              <span className="font-mono font-semibold text-[var(--fg-primary)]">Panah Kiri / Kanan atau P / N</span>
            </li>
            <li className="flex items-center justify-between gap-2">
              <span>Pilih jawaban Pilihan Ganda (PG)</span>
              <span className="font-mono font-semibold text-[var(--fg-primary)]">A–E atau 1–5</span>
            </li>
            <li className="flex items-center justify-between gap-2">
              <span>Tandai atau hapus tanda Ragu-ragu</span>
              <span className="font-mono font-semibold text-[var(--fg-primary)]">R atau F</span>
            </li>
            <li className="flex items-center justify-between gap-2">
              <span>Buka panduan pintasan</span>
              <span className="font-mono font-semibold text-[var(--fg-primary)]">?</span>
            </li>
          </ul>
          <p className="text-[11px] text-[var(--fg-muted)]">
            Pintasan huruf jawaban hanya berlaku pada soal Pilihan Ganda (PG) dan dinonaktifkan pada soal Benar/Salah (BS) maupun Pilihan Ganda Kompleks (PGK).
          </p>
          <div className="flex justify-end">
            <Button type="button" size="sm" variant="outline" onClick={() => setShortcutHelpOpen(false)}>
              Tutup
            </Button>
          </div>
        </div>
      </NativeDialog>
    </div>
  );
};

export type { ExamQuestionFixture };
