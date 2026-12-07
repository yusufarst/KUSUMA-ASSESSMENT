import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { BookOpen, CheckCircle2, Clock, Download, KeyRound, ShieldCheck } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { RoleShell } from '@/components/layout/RoleShell';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { PageHeaderWithContext } from '@/components/patterns/PageHeaderWithContext';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/primitives';
import { useAuth } from '@/features/auth/AuthContext';
import { usePwaInstall } from '@/hooks/usePwaInstall';
import { useI18n } from '@/i18n/I18nContext';
import {
  fetchStudentDashboardBundle,
  redeemProctorTokenRpc,
  resolvedSessionToAssignment,
  resolveStudentSessionTokenRpc,
  resumeOfficialExamRpc,
  startOfficialExamRpc,
  type ResolvedStudentSessionToken,
} from '@/lib/examApi';
import { redeemExamUnlockQrRpc } from '@/lib/sl6/unlockApi';
import { LazyUnlockQrScanner as UnlockQrScanner } from '@/components/sl6/LazySl6';
import { LazyDeviceReadinessPanel as DeviceReadinessPanel } from '@/components/sl6/LazySl6';
import {
  clearPendingHandshakeNonce,
  getContinuityNonce,
  getOrCreatePendingHandshakeNonce,
  saveAttemptMeta,
  saveContinuityNonce,
} from '@/lib/examStorage';
import { requestExamFullscreen } from '@/lib/fullscreen';
import {
  CLIENT_BUILD_VERSION,
  InsforgeApiError,
  compareClientBuildVersions,
  probeInsforgePublicConfig,
} from '@/lib/insforge';
import { computeRemainingSeconds } from '@/lib/serverClock';
import type { LiveOfficialAssignment } from '@/types/domain';

interface LiveBlockState {
  attemptId: string;
  sesiId: string;
  paketId: string;
  mapel: string;
  namaPaket: string;
  ruangId: string;
  startedAt: string | null;
  deadlineAt: string | null;
  answerResetAt: string | null;
  resetCount: number;
  reason: 'REENTRY_REQUIRED' | 'VIOLATION_TOKEN_REQUIRED';
  violationCount: number;
  violationTokensUsed: number;
}

function formatCountdownMmSs(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export const PreExamReadinessPage: React.FC = () => {
  const { session, setActiveAttemptSelection, setPendingSessionToken, logout } = useAuth();
  const { t } = useI18n();
  const navigate = useNavigate();

  const [agreed, setAgreed] = useState(false);
  const [agreeError, setAgreeError] = useState(false);
  const [rulesDialogOpen, setRulesDialogOpen] = useState(false);

  // Live InsForge official exam readiness state
  const [loadingAssignments, setLoadingAssignments] = useState(false);
  const [selectedAssignment, setSelectedAssignment] = useState<LiveOfficialAssignment | null>(null);
  const [resolvedTokenInfo, setResolvedTokenInfo] = useState<ResolvedStudentSessionToken | null>(null);
  const [verifiedTokenValue, setVerifiedTokenValue] = useState<string>('');
  const [sessionTokenInput, setSessionTokenInput] = useState(session?.pendingSessionToken ?? '');
  const [verifyingToken, setVerifyingToken] = useState(false);
  const [secondsUntilOfficialStart, setSecondsUntilOfficialStart] = useState<number>(0);
  const [startingExam, setStartingExam] = useState(false);
  const [startError, setStartError] = useState<{ title: string; recovery: string } | null>(null);
  const [finalizedNotice, setFinalizedNotice] = useState<string | null>(null);
  const [liveBlockState, setLiveBlockState] = useState<LiveBlockState | null>(null);
  const [liveUnlockCode, setLiveUnlockCode] = useState('');
  const [resumeNonceReady, setResumeNonceReady] = useState<string | null>(null);
  const [redeemingCode, setRedeemingCode] = useState(false);
  const [redeemError, setRedeemError] = useState<{ title: string; recovery: string } | null>(null);
  const [outdatedMinBuild, setOutdatedMinBuild] = useState<string | null>(null);
  const pwaInstall = usePwaInstall();
  const initialResolveKeyRef = useRef<string>('');
  const countdownVerifyInFlightRef = useRef<boolean>(false);

  const agreeId = useId();
  const sessionTokenId = useId();
  const sessionTokenHelpId = useId();
  const liveUnlockInputId = useId();
  const liveUnlockHelpId = useId();

  const canTokenlessResume = Boolean(
    selectedAssignment &&
      selectedAssignment.attemptStatus === 'IN_PROGRESS' &&
      !selectedAssignment.isBlocked &&
      !selectedAssignment.isStopped &&
      resumeNonceReady &&
      !sessionTokenInput.trim()
  );

  useEffect(() => {
    let cancelled = false;
    if (
      !session?.linkedEntityId ||
      !selectedAssignment?.sesiId ||
      !selectedAssignment?.paketId ||
      selectedAssignment.attemptStatus !== 'IN_PROGRESS' ||
      selectedAssignment.isBlocked ||
      selectedAssignment.isStopped
    ) {
      setResumeNonceReady(null);
      return;
    }
    void getContinuityNonce(
      session.linkedEntityId,
      selectedAssignment.sesiId,
      selectedAssignment.paketId
    )
      .then((nonce) => {
        if (!cancelled) setResumeNonceReady(nonce);
      })
      .catch(() => {
        if (!cancelled) setResumeNonceReady(null);
      });
    return () => {
      cancelled = true;
    };
  }, [
    selectedAssignment?.attemptStatus,
    selectedAssignment?.isBlocked,
    selectedAssignment?.isStopped,
    selectedAssignment?.paketId,
    selectedAssignment?.sesiId,
    session?.linkedEntityId,
  ]);

  useEffect(() => {
    document.title = `${t.student.prepTitle} | ${t.appName}`;
  }, [t.appName, t.student.prepTitle]);

  useEffect(() => {
    let active = true;
    void probeInsforgePublicConfig()
      .then((cfg) => {
        if (!active || !cfg.reachable || !cfg.minClientBuild) return;
        if (compareClientBuildVersions(CLIENT_BUILD_VERSION, cfg.minClientBuild) < 0) {
          setOutdatedMinBuild(cfg.minClientBuild);
        } else {
          setOutdatedMinBuild(null);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const applyResolvedToken = useCallback(
    (resolved: ResolvedStudentSessionToken, cleanToken: string) => {
      const assignment = resolvedSessionToAssignment(resolved);
      setResolvedTokenInfo(resolved);
      setVerifiedTokenValue(cleanToken);
      setSelectedAssignment(assignment);
      setLiveBlockState(null);
      setStartError(null);
      if (resolved.timing_phase === 'FINALIZED') {
        setFinalizedNotice(
          `Ujian ini telah selesai atau dihentikan (${resolved.attempt_status}), sehingga sesi tidak dapat dibuka kembali.`
        );
      } else {
        setFinalizedNotice(null);
      }
      if (resolved.timing_phase === 'CHECKIN_WAIT' && resolved.official_start_at) {
        setSecondsUntilOfficialStart(
          Math.max(0, computeRemainingSeconds(resolved.official_start_at))
        );
      } else {
        setSecondsUntilOfficialStart(0);
      }
      setPendingSessionToken(cleanToken);
      setActiveAttemptSelection({
        mode: 'OFFICIAL',
        sesiId: resolved.sesi_id,
        paketId: resolved.paket_id,
        attemptId: resolved.attempt_id,
        namaPaket: resolved.nama_paket,
        mapel: resolved.mapel,
        ruangId: resolved.ruang_id,
        durasiMenit: resolved.durasi_menit,
      });
    },
    [setActiveAttemptSelection, setPendingSessionToken]
  );

  const verifySessionTokenAuthoritatively = useCallback(
    async (rawToken: string, showSpinner = true): Promise<ResolvedStudentSessionToken | null> => {
      if (!session || session.mode !== 'INSFORGE_LIVE' || !session.accessToken) return null;
      const cleanToken = rawToken.trim().toUpperCase();
      if (!cleanToken) {
        setStartError({
          title: 'Kode Masuk Ujian (Token Sesi) wajib diisi.',
          recovery: 'Ketik kode sesi dari papan tulis atau yang dibacakan Pengawas Ruang.',
        });
        return null;
      }
      if (showSpinner) setVerifyingToken(true);
      setStartError(null);
      setFinalizedNotice(null);
      try {
        const resolved = await resolveStudentSessionTokenRpc(session.accessToken, cleanToken);
        applyResolvedToken(resolved, cleanToken);
        return resolved;
      } catch (err) {
        setResolvedTokenInfo(null);
        setVerifiedTokenValue('');
        setSelectedAssignment(null);
        setActiveAttemptSelection(null);
        if (err instanceof InsforgeApiError) {
          if (err.isAuthExpired) {
            logout(err.userMessage);
            navigate('/login', { replace: true });
            return null;
          }
          setStartError({ title: err.userMessage, recovery: err.recoveryHint });
        } else {
          setStartError({
            title: 'Gagal memverifikasi Kode Masuk Ujian pada server.',
            recovery: 'Periksa Kode Masuk Ujian dan jaringan Anda lalu coba verifikasi kembali.',
          });
        }
        return null;
      } finally {
        if (showSpinner) setVerifyingToken(false);
      }
    },
    [applyResolvedToken, logout, navigate, session, setActiveAttemptSelection]
  );

  const loadLiveAssignments = useCallback(async () => {
    if (!session || session.mode !== 'INSFORGE_LIVE' || !session.accessToken) return;
    setLoadingAssignments(true);
    setStartError(null);
    try {
      const pendingToken = (session.pendingSessionToken ?? '').trim().toUpperCase();
      if (pendingToken) {
        setSessionTokenInput(pendingToken);
        await verifySessionTokenAuthoritatively(pendingToken, false);
        return;
      }

      // No pending token yet: only display an assignment if explicitly chosen from Beranda Siswa.
      // NEVER blindly fall back to officialAssignments[0].
      if (
        session.activeAttemptSelection?.mode === 'OFFICIAL' &&
        session.activeAttemptSelection.sesiId &&
        session.activeAttemptSelection.paketId
      ) {
        const bundle = await fetchStudentDashboardBundle(session.accessToken, { officialOnly: true });
        const exactMatch =
          bundle.officialAssignments.find(
            (a) =>
              a.sesiId === session.activeAttemptSelection?.sesiId &&
              a.paketId === session.activeAttemptSelection?.paketId
          ) ?? null;
        setSelectedAssignment(exactMatch);
        setResolvedTokenInfo(null);
        setVerifiedTokenValue('');
        if (!exactMatch) {
          setActiveAttemptSelection(null);
        }
      } else {
        setSelectedAssignment(null);
        setResolvedTokenInfo(null);
        setVerifiedTokenValue('');
      }
    } catch (err) {
      if (err instanceof InsforgeApiError) {
        if (err.isAuthExpired) {
          logout(err.userMessage);
          navigate('/login', { replace: true });
          return;
        }
        setStartError({ title: err.userMessage, recovery: err.recoveryHint });
      } else {
        setStartError({
          title: 'Gagal memuat detail jadwal ujian dari server.',
          recovery: 'Silakan kembali ke beranda siswa dan muat ulang.',
        });
      }
    } finally {
      setLoadingAssignments(false);
    }
  }, [logout, navigate, session, setActiveAttemptSelection, verifySessionTokenAuthoritatively]);

  useEffect(() => {
    if (!session || session.mode !== 'INSFORGE_LIVE' || !session.accessToken) return;
    const resolveKey = [
      session.userId,
      (session.pendingSessionToken ?? '').trim().toUpperCase(),
      session.activeAttemptSelection?.sesiId ?? '',
      session.activeAttemptSelection?.paketId ?? '',
    ].join('|');
    if (initialResolveKeyRef.current === resolveKey) return;
    initialResolveKeyRef.current = resolveKey;
    void loadLiveAssignments();
  }, [loadLiveAssignments, session]);

  useEffect(() => {
    if (
      resolvedTokenInfo?.timing_phase !== 'CHECKIN_WAIT' ||
      !resolvedTokenInfo.official_start_at
    ) {
      return;
    }
    let cancelled = false;
    let jitterTimerId: number | null = null;
    const tick = () => {
      const left = computeRemainingSeconds(resolvedTokenInfo.official_start_at);
      setSecondsUntilOfficialStart(left);
      if (
        left <= 0 &&
        verifiedTokenValue &&
        !countdownVerifyInFlightRef.current &&
        jitterTimerId === null
      ) {
        const jitterMs = Math.floor(Math.random() * 2_500);
        jitterTimerId = window.setTimeout(() => {
          if (cancelled || countdownVerifyInFlightRef.current) return;
          countdownVerifyInFlightRef.current = true;
          void verifySessionTokenAuthoritatively(verifiedTokenValue, false).finally(() => {
            countdownVerifyInFlightRef.current = false;
            jitterTimerId = null;
          });
        }, jitterMs);
      }
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      if (jitterTimerId !== null) window.clearTimeout(jitterTimerId);
    };
  }, [resolvedTokenInfo, verifiedTokenValue, verifySessionTokenAuthoritatively]);

  if (!session) return null;

  const handleStartLiveOfficialExam = async () => {
    if (!agreed) {
      setAgreeError(true);
      return;
    }
    setAgreeError(false);

    if (!session.accessToken) {
      setStartError({
        title: 'Sesi autentikasi tidak tersedia.',
        recovery: 'Silakan masuk ulang terlebih dahulu.',
      });
      return;
    }

    const cleanToken = sessionTokenInput.trim().toUpperCase();
    const existingLocalNonce = selectedAssignment
      ? await getContinuityNonce(
          session.linkedEntityId,
          selectedAssignment.sesiId,
          selectedAssignment.paketId
        )
      : null;
    const useTokenlessResume = Boolean(
      !cleanToken &&
        selectedAssignment &&
        selectedAssignment.attemptStatus === 'IN_PROGRESS' &&
        !selectedAssignment.isBlocked &&
        !selectedAssignment.isStopped &&
        existingLocalNonce
    );

    if (!cleanToken && !useTokenlessResume) {
      setStartError({
        title: 'Kode Masuk Ujian (Token Sesi) wajib diisi.',
        recovery: 'Ketik kode sesi dari papan tulis atau yang dibacakan Pengawas Ruang.',
      });
      return;
    }

    setStartingExam(true);
    setStartError(null);
    setFinalizedNotice(null);

    try {
      let targetAssignment = selectedAssignment;
      let resolvedNow = resolvedTokenInfo;
      let res: Awaited<ReturnType<typeof startOfficialExamRpc>>;
      let effectiveNonceToSend: string | null = existingLocalNonce;

      if (useTokenlessResume && targetAssignment && existingLocalNonce) {
        void requestExamFullscreen();
        res = await resumeOfficialExamRpc(session.accessToken, {
          sesiId: targetAssignment.sesiId,
          paketId: targetAssignment.paketId,
          continuityNonce: existingLocalNonce,
        });
      } else {
        // Authoritatively resolve token to exact session/package if not yet verified for this exact token
        if (!targetAssignment || verifiedTokenValue !== cleanToken) {
          resolvedNow = await resolveStudentSessionTokenRpc(session.accessToken, cleanToken);
          applyResolvedToken(resolvedNow, cleanToken);
          targetAssignment = resolvedSessionToAssignment(resolvedNow);
        }

        if (resolvedNow?.timing_phase === 'FINALIZED') {
          setFinalizedNotice(
            `Ujian ini telah selesai atau dihentikan (${resolvedNow.attempt_status}), sehingga sesi tidak dapat dibuka kembali.`
          );
          return;
        }

        if (resolvedNow?.timing_phase === 'OVERLAP_BLOCKED') {
          setStartError({
            title: `Anda masih memiliki ujian resmi lain (${resolvedNow.overlapping_sesi_id ?? 'sesi sebelumnya'}) yang sedang berlangsung.`,
            recovery: 'Selesaikan dan kumpulkan sesi yang sedang berjalan terlebih dahulu sebelum memulai sesi baru.',
          });
          return;
        }

        if (resolvedNow?.timing_phase === 'CHECKIN_WAIT' && computeRemainingSeconds(resolvedNow.official_start_at) > 0) {
          setStartError({
            title: `Ujian resmi belum dibuka (jadwal mulai ${resolvedNow.jam_mulai} WIB).`,
            recovery: 'Anda sudah berhasil check-in persiapan. Tunggu hitung mundur server selesai lalu tekan Mulai Ujian.',
          });
          return;
        }

        setPendingSessionToken(cleanToken);
        // Request fullscreen right before starting attempt
        void requestExamFullscreen();

        const pendingHandshakeNonce = existingLocalNonce
          ? null
          : getOrCreatePendingHandshakeNonce(
              session.linkedEntityId,
              targetAssignment.sesiId,
              targetAssignment.paketId
            );
        effectiveNonceToSend = existingLocalNonce ?? pendingHandshakeNonce;

        res = await startOfficialExamRpc(session.accessToken, {
          sesiId: targetAssignment.sesiId,
          paketId: targetAssignment.paketId,
          sessionToken: cleanToken,
          continuityNonce: effectiveNonceToSend,
        });
      }

      const existingNonce = existingLocalNonce;

      if (res.reason === 'ATTEMPT_ALREADY_FINALIZED') {
        clearPendingHandshakeNonce(
          session.linkedEntityId,
          targetAssignment.sesiId,
          targetAssignment.paketId
        );
        setFinalizedNotice(
          `Ujian ini telah selesai atau dihentikan (${res.status ?? 'SELESAI'}), sehingga sesi tidak dapat dibuka kembali.`
        );
        return;
      }

      if (res.is_blocked || res.reentry_required) {
        clearPendingHandshakeNonce(
          session.linkedEntityId,
          targetAssignment.sesiId,
          targetAssignment.paketId
        );
        const blockReason: 'REENTRY_REQUIRED' | 'VIOLATION_TOKEN_REQUIRED' =
          res.pending_reason === 'VIOLATION_TOKEN_REQUIRED'
            ? 'VIOLATION_TOKEN_REQUIRED'
            : 'REENTRY_REQUIRED';

        setLiveBlockState({
          attemptId: res.attempt_id,
          sesiId: res.sesi_id || targetAssignment.sesiId,
          paketId: res.paket_id || targetAssignment.paketId,
          mapel: res.mapel || targetAssignment.mapel,
          namaPaket: targetAssignment.namaPaket,
          ruangId: res.ruang_id || targetAssignment.ruangId,
          startedAt: res.started_at ?? null,
          deadlineAt: res.deadline_at ?? null,
          answerResetAt: res.answer_reset_at ?? null,
          resetCount: Number(res.reset_count ?? 0),
          reason: blockReason,
          violationCount: Number(res.violation_count ?? 0),
          violationTokensUsed: Number(res.violation_tokens_used ?? 0),
        });
        return;
      }

      const confirmedNonce = res.continuity_nonce || effectiveNonceToSend;
      if (confirmedNonce) {
        await saveContinuityNonce(
          session.linkedEntityId,
          res.sesi_id || targetAssignment.sesiId,
          res.paket_id || targetAssignment.paketId,
          confirmedNonce,
          res.attempt_id
        );
      }
      clearPendingHandshakeNonce(
        session.linkedEntityId,
        res.sesi_id || targetAssignment.sesiId,
        res.paket_id || targetAssignment.paketId
      );

      await saveAttemptMeta({
        attemptId: res.attempt_id,
        idSiswa: session.linkedEntityId,
        mode: 'OFFICIAL',
        sesiId: res.sesi_id || targetAssignment.sesiId,
        paketId: res.paket_id || targetAssignment.paketId,
        mapel: res.mapel || targetAssignment.mapel,
        namaPaket: targetAssignment.namaPaket,
        ruangId: res.ruang_id || targetAssignment.ruangId,
        continuityNonce: res.continuity_nonce ?? existingNonce,
        answerResetAt: res.answer_reset_at ?? null,
        resetCount: Number(res.reset_count ?? 0),
        startedAt: res.started_at ?? null,
        deadlineAt: res.deadline_at ?? null,
        updatedAtMs: Date.now(),
      });

      setActiveAttemptSelection({
        mode: 'OFFICIAL',
        sesiId: res.sesi_id || targetAssignment.sesiId,
        paketId: res.paket_id || targetAssignment.paketId,
        attemptId: res.attempt_id,
        namaPaket: targetAssignment.namaPaket,
        mapel: res.mapel || targetAssignment.mapel,
        ruangId: res.ruang_id || targetAssignment.ruangId,
        durasiMenit: res.durasi_menit || targetAssignment.durasiMenit,
      });

      navigate('/siswa/ujian');
    } catch (err) {
      if (err instanceof InsforgeApiError) {
        if (err.isAuthExpired) {
          logout(err.userMessage);
          navigate('/login', { replace: true });
          return;
        }
        setStartError({ title: err.userMessage, recovery: err.recoveryHint });
      } else {
        setStartError({
          title: 'Gagal memulai ujian resmi pada server.',
          recovery: 'Periksa Kode Masuk Ujian dan jaringan Anda lalu coba tekan Mulai lagi.',
        });
      }
    } finally {
      setStartingExam(false);
    }
  };

  const handleRedeemLiveToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session.accessToken || !liveBlockState) return;
    if (!/^\d{6}$/.test(liveUnlockCode.trim())) {
      setRedeemError({
        title: 'Kode pembuka harus berupa 6 angka.',
        recovery: 'Minta Pengawas Ruang menyebutkan kode 6 angka lalu ketik tanpa spasi.',
      });
      return;
    }

    await runLiveUnlock({ kind: 'CODE', value: liveUnlockCode.trim() });
  };

  // SL6 F01: the QR and the 6-digit code are two credentials of the same single-use server authorization.
  const handleRedeemLiveQr = async (qrPayload: string) => {
    if (redeemingCode) return;
    await runLiveUnlock({ kind: 'QR', value: qrPayload });
  };

  const runLiveUnlock = async (credential: { kind: 'CODE' | 'QR'; value: string }) => {
    if (!session.accessToken || !liveBlockState) return;
    setRedeemingCode(true);
    setRedeemError(null);
    void requestExamFullscreen();
    try {
      const redeemRes =
        credential.kind === 'QR'
          ? await redeemExamUnlockQrRpc(session.accessToken, { attemptId: liveBlockState.attemptId, qrPayload: credential.value })
          : await redeemProctorTokenRpc(session.accessToken, {
              attemptId: liveBlockState.attemptId,
              tokenCode: credential.value,
            });

      await saveContinuityNonce(
        session.linkedEntityId,
        liveBlockState.sesiId,
        liveBlockState.paketId,
        redeemRes.continuity_nonce,
        liveBlockState.attemptId
      );

      await saveAttemptMeta({
        attemptId: liveBlockState.attemptId,
        idSiswa: session.linkedEntityId,
        mode: 'OFFICIAL',
        sesiId: liveBlockState.sesiId,
        paketId: liveBlockState.paketId,
        mapel: liveBlockState.mapel,
        namaPaket: liveBlockState.namaPaket,
        ruangId: liveBlockState.ruangId,
        continuityNonce: redeemRes.continuity_nonce,
        answerResetAt: liveBlockState.answerResetAt,
        resetCount: liveBlockState.resetCount,
        startedAt: liveBlockState.startedAt,
        deadlineAt: liveBlockState.deadlineAt,
        updatedAtMs: Date.now(),
      });

      setActiveAttemptSelection({
        mode: 'OFFICIAL',
        sesiId: liveBlockState.sesiId,
        paketId: liveBlockState.paketId,
        attemptId: liveBlockState.attemptId,
        namaPaket: liveBlockState.namaPaket,
        mapel: liveBlockState.mapel,
        ruangId: liveBlockState.ruangId,
      });

      navigate('/siswa/ujian');
    } catch (err) {
      if (err instanceof InsforgeApiError) {
        if (err.isAuthExpired) {
          logout(err.userMessage);
          navigate('/login', { replace: true });
          return;
        }
        setRedeemError({ title: err.userMessage, recovery: err.recoveryHint });
      } else {
        setRedeemError({
          title: credential.kind === 'QR' ? 'QR Code gagal diverifikasi.' : 'Kode 6 angka gagal diverifikasi.',
          recovery: 'Minta Pengawas Ruang menerbitkan kode baru jika kode sebelumnya kedaluwarsa.',
        });
      }
    } finally {
      setRedeemingCode(false);
    }
  };

  const handlePrimaryClick = () => {
    void handleStartLiveOfficialExam();
  };

  return (
    <RoleShell>
      <div className="mx-auto max-w-3xl space-y-4">
        <PageHeaderWithContext
          breadcrumb={t.student.prepBreadcrumb}
          roleLabel={t.roleLabels[session.role]}
          title={t.student.prepTitle}
          whatCanIDoHere={t.student.prepDesc}
          backTo={{ label: t.student.prepBack, to: '/siswa' }}
          secondaryActions={
            <div className="flex flex-wrap items-center gap-2">
              {pwaInstall.canPromptNative && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-disabled={pwaInstall.installing ? 'true' : undefined}
                  onClick={() => void pwaInstall.triggerInstall()}
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Pasang Aplikasi</span>
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => setRulesDialogOpen(true)}>
                <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Petunjuk Lengkap</span>
              </Button>
            </div>
          }
        />

        <p
          role="status"
          aria-live="polite"
          className={pwaInstall.outcomeMessage ? 'text-xs font-medium text-[var(--fg-secondary)]' : 'sr-only'}
        >
          {pwaInstall.outcomeMessage ?? ''}
        </p>

        {loadingAssignments && !selectedAssignment && (
          <Card className="p-5 text-sm text-[var(--fg-secondary)]">
            Memverifikasi jadwal sesi ujian resmi Anda pada server...
          </Card>
        )}

        {/* SL6 F03: advisory device readiness, shown before and after the exam token is resolved */}
        {outdatedMinBuild && (
          <Alert variant="warning" title="Versi Aplikasi Perlu Diperbarui">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span>
                Versi peramban ({CLIENT_BUILD_VERSION}) lebih lama daripada syarat minimal server ({outdatedMinBuild}). Muat ulang halaman sebelum memulai ujian.
              </span>
              <Button type="button" size="sm" variant="outline" onClick={() => window.location.reload()}>
                Muat Ulang Halaman
              </Button>
            </div>
          </Alert>
        )}
        <DeviceReadinessPanel />

        {!loadingAssignments && !selectedAssignment && (
          <Card className="space-y-4 overflow-hidden border-t-[3px] border-t-[var(--brand-primary)] p-5">
            <div className="space-y-1">
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Verifikasi Kode Masuk Ujian Resmi
              </h2>
              <p className="text-xs leading-relaxed text-[var(--fg-secondary)]">
                Masukkan Kode Masuk Ujian (Token Sesi) yang dibacakan Pengawas Ruang untuk menentukan sesi dan mata pelajaran resmi Anda secara otomatis dari server.
              </p>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void verifySessionTokenAuthoritatively(sessionTokenInput, true);
              }}
              className="flex flex-col gap-3 sm:flex-row sm:items-end"
            >
              <div className="w-full max-w-sm space-y-1">
                <Label htmlFor={sessionTokenId} requiredMark>
                  Kode Masuk Ujian (Token Sesi)
                </Label>
                <Input
                  id={sessionTokenId}
                  type="text"
                  value={sessionTokenInput}
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => {
                    setSessionTokenInput(e.target.value.toUpperCase());
                    setStartError(null);
                  }}
                  placeholder="Contoh: TOKEN26"
                  className="uppercase tracking-wider"
                />
              </div>
              <Button type="submit" variant="primary" loading={verifyingToken}>
                <KeyRound className="h-4 w-4" aria-hidden="true" />
                <span>Verifikasi Kode Sesi</span>
              </Button>
            </form>
            {startError && (
              <HumanReadableErrorAlert
                whatHappened={startError.title}
                whatToDoNext={startError.recovery}
              />
            )}
            <div className="border-t border-[var(--border-subtle)] pt-3">
              <Button variant="outline" size="sm" onClick={() => navigate('/siswa')}>
                Kembali ke Beranda Siswa
              </Button>
            </div>
          </Card>
        )}

        {selectedAssignment && (
          <Card className="overflow-hidden border-t-[3px] border-t-[var(--brand-primary)]">
            {/* Section 1: Identity & Exam Header */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-5 py-3.5">
              <div className="space-y-0.5">
                <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                  Ringkasan Peserta &amp; Jadwal Ujian
                </h2>
                <p className="text-xs text-[var(--fg-muted)]">
                  Lapor kepada Pengawas apabila nama, kelas, atau mata pelajaran tidak sesuai.
                </p>
              </div>
              <Badge variant="success" dot>
                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Penyimpanan Perangkat Siap</span>
              </Badge>
            </div>

            {resolvedTokenInfo?.timing_phase === 'CHECKIN_WAIT' && secondsUntilOfficialStart > 0 && (
              <div className="border-b border-[var(--border-subtle)] px-5 py-3.5">
                <Alert
                  variant="info"
                  title={`Persiapan Check-In Berhasil — Menunggu Jam Mulai Resmi (${resolvedTokenInfo.jam_mulai} WIB)`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span>
                      Identitas, ruang, dan mata pelajaran Anda sudah terverifikasi server. Soal ujian dan penghitung waktu akan dibuka tepat pukul{' '}
                      <strong>{resolvedTokenInfo.jam_mulai} WIB</strong> ({resolvedTokenInfo.tanggal}).
                    </span>
                    <Badge variant="brand" className="tabular-nums-strict">
                      <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Dibuka dalam {formatCountdownMmSs(secondsUntilOfficialStart)}</span>
                    </Badge>
                  </div>
                </Alert>
              </div>
            )}

            {resolvedTokenInfo?.timing_phase === 'OVERLAP_BLOCKED' && (
              <div className="border-b border-[var(--border-subtle)] px-5 py-3.5">
                <Alert variant="warning" title="Masih Ada Sesi Ujian Resmi yang Sedang Berlangsung">
                  <p className="text-xs">
                    Akun Anda masih memiliki percobaan aktif pada sesi{' '}
                    <strong>{resolvedTokenInfo.overlapping_sesi_id}</strong>. Selesaikan sesi tersebut terlebih dahulu sebelum memulai sesi baru.
                  </p>
                </Alert>
              </div>
            )}

            {/* Metadata Summary Grid */}
            <dl className="grid grid-cols-1 gap-x-6 gap-y-3.5 border-b border-[var(--border-subtle)] px-5 py-4 text-sm sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <dt className="text-[11px] font-medium text-[var(--fg-muted)]">Nama Peserta</dt>
                <dd className="mt-0.5 font-semibold text-[var(--fg-primary)]">{session.displayName}</dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-[var(--fg-muted)]">NIS dan kelas</dt>
                <dd className="mt-0.5 font-semibold text-[var(--fg-primary)]">
                  {session.studentNis || 'NIS belum tersedia'}
                  {session.kelas ? ` · Kelas ${session.kelas}` : ''}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-[var(--fg-muted)]">Mata Pelajaran</dt>
                <dd className="mt-0.5 font-semibold text-[var(--fg-primary)]">
                  {selectedAssignment.mapel}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-[var(--fg-muted)]">Ruang Fisik</dt>
                <dd className="mt-0.5 font-semibold text-[var(--fg-primary)]">
                  {selectedAssignment.ruangFisikNama || selectedAssignment.ruangNama}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-[var(--fg-muted)]">Kelompok Penempatan</dt>
                <dd className="mt-0.5 font-semibold text-[var(--fg-primary)]">
                  {selectedAssignment.ruangNama} ({selectedAssignment.ruangId})
                </dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-[var(--fg-muted)]">Sesi / Jadwal &amp; Durasi</dt>
                <dd className="mt-0.5 font-semibold tabular-nums-strict text-[var(--fg-primary)]">
                  {selectedAssignment.kodeSesi || selectedAssignment.sesiId}
                  {selectedAssignment.tanggal ? ` · ${selectedAssignment.tanggal}` : ''}
                  {selectedAssignment.jamMulai && selectedAssignment.jamSelesai
                    ? ` (${selectedAssignment.jamMulai}–${selectedAssignment.jamSelesai} WIB)`
                    : ''}
                  {' • '}
                  {selectedAssignment.durasiMenit} Menit
                </dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-[var(--fg-muted)]">Paket Soal</dt>
                <dd className="mt-0.5 font-semibold text-[var(--fg-primary)]">
                  {selectedAssignment.namaPaket}
                </dd>
              </div>
            </dl>

            {/* Section 2: Essential Rules Only */}
            <div className="space-y-3 border-b border-[var(--border-subtle)] px-5 py-4 text-sm">
              <p className="text-xs font-semibold uppercase tracking-wide text-[var(--fg-muted)]">
                Aturan Inti Ujian
              </p>
              <ul className="space-y-2 text-[13px] text-[var(--fg-primary)]">
                <li className="flex items-start gap-2.5">
                  <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
                  <span>
                    Setiap jawaban otomatis disimpan di perangkat lalu disinkronkan ke server agar aman bila jaringan melambat.
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
                  <span>
                    Tetap berada di layar ujian. Bila tidak sengaja pindah tab atau membuka menu lain, Anda memiliki toleransi 25 detik untuk kembali.
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
                  <span>
                    Jika berganti perangkat atau browser tertutup di tengah sesi, minta Kode Masuk Lagi (6 angka) dari Pengawas Ruang.
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
                  <span>
                    Menekan <strong>Mulai / Lanjutkan Ujian Resmi</strong> akan meminta mode layar penuh pada browser yang mendukung; di Safari iPhone/iPad, ujian tetap tampil penuh pada area layar aman atau melalui ikon Layar Utama (opsional).
                  </span>
                </li>
              </ul>
            </div>

            {/* Section 3: Session Token & REENTRY / Violation Unlock Workflow */}
            <div className="space-y-4 px-5 py-4">
              {canTokenlessResume && (
                <Alert variant="info" title="Lanjutkan Ujian Aktif Secara Langsung">
                  Ujian resmi Anda sedang berlangsung di perangkat ini. Anda dapat langsung menekan tombol{' '}
                  <strong>Lanjutkan Ujian Resmi</strong> di bawah tanpa memasukkan ulang Kode Masuk Ujian.
                </Alert>
              )}
              <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                <div className="w-full max-w-sm space-y-1">
                  <Label htmlFor={sessionTokenId} requiredMark={!canTokenlessResume}>
                    Kode Masuk Ujian (Token Sesi dari Pengawas)
                  </Label>
                  <Input
                    id={sessionTokenId}
                    type="text"
                    value={sessionTokenInput}
                    aria-describedby={sessionTokenHelpId}
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => {
                      setSessionTokenInput(e.target.value.toUpperCase());
                      setStartError(null);
                    }}
                    placeholder="Contoh: TOKEN26"
                    className="uppercase tracking-wider"
                  />
                </div>
                {sessionTokenInput.trim().toUpperCase() !== verifiedTokenValue && (
                  <Button
                    type="button"
                    variant="outline"
                    size="default"
                    loading={verifyingToken}
                    onClick={() => void verifySessionTokenAuthoritatively(sessionTokenInput, true)}
                  >
                    Verifikasi Kode Sesi
                  </Button>
                )}
              </div>
              <p id={sessionTokenHelpId} className="text-[11px] text-[var(--fg-muted)]">
                {canTokenlessResume
                  ? 'Opsional: isi Kode Masuk Ujian hanya jika diminta Pengawas Ruang saat berganti sesi.'
                  : 'Masukkan kode sesi dari papan tulis atau yang dibacakan Pengawas Ruang untuk memulai ujian resmi.'}
              </p>

              {liveBlockState && (
                <form
                  onSubmit={handleRedeemLiveToken}
                  className="space-y-3 rounded-xl border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-4"
                >
                  <UnlockQrScanner disabled={redeemingCode} onPayload={(payload) => void handleRedeemLiveQr(payload)} />
                  <p className="text-xs font-medium uppercase tracking-wide text-[var(--fg-muted)]">atau ketik kode</p>
                  <div className="space-y-1">
                    <p className="text-sm font-semibold text-[var(--fg-primary)]">
                      {liveBlockState.reason === 'VIOLATION_TOKEN_REQUIRED'
                        ? 'Diperlukan Kode Buka Blokir Pelanggaran'
                        : 'Diperlukan Kode Masuk Lagi untuk Melanjutkan Ujian'}
                    </p>
                    <p className="text-xs leading-relaxed text-[var(--fg-secondary)]">
                      {liveBlockState.reason === 'VIOLATION_TOKEN_REQUIRED'
                        ? `Tercatat pelanggaran ke-${liveBlockState.violationCount} (jatah terpakai: ${liveBlockState.violationTokensUsed} dari 3). Minta Pengawas membacakan Kode Buka Blokir 6 angka.`
                        : 'Akun Anda sebelumnya sudah masuk dari perangkat/sesi lain. Jawaban Anda tetap tersimpan aman, dan kode ini tidak mengurangi jatah blokir.'}
                    </p>
                  </div>
                  <div className="max-w-xs space-y-1">
                    <Label htmlFor={liveUnlockInputId} requiredMark>
                      {liveBlockState.reason === 'VIOLATION_TOKEN_REQUIRED'
                        ? 'Kode Buka Blokir (6 Angka)'
                        : 'Kode Masuk Lagi (6 Angka)'}
                    </Label>
                    <Input
                      id={liveUnlockInputId}
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      aria-describedby={liveUnlockHelpId}
                      value={liveUnlockCode}
                      onChange={(e) => {
                        setLiveUnlockCode(e.target.value.replace(/\D/g, ''));
                        setRedeemError(null);
                      }}
                      placeholder="000000"
                      className="tabular-nums-strict tracking-widest"
                      required
                    />
                    <p id={liveUnlockHelpId} className="text-[11px] text-[var(--fg-secondary)]">
                      Ketik 6 digit angka dari Pengawas Ruang tanpa spasi.
                    </p>
                  </div>
                  {redeemError && (
                    <HumanReadableErrorAlert
                      whatHappened={redeemError.title}
                      whatToDoNext={redeemError.recovery}
                    />
                  )}
                  <Button type="submit" loading={redeemingCode}>
                    <KeyRound className="h-4 w-4" aria-hidden="true" />
                    <span>Buka &amp; Lanjutkan Ujian</span>
                  </Button>
                </form>
              )}

              {finalizedNotice && (
                <Alert variant="info" title="Sesi Ujian Sudah Berakhir">
                  <p>{finalizedNotice}</p>
                  <div className="mt-2">
                    <Button variant="outline" size="sm" onClick={() => navigate('/siswa')}>
                      Kembali ke Beranda Siswa
                    </Button>
                  </div>
                </Alert>
              )}

              {startError && (
                <HumanReadableErrorAlert
                  whatHappened={startError.title}
                  whatToDoNext={startError.recovery}
                />
              )}
            </div>

            {/* Section 4: Confirmation Footer & Single Primary Action */}
            <div className="space-y-3.5 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-4">
              <div className="flex items-start gap-3">
                <Checkbox
                  id={agreeId}
                  checked={agreed}
                  onChange={(e) => {
                    setAgreed(e.target.checked);
                    if (e.target.checked) setAgreeError(false);
                  }}
                  className="mt-0.5 h-5 w-5"
                />
                <Label htmlFor={agreeId} className="cursor-pointer font-medium leading-relaxed">
                  Nama, NIS, kelas, dan mata pelajaran saya benar. Saya memahami tata tertib ujian. Jika ada perbedaan, saya akan menghubungi pengawas sebelum mulai.
                </Label>
              </div>
              {agreeError && (
                <p className="text-xs font-semibold text-[var(--status-danger)]">
                  Silakan centang kotak persetujuan di atas terlebih dahulu sebelum menekan Mulai Ujian.
                </p>
              )}

              <div className="flex justify-end">
                <Button
                  size="lg"
                  loading={startingExam}
                  disabled={
                    (resolvedTokenInfo?.timing_phase === 'CHECKIN_WAIT' &&
                      secondsUntilOfficialStart > 0) ||
                    resolvedTokenInfo?.timing_phase === 'FINALIZED' ||
                    resolvedTokenInfo?.timing_phase === 'OVERLAP_BLOCKED'
                  }
                  onClick={handlePrimaryClick}
                  className="w-full sm:w-auto"
                >
                  {resolvedTokenInfo?.timing_phase === 'CHECKIN_WAIT' && secondsUntilOfficialStart > 0
                    ? `Menunggu Dibuka (${formatCountdownMmSs(secondsUntilOfficialStart)})`
                    : 'Mulai / Lanjutkan Ujian Resmi'}
                </Button>
              </div>
            </div>
          </Card>
        )}
      </div>

      <NativeDialog
        open={rulesDialogOpen}
        onOpenChange={setRulesDialogOpen}
        title="Petunjuk Lengkap Pengerjaan Ujian"
        description="Panduan ringkas menjaga kenyamanan dan kelancaran selama sesi ujian berlangsung."
        closedBy="any"
      >
        <div className="space-y-3 text-sm text-[var(--fg-primary)]">
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
            <p className="text-xs font-semibold">1. Penyimpanan Otomatis &amp; Jaringan Melambat</p>
            <p className="mt-1 text-xs leading-relaxed text-[var(--fg-secondary)]">
              Setiap kali Anda memilih jawaban atau menandai Ragu-ragu, perubahan langsung disimpan di perangkat dan dikirim berkala ke server. Pantau indikator status sinkronisasi di atas layar soal.
            </p>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
            <p className="text-xs font-semibold">2. Pindah Tab &amp; Batas Pelanggaran</p>
            <p className="mt-1 text-xs leading-relaxed text-[var(--fg-secondary)]">
              Jika keluar dari layar ujian setelah 10 detik awal, pengingat otomatis muncul selama 25 detik. Kembali sebelum waktu habis tidak dicatat sebagai pelanggaran. Maksimal 3 kali pembukaan blokir oleh Pengawas; pelanggaran ke-4 menutup dan mengumpulkan jawaban otomatis.
            </p>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
            <p className="text-xs font-semibold">3. Pindah Perangkat (Kode Masuk Lagi)</p>
            <p className="mt-1 text-xs leading-relaxed text-[var(--fg-secondary)]">
              Apabila perlu berpindah komputer atau browser tertutup paksa, minta Kode Masuk Lagi (6 angka) ke Pengawas Ruang. Kode ini tidak mengurangi jatah blokir pelanggaran Anda.
            </p>
          </div>
          <div className="flex justify-end pt-1">
            <Button variant="primary" size="sm" onClick={() => setRulesDialogOpen(false)}>
              Mengerti
            </Button>
          </div>
        </div>
      </NativeDialog>
    </RoleShell>
  );
};
