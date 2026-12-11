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
import { ExamWatermarkOverlay } from '@/components/exam/ExamWatermarkOverlay';
import { ConsequenceConfirmDialog } from '@/components/patterns/ConsequenceConfirmDialog';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { useLiveAnnouncer } from '@/components/patterns/LiveAnnouncer';
import { SkipLink } from '@/components/patterns/SkipLink';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import { NativeSheet } from '@/components/ui/sheet';
import { HELP_CATEGORY_OPTIONS, studentRequestHelpRpc, type HelpRequestCategory } from '@/lib/sl10GovernanceApi';
import { useAuth } from '@/features/auth/AuthContext';
import { useI18n } from '@/i18n/I18nContext';
import {
  claimExamWriterLeaseRpc,
  fetchRealtimeEventsRpc,
  finalizeViolationGraceRpc,
  getAttemptQuestionsRpc,
  getAttemptStateRpc,
  recordExamIntegrityEventRpc,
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
import { attachOfficialExamProtection } from '@/lib/contentProtection';
import {
  buildDisplayedOptionEntries,
  resolveCanonicalOptionForDisplayKey,
  type DisplayedOptionEntry,
} from '@/lib/questionPresentation';
import {
  computeIncidentBackoffMs,
  ExamIncidentController,
  observeVisibilityStateEntries,
  type AttemptGenerationContext,
} from '@/lib/examIncidentController';
import { createExamDwellTracker, type ExamDwellTracker } from '@/lib/examDwellTracker';
import { createExamTabLeaseManager, type ExamTabLeaseManager } from '@/lib/examTabLease';
import { sameOptionalIsoInstant, type ValidatedSaveBatchOutcome } from '@/lib/answerAckContract';
import {
  acknowledgeBatchSaved,
  atomicQuarantineAndClearAttempt,
  broadcastExamTabMessage,
  buildRpcAnswerPayload,
  chunkAnswerBatch,
  createBlankAnswerValue,
  deleteIncidentJournalEntry,
  formatCanonicalLegacyAnswer,
  getAttemptAnswers,
  getAttemptIncidentJournal,
  getAttemptMeta,
  getContinuityNonce,
  getQuarantineDegradedState,
  getStorageHealthStatus,
  isStudentAnswerFilled,
  markBatchSyncDelayed,
  markBatchSyncing,
  mergeMonotonicAnswerSnapshots,
  purgeAttemptLocalArtifacts,
  putLocalAnswerEdit,
  getCachedAttemptQuestions,
  saveCachedAttemptQuestions,
  saveIncidentJournalEntry,
  reconcileServerAndLocalAnswers,
  retryQuarantineAndClearAttempt,
  saveAttemptMeta,
  saveContinuityNonce,
  subscribeExamTabMessages,
  subscribeQuarantineDegraded,
  subscribeStorageHealth,
  updateAttemptOutboxCursor,
  updateAttemptPendingSubmit,
  type ActiveGenerationGuard,
  type LocalAnswerRecord,
  type QuarantineDegradedState,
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

function makeClientOperationUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const hex = () => Math.floor(Math.random() * 16).toString(16);
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) =>
    c === 'x' ? hex() : ((parseInt(hex(), 16) & 0x3) | 0x8).toString(16)
  );
}

const AUTHORITATIVE_CONFLICT_CODES = new Set([
  'RESET_GENERATION_MISMATCH',
  'RESET_GENERATION_REQUIRED',
  'STALE_BEFORE_RESET',
  'STALE_CONTINUITY_NONCE',
  'CONTINUITY_NONCE_MISMATCH',
  'WRITER_LEASE_MISMATCH',
  'EQUAL_REVISION_CONFLICT',
  'ATTEMPT_BLOCKED',
  'ATTEMPT_STOPPED',
  'ATTEMPT_FINALIZED',
  'INCIDENT_GENERATION_MISMATCH',
]);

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
  const hasConflict = list.some(
    (r) => r.revision > r.serverConfirmedRevision && r.syncState === 'CONFLICT_RECONCILE'
  );
  if (hasConflict) return 'CONFLICT_RECONCILE';
  const hasUnsynced = list.some((r) => r.revision > r.serverConfirmedRevision);
  if (!hasUnsynced) {
    return list.some((record) => isStudentAnswerFilled(record.answer)) ? 'SERVER_CONFIRMED' : 'IDLE';
  }
  const hasConfirmed = list.some((r) => r.serverConfirmedRevision > 0);
  const hasDelayed = list.some(
    (r) => r.revision > r.serverConfirmedRevision && r.syncState === 'SYNC_DELAYED'
  );
  if (!isOnline || hasDelayed) return 'SYNC_DELAYED';
  if (hasConfirmed) return 'PARTIAL_CONFIRMED';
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
  const [quarantineDegradedState, setQuarantineDegradedState] = useState<QuarantineDegradedState | null>(null);
  const [retryingQuarantine, setRetryingQuarantine] = useState(false);
  const [siblingTabDetected, setSiblingTabDetected] = useState(false);
  const [siblingTabDismissed, setSiblingTabDismissed] = useState(false);
  const [watermarkCode, setWatermarkCode] = useState<string | null>(null);
  const [isConcealed, setIsConcealed] = useState(false);
  const [isPrintConcealed, setIsPrintConcealed] = useState(false);
  const [tabLeaseFrozen, setTabLeaseFrozen] = useState(false);
  const [tabLeaseNotice, setTabLeaseNotice] = useState<string | null>(null);
  const [conflictNotice, setConflictNotice] = useState<string | null>(null);
  const [lastAutosaveSuccessMs, setLastAutosaveSuccessMs] = useState<number>(0);
  const [lastHeartbeatSuccessMs, setLastHeartbeatSuccessMs] = useState<number>(0);
  const [helpDialogOpen, setHelpDialogOpen] = useState(false);
  const [helpCategory, setHelpCategory] = useState<HelpRequestCategory>('TEKNIS');
  const [helpMessage, setHelpMessage] = useState('');
  const [helpBusy, setHelpBusy] = useState(false);
  const [helpFeedback, setHelpFeedback] = useState<string | null>(null);
  const [directedWarningBanner, setDirectedWarningBanner] = useState<string | null>(null);
  const [inspectionHoldNotice, setInspectionHoldNotice] = useState<string | null>(null);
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
  const continuityNonceRef = useRef<string | null>(null);
  const writerLeaseEpochRef = useRef<number>(0);
  const activeIncidentIdRef = useRef<string | null>(null);
  const tabLeaseFrozenRef = useRef<boolean>(false);
  const isConcealedRef = useRef<boolean>(false);
  const tabLeaseManagerRef = useRef<ExamTabLeaseManager | null>(null);
  const incidentControllerRef = useRef<ExamIncidentController | null>(null);
  const dwellTrackerRef = useRef<ExamDwellTracker | null>(null);
  if (!dwellTrackerRef.current) {
    dwellTrackerRef.current = createExamDwellTracker();
  }
  const lastDwellFlushMsRef = useRef<number>(0);
  const finalizeRetryCountRef = useRef<number>(0);
  const nextFinalizeRetryMsRef = useRef<number>(0);
  const examRootRef = useRef<HTMLDivElement | null>(null);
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
  const lastHeartbeatSuccessMsRef = useRef<number>(0);
  const activeAttemptIdRef = useRef<string | null>(liveAttemptId);
  const attemptGenerationSeqRef = useRef<number>(0);
  const attemptModeRef = useRef<'OFFICIAL' | 'PRACTICE'>(attemptMode);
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
    if (!liveAttemptId) {
      setQuarantineDegradedState(null);
      return;
    }
    setQuarantineDegradedState(getQuarantineDegradedState(liveAttemptId));
    return subscribeQuarantineDegraded(() => {
      setQuarantineDegradedState(getQuarantineDegradedState(liveAttemptId));
    });
  }, [liveAttemptId]);

  const isRequestContextCurrent = useCallback(
    (
      reqAttemptId: string,
      reqGenSeq: number,
      expectedResetCount: number,
      expectedResetAt: string | null,
      expectedLeaseEpoch?: number
    ): boolean => {
      if (tabLeaseFrozenRef.current) return false;
      if (activeAttemptIdRef.current !== reqAttemptId) return false;
      if (attemptGenerationSeqRef.current !== reqGenSeq) return false;
      if (resetCountRef.current !== expectedResetCount) return false;
      if (!sameOptionalIsoInstant(answerResetAtRef.current, expectedResetAt)) return false;
      if (
        typeof expectedLeaseEpoch === 'number' &&
        writerLeaseEpochRef.current !== expectedLeaseEpoch
      ) {
        return false;
      }
      return true;
    },
    []
  );

  const handleRetryQuarantineRecovery = useCallback(async () => {
    if (!liveAttemptId || retryingQuarantine) return;
    setRetryingQuarantine(true);
    try {
      const res = await retryQuarantineAndClearAttempt(liveAttemptId, {
        activeGen: {
          attemptId: liveAttemptId,
          answerResetAt: answerResetAtRef.current,
          resetCount: resetCountRef.current,
        },
        clearMetaAndQuestions: attemptStatusRef.current === 'NOT_STARTED',
      });
      setQuarantineDegradedState(getQuarantineDegradedState(liveAttemptId));
      if (res.ok) {
        setSyncErrorNotice(null);
        setConflictNotice(null);
        if (attemptStatusRef.current === 'NOT_STARTED') {
          setLiveLoadError({
            title:
              resetCountRef.current > 0
                ? 'Ujian telah diulang dari awal (reset) oleh pengawas.'
                : 'Sesi ujian Anda belum dimulai.',
            recovery:
              'Seluruh draf jawaban sebelumnya kini telah dipindahkan secara aman ke karantina IndexedDB. Silakan kembali ke Halaman Persiapan Ujian untuk memulai kembali.',
          });
        } else {
          void reloadAttemptRef.current?.();
        }
      } else if (res.degradedState) {
        setSyncErrorNotice(res.degradedState.message);
      }
    } finally {
      setRetryingQuarantine(false);
    }
  }, [liveAttemptId, retryingQuarantine]);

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

  const buildGenerationContext = useCallback((): AttemptGenerationContext | null => {
    if (!liveAttemptId) return null;
    return {
      attemptId: liveAttemptId,
      resetCount: resetCountRef.current,
      answerResetAt: answerResetAtRef.current,
      continuityNonce: continuityNonceRef.current,
      writerLeaseEpoch: writerLeaseEpochRef.current,
    };
  }, [liveAttemptId]);

  useEffect(() => {
    attemptModeRef.current = attemptMode;
  }, [attemptMode]);

  useEffect(() => {
    if (activeAttemptIdRef.current !== liveAttemptId) {
      activeAttemptIdRef.current = liveAttemptId;
      attemptGenerationSeqRef.current += 1;
    }
  }, [liveAttemptId]);

  const setConcealedImmediate = useCallback((concealed: boolean) => {
    isConcealedRef.current = concealed;
    setIsConcealed(concealed);
    if (examRootRef.current) {
      if (concealed) {
        examRootRef.current.classList.add('exam-concealed-active');
      } else {
        examRootRef.current.classList.remove('exam-concealed-active');
      }
    }
  }, []);

  const verifyAuthoritativeStateAndReconcile = useCallback(
    async (
      reqAttemptId: string,
      reqGenSeq: number,
      expectedResetCount: number,
      expectedResetAt: string | null,
      forceFetchAnswers: boolean
    ) => {
      if (!isLive || !session?.accessToken) return;
      if (activeAttemptIdRef.current !== reqAttemptId || attemptGenerationSeqRef.current !== reqGenSeq) {
        return;
      }
      try {
        const state = await getAttemptStateRpc(session.accessToken, reqAttemptId);
        if (activeAttemptIdRef.current !== reqAttemptId || attemptGenerationSeqRef.current !== reqGenSeq) {
          return;
        }
        lastAuthoritativeReconcileMsRef.current = Date.now();
        const confirmedReset =
          (state.reset_count ?? 0) > expectedResetCount ||
          (Boolean(state.answer_reset_at) &&
            !sameOptionalIsoInstant(state.answer_reset_at, expectedResetAt));
        if (confirmedReset) {
          const qRes = await atomicQuarantineAndClearAttempt(reqAttemptId, 'RESET_DETECTED', {
            clearMetaAndQuestions: true,
            activeGen: {
              attemptId: reqAttemptId,
              answerResetAt: state.answer_reset_at ?? null,
              resetCount: state.reset_count ?? 0,
            },
          });
          outboxCursorRef.current = 0;
          seenOutboxIdsRef.current.clear();
          attemptGenerationSeqRef.current += 1;
          if (!qRes.ok && qRes.degradedState) {
            setSyncErrorNotice(qRes.degradedState.message);
          }
          void reloadAttemptRef.current?.();
          return;
        }
        if (
          state.status === 'SUBMITTED' ||
          state.status === 'STOPPED' ||
          state.status === 'TIMED_OUT' ||
          state.violation_state.is_stopped ||
          state.violation_state.is_blocked
        ) {
          void reloadAttemptRef.current?.();
          return;
        }
        if (forceFetchAnswers) {
          const qData = await getAttemptQuestionsRpc(session.accessToken, reqAttemptId);
          if (
            tabLeaseFrozenRef.current ||
            activeAttemptIdRef.current !== reqAttemptId ||
            attemptGenerationSeqRef.current !== reqGenSeq
          ) {
            return;
          }
          const qResetAt = qData.answer_reset_at ?? null;
          const qResetCount = qData.reset_count ?? 0;
          if (
            qResetCount > expectedResetCount ||
            (Boolean(qResetAt) && !sameOptionalIsoInstant(qResetAt, expectedResetAt))
          ) {
            const qRes = await atomicQuarantineAndClearAttempt(reqAttemptId, 'RESET_DETECTED', {
              clearMetaAndQuestions: true,
              activeGen: {
                attemptId: reqAttemptId,
                answerResetAt: qResetAt,
                resetCount: qResetCount,
              },
            });
            outboxCursorRef.current = 0;
            seenOutboxIdsRef.current.clear();
            attemptGenerationSeqRef.current += 1;
            if (!qRes.ok && qRes.degradedState) {
              setSyncErrorNotice(qRes.degradedState.message);
            }
            void reloadAttemptRef.current?.();
            return;
          }
          const stmtCounts = qData.questions.map((q) => ({
            id_soal: q.id_soal,
            jenis_soal: q.jenis_soal,
            statementCount: q.jenis_soal === 'BS' ? Math.max(1, extractStatementTexts(q).length) : 3,
          }));
          const recOut = await reconcileServerAndLocalAnswers({
            attemptId: reqAttemptId,
            questions: stmtCounts,
            serverSavedAnswers: qData.saved_answers,
            serverAnswerResetAt: qResetAt,
            serverResetCount: qResetCount,
          });
          if (
            tabLeaseFrozenRef.current ||
            activeAttemptIdRef.current !== reqAttemptId ||
            attemptGenerationSeqRef.current !== reqGenSeq
          ) {
            return;
          }
          const activeGenGuard: ActiveGenerationGuard = {
            attemptId: reqAttemptId,
            answerResetAt: qResetAt,
            resetCount: qResetCount,
          };
          setLiveAnswersById((prev) => {
            const next = mergeMonotonicAnswerSnapshots(prev, recOut.recordsBySoal, activeGenGuard, {
              replaceForReset: recOut.resetDetected,
            });
            latestAnswersRef.current = next;
            return next;
          });
          if (!recOut.quarantineDurable && recOut.quarantineDegradedState) {
            setSyncErrorNotice(recOut.quarantineDegradedState.message);
          }
          setConflictNotice(null);
        }
      } catch {
        // Keep local unconfirmed drafts intact; periodic outbox/reconcile will retry safely
      }
    },
    [isLive, session?.accessToken]
  );

  const flushDirtyAnswers = useCallback(
    async (options?: { keepalive?: boolean }) => {
      if (
        !isLive ||
        !session?.accessToken ||
        !liveAttemptId ||
        liveFinalResultRef.current ||
        liveBlockStateRef.current ||
        tabLeaseFrozenRef.current
      ) {
        return;
      }
      if (isFlushingRef.current) {
        flushRequestedAgainRef.current = true;
        return;
      }

      const reqAttemptId = liveAttemptId;
      const reqGenSeq = attemptGenerationSeqRef.current;
      const batchResetAt = answerResetAtRef.current;
      const batchResetCount = resetCountRef.current;
      const batchNonce = continuityNonceRef.current;
      const batchLeaseEpoch = writerLeaseEpochRef.current;
      const batchMode = attemptModeRef.current;
      const batchGenGuard: ActiveGenerationGuard = {
        attemptId: reqAttemptId,
        answerResetAt: batchResetAt,
        resetCount: batchResetCount,
      };
      const currentSnapshot = latestAnswersRef.current;
      const dirtyItems = buildRpcAnswerPayload(currentSnapshot, 'CLIENT_AUTOSAVE', true, batchGenGuard);
      if (dirtyItems.length === 0) return;

      const sentMeta = dirtyItems.map((d) => ({ idSoal: d.id_soal, sentRevision: d.revision }));
      const chunks = options?.keepalive ? [dirtyItems.slice(0, 40)] : chunkAnswerBatch(dirtyItems, 250);

      isFlushingRef.current = true;
      void import('@/lib/examMedia')
        .then((m) => m.setExamMediaBackgroundPaused(true))
        .catch(() => undefined);
      setIsSyncing(true);
      setSyncErrorNotice(null);

      try {
        if (options?.keepalive) {
          // For pagehide/visibility-hidden keepalive, dispatch fetch synchronously before awaiting IDB
          void markBatchSyncing(reqAttemptId, sentMeta.slice(0, chunks[0]?.length ?? 0), batchGenGuard);
        } else {
          const syncingMap = await markBatchSyncing(reqAttemptId, sentMeta, batchGenGuard);
          if (
            isRequestContextCurrent(reqAttemptId, reqGenSeq, batchResetCount, batchResetAt, batchLeaseEpoch)
          ) {
            setLiveAnswersById((prev) => {
              const next = mergeMonotonicAnswerSnapshots(prev, syncingMap, batchGenGuard);
              latestAnswersRef.current = next;
              return next;
            });
          }
        }

        for (const chunk of chunks) {
          if (
            !isRequestContextCurrent(reqAttemptId, reqGenSeq, batchResetCount, batchResetAt, batchLeaseEpoch)
          ) {
            break;
          }
          const chunkMeta = chunk.map((d) => ({ idSoal: d.id_soal, sentRevision: d.revision }));
          const opId = makeClientOperationUuid();
          const res = await saveAnswerBatchRpc(session.accessToken, {
            attemptId: reqAttemptId,
            mode: batchMode,
            answers: chunk,
            heartbeat: true,
            keepalive: options?.keepalive,
            expectedResetCount: batchResetCount,
            expectedAnswerResetAt: batchResetAt,
            continuityNonce: batchNonce,
            operationId: opId,
            writerLeaseEpoch: batchLeaseEpoch > 0 ? batchLeaseEpoch : undefined,
          });

          // Late response from a superseded attempt/reset/lease/tab MUST NOT mutate active state
          if (
            !isRequestContextCurrent(reqAttemptId, reqGenSeq, batchResetCount, batchResetAt, batchLeaseEpoch)
          ) {
            return;
          }

          const v: ValidatedSaveBatchOutcome = res.validation;

          if (v.kind === 'ALL_CONFIRMED') {
            setConflictNotice(null);
            const ackMap = await acknowledgeBatchSaved(reqAttemptId, chunkMeta, {
              expectedAnswerResetAt: batchResetAt,
              expectedResetCount: batchResetCount,
              expectedWriterLeaseEpoch: batchLeaseEpoch > 0 ? batchLeaseEpoch : 0,
              expectedOperationId: opId,
              validatedEnvelope: v,
            });
            if (
              !isRequestContextCurrent(reqAttemptId, reqGenSeq, batchResetCount, batchResetAt, batchLeaseEpoch)
            ) {
              return;
            }
            const nextMerged = mergeMonotonicAnswerSnapshots(latestAnswersRef.current, ackMap, batchGenGuard);
            latestAnswersRef.current = nextMerged;
            setLiveAnswersById((prev) => {
              const next = mergeMonotonicAnswerSnapshots(prev, ackMap, batchGenGuard);
              latestAnswersRef.current = next;
              return next;
            });
            const allConfirmedNow =
              Object.keys(nextMerged).length > 0 &&
              Object.values(nextMerged).every(
                (r) => r.revision <= r.serverConfirmedRevision && r.syncState === 'SERVER_CONFIRMED'
              );
            const savedAtMs = Date.now();
            lastAuthoritativeReconcileMsRef.current = savedAtMs;
            if (allConfirmedNow) {
              lastAutosaveSuccessMsRef.current = savedAtMs;
              setLastAutosaveSuccessMs(savedAtMs);
            }
            broadcastExamTabMessage({
              type: 'ANSWERS_UPDATED',
              attemptId: reqAttemptId,
              senderTabId: tabIdRef.current,
              timestampMs: savedAtMs,
            });
          } else if (v.kind === 'PARTIAL_CONFLICT') {
            const ackMap = await acknowledgeBatchSaved(reqAttemptId, chunkMeta, {
              expectedAnswerResetAt: batchResetAt,
              expectedResetCount: batchResetCount,
              expectedWriterLeaseEpoch: batchLeaseEpoch > 0 ? batchLeaseEpoch : 0,
              expectedOperationId: opId,
              validatedEnvelope: v,
            });
            if (
              !isRequestContextCurrent(reqAttemptId, reqGenSeq, batchResetCount, batchResetAt, batchLeaseEpoch)
            ) {
              return;
            }
            setLiveAnswersById((prev) => {
              const next = mergeMonotonicAnswerSnapshots(prev, ackMap, batchGenGuard);
              latestAnswersRef.current = next;
              return next;
            });
            setConflictNotice(
              'Sebagian jawaban berbeda dengan revisi terbaru di server. Memeriksa data resmi tanpa menghapus draf lokal...'
            );
            void verifyAuthoritativeStateAndReconcile(reqAttemptId, reqGenSeq, batchResetCount, batchResetAt, true);
            return;
          } else if (v.kind === 'CONTEXT_MISMATCH') {
            const delayed = await markBatchSyncDelayed(
              reqAttemptId,
              chunkMeta,
              'SYNC_DELAYED',
              batchGenGuard
            );
            if (
              !isRequestContextCurrent(reqAttemptId, reqGenSeq, batchResetCount, batchResetAt, batchLeaseEpoch)
            ) {
              return;
            }
            setLiveAnswersById((prev) => {
              const next = mergeMonotonicAnswerSnapshots(prev, delayed, batchGenGuard);
              latestAnswersRef.current = next;
              return next;
            });
            setConflictNotice(
              'Terdeteksi pembaruan sesi atau generasi reset dari server. Memverifikasi status resmi sebelum menyinkronkan...'
            );
            void verifyAuthoritativeStateAndReconcile(reqAttemptId, reqGenSeq, batchResetCount, batchResetAt, false);
            return;
          } else if (v.kind === 'MALFORMED' || v.kind === 'HEARTBEAT_ACCEPTED') {
            const delayed = await markBatchSyncDelayed(
              reqAttemptId,
              chunkMeta,
              'SYNC_DELAYED',
              batchGenGuard
            );
            if (
              !isRequestContextCurrent(reqAttemptId, reqGenSeq, batchResetCount, batchResetAt, batchLeaseEpoch)
            ) {
              return;
            }
            setLiveAnswersById((prev) => {
              const next = mergeMonotonicAnswerSnapshots(prev, delayed, batchGenGuard);
              latestAnswersRef.current = next;
              return next;
            });
            setSyncErrorNotice(
              'Respons server belum lengkap untuk mengonfirmasi seluruh butir. Jawaban tetap aman di perangkat.'
            );
            return;
          } else {
            // DOMAIN_REJECTED (saved: false)
            const targetState =
              res.error_code === 'EQUAL_REVISION_CONFLICT' ? 'CONFLICT_RECONCILE' : 'SYNC_DELAYED';
            const delayed = await markBatchSyncDelayed(
              reqAttemptId,
              chunkMeta,
              targetState,
              batchGenGuard
            );
            if (
              !isRequestContextCurrent(reqAttemptId, reqGenSeq, batchResetCount, batchResetAt, batchLeaseEpoch)
            ) {
              return;
            }
            setLiveAnswersById((prev) => {
              const next = mergeMonotonicAnswerSnapshots(prev, delayed, batchGenGuard);
              latestAnswersRef.current = next;
              return next;
            });

            if (res.reason === 'DEADLINE_EXPIRED') {
              setSyncErrorNotice('Waktu ujian telah berakhir pada server; mengumpulkan jawaban akhir...');
            } else if (res.reason === 'BLOCKED' || res.reason === 'STOPPED') {
              setSyncErrorNotice('Sesi dikunci atau dihentikan pengawas. Memeriksa status terbaru...');
              void verifyAuthoritativeStateAndReconcile(reqAttemptId, reqGenSeq, batchResetCount, batchResetAt, false);
              return;
            } else if (
              (res.error_code && AUTHORITATIVE_CONFLICT_CODES.has(res.error_code)) ||
              (res.reason && AUTHORITATIVE_CONFLICT_CODES.has(res.reason))
            ) {
              setConflictNotice(
                'Status sesi ujian diperbarui oleh server atau pengawas. Memeriksa kondisi resmi terbaru...'
              );
              void verifyAuthoritativeStateAndReconcile(
                reqAttemptId,
                reqGenSeq,
                batchResetCount,
                batchResetAt,
                res.error_code === 'EQUAL_REVISION_CONFLICT'
              );
              return;
            } else {
              setSyncErrorNotice('Jawaban aman di perangkat dan menunggu konfirmasi server.');
            }
          }
        }
      } catch (err) {
        if (err instanceof InsforgeApiError && err.isAuthExpired) {
          handleAuthExpiration(err.userMessage);
          return;
        }
        const delayed = await markBatchSyncDelayed(
          reqAttemptId,
          sentMeta,
          'SYNC_DELAYED',
          batchGenGuard
        );
        if (
          isRequestContextCurrent(reqAttemptId, reqGenSeq, batchResetCount, batchResetAt, batchLeaseEpoch)
        ) {
          setLiveAnswersById((prev) => {
            const next = mergeMonotonicAnswerSnapshots(prev, delayed, batchGenGuard);
            latestAnswersRef.current = next;
            return next;
          });
        }
        if (err instanceof InsforgeApiError && AUTHORITATIVE_CONFLICT_CODES.has(err.code)) {
          setConflictNotice(err.userMessage);
          setSyncErrorNotice(err.userMessage);
          void verifyAuthoritativeStateAndReconcile(
            reqAttemptId,
            reqGenSeq,
            batchResetCount,
            batchResetAt,
            err.code === 'EQUAL_REVISION_CONFLICT'
          );
        } else {
          setSyncErrorNotice(
            err instanceof InsforgeApiError
              ? err.userMessage
              : 'Koneksi ke server melambat. Jawaban Anda aman tersimpan di perangkat.'
          );
        }
      } finally {
        isFlushingRef.current = false;
        void import('@/lib/examMedia')
          .then((m) => m.setExamMediaBackgroundPaused(isSubmittingRef.current))
          .catch(() => undefined);
        setIsSyncing(false);
        if (flushRequestedAgainRef.current && !tabLeaseFrozenRef.current) {
          flushRequestedAgainRef.current = false;
          void flushDirtyAnswers();
        }
      }
    },
    [
      handleAuthExpiration,
      isLive,
      isRequestContextCurrent,
      liveAttemptId,
      session?.accessToken,
      verifyAuthoritativeStateAndReconcile,
    ]
  );

  const handleFinalizeGrace = useCallback(
    async (reason = 'GRACE_25S_EXPIRED') => {
      if (!isLive || !session?.accessToken || !liveAttemptId || graceFinalizingRef.current || isSubmittingRef.current) {
        return;
      }
      graceFinalizingRef.current = true;
      const gen = buildGenerationContext();
      const incidentId = activeIncidentIdRef.current;
      try {
        const finalPayload = buildRpcAnswerPayload(latestAnswersRef.current, 'VIOLATION_MERGE', false, {
          attemptId: liveAttemptId,
          answerResetAt: answerResetAtRef.current,
          resetCount: resetCountRef.current,
        }).slice(0, 250);
        const res = await finalizeViolationGraceRpc(session.accessToken, {
          attemptId: liveAttemptId,
          reason,
          finalAnswers: finalPayload,
          incidentId,
          expectedResetCount: resetCountRef.current,
          expectedAnswerResetAt: answerResetAtRef.current,
          continuityNonce: continuityNonceRef.current,
          writerLeaseEpoch: writerLeaseEpochRef.current > 0 ? writerLeaseEpochRef.current : undefined,
        });

        finalizeRetryCountRef.current = 0;
        nextFinalizeRetryMsRef.current = 0;
        setLiveGraceUntilIso(null);
        if (typeof res.violation_count === 'number') {
          setLiveViolationCount(res.violation_count);
        }
        if (incidentId) {
          void deleteIncidentJournalEntry(liveAttemptId, incidentId);
        }

        if (res.action === 'BLOCKED_NEED_TOKEN') {
          if (gen) {
            incidentControllerRef.current?.resolveFromServer(gen, {
              kind: 'BLOCKED',
              incidentId: incidentId ?? undefined,
            });
          }
          activeIncidentIdRef.current = null;
          setConcealedImmediate(true);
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
          if (gen) {
            incidentControllerRef.current?.resolveFromServer(gen, { kind: 'STOPPED' });
          }
          activeIncidentIdRef.current = null;
          await purgeAttemptLocalArtifacts(liveAttemptId, {
            preserveUnreconciled: false,
            recordTombstoneReason: 'STOPPED_BY_PROCTOR',
          });
          void import('@/lib/examMedia')
            .then((m) =>
              m.purgeUnauthorizedMediaCache({
                activeUserId: session.userId,
                activeAttemptId: null,
              })
            )
            .catch(() => undefined);
          liveFinalResultRef.current = res.result;
          attemptStatusRef.current = 'STOPPED';
          setLiveFinalResult(res.result);
          return;
        }

        if (res.action === 'ALREADY_FINALIZED') {
          const submitted = await submitExamAttemptRpc(session.accessToken, {
            attemptId: liveAttemptId,
            finalAnswers: finalPayload,
            status: 'SELESAI',
            expectedResetCount: resetCountRef.current,
            expectedAnswerResetAt: answerResetAtRef.current,
            continuityNonce: continuityNonceRef.current,
            operationId: makeClientOperationUuid(),
            writerLeaseEpoch: writerLeaseEpochRef.current > 0 ? writerLeaseEpochRef.current : undefined,
          });
          await purgeAttemptLocalArtifacts(liveAttemptId, {
            preserveUnreconciled: false,
            recordTombstoneReason: submitted.status === 'DIBERHENTIKAN' ? 'STOPPED_BY_PROCTOR' : 'SUBMITTED',
          });
          void import('@/lib/examMedia')
            .then((m) =>
              m.purgeUnauthorizedMediaCache({
                activeUserId: session.userId,
                activeAttemptId: null,
              })
            )
            .catch(() => undefined);
          liveFinalResultRef.current = submitted;
          setLiveFinalResult(submitted);
        }
      } catch (err) {
        if (err instanceof InsforgeApiError && err.isAuthExpired) {
          handleAuthExpiration(err.userMessage);
          return;
        }
        finalizeRetryCountRef.current += 1;
        nextFinalizeRetryMsRef.current =
          Date.now() + computeIncidentBackoffMs(finalizeRetryCountRef.current - 1);
        if (gen) {
          incidentControllerRef.current?.resolveFromServer(gen, {
            kind: 'TRANSIENT_FAILURE',
            incidentId: incidentId ?? undefined,
          });
        }
        setSyncErrorNotice(
          err instanceof InsforgeApiError
            ? err.userMessage
            : 'Gagal menyinkronkan status peringatan ke server; mencoba ulang otomatis.'
        );
      } finally {
        graceFinalizingRef.current = false;
      }
    },
    [buildGenerationContext, handleAuthExpiration, isLive, liveAttemptId, session?.accessToken, session?.userId, setConcealedImmediate]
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
        const submitAttemptId = liveAttemptId;
        const submitGenSeq = attemptGenerationSeqRef.current;
        const genNonce = continuityNonceRef.current;
        const genResetCount = resetCountRef.current;
        const genResetAt = answerResetAtRef.current;
        const genLeaseEpoch = writerLeaseEpochRef.current;
        const submitGenGuard: ActiveGenerationGuard = {
          attemptId: submitAttemptId,
          answerResetAt: genResetAt,
          resetCount: genResetCount,
        };
        const allAnswers = buildRpcAnswerPayload(
          latestAnswersRef.current,
          'FINAL_SUBMIT',
          false,
          submitGenGuard
        );

        // If >250 answered questions exist, pre-flush excess chunks cleanly before final 250-item submit
        if (allAnswers.length > 250) {
          const overflowChunks = chunkAnswerBatch(allAnswers.slice(0, allAnswers.length - 250), 250);
          for (const chunk of overflowChunks) {
            if (
              !isRequestContextCurrent(submitAttemptId, submitGenSeq, genResetCount, genResetAt, genLeaseEpoch)
            ) {
              return;
            }
            const chunkMeta = chunk.map((d) => ({ idSoal: d.id_soal, sentRevision: d.revision }));
            const chunkOpId = makeClientOperationUuid();
            const chunkRes = await saveAnswerBatchRpc(session.accessToken, {
              attemptId: submitAttemptId,
              mode: attemptModeRef.current,
              answers: chunk,
              heartbeat: true,
              expectedResetCount: genResetCount,
              expectedAnswerResetAt: genResetAt,
              continuityNonce: genNonce,
              operationId: chunkOpId,
              writerLeaseEpoch: genLeaseEpoch > 0 ? genLeaseEpoch : undefined,
            });
            if (
              !isRequestContextCurrent(submitAttemptId, submitGenSeq, genResetCount, genResetAt, genLeaseEpoch)
            ) {
              return;
            }
            if (chunkRes.validation.kind !== 'ALL_CONFIRMED') {
              const targetState =
                chunkRes.error_code === 'EQUAL_REVISION_CONFLICT' ? 'CONFLICT_RECONCILE' : 'SYNC_DELAYED';
              const delayed = await markBatchSyncDelayed(
                submitAttemptId,
                chunkMeta,
                targetState,
                submitGenGuard
              );
              if (
                isRequestContextCurrent(submitAttemptId, submitGenSeq, genResetCount, genResetAt, genLeaseEpoch)
              ) {
                setLiveAnswersById((prev) => {
                  const merged = mergeMonotonicAnswerSnapshots(prev, delayed, submitGenGuard);
                  latestAnswersRef.current = merged;
                  return merged;
                });
              }
              setSubmitRetryPending(true);
              setSyncErrorNotice(
                'Sebagian jawaban belum terkonfirmasi server sebelum pengumpulan. Jawaban lokal tetap aman; silakan tekan Kumpulkan lagi.'
              );
              return;
            }
            const ackMap = await acknowledgeBatchSaved(submitAttemptId, chunkMeta, {
              expectedAnswerResetAt: genResetAt,
              expectedResetCount: genResetCount,
              expectedWriterLeaseEpoch: genLeaseEpoch > 0 ? genLeaseEpoch : 0,
              expectedOperationId: chunkOpId,
              validatedEnvelope: chunkRes.validation,
            });
            if (
              !isRequestContextCurrent(submitAttemptId, submitGenSeq, genResetCount, genResetAt, genLeaseEpoch)
            ) {
              return;
            }
            setLiveAnswersById((prev) => {
              const merged = mergeMonotonicAnswerSnapshots(prev, ackMap, submitGenGuard);
              latestAnswersRef.current = merged;
              return merged;
            });
          }
        }
        if (
          !isRequestContextCurrent(submitAttemptId, submitGenSeq, genResetCount, genResetAt, genLeaseEpoch)
        ) {
          return;
        }
        const finalAnswers = allAnswers.length > 250 ? allAnswers.slice(-250) : allAnswers;
        if (attemptMode === 'OFFICIAL' && dwellTrackerRef.current?.hasPendingDelta()) {
          const dwellSummary = dwellTrackerRef.current.buildBoundedSummary();
          dwellTrackerRef.current.markFlushed();
          lastDwellFlushMsRef.current = Date.now();
          void recordExamIntegrityEventRpc(session.accessToken, {
            attemptId: liveAttemptId,
            eventUuid: makeClientOperationUuid(),
            eventCategory: 'NON_CHEATING_SIGNAL',
            signalCode: 'DWELL_SUMMARY_BATCH',
            signals: { ...dwellSummary },
            expectedResetCount: genResetCount,
            expectedAnswerResetAt: genResetAt,
            continuityNonce: genNonce,
            writerLeaseEpoch: genLeaseEpoch > 0 ? genLeaseEpoch : undefined,
          }).catch(() => undefined);
        }
        const res = await submitExamAttemptRpc(session.accessToken, {
          attemptId: liveAttemptId,
          finalAnswers,
          status: 'SELESAI',
          expectedResetCount: genResetCount,
          expectedAnswerResetAt: genResetAt,
          continuityNonce: genNonce,
          operationId: makeClientOperationUuid(),
          writerLeaseEpoch: genLeaseEpoch > 0 ? genLeaseEpoch : undefined,
        });
        await updateAttemptPendingSubmit(liveAttemptId, null);
        await purgeAttemptLocalArtifacts(liveAttemptId, {
          preserveUnreconciled: false,
          recordTombstoneReason: res.status === 'DIBERHENTIKAN' ? 'STOPPED_BY_PROCTOR' : 'SUBMITTED',
        });
        void import('@/lib/examMedia')
          .then((m) =>
            m.purgeUnauthorizedMediaCache({
              activeUserId: session.userId,
              activeAttemptId: null,
            })
          )
          .catch(() => undefined);
        const gen = buildGenerationContext();
        if (gen) {
          incidentControllerRef.current?.resolveFromServer(gen, { kind: 'SUBMITTED' });
        }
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
    [
      attemptMode,
      buildGenerationContext,
      handleAuthExpiration,
      isLive,
      isRequestContextCurrent,
      liveAttemptId,
      session?.accessToken,
      session?.userId,
      setSubmitConfirmOpen,
    ]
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
      const storedScopeNonce =
        state.sesi_id && state.paket_id && session.linkedEntityId
          ? await getContinuityNonce(session.linkedEntityId, state.sesi_id, state.paket_id).catch(() => null)
          : null;
      continuityNonceRef.current =
        state.continuity_nonce ?? prevMeta?.continuityNonce ?? storedScopeNonce ?? null;
      if (state.continuity_nonce && state.sesi_id && state.paket_id && session.linkedEntityId) {
        void saveContinuityNonce(
          session.linkedEntityId,
          state.sesi_id,
          state.paket_id,
          state.continuity_nonce,
          liveAttemptId
        );
      }
      writerLeaseEpochRef.current =
        typeof state.active_writer_lease_epoch === 'number' ? state.active_writer_lease_epoch : 0;
      attemptGenerationSeqRef.current += 1;
      setWatermarkCode(state.participant_watermark_code ?? null);
      if (!incidentControllerRef.current) {
        incidentControllerRef.current = new ExamIncidentController();
      }
      incidentControllerRef.current.arm({
        attemptId: liveAttemptId,
        resetCount: resetCountRef.current,
        answerResetAt: answerResetAtRef.current,
        continuityNonce: continuityNonceRef.current,
        writerLeaseEpoch: writerLeaseEpochRef.current,
      });
      if (state.violation_state.active_incident_id) {
        activeIncidentIdRef.current = state.violation_state.active_incident_id;
      }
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
          expectedResetCount: resetCountRef.current,
          expectedAnswerResetAt: answerResetAtRef.current,
          continuityNonce: continuityNonceRef.current,
          operationId: makeClientOperationUuid(),
          writerLeaseEpoch: writerLeaseEpochRef.current > 0 ? writerLeaseEpochRef.current : undefined,
        });
        await purgeAttemptLocalArtifacts(liveAttemptId, {
          preserveUnreconciled: false,
          recordTombstoneReason: res.status === 'DIBERHENTIKAN' ? 'STOPPED_BY_PROCTOR' : 'SUBMITTED',
        });
        void import('@/lib/examMedia')
          .then((m) =>
            m.purgeUnauthorizedMediaCache({
              activeUserId: session.userId,
              activeAttemptId: null,
            })
          )
          .catch(() => undefined);
        liveFinalResultRef.current = res;
        setLiveFinalResult(res);
        setLiveLoading(false);
        return;
      }

      // Not started or reset cleanly by Proctor/Admin -> require durable single-tx quarantine before clearing stale draft
      if (state.status === 'NOT_STARTED') {
        const isProctorReset = (state.reset_count ?? 0) > 0;
        let quarantineOk = true;
        let degradedMsg: string | null = null;
        if (isProctorReset) {
          const qRes = await atomicQuarantineAndClearAttempt(liveAttemptId, 'RESET_DETECTED', {
            clearMetaAndQuestions: true,
            activeGen: {
              attemptId: liveAttemptId,
              answerResetAt: state.answer_reset_at ?? null,
              resetCount: state.reset_count ?? 0,
            },
          });
          quarantineOk = qRes.ok;
          degradedMsg = qRes.degradedState?.message ?? null;
          if (qRes.ok) {
            await purgeAttemptLocalArtifacts(liveAttemptId, {
              preserveUnreconciled: false,
              recordTombstoneReason: 'RESET',
            });
          }
        } else {
          await purgeAttemptLocalArtifacts(liveAttemptId, {
            preserveUnreconciled: false,
            recordTombstoneReason: undefined,
          });
        }
        if (quarantineOk) {
          void import('@/lib/examMedia')
            .then((m) =>
              m.purgeUnauthorizedMediaCache({
                activeUserId: session.userId,
                activeAttemptId: null,
              })
            )
            .catch(() => undefined);
        }
        activeIncidentIdRef.current = null;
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
            isProctorReset
              ? 'Ujian telah diulang dari awal (reset) oleh pengawas.'
              : 'Sesi ujian Anda belum dimulai.',
          recovery: quarantineOk
            ? 'Seluruh jawaban sebelumnya telah dibersihkan dengan aman. Silakan kembali ke Halaman Persiapan Ujian untuk memulai kembali.'
            : degradedMsg ??
              'Sebagian draf lama belum berhasil dipindahkan ke karantina IndexedDB sehingga tetap dipertahankan lokal tanpa dikirim ulang. Coba pulihkan karantina sebelum melanjutkan.',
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
            continuityNonce: continuityNonceRef.current,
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
          continuityNonce: continuityNonceRef.current,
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
        continuityNonce: continuityNonceRef.current,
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

      const activeLoadGen: ActiveGenerationGuard = {
        attemptId: liveAttemptId,
        answerResetAt: qData.answer_reset_at ?? null,
        resetCount: qData.reset_count ?? 0,
      };
      setLiveAnswersById((prev) => {
        const next = mergeMonotonicAnswerSnapshots(prev, reconciled.recordsBySoal, activeLoadGen, {
          replaceForReset: reconciled.resetDetected,
        });
        latestAnswersRef.current = next;
        return next;
      });
      liveBlockStateRef.current = null;
      setLiveBlockState(null);
      setLiveLoading(false);
      if (!reconciled.quarantineDurable && reconciled.quarantineDegradedState) {
        setSyncErrorNotice(reconciled.quarantineDegradedState.message);
      }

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

      // F06: Never revive cached offline questions when server returned an explicit 4xx denial
      const isExplicitClientDenial =
        err instanceof InsforgeApiError &&
        typeof err.status === 'number' &&
        err.status >= 400 &&
        err.status < 500;

      if (isExplicitClientDenial) {
        if (err.status === 403 || err.status === 404 || err.status === 410) {
          void purgeAttemptLocalArtifacts(liveAttemptId, {
            preserveUnreconciled: false,
            recordTombstoneReason: 'FORBIDDEN',
          });
          void import('@/lib/examMedia')
            .then((m) =>
              m.purgeUnauthorizedMediaCache({
                activeUserId: session.userId,
                activeAttemptId: null,
              })
            )
            .catch(() => undefined);
        }
        setLiveLoading(false);
        setLiveLoadError({ title: err.userMessage, recovery: err.recoveryHint });
        return;
      }

      // Offline reload fallback (network / 5xx only): hydrate attempt & questions cleanly from IndexedDB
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
          resetCountRef.current = cachedMeta.resetCount ?? cachedSnap.resetCount ?? 0;
          answerResetAtRef.current = cachedMeta.answerResetAt ?? cachedSnap.answerResetAt ?? null;
          continuityNonceRef.current = cachedMeta.continuityNonce ?? cachedSnap.continuityNonce ?? null;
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
            serverAnswerResetAt: answerResetAtRef.current,
            serverResetCount: resetCountRef.current,
          });
          const fallbackGen: ActiveGenerationGuard = {
            attemptId: liveAttemptId,
            answerResetAt: answerResetAtRef.current,
            resetCount: resetCountRef.current,
          };
          setLiveAnswersById((prev) => {
            const next = mergeMonotonicAnswerSnapshots(prev, reconciled.recordsBySoal, fallbackGen, {
              replaceForReset: reconciled.resetDetected,
            });
            latestAnswersRef.current = next;
            return next;
          });
          // Do not overwrite an already-active server lock when offline reload fails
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
      dwellTrackerRef.current?.markVisibleAndOnline();
      finalizeRetryCountRef.current = 0;
      nextFinalizeRetryMsRef.current = 0;
      if (session?.accessToken) {
        void syncServerTimeRpc(session.accessToken).catch(() => undefined);
        void (async () => {
          // F06: reconcile local incident journal & authoritative state BEFORE flushing pending answers
          const pendingIncidents = await getAttemptIncidentJournal(liveAttemptId).catch(() => []);
          for (const ep of pendingIncidents) {
            if (ep.resetCount !== resetCountRef.current) {
              await deleteIncidentJournalEntry(liveAttemptId, ep.incidentId);
              continue;
            }
            try {
              await reportViolationPendingRpc(session.accessToken!, {
                attemptId: liveAttemptId,
                reason: ep.primaryReason,
                graceSeconds: 25,
                incidentId: ep.incidentId,
                expectedResetCount: ep.resetCount,
                expectedAnswerResetAt: ep.answerResetAt,
                continuityNonce: ep.continuityNonce,
                writerLeaseEpoch: writerLeaseEpochRef.current > 0 ? writerLeaseEpochRef.current : undefined,
              });
              await deleteIncidentJournalEntry(liveAttemptId, ep.incidentId);
            } catch {
              // State reconcile below will catch terminal/blocked state cleanly
            }
          }
          const state = await getAttemptStateRpc(session.accessToken!, liveAttemptId);
          const detectedCleanReset =
            resetCountRef.current < (state.reset_count ?? 0) ||
            (Boolean(state.answer_reset_at) && answerResetAtRef.current !== state.answer_reset_at);
          if (detectedCleanReset) {
            liveFinalResultRef.current = null;
            liveBlockStateRef.current = null;
            outboxCursorRef.current = 0;
            seenOutboxIdsRef.current.clear();
            const qRes = await atomicQuarantineAndClearAttempt(liveAttemptId, 'RESET_DETECTED', {
              clearMetaAndQuestions: true,
              activeGen: {
                attemptId: liveAttemptId,
                answerResetAt: state.answer_reset_at ?? null,
                resetCount: state.reset_count ?? 0,
              },
            });
            attemptGenerationSeqRef.current += 1;
            if (!qRes.ok && qRes.degradedState) {
              setSyncErrorNotice(qRes.degradedState.message);
            }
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
        })().catch(() => {
          void flushDirtyAnswers();
        });
      }
    };
    const handleOffline = () => {
      setIsOnline(false);
      dwellTrackerRef.current?.markHiddenOrOffline('OFFLINE');
      setSyncErrorNotice('Jaringan terputus. Jawaban Anda tetap aman tersimpan di perangkat.');
    };
    const handlePageHide = () => {
      if (attemptMode === 'OFFICIAL' && !liveFinalResultRef.current) {
        setConcealedImmediate(true);
      }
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
        const msgAttemptId = liveAttemptId;
        const msgGenSeq = attemptGenerationSeqRef.current;
        void getAttemptAnswers(msgAttemptId).then((stored) => {
          if (activeAttemptIdRef.current !== msgAttemptId || attemptGenerationSeqRef.current !== msgGenSeq) {
            return;
          }
          const msgGenGuard: ActiveGenerationGuard = {
            attemptId: msgAttemptId,
            answerResetAt: answerResetAtRef.current,
            resetCount: resetCountRef.current,
          };
          setLiveAnswersById((prev) => {
            const merged = mergeMonotonicAnswerSnapshots(prev, stored, msgGenGuard);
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
  }, [attemptMode, flushDirtyAnswers, handleLiveSubmit, isLive, liveAttemptId, session?.accessToken, setConcealedImmediate, submitRetryPending]);

  // #005 Single active writing tab lease (freezes duplicate tabs without cheating strikes)
  useEffect(() => {
    if (!isLive || !liveAttemptId || liveLoading || liveFinalResult || liveBlockState) {
      return;
    }
    const mgr = createExamTabLeaseManager(liveAttemptId, {
      onStateChange: (snap) => {
        const frozen = snap.state === 'FROZEN_DUPLICATE';
        tabLeaseFrozenRef.current = frozen;
        setTabLeaseFrozen(frozen);
        setTabLeaseNotice(snap.noticeMessage);
        if (frozen) setSiblingTabDetected(true);
      },
    });
    tabLeaseManagerRef.current = mgr;
    void mgr.acquire().then((snap) => {
      if (tabLeaseManagerRef.current === mgr && snap.state === 'OWNER' && attemptMode === 'OFFICIAL' && session?.accessToken && continuityNonceRef.current) {
        void claimExamWriterLeaseRpc(session.accessToken, {
          attemptId: liveAttemptId,
          tabId: snap.tabId,
          continuityNonce: continuityNonceRef.current,
          expectedResetCount: resetCountRef.current,
          expectedAnswerResetAt: answerResetAtRef.current,
          forceTakeover: false,
        })
          .then((res) => {
            if (tabLeaseManagerRef.current === mgr && res?.claimed && typeof res.writer_lease_epoch === 'number') {
              if (res.writer_lease_epoch !== writerLeaseEpochRef.current) {
                writerLeaseEpochRef.current = res.writer_lease_epoch;
                attemptGenerationSeqRef.current += 1;
              }
            }
          })
          .catch(() => undefined);
      }
    });
    return () => {
      if (tabLeaseManagerRef.current === mgr) tabLeaseManagerRef.current = null;
      tabLeaseFrozenRef.current = false;
      setTabLeaseFrozen(false);
      setTabLeaseNotice(null);
      void mgr.dispose();
    };
  }, [attemptMode, isLive, liveAttemptId, liveBlockState, liveFinalResult, liveLoading, session?.accessToken]);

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
    let tickInFlight = false;
    let pendingWake = false;
    const channelName = makeAttemptControlChannelName(liveAttemptId);

    const scheduleNextPoll = (delayMs: number) => {
      if (cancelled) return;
      if (pollTimeoutId !== null) {
        window.clearTimeout(pollTimeoutId);
        pollTimeoutId = null;
      }
      pollTimeoutId = window.setTimeout(() => {
        void runOutboxTick(false);
      }, delayMs);
    };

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
        const qRes = await atomicQuarantineAndClearAttempt(liveAttemptId, 'RESET_DETECTED', {
          clearMetaAndQuestions: true,
          activeGen: {
            attemptId: liveAttemptId,
            answerResetAt: state.answer_reset_at ?? null,
            resetCount: state.reset_count ?? 0,
          },
        });
        attemptGenerationSeqRef.current += 1;
        if (!qRes.ok && qRes.degradedState) {
          setSyncErrorNotice(qRes.degradedState.message);
        }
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
      if (tickInFlight) {
        if (forceFallbackReconcile) pendingWake = true;
        return;
      }
      // Pause background polling cleanly while active autosave flush or final submit holds priority
      if (!forceFallbackReconcile && (isFlushingRef.current || isSubmittingRef.current)) {
        scheduleNextPoll(1500);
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
        scheduleNextPoll(
          computeNextPollDelayMs({
            consecutiveFailures: 0,
            isHidden: typeof document !== 'undefined' ? document.hidden : false,
          })
        );
        return;
      }
      tickInFlight = true;
      try {
        const outboxRes = await fetchRealtimeEventsRpc(session.accessToken, {
          channelName,
          afterId: outboxCursorRef.current,
          limit: 50,
        });
        if (cancelled) return;
        // F30: a new `question_revised` event only hints the notice toast to re-fetch (server stays authoritative).
        signalRevisionNoticeEvents(liveAttemptId, outboxRes.events);

        for (const ev of outboxRes.events ?? []) {
          const evPayload =
            ev.payload && typeof ev.payload === 'object' && !Array.isArray(ev.payload)
              ? (ev.payload as Record<string, unknown>)
              : null;
          if (ev.event_name === 'DIRECTED_WARNING' && evPayload && typeof evPayload.message_text === 'string') {
            setDirectedWarningBanner(evPayload.message_text);
          } else if (ev.event_name === 'INSPECTION_HOLD' && evPayload) {
            if (evPayload.hold_active === true) {
              setInspectionHoldNotice(
                typeof evPayload.reason === 'string' && evPayload.reason.trim().length > 0
                  ? `Pengawas sedang melakukan pemeriksaan: ${evPayload.reason}`
                  : 'Pengawas ruang sedang melakukan pemeriksaan sementara.'
              );
            } else if (evPayload.hold_active === false) {
              setInspectionHoldNotice(null);
            }
          }
        }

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
      } finally {
        tickInFlight = false;
      }

      if (!cancelled) {
        if (pendingWake) {
          pendingWake = false;
          void runOutboxTick(true);
          return;
        }
        scheduleNextPoll(
          computeNextPollDelayMs({
            consecutiveFailures: consecutivePollFailuresRef.current,
            isHidden: typeof document !== 'undefined' ? document.hidden : false,
            lastMeasuredRttMs: outboxTelemetryRef.current.lastMeasuredRttMs,
          })
        );
      }
    };

    scheduleNextPoll(
      computeNextPollDelayMs({
        consecutiveFailures: 0,
        isHidden: typeof document !== 'undefined' ? document.hidden : false,
      })
    );

    const onWakeReconcile = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (pollTimeoutId !== null) {
        window.clearTimeout(pollTimeoutId);
        pollTimeoutId = null;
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
        const dirty = buildRpcAnswerPayload(latestAnswersRef.current, 'CLIENT_AUTOSAVE', true, {
          attemptId: liveAttemptId,
          answerResetAt: answerResetAtRef.current,
          resetCount: resetCountRef.current,
        });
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
        const lastHeartbeatOrSaveMs = Math.max(
          lastAutosaveSuccessMsRef.current,
          lastHeartbeatSuccessMsRef.current
        );
        if (Date.now() - lastHeartbeatOrSaveMs >= 90_000 && navigator.onLine !== false && session.accessToken) {
          const hbAttemptId = liveAttemptId;
          const hbGenSeq = attemptGenerationSeqRef.current;
          const hbResetCount = resetCountRef.current;
          const hbResetAt = answerResetAtRef.current;
          const hbNonce = continuityNonceRef.current;
          const hbLeaseEpoch = writerLeaseEpochRef.current;
          const hbOpId = makeClientOperationUuid();
          void saveAnswerBatchRpc(session.accessToken, {
            attemptId: hbAttemptId,
            mode: attemptModeRef.current,
            answers: [],
            heartbeat: true,
            expectedResetCount: hbResetCount,
            expectedAnswerResetAt: hbResetAt,
            continuityNonce: hbNonce,
            operationId: hbOpId,
            writerLeaseEpoch: hbLeaseEpoch > 0 ? hbLeaseEpoch : undefined,
          })
            .then((hbRes) => {
              if (
                cancelled ||
                activeAttemptIdRef.current !== hbAttemptId ||
                attemptGenerationSeqRef.current !== hbGenSeq
              ) {
                return;
              }
              if (hbRes.validation.kind === 'HEARTBEAT_ACCEPTED') {
                const nowHb = Date.now();
                lastHeartbeatSuccessMsRef.current = nowHb;
                lastAuthoritativeReconcileMsRef.current = nowHb;
                setLastHeartbeatSuccessMs(nowHb);
              } else if (
                hbRes.validation.kind === 'CONTEXT_MISMATCH' ||
                hbRes.validation.kind === 'DOMAIN_REJECTED'
              ) {
                void verifyAuthoritativeStateAndReconcile(
                  hbAttemptId,
                  hbGenSeq,
                  hbResetCount,
                  hbResetAt,
                  false
                );
              }
            })
            .catch(() => undefined);
        }
        if (
          attemptMode === 'OFFICIAL' &&
          navigator.onLine !== false &&
          session.accessToken &&
          dwellTrackerRef.current?.hasPendingDelta() &&
          Date.now() - lastDwellFlushMsRef.current >= 90_000
        ) {
          const dwellSummary = dwellTrackerRef.current.buildBoundedSummary();
          dwellTrackerRef.current.markFlushed();
          lastDwellFlushMsRef.current = Date.now();
          void recordExamIntegrityEventRpc(session.accessToken, {
            attemptId: liveAttemptId,
            eventUuid: makeClientOperationUuid(),
            eventCategory: 'NON_CHEATING_SIGNAL',
            signalCode: 'DWELL_SUMMARY_BATCH',
            signals: { ...dwellSummary },
            expectedResetCount: resetCountRef.current,
            expectedAnswerResetAt: answerResetAtRef.current,
            continuityNonce: continuityNonceRef.current,
            writerLeaseEpoch: writerLeaseEpochRef.current > 0 ? writerLeaseEpochRef.current : undefined,
          }).catch(() => undefined);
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
    attemptMode,
    flushDirtyAnswers,
    isLive,
    liveAttemptId,
    liveBlockState,
    liveFinalResult,
    liveLoading,
    session?.accessToken,
    verifyAuthoritativeStateAndReconcile,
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

  // Exam-only anti-cheat & scoped content protection guard: active ONLY during in-progress OFFICIAL exams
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

    if (!incidentControllerRef.current) {
      incidentControllerRef.current = new ExamIncidentController();
    }
    const gen = buildGenerationContext();
    if (gen) {
      incidentControllerRef.current.arm(gen);
    }

    const triggerFocusEvent = (reason: string) => {
      if (isAuthRefreshInFlight() && reason !== 'TAB_SWITCH_HIDDEN') {
        const nowSupMs = Date.now();
        if (nowSupMs - lastAuthRefreshFocusSuppressMsRef.current >= 20_000) {
          lastAuthRefreshFocusSuppressMsRef.current = nowSupMs;
          return;
        }
      }
      if (liveBlockStateRef.current || liveFinalResultRef.current || isSubmittingRef.current) return;
      if (!isArmedRef.current || liveGraceUntilIso) {
        return;
      }
      const nowMs = Date.now();
      if (violationInFlightRef.current || nowMs - lastViolationTriggerMsRef.current < 1500) {
        return;
      }

      const signalKind =
        reason === 'TAB_SWITCH_HIDDEN'
          ? 'VISIBILITY_HIDDEN'
          : reason === 'FULLSCREEN_EXIT'
            ? 'FULLSCREEN_EXIT'
            : 'WINDOW_BLUR';
      const curGen = buildGenerationContext();
      const episode = curGen
        ? incidentControllerRef.current?.recordSuspiciousSignal(signalKind, curGen)
        : null;
      const incidentId = episode?.incidentId ?? makeClientOperationUuid();
      activeIncidentIdRef.current = incidentId;
      lastViolationTriggerMsRef.current = nowMs;
      violationInFlightRef.current = true;
      setConcealedImmediate(true);

      if (curGen && episode) {
        incidentControllerRef.current?.markPendingServer(curGen, incidentId);
      }

      void reportViolationPendingRpc(session.accessToken!, {
        attemptId: liveAttemptId,
        reason,
        graceSeconds: 25,
        incidentId,
        expectedResetCount: resetCountRef.current,
        expectedAnswerResetAt: answerResetAtRef.current,
        continuityNonce: continuityNonceRef.current,
        writerLeaseEpoch: writerLeaseEpochRef.current > 0 ? writerLeaseEpochRef.current : undefined,
      })
        .then((res) => {
          if (res.incident_id) {
            activeIncidentIdRef.current = res.incident_id;
          }
          if (res.pending && res.pending_grace_until) {
            setLiveGraceUntilIso(res.pending_grace_until);
            setLiveGraceLeft(computeGraceRemainingSeconds(res.pending_grace_until));
            if (curGen) {
              incidentControllerRef.current?.resolveFromServer(curGen, {
                kind: 'GRACE_ACTIVE',
                incidentId: res.incident_id ?? incidentId,
              });
            }
          } else if (res.already_blocked) {
            if (curGen) {
              incidentControllerRef.current?.resolveFromServer(curGen, {
                kind: 'BLOCKED',
                incidentId: res.incident_id ?? incidentId,
              });
            }
            const nextBlock: LiveBlockViewState = {
              reason:
                res.pending_reason === 'VIOLATION_TOKEN_REQUIRED'
                  ? 'VIOLATION_TOKEN_REQUIRED'
                  : 'REENTRY_REQUIRED',
              violationCount: res.violation_count ?? 1,
              violationTokensUsed: 0,
            };
            liveBlockStateRef.current = nextBlock;
            setLiveBlockState(nextBlock);
          } else if (res.already_finalized) {
            if (curGen) {
              incidentControllerRef.current?.resolveFromServer(curGen, { kind: 'SUBMITTED' });
            }
            void loadLiveAttempt();
          }
        })
        .catch(() => {
          if (episode) {
            void saveIncidentJournalEntry({ ...episode, updatedAtMs: Date.now() });
          }
          if (curGen) {
            incidentControllerRef.current?.resolveFromServer(curGen, {
              kind: 'TRANSIENT_FAILURE',
              incidentId,
            });
          }
          setConcealedImmediate(true);
          setSyncErrorNotice(
            'Koneksi terputus saat mencatat perpindahan layar. Status disimpan aman di perangkat dan akan disinkronkan saat internet kembali.'
          );
        })
        .finally(() => {
          violationInFlightRef.current = false;
        });
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        dwellTrackerRef.current?.markHiddenOrOffline('HIDDEN');
        setConcealedImmediate(true);
        triggerFocusEvent('TAB_SWITCH_HIDDEN');
      } else {
        dwellTrackerRef.current?.markVisibleAndOnline();
        if (typeof document !== 'undefined' && 'pictureInPictureElement' in document && document.pictureInPictureElement && typeof document.exitPictureInPicture === 'function') {
          void document.exitPictureInPicture().catch(() => undefined);
        }
        if (!liveGraceUntilIso && !liveBlockStateRef.current) {
          setConcealedImmediate(false);
        }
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

    const onBeforeUnload = (ev: BeforeUnloadEvent) => {
      if (isSubmittingRef.current || liveFinalResultRef.current) return;
      ev.preventDefault();
      ev.returnValue = '';
    };

    const unsubVisEntries = observeVisibilityStateEntries((vis) => {
      if (vis === 'hidden') {
        setConcealedImmediate(true);
      }
    });

    const detachContentProtection = examRootRef.current
      ? attachOfficialExamProtection(examRootRef.current, {
          enabled: true,
          onPrintStateChange: (printing) => {
            setIsPrintConcealed(printing);
            if (printing) setConcealedImmediate(true);
            else if (!document.hidden && !liveGraceUntilIso && !liveBlockStateRef.current) {
              setConcealedImmediate(false);
            }
          },
          onDeterrenceSignal: (signal) => {
            if (!session.accessToken || !liveAttemptId) return;
            void recordExamIntegrityEventRpc(session.accessToken, {
              attemptId: liveAttemptId,
              eventUuid: makeClientOperationUuid(),
              eventCategory: 'NON_CHEATING_SIGNAL',
              signalCode: signal,
              expectedResetCount: resetCountRef.current,
              expectedAnswerResetAt: answerResetAtRef.current,
              continuityNonce: continuityNonceRef.current,
              writerLeaseEpoch: writerLeaseEpochRef.current > 0 ? writerLeaseEpochRef.current : undefined,
            }).catch(() => undefined);
          },
        })
      : () => undefined;

    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      unsubVisEntries();
      detachContentProtection();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [
    attemptMode,
    buildGenerationContext,
    isLive,
    liveAttemptId,
    liveBlockState,
    liveFinalResult,
    liveGraceUntilIso,
    liveLoading,
    loadLiveAttempt,
    session?.accessToken,
    setConcealedImmediate,
  ]);

  // Live 25s grace countdown ticker & server finalization on expiry (jittered exponential backoff)
  useEffect(() => {
    if (!isLive || !liveGraceUntilIso || liveBlockState || liveFinalResult) return;
    const tick = () => {
      const left = computeGraceRemainingSeconds(liveGraceUntilIso);
      setLiveGraceLeft(left);
      if (
        left <= 0 &&
        !graceFinalizingRef.current &&
        Date.now() >= nextFinalizeRetryMsRef.current &&
        (typeof navigator === 'undefined' || navigator.onLine !== false)
      ) {
        void handleFinalizeGrace('GRACE_25S_EXPIRED');
      }
    };
    tick();
    const id = window.setInterval(tick, 250);
    return () => window.clearInterval(id);
  }, [handleFinalizeGrace, isLive, liveBlockState, liveFinalResult, liveGraceUntilIso]);

  const activeQuestions: RenderableQuestion[] = liveQuestions;
  const activeTrackIdSoal =
    activeQuestions[Math.min(currentIdx, Math.max(0, activeQuestions.length - 1))]?.id_soal ?? '';
  useEffect(() => {
    if (!isLive || attemptMode !== 'OFFICIAL' || !activeTrackIdSoal || liveFinalResult || liveBlockState) {
      return;
    }
    dwellTrackerRef.current?.enterQuestion(activeTrackIdSoal);
  }, [activeTrackIdSoal, attemptMode, isLive, liveBlockState, liveFinalResult]);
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
    selectPg: (letter: 'A' | 'B' | 'C' | 'D' | 'E', displayLetter?: 'A' | 'B' | 'C' | 'D' | 'E') => void;
    toggleDoubt: () => void;
    activeQ: RenderableQuestion;
    optionEntries: readonly DisplayedOptionEntry[];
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
        const canonical = resolveCanonicalOptionForDisplayKey(act.optionEntries, e.key);
        const matched = canonical ? act.optionEntries.find((o) => o.canonicalLetter === canonical) : undefined;
        if (canonical) {
          e.preventDefault();
          act.selectPg(canonical, matched?.displayLetter);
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
    if (!liveAttemptId || liveBlockStateRef.current || liveFinalResultRef.current || tabLeaseFrozenRef.current || isConcealedRef.current) {
      return;
    }
    dwellTrackerRef.current?.recordInteraction();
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
    const gen = buildGenerationContext();
    const curIncidentId = activeIncidentIdRef.current;
    try {
      const res = await releaseViolationGraceRpc(session.accessToken, liveAttemptId, {
        incidentId: curIncidentId,
        expectedResetCount: resetCountRef.current,
        expectedAnswerResetAt: answerResetAtRef.current,
        continuityNonce: continuityNonceRef.current,
        writerLeaseEpoch: writerLeaseEpochRef.current > 0 ? writerLeaseEpochRef.current : undefined,
      });
      if (res.released) {
        finalizeRetryCountRef.current = 0;
        nextFinalizeRetryMsRef.current = 0;
        if (curIncidentId) {
          void deleteIncidentJournalEntry(liveAttemptId, curIncidentId);
        }
        activeIncidentIdRef.current = null;
        if (gen) {
          incidentControllerRef.current?.resolveFromServer(gen, {
            kind: 'RELEASED',
            incidentId: curIncidentId ?? undefined,
          });
        }
        setConcealedImmediate(false);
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

  const handleTakeOverTab = async () => {
    const manager = tabLeaseManagerRef.current;
    if (!liveAttemptId || !manager) return;
    const snap = await manager.requestTakeOver();
    if (tabLeaseManagerRef.current !== manager) return;
    tabLeaseFrozenRef.current = snap.state === 'FROZEN_DUPLICATE';
    setTabLeaseFrozen(tabLeaseFrozenRef.current);
    setTabLeaseNotice(snap.noticeMessage);
    if (snap.state === 'OWNER' && attemptMode === 'OFFICIAL' && session.accessToken && continuityNonceRef.current) {
      try {
        const res = await claimExamWriterLeaseRpc(session.accessToken, {
          attemptId: liveAttemptId,
          tabId: snap.tabId,
          continuityNonce: continuityNonceRef.current,
          expectedResetCount: resetCountRef.current,
          expectedAnswerResetAt: answerResetAtRef.current,
          forceTakeover: true,
        });
        if (tabLeaseManagerRef.current !== manager) return;
        if (res?.claimed && typeof res.writer_lease_epoch === 'number') {
          writerLeaseEpochRef.current = res.writer_lease_epoch;
          attemptGenerationSeqRef.current += 1;
        }
        await loadLiveAttempt();
      } catch (err) {
        if (err instanceof InsforgeApiError) {
          setSyncErrorNotice(err.userMessage);
        }
      }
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
      continuityNonceRef.current = res.continuity_nonce;
      setConcealedImmediate(false);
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
      continuityNonceRef.current = res.continuity_nonce;
      setConcealedImmediate(false);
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
          {quarantineDegradedState?.degraded && (
            <div
              role="alert"
              data-quarantine-degraded="true"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border-2 border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3 py-2 text-xs font-medium text-[var(--fg-primary)]"
            >
              <span>{quarantineDegradedState.message}</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={retryingQuarantine}
                onClick={() => void handleRetryQuarantineRecovery()}
              >
                Coba Pulihkan Karantina
              </Button>
            </div>
          )}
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
                <dt>Soal terjawab</dt>
                <dd>
                  {Number.isInteger(liveFinalResult.answered_count)
                    ? liveFinalResult.answered_count
                    : Number.isInteger(liveFinalResult.jumlah_benar) && Number.isInteger(liveFinalResult.jumlah_salah)
                      ? (liveFinalResult.jumlah_benar ?? 0) + (liveFinalResult.jumlah_salah ?? 0)
                      : 'Belum tersedia'}
                </dd>
                <dt className="text-[var(--fg-secondary)]">Diterima server</dt>
                <dd className="font-semibold text-[var(--fg-primary)]">
                  <span>{liveFinalResult.submitted || liveFinalResult.duplicate ? 'Ya, tercatat resmi' : 'Menunggu konfirmasi'}</span>
                  {(liveFinalResult.submitted || liveFinalResult.duplicate) && (
                    <span className="ml-1.5 text-[11px] font-medium text-[var(--status-success)]">
                      (Pengumpulan dikonfirmasi)
                    </span>
                  )}
                </dd>
                <dt className="text-[var(--fg-secondary)]">Waktu tercatat (WIB)</dt>
                <dd className="font-semibold tabular-nums text-[var(--fg-primary)]">{formatReceiptTimeWib(liveFinalResult.waktu_selesai)}</dd>
                <dt className="text-[var(--fg-secondary)]">Kode percobaan</dt>
                <dd className="break-all font-mono text-[var(--fg-primary)]">{liveFinalResult.attempt_id}</dd>
                {liveFinalResult.receipt_verification_code ? (
                  <>
                    <dt className="text-[var(--fg-secondary)]">Kode verifikasi bukti</dt>
                    <dd data-testid="receipt-verification-code" className="font-mono font-semibold text-[var(--fg-primary)]">
                      {liveFinalResult.receipt_verification_code}
                    </dd>
                  </>
                ) : null}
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
                        {liveFinalResult.jumlah_benar ?? '-'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-[var(--fg-secondary)]">Salah</dt>
                      <dd className="tabular-nums-strict text-xl font-bold text-[var(--status-danger)]">
                        {liveFinalResult.jumlah_salah ?? '-'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-[var(--fg-secondary)]">Kosong</dt>
                      <dd className="tabular-nums-strict text-xl font-bold text-[var(--fg-primary)]">
                        {liveFinalResult.tidak_dijawab ?? '-'}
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
                  : 'Jika melanjutkan di perangkat yang sama, gunakan Kode Masuk Lagi dari Pengawas. Jika berganti perangkat, hubungi Admin Sekolah untuk memindahkan akses ujian.'}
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

  const selectPg = (
    canonicalLetter: 'A' | 'B' | 'C' | 'D' | 'E',
    displayLetter?: 'A' | 'B' | 'C' | 'D' | 'E'
  ) => {
    void applyAnswerMutation(
      activeQ,
      { type: 'PG', value: canonicalLetter },
      activeState.isDoubt,
      `Soal ${safeIdx + 1} memilih pilihan ${displayLetter ?? canonicalLetter}.`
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

  const optionEntries = buildDisplayedOptionEntries(activeQ);

  shortcutActionsRef.current = {
    selectPg,
    toggleDoubt,
    activeQ,
    optionEntries,
    totalQuestions,
  };

  const fullscreenSupported = isFullscreenSupported();

  const liveGraceDialogOpen = Boolean(liveGraceUntilIso) && !liveBlockState && !liveFinalResult;
  const activeGraceDialogOpen = liveGraceDialogOpen;
  const activeGraceSecondsLeft = liveGraceLeft;

  return (
    <>
    <div
      ref={examRootRef}
      data-official-exam-protected={attemptMode === 'OFFICIAL' ? 'true' : undefined}
      className={cn(
        'flex min-h-[100dvh] flex-col bg-[var(--bg-canvas)] text-[var(--fg-primary)]',
        attemptMode === 'OFFICIAL' && 'exam-protected-surface',
        (isConcealed || isPrintConcealed) && 'exam-concealed-active'
      )}
    >
      <ExamWatermarkOverlay
        enabled={attemptMode === 'OFFICIAL' && !liveFinalResult && !liveBlockState}
        watermarkCode={watermarkCode}
        sessionTag={sessionDisplayLabel}
      />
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
            {isLive && attemptMode === 'OFFICIAL' && liveAttemptId ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setHelpFeedback(null);
                  setHelpDialogOpen(true);
                }}
                aria-label="Minta bantuan pengawas ruang"
                className="min-h-[38px] px-2 text-xs sm:min-h-[42px] sm:px-2.5"
              >
                <span>Bantuan</span>
              </Button>
            ) : null}
          </div>
        </div>
      </header>

      {/* Main distraction-free content canvas */}
      <main className="mx-auto flex w-full max-w-[1280px] flex-1 flex-col gap-3 px-2.5 pb-[calc(4.75rem+env(safe-area-inset-bottom,0px))] pt-2 sm:px-6 lg:flex-row lg:items-start lg:gap-5 lg:pb-8 lg:pt-5">
        <div className="min-w-0 flex-1 space-y-2 sm:space-y-3">
          {directedWarningBanner && (
            <Alert variant="warning" title="Peringatan Tertib dari Pengawas Ruang">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span>{directedWarningBanner}</span>
                <Button type="button" size="xs" variant="outline" onClick={() => setDirectedWarningBanner(null)}>
                  Saya Mengerti
                </Button>
              </div>
            </Alert>
          )}
          {inspectionHoldNotice && (
            <Alert variant="info" title="Pemeriksaan Pengawas Sedang Berlangsung">
              {inspectionHoldNotice}
            </Alert>
          )}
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
            data-save-status={overallSaveStatus}
            data-last-autosave-ms={lastAutosaveSuccessMs || ''}
            data-last-heartbeat-ms={lastHeartbeatSuccessMs || ''}
          >
              <div
                aria-live="polite"
                className={cn(
                  'flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs shadow-xs sm:rounded-xl sm:px-3.5 sm:py-2',
                  overallSaveStatus === 'SERVER_CONFIRMED'
                    ? 'border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-[var(--status-success)]'
                    : overallSaveStatus === 'SYNC_DELAYED' || overallSaveStatus === 'CONFLICT_RECONCILE'
                      ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--fg-primary)]'
                )}
              >
                <span className="flex items-center gap-2 font-medium">
                  {overallSaveStatus === 'SERVER_CONFIRMED' ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  ) : overallSaveStatus === 'IDLE' ? (
                    <Circle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  ) : overallSaveStatus === 'SYNC_DELAYED' || overallSaveStatus === 'CONFLICT_RECONCILE' ? (
                    <CloudOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  )}
                  <span>
                    {overallSaveStatus === 'IDLE' && 'Belum ada jawaban'}
                    {overallSaveStatus === 'SERVER_CONFIRMED' && '✓ Jawaban Tersimpan di Server'}
                    {overallSaveStatus === 'PARTIAL_CONFIRMED' &&
                      'Sebagian Tersimpan — menyinkronkan sisa jawaban...'}
                    {overallSaveStatus === 'SYNCING' && 'Menunggu konfirmasi server...'}
                    {overallSaveStatus === 'LOCAL_SAVED' &&
                      'Tersimpan di perangkat — menyinkronkan ke server...'}
                    {overallSaveStatus === 'SYNC_DELAYED' &&
                      'Menunggu Internet — Jawaban Aman Tersimpan di Perangkat'}
                    {overallSaveStatus === 'CONFLICT_RECONCILE' &&
                      'Perlu Rekonsiliasi Server — Draf Lokal Tetap Aman'}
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

              {quarantineDegradedState?.degraded && (
                <div
                  role="alert"
                  data-quarantine-degraded="true"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border-2 border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3 py-2 text-xs font-medium text-[var(--fg-primary)]"
                >
                  <span className="flex items-center gap-2">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--status-warning)]" aria-hidden="true" />
                    <span>{quarantineDegradedState.message}</span>
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={retryingQuarantine}
                    onClick={() => void handleRetryQuarantineRecovery()}
                  >
                    Coba Pulihkan Karantina
                  </Button>
                </div>
              )}

              {conflictNotice && (
                <Alert variant="warning" title="Sinkronisasi Pembaruan Sesi">
                  <p className="text-xs">{conflictNotice}</p>
                </Alert>
              )}

              {tabLeaseFrozen && tabLeaseNotice && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border-2 border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3 py-2 text-xs font-medium text-[var(--fg-primary)]"
                >
                  <span>{tabLeaseNotice}</span>
                  <Button type="button" size="sm" variant="primary" onClick={() => void handleTakeOverTab()}>
                    Ambil Alih Tab Ini
                  </Button>
                </div>
              )}

              {siblingTabDetected && !siblingTabDismissed && !tabLeaseFrozen && (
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
            data-exam-question-body="true"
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
                {'stimulus_group_id' in activeQ && activeQ.stimulus_group_id ? (
                  <Badge variant="neutral">Kelompok Stimulus</Badge>
                ) : null}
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
                    key={opt.canonicalLetter}
                    inputId={`${activeQ.id_soal}-opt-${opt.canonicalLetter}`}
                    groupName={`question-${activeQ.id_soal}`}
                    type="PG"
                    letter={opt.displayLetter}
                    canonicalOptionId={opt.canonicalLetter}
                    labelText={opt.text}
                    checked={activeState.answer.type === 'PG' && activeState.answer.value === opt.canonicalLetter}
                    onToggle={() => selectPg(opt.canonicalLetter, opt.displayLetter)}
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
                    key={opt.canonicalLetter}
                    inputId={`${activeQ.id_soal}-opt-${opt.canonicalLetter}`}
                    groupName={`question-${activeQ.id_soal}`}
                    type="PGK"
                    letter={opt.displayLetter}
                    canonicalOptionId={opt.canonicalLetter}
                    labelText={opt.text}
                    checked={
                      activeState.answer.type === 'PGK' && activeState.answer.values.includes(opt.canonicalLetter)
                    }
                    onToggle={() => togglePgk(opt.canonicalLetter)}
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

      <NativeDialog
        open={helpDialogOpen}
        onOpenChange={setHelpDialogOpen}
        title="Minta Bantuan Pengawas Ruang"
        description="Gunakan fitur ini untuk memanggil pengawas secara senyap jika mengalami kendala teknis atau soal."
        closedBy="any"
      >
        <div className="space-y-3 text-xs">
          <div className="space-y-1">
            <Label htmlFor="student-help-category">Kategori Kendala</Label>
            <Select
              id="student-help-category"
              value={helpCategory}
              onChange={(e) => setHelpCategory(e.target.value as HelpRequestCategory)}
            >
              {HELP_CATEGORY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="student-help-msg">Keterangan Singkat (Opsional)</Label>
            <Input
              id="student-help-msg"
              value={helpMessage}
              onChange={(e) => setHelpMessage(e.target.value)}
              placeholder="Contoh: Gambar soal nomor 5 tidak tampil..."
              maxLength={500}
            />
          </div>
          {helpFeedback && (
            <Alert variant="info">{helpFeedback}</Alert>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => setHelpDialogOpen(false)}>
              Tutup
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={helpBusy || !session?.accessToken || !liveAttemptId}
              onClick={async () => {
                if (!session?.accessToken || !liveAttemptId) return;
                setHelpBusy(true);
                setHelpFeedback(null);
                try {
                  const res = await studentRequestHelpRpc(session.accessToken, {
                    attemptId: liveAttemptId,
                    category: helpCategory,
                    messageText: helpMessage,
                  });
                  if (res.coalesced) {
                    setHelpFeedback(
                      `Permintaan sebelumnya masih aktif. Mohon tunggu ${res.cooldown_seconds ?? 60} detik sebelum mengirim ulang.`
                    );
                  } else {
                    setHelpMessage('');
                    setHelpFeedback('Panggilan bantuan telah dikirim ke layar Pengawas Ruang.');
                  }
                } catch (err) {
                  setHelpFeedback(
                    err instanceof Error ? err.message : 'Gagal mengirim permintaan bantuan. Silakan lapor langsung ke pengawas.'
                  );
                } finally {
                  setHelpBusy(false);
                }
              }}
            >
              {helpBusy ? 'Mengirim...' : 'Kirim Permintaan'}
            </Button>
          </div>
        </div>
      </NativeDialog>
    </div>
    {attemptMode === 'OFFICIAL' && (
      <div className="hidden exam-official-print-block-notice">
        Pencetakan halaman ujian resmi tidak diizinkan oleh kebijakan asesmen sekolah.
      </div>
    )}
    </>
  );
};

export type { ExamQuestionFixture };
