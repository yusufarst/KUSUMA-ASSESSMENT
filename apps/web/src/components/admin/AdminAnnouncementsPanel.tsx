import React, { useCallback, useEffect, useId, useState } from 'react';
import { Bell, CheckCircle2, Pencil, Plus, Send, Archive } from 'lucide-react';
import { confirmedStaffHandler, scopedFormHandler } from '@/lib/acx/acxClient';
import { AdminFeedbackBanner, LiveRefreshButton, TableActionGroup } from '@/components/admin/AdminSharedHelpers';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import {
  extractAdminErrorInfo,
  listAdminAnnouncementsRpc,
  setAdminAnnouncementStatusRpc,
  upsertAdminAnnouncementRpc,
  type AdminAnnouncementRecord,
  type AnnouncementSeverity,
  type AnnouncementStatus,
  type AnnouncementTargetRole,
} from '@/lib/adminApi';

const ALL_ROLES: AnnouncementTargetRole[] = ['SISWA', 'GURU', 'PENGAWAS', 'ADMIN'];

export const AdminAnnouncementsPanel: React.FC<{ accessToken: string }> = ({ accessToken }) => {
  const [items, setItems] = useState<AdminAnnouncementRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<AdminAnnouncementRecord | null>(null);
  const [title, setTitle] = useState('');
  const [bodyText, setBodyText] = useState('');
  const [severity, setSeverity] = useState<AnnouncementSeverity>('INFO');
  const [status, setStatus] = useState<AnnouncementStatus>('DRAFT');
  const [targetRoles, setTargetRoles] = useState<AnnouncementTargetRole[]>(['SISWA']);
  const [startsAt, setStartsAt] = useState('');
  const [expiresAt, setExpiresAt] = useState('');

  const baseId = useId();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await listAdminAnnouncementsRpc(accessToken, { limit: 100 });
      setItems(res.items);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setLoading(false);
    }
  }, [accessToken]);

  useEffect(() => {
    void load();
  }, [load]);

  const openCreate = () => {
    setEditing(null);
    setTitle('');
    setBodyText('');
    setSeverity('INFO');
    setStatus('PUBLISHED');
    setTargetRoles(['SISWA']);
    setStartsAt('');
    setExpiresAt('');
    setDialogOpen(true);
  };

  const openEdit = (item: AdminAnnouncementRecord) => {
    setEditing(item);
    setTitle(item.title);
    setBodyText(item.body_text);
    setSeverity(item.severity);
    setStatus(item.status);
    setTargetRoles(item.target_roles.length > 0 ? item.target_roles : ['SISWA']);
    setStartsAt(item.starts_at ? item.starts_at.slice(0, 16) : '');
    setExpiresAt(item.expires_at ? item.expires_at.slice(0, 16) : '');
    setDialogOpen(true);
  };

  const toggleRole = (role: AnnouncementTargetRole) => {
    setTargetRoles((prev) =>
      prev.includes(role)
        ? prev.length > 1
          ? prev.filter((r) => r !== role)
          : prev
        : [...prev, role]
    );
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      await upsertAdminAnnouncementRpc(accessToken, {
        id: editing?.id ?? null,
        title: title.trim(),
        bodyText: bodyText.trim(),
        severity,
        targetRoles,
        status,
        startsAt: startsAt ? new Date(startsAt).toISOString() : null,
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
        expectedUpdatedAt: editing?.updated_at ?? null,
      });
      setDialogOpen(false);
      setFeedbackSuccess(
        editing ? `Pengumuman "${title.trim()}" berhasil diperbarui.` : `Pengumuman "${title.trim()}" berhasil dibuat.`
      );
      await load();
    } catch (err) {
      const info = extractAdminErrorInfo(err);
      setFeedbackError({
        title: info.title,
        hint: info.title.includes('CONCURRENT_MODIFICATION')
          ? 'Pengumuman diubah sesi Admin lain. Klik Muat Ulang sebelum menyimpan ulang.'
          : info.hint,
      });
    } finally {
      setSaving(false);
    }
  };

  const handleStatusChange = async (item: AdminAnnouncementRecord, nextStatus: AnnouncementStatus) => {
    if (saving) return;
    setSaving(true);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      await setAdminAnnouncementStatusRpc(accessToken, {
        id: item.id,
        status: nextStatus,
        expectedUpdatedAt: item.updated_at,
      });
      setFeedbackSuccess(`Status pengumuman "${item.title}" diubah menjadi ${nextStatus}.`);
      await load();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSaving(false);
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

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:px-5">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
            <div>
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Pengumuman Resmi Sekolah ({items.length})
              </h2>
              <p className="text-xs text-[var(--fg-muted)]">
                Ditampilkan sebagai teks polos di Beranda peran sasaran dan tidak pernah mengganggu layar ujian aktif.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <LiveRefreshButton loading={loading} onClick={() => void load()} />
            <Button type="button" size="sm" variant="primary" onClick={openCreate}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Buat Pengumuman</span>
            </Button>
          </div>
        </div>

        <div className="border-b border-[var(--border-subtle)] px-4 py-2.5 sm:px-5">
          <Alert variant="info">
            Pengumuman menggunakan cache 30 detik di server (maks. 2 banner teratas per dasbor) tanpa polling otomatis.
          </Alert>
        </div>

        {items.length === 0 ? (
          <div className="p-4">
            <GuidedEmptyState
              title="Belum ada pengumuman sekolah"
              explanation="Buat pengumuman resmi untuk menginformasikan jadwal atau tata tertib kepada siswa/guru/pengawas."
              actionLabel="Buat Pengumuman Baru"
              onAction={openCreate}
            />
          </div>
        ) : (
          <ResponsiveDataTable
            caption="Daftar pengumuman resmi sekolah"
            rows={items}
            getRowKey={(r) => r.id}
            enableSorting
            columns={[
              {
                key: 'title',
                header: 'Judul & Isi Ringkas',
                isRowHeader: true,
                essential: true,
                sortValue: (r) => r.title,
                render: (r) => (
                  <div className="space-y-0.5 text-xs">
                    <p className="font-semibold text-[var(--fg-primary)]">{r.title}</p>
                    <p className="line-clamp-2 text-[var(--fg-secondary)]">{r.body_text}</p>
                  </div>
                ),
              },
              {
                key: 'severity',
                header: 'Prioritas',
                sortValue: (r) => r.severity,
                render: (r) => (
                  <Badge
                    variant={
                      r.severity === 'URGENT' ? 'danger' : r.severity === 'IMPORTANT' ? 'warning' : 'info'
                    }
                  >
                    {r.severity}
                  </Badge>
                ),
              },
              {
                key: 'roles',
                header: 'Sasaran Peran',
                render: (r) => (
                  <div className="flex flex-wrap gap-1">
                    {r.target_roles.map((role) => (
                      <Badge key={role} variant="neutral">
                        {role}
                      </Badge>
                    ))}
                  </div>
                ),
              },
              {
                key: 'status',
                header: 'Status',
                sortValue: (r) => r.status,
                render: (r) => (
                  <Badge
                    variant={r.status === 'PUBLISHED' ? 'success' : r.status === 'DRAFT' ? 'warning' : 'neutral'}
                    dot
                  >
                    {r.status}
                  </Badge>
                ),
              },
              {
                key: 'actions',
                header: 'Aksi',
                essential: true,
                headerClassName: 'text-right',
                cellClassName: 'text-right',
                render: (r) => (
                  <TableActionGroup>
                    <Button type="button" size="xs" variant="outline" onClick={() => openEdit(r)}>
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Sunting</span>
                    </Button>
                    {r.status !== 'PUBLISHED' && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={saving}
                        onClick={confirmedStaffHandler(
                          { kind: 'STATUS', action: 'Tayangkan pengumuman sekolah', target: r.title },
                          () => handleStatusChange(r, 'PUBLISHED')
                        )}
                      >
                        <Send className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Tayangkan</span>
                      </Button>
                    )}
                    {r.status !== 'ARCHIVED' && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={saving}
                        onClick={confirmedStaffHandler(
                          { kind: 'STATUS', action: 'Arsipkan pengumuman sekolah', target: r.title },
                          () => handleStatusChange(r, 'ARCHIVED')
                        )}
                      >
                        <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Arsip</span>
                      </Button>
                    )}
                  </TableActionGroup>
                ),
              },
            ]}
          />
        )}
      </Card>

      <NativeDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        title={editing ? 'Sunting Pengumuman Sekolah' : 'Buat Pengumuman Sekolah'}
        description="Isi pengumuman disimpan sebagai teks polos (tanpa HTML) dan hanya muncul pada dasbor non-ujian."
      >
        <form
          onSubmit={scopedFormHandler(
            {
              action: editing ? 'Perbarui pengumuman sekolah' : 'Terbitkan pengumuman sekolah',
              target: title.trim() || 'Pengumuman sekolah',
            },
            handleSave
          )}
          className="space-y-3.5 text-xs"
        >
          <div className="space-y-1">
            <Label htmlFor={`${baseId}-title`} requiredMark>
              Judul Pengumuman
            </Label>
            <Input
              id={`${baseId}-title`}
              required
              maxLength={140}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Contoh: Jadwal Susulan Hari Senin Pukul 08.00 WIB"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor={`${baseId}-body`} requiredMark>
              Isi Pesan (Teks Polos)
            </Label>
            <textarea
              id={`${baseId}-body`}
              required
              rows={4}
              maxLength={1500}
              value={bodyText}
              onChange={(e) => setBodyText(e.target.value)}
              placeholder="Tuliskan informasi resmi secara ringkas dan jelas..."
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--fg-primary)] focus:border-[var(--brand-primary)] focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-sev`}>Tingkat Prioritas</Label>
              <Select
                id={`${baseId}-sev`}
                value={severity}
                onChange={(e) => setSeverity(e.target.value as AnnouncementSeverity)}
              >
                <option value="INFO">INFO (Informasi Biasa)</option>
                <option value="IMPORTANT">IMPORTANT (Penting)</option>
                <option value="URGENT">URGENT (Mendesak)</option>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-st`}>Status Tayang</Label>
              <Select
                id={`${baseId}-st`}
                value={status}
                onChange={(e) => setStatus(e.target.value as AnnouncementStatus)}
              >
                <option value="DRAFT">DRAFT (Belum Ditayangkan)</option>
                <option value="PUBLISHED">PUBLISHED (Ditayangkan)</option>
                <option value="ARCHIVED">ARCHIVED (Arsip)</option>
              </Select>
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="block font-medium text-[var(--fg-primary)]">Peran Sasaran (min. 1)</span>
            <div className="flex flex-wrap gap-2">
              {ALL_ROLES.map((r) => (
                <label
                  key={r}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-subtle)] px-2.5 py-1.5"
                >
                  <input
                    type="checkbox"
                    checked={targetRoles.includes(r)}
                    onChange={() => toggleRole(r)}
                  />
                  <span>{r}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-start`}>Mulai Tayang (Opsional)</Label>
              <Input
                id={`${baseId}-start`}
                type="datetime-local"
                value={startsAt}
                onChange={(e) => setStartsAt(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-exp`}>Kedaluwarsa (Opsional)</Label>
              <Input
                id={`${baseId}-exp`}
                type="datetime-local"
                value={expiresAt}
                onChange={(e) => setExpiresAt(e.target.value)}
              />
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={saving}>
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Simpan Pengumuman</span>
            </Button>
          </div>
        </form>
      </NativeDialog>
    </div>
  );
};
