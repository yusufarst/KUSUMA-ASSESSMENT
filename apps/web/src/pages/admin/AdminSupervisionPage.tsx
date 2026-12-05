import React, { useEffect } from 'react';
import { AdminAuditLogsPanel } from '@/components/admin/AdminAuditLogsPanel';
import { AdminLiveMonitoringPanel } from '@/components/admin/AdminLiveMonitoringPanel';
import { AdminPrintDocumentsPanel } from '@/components/admin/AdminPrintDocumentsPanel';
import { RoleShell } from '@/components/layout/RoleShell';
import { PageHeaderWithContext } from '@/components/patterns/PageHeaderWithContext';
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
    title: 'Monitoring & Pelaksanaan Ujian',
    desc: 'Pantau peserta ujian lintas ruang secara langsung, terbitkan kode masuk ulang, serta reset atau hentikan sesi.',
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

        {section === 'monitoring' && <AdminLiveMonitoringPanel accessToken={session.accessToken} />}
        {section === 'documents' && <AdminPrintDocumentsPanel accessToken={session.accessToken} />}
        {section === 'audit' && <AdminAuditLogsPanel accessToken={session.accessToken} />}
      </div>
    </RoleShell>
  );
};
