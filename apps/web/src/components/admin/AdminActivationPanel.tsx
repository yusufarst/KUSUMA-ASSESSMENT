import React, { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { scopedFormHandler } from '@/lib/acx/acxClient';
import { KeyRound, ShieldAlert } from 'lucide-react';
import {
  AdminFeedbackBanner,
  CredentialStateBadge,
  LiveRefreshButton,
  OneTimeCredentialReceipt,
  TableActionGroup,
} from '@/components/admin/AdminSharedHelpers';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import {
  type AdminAccountRecord,
  type AdminProctorRecord,
  type AdminStudentRecord,
  type CredentialState,
  extractAdminErrorInfo,
  generateCompliantTemporaryPassword,
  listAdminAccounts,
  listAdminProctors,
  listAllAdminStudentsForActivation,
  resetAdminAccountCredential,
  resetAdminProctorCredential,
  resetAdminStudentCredential,
} from '@/lib/adminApi';

interface ActivationRow {
  key: string;
  group: 'SISWA' | 'STAF' | 'ADMIN';
  roleLabel: string;
  entityId: string;
  nama: string;
  username: string;
  state: CredentialState | 'MUST_CHANGE';
  hasLinkedAuth: boolean;
  status: 'AKTIF' | 'NONAKTIF';
  isSelf?: boolean;
  staffRoleHint?: 'GURU' | 'PENGAWAS';
}

interface AdminActivationPanelProps {
  accessToken: string;
  currentUserId: string;
  onDataMutated?: () => void;
}

export const AdminActivationPanel: React.FC<AdminActivationPanelProps> = ({
  accessToken,
  currentUserId,
  onDataMutated,
}) => {
  const [students, setStudents] = useState<AdminStudentRecord[]>([]);
  const [staff, setStaff] = useState<AdminProctorRecord[]>([]);
  const [admins, setAdmins] = useState<AdminAccountRecord[]>([]);
  const [groupFilter, setGroupFilter] = useState<'ALL' | 'SISWA' | 'STAF' | 'ADMIN'>('ALL');
  const [stateFilter, setStateFilter] = useState<'PENDING_ONLY' | 'ALL'>('PENDING_ONLY');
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
  const [resetTarget, setResetTarget] = useState<ActivationRow | null>(null);
  const [resetPassword, setResetPassword] = useState('');

  const searchId = useId();
  const groupId = useId();
  const stateId = useId();
  const resetPassId = useId();

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [stuRows, proctorRows, adminRows] = await Promise.all([
        listAllAdminStudentsForActivation(accessToken),
        listAdminProctors(accessToken, {}),
        listAdminAccounts(accessToken),
      ]);
      setStudents(stuRows);
      setStaff(proctorRows);
      setAdmins(adminRows);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setLoading(false);
    }
  }, [accessToken]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const rows: ActivationRow[] = useMemo(() => {
    const out: ActivationRow[] = [];
    for (const s of students) {
      out.push({
        key: `SISWA:${s.id_siswa}`,
        group: 'SISWA',
        roleLabel: `Siswa · ${s.kelas}`,
        entityId: s.id_siswa,
        nama: s.nama,
        username: s.username,
        state: s.credential_state,
        hasLinkedAuth: s.has_linked_auth,
        status: s.status,
      });
    }
    for (const p of staff) {
      out.push({
        key: `STAF:${p.id_pengawas}`,
        group: 'STAF',
        roleLabel:
          p.is_teacher && p.is_proctor
            ? 'Guru + Pengawas'
            : p.is_teacher
              ? 'Guru Mapel'
              : 'Pengawas',
        entityId: p.id_pengawas,
        nama: p.nama,
        username: p.username,
        state: p.credential_state,
        hasLinkedAuth: p.has_linked_auth,
        status: p.status,
        staffRoleHint: p.is_teacher ? 'GURU' : 'PENGAWAS',
      });
    }
    for (const a of admins) {
      out.push({
        key: `ADMIN:${a.user_id}`,
        group: 'ADMIN',
        roleLabel: 'Administrator',
        entityId: a.linked_entity_id ?? a.user_id,
        nama: a.linked_entity_id ?? 'Administrator',
        username: a.linked_entity_id ?? a.user_id,
        state: a.must_change_password ? 'MUST_CHANGE' : 'ACTIVE',
        hasLinkedAuth: true,
        status: a.active ? 'AKTIF' : 'NONAKTIF',
        isSelf: a.user_id === currentUserId,
      });
    }
    const q = search.trim().toLowerCase();
    return out.filter((r) => {
      if (groupFilter !== 'ALL' && r.group !== groupFilter) return false;
      if (stateFilter === 'PENDING_ONLY' && (r.status !== 'AKTIF' || r.state === 'ACTIVE')) return false;
      if (!q) return true;
      return (
        r.nama.toLowerCase().includes(q) ||
        r.username.toLowerCase().includes(q) ||
        r.entityId.toLowerCase().includes(q)
      );
    });
  }, [students, staff, admins, currentUserId, groupFilter, stateFilter, search]);

  const handleConfirmReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      if (resetTarget.group === 'SISWA') {
        await resetAdminStudentCredential(accessToken, resetTarget.entityId, resetPassword, true);
      } else if (resetTarget.group === 'STAF') {
        await resetAdminProctorCredential(
          accessToken,
          resetTarget.entityId,
          resetPassword,
          true,
          resetTarget.staffRoleHint ?? 'PENGAWAS'
        );
      } else {
        await resetAdminAccountCredential(accessToken, {
          entity_id: resetTarget.entityId,
          new_password: resetPassword,
        });
      }
      setCredentialReceipt({
        entityLabel: `${resetTarget.nama} (${resetTarget.entityId})`,
        username: resetTarget.username,
        tempPassword: resetPassword,
      });
      setFeedbackSuccess(`Kredensial sementara "${resetTarget.nama}" berhasil diterbitkan ulang.`);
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
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:px-5">
          <div>
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Status Aktivasi Login Pertama &amp; Reset Kredensial
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-[var(--fg-muted)]">
              Pantau akun yang belum mengubah sandi awal atau terkunci, lalu terbitkan PIN sementara.
            </p>
          </div>
          <LiveRefreshButton loading={loading} onClick={() => void loadData()} />
        </div>

        <div className="grid grid-cols-1 gap-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-3 lg:grid-cols-12 sm:px-5">
          <div className="space-y-1 lg:col-span-6">
            <Label htmlFor={searchId}>Cari Nama, Username, atau ID/NIS</Label>
            <Input
              id={searchId}
              placeholder="Cari akun siswa, guru, atau administrator..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="space-y-1 lg:col-span-3">
            <Label htmlFor={groupId}>Kelompok Akun</Label>
            <Select
              id={groupId}
              value={groupFilter}
              onChange={(e) => setGroupFilter(e.target.value as 'ALL' | 'SISWA' | 'STAF' | 'ADMIN')}
            >
              <option value="ALL">Semua Kelompok</option>
              <option value="SISWA">Siswa</option>
              <option value="STAF">Guru &amp; Pengawas</option>
              <option value="ADMIN">Administrator</option>
            </Select>
          </div>
          <div className="space-y-1 lg:col-span-3">
            <Label htmlFor={stateId}>Status Aktivasi</Label>
            <Select
              id={stateId}
              value={stateFilter}
              onChange={(e) => setStateFilter(e.target.value as 'PENDING_ONLY' | 'ALL')}
            >
              <option value="PENDING_ONLY">Perlu Aktivasi / Terkunci</option>
              <option value="ALL">Semua Status Aktivasi</option>
            </Select>
          </div>
        </div>

        {rows.length === 0 ? (
          <div className="p-4">
            <GuidedEmptyState
              title="Tidak ada akun aktif yang memerlukan aktivasi awal"
              explanation="Seluruh akun aktif pada kategori ini sudah siap login langsung tanpa perlu ubah sandi wajib, atau ubah filter menjadi Semua Status Aktivasi."
              actionLabel="Tampilkan Semua Akun"
              onAction={() => setStateFilter('ALL')}
            />
          </div>
        ) : (
          <ResponsiveDataTable
            caption="Status aktivasi dan reset akun pengguna KUSUMA ASSESSMENT"
            rows={rows}
            getRowKey={(r) => r.key}
            columns={[
              {
                key: 'user',
                header: 'Pengguna',
                isRowHeader: true,
                render: (r) => (
                  <div className="space-y-0.5">
                    <p className="font-semibold text-[var(--fg-primary)]">{r.nama}</p>
                    <p className="font-mono text-[11px] text-[var(--fg-muted)]">
                      {r.entityId} · @{r.username}
                    </p>
                  </div>
                ),
              },
              {
                key: 'role',
                header: 'Peran',
                render: (r) => <Badge variant="neutral">{r.roleLabel}</Badge>,
              },
              {
                key: 'activation',
                header: 'Status Akun & Aktivasi',
                render: (r) =>
                  r.status === 'AKTIF' && r.state === 'MUST_CHANGE' ? (
                    <Badge variant="info" dot>
                      Wajib Ganti Awal
                    </Badge>
                  ) : (
                    <CredentialStateBadge
                      state={r.state === 'MUST_CHANGE' ? 'PROVISIONED' : r.state}
                      hasLinkedAuth={r.hasLinkedAuth}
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
                      disabled={Boolean(r.isSelf) || submitting}
                      onClick={() => {
                        setResetTarget(r);
                        setResetPassword(generateCompliantTemporaryPassword('MasV4'));
                      }}
                    >
                      <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{r.isSelf ? 'Akun Anda' : 'Reset Sandi'}</span>
                    </Button>
                  </TableActionGroup>
                ),
              },
            ]}
          />
        )}
      </Card>

      <NativeDialog
        open={Boolean(resetTarget)}
        onOpenChange={(next) => !next && setResetTarget(null)}
        title={`Terbitkan Sandi Sementara — ${resetTarget?.nama ?? ''}`}
        description="Pemegang akun wajib mengganti kata sandi saat login pertama."
      >
        <form onSubmit={scopedFormHandler({ action: 'Terbitkan sandi sementara', target: resetTarget?.nama ?? 'Akun terpilih' }, handleConfirmReset)} className="space-y-3.5">
          <div className="space-y-1">
            <Label htmlFor={resetPassId} requiredMark>
              Kata Sandi Sementara Baru
            </Label>
            <div className="flex gap-2">
              <Input
                id={resetPassId}
                required
                value={resetPassword}
                onChange={(e) => setResetPassword(e.target.value)}
              />
              <Button
                type="button"
                variant="outline"
                onClick={() => setResetPassword(generateCompliantTemporaryPassword('MasV4'))}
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
              Simpan &amp; Tampilkan Sekali
            </Button>
          </div>
        </form>
      </NativeDialog>
    </div>
  );
};
