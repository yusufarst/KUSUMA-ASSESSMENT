import React, { useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { AdminLiveResultsPanel } from '@/components/admin/AdminLiveResultsPanel';
import { RoleShell } from '@/components/layout/RoleShell';
import { LiveCorrectionPanel } from '@/components/lcr/LiveCorrectionPanel';
import { ReassessmentPanel } from '@/components/lcr/ReassessmentPanel';
import { PageHeaderWithContext } from '@/components/patterns/PageHeaderWithContext';
import { AccessibleTabs } from '@/components/ui/tabs';
import { useAuth } from '@/features/auth/AuthContext';
import { useI18n } from '@/i18n/I18nContext';

const LazyTeacherResultsAndAnalysisPanel = React.lazy(
  () => import('@/components/teacher/TeacherResultsAndAnalysisPanel')
);

export type AdminResultsSection = 'results' | 'exports';

interface AdminResultsSettingsPageProps {
  section?: AdminResultsSection;
}

/** SL6 in-page tools on the results page (no new routes): `?alat=koreksi` / `?alat=penilaian` / `?alat=analisis`. */
type AdminResultsTool = 'hasil' | 'analisis' | 'koreksi' | 'penilaian';

function parseAdminResultsTool(raw: string | null): AdminResultsTool {
  if (raw === 'koreksi' || raw === 'penilaian' || raw === 'analisis') return raw;
  return 'hasil';
}

const ADMIN_ALL_SUBJECTS: readonly string[] = Object.freeze([]);

export const AdminResultsSettingsPage: React.FC<AdminResultsSettingsPageProps> = ({
  section = 'results',
}) => {
  const { session } = useAuth();
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const periodId = searchParams.get('ujian') ?? undefined;
  const invalidPeriod = periodId !== undefined && !/^[A-Z0-9._-]{3,64}$/.test(periodId);

  const isExport = section === 'exports';
  const title = isExport ? 'Ekspor Buku Kerja Excel (6-Sheet)' : 'Hasil & Analisis Nilai';
  const activeTool = isExport || periodId !== undefined ? 'hasil' : parseAdminResultsTool(searchParams.get('alat'));
  const selectTool = (tool: AdminResultsTool) => {
    const next = new URLSearchParams(searchParams);
    if (tool === 'hasil') next.delete('alat');
    else next.set('alat', tool);
    setSearchParams(next, { replace: true });
  };

  useEffect(() => {
    document.title = `${title} | ${t.appName}`;
  }, [title, t.appName]);

  if (!session || session.mode !== 'INSFORGE_LIVE' || session.role !== 'ADMIN' || !session.accessToken) {
    return null;
  }

  return (
    <RoleShell>
      <div className="space-y-4">
        <PageHeaderWithContext
          breadcrumb={isExport ? 'Hasil & Laporan › Ekspor Excel' : 'Hasil & Laporan › Nilai & Hasil'}
          roleLabel={t.roleLabels.ADMIN}
          title={title}
          whatCanIDoHere={
            isExport
              ? 'Khusus mengunduh buku kerja arsip Excel resmi 6 lembar per periode ujian untuk pelaporan tata usaha dan kurikulum.'
              : 'Pantau nilai langsung siswa, jalankan analisis butir & kandidat remedial, koreksi soal live, atau hitung ulang skor.'
          }
          secondaryActions={periodId && !invalidPeriod ? <Link className="text-sm underline" to={'/admin/ujian/' + encodeURIComponent(periodId)}>Ujian {periodId}</Link> : undefined}
        />
        {!isExport && periodId === undefined && (
          <AccessibleTabs<AdminResultsTool>
            ariaLabel="Alat hasil dan penilaian"
            activeTab={activeTool}
            onTabChange={selectTool}
            options={[
              { id: 'hasil', label: 'Nilai & Hasil' },
              { id: 'analisis', label: 'Analisis Butir & Remedial' },
              { id: 'koreksi', label: 'Koreksi Langsung' },
              { id: 'penilaian', label: 'Penilaian Ulang & Bonus' },
            ]}
          />
        )}
        {invalidPeriod && <p role="alert">Kode ujian tidak valid. Pilih kembali dari Daftar Ujian.</p>}
        {activeTool === 'hasil' && !invalidPeriod && <AdminLiveResultsPanel key={periodId ?? 'berjalan'}
          accessToken={session.accessToken} section={section} periodId={periodId} />}
        {activeTool === 'analisis' && !isExport && (
          <React.Suspense
            fallback={<p className="p-4 text-xs text-[var(--fg-muted)]">Memuat analisis butir &amp; remedial...</p>}
          >
            <LazyTeacherResultsAndAnalysisPanel accessToken={session.accessToken} role="ADMIN" />
          </React.Suspense>
        )}
        {activeTool === 'koreksi' && (
          <LiveCorrectionPanel
            accessToken={session.accessToken}
            role="ADMIN"
            assignedMapel={ADMIN_ALL_SUBJECTS}
            userId={session.userId}
          />
        )}
        {activeTool === 'penilaian' && (
          <ReassessmentPanel accessToken={session.accessToken} role="ADMIN" assignedMapel={ADMIN_ALL_SUBJECTS} />
        )}
      </div>
    </RoleShell>
  );
};
