import React, { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, ArrowRight, BookOpen, CheckCircle2, FileText, RefreshCw } from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AdminPackagesPanel } from '@/components/admin/AdminPackagesPanel';
import { AdminQuestionBankPanel } from '@/components/admin/AdminQuestionBankPanel';
import { HierarchicalPackageSelector } from '@/components/admin/HierarchicalPackageSelector';
import { AnnouncementBanner } from '@/components/announcements/AnnouncementBanner';
import { RoleShell } from '@/components/layout/RoleShell';
import { LiveCorrectionPanel } from '@/components/lcr/LiveCorrectionPanel';
import { ReassessmentPanel } from '@/components/lcr/ReassessmentPanel';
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
    if (!session?.accessToken || viewMode !== 'questions') return;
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
  }, [session?.accessToken, viewMode]);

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
              ? `Pantau hasil ujian mapel (${scopeLabel}), jalankan analisis butir, dan siapkan daftar/draf remedial.`
              : viewMode === 'questions'
                ? `Kelola butir soal untuk mata pelajaran (${scopeLabel}) lengkap dengan editor rumus dan pratinjau.`
                : `Kelola paket soal mata pelajaran (${scopeLabel}), impor butir soal dari Word/Excel, lalu aktifkan paket bila siap.`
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

        {activeTool !== 'bank' ? null : viewMode !== 'questions' ? (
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
        ) : loadingPkgs && packages.length === 0 ? (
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
            <HierarchicalPackageSelector
              packages={packages}
              activePaketId={activePaketId}
              packageLabel="Paket Soal Guru"
              onSelectPaket={(next) => setSearchParams({ paket: next }, { replace: true })}
            />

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
          </>
        )}
      </div>
    </RoleShell>
  );
};
