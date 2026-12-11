import React, { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, FileText } from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AdminPackagesPanel } from '@/components/admin/AdminPackagesPanel';
import { AdminQuestionBankPanel } from '@/components/admin/AdminQuestionBankPanel';
import { HierarchicalPackageSelector } from '@/components/admin/HierarchicalPackageSelector';
import { RoleShell } from '@/components/layout/RoleShell';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { PageHeaderWithContext } from '@/components/patterns/PageHeaderWithContext';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useAuth } from '@/features/auth/AuthContext';
import { useI18n } from '@/i18n/I18nContext';
import { listAdminPackages, type AdminQuestionPackageRecord } from '@/lib/adminApi';

interface AdminMaterialsPageProps {
  viewMode?: 'packages' | 'questions';
}

export const AdminMaterialsPage: React.FC<AdminMaterialsPageProps> = ({
  viewMode = 'packages',
}) => {
  const { session } = useAuth();
  const { t } = useI18n();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const paramPaket = searchParams.get('paket') || '';
  const selectedPeriod = searchParams.get('ujian');

  const [packages, setPackages] = useState<AdminQuestionPackageRecord[]>([]);
  const [loadedScope, setLoadedScope] = useState<string | null>();
  const [loadingPkgs, setLoadingPkgs] = useState(viewMode === 'questions');

  const loadPackageCatalog = useCallback(async () => {
    if (!session?.accessToken || viewMode !== 'questions') return;
    setLoadingPkgs(true);
    try {
      const list = await listAdminPackages(session.accessToken, { periodId: selectedPeriod ?? undefined });
      setPackages(list);
    } catch {
      setPackages([]);
    } finally {
      setLoadedScope(selectedPeriod);
      setLoadingPkgs(false);
    }
  }, [selectedPeriod, session?.accessToken, viewMode]);

  useEffect(() => {
    void loadPackageCatalog();
  }, [loadPackageCatalog]);

  const activePaketId =
    paramPaket ||
    (packages.length > 0 ? packages[0]!.paket_id : '');
  const checkingScope = selectedPeriod !== null && (loadingPkgs || loadedScope !== selectedPeriod);
  const outsideScope = selectedPeriod !== null && paramPaket && !packages.some((pkg) => pkg.paket_id === paramPaket);

  useEffect(() => {
    document.title = `${viewMode === 'questions' ? 'Bank Soal' : 'Paket Soal'} | ${t.appName}`;
  }, [viewMode, t.appName]);

  if (!session || session.mode !== 'INSFORGE_LIVE' || session.role !== 'ADMIN' || !session.accessToken) {
    return null;
  }

  return (
    <RoleShell>
      <div className="space-y-4">
        <PageHeaderWithContext
          breadcrumb={
            viewMode === 'questions'
              ? 'Akademik & Soal › Bank Soal'
              : 'Akademik & Soal › Paket Soal'
          }
          roleLabel={t.roleLabels.ADMIN}
          title={viewMode === 'questions' ? 'Bank Soal & Butir Soal' : 'Paket Soal Ujian'}
          whatCanIDoHere={
            viewMode === 'questions'
              ? 'Pilih paket soal lalu tambah, ubah, impor, atau lihat tampilan butir soal langsung dalam satu tempat.'
              : 'Kelola paket soal ujian, aktivasi paket, serta buka isi butir soal tiap paket dalam 1 klik.'
          }
          secondaryActions={
            viewMode === 'questions' ? (
              <Link to={selectedPeriod === null ? '/admin/paket-soal' : '/admin/ujian/' + encodeURIComponent(selectedPeriod) + '#persiapan-packages'}>
                <Button type="button" variant="outline" size="sm">
                  <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{selectedPeriod === null ? 'Semua Paket Soal' : 'Kembali ke Paket Ujian'}</span>
                </Button>
              </Link>
            ) : (
              <Link to="/admin/bank-soal">
                <Button type="button" variant="outline" size="sm">
                  <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Buka Bank Soal</span>
                </Button>
              </Link>
            )
          }
        />

        {viewMode === 'packages' ? (
          <AdminPackagesPanel
            accessToken={session.accessToken}
            onOpenQuestionBank={(paketId) =>
              navigate(`/admin/bank-soal?paket=${encodeURIComponent(paketId)}`)
            }
          />
        ) : checkingScope ? (
          <p role="status">Memeriksa paket ujian…</p>
        ) : outsideScope ? (
          <p role="alert">Paket yang diminta tidak tersedia pada ujian ini.</p>
        ) : loadingPkgs && packages.length === 0 && !paramPaket ? (
          <Card className="p-5 text-sm text-[var(--fg-secondary)]">
            Memuat daftar paket soal...
          </Card>
        ) : packages.length === 0 && !paramPaket ? (
          <GuidedEmptyState
            title="Belum ada paket soal tersedia"
            explanation="Buat paket soal terlebih dahulu di halaman Paket Soal sebelum mengisi butir soal."
            actionLabel="Buka Paket Soal"
              onAction={() => navigate(selectedPeriod === null ? '/admin/paket-soal' : '/admin/ujian/' + encodeURIComponent(selectedPeriod) + '#persiapan-packages')}
          />
        ) : (
          <div className="space-y-4">
            {loadingPkgs && packages.length === 0 ? <p role="status">Memuat daftar paket soal...</p> : <HierarchicalPackageSelector
              packages={packages}
              activePaketId={activePaketId}
              packageLabel="Paket Soal Aktif"
              onSelectPaket={(next) => setSearchParams(selectedPeriod === null ? { paket: next } : { paket: next, ujian: selectedPeriod }, { replace: true })}
            />}

            {activePaketId && (
              <AdminQuestionBankPanel
                accessToken={session.accessToken}
                paketId={activePaketId}
                onPackageMutated={() => void loadPackageCatalog()}
              />
            )}
          </div>
        )}
      </div>
    </RoleShell>
  );
};
