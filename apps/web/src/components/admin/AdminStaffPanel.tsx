import React, { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { confirmedStaffHandler, scopedFormHandler } from '@/lib/acx/acxClient';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  KeyRound,
  Pencil,
  Plus,
  Power,
  ShieldCheck,
  UserCheck,
} from 'lucide-react';
import {
  AdminBulkActionBar,
  AdminFeedbackBanner,
  CredentialStateBadge,
  LiveRefreshButton,
  OneTimeCredentialReceipt,
  TableActionGroup,
} from '@/components/admin/AdminSharedHelpers';
import { useTableSelectionState } from '@/lib/useTableSelectionState';
import { ConsequenceConfirmDialog } from '@/components/patterns/ConsequenceConfirmDialog';
import { ActionMenu } from '@/components/patterns/ActionMenu';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { ResponsiveToolbar } from '@/components/patterns/ResponsiveToolbar';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import {
  type AdminProctorRecord,
  type StaffReconciliationQueueItem,
  bulkUpdateAdminStaff,
  extractAdminErrorInfo,
  generateCompliantTemporaryPassword,
  listAdminProctors,
  listStaffReconciliationQueue,
  provisionAdminStaffAccount,
  resetAdminProctorCredential,
  resolveStaffReconciliationItem,
  setAdminProctorStatus,
  updateAdminProctorMetadata,
  updateAdminStaffCapabilities,
} from '@/lib/adminApi';

interface AdminStaffPanelProps {
  accessToken: string;
  onDataMutated?: () => void;
}

function parseMapelList(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[,;\n]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
    )
  );
}

export const AdminStaffPanel: React.FC<AdminStaffPanelProps> = ({ accessToken, onDataMutated }) => {
  const [staffList, setStaffList] = useState<AdminProctorRecord[]>([]);
  const [reconciliationRows, setReconciliationRows] = useState<StaffReconciliationQueueItem[]>([]);
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<'ALL' | 'GURU' | 'PENGAWAS' | 'DUAL'>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'AKTIF' | 'NONAKTIF'>('AKTIF');
  const [activationFilter, setActivationFilter] = useState<'ALL' | 'PENDING' | 'ACTIVE'>('ALL');
  const selection = useTableSelectionState(`${search}|${roleFilter}|${statusFilter}|${activationFilter}`);
  const [bulkStatusConfirm, setBulkStatusConfirm] = useState<'AKTIF' | 'NONAKTIF' | null>(null);
  const [bulkRoleOpen, setBulkRoleOpen] = useState(false);
  const [bulkIsTeacher, setBulkIsTeacher] = useState(true);
  const [bulkIsProctor, setBulkIsProctor] = useState(true);
  const [bulkMapelText, setBulkMapelText] = useState('');
  const bulkMapelFieldId = useId();
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);
  const [credentialReceipt, setCredentialReceipt] = useState<{
    entityLabel: string;
    username: string;
    tempPassword: string;
  } | null>(null);

  // Add / Edit modal
  const [staffModalOpen, setStaffModalOpen] = useState(false);
  const [staffModalMode, setStaffModalMode] = useState<'create' | 'edit'>('create');
  const [editingStaff, setEditingStaff] = useState<AdminProctorRecord | null>(null);
  const [fIdPengawas, setFIdPengawas] = useState('');
  const [fNama, setFNama] = useState('');
  const [fUsername, setFUsername] = useState('');
  const [fNip, setFNip] = useState('');
  const [fMapelText, setFMapelText] = useState('');
  const [fIsTeacher, setFIsTeacher] = useState(true);
  const [fIsProctor, setFIsProctor] = useState(false);
  const [fPassword, setFPassword] = useState('');

  const [resetTarget, setResetTarget] = useState<AdminProctorRecord | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [statusConfirm, setStatusConfirm] = useState<AdminProctorRecord | null>(null);

  const searchFieldId = useId();
  const roleFieldId = useId();
  const statusFieldId = useId();
  const activationFieldId = useId();
  const fIdField = useId();
  const fNamaField = useId();
  const fUserField = useId();
  const fNipField = useId();
  const fMapelField = useId();
  const fTeacherField = useId();
  const fProctorField = useId();
  const fPassField = useId();
  const resetPassFieldId = useId();

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [rows, queue] = await Promise.all([
        listAdminProctors(accessToken, {
          search,
          status: statusFilter,
          capability: roleFilter,
        }),
        listStaffReconciliationQueue(accessToken, 'PENDING').catch(() => [] as StaffReconciliationQueueItem[]),
      ]);
      setStaffList(rows);
      setReconciliationRows(queue);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setLoading(false);
    }
  }, [accessToken, search, statusFilter, roleFilter]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const filteredStaff = useMemo(() => {
    if (activationFilter === 'ALL') return staffList;
    return staffList.filter((s) =>
      activationFilter === 'ACTIVE'
        ? s.status === 'AKTIF' && s.credential_state === 'ACTIVE'
        : s.status === 'AKTIF' && s.credential_state !== 'ACTIVE'
    );
  }, [staffList, activationFilter]);

  const openCreateModal = () => {
    setStaffModalMode('create');
    setEditingStaff(null);
    setFIdPengawas(`GR-${String(staffList.length + 1).padStart(3, '0')}`);
    setFNama('');
    setFUsername('');
    setFNip('');
    setFMapelText('');
    setFIsTeacher(true);
    setFIsProctor(false);
    setFPassword(generateCompliantTemporaryPassword('GuruV4'));
    setStaffModalOpen(true);
  };

  const openEditModal = (row: AdminProctorRecord) => {
    setStaffModalMode('edit');
    setEditingStaff(row);
    setFIdPengawas(row.id_pengawas);
    setFNama(row.nama);
    setFUsername(row.username);
    setFNip(row.staff_nip ?? '');
    setFMapelText(row.assigned_mapel.join(', '));
    setFIsTeacher(row.is_teacher);
    setFIsProctor(row.is_proctor);
    setFPassword('');
    setStaffModalOpen(true);
  };

  const handleSaveStaff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const parsedMapel = parseMapelList(fMapelText);
      if (staffModalMode === 'create') {
        const res = await provisionAdminStaffAccount(accessToken, {
          id_pengawas: fIdPengawas,
          nama: fNama,
          username: fUsername,
          initial_password: fPassword,
          is_teacher: fIsTeacher,
          is_proctor: fIsProctor,
          assigned_mapel: parsedMapel,
          staff_nip: fNip || null,
          mark_pin_printed: true,
        });
        setFeedbackSuccess(
          `Akun terpadu "${fNama.trim()}" (${res.entity_id}) dibuat dengan peran ${res.role}.`
        );
        setCredentialReceipt({
          entityLabel: `${fNama.trim()} (${res.entity_id})`,
          username: res.username,
          tempPassword: fPassword,
        });
      } else if (editingStaff) {
        await updateAdminProctorMetadata(accessToken, editingStaff.id_pengawas, {
          nama: fNama,
          username: fUsername,
          staff_nip: fNip || null,
          assigned_mapel: parsedMapel,
        });
        await updateAdminStaffCapabilities(accessToken, {
          id_pengawas: editingStaff.id_pengawas,
          is_teacher: fIsTeacher,
          is_proctor: fIsProctor,
          assigned_mapel: parsedMapel,
          staff_nip: fNip || null,
        });
        setFeedbackSuccess(`Identitas & peran "${fNama.trim()}" berhasil diperbarui.`);
      }
      setStaffModalOpen(false);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleQuickCapabilityToggle = async (
    row: AdminProctorRecord,
    target: 'GURU' | 'PENGAWAS'
  ) => {
    if (submitting) return;
    const nextTeacher = target === 'GURU' ? !row.is_teacher : row.is_teacher;
    const nextProctor = target === 'PENGAWAS' ? !row.is_proctor : row.is_proctor;
    if (!nextTeacher && !nextProctor) {
      setFeedbackError({
        title: 'Minimal Satu Peran Wajib Aktif',
        hint: 'Jika ingin menonaktifkan akses masuk staf, gunakan aksi Nonaktifkan akun.',
      });
      return;
    }
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await updateAdminStaffCapabilities(accessToken, {
        id_pengawas: row.id_pengawas,
        is_teacher: nextTeacher,
        is_proctor: nextProctor,
      });
      setFeedbackSuccess(
        `Hak peran "${row.nama}" diperbarui: ${[
          nextTeacher ? 'Guru' : null,
          nextProctor ? 'Pengawas' : null,
        ]
          .filter(Boolean)
          .join(' + ')} (satu akun Auth).`
      );
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetCredential = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const staffRole = resetTarget.is_teacher ? 'GURU' : 'PENGAWAS';
      await resetAdminProctorCredential(
        accessToken,
        resetTarget.id_pengawas,
        resetPassword,
        true,
        staffRole
      );
      setCredentialReceipt({
        entityLabel: `${resetTarget.nama} (${resetTarget.id_pengawas})`,
        username: resetTarget.username,
        tempPassword: resetPassword,
      });
      setFeedbackSuccess(
        `Kata sandi sementara "${resetTarget.nama}" berhasil direset (wajib ganti saat login pertama).`
      );
      setResetTarget(null);
      setResetPassword('');
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleStatus = async (row: AdminProctorRecord) => {
    const nextStatus = row.status === 'AKTIF' ? 'NONAKTIF' : 'AKTIF';
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await setAdminProctorStatus(accessToken, row.id_pengawas, nextStatus);
      setFeedbackSuccess(`Status akun "${row.nama}" diubah menjadi ${nextStatus}.`);
      setStatusConfirm(null);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleResolveQueue = async (
    item: StaffReconciliationQueueItem,
    status: 'RESOLVED_NEW' | 'IGNORED'
  ) => {
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await resolveStaffReconciliationItem(accessToken, item.id, { status });
      setFeedbackSuccess(`Antrean identitas "${item.source_nama}" ditandai ${status}.`);
      await loadData();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleBulkStatus = async () => {
    if (!bulkStatusConfirm || selection.selectedKeys.size === 0 || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const res = await bulkUpdateAdminStaff(accessToken, {
        idPengawases: Array.from(selection.selectedKeys),
        status: bulkStatusConfirm,
      });
      setFeedbackSuccess(`Status ${res.updatedCount} Guru/Staf diperbarui ke ${bulkStatusConfirm}.`);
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

  const handleBulkRoleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selection.selectedKeys.size === 0 || (!bulkIsTeacher && !bulkIsProctor) || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const parsedMapel = bulkMapelText.trim() ? parseMapelList(bulkMapelText) : undefined;
      const res = await bulkUpdateAdminStaff(accessToken, {
        idPengawases: Array.from(selection.selectedKeys),
        is_teacher: bulkIsTeacher,
        is_proctor: bulkIsProctor,
        assigned_mapel: parsedMapel,
      });
      setFeedbackSuccess(`Hak peran untuk ${res.updatedCount} staf berhasil diperbarui.`);
      selection.clearSelection();
      setBulkRoleOpen(false);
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

      {reconciliationRows.length > 0 && (
        <Alert
          variant="warning"
          title={`Antrean Rekonsiliasi Identitas Staf (${reconciliationRows.length} perlu verifikasi)`}
        >
          <p className="mb-2 text-xs text-[var(--fg-secondary)]">
            Workbook lama/baru memiliki pergeseran nomor urut pengawas. Sistem tidak menautkan ulang akun Auth
            secara otomatis agar identitas guru/pengawas tetap aman.
          </p>
          <div className="space-y-2">
            {reconciliationRows.slice(0, 6).map((item) => (
              <div
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs"
              >
                <div>
                  <span className="font-semibold text-[var(--fg-primary)]">{item.source_nama}</span>{' '}
                  <span className="font-mono text-[11px] text-[var(--fg-muted)]">
                    ({item.source_id_pengawas} · @{item.source_username})
                  </span>
                  <p className="text-[11px] text-[var(--fg-secondary)]">{item.conflict_reason}</p>
                </div>
                <TableActionGroup>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={submitting}
                    onClick={confirmedStaffHandler({ kind: 'RESOLVE', action: 'Tandai antrean rekonsiliasi selesai', target: item.source_nama || item.source_id_pengawas }, () => handleResolveQueue(item, 'RESOLVED_NEW'))}
                  >
                    Tandai Selesai
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={submitting}
                    onClick={confirmedStaffHandler({ kind: 'RESOLVE', action: 'Abaikan antrean rekonsiliasi', target: item.source_nama || item.source_id_pengawas }, () => handleResolveQueue(item, 'IGNORED'))}
                  >
                    Abaikan
                  </Button>
                </TableActionGroup>
              </div>
            ))}
          </div>
        </Alert>
      )}

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <UserCheck className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Direktori Guru &amp; Staf ({filteredStaff.length})
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-[var(--fg-muted)]">
              Satu akun staf dapat memiliki peran Guru Mapel, Pengawas Ruang, atau keduanya.
            </p>
          </div>
          <LiveRefreshButton loading={loading} onClick={() => void loadData()} label="Muat Ulang" />
        </div>

        <ResponsiveToolbar
          ariaLabel="Alat pencarian dan pengelolaan guru dan staf"
          search={{
            id: searchFieldId,
            label: 'Cari Guru atau Staf',
            value: search,
            onChange: setSearch,
            placeholder: 'Cari nama, username, kode staf, atau NIP...',
          }}
          activeFilterCount={
            (roleFilter !== 'ALL' ? 1 : 0) +
            (statusFilter !== 'AKTIF' ? 1 : 0) +
            (activationFilter !== 'ALL' ? 1 : 0)
          }
          filters={
            <>
              <Select
                id={roleFieldId}
                aria-label="Filter peran"
                value={roleFilter}
                onChange={(e) =>
                  setRoleFilter(e.target.value as 'ALL' | 'GURU' | 'PENGAWAS' | 'DUAL')
                }
                className="w-full sm:w-auto"
              >
                <option value="ALL">Semua Peran</option>
                <option value="GURU">Guru Mapel</option>
                <option value="PENGAWAS">Pengawas Ruang</option>
                <option value="DUAL">Guru + Pengawas</option>
              </Select>
              <Select
                id={statusFieldId}
                aria-label="Status akun"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as 'ALL' | 'AKTIF' | 'NONAKTIF')}
                className="w-full sm:w-auto"
              >
                <option value="AKTIF">Status: Aktif</option>
                <option value="NONAKTIF">Status: Nonaktif (Arsip/Demo)</option>
                <option value="ALL">Semua Status</option>
              </Select>
              <Select
                id={activationFieldId}
                aria-label="Status aktivasi"
                value={activationFilter}
                onChange={(e) =>
                  setActivationFilter(e.target.value as 'ALL' | 'PENDING' | 'ACTIVE')
                }
                className="w-full sm:w-auto"
              >
                <option value="ALL">Semua Aktivasi</option>
                <option value="ACTIVE">Sudah Aktif</option>
                <option value="PENDING">Belum Aktivasi</option>
              </Select>
            </>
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
              <span>Tambah Staf</span>
            </Button>
          }
        />

        {filteredStaff.length === 0 ? (
          <div className="p-4">
            <GuidedEmptyState
              title="Belum ada Guru / Pengawas sesuai filter"
              explanation="Ubah kata kunci pencarian atau tambahkan akun Guru/Staf baru."
              actionLabel="Tambah Guru / Staf"
              onAction={openCreateModal}
            />
          </div>
        ) : (
          <>
            <AdminBulkActionBar
              selectedCount={selection.selectedKeys.size}
              pageSelectedCount={filteredStaff.filter((s) => selection.selectedKeys.has(s.id_pengawas)).length}
              pageTotalCount={filteredStaff.length}
              totalFilteredCount={filteredStaff.length}
              allFilteredMode={selection.allFilteredMode}
              onClearSelection={selection.clearSelection}
              itemLabel="staf"
            >
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={submitting}
                onClick={() => {
                  setBulkIsTeacher(true);
                  setBulkIsProctor(true);
                  setBulkMapelText('');
                  setBulkRoleOpen(true);
                }}
              >
                Atur Peran / Mapel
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
              caption="Daftar Guru dan Pengawas Sekolah"
              rows={filteredStaff}
              getRowKey={(r) => r.id_pengawas}
              selection={{
                selectedKeys: selection.selectedKeys,
                onToggleRow: selection.toggleRow,
                onToggleAllPage: selection.toggleAllPage,
                rowSelectionLabel: (r) => `Pilih staf ${r.nama}`,
              }}
              columns={[
              {
                key: 'identity',
                header: 'Guru / Staf',
                isRowHeader: true,
                render: (r) => (
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold text-[var(--fg-primary)]">{r.nama}</span>
                      {r.identity_status === 'NEEDS_REVIEW' && (
                        <Badge variant="warning">
                          <AlertTriangle className="mr-1 h-3 w-3" aria-hidden="true" />
                          Perlu Verifikasi
                        </Badge>
                      )}
                    </div>
                    <p className="font-mono text-[11px] text-[var(--fg-muted)]">
                      {r.id_pengawas} · @{r.username}
                      {r.staff_nip ? ` · NIP ${r.staff_nip}` : ''}
                    </p>
                  </div>
                ),
              },
              {
                key: 'capabilities',
                header: 'Hak Peran & Mapel',
                render: (r) => (
                  <div className="flex flex-wrap items-center gap-1">
                    {r.is_teacher && (
                      <Badge variant="brand">
                        <BookOpen className="mr-1 h-3 w-3" aria-hidden="true" />
                        GURU
                      </Badge>
                    )}
                    {r.is_proctor && (
                      <Badge variant="info">
                        <ShieldCheck className="mr-1 h-3 w-3" aria-hidden="true" />
                        PENGAWAS
                      </Badge>
                    )}
                    {r.assigned_mapel.slice(0, 3).map((m) => (
                      <Badge key={m} variant="neutral">
                        {m}
                      </Badge>
                    ))}
                    {r.assigned_mapel.length > 3 && (
                      <Badge variant="neutral">+{r.assigned_mapel.length - 3}</Badge>
                    )}
                  </div>
                ),
              },
              {
                key: 'status',
                header: 'Status & Aktivasi',
                render: (r) => (
                  <CredentialStateBadge
                    state={r.credential_state}
                    hasLinkedAuth={r.has_linked_auth}
                    accountStatus={r.status}
                  />
                ),
              },
              {
                key: 'actions',
                header: 'Aksi',
                headerClassName: 'text-right',
                cellClassName: 'text-right',
                render: (r) => (
                  <TableActionGroup>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={submitting}
                      onClick={() => openEditModal(r)}
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Ubah</span>
                    </Button>
                    <ActionMenu
                      size="xs"
                      triggerLabel={`Aksi lainnya untuk ${r.nama}`}
                      items={[
                        {
                          id: 'toggle-proctor',
                          label: r.is_proctor ? 'Cabut Peran Pengawas' : 'Tambahkan Peran Pengawas',
                          icon: <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />,
                          disabled: submitting,
                          onSelect: () => void confirmedStaffHandler({ kind: 'STATUS', action: r.is_proctor ? 'Cabut peran Pengawas' : 'Tambahkan peran Pengawas', target: r.nama, tone: r.is_proctor ? 'warning' : 'primary' }, () => handleQuickCapabilityToggle(r, 'PENGAWAS'))(),
                        },
                        {
                          id: 'reset-pin',
                          label: 'Reset Sandi Sementara',
                          icon: <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />,
                          disabled: submitting,
                          onSelect: () => {
                            setResetTarget(r);
                            setResetPassword(generateCompliantTemporaryPassword('StafV4'));
                          },
                        },
                        {
                          id: 'toggle-status',
                          label: r.status === 'AKTIF' ? 'Nonaktifkan Akun' : 'Aktifkan Akun',
                          icon: <Power className="h-3.5 w-3.5" aria-hidden="true" />,
                          tone: r.status === 'AKTIF' ? 'warning' : 'default',
                          disabled: submitting,
                          onSelect: () => setStatusConfirm(r),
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
      </Card>

      {/* Add / Edit Teacher / Staff Modal */}
      <NativeDialog
        open={staffModalOpen}
        onOpenChange={setStaffModalOpen}
        title={
          staffModalMode === 'create'
            ? 'Tambah Akun Guru / Staf Terpadu'
            : `Sunting Guru / Staf — ${editingStaff?.nama ?? ''}`
        }
        description="Satu akun login mendukung peran Guru Mata Pelajaran, Pengawas Ujian, atau keduanya."
      >
        <form onSubmit={confirmedStaffHandler({ kind: staffModalMode === 'create' ? 'CREATE' : 'EDIT', action: staffModalMode === 'create' ? 'Simpan akun staf baru' : 'Simpan perubahan akun staf', target: fNama.trim() || fIdPengawas }, handleSaveStaff)} className="space-y-3.5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={fIdField} requiredMark>
                Kode Staf
              </Label>
              <Input
                id={fIdField}
                required
                disabled={staffModalMode === 'edit'}
                placeholder="Misal: GR-001"
                value={fIdPengawas}
                onChange={(e) => setFIdPengawas(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={fNipField}>NIP / ID Pegawai (Opsional)</Label>
              <Input
                id={fNipField}
                placeholder="NIP atau NUPTK terverifikasi"
                value={fNip}
                onChange={(e) => setFNip(e.target.value)}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={fNamaField} requiredMark>
                Nama Lengkap &amp; Gelar
              </Label>
              <Input
                id={fNamaField}
                required
                placeholder="Nama lengkap guru/pengawas"
                value={fNama}
                onChange={(e) => setFNama(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={fUserField} requiredMark>
                Username Login
              </Label>
              <Input
                id={fUserField}
                required
                placeholder="Misal: budi.santoso"
                value={fUsername}
                onChange={(e) => setFUsername(e.target.value)}
              />
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor={fMapelField}>Mata Pelajaran Diampu (pisahkan koma)</Label>
            <Input
              id={fMapelField}
              placeholder="Contoh: MATEMATIKA, INFORMATIKA (atau * untuk semua)"
              value={fMapelText}
              onChange={(e) => setFMapelText(e.target.value)}
            />
          </div>

          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
            <p className="mb-2 text-xs font-semibold text-[var(--fg-primary)]">
              Hak Kemampuan pada Akun Ini:
            </p>
            <div className="flex flex-wrap gap-4">
              <label htmlFor={fTeacherField} className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
                <input
                  id={fTeacherField}
                  type="checkbox"
                  checked={fIsTeacher}
                  onChange={(e) => setFIsTeacher(e.target.checked)}
                />
                <span>Peran GURU (Kelola Paket &amp; Impor Soal DOCX)</span>
              </label>
              <label htmlFor={fProctorField} className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
                <input
                  id={fProctorField}
                  type="checkbox"
                  checked={fIsProctor}
                  onChange={(e) => setFIsProctor(e.target.checked)}
                />
                <span>Peran PENGAWAS (Awasi Ruang &amp; Sesi Ujian)</span>
              </label>
            </div>
          </div>

          {staffModalMode === 'create' && (
            <div className="space-y-1">
              <Label htmlFor={fPassField} requiredMark>
                Kata Sandi Sementara (Wajib Ganti Saat Login Pertama)
              </Label>
              <div className="flex gap-2">
                <Input
                  id={fPassField}
                  required
                  value={fPassword}
                  onChange={(e) => setFPassword(e.target.value)}
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setFPassword(generateCompliantTemporaryPassword('GuruV4'))}
                >
                  Acak
                </Button>
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setStaffModalOpen(false)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              {staffModalMode === 'create' ? 'Simpan Akun Staf' : 'Simpan Perubahan'}
            </Button>
          </div>
        </form>
      </NativeDialog>

      {/* Reset Credential Dialog */}
      <NativeDialog
        open={Boolean(resetTarget)}
        onOpenChange={(next) => !next && setResetTarget(null)}
        title={`Reset Sandi — ${resetTarget?.nama ?? ''}`}
        description="Pengguna wajib membuat sandi pribadi baru pada login berikutnya."
      >
        <form onSubmit={scopedFormHandler({ action: 'Terbitkan sandi sementara baru', target: resetTarget?.nama ?? 'Akun staf' }, handleResetCredential)} className="space-y-3.5">
          <div className="space-y-1">
            <Label htmlFor={resetPassFieldId} requiredMark>
              Kata Sandi Sementara Baru
            </Label>
            <div className="flex gap-2">
              <Input
                id={resetPassFieldId}
                required
                value={resetPassword}
                onChange={(e) => setResetPassword(e.target.value)}
              />
              <Button
                type="button"
                variant="outline"
                onClick={() => setResetPassword(generateCompliantTemporaryPassword('StafV4'))}
              >
                Acak
              </Button>
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setResetTarget(null)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              Terbitkan Sandi Baru
            </Button>
          </div>
        </form>
      </NativeDialog>

      {/* Status Confirmation */}
      <ConsequenceConfirmDialog
        open={Boolean(statusConfirm)}
        onOpenChange={(next) => !next && setStatusConfirm(null)}
        title={
          statusConfirm?.status === 'AKTIF'
            ? `Nonaktifkan ${statusConfirm?.nama ?? ''}?`
            : `Aktifkan kembali ${statusConfirm?.nama ?? ''}?`
        }
        summary="Perubahan status mengontrol izin masuk Guru & Pengawas tanpa menghapus riwayat soal atau sesi."
        consequences={[
          statusConfirm?.status === 'AKTIF'
            ? 'Staf tidak dapat login sebagai Guru maupun Pengawas sampai diaktifkan kembali.'
            : 'Staf dapat login kembali sesuai hak perannya.',
        ]}
        confirmLabel={statusConfirm?.status === 'AKTIF' ? 'Nonaktifkan Akun' : 'Aktifkan Akun'}
        riskTone={statusConfirm?.status === 'AKTIF' ? 'warning' : 'primary'}
        onConfirm={() => {
          if (statusConfirm) {
            return handleToggleStatus(statusConfirm);
          }
          return undefined;
        }}
      />

      <NativeDialog
        open={bulkRoleOpen}
        onOpenChange={setBulkRoleOpen}
        title={`Perbarui Hak Peran (${selection.selectedKeys.size} Staf)`}
        description="Kosongkan daftar mapel jika tidak ingin menimpa mapel sebelumnya."
      >
        <form onSubmit={confirmedStaffHandler({ kind: 'BULK', action: 'Ubah peran staf terpilih', target: `${selection.selectedKeys.size} akun staf` }, handleBulkRoleSave)} className="space-y-3">
          <div className="flex flex-wrap gap-4 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 text-xs">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={bulkIsTeacher}
                onChange={(e) => setBulkIsTeacher(e.target.checked)}
              />
              <span>GURU Mapel</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={bulkIsProctor}
                onChange={(e) => setBulkIsProctor(e.target.checked)}
              />
              <span>PENGAWAS Ruang</span>
            </label>
          </div>
          <div className="space-y-1">
            <Label htmlFor={bulkMapelFieldId}>Mata Pelajaran Diampu (Opsional, pisahkan koma)</Label>
            <Input
              id={bulkMapelFieldId}
              placeholder="Contoh: MATEMATIKA, FISIKA"
              value={bulkMapelText}
              onChange={(e) => setBulkMapelText(e.target.value)}
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setBulkRoleOpen(false)}>
              Batal
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={submitting}
              disabled={!bulkIsTeacher && !bulkIsProctor}
            >
              Simpan untuk {selection.selectedKeys.size} Staf
            </Button>
          </div>
        </form>
      </NativeDialog>

      <ConsequenceConfirmDialog
        open={Boolean(bulkStatusConfirm)}
        onOpenChange={(next) => !next && setBulkStatusConfirm(null)}
        title={
          bulkStatusConfirm === 'NONAKTIF'
            ? `Nonaktifkan ${selection.selectedKeys.size} Staf Terpilih?`
            : `Aktifkan ${selection.selectedKeys.size} Staf Terpilih?`
        }
        summary="Perubahan status mengontrol akses masuk tanpa mengubah kata sandi atau riwayat soal."
        consequences={[
          bulkStatusConfirm === 'NONAKTIF'
            ? 'Staf terpilih tidak dapat masuk sampai diaktifkan kembali.'
            : 'Staf terpilih dapat kembali masuk sesuai hak perannya.',
        ]}
        confirmLabel={bulkStatusConfirm === 'NONAKTIF' ? 'Nonaktifkan' : 'Aktifkan'}
        riskTone={bulkStatusConfirm === 'NONAKTIF' ? 'warning' : 'primary'}
        onConfirm={() => handleBulkStatus()}
      />
    </div>
  );
};
