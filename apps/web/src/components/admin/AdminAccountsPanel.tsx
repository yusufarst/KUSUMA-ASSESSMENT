import React, { useCallback, useEffect, useId, useState } from 'react';
import { confirmedStaffHandler, scopedFormHandler } from '@/lib/acx/acxClient';
import { KeyRound, LogOut, Monitor, Plus, Power, ShieldCheck } from 'lucide-react';
import {
  AdminFeedbackBanner,
  DismissibleNotice,
  LiveRefreshButton,
  OneTimeCredentialReceipt,
  TableActionGroup,
} from '@/components/admin/AdminSharedHelpers';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { AdminExamDevicesDialog } from '@/components/admin/AdminExamDevicesDialog';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import {
  Input,
  Label,
  Select,
} from '@/components/ui/input';
import {
  extractAdminErrorInfo,
  fetchFilteredActiveSessions,
  generateCompliantTemporaryPassword,
  listAdminAccounts,
  provisionAdminAccount,
  resetAdminAccountCredential,
  revokeAdminUserSession,
  setAdminAccountStatus,
  type AdminAccountRecord,
  type AdminActiveSessionItem,
  type FilteredActiveSessionRecord,
} from '@/lib/adminApi';

interface AdminAccountsPanelProps {
  accessToken: string;
  currentUserId: string;
  onDataMutated?: () => void;
}

function formatDateId(iso: string | null | undefined): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(dt);
}

export const AdminAccountsPanel: React.FC<AdminAccountsPanelProps> = ({
  accessToken,
  currentUserId,
  onDataMutated,
}) => {
  const [accounts, setAccounts] = useState<AdminAccountRecord[]>([]);
  const [activeSessions, setActiveSessions] = useState<FilteredActiveSessionRecord[]>([]);
  const [sessionsTotal, setSessionsTotal] = useState(0);
  const [sessionsHasMore, setSessionsHasMore] = useState(false);
  const [sessionsCursorAt, setSessionsCursorAt] = useState<string | null>(null);
  const [sessionsCursorId, setSessionsCursorId] = useState<string | null>(null);
  const [sessionRoleFilter, setSessionRoleFilter] = useState<'ALL' | 'ADMIN' | 'GURU' | 'PENGAWAS' | 'SISWA'>('ALL');
  const [sessionSearch, setSessionSearch] = useState('');
  const [deviceAccount, setDeviceAccount] = useState<{ userId: string; name: string } | null>(null);
  const [loadingMoreSessions, setLoadingMoreSessions] = useState(false);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);
  const [credentialReceipt, setCredentialReceipt] = useState<{
    entityLabel: string;
    username: string;
    tempPassword: string;
  } | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [fEntityId, setFEntityId] = useState('');
  const [fNama, setFNama] = useState('');
  const [fUsername, setFUsername] = useState('');
  const [fEmail, setFEmail] = useState('');
  const [fPassword, setFPassword] = useState('');
  const [fMustChange, setFMustChange] = useState(true);
  const [fConfirmed, setFConfirmed] = useState(false);

  const [resetTarget, setResetTarget] = useState<AdminAccountRecord | null>(null);
  const [resetPassword, setResetPassword] = useState('');

  const idField = useId();
  const namaField = useId();
  const userField = useId();
  const emailField = useId();
  const passField = useId();
  const mustChangeField = useId();
  const confirmField = useId();
  const resetPassField = useId();

  const loadAccounts = useCallback(async () => {
    setLoading(true);
    try {
      const [rows, sessRes] = await Promise.all([
        listAdminAccounts(accessToken),
        fetchFilteredActiveSessions(accessToken, {
          role: sessionRoleFilter,
          search: sessionSearch,
          limit: 50,
        }),
      ]);
      setAccounts(rows);
      setActiveSessions(sessRes.sessions);
      setSessionsTotal(sessRes.total_matching);
      setSessionsHasMore(sessRes.has_more);
      setSessionsCursorAt(sessRes.next_cursor_at);
      setSessionsCursorId(sessRes.next_cursor_id);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setLoading(false);
    }
  }, [accessToken, sessionRoleFilter, sessionSearch]);

  const handleLoadMoreSessions = async () => {
    if (!sessionsHasMore || !sessionsCursorAt || loadingMoreSessions) return;
    setLoadingMoreSessions(true);
    try {
      const sessRes = await fetchFilteredActiveSessions(accessToken, {
        role: sessionRoleFilter,
        search: sessionSearch,
        limit: 50,
        cursorAt: sessionsCursorAt,
        cursorId: sessionsCursorId,
      });
      setActiveSessions((prev) => {
        const seen = new Set(prev.map((x) => x.session_id));
        return [...prev, ...sessRes.sessions.filter((x) => !seen.has(x.session_id))];
      });
      setSessionsHasMore(sessRes.has_more);
      setSessionsCursorAt(sessRes.next_cursor_at);
      setSessionsCursorId(sessRes.next_cursor_id);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setLoadingMoreSessions(false);
    }
  };

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  const openCreateDialog = () => {
    setFEntityId('');
    setFNama('');
    setFUsername('');
    setFEmail('');
    setFPassword(generateCompliantTemporaryPassword('AdmV4'));
    setFMustChange(true);
    setFConfirmed(false);
    setFeedbackError(null);
    setCreateOpen(true);
  };

  const handleCreateAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || !fConfirmed) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const cleanId = fEntityId.trim();
      const cleanUsername = fUsername.trim() || cleanId.toLowerCase();
      const res = await provisionAdminAccount(accessToken, {
        entity_id: cleanId,
        nama: fNama,
        username: cleanUsername,
        email: fEmail.trim() || undefined,
        initial_password: fPassword,
        must_change_password: fMustChange,
      });
      setCredentialReceipt({
        entityLabel: `${fNama.trim()} (${res.entity_id})`,
        username: res.entity_id,
        tempPassword: fPassword,
      });
      setFeedbackSuccess(
        `Akun Administrator "${res.entity_id}" berhasil dibuat.`
      );
      setCreateOpen(false);
      await loadAccounts();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetCredential = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget || !resetTarget.linked_entity_id || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await resetAdminAccountCredential(accessToken, {
        entity_id: resetTarget.linked_entity_id,
        new_password: resetPassword,
      });
      setCredentialReceipt({
        entityLabel: `Administrator (${resetTarget.linked_entity_id})`,
        username: resetTarget.linked_entity_id,
        tempPassword: resetPassword,
      });
      setFeedbackSuccess(
        `Kata sandi sementara Administrator "${resetTarget.linked_entity_id}" berhasil direset.`
      );
      setResetTarget(null);
      setResetPassword('');
      await loadAccounts();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevokeSession = async (
    item: Pick<AdminActiveSessionItem, 'session_id' | 'user_id' | 'linked_entity_id' | 'device_id'>,
    revokeAll: boolean
  ) => {
    if (submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const out = await revokeAdminUserSession(accessToken, {
        targetUserId: item.user_id,
        ...(revokeAll ? { revokeAll: true } : { targetSessionId: item.session_id }),
        reason: revokeAll
          ? `Cabut seluruh sesi akun ${item.linked_entity_id ?? item.user_id}`
          : `Cabut sesi ${item.session_id} pada perangkat ${item.device_id ?? 'perangkat'}`,
      });
      setFeedbackSuccess(
        revokeAll
          ? `Berhasil mencabut ${out.revokedCount} sesi aktif untuk ${item.linked_entity_id ?? item.user_id}. Seluruh jawaban ujian yang telah tersimpan tetap aman.`
          : `Sesi perangkat terpilih untuk ${item.linked_entity_id ?? item.user_id} berhasil dicabut. Seluruh jawaban ujian yang telah tersimpan tetap aman.`
      );
      await loadAccounts();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const activeAdminCount = accounts.filter((a) => a.active).length;

  const handleToggleAdminStatus = async (row: AdminAccountRecord) => {
    if (submitting) return;
    const nextActive = !row.active;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await setAdminAccountStatus(accessToken, row.user_id, nextActive);
      setFeedbackSuccess(
        nextActive
          ? `Akun Administrator ${row.linked_entity_id ?? row.user_id} diaktifkan kembali.`
          : `Akun Administrator ${row.linked_entity_id ?? row.user_id} dinonaktifkan.`
      );
      await loadAccounts();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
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

      <DismissibleNotice
        noticeId="admin-security-info"
        userId={currentUserId}
        title="Keamanan Akun & Atribusi Audit Administrator"
        variant="info"
      >
        Pendaftaran mandiri ditutup permanen. Staf (Admin, Guru, Pengawas) diizinkan masuk dari lebih dari satu perangkat secara bersamaan; catatan audit sistem mencatat akun, ID sesi, perangkat, dan IP sehingga pemakaian akun bersama seperti <code>admin</code> tidak membedakan individu manusia kecuali setiap Admin memakai akun masing-masing.
      </DismissibleNotice>

      <Card className="overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5">
          <div>
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Direktori Akun Administrator Sekolah
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-[var(--fg-muted)]">
              Kelola daftar Administrator sistem, buat akun Administrator tambahan, atau reset sandi akun Administrator lain.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <LiveRefreshButton loading={loading} onClick={() => void loadAccounts()} />
            <Button type="button" size="sm" variant="primary" onClick={openCreateDialog}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Tambah Administrator</span>
            </Button>
          </div>
        </div>

        {accounts.length === 0 ? (
          <div className="p-4">
            <GuidedEmptyState
              title="Belum ada akun Administrator terbaca"
              explanation="Tekan Muat Ulang Data atau tambahkan akun Administrator baru."
              actionLabel="Muat Ulang Data"
              onAction={() => void loadAccounts()}
            />
          </div>
        ) : (
          <ResponsiveDataTable
            caption="Daftar akun Administrator pada KUSUMA ASSESSMENT"
            rows={accounts}
            getRowKey={(row) => row.user_id}
            columns={[
              {
                key: 'entity',
                header: 'ID Administrator',
                isRowHeader: true,
                render: (row) => {
                  const isSelf = row.user_id === currentUserId;
                  return (
                    <div className="space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-xs font-semibold text-[var(--fg-primary)]">
                          {row.linked_entity_id || '—'}
                        </span>
                        {isSelf && <Badge variant="brand">Akun Anda</Badge>}
                      </div>
                      <p className="font-mono text-[11px] text-[var(--fg-muted)]">{row.user_id}</p>
                    </div>
                  );
                },
              },
              {
                key: 'status',
                header: 'Status Aktivasi',
                render: (row) => (
                  <Badge variant={row.active ? 'success' : 'neutral'} dot>
                    {row.active ? 'AKTIF' : 'NONAKTIF'}
                  </Badge>
                ),
              },
              {
                key: 'passwordPolicy',
                header: 'Status Sandi',
                render: (row) => (
                  <Badge variant={row.must_change_password ? 'info' : 'success'} dot>
                    {row.must_change_password ? 'Wajib Ganti Awal' : 'Sandi Aktif'}
                  </Badge>
                ),
              },
              {
                key: 'createdAt',
                header: 'Terdaftar Sejak',
                render: (row) => (
                  <span className="text-xs text-[var(--fg-secondary)]">{formatDateId(row.created_at)}</span>
                ),
              },
              {
                key: 'actions',
                header: 'Aksi',
                headerClassName: 'text-right',
                cellClassName: 'text-right',
                render: (row) => {
                  const isSelf = row.user_id === currentUserId;
                  const isLastActiveAdmin = row.active && activeAdminCount <= 1;
                  return (
                    <TableActionGroup>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={isSelf || !row.linked_entity_id || submitting}
                        title={
                          isSelf
                            ? 'Untuk keamanan, akun sendiri tidak direset dari tombol ini.'
                            : 'Reset kata sandi sementara Administrator'
                        }
                        onClick={() => {
                          setResetTarget(row);
                          setResetPassword(generateCompliantTemporaryPassword('AdmV4'));
                        }}
                      >
                        <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{isSelf ? 'Akun Aktif' : 'Reset Sandi'}</span>
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant={row.active ? 'ghost' : 'outline'}
                        disabled={isSelf || isLastActiveAdmin || submitting}
                        title={
                          isSelf
                            ? 'Akun sendiri tidak dapat dinonaktifkan.'
                            : isLastActiveAdmin
                              ? 'Administrator aktif terakhir dilindungi sistem.'
                              : row.active
                                ? 'Nonaktifkan Administrator ini'
                                : 'Aktifkan kembali Administrator ini'
                        }
                        onClick={confirmedStaffHandler({ kind: 'STATUS', action: row.active ? 'Nonaktifkan akun Administrator' : 'Aktifkan kembali akun Administrator', target: row.linked_entity_id ?? row.user_id, tone: row.active ? 'destructive' : 'warning' }, () => handleToggleAdminStatus(row))}
                      >
                        <Power className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{row.active ? 'Nonaktifkan' : 'Aktifkan'}</span>
                      </Button>
                    </TableActionGroup>
                  );
                },
              },
            ]}
          />
        )}
      </Card>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:px-5">
          <div className="flex items-center gap-2">
            <Monitor className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
            <div>
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Sesi Aktif Lintas Perangkat ({sessionsTotal || activeSessions.length})
              </h2>
              <p className="text-xs text-[var(--fg-muted)]">
                Cocokkan akun, perangkat dan waktu sesi sebelum mencabut akses. Untuk siswa, pilih hanya satu sesi yang sudah diverifikasi dan pastikan ujian serta pemindahan perangkat tidak aktif.
              </p>
            </div>
          </div>
          <LiveRefreshButton loading={loading} onClick={() => void loadAccounts()} label="Muat Ulang" />
        </div>
        <div className="grid grid-cols-1 gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40 px-4 py-2.5 text-xs sm:grid-cols-3 sm:px-5">
          <div className="space-y-1">
            <Label htmlFor={`${idField}-sess-role`}>Filter Peran Sesi</Label>
            <Select
              id={`${idField}-sess-role`}
              value={sessionRoleFilter}
              onChange={(e) =>
                setSessionRoleFilter(
                  e.target.value as 'ALL' | 'ADMIN' | 'GURU' | 'PENGAWAS' | 'SISWA'
                )
              }
            >
              <option value="ALL">Semua Peran</option>
              <option value="SISWA">SISWA (SAS Tunggal)</option>
              <option value="GURU">GURU (Multi-Sesi Staf)</option>
              <option value="PENGAWAS">PENGAWAS (Multi-Sesi Staf)</option>
              <option value="ADMIN">ADMIN (Multi-Sesi Staf)</option>
            </Select>
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={`${idField}-sess-search`}>Cari Nama, ID Entitas, Perangkat, atau IP</Label>
            <Input
              id={`${idField}-sess-search`}
              type="search"
              placeholder="Ketik nama, ID, kelas, atau perangkat..."
              value={sessionSearch}
              onChange={(e) => setSessionSearch(e.target.value)}
            />
          </div>
        </div>
        {activeSessions.length === 0 ? (
          <div className="p-4">
            <Alert variant="info">
              Belum ada data sesi aktif terperinci sesuai filter saat ini.
            </Alert>
          </div>
        ) : (
          <>
            <ResponsiveDataTable
              caption="Daftar sesi aktif multi-perangkat KUSUMA ASSESSMENT"
              rows={activeSessions}
              getRowKey={(s) => s.session_id}
              columns={[
                {
                  key: 'user',
                  header: 'Akun, Peran & Kebijakan Sesi',
                  isRowHeader: true,
                  render: (s) => {
                    const effectiveRole = s.app_role || 'SISWA';
                    const isSas = effectiveRole === 'SISWA' || s.policy_label === 'SAS Tunggal';
                    return (
                      <div className="space-y-0.5 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-[var(--fg-primary)]">
                            {s.display_name || s.linked_entity_id || s.user_id}
                          </span>
                          <Badge variant="brand">{effectiveRole}</Badge>
                          <Badge variant={isSas ? 'warning' : 'info'}>
                            {s.policy_label || (isSas ? 'SAS Tunggal' : 'Multi-Sesi Staf')}
                          </Badge>
                          {s.kelas && <Badge variant="neutral">{s.kelas}</Badge>}
                        </div>
                        <p className="font-mono text-[10px] text-[var(--fg-muted)]">
                          {s.linked_entity_id ? `${s.linked_entity_id} · ` : ''}
                          {s.session_id}
                        </p>
                      </div>
                    );
                  },
                },
                {
                  key: 'device',
                  header: 'Perangkat & IP',
                  render: (s) => (
                    <div className="space-y-0.5 text-xs">
                      <p className="font-medium text-[var(--fg-primary)]">
                        {(s.app_role === 'SISWA' ? s.client_type : s.device_label || s.device_id || s.client_type) || 'Peramban Web'}
                      </p>
                      {s.app_role !== 'SISWA' && <p className="font-mono text-[11px] text-[var(--fg-muted)]">{s.ip_address || 'IP internal'}</p>}
                    </div>
                  ),
                },
                {
                  key: 'seen',
                  header: 'Aktif Terakhir',
                  render: (s) => (
                    <span className="text-xs text-[var(--fg-secondary)]">
                      {formatDateId(s.last_seen_at || s.created_at)}
                    </span>
                  ),
                },
                {
                  key: 'actions',
                  header: 'Tindakan Sesi',
                  headerClassName: 'text-right',
                  cellClassName: 'text-right',
                  render: (s) => (
                    <TableActionGroup>
                      {s.app_role === 'SISWA' && <Button type="button" size="xs" variant="outline" onClick={() =>
                        setDeviceAccount({ userId: s.user_id, name: s.display_name || s.linked_entity_id || 'Siswa' })}>Sesi &amp; Perangkat</Button>}
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={submitting}
                        onClick={confirmedStaffHandler(
                          {
                            kind: 'STATUS',
                            action: 'Cabut satu sesi aktif perangkat ini',
                            target: `${s.display_name || s.linked_entity_id || s.user_id} (${s.device_id ?? 'sesi'})`,
                            tone: 'warning',
                            consequences: [
                              'Token sesi pada perangkat terpilih dihentikan seketika.',
                              'Jawaban ujian atau data yang sudah tersimpan di server/perangkat tidak dihapus.',
                            ],
                          },
                          () => handleRevokeSession(s, false)
                        )}
                      >
                        <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Cabut Sesi Ini</span>
                      </Button>
                      {s.app_role !== 'SISWA' && <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={submitting}
                        className="text-[var(--status-danger)]"
                        onClick={confirmedStaffHandler(
                          {
                            kind: 'STATUS',
                            action: 'Cabut seluruh sesi aktif akun ini',
                            target: s.display_name || s.linked_entity_id || s.user_id,
                            tone: 'destructive',
                            consequences: [
                              'Semua sesi login akun ini di semua perangkat diputus seketika.',
                              'Jawaban ujian atau data yang telah tersimpan di server tetap aman.',
                            ],
                          },
                          () => handleRevokeSession(s, true)
                        )}
                      >
                        <span>Cabut Semua</span>
                      </Button>}
                    </TableActionGroup>
                  ),
                },
              ]}
            />
            {sessionsHasMore && (
              <div className="flex justify-center border-t border-[var(--border-subtle)] p-3">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  loading={loadingMoreSessions}
                  onClick={() => void handleLoadMoreSessions()}
                >
                  Muat Sesi Berikutnya
                </Button>
              </div>
            )}
          </>
        )}
      </Card>

      <NativeDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        title="Tambah Administrator Sekolah Baru"
        description="Akun Administrator baru mendapat hak penuh pengelolaan ujian, siswa, pengawas, dan hasil."
      >
        <form onSubmit={scopedFormHandler({ action: 'Terbitkan akun Administrator', target: fEntityId.trim() || 'Administrator baru' }, handleCreateAdmin)} className="space-y-3.5">
          <div className="space-y-1">
            <Label htmlFor={idField} requiredMark>
              ID Administrator
            </Label>
            <Input
              id={idField}
              required
              placeholder="Contoh: ADM-MLATI-01"
              value={fEntityId}
              onChange={(e) => setFEntityId(e.target.value)}
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor={namaField} requiredMark>
              Nama Lengkap
            </Label>
            <Input
              id={namaField}
              required
              placeholder="Contoh: Operator Utama Ujian"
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
              placeholder="Contoh: adm-mlati-01"
              value={fUsername}
              onChange={(e) => setFUsername(e.target.value)}
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor={emailField}>Email Login Resmi (Opsional)</Label>
            <Input
              id={emailField}
              type="email"
              placeholder="Kosongkan agar dibuat otomatis (@admin.mas.sman1mlati.local)"
              value={fEmail}
              onChange={(e) => setFEmail(e.target.value)}
            />
          </div>

          <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor={passField} requiredMark>
                Kata Sandi Awal
              </Label>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setFPassword(generateCompliantTemporaryPassword('AdmV4'))}
              >
                Buat PIN Acak
              </Button>
            </div>
            <Input
              id={passField}
              required
              value={fPassword}
              onChange={(e) => setFPassword(e.target.value)}
            />
            <label
              htmlFor={mustChangeField}
              className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]"
            >
              <input
                id={mustChangeField}
                type="checkbox"
                checked={fMustChange}
                onChange={(e) => setFMustChange(e.target.checked)}
              />
              <span>Wajibkan penggantian kata sandi saat login pertama.</span>
            </label>
          </div>

          <label
            htmlFor={confirmField}
            className="flex items-start gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-xs text-[var(--fg-secondary)]"
          >
            <input
              id={confirmField}
              type="checkbox"
              required
              checked={fConfirmed}
              onChange={(e) => setFConfirmed(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              Saya memastikan akun Administrator ini diberikan hanya kepada petugas berwenang SMA Negeri 1 Mlati.
            </span>
          </label>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={submitting} disabled={!fConfirmed}>
              Daftarkan Administrator
            </Button>
          </div>
        </form>
      </NativeDialog>

      {deviceAccount && <AdminExamDevicesDialog key={deviceAccount.userId} accessToken={accessToken}
        targetUserId={deviceAccount.userId} targetName={deviceAccount.name} onClose={() => setDeviceAccount(null)} />}

      <NativeDialog
        open={Boolean(resetTarget)}
        onOpenChange={(open) => !open && setResetTarget(null)}
        title={`Reset Sandi Administrator — ${resetTarget?.linked_entity_id ?? ''}`}
        description="Kata sandi lama akan langsung tidak berlaku dan akun wajib mengganti sandi setelah masuk."
      >
        <form onSubmit={scopedFormHandler({ action: 'Reset sandi Administrator', target: resetTarget?.linked_entity_id ?? 'Administrator' }, handleResetCredential)} className="space-y-3.5">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor={resetPassField} requiredMark>
                Kata Sandi Sementara Baru
              </Label>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setResetPassword(generateCompliantTemporaryPassword('AdmV4'))}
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
              Konfirmasi Reset Sandi
            </Button>
          </div>
        </form>
      </NativeDialog>
    </div>
  );
};
