import React, { useEffect, useState } from 'react';
import { KeyRound, ShieldCheck, Upload, UserCheck, Users } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { AdminAccountsPanel } from '@/components/admin/AdminAccountsPanel';
import { AdminActivationPanel } from '@/components/admin/AdminActivationPanel';
import { AdminMasterImportDialog } from '@/components/admin/AdminMasterImportDialog';
import { AdminStaffPanel } from '@/components/admin/AdminStaffPanel';
import { AdminStudentsPanel } from '@/components/admin/AdminStudentsPanel';
import { RoleShell } from '@/components/layout/RoleShell';
import { PageHeaderWithContext } from '@/components/patterns/PageHeaderWithContext';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { AccessibleTabs } from '@/components/ui/tabs';
import { useAuth } from '@/features/auth/AuthContext';
import { useI18n } from '@/i18n/I18nContext';

export type AdminUsersTab = 'students' | 'staff' | 'admins' | 'activation' | 'import';

interface AdminUsersAccessPageProps {
  defaultTab?: AdminUsersTab;
  singlePurpose?: boolean;
}

const SINGLE_PURPOSE_META: Record<
  AdminUsersTab,
  { breadcrumb: string; title: string; subtitle: string }
> = {
  students: {
    breadcrumb: 'Data Pengguna › Daftar Siswa',
    title: 'Daftar Akun Siswa',
    subtitle: 'Cari, tambah, perbarui kelas, reset PIN, atau atur status akun siswa.',
  },
  staff: {
    breadcrumb: 'Data Pengguna › Guru & Pengawas',
    title: 'Guru & Pengawas Ruang',
    subtitle: 'Kelola peran ganda Guru/Pengawas, mata pelajaran ampu, NIP, dan status staf.',
  },
  admins: {
    breadcrumb: 'Data Pengguna › Admin',
    title: 'Administrator Sekolah',
    subtitle: 'Tambah administrator baru dan atur status atau reset sandi akun admin lainnya.',
  },
  activation: {
    breadcrumb: 'Data Pengguna › Aktivasi & Reset',
    title: 'Aktivasi & Reset Sandi',
    subtitle: 'Pantau akun yang masih memakai PIN sementara atau memerlukan reset kredensial.',
  },
  import: {
    breadcrumb: 'Data Pengguna › Impor & Rekonsiliasi',
    title: 'Impor Master Excel & Rekonsiliasi Staf',
    subtitle: 'Impor siswa/staf dari Excel sekolah secara idempoten serta selesaikan antrean rekonsiliasi.',
  },
};

export const AdminUsersAccessPage: React.FC<AdminUsersAccessPageProps> = ({
  defaultTab = 'students',
  singlePurpose = false,
}) => {
  const { session } = useAuth();
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const initialParam = searchParams.get('tab') as AdminUsersTab | null;
  const resolvedInitial: AdminUsersTab = singlePurpose
    ? defaultTab
    : initialParam && ['students', 'staff', 'admins', 'activation', 'import'].includes(initialParam)
      ? initialParam
      : defaultTab;

  const [tab, setTab] = useState<AdminUsersTab>(resolvedInitial);
  const [importOpen, setImportOpen] = useState(false);

  useEffect(() => {
    setTab(resolvedInitial);
  }, [resolvedInitial]);

  const meta = SINGLE_PURPOSE_META[tab];

  useEffect(() => {
    document.title = `${singlePurpose ? meta.title : 'Pengguna & Hak Akses'} | ${t.appName}`;
  }, [meta.title, singlePurpose, t.appName]);

  if (!session || session.mode !== 'INSFORGE_LIVE' || session.role !== 'ADMIN' || !session.accessToken) {
    return null;
  }

  const handleTabChange = (next: string) => {
    const valid: AdminUsersTab = ['students', 'staff', 'admins', 'activation', 'import'].includes(next)
      ? (next as AdminUsersTab)
      : 'students';
    setTab(valid);
    setSearchParams({ tab: valid }, { replace: true });
  };

  return (
    <RoleShell>
      <div className="space-y-4">
        <PageHeaderWithContext
          breadcrumb={singlePurpose ? meta.breadcrumb : 'Beranda Admin › Pengguna & Hak Akses'}
          roleLabel={t.roleLabels.ADMIN}
          title={singlePurpose ? meta.title : 'Pengguna & Hak Akses'}
          whatCanIDoHere={
            singlePurpose
              ? meta.subtitle
              : 'Kelola siswa, staf Guru/Pengawas, administrator, aktivasi akun, serta impor Excel.'
          }
          secondaryActions={
            tab === 'import' ? (
              <Button type="button" variant="primary" size="sm" onClick={() => setImportOpen(true)}>
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Impor Data Master Excel</span>
              </Button>
            ) : undefined
          }
        />

        {!singlePurpose && (
          <AccessibleTabs
            ariaLabel="Subbagian Pengguna dan Hak Akses"
            activeTab={tab}
            onTabChange={handleTabChange}
            options={[
              { id: 'students', label: 'Siswa', icon: <Users className="h-3.5 w-3.5" aria-hidden="true" /> },
              { id: 'staff', label: 'Guru & Pengawas', icon: <UserCheck className="h-3.5 w-3.5" aria-hidden="true" /> },
              { id: 'admins', label: 'Admin', icon: <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" /> },
              { id: 'activation', label: 'Aktivasi & Reset', icon: <KeyRound className="h-3.5 w-3.5" aria-hidden="true" /> },
              { id: 'import', label: 'Impor & Rekonsiliasi', icon: <Upload className="h-3.5 w-3.5" aria-hidden="true" /> },
            ]}
          />
        )}

        {tab === 'students' && <AdminStudentsPanel accessToken={session.accessToken} />}
        {tab === 'staff' && <AdminStaffPanel accessToken={session.accessToken} />}
        {tab === 'admins' && (
          <AdminAccountsPanel accessToken={session.accessToken} currentUserId={session.userId} />
        )}
        {tab === 'activation' && (
          <AdminActivationPanel accessToken={session.accessToken} currentUserId={session.userId} />
        )}
        {tab === 'import' && (
          <div className="space-y-4">
            <Card className="p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-[var(--fg-primary)]">
                    Impor Data Master Sekolah (XLSX / CSV)
                  </h2>
                  <p className="mt-0.5 text-xs text-[var(--fg-secondary)]">
                    Impor siswa dan guru/pengawas dengan leading-zero NIS terjaga serta rekonsiliasi aman.
                  </p>
                </div>
                <Button type="button" variant="primary" size="sm" onClick={() => setImportOpen(true)}>
                  <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Buka Impor Excel</span>
                </Button>
              </div>
            </Card>
            <Card className="p-4 text-xs text-[var(--fg-secondary)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  Pengaturan peran Guru/Pengawas dan penugasan ruang tersedia di halaman terpisah agar tidak duplikatif.
                </span>
                <div className="flex flex-wrap gap-2">
                  <Link to="/admin/pengguna/guru-pengawas">
                    <Button type="button" variant="outline" size="xs">
                      <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Kelola Guru &amp; Pengawas</span>
                    </Button>
                  </Link>
                  <Link to="/admin/penugasan-pengawas">
                    <Button type="button" variant="outline" size="xs">
                      <span>Penugasan Pengawas</span>
                    </Button>
                  </Link>
                </div>
              </div>
            </Card>
            <AdminMasterImportDialog
              open={importOpen}
              onOpenChange={setImportOpen}
              accessToken={session.accessToken}
              onSuccessCommit={async () => {
                setImportOpen(false);
              }}
            />
          </div>
        )}
      </div>
    </RoleShell>
  );
};
