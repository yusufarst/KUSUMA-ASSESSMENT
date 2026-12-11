import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FolderKanban,
} from 'lucide-react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { DismissibleNotice } from '@/components/admin/AdminSharedHelpers';
import { AnnouncementBanner } from '@/components/announcements/AnnouncementBanner';
import { RoleShell } from '@/components/layout/RoleShell';
import { PageHeaderWithContext } from '@/components/patterns/PageHeaderWithContext';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useAuth } from '@/features/auth/AuthContext';
import { useI18n } from '@/i18n/I18nContext';
import { fetchAdminDashboardReadiness, fetchAdminReadinessSummary, type AdminDashboardReadinessSummary, type AdminReadinessSummary } from '@/lib/adminApi';
import { computeAdminPrepReadiness } from '@/lib/adminReadiness';
import { cn } from '@/lib/utils';

export type AdminPrepSection = 'readiness' | 'dashboard' | 'rooms' | 'sessions' | 'participants' | 'proctors';

const AdminParticipantsPanel = lazy(() => import('@/components/admin/AdminParticipantsPanel').then((module) => ({ default: module.AdminParticipantsPanel })));
const AdminProctorsPanel = lazy(() => import('@/components/admin/AdminProctorsPanel').then((module) => ({ default: module.AdminProctorsPanel })));
const AdminReadinessInsights = lazy(() => import('@/components/admin/AdminReadinessInsights').then((module) => ({ default: module.AdminReadinessInsights })));
const AdminRoomsAndSessionsPanel = lazy(() => import('@/components/admin/AdminRoomsAndSessionsPanel').then((module) => ({ default: module.AdminRoomsAndSessionsPanel })));

function ScopedSchedule({ accessToken }: { accessToken: string }) {
  const [params] = useSearchParams();
  const period = params.get('ujian') ?? undefined;
  if (period !== undefined && !/^[A-Z0-9._-]{3,64}$/.test(period)) {
    return <Alert variant="warning" title="Kode ujian tidak valid">Pilih kembali ujian dari Daftar Ujian.</Alert>;
  }
  return <>
    {period && <p className="mb-3 text-sm"><Link className="underline" to={'/admin/ujian/' + encodeURIComponent(period)}>Ujian {period}</Link></p>}
    <AdminRoomsAndSessionsPanel key={period ?? 'berjalan'} accessToken={accessToken} section="sessions" periodId={period} />
  </>;
}

interface AdminPrepPageProps {
  section?: AdminPrepSection;
}

const SECTION_META: Record<
  AdminPrepSection,
  { breadcrumb: string; title: string; desc: string }
> = {
  readiness: { breadcrumb: 'Persiapan Ujian › Kesiapan', title: 'Kesiapan Ujian', desc: 'Periksa penempatan peserta, ruang, dan pengawas per sesi.' },
  dashboard: {
    breadcrumb: 'Beranda Admin',
    title: 'Beranda & Persiapan Ujian',
    desc: 'Pantau kesiapan ujian secara ringkas dan lanjutkan langsung ke langkah yang perlu dilengkapi.',
  },
  rooms: {
    breadcrumb: 'Persiapan Ujian › Ruang Ujian',
    title: 'Ruang Ujian',
    desc: 'Atur daftar ruang ujian resmi, kode ruang otomatis/manual, dan kapasitas kursi maksimal.',
  },
  sessions: {
    breadcrumb: 'Persiapan Ujian › Sesi & Jadwal',
    title: 'Jadwal Sesi & Kode Masuk',
    desc: 'Buat atau perbarui jadwal sesi ujian WIB, token 6 karakter, durasi, serta aktivasi sesi.',
  },
  participants: {
    breadcrumb: 'Persiapan Ujian › Peserta Ujian',
    title: 'Penempatan Peserta Ujian',
    desc: 'Tempatkan peserta secara individu atau per kelas ke sesi, paket soal, dan ruang ujian.',
  },
  proctors: {
    breadcrumb: 'Persiapan Ujian › Penugasan Pengawas',
    title: 'Penugasan Pengawas Ruang',
    desc: 'Tugaskan pengawas aktif ke ruang dan sesi resmi atau kelas latihan secara akurat.',
  },
};

export const AdminPrepPage: React.FC<AdminPrepPageProps> = ({ section = 'dashboard' }) => {
  const { session } = useAuth();
  const { t } = useI18n();
  const [readinessResult, setReadinessResult] = useState<{
    scope: string;
    summary: AdminDashboardReadinessSummary | AdminReadinessSummary;
  } | null>(null);
  const [readinessError, setReadinessError] = useState(false);
  const [stepsExpandedOverride, setStepsExpandedOverride] = useState<boolean | null>(null);
  const accessToken = session?.accessToken ?? '';
  const accessTokenRef = useRef(accessToken);
  accessTokenRef.current = accessToken;

  const hasAccessToken = Boolean(accessToken);
  const sessionUserId = session?.userId ?? '';
  const sessionRole = session?.role ?? '';
  const [selectedParams] = useSearchParams();
  const periodId = selectedParams.get('ujian') ?? undefined;
  const validPeriod = periodId === undefined || /^[A-Z0-9._-]{3,64}$/.test(periodId);
  const sessionEntityId = session?.linkedEntityId ?? '';

  const sessionIdentityKey = hasAccessToken
    ? JSON.stringify([sessionUserId, sessionRole, sessionEntityId, session?.refreshDeviceId, section])
    : '';
  const readinessSummary = readinessResult?.scope === sessionIdentityKey ? readinessResult.summary : null;
  const requestSeqRef = useRef(0);
  const activeIdentityRef = useRef(sessionIdentityKey);
  if (activeIdentityRef.current !== sessionIdentityKey) {
    activeIdentityRef.current = sessionIdentityKey;
    requestSeqRef.current += 1;
  }

  const loadReadiness = useCallback(async () => {
    const token = accessTokenRef.current;
    if (!token || !sessionIdentityKey || sessionRole !== 'ADMIN' || periodId !== undefined || (section !== 'dashboard' && section !== 'readiness')) return;
    const reqId = ++requestSeqRef.current;
    setReadinessError(false);
    const expectedIdentity = sessionIdentityKey;
    try {
      const next = section === 'dashboard'
        ? await fetchAdminDashboardReadiness(token)
        : await fetchAdminReadinessSummary(token);
      if (reqId !== requestSeqRef.current || activeIdentityRef.current !== expectedIdentity) {
        return;
      }
      setReadinessResult({ scope: expectedIdentity, summary: next });
    } catch {
      if (reqId === requestSeqRef.current && activeIdentityRef.current === expectedIdentity) setReadinessError(true);
    }
  }, [sessionIdentityKey, sessionRole, section, periodId]);

  const meta = SECTION_META[section];

  useEffect(() => {
    document.title = `${meta.title} | ${t.appName}`;
  }, [meta.title, t.appName]);

  useEffect(() => {
    setReadinessResult(null);
    void loadReadiness();
    return () => { requestSeqRef.current += 1; };
  }, [loadReadiness]);

  const readiness = useMemo(() => computeAdminPrepReadiness(readinessSummary), [readinessSummary]);
  if (!session || session.mode !== 'INSFORGE_LIVE' || session.role !== 'ADMIN' || !session.accessToken) {
    return null;
  }
  if (!validPeriod) return <Alert variant="warning" title="Kode ujian tidak valid">Pilih kembali ujian dari Daftar Ujian.</Alert>;
  if (periodId && (section === 'dashboard' || section === 'readiness' || section === 'proctors')) {
    return <Navigate replace to={'/admin/ujian/' + encodeURIComponent(periodId) + (section === 'proctors' ? '#persiapan-proctors' : '')} />;
  }

  const activePeriodLabel =
    readiness.authoritative?.period?.period_id ?? readinessSummary?.currentPeriodId ?? null;
  const showStepsGrid =
    stepsExpandedOverride !== null ? stepsExpandedOverride : !readiness.isFullyReady;

  return (
    <RoleShell>
      <div className="space-y-4">
        {/* 1. Compact page title and active examination period */}
        <PageHeaderWithContext
          breadcrumb={meta.breadcrumb}
          roleLabel={t.roleLabels.ADMIN}
          title={meta.title}
          whatCanIDoHere={meta.desc}
          secondaryActions={
            section !== 'dashboard' ? (
              <Link to="/admin/beranda">
                <Button type="button" variant="outline" size="xs">
                  <FolderKanban className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Kembali ke Beranda</span>
                </Button>
              </Link>
            ) : activePeriodLabel ? (
              <Badge
                variant="brand"
                className="max-w-full whitespace-normal rounded-xl text-left sm:whitespace-nowrap sm:rounded-full"
              >
                Periode: {activePeriodLabel}
              </Badge>
            ) : undefined
          }
        />

        {section === 'dashboard' && <AnnouncementBanner />}
        {(section === 'dashboard' || section === 'readiness') && !readinessSummary && !readinessError && (
          <Card className="p-4 text-sm text-[var(--fg-secondary)]" aria-busy="true"><p role="status">Memuat kesiapan ujian…</p></Card>
        )}
        {readinessError && <div role="alert" className="space-y-2"><p>Data kesiapan belum dapat diperbarui.</p><Button onClick={() => void loadReadiness()}>Coba lagi</Button></div>}
        {section === 'dashboard' && readinessSummary && (
          <>
            {/* 2. Overall readiness status and progress (with collapsible 6-step checklist) */}
            <Card className="p-3.5 sm:p-4">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <FolderKanban className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
                    <h2 className="text-sm font-semibold text-[var(--fg-primary)]">
                      Status Kesiapan Ujian
                    </h2>
                    <Badge
                      variant={readiness.isFullyReady ? 'success' : 'warning'}
                      dot
                      className="max-w-full whitespace-normal rounded-xl text-left sm:whitespace-nowrap sm:rounded-full"
                    >
                      {readiness.statusLabel} ({readiness.completionPct}%)
                    </Badge>
                  </div>
                  <p className="text-xs text-[var(--fg-secondary)]">{readiness.summaryText}</p>
                  <div
                    role="progressbar"
                    aria-label="Persentase kesiapan ujian"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={readiness.completionPct}
                    className="h-1.5 w-full max-w-md overflow-hidden rounded-full bg-[var(--border-subtle)]"
                  >
                    <div
                      className="h-full rounded-full bg-[var(--brand-primary)] transition-[width]"
                      style={{ width: `${readiness.completionPct}%` }}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  {readiness.steps.length > 0 && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      aria-expanded={showStepsGrid}
                      onClick={() => setStepsExpandedOverride(!showStepsGrid)}
                    >
                      {showStepsGrid ? (
                        <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      <span>
                        {showStepsGrid
                          ? 'Sembunyikan Rincian 6 Langkah'
                          : 'Lihat Rincian 6 Langkah Kesiapan'}
                      </span>
                    </Button>
                  )}

                  {readiness.nextStep && (
                    <Link to={readiness.nextStep.to ?? '/admin/ruang'} className="shrink-0">
                      <Button type="button" variant="primary" size="xs">
                        <span>Lanjut: {readiness.nextStep.actionLabel}</span>
                        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </Link>
                  )}
                </div>
              </div>

              {readiness.capacityWarning && (
                <Alert variant="warning" title="Kapasitas Ruang Kurang" className="mt-3">
                  {readiness.capacityWarning}
                </Alert>
              )}

              {!readiness.authoritative && readiness.gradeCards.length > 0 && (
                <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {readiness.gradeCards.map((gradeItem) => (
                    <div
                      key={gradeItem.grade}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 px-3 py-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[var(--fg-primary)]">
                          Kelas {gradeItem.grade}
                        </span>
                        <Badge variant={gradeItem.is_fully_ready ? 'success' : 'warning'}>
                          {gradeItem.completion_pct}%
                        </Badge>
                      </div>
                      <p className="mt-1 text-[11px] tabular-nums text-[var(--fg-secondary)]">
                        {gradeItem.actual_participants}/{gradeItem.expected_participants} penempatan ·{' '}
                        {gradeItem.actual_packages}/{gradeItem.expected_packages} paket
                        {gradeItem.blocker_count > 0 ? ` · ${gradeItem.blocker_count} celah` : ''}
                      </p>
                    </div>
                  ))}
                </div>
              )}

              {readiness.steps.length > 0 && showStepsGrid && (
                <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
                  {readiness.steps.map((step) => {
                    const cardInner = (
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-[var(--fg-primary)]">
                            {step.stepNumber}. {step.title}
                          </p>
                          <p className="mt-0.5 text-[11px] text-[var(--fg-secondary)]">
                            {step.metricText}
                          </p>
                        </div>
                        <Badge variant={step.ready ? 'success' : 'neutral'} className="shrink-0">
                          {step.ready ? (
                            <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                          ) : (
                            'Belum'
                          )}
                        </Badge>
                      </div>
                    );

                    const cardClasses = cn(
                      'block rounded-lg border p-2.5 transition-colors',
                      step.ready
                        ? 'border-[var(--status-success-border)] bg-[var(--status-success-bg)]/40 hover:bg-[var(--status-success-bg)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 hover:border-[var(--brand-primary)]'
                    );

                    return (
                      <Link key={step.id} to={step.to ?? '/admin/ruang'} className={cardClasses}>
                        {cardInner}
                      </Link>
                    );
                  })}
                </div>
              )}

              {!readiness.authoritative && readiness.topIssues.length > 0 && (
                <div className="mt-3 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)]/35 p-3">
                  <p className="text-xs font-semibold text-[var(--fg-primary)]">
                    Perlu Dilengkapi ({readiness.topIssues.length} temuan)
                  </p>
                  <ul className="mt-1.5 space-y-1">
                    {readiness.topIssues.map((issue) => (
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
            </Card>

          </>
        )}
        {section === 'dashboard' && <Link className="inline-flex rounded-lg border px-4 py-2 text-sm font-semibold" to="/admin/kesiapan">Lihat matriks kesiapan ujian</Link>}
        <Suspense fallback={<p role="status" className="p-4 text-sm text-[var(--fg-secondary)]">Memuat bagian halaman…</p>}>
        {section === 'readiness' && readinessSummary && (
          <>
            {/* 3. Dismissible first-day readiness notice (non-dismissible if Day 1 blocker exists) */}
            {readiness.day1SummaryText &&
              (readiness.authoritative?.first_day.blocker_count === 0 ? (
                <DismissibleNotice
                  noticeId="day1-readiness"
                  userId={session.userId}
                  periodId={activePeriodLabel}
                  revisionKey={readiness.day1SummaryText}
                  title="Kesiapan Hari Pertama Ujian"
                  variant="info"
                >
                  {readiness.day1SummaryText}
                </DismissibleNotice>
              ) : (
                <Alert variant="warning" title="Kesiapan Hari Pertama Ujian">
                  {readiness.day1SummaryText}
                </Alert>
              ))}

            {/* 4-7. Unified Operational Summary, Grade->Rombel, Issues & Interactive Matrix */}
            {readiness.authoritative && 'by_grade' in readiness.authoritative && (
              <AdminReadinessInsights
                key={`${session.userId}:${activePeriodLabel}`}
                storageScope={`${session.userId}:${session.role}`}
                auth={readiness.authoritative}
                accessToken={session.accessToken}
                operationalCounts={
                  'activeTeachersCount' in readinessSummary
                    ? {
                        activeStaffCount: readinessSummary.activeStaffCount,
                        activeTeachersCount: readinessSummary.activeTeachersCount,
                        activeProctorsCount: readinessSummary.activeProctorsCount,
                        activeQuestionsCount: readinessSummary.activeQuestionsCount,
                      }
                    : undefined
                }
                topIssues={readiness.topIssues}
                totalIssueCount={readiness.authoritative.overall.blocker_count}
              />
            )}
          </>
        )}

        {section === 'rooms' && (
          <AdminRoomsAndSessionsPanel
            key={periodId ?? ''}
            accessToken={session.accessToken}
            section="rooms"
            periodId={periodId}
            onDataMutated={() => void loadReadiness()}
          />
        )}

        {section === 'sessions' && <ScopedSchedule accessToken={session.accessToken} />}

        {section === 'participants' && (
          <AdminParticipantsPanel
            key={periodId ?? ''}
            accessToken={session.accessToken}
            periodId={periodId}
            onDataMutated={() => void loadReadiness()}
          />
        )}

        {section === 'proctors' && (
          <AdminProctorsPanel
            accessToken={session.accessToken}
            mode="assignments"
            onDataMutated={() => void loadReadiness()}
          />
        )}
        </Suspense>
      </div>
    </RoleShell>
  );
};
