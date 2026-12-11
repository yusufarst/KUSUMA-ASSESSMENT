import React, { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, ArrowRight, BookOpen, CheckCircle2, FileText, RefreshCw } from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AnnouncementBanner } from '@/components/announcements/AnnouncementBanner';
import { RoleShell } from '@/components/layout/RoleShell';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { PageHeaderWithContext } from '@/components/patterns/PageHeaderWithContext';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { AccessibleTabs } from '@/components/ui/tabs';
import { useAuth } from '@/features/auth/AuthContext';
import { useI18n } from '@/i18n/I18nContext';
import {
  extractAdminErrorInfo,
  listAdminPackages,
  type AdminQuestionPackageRecord,
} from '@/lib/adminApi';

interface TeacherWorkspacePageProps {
  viewMode?: 'home' | 'packages' | 'questions' | 'results';
}

/** SL6 in-page tools (no new routes): `?alat=koreksi` / `?alat=penilaian`. */
type TeacherTool = 'bank' | 'koreksi' | 'penilaian';

const LazyTeacherResultsAndAnalysisPanel = React.lazy(
  () => import('@/components/teacher/TeacherResultsAndAnalysisPanel')
);
const AdminPackagesPanel = React.lazy(() => import('@/components/admin/AdminPackagesPanel').then((m) => ({ default: m.AdminPackagesPanel })));
const AdminQuestionBankPanel = React.lazy(() => import('@/components/admin/AdminQuestionBankPanel').then((m) => ({ default: m.AdminQuestionBankPanel })));
const HierarchicalPackageSelector = React.lazy(() => import('@/components/admin/HierarchicalPackageSelector').then((m) => ({ default: m.HierarchicalPackageSelector })));
const LiveCorrectionPanel = React.lazy(() => import('@/components/lcr/LiveCorrectionPanel').then((m) => ({ default: m.LiveCorrectionPanel })));
const ReassessmentPanel = React.lazy(() => import('@/components/lcr/ReassessmentPanel').then((m) => ({ default: m.ReassessmentPanel })));

function parseTeacherTool(raw: string | null): TeacherTool {
  return raw === 'koreksi' || raw === 'penilaian' ? raw : 'bank';
}

export const TeacherWorkspacePage: React.FC<TeacherWorkspacePageProps> = ({
  viewMode = 'home',
}) => {
  const { session } = useAuth();
  const { t } = useI18n();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const paramPaket = searchParams.get('paket') || '';
  const activeTool = parseTeacherTool(searchParams.get('alat'));
  const selectTool = (tool: TeacherTool) => {
    const next = new URLSearchParams(searchParams);
    if (tool === 'bank') next.delete('alat');
    else next.set('alat', tool);
    setSearchParams(next, { replace: true });
  };

  const [packages, setPackages] = useState<AdminQuestionPackageRecord[]>([]);
  const [loadingPkgs, setLoadingPkgs] = useState(viewMode === 'questions');
  const [packagesError, setPackagesError] = useState<{ title: string; hint: string } | null>(null);

  const loadTeacherPackages = useCallback(async () => {
    if (!session?.accessToken || viewMode !== 'questions' || activeTool !== 'bank') return;
    setLoadingPkgs(true);
    setPackagesError(null);
    try {
      const list = await listAdminPackages(session.accessToken, { teacherMode: true });
      setPackages(list);
    } catch (err) {
      setPackages([]);
      setPackagesError(extractAdminErrorInfo(err));
    } finally {
      setLoadingPkgs(false);
    }
  }, [session?.accessToken, viewMode, activeTool]);

  useEffect(() => {
    void loadTeacherPackages();
  }, [loadTeacherPackages]);

  const activePaketId = paramPaket || (packages.length > 0 ? packages[0]!.paket_id : '');

  const pageTitle =
    viewMode === 'results'
      ? 'Hasil & Analisis Nilai Guru'
      : viewMode === 'questions'
        ? 'Bank Soal Guru'
        : viewMode === 'packages'
          ? 'Paket Soal Guru'
          : 'Bank Soal Guru';

  useEffect(() => {
    document.title = `${pageTitle} | ${t.appName}`;
  }, [pageTitle, t.appName]);

  if (!session || session.mode !== 'INSFORGE_LIVE' || session.role !== 'GURU' || !session.accessToken) {
    return null;
  }

  const assignedMapel = Array.isArray(session.assignedMapel) ? session.assignedMapel : [];
  const scopeLabel = assignedMapel.includes('*')
    ? 'Semua Mata Pelajaran'
    : assignedMapel.length > 0
      ? assignedMapel.join(', ')
      : 'Paket Milik Sendiri';

  return (
    <RoleShell>
      <div className="space-y-4">
        <PageHeaderWithContext
          breadcrumb={
            viewMode === 'results'
              ? 'Beranda Guru › Hasil & Analisis'
              : viewMode === 'questions'
                ? 'Beranda Guru › Bank Soal'
                : viewMode === 'packages'
                  ? 'Beranda Guru › Paket Soal'
                  : 'Beranda Guru'
          }
          roleLabel={t.roleLabels.GURU}
          title={pageTitle}
          whatCanIDoHere={
            viewMode === 'results'
              ? 'Tinjau hasil ujian, analisis soal, dan siapkan remedial.'
              : viewMode === 'questions'
                ? 'Kelola dan tinjau soal.'
                : 'Siapkan paket soal dan aktifkan saat siap.'
          }
          secondaryActions={
            <div className="flex flex-wrap items-center gap-2">
              {viewMode === 'questions' ? (
                <Link to="/guru/paket-soal">
                  <Button type="button" variant="outline" size="sm">
                    <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Semua Paket Soal</span>
                  </Button>
                </Link>
              ) : (
                <Link to="/guru/bank-soal">
                  <Button type="button" variant="outline" size="sm">
                    <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Buka Bank Soal</span>
                  </Button>
                </Link>
              )}
            </div>
          }
        />

        <AnnouncementBanner />

        {viewMode === 'results' ? (
          <React.Suspense
            fallback={<p className="p-4 text-xs text-[var(--fg-muted)]">Memuat rekap hasil &amp; analisis butir...</p>}
          >
            <LazyTeacherResultsAndAnalysisPanel
              accessToken={session.accessToken}
              role="GURU"
              staffId={session.linkedEntityId}
            />
          </React.Suspense>
        ) : (
          <>
            <AccessibleTabs<TeacherTool>
              ariaLabel="Alat guru"
              activeTab={activeTool}
              onTabChange={selectTool}
              options={[
                { id: 'bank', label: viewMode === 'packages' ? 'Paket Soal' : 'Bank Soal' },
                { id: 'koreksi', label: 'Koreksi Langsung' },
                { id: 'penilaian', label: 'Penilaian Ulang' },
              ]}
            />

            <React.Suspense fallback={<p role="status" className="p-4 text-sm">Memuat alat guru…</p>}>
            {activeTool === 'koreksi' && (
          <LiveCorrectionPanel
            accessToken={session.accessToken}
            role="GURU"
            assignedMapel={assignedMapel}
            userId={session.userId}
          />
        )}
        {activeTool === 'penilaian' && (
          <ReassessmentPanel accessToken={session.accessToken} role="GURU" assignedMapel={assignedMapel} />
        )}

        {activeTool === 'bank' && viewMode === 'home' && (
          <Card className="p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <BookOpen className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
                  <h2 className="text-sm font-semibold text-[var(--fg-primary)]">Alur Cepat Guru</h2>
                  <Badge variant="brand">Mapel: {scopeLabel}</Badge>
                </div>
                <p className="text-xs text-[var(--fg-secondary)]">
                  Buat paket soal atau buka paket yang sudah ada untuk mengisi butir soal PG, PGK, dan Benar/Salah.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Link className="self-center text-sm underline" to="/guru/paket-soal">Buka Paket Soal</Link>
                <Link to="/guru/bank-soal">
                  <Button type="button" variant="outline" size="sm">
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Editor Bank Soal</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </Link>
              </div>
            </div>
          </Card>
        )}

        {activeTool !== 'bank' || viewMode === 'home' ? null : viewMode === 'packages' ? (
          <AdminPackagesPanel
            accessToken={session.accessToken}
            onOpenQuestionBank={(paketId) =>
              navigate(`/guru/bank-soal?paket=${encodeURIComponent(paketId)}`)
            }
            teacherMode={{
              staffId: session.linkedEntityId,
              assignedMapel,
            }}
          />
        ) : loadingPkgs && packages.length === 0 && !paramPaket ? (
          <Card className="p-5 text-sm text-[var(--fg-secondary)]">
            Memuat daftar paket soal Anda...
          </Card>
        ) : packagesError && packages.length === 0 && !paramPaket ? (
          <Card className="space-y-3 p-5">
            <HumanReadableErrorAlert
              whatHappened={packagesError.title}
              whatToDoNext={packagesError.hint}
            />
            <div>
              <Button type="button" variant="outline" size="sm" onClick={() => void loadTeacherPackages()}>
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Muat Ulang Paket Soal</span>
              </Button>
            </div>
          </Card>
        ) : packages.length === 0 && !paramPaket ? (
          <GuidedEmptyState
            title="Belum ada paket soal pada mata pelajaran Anda"
            explanation="Buat paket soal baru terlebih dahulu sebelum menambah atau mengimpor butir soal."
            actionLabel="Buka Paket Soal"
            onAction={() => navigate('/guru/paket-soal')}
          />
        ) : (
          <div className="space-y-4">
            {loadingPkgs && packages.length === 0 ? <p role="status">Memuat daftar paket soal Anda...</p> : <HierarchicalPackageSelector
              packages={packages}
              activePaketId={activePaketId}
              packageLabel="Paket Soal Guru"
              onSelectPaket={(next) => setSearchParams({ paket: next }, { replace: true })}
            />}

            {activePaketId && (
              <AdminQuestionBankPanel
                accessToken={session.accessToken}
                paketId={activePaketId}
                onPackageMutated={() => void loadTeacherPackages()}
                teacherMode={{
                  staffId: session.linkedEntityId,
                  assignedMapel,
                }}
              />
            )}
          </div>
        )}
          </React.Suspense>
          </>
        )}
      </div>
    </RoleShell>
  );
};
