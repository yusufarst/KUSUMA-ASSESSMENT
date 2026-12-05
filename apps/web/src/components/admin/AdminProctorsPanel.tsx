import React, { useCallback, useEffect, useId, useState } from 'react';
import { confirmedStaffHandler, scopedFormHandler } from '@/lib/acx/acxClient';
import { Link, useSearchParams } from 'react-router-dom';
import { KeyRound, Pencil, Plus, Power, RotateCcw, ShieldCheck, Trash2, UserCheck, Users } from 'lucide-react';
import {
  AdminBulkActionBar,
  AdminFeedbackBanner,
  CredentialStateBadge,
  DismissibleNotice,
  LiveRefreshButton,
  OneTimeCredentialReceipt,
  TableActionGroup,
} from '@/components/admin/AdminSharedHelpers';
import { useTableSelectionState } from '@/lib/useTableSelectionState';
import { ActionMenu } from '@/components/patterns/ActionMenu';
import { ConsequenceConfirmDialog } from '@/components/patterns/ConsequenceConfirmDialog';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import {
  assignAdminPhysicalRoomProctor,
  bulkDeleteOfficialProctorAssignments,
  bulkToggleOfficialProctorAssignmentsStatus,
  createOfficialProctorAssignment,
  createPracticeProctorAssignment,
  deleteOfficialProctorAssignment,
  deletePracticeProctorAssignment,
  extractAdminErrorInfo,
  fetchAdminStudentClasses,
  generateCompliantTemporaryPassword,
  listAdminPackages,
  listAdminPhysicalRooms,
  listAdminProctorAssignments,
  listAdminProctors,
  listAdminRooms,
  listAdminSessions,
  provisionAdminProctor,
  resetAdminProctorCredential,
  setAdminProctorStatus,
  toggleOfficialProctorAssignmentStatus,
  togglePracticeProctorAssignmentStatus,
  updateAdminProctorMetadata,
  type AdminExamSessionRecord,
  type AdminOfficialProctorAssignmentRecord,
  type AdminPhysicalRoomRecord,
  type AdminPracticeProctorAssignmentRecord,
  type AdminProctorRecord,
  type AdminQuestionPackageRecord,
  type AdminRoomRecord,
} from '@/lib/adminApi';
import { formatCanonicalRoomOptionLabel } from '@/lib/canonicalSort';

interface AdminProctorsPanelProps {
  accessToken: string;
  mode?: 'full' | 'assignments';
  onDataMutated?: () => void;
}

export const AdminProctorsPanel: React.FC<AdminProctorsPanelProps> = ({
  accessToken,
  mode = 'full',
  onDataMutated,
}) => {
  const [searchParams] = useSearchParams();
  const [proctors, setProctors] = useState<AdminProctorRecord[]>([]);
  const [officialAssignments, setOfficialAssignments] = useState<AdminOfficialProctorAssignmentRecord[]>([]);
  const [practiceAssignments, setPracticeAssignments] = useState<AdminPracticeProctorAssignmentRecord[]>([]);
  const [sessions, setSessions] = useState<AdminExamSessionRecord[]>([]);
  const [physicalRooms, setPhysicalRooms] = useState<AdminPhysicalRoomRecord[]>([]);
  const [rooms, setRooms] = useState<AdminRoomRecord[]>([]);
  const [packages, setPackages] = useState<AdminQuestionPackageRecord[]>([]);
  const [classes, setClasses] = useState<string[]>([]);

  const [filterAssignSesiId, setFilterAssignSesiId] = useState(
    () => searchParams.get('sesi_id') || 'ALL'
  );
  const [filterAssignPhysicalRoomId, setFilterAssignPhysicalRoomId] = useState(
    () => searchParams.get('physical_room_id') || 'ALL'
  );
  const [filterAssignRuangId, setFilterAssignRuangId] = useState(
    () => searchParams.get('ruang_id') || 'ALL'
  );

  useEffect(() => {
    const qSesi = searchParams.get('sesi_id');
    const qPhys = searchParams.get('physical_room_id');
    const qRuang = searchParams.get('ruang_id');
    if (qSesi !== null || qPhys !== null || qRuang !== null) {
      setFilterAssignSesiId(qSesi || 'ALL');
      setFilterAssignPhysicalRoomId(qPhys || 'ALL');
      setFilterAssignRuangId(qRuang || 'ALL');
    }
  }, [searchParams]);
  const assignSelection = useTableSelectionState(
    `${filterAssignSesiId}|${filterAssignPhysicalRoomId}|${filterAssignRuangId}`
  );
  const [bulkAssignDeleteOpen, setBulkAssignDeleteOpen] = useState(false);

  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);
  const [credentialReceipt, setCredentialReceipt] = useState<{
    entityLabel: string;
    username: string;
    tempPassword: string;
  } | null>(null);

  // Proctor Create / Edit dialog
  const [formOpen, setFormOpen] = useState(false);
  const [formMode, setFormMode] = useState<'create' | 'edit'>('create');
  const [fIdPengawas, setFIdPengawas] = useState('');
  const [fNama, setFNama] = useState('');
  const [fUsername, setFUsername] = useState('');
  const [fTempPassword, setFTempPassword] = useState('');
  const [fPinPrinted, setFPinPrinted] = useState(true);

  const [resetTarget, setResetTarget] = useState<AdminProctorRecord | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [statusTarget, setStatusTarget] = useState<AdminProctorRecord | null>(null);

  // Quick Official Proctor Assignment form
  const [offSesiId, setOffSesiId] = useState('');
  const [offRuangId, setOffRuangId] = useState('');
  const [offProctorId, setOffProctorId] = useState('');

  // Quick Practice Proctor Assignment form
  const [praProctorId, setPraProctorId] = useState('');
  const [praPaketId, setPraPaketId] = useState('');
  const [praKelas, setPraKelas] = useState('SEMUA');

  const searchId = useId();
  const idPengawasField = useId();
  const namaField = useId();
  const userField = useId();
  const passField = useId();
  const pinPrintedField = useId();
  const resetPassField = useId();
  const offSesiField = useId();
  const offRuangField = useId();
  const offProcField = useId();
  const praProcField = useId();
  const praPaketField = useId();
  const praKelasField = useId();

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [procRows, assignRes, sessRows, physRoomRows, roomRows, pkgRows, classList] =
        await Promise.all([
          listAdminProctors(accessToken, { search }),
          listAdminProctorAssignments(accessToken),
          listAdminSessions(accessToken),
          listAdminPhysicalRooms(accessToken),
          listAdminRooms(accessToken),
          listAdminPackages(accessToken),
          fetchAdminStudentClasses(accessToken),
        ]);
      setProctors(procRows);
      setOfficialAssignments(assignRes.official);
      setPracticeAssignments(assignRes.practice);
      setSessions(sessRows);
      setPhysicalRooms(physRoomRows);
      setRooms(roomRows);
      setPackages(pkgRows);
      setClasses(classList);

      const firstProc = procRows.find((p) => p.status === 'AKTIF')?.id_pengawas || procRows[0]?.id_pengawas || '';
      const firstSess = sessRows.find((s) => s.status !== 'SELESAI')?.sesi_id || sessRows[0]?.sesi_id || '';
      const firstRoom = roomRows.find((r) => r.status === 'AKTIF')?.ruang_id || roomRows[0]?.ruang_id || '';
      const firstPkg = pkgRows.find((pk) => pk.status === 'AKTIF')?.paket_id || pkgRows[0]?.paket_id || '';

      setOffProctorId((prev) => prev || firstProc);
      setOffSesiId((prev) => prev || firstSess);
      setOffRuangId((prev) => prev || firstRoom);
      setPraProctorId((prev) => prev || firstProc);
      setPraPaketId((prev) => prev || firstPkg);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setLoading(false);
    }
  }, [accessToken, search]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleSaveProctor = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      if (formMode === 'create') {
        const res = await provisionAdminProctor(accessToken, {
          id_pengawas: fIdPengawas,
          nama: fNama,
          username: fUsername,
          initial_password: fTempPassword,
          mark_pin_printed: fPinPrinted,
        });
        setCredentialReceipt({
          entityLabel: `${fNama.trim()} (${res.entity_id})`,
          username: res.username,
          tempPassword: fTempPassword,
        });
        setFeedbackSuccess(`Pengawas "${fNama.trim()}" beserta akun masuknya berhasil ditambahkan.`);
      } else {
        await updateAdminProctorMetadata(accessToken, fIdPengawas, {
          nama: fNama,
          username: fUsername,
        });
        setFeedbackSuccess(`Data pengawas "${fNama.trim()}" diperbarui.`);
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

  const handleResetCredential = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await resetAdminProctorCredential(accessToken, resetTarget.id_pengawas, resetPassword, true);
      setCredentialReceipt({
        entityLabel: `${resetTarget.nama} (${resetTarget.id_pengawas})`,
        username: resetTarget.username,
        tempPassword: resetPassword,
      });
      setFeedbackSuccess(`Kredensial Pengawas "${resetTarget.nama}" berhasil direset.`);
      setResetTarget(null);
      setResetPassword('');
      await loadData();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleStatusToggle = async () => {
    if (!statusTarget || submitting) return;
    const next = statusTarget.status === 'AKTIF' ? 'NONAKTIF' : 'AKTIF';
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await setAdminProctorStatus(accessToken, statusTarget.id_pengawas, next);
      setFeedbackSuccess(`Status pengawas "${statusTarget.nama}" diubah menjadi ${next}.`);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddOfficialAssignment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || !offSesiId || !offRuangId || !offProctorId) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      if (offRuangId.startsWith('PR:')) {
        const physicalRoomId = offRuangId.slice(3);
        await assignAdminPhysicalRoomProctor(accessToken, {
          sesi_id: offSesiId,
          physical_room_id: physicalRoomId,
          id_pengawas: offProctorId,
          action: 'ASSIGN',
        });
        setFeedbackSuccess(
          `Pengawas "${offProctorId}" berhasil ditugaskan langsung ke ruang fisik "${physicalRoomId}" (${offSesiId}).`
        );
      } else {
        await createOfficialProctorAssignment(accessToken, {
          sesi_id: offSesiId,
          id_pengawas: offProctorId,
          ruang_id: offRuangId,
        });
        setFeedbackSuccess(
          `Penugasan resmi Pengawas "${offProctorId}" di ruang "${offRuangId}" (${offSesiId}) disimpan.`
        );
      }
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddPracticeAssignment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || !praProctorId || !praPaketId) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await createPracticeProctorAssignment(accessToken, {
        id_pengawas: praProctorId,
        paket_id: praPaketId,
        kelas: praKelas.trim() || 'SEMUA',
      });
      setFeedbackSuccess(
        `Penugasan latihan Pengawas "${praProctorId}" untuk paket "${praPaketId}" (${praKelas}) disimpan.`
      );
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const filteredOfficialAssignments = officialAssignments.filter((o) => {
    if (filterAssignSesiId !== 'ALL' && o.sesi_id !== filterAssignSesiId) return false;
    if (filterAssignPhysicalRoomId !== 'ALL' && o.physical_room_id !== filterAssignPhysicalRoomId) {
      return false;
    }
    if (filterAssignRuangId !== 'ALL' && o.ruang_id !== filterAssignRuangId) return false;
    return true;
  });

  const handleBulkOfficialStatus = async (status: 'AKTIF' | 'NONAKTIF') => {
    if (assignSelection.selectedKeys.size === 0 || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const res = await bulkToggleOfficialProctorAssignmentsStatus(
        accessToken,
        Array.from(assignSelection.selectedKeys),
        status
      );
      setFeedbackSuccess(`${res.updatedCount} penugasan pengawas diubah ke ${status}.`);
      assignSelection.clearSelection();
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleBulkOfficialDelete = async () => {
    if (assignSelection.selectedKeys.size === 0 || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const res = await bulkDeleteOfficialProctorAssignments(
        accessToken,
        Array.from(assignSelection.selectedKeys)
      );
      setFeedbackSuccess(`${res.deletedCount} penugasan pengawas dihapus.`);
      assignSelection.clearSelection();
      setBulkAssignDeleteOpen(false);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
      setBulkAssignDeleteOpen(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-5">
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

      {mode === 'assignments' ? (
        <DismissibleNotice noticeId="proctor-assignments-guide" variant="info">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              Tugaskan pengawas ke jadwal sesi dan ruang fisik di sini. Pengelolaan akun pengawas tersedia di menu Pengguna.
            </span>
            <Link
              to="/admin/pengguna/guru-pengawas"
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-semibold text-[var(--brand-primary)] hover:underline"
            >
              <Users className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Kelola Akun Pengawas</span>
            </Link>
          </div>
        </DismissibleNotice>
      ) : (
        /* 1. Proctor Directory */
        <Card className="overflow-hidden">
          <div className="flex flex-col gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5">
            <div>
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
                <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                  Daftar Pengawas Ruang
                </h2>
              </div>
              <p className="mt-0.5 text-xs text-[var(--fg-muted)]">
                Kelola akun pengawas, status aktif, dan pengaturan PIN sementara.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <LiveRefreshButton loading={loading} onClick={() => void loadData()} />
              <Button
                type="button"
                size="sm"
                variant="primary"
                className="whitespace-nowrap shrink-0"
                onClick={() => {
                  setFormMode('create');
                  setFIdPengawas('');
                  setFNama('');
                  setFUsername('');
                  setFTempPassword(generateCompliantTemporaryPassword('Pgw'));
                  setFPinPrinted(true);
                  setFormOpen(true);
                }}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>Tambah Pengawas</span>
              </Button>
            </div>
          </div>

          <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-3 sm:px-5">
            <div className="max-w-md space-y-1">
              <Label htmlFor={searchId}>Cari Nama, Kode Pengawas, atau Username</Label>
              <Input
                id={searchId}
                placeholder="Contoh: PGW-01 atau nama..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>

          {proctors.length === 0 && !loading ? (
            <div className="p-5">
              <GuidedEmptyState
                title="Belum ada pengawas terdaftar"
                explanation="Tambahkan pengawas ruang terlebih dahulu agar dapat ditugaskan menjaga sesi ujian resmi maupun latihan."
              />
            </div>
          ) : (
            <ResponsiveDataTable
              caption="Daftar pengawas terdaftar"
              rows={proctors}
              getRowKey={(p) => p.id_pengawas}
              columns={[
                {
                  key: 'nama',
                  header: 'Pengawas',
                  isRowHeader: true,
                  render: (p) => (
                    <div>
                      <p className="font-semibold text-[var(--fg-primary)]">{p.nama}</p>
                      <p className="font-mono text-[11px] text-[var(--fg-muted)]">{p.id_pengawas}</p>
                    </div>
                  ),
                },
                {
                  key: 'username',
                  header: 'Username',
                  render: (p) => <span className="font-mono text-xs">{p.username}</span>,
                },
                {
                  key: 'status',
                  header: 'Status & Kredensial',
                  render: (p) => (
                    <CredentialStateBadge
                      state={p.credential_state}
                      hasLinkedAuth={p.has_linked_auth}
                      accountStatus={p.status}
                    />
                  ),
                },
                {
                  key: 'actions',
                  header: 'Aksi',
                  headerClassName: 'text-right',
                  cellClassName: 'text-right',
                  render: (p) => (
                    <TableActionGroup>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => {
                          setFormMode('edit');
                          setFIdPengawas(p.id_pengawas);
                          setFNama(p.nama);
                          setFUsername(p.username);
                          setFormOpen(true);
                        }}
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Ubah</span>
                      </Button>
                      <ActionMenu
                        size="xs"
                        triggerLabel={`Aksi lainnya untuk ${p.nama}`}
                        items={[
                          {
                            id: 'reset-pin',
                            label: 'Reset PIN Sementara',
                            icon: <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />,
                            onSelect: () => {
                              setResetTarget(p);
                              setResetPassword(generateCompliantTemporaryPassword('Pgw'));
                            },
                          },
                          {
                            id: 'toggle-status',
                            label: p.status === 'AKTIF' ? 'Nonaktifkan Akun' : 'Aktifkan Akun',
                            icon:
                              p.status === 'AKTIF' ? (
                                <Power className="h-3.5 w-3.5" aria-hidden="true" />
                              ) : (
                                <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
                              ),
                            tone: p.status === 'AKTIF' ? 'warning' : 'default',
                            onSelect: () => setStatusTarget(p),
                          },
                        ]}
                      />
                    </TableActionGroup>
                  ),
                },
              ]}
            />
          )}
        </Card>
      )}

      {/* 2. Official Session Proctor Assignments */}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:px-5">
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
              Penugasan Pengawas Ruang Fisik ({filteredOfficialAssignments.length})
            </h2>
            <p className="mt-0.5 text-xs text-[var(--fg-muted)]">
              Pengawas yang ditugaskan ke salah satu kelompok dalam ruang fisik otomatis mengawasi seluruh peserta di ruang fisik tersebut pada sesi berjalan.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Select
              aria-label="Filter sesi penugasan pengawas"
              value={filterAssignSesiId}
              onChange={(e) => setFilterAssignSesiId(e.target.value)}
              className="w-auto min-w-[140px]"
            >
              <option value="ALL">Semua Sesi</option>
              {sessions.map((s) => (
                <option key={s.sesi_id} value={s.sesi_id}>
                  {s.kode_sesi || s.sesi_id}
                </option>
              ))}
            </Select>
            <Select
              aria-label="Filter ruang fisik penugasan pengawas"
              value={filterAssignPhysicalRoomId}
              onChange={(e) => {
                setFilterAssignPhysicalRoomId(e.target.value);
                setFilterAssignRuangId('ALL');
              }}
              className="w-auto min-w-[160px]"
            >
              <option value="ALL">Semua Ruang Fisik</option>
              {physicalRooms.map((pr) => (
                <option key={pr.physical_room_id} value={pr.physical_room_id}>
                  {pr.nama_ruang_fisik} ({pr.group_a_ruang_id} + {pr.group_b_ruang_id})
                </option>
              ))}
            </Select>
            {(filterAssignSesiId !== 'ALL' ||
              filterAssignPhysicalRoomId !== 'ALL' ||
              filterAssignRuangId !== 'ALL') && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => {
                  setFilterAssignSesiId('ALL');
                  setFilterAssignPhysicalRoomId('ALL');
                  setFilterAssignRuangId('ALL');
                }}
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Reset</span>
              </Button>
            )}
          </div>
        </div>

        <form
          onSubmit={confirmedStaffHandler({ kind: 'ASSIGN', action: 'Tambah penugasan pengawas resmi', target: `${offProctorId} · sesi ${offSesiId} · ruang ${offRuangId}` }, handleAddOfficialAssignment)}
          className="grid grid-cols-1 gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-3 sm:grid-cols-12 sm:items-end sm:px-5"
        >
          <div className="space-y-1 sm:col-span-3">
            <Label htmlFor={offSesiField}>Sesi Ujian</Label>
            <Select id={offSesiField} value={offSesiId} onChange={(e) => setOffSesiId(e.target.value)}>
              {sessions.length === 0 && <option value="">Belum ada sesi</option>}
              {sessions.map((s) => (
                <option key={s.sesi_id} value={s.sesi_id}>
                  {s.nama_sesi} ({s.sesi_id})
                </option>
              ))}
            </Select>
          </div>
          <div className="space-y-1 sm:col-span-3">
            <Label htmlFor={offRuangField}>Kelompok / Ruang Fisik Tugas</Label>
            <Select id={offRuangField} value={offRuangId} onChange={(e) => setOffRuangId(e.target.value)}>
              {rooms.length === 0 && physicalRooms.length === 0 && <option value="">Belum ada ruang</option>}
              {physicalRooms.length > 0 && (
                <optgroup label="Ruang Fisik Utuh (1..N Pengawas)">
                  {physicalRooms.map((pr) => (
                    <option key={`pr-${pr.physical_room_id}`} value={`PR:${pr.physical_room_id}`}>
                      {pr.nama_ruang_fisik} ({pr.physical_room_id})
                    </option>
                  ))}
                </optgroup>
              )}
              {rooms.length > 0 && (
                <optgroup label="Kelompok Penempatan Spesifik">
                  {rooms.map((r) => (
                    <option key={r.ruang_id} value={r.ruang_id}>
                      {formatCanonicalRoomOptionLabel(r)}
                    </option>
                  ))}
                </optgroup>
              )}
            </Select>
          </div>
          <div className="space-y-1 sm:col-span-4">
            <Label htmlFor={offProcField}>Pengawas</Label>
            <Select id={offProcField} value={offProctorId} onChange={(e) => setOffProctorId(e.target.value)}>
              {proctors.length === 0 && <option value="">Belum ada pengawas</option>}
              {proctors.map((p) => (
                <option key={p.id_pengawas} value={p.id_pengawas}>
                  {p.nama} ({p.id_pengawas})
                </option>
              ))}
            </Select>
          </div>
          <div className="sm:col-span-2">
            <Button
              type="submit"
              variant="primary"
              size="default"
              className="w-full"
              loading={submitting}
              disabled={!offSesiId || !offRuangId || !offProctorId}
            >
              Tugaskan
            </Button>
          </div>
        </form>

        {filteredOfficialAssignments.length === 0 ? (
          <div className="p-4 text-xs text-[var(--fg-muted)]">
            Belum ada penugasan pengawas Ujian Resmi tercatat untuk filter ini.
          </div>
        ) : (
          <>
            <AdminBulkActionBar
              selectedCount={assignSelection.selectedKeys.size}
              pageSelectedCount={
                filteredOfficialAssignments.filter((o) =>
                  assignSelection.selectedKeys.has(o.id_penugasan)
                ).length
              }
              pageTotalCount={filteredOfficialAssignments.length}
              totalFilteredCount={filteredOfficialAssignments.length}
              allFilteredMode={assignSelection.allFilteredMode}
              onClearSelection={assignSelection.clearSelection}
              itemLabel="penugasan pengawas"
            >
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={submitting}
                onClick={confirmedStaffHandler({ kind: 'BULK', action: 'Aktifkan penugasan pengawas terpilih', target: `${assignSelection.selectedKeys.size} penugasan` }, () => handleBulkOfficialStatus('AKTIF'))}
              >
                Aktifkan
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={submitting}
                onClick={confirmedStaffHandler({ kind: 'BULK', action: 'Nonaktifkan penugasan pengawas terpilih', target: `${assignSelection.selectedKeys.size} penugasan` }, () => handleBulkOfficialStatus('NONAKTIF'))}
              >
                Nonaktifkan
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={submitting}
                onClick={() => setBulkAssignDeleteOpen(true)}
              >
                Hapus Terpilih
              </Button>
            </AdminBulkActionBar>
            <ResponsiveDataTable
              caption="Penugasan pengawas pada sesi ujian resmi"
              rows={filteredOfficialAssignments}
              getRowKey={(o) => o.id_penugasan}
              selection={{
                selectedKeys: assignSelection.selectedKeys,
                onToggleRow: assignSelection.toggleRow,
                onToggleAllPage: assignSelection.toggleAllPage,
                rowSelectionLabel: (o) => `Pilih penugasan ${o.proctor_nama} (${o.sesi_id})`,
              }}
              columns={[
                {
                  key: 'sesi',
                  header: 'Sesi Ujian',
                  isRowHeader: true,
                  render: (o) => (
                    <div>
                      <p className="font-semibold">{o.session_nama}</p>
                      <p className="font-mono text-[11px] text-[var(--fg-muted)]">{o.sesi_id}</p>
                    </div>
                  ),
                },
                {
                  key: 'ruang',
                  header: 'Ruang Fisik & Kelompok',
                  render: (o) => (
                    <div className="text-xs">
                      <p className="font-semibold text-[var(--fg-primary)]">
                        {o.room_fisik_nama || 'Ruang Fisik'}
                      </p>
                      <p className="text-[11px] text-[var(--fg-muted)]">
                        {o.room_nama} <span className="font-mono">({o.ruang_id})</span>
                      </p>
                    </div>
                  ),
                },
              {
                key: 'proctor',
                header: 'Pengawas',
                render: (o) => `${o.proctor_nama} (${o.id_pengawas})`,
              },
              {
                key: 'status',
                header: 'Status',
                render: (o) => (
                  <Badge variant={o.status === 'AKTIF' ? 'success' : 'neutral'} dot>
                    {o.status}
                  </Badge>
                ),
              },
              {
                key: 'actions',
                header: 'Aksi',
                headerClassName: 'text-right',
                cellClassName: 'text-right',
                render: (o) => (
                  <TableActionGroup>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={submitting}
                      onClick={confirmedStaffHandler({ kind: 'STATUS', action: o.status === 'AKTIF' ? 'Nonaktifkan penugasan pengawas' : 'Aktifkan penugasan pengawas', target: o.id_penugasan }, async () => {
                        setSubmitting(true);
                        try {
                          await toggleOfficialProctorAssignmentStatus(
                            accessToken,
                            o.id_penugasan,
                            o.status === 'AKTIF' ? 'NONAKTIF' : 'AKTIF'
                          );
                          await loadData();
                          onDataMutated?.();
                        } catch (err) {
                          setFeedbackError(extractAdminErrorInfo(err));
                        } finally {
                          setSubmitting(false);
                        }
                      })}
                    >
                      {o.status === 'AKTIF' ? 'Nonaktifkan' : 'Aktifkan'}
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={submitting}
                      aria-label={`Hapus penugasan ${o.id_penugasan}`}
                      onClick={confirmedStaffHandler({ kind: 'DELETE', action: 'Hapus penugasan pengawas', target: o.id_penugasan }, async () => {
                        setSubmitting(true);
                        try {
                          await deleteOfficialProctorAssignment(accessToken, o.id_penugasan);
                          await loadData();
                          onDataMutated?.();
                        } catch (err) {
                          setFeedbackError(extractAdminErrorInfo(err));
                        } finally {
                          setSubmitting(false);
                        }
                      })}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-[var(--status-danger)]" aria-hidden="true" />
                    </Button>
                  </TableActionGroup>
                ),
              },
            ]}
          />
          </>
        )}
      </Card>

      {/* 3. Practice Proctor Assignments */}
      <Card className="overflow-hidden">
        <div className="border-b border-[var(--border-subtle)] px-4 py-3.5 sm:px-5">
          <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
            Penugasan Pemantau Latihan Mandiri
          </h2>
          <p className="mt-0.5 text-xs text-[var(--fg-muted)]">
            Mengatur kelas dan paket latihan yang dapat dipantau oleh pengawas atau guru.
          </p>
        </div>

        <form
          onSubmit={confirmedStaffHandler({ kind: 'ASSIGN', action: 'Tambah penugasan pemantauan latihan', target: `${praProctorId} · ${praPaketId}` }, handleAddPracticeAssignment)}
          className="grid grid-cols-1 gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-3 sm:grid-cols-12 sm:items-end sm:px-5"
        >
          <div className="space-y-1 sm:col-span-4">
            <Label htmlFor={praProcField}>Pengawas / Guru</Label>
            <Select id={praProcField} value={praProctorId} onChange={(e) => setPraProctorId(e.target.value)}>
              {proctors.map((p) => (
                <option key={p.id_pengawas} value={p.id_pengawas}>
                  {p.nama} ({p.id_pengawas})
                </option>
              ))}
            </Select>
          </div>
          <div className="space-y-1 sm:col-span-4">
            <Label htmlFor={praPaketField}>Paket Soal</Label>
            <Select id={praPaketField} value={praPaketId} onChange={(e) => setPraPaketId(e.target.value)}>
              {packages.map((pk) => (
                <option key={pk.paket_id} value={pk.paket_id}>
                  {pk.paket_id} — {pk.nama_paket}
                </option>
              ))}
            </Select>
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={praKelasField}>Kelas Pantau</Label>
            <Select id={praKelasField} value={praKelas} onChange={(e) => setPraKelas(e.target.value)}>
              <option value="SEMUA">SEMUA Kelas</option>
              {classes.map((cls) => (
                <option key={cls} value={cls}>
                  {cls}
                </option>
              ))}
            </Select>
          </div>
          <div className="sm:col-span-2">
            <Button
              type="submit"
              variant="secondary"
              className="w-full"
              loading={submitting}
              disabled={!praProctorId || !praPaketId}
            >
              Simpan
            </Button>
          </div>
        </form>

        {practiceAssignments.length === 0 ? (
          <div className="p-4 text-xs text-[var(--fg-muted)]">
            Belum ada penugasan pemantau Latihan Mandiri tercatat.
          </div>
        ) : (
          <ResponsiveDataTable
            caption="Penugasan pemantau latihan mandiri"
            rows={practiceAssignments}
            getRowKey={(pa) => pa.id_penugasan}
            columns={[
              {
                key: 'paket',
                header: 'Paket Latihan',
                isRowHeader: true,
                render: (pa) => (
                  <div>
                    <p className="font-semibold">{pa.package_name}</p>
                    <p className="font-mono text-[11px] text-[var(--fg-muted)]">{pa.paket_id}</p>
                  </div>
                ),
              },
              {
                key: 'kelas',
                header: 'Cakupan Kelas',
                render: (pa) => <Badge variant="neutral">{pa.kelas}</Badge>,
              },
              {
                key: 'proctor',
                header: 'Pengawas',
                render: (pa) => `${pa.proctor_nama} (${pa.id_pengawas})`,
              },
              {
                key: 'status',
                header: 'Status',
                render: (pa) => (
                  <Badge variant={pa.status === 'AKTIF' ? 'success' : 'neutral'} dot>
                    {pa.status}
                  </Badge>
                ),
              },
              {
                key: 'actions',
                header: 'Aksi',
                headerClassName: 'text-right',
                cellClassName: 'text-right',
                render: (pa) => (
                  <TableActionGroup>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={submitting}
                      onClick={confirmedStaffHandler({ kind: 'STATUS', action: pa.status === 'AKTIF' ? 'Nonaktifkan penugasan latihan pengawas' : 'Aktifkan penugasan latihan pengawas', target: pa.id_penugasan }, async () => {
                        setSubmitting(true);
                        try {
                          await togglePracticeProctorAssignmentStatus(
                            accessToken,
                            pa.id_penugasan,
                            pa.status === 'AKTIF' ? 'NONAKTIF' : 'AKTIF'
                          );
                          await loadData();
                        } catch (err) {
                          setFeedbackError(extractAdminErrorInfo(err));
                        } finally {
                          setSubmitting(false);
                        }
                      })}
                    >
                      {pa.status === 'AKTIF' ? 'Nonaktifkan' : 'Aktifkan'}
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={submitting}
                      aria-label={`Hapus penugasan latihan ${pa.id_penugasan}`}
                      onClick={confirmedStaffHandler({ kind: 'DELETE', action: 'Hapus penugasan latihan pengawas', target: pa.id_penugasan }, async () => {
                        setSubmitting(true);
                        try {
                          await deletePracticeProctorAssignment(accessToken, pa.id_penugasan);
                          await loadData();
                        } catch (err) {
                          setFeedbackError(extractAdminErrorInfo(err));
                        } finally {
                          setSubmitting(false);
                        }
                      })}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-[var(--status-danger)]" aria-hidden="true" />
                    </Button>
                  </TableActionGroup>
                ),
              },
            ]}
          />
        )}
      </Card>

      {/* Proctor Create/Edit Dialog */}
      <NativeDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        title={formMode === 'create' ? 'Tambah Pengawas Ruang Baru' : `Ubah Pengawas — ${fNama}`}
        description="Akun pengawas menggunakan provisi Auth API resmi dan diwajibkan ganti sandi saat masuk awal."
      >
        <form onSubmit={confirmedStaffHandler({ kind: formMode === 'create' ? 'CREATE' : 'EDIT', action: formMode === 'create' ? 'Simpan pengawas baru' : 'Simpan perubahan pengawas', target: fNama.trim() || fIdPengawas }, handleSaveProctor)} className="space-y-3.5">
          <div className="space-y-1">
            <Label htmlFor={idPengawasField} requiredMark>
              ID Pengawas
            </Label>
            <Input
              id={idPengawasField}
              required
              disabled={formMode === 'edit'}
              placeholder="Contoh: PGW-01"
              value={fIdPengawas}
              onChange={(e) => setFIdPengawas(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={namaField} requiredMark>
              Nama Lengkap &amp; Gelar
            </Label>
            <Input
              id={namaField}
              required
              placeholder="Contoh: Dra. Siti Rahmawati"
              value={fNama}
              onChange={(e) => setFNama(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={userField} requiredMark>
              Username Masuk
            </Label>
            <Input
              id={userField}
              required
              placeholder="Contoh: pengawas.r01"
              value={fUsername}
              onChange={(e) => setFUsername(e.target.value)}
            />
          </div>
          {formMode === 'create' && (
            <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor={passField} requiredMark>
                  Kata Sandi / PIN Sementara
                </Label>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setFTempPassword(generateCompliantTemporaryPassword('Pgw'))}
                >
                  Buat PIN Otomatis
                </Button>
              </div>
              <Input
                id={passField}
                required
                value={fTempPassword}
                onChange={(e) => setFTempPassword(e.target.value)}
              />
              <label htmlFor={pinPrintedField} className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
                <input
                  id={pinPrintedField}
                  type="checkbox"
                  checked={fPinPrinted}
                  onChange={(e) => setFPinPrinted(e.target.checked)}
                />
                <span>Tandai status kartu pengawas `PIN_PRINTED`.</span>
              </label>
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setFormOpen(false)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              {formMode === 'create' ? 'Daftarkan Pengawas' : 'Simpan Perubahan'}
            </Button>
          </div>
        </form>
      </NativeDialog>

      <NativeDialog
        open={Boolean(resetTarget)}
        onOpenChange={(open) => !open && setResetTarget(null)}
        title={`Reset Kredensial Pengawas — ${resetTarget?.nama ?? ''}`}
        description="PIN lama langsung tidak berlaku dan pengawas wajib menggantinya setelah masuk. Tindakan dicatat di log audit."
      >
        <form onSubmit={scopedFormHandler({ action: 'Reset kredensial pengawas', target: resetTarget?.nama ?? 'Pengawas' }, handleResetCredential)} className="space-y-3.5">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor={resetPassField} requiredMark>
                PIN Sementara Baru
              </Label>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setResetPassword(generateCompliantTemporaryPassword('Pgw'))}
              >
                Acak Baru
              </Button>
            </div>
            <Input
              id={resetPassField}
              required
              value={resetPassword}
              onChange={(e) => setResetPassword(e.target.value)}
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setResetTarget(null)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              Konfirmasi Reset PIN
            </Button>
          </div>
        </form>
      </NativeDialog>

      <ConsequenceConfirmDialog
        open={Boolean(statusTarget)}
        onOpenChange={(open) => !open && setStatusTarget(null)}
        title={
          statusTarget?.status === 'AKTIF'
            ? `Nonaktifkan Pengawas ${statusTarget.nama}?`
            : `Aktifkan Pengawas ${statusTarget?.nama ?? ''}?`
        }
        summary="Mengubah status pengawas memengaruhi akses masuk dan kendali ruang ujian."
        consequences={
          statusTarget?.status === 'AKTIF'
            ? ['Pengawas tidak dapat masuk portal ataupun menerbitkan kode token hingga diaktifkan kembali.']
            : ['Pengawas dapat kembali masuk dan bertugas sesuai penugasan aktif.']
        }
        confirmLabel={statusTarget?.status === 'AKTIF' ? 'Ya, Nonaktifkan' : 'Ya, Aktifkan'}
        riskTone={statusTarget?.status === 'AKTIF' ? 'warning' : 'primary'}
        onConfirm={() => handleStatusToggle()}
      />

      <ConsequenceConfirmDialog
        open={bulkAssignDeleteOpen}
        onOpenChange={setBulkAssignDeleteOpen}
        title={`Hapus ${assignSelection.selectedKeys.size} Penugasan Pengawas Terpilih?`}
        summary="Penghapusan melepaskan pengawas dari sesi dan ruang tugas terpilih."
        consequences={[
          'Pastikan setiap ruang fisik terisi tetap memiliki minimal 1 pengawas aktif sebelum ujian.',
        ]}
        confirmLabel="Ya, Hapus Terpilih"
        riskTone="destructive"
        onConfirm={() => handleBulkOfficialDelete()}
      />
    </div>
  );
};
