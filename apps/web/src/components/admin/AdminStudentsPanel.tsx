import React, { useCallback, useEffect, useId, useState } from 'react';
import { AdminExamDevicesDialog } from '@/components/admin/AdminExamDevicesDialog';
import { confirmedStaffHandler, scopedFormHandler } from '@/lib/acx/acxClient';
import { Eye, FileSpreadsheet, KeyRound, Pencil, Plus, Power, UserCheck, Users } from 'lucide-react';
import { AdminMasterImportDialog } from '@/components/admin/AdminMasterImportDialog';
import {
  AdminBulkActionBar,
  AdminFeedbackBanner,
  AdminPaginationBar,
  CredentialStateBadge,
  LiveRefreshButton,
  OneTimeCredentialReceipt,
  TableActionGroup,
} from '@/components/admin/AdminSharedHelpers';
import { useTableSelectionState } from '@/lib/useTableSelectionState';
import { useSessionFilterState } from '@/hooks/useSessionFilterState';
import { ConsequenceConfirmDialog } from '@/components/patterns/ConsequenceConfirmDialog';
import { ActionMenu } from '@/components/patterns/ActionMenu';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { ResponsiveToolbar } from '@/components/patterns/ResponsiveToolbar';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import {
  bulkUpdateAdminStudents,
  extractAdminErrorInfo,
  fetchAdminStudentClasses,
  fetchAdminStudentParticipationSummary,
  generateCompliantTemporaryPassword,
  listAdminStudents,
  listFilteredAdminStudentIds,
  provisionAdminStudent,
  resetAdminStudentCredential,
  setAdminStudentStatus,
  updateAdminStudentMetadata,
  type AdminStudentRecord,
} from '@/lib/adminApi';

interface AdminStudentsPanelProps {
  accessToken: string;
  onDataMutated?: () => void;
}

export const AdminStudentsPanel: React.FC<AdminStudentsPanelProps> = ({
  accessToken,
  onDataMutated,
}) => {
  const [students, setStudents] = useState<AdminStudentRecord[]>([]);
  const [classes, setClasses] = useState<string[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [page, setPage] = useState(1);

  const [filters, updateFilters] = useSessionFilterState(
    'admin-students',
    {
      search: '',
      kelasFilter: 'ALL',
      statusFilter: 'ALL',
    },
    {
      statusFilter: (v) => v === 'ALL' || v === 'AKTIF' || v === 'NONAKTIF',
    }
  );
  const search = filters.search;
  const kelasFilter = filters.kelasFilter;
  const statusFilter = filters.statusFilter as 'ALL' | 'AKTIF' | 'NONAKTIF';
  const setSearch = useCallback((v: string) => updateFilters({ search: v }), [updateFilters]);
  const setKelasFilter = useCallback((v: string) => updateFilters({ kelasFilter: v }), [updateFilters]);
  const setStatusFilter = useCallback(
    (v: 'ALL' | 'AKTIF' | 'NONAKTIF') => updateFilters({ statusFilter: v }),
    [updateFilters]
  );
  const selection = useTableSelectionState(`${search}|${kelasFilter}|${statusFilter}`);
  const [selectingAllFiltered, setSelectingAllFiltered] = useState(false);
  const [bulkStatusConfirm, setBulkStatusConfirm] = useState<'AKTIF' | 'NONAKTIF' | null>(null);
  const [bulkKelasOpen, setBulkKelasOpen] = useState(false);
  const [bulkTargetKelas, setBulkTargetKelas] = useState('');
  const bulkKelasSelectId = useId();

  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);
  const [credentialReceipt, setCredentialReceipt] = useState<{
    entityLabel: string;
    username: string;
    tempPassword: string;
  } | null>(null);

  // Master import dialog
  const [importOpen, setImportOpen] = useState(false);

  // Create / Edit modal state
  const [formOpen, setFormOpen] = useState(false);
  const [formMode, setFormMode] = useState<'create' | 'edit'>('create');
  const [fIdSiswa, setFIdSiswa] = useState('');
  const [fNis, setFNis] = useState('');
  const [fNama, setFNama] = useState('');
  const [fKelas, setFKelas] = useState('');
  const [fUsername, setFUsername] = useState('');
  const [fTempPassword, setFTempPassword] = useState('');
  const [fMarkPinPrinted, setFMarkPinPrinted] = useState(true);

  // Reset PIN modal
  const [resetTarget, setResetTarget] = useState<AdminStudentRecord | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [resetPinPrinted, setResetPinPrinted] = useState(true);

  // Toggle status confirmation modal
  const [statusTarget, setStatusTarget] = useState<AdminStudentRecord | null>(null);

  // Participation summary modal
  const [historyTarget, setHistoryTarget] = useState<AdminStudentRecord | null>(null);
  const [deviceTarget, setDeviceTarget] = useState<AdminStudentRecord | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historySummary, setHistorySummary] = useState<{
    officialCount: number;
    practiceCount: number;
    attemptCount: number;
    sessionsSummary: string[];
  } | null>(null);

  const searchInputId = useId();
  const kelasFilterId = useId();
  const statusFilterId = useId();
  const fIdSiswaId = useId();
  const fNisId = useId();
  const fNamaId = useId();
  const fKelasId = useId();
  const fUserId = useId();
  const fPassId = useId();
  const fPinPrintedId = useId();
  const resetPassId = useId();
  const resetPinPrintedId = useId();

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [pageData, classList] = await Promise.all([
        listAdminStudents(accessToken, {
          search,
          kelas: kelasFilter,
          status: statusFilter,
          page,
          pageSize: 20,
        }),
        fetchAdminStudentClasses(accessToken),
      ]);
      setStudents(pageData.rows);
      setTotalCount(pageData.totalCount);
      setTotalPages(pageData.totalPages);
      setClasses(classList);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setLoading(false);
    }
  }, [accessToken, search, kelasFilter, statusFilter, page]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const openCreateModal = () => {
    setFormMode('create');
    setFIdSiswa('');
    setFNis('');
    setFNama('');
    setFKelas('');
    setFUsername('');
    setFTempPassword(generateCompliantTemporaryPassword('Siswa'));
    setFMarkPinPrinted(true);
    setFeedbackError(null);
    setFormOpen(true);
  };

  const openEditModal = (st: AdminStudentRecord) => {
    setFormMode('edit');
    setFIdSiswa(st.id_siswa);
    setFNis(st.nis ?? '');
    setFNama(st.nama);
    setFKelas(st.kelas);
    setFUsername(st.username);
    setFTempPassword('');
    setFeedbackError(null);
    setFormOpen(true);
  };

  const handleSaveStudent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      if (formMode === 'create') {
        const res = await provisionAdminStudent(accessToken, {
          id_siswa: fIdSiswa,
          nis: fNis,
          nama: fNama,
          kelas: fKelas,
          username: fUsername,
          initial_password: fTempPassword,
          mark_pin_printed: fMarkPinPrinted,
        });
        setCredentialReceipt({
          entityLabel: `${fNama.trim()} (${res.entity_id})`,
          username: res.username,
          tempPassword: fTempPassword,
        });
        setFeedbackSuccess(`Siswa "${fNama.trim()}" beserta akun masuknya berhasil ditambahkan.`);
      } else {
        await updateAdminStudentMetadata(accessToken, fIdSiswa, {
          nis: fNis,
          nama: fNama,
          kelas: fKelas,
          username: fUsername,
        });
        setFeedbackSuccess(`Data siswa "${fNama.trim()}" berhasil diperbarui.`);
      }
      setFormOpen(false);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmResetCredential = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await resetAdminStudentCredential(accessToken, resetTarget.id_siswa, resetPassword, resetPinPrinted);
      setCredentialReceipt({
        entityLabel: `${resetTarget.nama} (${resetTarget.id_siswa})`,
        username: resetTarget.username,
        tempPassword: resetPassword,
      });
      setFeedbackSuccess(`Kredensial "${resetTarget.nama}" berhasil direset dan diaktifkan ulang.`);
      setResetTarget(null);
      setResetPassword('');
      await loadData();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmStatusToggle = async () => {
    if (!statusTarget || submitting) return;
    const nextStatus = statusTarget.status === 'AKTIF' ? 'NONAKTIF' : 'AKTIF';
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await setAdminStudentStatus(accessToken, statusTarget.id_siswa, nextStatus);
      setFeedbackSuccess(
        `Status akun siswa "${statusTarget.nama}" diubah menjadi ${nextStatus}.`
      );
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenHistory = async (st: AdminStudentRecord) => {
    setHistoryTarget(st);
    setHistoryLoading(true);
    setHistorySummary(null);
    try {
      const summary = await fetchAdminStudentParticipationSummary(accessToken, st.id_siswa);
      setHistorySummary(summary);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
      setHistoryTarget(null);
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleSelectAllFiltered = async () => {
    setSelectingAllFiltered(true);
    try {
      const ids = await listFilteredAdminStudentIds(accessToken, {
        search,
        kelas: kelasFilter,
        status: statusFilter,
      });
      selection.selectAllFiltered(ids);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSelectingAllFiltered(false);
    }
  };

  const handleBulkStatus = async () => {
    if (!bulkStatusConfirm || selection.selectedKeys.size === 0 || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const res = await bulkUpdateAdminStudents(accessToken, {
        idSiswas: Array.from(selection.selectedKeys),
        status: bulkStatusConfirm,
      });
      setFeedbackSuccess(
        `Status ${res.updatedCount} siswa diubah menjadi ${bulkStatusConfirm}${
          res.skippedInProgressCount > 0
            ? ` (${res.skippedInProgressCount} dilewati karena sedang mengerjakan ujian)`
            : ''
        }. Kata sandi pengguna tidak tersentuh.`
      );
      selection.clearSelection();
      setBulkStatusConfirm(null);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleBulkKelasSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bulkTargetKelas.trim() || selection.selectedKeys.size === 0 || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const res = await bulkUpdateAdminStudents(accessToken, {
        idSiswas: Array.from(selection.selectedKeys),
        kelas: bulkTargetKelas.trim(),
      });
      setFeedbackSuccess(
        `Kelas ${res.updatedCount} siswa diperbarui menjadi "${bulkTargetKelas.trim()}" tanpa mengubah kredensial login.`
      );
      selection.clearSelection();
      setBulkKelasOpen(false);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-4">
      <AdminFeedbackBanner
        successMessage={feedbackSuccess}
        errorInfo={feedbackError}
        onDismiss={() => {
          setFeedbackSuccess(null);
          setFeedbackError(null);
        }}
      />

      {credentialReceipt && (
        <OneTimeCredentialReceipt
          entityLabel={credentialReceipt.entityLabel}
          username={credentialReceipt.username}
          tempPassword={credentialReceipt.tempPassword}
          onClose={() => setCredentialReceipt(null)}
        />
      )}

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Users className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Daftar Siswa ({totalCount})
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-[var(--fg-muted)]">
              Kelola data siswa, username NIS, status aktif, dan reset PIN.
            </p>
          </div>
          <LiveRefreshButton loading={loading} onClick={() => void loadData()} label="Muat Ulang" />
        </div>

        <ResponsiveToolbar
          ariaLabel="Alat pencarian dan pengelolaan siswa"
          search={{
            id: searchInputId,
            label: 'Cari siswa',
            value: search,
            onChange: (val) => {
              setSearch(val);
              setPage(1);
            },
            placeholder: 'Cari nama, NIS, atau username...',
          }}
          activeFilterCount={(kelasFilter !== 'ALL' ? 1 : 0) + (statusFilter !== 'ALL' ? 1 : 0)}
          filters={
            <>
              <Select
                id={kelasFilterId}
                aria-label="Filter kelas"
                value={kelasFilter}
                onChange={(e) => {
                  setKelasFilter(e.target.value);
                  setPage(1);
                }}
                className="w-full sm:w-auto sm:min-w-[140px]"
              >
                <option value="ALL">Semua Kelas ({classes.length})</option>
                {classes.map((cls) => (
                  <option key={cls} value={cls}>
                    {cls}
                  </option>
                ))}
              </Select>
              <Select
                id={statusFilterId}
                aria-label="Status siswa"
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value as 'ALL' | 'AKTIF' | 'NONAKTIF');
                  setPage(1);
                }}
                className="w-full sm:w-auto sm:min-w-[125px]"
              >
                <option value="ALL">Semua Status</option>
                <option value="AKTIF">AKTIF</option>
                <option value="NONAKTIF">NONAKTIF</option>
              </Select>
            </>
          }
          secondaryActions={
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setImportOpen(true)}
              className="whitespace-nowrap shrink-0"
            >
              <FileSpreadsheet className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Impor Excel</span>
            </Button>
          }
          primaryAction={
            <Button
              type="button"
              size="sm"
              variant="primary"
              onClick={openCreateModal}
              className="whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Tambah Siswa</span>
            </Button>
          }
        />

        {students.length === 0 && !loading ? (
          <div className="p-5">
            <GuidedEmptyState
              title="Belum ada data siswa yang cocok"
              explanation="Ubah kata kunci pencarian/filter, atau tambahkan siswa baru beserta kredensial masuknya."
              actionLabel="Tambah Siswa Pertama"
              onAction={openCreateModal}
            />
          </div>
        ) : (
          <>
            <AdminBulkActionBar
              selectedCount={selection.selectedKeys.size}
              pageSelectedCount={students.filter((s) => selection.selectedKeys.has(s.id_siswa)).length}
              pageTotalCount={students.length}
              totalFilteredCount={totalCount}
              allFilteredMode={selection.allFilteredMode}
              selectingAllFiltered={selectingAllFiltered}
              onSelectAllFiltered={() => void handleSelectAllFiltered()}
              onClearSelection={selection.clearSelection}
              itemLabel="siswa"
            >
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={submitting}
                onClick={() => {
                  setBulkTargetKelas(classes[0] ?? 'X/A');
                  setBulkKelasOpen(true);
                }}
              >
                Pindah Kelas
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={submitting}
                onClick={() => setBulkStatusConfirm('AKTIF')}
              >
                Aktifkan
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={submitting}
                onClick={() => setBulkStatusConfirm('NONAKTIF')}
              >
                Nonaktifkan
              </Button>
            </AdminBulkActionBar>
            <ResponsiveDataTable
              caption="Daftar akun siswa terdaftar"
              rows={students}
              getRowKey={(s) => s.id_siswa}
              rowNumberOffset={(page - 1) * 20}
              selection={{
                selectedKeys: selection.selectedKeys,
                onToggleRow: selection.toggleRow,
                onToggleAllPage: selection.toggleAllPage,
                rowSelectionLabel: (s) => `Pilih siswa ${s.nama}`,
              }}
              columns={[
              {
                key: 'nama',
                header: 'Siswa',
                isRowHeader: true,
                render: (s) => (
                  <div>
                    <p className="font-semibold text-[var(--fg-primary)]">{s.nama}</p>
                    <p className="font-mono text-[11px] text-[var(--fg-muted)]">
                      {s.id_siswa} {s.nis ? `· NIS ${s.nis}` : ''}
                    </p>
                  </div>
                ),
              },
              {
                key: 'kelas',
                header: 'Kelas',
                render: (s) => <span className="font-medium text-[var(--fg-primary)]">{s.kelas}</span>,
              },
              {
                key: 'username',
                header: 'Username',
                render: (s) => <span className="font-mono text-xs">{s.username}</span>,
              },
              {
                key: 'auth_state',
                header: 'Status Akun & Masuk',
                render: (s) => (
                  <CredentialStateBadge
                    state={s.credential_state}
                    hasLinkedAuth={s.has_linked_auth}
                    accountStatus={s.status}
                  />
                ),
              },
              {
                key: 'actions',
                header: 'Aksi',
                headerClassName: 'text-right',
                cellClassName: 'text-right',
                render: (s) => (
                  <TableActionGroup>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      aria-label={`Ubah data ${s.nama}`}
                      onClick={() => openEditModal(s)}
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Ubah</span>
                    </Button>
                    <ActionMenu
                      size="xs"
                      triggerLabel={`Aksi lainnya untuk ${s.nama}`}
                      items={[
                        {
                          id: 'history',
                          label: 'Lihat Partisipasi',
                          icon: <Eye className="h-3.5 w-3.5" aria-hidden="true" />,
                          onSelect: () => void handleOpenHistory(s),
                        },
                        {
                          id: 'reset-pin',
                          label: 'Reset PIN Sementara',
                          icon: <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />,
                          onSelect: () => {
                            setResetTarget(s);
                            setResetPassword(generateCompliantTemporaryPassword('Pin'));
                            setResetPinPrinted(true);
                          },
                        },
                        {
                          id: 'toggle-status',
                          label: s.status === 'AKTIF' ? 'Nonaktifkan Akun' : 'Aktifkan Akun',
                          icon:
                            s.status === 'AKTIF' ? (
                              <Power className="h-3.5 w-3.5" aria-hidden="true" />
                            ) : (
                              <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
                            ),
                          tone: s.status === 'AKTIF' ? 'warning' : 'default',
                          disabled: submitting,
                          onSelect: () => setStatusTarget(s),
                        },
                      ]}
                    />
                  </TableActionGroup>
                ),
              },
            ]}
          />
          </>
        )}

        <AdminPaginationBar
          page={page}
          totalPages={totalPages}
          totalCount={totalCount}
          itemLabel="siswa"
          loading={loading}
          onPageChange={setPage}
        />
      </Card>

      {/* Create / Edit Student Modal */}
      <NativeDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        title={formMode === 'create' ? 'Tambah Siswa & Akun Masuk Baru' : `Ubah Identitas Siswa — ${fNama}`}
        description={
          formMode === 'create'
            ? 'Membuat profil siswa sekaligus kredensial login terenkripsi melalui gerbang autentikasi sekolah.'
            : 'Perbarui NIS, nama lengkap, kelas, atau username tanpa memutus riwayat ujian siswa.'
        }
      >
        <form onSubmit={confirmedStaffHandler({ kind: formMode === 'create' ? 'CREATE' : 'EDIT', action: formMode === 'create' ? 'Simpan siswa dan akun masuk baru' : 'Simpan perubahan identitas siswa', target: fNama.trim() || fIdSiswa }, handleSaveStudent)} className="space-y-3.5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={fIdSiswaId} requiredMark>
                ID Siswa (Unik)
              </Label>
              <Input
                id={fIdSiswaId}
                required
                disabled={formMode === 'edit'}
                placeholder="Contoh: SIS-2026-001"
                value={fIdSiswa}
                onChange={(e) => setFIdSiswa(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={fNisId}>NIS (Angka 0 di depan dijaga)</Label>
              <Input
                id={fNisId}
                placeholder="Contoh: 009301"
                value={fNis}
                onChange={(e) => setFNis(e.target.value)}
              />
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor={fNamaId} requiredMark>
              Nama Lengkap Siswa
            </Label>
            <Input
              id={fNamaId}
              required
              placeholder="Nama lengkap sesuai daftar sekolah"
              value={fNama}
              onChange={(e) => setFNama(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={fKelasId} requiredMark>
                Kelas
              </Label>
              <Input
                id={fKelasId}
                required
                placeholder="Contoh: XII/IPA-1"
                value={fKelas}
                onChange={(e) => setFKelas(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={fUserId} requiredMark>
                Nama Pengguna (Username)
              </Label>
              <Input
                id={fUserId}
                required
                placeholder="Contoh: s.009301"
                value={fUsername}
                onChange={(e) => setFUsername(e.target.value)}
              />
            </div>
          </div>

          {formMode === 'create' && (
            <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor={fPassId} requiredMark>
                  Kata Sandi / PIN Awal Sementara
                </Label>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setFTempPassword(generateCompliantTemporaryPassword('Siswa'))}
                >
                  Buat PIN Otomatis
                </Button>
              </div>
              <Input
                id={fPassId}
                required
                placeholder="Min. 8 karakter dengan angka"
                value={fTempPassword}
                onChange={(e) => setFTempPassword(e.target.value)}
              />
              <label htmlFor={fPinPrintedId} className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
                <input
                  id={fPinPrintedId}
                  type="checkbox"
                  checked={fMarkPinPrinted}
                  onChange={(e) => setFMarkPinPrinted(e.target.checked)}
                />
                <span>Tandai siap cetak kartu peserta (`PIN_PRINTED`); siswa wajib ganti sandi saat masuk pertama.</span>
              </label>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setFormOpen(false)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              {formMode === 'create' ? 'Daftarkan Siswa' : 'Simpan Perubahan'}
            </Button>
          </div>
        </form>
      </NativeDialog>

      {/* Reset Credential Modal */}
      <NativeDialog
        open={Boolean(resetTarget)}
        onOpenChange={(open) => !open && setResetTarget(null)}
        title={`Reset Kata Sandi / PIN — ${resetTarget?.nama ?? ''}`}
        description="Membuat kredensial sementara baru yang aman; siswa wajib mengganti sandi saat login berikutnya."
      >
        <form onSubmit={scopedFormHandler({ action: 'Reset kata sandi / PIN siswa', target: resetTarget?.nama ?? 'Siswa' }, handleConfirmResetCredential)} className="space-y-3.5">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor={resetPassId} requiredMark>
                PIN / Kata Sandi Sementara Baru
              </Label>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setResetPassword(generateCompliantTemporaryPassword('Pin'))}
              >
                Acak Baru
              </Button>
            </div>
            <Input
              id={resetPassId}
              required
              value={resetPassword}
              onChange={(e) => setResetPassword(e.target.value)}
            />
          </div>
          <label htmlFor={resetPinPrintedId} className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
            <input
              id={resetPinPrintedId}
              type="checkbox"
              checked={resetPinPrinted}
              onChange={(e) => setResetPinPrinted(e.target.checked)}
            />
            <span>Catat status `PIN_PRINTED` dan buka kunci akun jika sebelumnya terkunci.</span>
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setResetTarget(null)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              Konfirmasi Reset Sandi
            </Button>
          </div>
        </form>
      </NativeDialog>

      {/* Deactivate / Reactivate Student Consequence Dialog */}
      <ConsequenceConfirmDialog
        open={Boolean(statusTarget)}
        onOpenChange={(open) => !open && setStatusTarget(null)}
        title={
          statusTarget?.status === 'AKTIF'
            ? `Nonaktifkan Siswa ${statusTarget.nama}?`
            : `Aktifkan Kembali Siswa ${statusTarget?.nama ?? ''}?`
        }
        summary={
          statusTarget?.status === 'AKTIF'
            ? 'Menonaktifkan siswa langsung mencabut izin masuk tanpa menghapus data nilai dan log ujian.'
            : 'Siswa dapat kembali masuk portal dengan kredensial yang sudah terdaftar.'
        }
        consequences={
          statusTarget?.status === 'AKTIF'
            ? [
                'Siswa tidak akan bisa masuk ke Ujian Resmi maupun Latihan Mandiri sampai diaktifkan kembali.',
                'Seluruh hasil ujian, jawaban, dan log pelanggaran historis tetap tersimpan aman.',
              ]
            : [
                'Akun siswa kembali berstatus AKTIF dan dapat masuk sesuai jadwal sesi.',
              ]
        }
        confirmLabel={statusTarget?.status === 'AKTIF' ? 'Ya, Nonaktifkan' : 'Ya, Aktifkan'}
        riskTone={statusTarget?.status === 'AKTIF' ? 'warning' : 'primary'}
        onConfirm={() => handleConfirmStatusToggle()}
      />

      {deviceTarget?.auth_user_id && <AdminExamDevicesDialog key={deviceTarget.auth_user_id} accessToken={accessToken}
        targetUserId={deviceTarget.auth_user_id} targetName={deviceTarget.nama} onClose={() => setDeviceTarget(null)} />}

      {/* Participation Summary Dialog */}
      <NativeDialog
        open={Boolean(historyTarget)}
        onOpenChange={(open) => !open && setHistoryTarget(null)}
        title={`Keterkaitan Ujian — ${historyTarget?.nama ?? ''}`}
        description={`ID ${historyTarget?.id_siswa ?? ''} · Kelas ${historyTarget?.kelas ?? ''}`}
      >
        <div className="space-y-3 text-sm">
          {historyTarget?.auth_user_id && <Button type="button" variant="outline" onClick={() => {
            setDeviceTarget(historyTarget);
            setHistoryTarget(null);
          }}>Sesi &amp; Perangkat</Button>}
          {historyLoading ? (
            <p className="text-xs text-[var(--fg-muted)]">Memuat ringkasan partisipasi...</p>
          ) : historySummary ? (
            <>
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5">
                  <p className="text-lg font-bold tabular-nums">{historySummary.officialCount}</p>
                  <p className="text-[11px] text-[var(--fg-muted)]">Sesi Ujian Resmi</p>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5">
                  <p className="text-lg font-bold tabular-nums">{historySummary.practiceCount}</p>
                  <p className="text-[11px] text-[var(--fg-muted)]">Paket Latihan</p>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5">
                  <p className="text-lg font-bold tabular-nums">{historySummary.attemptCount}</p>
                  <p className="text-[11px] text-[var(--fg-muted)]">Riwayat Percobaan</p>
                </div>
              </div>
              {historySummary.sessionsSummary.length > 0 && (
                <ul className="space-y-1 rounded-lg border border-[var(--border-subtle)] p-3 text-xs">
                  {historySummary.sessionsSummary.map((line) => (
                    <li key={line} className="font-mono text-[var(--fg-secondary)]">
                      {line}
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : null}
          <div className="flex justify-end pt-2">
            <Button type="button" variant="outline" onClick={() => setHistoryTarget(null)}>
              Tutup
            </Button>
          </div>
        </div>
      </NativeDialog>

      <AdminMasterImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        accessToken={accessToken}
        defaultEntity="SISWA"
        onSuccessCommit={async () => {
          await loadData();
          onDataMutated?.();
        }}
      />

      <NativeDialog
        open={bulkKelasOpen}
        onOpenChange={setBulkKelasOpen}
        title={`Perbarui Kelas Massal (${selection.selectedKeys.size} Siswa)`}
        description="Perubahan hanya memperbarui metadata kelas rombel tanpa mereset kata sandi pengguna."
      >
        <form onSubmit={confirmedStaffHandler({ kind: 'BULK', action: 'Pindahkan kelas siswa terpilih', target: `${selection.selectedKeys.size} siswa` }, handleBulkKelasSave)} className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor={bulkKelasSelectId} requiredMark>
              Kelas Tujuan
            </Label>
            <Input
              id={bulkKelasSelectId}
              required
              placeholder="Misal: XI/A"
              value={bulkTargetKelas}
              onChange={(e) => setBulkTargetKelas(e.target.value)}
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setBulkKelasOpen(false)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              Terapkan ke {selection.selectedKeys.size} Siswa
            </Button>
          </div>
        </form>
      </NativeDialog>

      <ConsequenceConfirmDialog
        open={Boolean(bulkStatusConfirm)}
        onOpenChange={(open) => !open && setBulkStatusConfirm(null)}
        title={
          bulkStatusConfirm === 'NONAKTIF'
            ? `Nonaktifkan ${selection.selectedKeys.size} Siswa Terpilih?`
            : `Aktifkan ${selection.selectedKeys.size} Siswa Terpilih?`
        }
        summary="Mengubah status akun siswa terpilih secara massal tanpa memengaruhi kata sandi atau riwayat ujian."
        consequences={[
          bulkStatusConfirm === 'NONAKTIF'
            ? 'Siswa yang sedang berstatus IN_PROGRESS dilewati otomatis agar ujian tetap berjalan aman.'
            : 'Seluruh siswa terpilih diaktifkan kembali.',
        ]}
        confirmLabel={bulkStatusConfirm === 'NONAKTIF' ? 'Ya, Nonaktifkan' : 'Ya, Aktifkan'}
        riskTone={bulkStatusConfirm === 'NONAKTIF' ? 'warning' : 'primary'}
        onConfirm={() => handleBulkStatus()}
      />
    </div>
  );
};
