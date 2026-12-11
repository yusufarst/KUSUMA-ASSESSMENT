import React, { useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { AdminAuditLogsPanel } from '@/components/admin/AdminAuditLogsPanel';
import { AdminLiveMonitoringPanel } from '@/components/admin/AdminLiveMonitoringPanel';
import { AdminPrintDocumentsPanel } from '@/components/admin/AdminPrintDocumentsPanel';
import { RoleShell } from '@/components/layout/RoleShell';
import { PageHeaderWithContext } from '@/components/patterns/PageHeaderWithContext';
import { DeviceMonitoringHelp } from '@/components/patterns/DeviceMonitoringHelp';
import { useAuth } from '@/features/auth/AuthContext';
import { useI18n } from '@/i18n/I18nContext';

export type AdminSupervisionSection = 'monitoring' | 'documents' | 'audit';

interface AdminSupervisionPageProps {
  section?: AdminSupervisionSection;
}

const SUPERVISION_META: Record<
  AdminSupervisionSection,
  { breadcrumb: string; title: string; desc: string }
> = {
  monitoring: {
    breadcrumb: 'Pelaksanaan › Monitoring Live',
    title: 'Pemantauan Ujian',
    desc: 'Pantau peserta lintas ruang dan tangani sesi yang memerlukan bantuan.',
  },
  documents: {
    breadcrumb: 'Pelaksanaan › Cetak Dokumen',
    title: 'Cetak Dokumen Resmi A4',
    desc: 'Unduh atau cetak kartu peserta ujian, daftar hadir ruang, dan berita acara resmi ukuran A4.',
  },
  audit: {
    breadcrumb: 'Hasil & Laporan › Log Audit',
    title: 'Riwayat Audit & Kontrol Sistem',
    desc: 'Tinjau catatan pelanggaran keamanan ujian, tindakan pengawas, dan perubahan operasional sekolah.',
  },
};

export const AdminSupervisionPage: React.FC<AdminSupervisionPageProps> = ({
  section = 'monitoring',
}) => {
  const { session } = useAuth();
  const { t } = useI18n();
  const [params] = useSearchParams();
  const periodId = params.get('ujian') ?? undefined;
  const validPeriod = periodId === undefined || /^[A-Z0-9._-]{3,64}$/.test(periodId);
  const meta = SUPERVISION_META[section];

  useEffect(() => {
    document.title = `${meta.title} | ${t.appName}`;
  }, [meta.title, t.appName]);

  if (!session || session.mode !== 'INSFORGE_LIVE' || session.role !== 'ADMIN' || !session.accessToken) {
    return null;
  }

  return (
    <RoleShell>
      <div className="space-y-4">
        <PageHeaderWithContext
          breadcrumb={meta.breadcrumb}
          roleLabel={t.roleLabels.ADMIN}
          title={meta.title}
          whatCanIDoHere={meta.desc}
        />

        {section !== 'audit' && periodId && validPeriod && (
          <Link className="text-sm underline" to={'/admin/ujian/' + encodeURIComponent(periodId)}>Ujian {periodId}</Link>
        )}
        {section !== 'audit' && !validPeriod && <p role="alert">Kode ujian tidak valid. Pilih kembali dari Daftar Ujian.</p>}
        {section === 'monitoring' && validPeriod && <>
          <AdminLiveMonitoringPanel key={periodId ?? ''} accessToken={session.accessToken} periodId={periodId} />
          <DeviceMonitoringHelp />
        </>}
        {section === 'documents' && validPeriod && <AdminPrintDocumentsPanel key={periodId ?? ''} accessToken={session.accessToken} periodId={periodId} />}
        {section === 'audit' && <AdminAuditLogsPanel accessToken={session.accessToken} />}
      </div>
    </RoleShell>
  );
};
