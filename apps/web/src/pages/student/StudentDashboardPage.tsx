import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CalendarClock,
  Clock,
  Eye,
  IdCard,
  KeyRound,
  Lock,
  Play,
  RefreshCw,
  Search,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { AnnouncementBanner } from '@/components/announcements/AnnouncementBanner';
import { RoleShell } from '@/components/layout/RoleShell';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { PageHeaderWithContext } from '@/components/patterns/PageHeaderWithContext';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { PwaInstallControl } from '@/components/pwa/PwaInstallControl';

const LazyPracticeReviewDialog = React.lazy(() =>
  import('@/components/student/PracticeReviewDialog').then((m) => ({ default: m.PracticeReviewDialog }))
);
const LazyStudentExamCardDialog = React.lazy(() =>
  import('@/components/student/StudentExamCardDialog').then((m) => ({ default: m.StudentExamCardDialog }))
);
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input, Label } from '@/components/ui/input';
import { useAuth } from '@/features/auth/AuthContext';
import { useI18n } from '@/i18n/I18nContext';
import {
  fetchStudentDashboardBundle,
  startPracticeExamRpc,
  type StudentDashboardBundle,
} from '@/lib/examApi';
import { saveAttemptMeta } from '@/lib/examStorage';
import { InsforgeApiError } from '@/lib/insforge';
import { parseWibSessionWindow, sortStudentOfficialAssignmentsForDisplay } from '@/lib/officialSessionSelection';
import { getAuthoritativeServerNowMs } from '@/lib/serverClock';
import type { LiveExamResultItem, LiveOfficialAssignment } from '@/types/domain';

function formatOfficialStatusBadge(a: LiveOfficialAssignment): {
  label: string;
  variant: 'success' | 'warning' | 'danger' | 'info' | 'neutral';
  actionLabel: string;
  disabled: boolean;
} {
  if (a.attemptStatus === 'SUBMITTED') {
    return { label: 'Sudah Dikumpulkan', variant: 'success', actionLabel: 'Ujian Selesai', disabled: true };
  }
  if (a.attemptStatus === 'STOPPED' || a.isStopped) {
    return { label: 'Dihentikan / Selesai', variant: 'danger', actionLabel: 'Ujian Dihentikan', disabled: true };
  }
  if (a.attemptStatus === 'TIMED_OUT') {
    return { label: 'Waktu Ujian Berakhir', variant: 'neutral', actionLabel: 'Waktu Habis', disabled: true };
  }
  if (a.attemptStatus === 'NOT_STARTED' && a.officialEndAt && (parseWibSessionWindow(a).endMs ?? Infinity) <= getAuthoritativeServerNowMs()) {
    return { label: 'Jadwal terlewat', variant: 'neutral', actionLabel: 'Waktu sudah berakhir', disabled: true };
  }
  if (a.isBlocked && a.pendingReason === 'VIOLATION_TOKEN_REQUIRED') {
    return {
      label: `Terblokir (Pelanggaran ${a.violationCount}/3)`,
      variant: 'danger',
      actionLabel: 'Masukkan Kode Buka Blokir',
      disabled: false,
    };
  }
  if (a.isBlocked) {
    return {
      label: 'Butuh Kode Masuk Lagi',
      variant: 'warning',
      actionLabel: 'Lanjutkan Ujian Tertunda',
      disabled: false,
    };
  }
  if (a.attemptStatus === 'IN_PROGRESS') {
    return {
      label: 'Sedang Dikerjakan',
      variant: 'info',
      actionLabel: 'Lanjutkan Ujian',
      disabled: false,
    };
  }
  return {
    label: 'Siap Diikuti',
    variant: 'success',
    actionLabel: 'Buka Halaman Persiapan',
    disabled: false,
  };
}

function formatWibShort(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Jakarta',
  }).format(dt);
}

function formatWibDateHeading(tanggal?: string | null): string {
  if (!tanggal) return 'Tanggal Belum Terjadwal';
  const dt = new Date(`${tanggal}T00:00:00+07:00`);
  if (Number.isNaN(dt.getTime())) return tanggal;
  return new Intl.DateTimeFormat('id-ID', {
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Jakarta',
  }).format(dt);
}

function formatCountdownToStart(officialStartAt: string | null | undefined, nowMs: number): string | null {
  if (!officialStartAt) return null;
  const startMs = Date.parse(officialStartAt);
  if (Number.isNaN(startMs)) return null;
  const diffSec = Math.floor((startMs - nowMs) / 1000);
  if (diffSec <= 0 || diffSec > 86400) return null;
  const hours = Math.floor(diffSec / 3600);
  const mins = Math.max(1, Math.ceil((diffSec % 3600) / 60));
  return hours > 0
    ? `Dimulai dalam ${hours} jam ${Math.floor((diffSec % 3600) / 60)} menit`
    : `Dimulai dalam ${mins} menit`;
}

export const StudentDashboardPage: React.FC = () => {
  const { session, setActiveAttemptSelection, logout } = useAuth();
  const { t } = useI18n();
  const navigate = useNavigate();

  const [filterText, setFilterText] = useState('');
  const [liveBundle, setLiveBundle] = useState<StudentDashboardBundle | null>(null);
  const [loadingLive, setLoadingLive] = useState(false);
  const [startingPracticeId, setStartingPracticeId] = useState<string | null>(null);
  const [liveError, setLiveError] = useState<{ title: string; recovery: string } | null>(null);
  const [showScheduleHistory, setShowScheduleHistory] = useState(false);
  const [scheduleView, setScheduleView] = useState<'CHRONOLOGICAL' | 'BY_DATE'>('CHRONOLOGICAL');
  const [examCardOpen, setExamCardOpen] = useState(false);
  const [reviewAttemptId, setReviewAttemptId] = useState<string | null>(null);
  const [nowServerMs, setNowServerMs] = useState<number>(() => getAuthoritativeServerNowMs());

  const tokenRef = useRef(session?.accessToken);
  tokenRef.current = session?.accessToken;
  const scope = session?.accessToken ? [session.userId, session.role, session.linkedEntityId].join('|') : '';
  const requestScope = useRef(scope);
  requestScope.current = scope;
  const requestSequence = useRef(0);

  const loadLiveBundle = useCallback(async () => {
    const token = tokenRef.current;
    if (!token || !scope) return;
    const sequence = ++requestSequence.current;
    const current = () => requestScope.current === scope && sequence === requestSequence.current;
    setLoadingLive(true);
    setLiveError(null);
    try {
      const bundle = await fetchStudentDashboardBundle(token);
      if (current()) setLiveBundle(bundle);
    } catch (err) {
      if (!current()) return;
      if (err instanceof InsforgeApiError) {
        if (err.isAuthExpired) {
          logout(err.userMessage);
          navigate('/login', { replace: true });
          return;
        }
        setLiveError({ title: err.userMessage, recovery: err.recoveryHint });
      } else {
        setLiveError({
          title: 'Gagal memuat daftar ujian dan latihan.',
          recovery: 'Periksa koneksi internet lalu tekan Muat Ulang Data.',
        });
      }
    } finally {
      if (current()) setLoadingLive(false);
    }
  }, [logout, navigate, scope]);

  useEffect(() => {
    document.title = `${t.student.dashboardTitle} | ${t.appName}`;
  }, [t.appName, t.student.dashboardTitle]);

  useEffect(() => {
    setLiveBundle(null);
    if (session?.mode === 'INSFORGE_LIVE') void loadLiveBundle();
    return () => { requestSequence.current += 1; };
  }, [loadLiveBundle, session?.mode]);

  useEffect(() => {
    const timed = (liveBundle?.officialAssignments ?? [])
      .filter(assignment => assignment.attemptStatus === 'NOT_STARTED' && !assignment.isStopped)
      .map(assignment => ({
        start: assignment.officialStartAt,
        startMs: Date.parse(assignment.officialStartAt ?? ''),
        endMs: Date.parse(assignment.officialEndAt ?? ''),
      }))
      .filter(assignment => Number.isFinite(assignment.startMs) || Number.isFinite(assignment.endMs));
    if (!timed.length) return;

    let previous: string | undefined;
    let timer: number | undefined;
    const refreshClock = () => {
      window.clearTimeout(timer);
      if (document.hidden) return;
      const now = getAuthoritativeServerNowMs();
      const signature = timed.map(({ start, endMs }) => [
        formatCountdownToStart(start, now), endMs <= now,
      ]).join('|');
      if (signature !== previous) {
        previous = signature;
        setNowServerMs(now);
      }
      if (timed.some(({ startMs, endMs }) => startMs > now || endMs > now)) {
        timer = window.setTimeout(refreshClock, 30_000);
      }
    };
    refreshClock();
    document.addEventListener('visibilitychange', refreshClock);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refreshClock);
    };
  }, [liveBundle?.officialAssignments, liveBundle?.serverNow]);

  const orderedOfficialAssignments = useMemo(
    () => sortStudentOfficialAssignmentsForDisplay(liveBundle?.officialAssignments ?? []),
    [liveBundle?.officialAssignments]
  );

  const visibleAssignments = useMemo(() => orderedOfficialAssignments.filter((assignment) => {
    if (assignment.attemptStatus === 'IN_PROGRESS') return !showScheduleHistory;
    const ended = assignment.officialEndAt ? Date.parse(assignment.officialEndAt) <= nowServerMs : false;
    const historical = ended || assignment.isStopped ||
      ['SUBMITTED', 'STOPPED', 'TIMED_OUT'].includes(assignment.attemptStatus);
    return showScheduleHistory === historical;
  }), [nowServerMs, orderedOfficialAssignments, showScheduleHistory]);

  const groupedAssignmentsByDate = useMemo(() => {
    const groups = new Map<string, LiveOfficialAssignment[]>();
    for (const item of visibleAssignments) {
      const key = item.tanggal?.trim() || 'UNSCHEDULED';
      const arr = groups.get(key) ?? [];
      arr.push(item);
      groups.set(key, arr);
    }
    return Array.from(groups.entries());
  }, [visibleAssignments]);

  if (!session) return null;

  const handleOpenOfficialReadiness = (assignment?: LiveOfficialAssignment) => {
    if (assignment) {
      setActiveAttemptSelection({
        mode: 'OFFICIAL',
        sesiId: assignment.sesiId,
        paketId: assignment.paketId,
        attemptId: assignment.attemptId,
        namaPaket: assignment.namaPaket,
        mapel: assignment.mapel,
        ruangId: assignment.ruangId,
        durasiMenit: assignment.durasiMenit,
      });
    }
    navigate('/siswa/persiapan');
  };

  const handleStartLivePractice = async (paketId: string) => {
    if (!session.accessToken) return;
    setStartingPracticeId(paketId);
    setLiveError(null);
    try {
      const res = await startPracticeExamRpc(session.accessToken, paketId);
      await saveAttemptMeta({
        attemptId: res.attempt_id,
        idSiswa: session.linkedEntityId,
        mode: 'PRACTICE',
        sesiId: null,
        paketId: res.paket_id,
        mapel: res.mapel,
        namaPaket: res.nama_paket,
        ruangId: null,
        continuityNonce: null,
        answerResetAt: res.answer_reset_at ?? null,
        resetCount: 0,
        startedAt: res.started_at,
        deadlineAt: res.deadline_at,
        updatedAtMs: Date.now(),
      });
      setActiveAttemptSelection({
        mode: 'PRACTICE',
        sesiId: null,
        paketId: res.paket_id,
        attemptId: res.attempt_id,
        namaPaket: res.nama_paket,
        mapel: res.mapel,
        durasiMenit: res.durasi_menit,
      });
      navigate('/siswa/ujian');
    } catch (err) {
      if (err instanceof InsforgeApiError) {
        if (err.isAuthExpired) {
          logout(err.userMessage);
          navigate('/login', { replace: true });
          return;
        }
        setLiveError({ title: err.userMessage, recovery: err.recoveryHint });
      } else {
        setLiveError({
          title: 'Gagal memulai paket latihan mandiri.',
          recovery: 'Silakan tekan tombol Muat Ulang Data lalu coba lagi.',
        });
      }
    } finally {
      setStartingPracticeId(null);
    }
  };

  const filteredLivePractice = (liveBundle?.practicePackages ?? []).filter((pkg) => {
    const q = filterText.trim().toLowerCase();
    if (!q) return true;
    return pkg.namaPaket.toLowerCase().includes(q) || pkg.mapel.toLowerCase().includes(q);
  });

  const studentIdentitySummary = `${session.displayName}${session.kelas ? ` • Kelas ${session.kelas}` : ''} • ${session.studentNis ? `NIS ${session.studentNis}` : 'NIS belum tersedia'}`;

  return (
    <RoleShell>
      <div className="space-y-6">
        <PageHeaderWithContext
          breadcrumb={t.student.dashboardBreadcrumb}
          roleLabel={t.roleLabels[session.role]}
          title={t.student.dashboardTitle}
          whatCanIDoHere={studentIdentitySummary}
          secondaryActions={
            <div className="flex flex-wrap items-center gap-2">
              {liveBundle?.allowStudentSelfPrintExamCard !== false && (
                <Button
                  variant="outline"
                  size="default"
                  onClick={() => setExamCardOpen(true)}
                >
                  <IdCard className="h-4 w-4" aria-hidden="true" />
                  <span>Kartu Ujian Saya</span>
                </Button>
              )}
              <Button
                variant="outline"
                size="default"
                onClick={() => {
                  setActiveAttemptSelection(null);
                  navigate('/siswa/persiapan');
                }}
              >
                <KeyRound className="h-4 w-4" aria-hidden="true" />
                <span>Masukkan Token Ujian</span>
              </Button>
              <Button
                variant="outline"
                size="default"
                aria-busy={loadingLive}
                onClick={() => {
                  if (!loadingLive) void loadLiveBundle();
                }}
              >
                <RefreshCw className={loadingLive ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} aria-hidden="true" />
                <span>Muat Ulang Data</span>
              </Button>
            </div>
          }
        />

        <AnnouncementBanner />
        <PwaInstallControl variant="banner" />

        {liveError && <HumanReadableErrorAlert whatHappened={liveError.title} whatToDoNext={liveError.recovery} />}

        {/* Primary Upcoming Official Exam Section */}
        <section aria-labelledby="official-exams-heading" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="official-exams-heading" className="text-sm font-semibold uppercase tracking-wide text-[var(--fg-secondary)]">
              Jadwal Ujian Resmi Anda
            </h2>
            {orderedOfficialAssignments.length > 0 && (
              <div className="flex items-center gap-1" role="group" aria-label="Tampilan urutan jadwal resmi">
                <Button
                  size="xs"
                  variant={scheduleView === 'CHRONOLOGICAL' ? 'secondary' : 'outline'}
                  aria-pressed={scheduleView === 'CHRONOLOGICAL'}
                  onClick={() => setScheduleView('CHRONOLOGICAL')}
                >
                  Urut Kronologis
                </Button>
                <Button
                  size="xs"
                  variant={scheduleView === 'BY_DATE' ? 'secondary' : 'outline'}
                  aria-pressed={scheduleView === 'BY_DATE'}
                  onClick={() => setScheduleView('BY_DATE')}
                >
                  <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Kelompok Tanggal</span>
                </Button>
              </div>
            )}
          </div>
          {orderedOfficialAssignments.length > 0 && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant={showScheduleHistory ? 'outline' : 'secondary'} aria-pressed={!showScheduleHistory} onClick={() => setShowScheduleHistory(false)}>Berlangsung &amp; mendatang</Button>
              <Button size="sm" variant={showScheduleHistory ? 'secondary' : 'outline'} aria-pressed={showScheduleHistory} onClick={() => setShowScheduleHistory(true)}>Riwayat jadwal</Button>
            </div>
          )}
          {loadingLive && !liveBundle ? (
            <Card className="flex min-h-[258px] items-center justify-center p-5">
              <p className="text-sm text-[var(--fg-secondary)]">Memuat jadwal ujian resmi...</p>
            </Card>
          ) : visibleAssignments.length === 0 ? (
            <GuidedEmptyState
              title={showScheduleHistory ? "Belum ada riwayat jadwal" : "Belum ada ujian yang berlangsung atau mendatang"}
              explanation={orderedOfficialAssignments.length ? "Gunakan pilihan jadwal untuk melihat sesi lainnya." : "Jadwal tampil setelah disiapkan panitia sekolah."}
              actionLabel="Muat Ulang Data"
              onAction={() => void loadLiveBundle()}
            />
          ) : scheduleView === 'BY_DATE' ? (
            <div className="space-y-4">
              {groupedAssignmentsByDate.map(([dateKey, items]) => (
                <div key={dateKey} className="space-y-2.5">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--fg-muted)]">
                    {dateKey === 'UNSCHEDULED' ? 'Tanggal Belum Terjadwal' : formatWibDateHeading(dateKey)} ({items.length})
                  </h3>
                  <div className="space-y-3">
                    {items.map((assignment) => {
                      const statusInfo = formatOfficialStatusBadge(assignment);
                      const countdownLabel =
                        assignment.attemptStatus === 'NOT_STARTED'
                          ? formatCountdownToStart(assignment.officialStartAt, nowServerMs)
                          : null;
                      return (
                        <Card
                          key={assignment.pesertaId}
                          className="overflow-hidden border-t-[3px] border-t-[var(--brand-primary)] p-5"
                        >
                          <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
                            <div className="min-w-0 space-y-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <Badge variant={statusInfo.variant} dot>
                                  {assignment.isBlocked && (
                                    <KeyRound className="h-3 w-3" aria-hidden="true" />
                                  )}
                                  <span>{statusInfo.label}</span>
                                </Badge>
                                {countdownLabel && (
                                  <Badge variant="info">{countdownLabel}</Badge>
                                )}
                                <span className="text-xs text-[var(--fg-muted)]">
                                  {assignment.mapel}
                                </span>
                              </div>
                              <h4 className="text-base font-semibold text-[var(--fg-primary)] sm:text-lg">
                                {assignment.namaPaket}
                              </h4>
                              <dl className="flex flex-wrap gap-x-6 gap-y-1.5 text-xs text-[var(--fg-secondary)]">
                                <div>
                                  <dt className="inline text-[var(--fg-muted)]">Ruang Fisik: </dt>
                                  <dd className="inline font-semibold text-[var(--fg-primary)]">
                                    {assignment.ruangFisikNama || assignment.ruangNama}
                                  </dd>
                                </div>
                                <div>
                                  <dt className="inline text-[var(--fg-muted)]">Kelompok: </dt>
                                  <dd className="inline font-semibold text-[var(--fg-primary)]">
                                    {assignment.ruangNama} ({assignment.ruangId})
                                  </dd>
                                </div>
                                <div>
                                  <dt className="inline text-[var(--fg-muted)]">Sesi: </dt>
                                  <dd className="inline font-semibold text-[var(--fg-primary)]">
                                    {assignment.kodeSesi || assignment.sesiId}
                                    {assignment.jamMulai && assignment.jamSelesai
                                      ? ` (${assignment.jamMulai}–${assignment.jamSelesai} WIB)`
                                      : ''}
                                  </dd>
                                </div>
                                <div>
                                  <dt className="inline text-[var(--fg-muted)]">Durasi: </dt>
                                  <dd className="inline font-semibold text-[var(--fg-primary)]">
                                    {assignment.durasiMenit} menit
                                  </dd>
                                </div>
                              </dl>
                            </div>
                            <Button
                              size="lg"
                              disabled={statusInfo.disabled}
                              onClick={() => handleOpenOfficialReadiness(assignment)}
                              className="shrink-0"
                            >
                              {assignment.isBlocked ? (
                                <AlertTriangle className="h-4 w-4" aria-hidden="true" />
                              ) : statusInfo.disabled ? (
                                <Lock className="h-4 w-4" aria-hidden="true" />
                              ) : (
                                <Play className="h-4 w-4" aria-hidden="true" />
                              )}
                              <span>{statusInfo.actionLabel}</span>
                            </Button>
                          </div>
                        </Card>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="space-y-3">
              {visibleAssignments.map((assignment) => {
                const statusInfo = formatOfficialStatusBadge(assignment);
                const countdownLabel =
                  assignment.attemptStatus === 'NOT_STARTED'
                    ? formatCountdownToStart(assignment.officialStartAt, nowServerMs)
                    : null;
                return (
                  <Card
                    key={assignment.pesertaId}
                    className="overflow-hidden border-t-[3px] border-t-[var(--brand-primary)] p-5"
                  >
                    <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
                      <div className="min-w-0 space-y-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant={statusInfo.variant} dot>
                            {assignment.isBlocked && (
                              <KeyRound className="h-3 w-3" aria-hidden="true" />
                            )}
                            <span>{statusInfo.label}</span>
                          </Badge>
                          {countdownLabel && (
                            <Badge variant="info">{countdownLabel}</Badge>
                          )}
                          <span className="text-xs text-[var(--fg-muted)]">
                            {assignment.mapel}
                          </span>
                        </div>
                        <h3 className="text-base font-semibold text-[var(--fg-primary)] sm:text-lg">
                          {assignment.namaPaket}
                        </h3>
                        <dl className="flex flex-wrap gap-x-6 gap-y-1.5 text-xs text-[var(--fg-secondary)]">
                          <div>
                            <dt className="inline text-[var(--fg-muted)]">Ruang Fisik: </dt>
                            <dd className="inline font-semibold text-[var(--fg-primary)]">
                              {assignment.ruangFisikNama || assignment.ruangNama}
                            </dd>
                          </div>
                          <div>
                            <dt className="inline text-[var(--fg-muted)]">Kelompok: </dt>
                            <dd className="inline font-semibold text-[var(--fg-primary)]">
                              {assignment.ruangNama} ({assignment.ruangId})
                            </dd>
                          </div>
                          <div>
                            <dt className="inline text-[var(--fg-muted)]">Sesi: </dt>
                            <dd className="inline font-semibold text-[var(--fg-primary)]">
                              {assignment.kodeSesi || assignment.sesiId}
                              {assignment.tanggal ? ` · ${assignment.tanggal}` : ''}
                              {assignment.jamMulai && assignment.jamSelesai
                                ? ` (${assignment.jamMulai}–${assignment.jamSelesai} WIB)`
                                : ''}
                            </dd>
                          </div>
                          <div>
                            <dt className="inline text-[var(--fg-muted)]">Durasi: </dt>
                            <dd className="inline font-semibold text-[var(--fg-primary)]">
                              {assignment.durasiMenit} menit
                            </dd>
                          </div>
                          <div>
                            <dt className="inline text-[var(--fg-muted)]">Kelas: </dt>
                            <dd className="inline font-semibold text-[var(--fg-primary)]">
                              {session.kelas ?? '-'}
                            </dd>
                          </div>
                        </dl>
                      </div>

                      <Button
                        size="lg"
                        disabled={statusInfo.disabled}
                        onClick={() => handleOpenOfficialReadiness(assignment)}
                        className="shrink-0"
                      >
                        {assignment.isBlocked ? (
                          <AlertTriangle className="h-4 w-4" aria-hidden="true" />
                        ) : statusInfo.disabled ? (
                          <Lock className="h-4 w-4" aria-hidden="true" />
                        ) : (
                          <Play className="h-4 w-4" aria-hidden="true" />
                        )}
                        <span>{statusInfo.actionLabel}</span>
                      </Button>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </section>

        {/* Independent Practice Section */}
        <section aria-labelledby="practice-packages-heading" className="space-y-3">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <h2 id="practice-packages-heading" className="text-base font-semibold text-[var(--fg-primary)]">
              {t.student.practiceSectionTitle}
            </h2>
            <div role="search" className="relative w-full sm:w-72">
              <Label htmlFor="practice-search" className="sr-only">
                Cari Mata Pelajaran atau Nama Paket
              </Label>
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--fg-muted)]"
                aria-hidden="true"
              />
              <Input
                id="practice-search"
                type="search"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder="Cari mapel atau nama paket..."
                className="pl-9"
              />
            </div>
          </div>

          {loadingLive && !liveBundle ? (
            <Card className="flex min-h-[210px] items-center justify-center p-5">
              <p className="text-sm text-[var(--fg-secondary)]">Memuat paket latihan mandiri...</p>
            </Card>
          ) : filteredLivePractice.length === 0 ? (
            <GuidedEmptyState
              title={
                filterText.trim()
                  ? 'Tidak ada paket latihan yang cocok'
                  : 'Belum ada paket latihan yang ditugaskan'
              }
              explanation={
                filterText.trim()
                  ? `Tidak ditemukan paket latihan dengan kata kunci "${filterText}".`
                  : 'Jika guru Anda sudah menugaskan latihan mandiri, tekan Muat Ulang Data.'
              }
              actionLabel={filterText.trim() ? 'Tampilkan Semua Paket Latihan' : 'Muat Ulang Data'}
              onAction={() => {
                if (filterText.trim()) setFilterText('');
                else void loadLiveBundle();
              }}
            />
          ) : (
            <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
              {filteredLivePractice.map((pkg) => (
                <Card key={pkg.paketId} className="flex flex-col justify-between gap-3 p-4">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <Badge variant="info">{pkg.mapel}</Badge>
                      <span className="flex items-center gap-1 text-xs text-[var(--fg-muted)]">
                        <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                        {pkg.durasiMenit} menit
                      </span>
                    </div>
                    <h3 className="text-sm font-semibold text-[var(--fg-primary)]">{pkg.namaPaket}</h3>
                    <p className="text-xs text-[var(--fg-secondary)]">{pkg.deskripsi}</p>
                  </div>
                  <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3">
                    <span className="text-xs text-[var(--fg-muted)]">
                      {pkg.activeAttemptStatus === 'IN_PROGRESS'
                        ? 'Belum selesai'
                        : 'Latihan tanpa blokir'}
                    </span>
                    <Button
                      size="sm"
                      variant={pkg.activeAttemptStatus === 'IN_PROGRESS' ? 'primary' : 'outline'}
                      loading={startingPracticeId === pkg.paketId}
                      onClick={() => void handleStartLivePractice(pkg.paketId)}
                    >
                      <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>
                        {pkg.activeAttemptStatus === 'IN_PROGRESS'
                          ? 'Lanjutkan Latihan'
                          : 'Mulai Latihan'}
                      </span>
                    </Button>
                  </div>
                </Card>
              ))}
            </div>
          )}
        </section>

        {/* Results History Section */}
        <section aria-labelledby="practice-history-heading" className="space-y-2.5">
          <h2 id="practice-history-heading" className="text-base font-semibold text-[var(--fg-primary)]">
            Riwayat Hasil yang Diizinkan Sekolah
          </h2>
          {loadingLive && !liveBundle ? (
            <Card className="flex min-h-[210px] items-center justify-center p-5">
              <p className="text-sm text-[var(--fg-secondary)]">Memuat riwayat hasil...</p>
            </Card>
          ) : (liveBundle?.resultsHistory.length ?? 0) === 0 ? (
            <GuidedEmptyState
              title="Belum ada riwayat nilai yang ditampilkan"
              explanation="Nilai latihan muncul setelah selesai dikerjakan. Nilai Ujian Resmi mengikuti kebijakan tampil nilai sekolah."
              actionLabel="Muat Ulang Data"
              onAction={() => void loadLiveBundle()}
            />
          ) : (
            <ResponsiveDataTable<LiveExamResultItem>
              caption="Tabel riwayat hasil ujian dan latihan yang diizinkan"
              rows={liveBundle?.resultsHistory ?? []}
              getRowKey={(r) => r.idHasil}
              columns={[
                {
                  key: 'namaPaket',
                  header: 'Nama Paket',
                  isRowHeader: true,
                  render: (r) => `${r.namaPaket} (${r.mode === 'OFFICIAL' ? 'Resmi' : 'Latihan'})`,
                },
                { key: 'mapel', header: 'Mapel', render: (r) => r.mapel },
                {
                  key: 'waktu',
                  header: 'Waktu Selesai',
                  cellClassName: 'tabular-nums-strict',
                  render: (r) => formatWibShort(r.waktuSelesai),
                },
                {
                  key: 'rincian',
                  header: 'Benar / Salah / Kosong',
                  cellClassName: 'tabular-nums-strict',
                  render: (r) => `${r.jumlahBenar} / ${r.jumlahSalah} / ${r.tidakDijawab}`,
                },
                {
                  key: 'nilai',
                  header: 'Nilai',
                  cellClassName: 'tabular-nums-strict',
                  render: (r) => (
                    <Badge variant={r.status === 'SELESAI' ? 'success' : 'danger'}>
                      {Number(r.nilai).toFixed(2)}
                    </Badge>
                  ),
                },
                {
                  key: 'ulasan',
                  header: 'Ulasan',
                  render: (r) =>
                    r.mode === 'PRACTICE' ? (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => setReviewAttemptId(r.attemptId)}
                      >
                        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Lihat Ulasan</span>
                      </Button>
                    ) : (
                      <span className="text-xs text-[var(--fg-muted)]">Kebijakan Resmi</span>
                    ),
                },
              ]}
            />
          )}
        </section>
      </div>

      {examCardOpen && (
        <Suspense fallback={null}>
          <LazyStudentExamCardDialog
            open={examCardOpen}
            onOpenChange={setExamCardOpen}
            studentName={session.displayName}
            studentNisOrId={session.studentNis || session.linkedEntityId}
            kelas={session.kelas}
            schoolName={liveBundle?.schoolName || 'SMA Negeri 1 Mlati'}
            schoolMotto={
              liveBundle?.schoolMotto || 'Berakhlak Mulia, Unggul dalam Prestasi, dan Berdaya Juang Tinggi'
            }
            assignments={orderedOfficialAssignments}
          />
        </Suspense>
      )}

      {Boolean(reviewAttemptId) && (
        <Suspense fallback={null}>
          <LazyPracticeReviewDialog
            open={Boolean(reviewAttemptId)}
            onOpenChange={(open) => {
              if (!open) setReviewAttemptId(null);
            }}
            accessToken={session.accessToken ?? ''}
            attemptId={reviewAttemptId}
          />
        </Suspense>
      )}
    </RoleShell>
  );
};
