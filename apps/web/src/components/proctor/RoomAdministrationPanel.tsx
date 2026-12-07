import React, { useCallback, useEffect, useId, useState } from 'react';
import { AlertTriangle, CheckCircle2, ClipboardList, FileText, Plus, Printer, QrCode, Search, Trash2 } from 'lucide-react';
import { confirmedStaffHandler, scopedFormHandler } from '@/lib/acx/acxClient';
import {
  appendRoomMinutesAddendumRpc,
  getRoomBapDraftRpc,
  staffVerifyAttendanceQrRpc,
  staffVerifySubmissionReceiptRpc,
  type RoomBapDraftResponse,
  type SubmissionReceiptVerificationResponse,
} from '@/lib/sl10GovernanceApi';
import { AdminFeedbackBanner, LiveRefreshButton } from '@/components/admin/AdminSharedHelpers';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import { AccessibleTabs } from '@/components/ui/tabs';
import {
  archiveRoomIncidentRpc,
  extractAdminErrorInfo,
  fetchRoomAdminBundleRpc,
  upsertRoomAttendanceRpc,
  upsertRoomIncidentRpc,
  upsertRoomMinutesRpc,
  type ManualAttendanceStatus,
  type RoomAdminBundlePayload,
  type RoomAttendanceRecord,
  type RoomIncidentRecord,
} from '@/lib/adminApi';

export interface RoomAdministrationPanelProps {
  accessToken: string;
  sesiId: string;
  ruangId: string;
  roomLabel: string;
}

type AdminRoomTab = 'attendance' | 'incidents' | 'minutes';

const MANUAL_ATTENDANCE_OPTIONS: ReadonlyArray<{ value: ManualAttendanceStatus; label: string }> = [
  { value: 'BELUM_DIKONFIRMASI', label: 'Belum Dikonfirmasi' },
  { value: 'HADIR', label: 'Hadir' },
  { value: 'ALPA', label: 'Alpa' },
  { value: 'SAKIT', label: 'Sakit' },
  { value: 'IZIN', label: 'Izin' },
  { value: 'TERLAMBAT', label: 'Terlambat' },
  { value: 'SUSULAN', label: 'Susulan' },
];

/**
 * FD-PGW-02 / FD-PGW-03: Digital Proctor Room Administration (Attendance, Room Incidents, Minutes/Berita Acara).
 * Strictly separates live `observed_exam_status` from `manual_status` and enforces OCC versioning.
 */
export const RoomAdministrationPanel: React.FC<RoomAdministrationPanelProps> = ({
  accessToken,
  sesiId,
  ruangId,
  roomLabel,
}) => {
  const [activeTab, setActiveTab] = useState<AdminRoomTab>('attendance');
  const [bundle, setBundle] = useState<RoomAdminBundlePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);

  // Minutes & handover state
  const [roomCondition, setRoomCondition] = useState('TERTIB');
  const [generalNotes, setGeneralNotes] = useState('');
  const [proctorOverride, setProctorOverride] = useState('');
  const [handoverFrom, setHandoverFrom] = useState('');
  const [handoverTo, setHandoverTo] = useState('');
  const [handoverSummary, setHandoverSummary] = useState('');

  // Incident modal state
  const [incidentOpen, setIncidentOpen] = useState(false);
  const [editingIncident, setEditingIncident] = useState<RoomIncidentRecord | null>(null);
  const [incCategory, setIncCategory] = useState('TEKNIS_PERANGKAT');
  const [incSeverity, setIncSeverity] = useState('RINGAN');
  const [incStudent, setIncStudent] = useState('');
  const [incDescription, setIncDescription] = useState('');
  const [incResolution, setIncResolution] = useState('');

  // SL10 RC8 Wave 3 state: attendance QR, minutes addendum, BAP draft, receipt verification
  const [qrPayloadInput, setQrPayloadInput] = useState('');
  const [addendumNote, setAddendumNote] = useState('');
  const [bapDraft, setBapDraft] = useState<RoomBapDraftResponse | null>(null);
  const [receiptCodeInput, setReceiptCodeInput] = useState('');
  const [receiptVerifyResult, setReceiptVerifyResult] = useState<SubmissionReceiptVerificationResponse | null>(null);

  const baseId = useId();

  const loadBundle = useCallback(async () => {
    if (!sesiId || !ruangId) return;
    setLoading(true);
    setFeedbackError(null);
    try {
      const res = await fetchRoomAdminBundleRpc(accessToken, sesiId, ruangId);
      setBundle(res);
      setRoomCondition(res.minutes?.room_condition ?? 'TERTIB');
      setGeneralNotes(res.minutes?.general_notes ?? '');
      setProctorOverride(res.minutes?.proctor_names_override ?? '');
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setLoading(false);
    }
  }, [accessToken, ruangId, sesiId]);

  useEffect(() => {
    void loadBundle();
  }, [loadBundle]);

  const handleAttendanceUpdate = async (
    row: RoomAttendanceRecord,
    nextStatus: ManualAttendanceStatus,
    noteText?: string
  ) => {
    if (busy) return;
    setBusy(true);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      await upsertRoomAttendanceRpc(accessToken, {
        sesiId,
        pesertaId: row.peserta_id,
        manualStatus: nextStatus,
        note: noteText ?? row.note,
      });
      setFeedbackSuccess(`Kehadiran manual ${row.nama} diperbarui menjadi ${nextStatus}.`);
      await loadBundle();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveMinutes = async (finalize: boolean) => {
    if (busy) return;
    setBusy(true);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      await upsertRoomMinutesRpc(accessToken, {
        sesiId,
        ruangId,
        roomCondition,
        generalNotes: generalNotes.trim(),
        proctorNamesOverride: proctorOverride.trim(),
        finalize,
        expectedVersion: bundle?.minutes?.version ?? null,
      });
      setFeedbackSuccess(
        finalize
          ? `Berita Acara ruang ${roomLabel} berhasil difinalisasi.`
          : `Draf Berita Acara ruang ${roomLabel} berhasil disimpan.`
      );
      await loadBundle();
    } catch (err) {
      const info = extractAdminErrorInfo(err);
      const rawCode = String((err as { code?: unknown } | null)?.code ?? '');
      const isLocked = info.title.includes('MINUTES_FINALIZED_LOCKED') || rawCode === 'MINUTES_FINALIZED_LOCKED';
      setFeedbackError({
        title: isLocked ? 'Berita Acara sudah difinalisasi dan terkunci.' : info.title,
        hint: isLocked
          ? 'Gunakan formulir Adendum Berita Acara di bawah jika perlu menambahkan catatan susulan.'
          : info.title.includes('CONCURRENT_MODIFICATION')
            ? 'Berita Acara telah diperbarui sesi lain. Tekan Muat Ulang terlebih dahulu.'
            : info.hint,
      });
      if (isLocked) void loadBundle();
    } finally {
      setBusy(false);
    }
  };

  const handleAppendAddendum = async () => {
    if (busy || addendumNote.trim().length < 3) {
      setFeedbackError({
        title: 'Catatan adendum terlalu singkat.',
        hint: 'Masukkan catatan adendum minimal 3 karakter sebelum menyimpan.',
      });
      return;
    }
    setBusy(true);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      await appendRoomMinutesAddendumRpc(accessToken, {
        sesiId,
        ruangId,
        addendumNote: addendumNote.trim(),
      });
      setAddendumNote('');
      setFeedbackSuccess(`Adendum Berita Acara ruang ${roomLabel} berhasil ditambahkan secara append-only.`);
      await loadBundle();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLoadBapDraft = async () => {
    if (busy) return;
    setBusy(true);
    setFeedbackError(null);
    try {
      const draft = await getRoomBapDraftRpc(accessToken, { sesiId, ruangId });
      setBapDraft(draft);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyReceiptCode = async () => {
    const code = receiptCodeInput.trim().toUpperCase();
    if (!code || busy) return;
    setBusy(true);
    setFeedbackError(null);
    setReceiptVerifyResult(null);
    try {
      const res = await staffVerifySubmissionReceiptRpc(accessToken, code);
      setReceiptVerifyResult(res);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyAttendanceQr = async () => {
    const payload = qrPayloadInput.trim();
    if (!payload || busy) return;
    setBusy(true);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      const res = await staffVerifyAttendanceQrRpc(accessToken, {
        sesiId,
        ruangId,
        qrPayload: payload,
      });
      setQrPayloadInput('');
      setFeedbackSuccess(
        `Kehadiran ${res.nama || res.id_siswa || res.peserta_id || 'peserta'} terverifikasi via QR (${res.manual_status || 'HADIR'}).`
      );
      await loadBundle();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setBusy(false);
    }
  };

  const openNewIncident = () => {
    setEditingIncident(null);
    setIncCategory('TEKNIS_PERANGKAT');
    setIncSeverity('RINGAN');
    setIncStudent('');
    setIncDescription('');
    setIncResolution('');
    setIncidentOpen(true);
  };

  const openEditIncident = (inc: RoomIncidentRecord) => {
    setEditingIncident(inc);
    setIncCategory(inc.category);
    setIncSeverity(inc.severity);
    setIncStudent(inc.affected_id_siswa ?? '');
    setIncDescription(inc.description);
    setIncResolution(inc.resolution);
    setIncidentOpen(true);
  };

  const handleSaveIncident = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      await upsertRoomIncidentRpc(accessToken, {
        id: editingIncident?.id ?? null,
        sesiId,
        ruangId,
        category: incCategory,
        severity: incSeverity,
        affectedIdSiswa: incStudent.trim() || null,
        description: incDescription.trim(),
        resolution: incResolution.trim(),
        expectedVersion: editingIncident?.version ?? null,
      });
      setIncidentOpen(false);
      setFeedbackSuccess(editingIncident ? 'Catatan kejadian ruang diperbarui.' : 'Kejadian ruang dicatat.');
      await loadBundle();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setBusy(false);
    }
  };

  const handleArchiveIncident = async (inc: RoomIncidentRecord) => {
    if (busy) return;
    setBusy(true);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      await archiveRoomIncidentRpc(accessToken, inc.id, inc.version);
      setFeedbackSuccess('Catatan kejadian ruang diarsipkan.');
      await loadBundle();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
        <div className="flex items-center gap-2">
          <ClipboardList className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
              Administrasi Ruang Digital — {roomLabel}
            </h2>
            <p className="text-xs text-[var(--fg-muted)]">
              Daftar hadir manual terpisah dari status sistem, kejadian ruang, dan Berita Acara (OCC).
            </p>
          </div>
        </div>
        <LiveRefreshButton loading={loading} onClick={() => void loadBundle()} />
      </div>

      <div className="p-4 space-y-4">
        <AdminFeedbackBanner
          successMessage={feedbackSuccess}
          errorInfo={feedbackError}
          onDismiss={() => {
            setFeedbackSuccess(null);
            setFeedbackError(null);
          }}
        />

        <AccessibleTabs<AdminRoomTab>
          ariaLabel="Subbagian administrasi ruang"
          activeTab={activeTab}
          onTabChange={setActiveTab}
          options={[
            { id: 'attendance', label: 'Daftar Hadir', badge: bundle?.attendance.length ?? 0 },
            { id: 'incidents', label: 'Kejadian Ruang', badge: bundle?.incidents.length ?? 0 },
            { id: 'minutes', label: 'Berita Acara', icon: <FileText className="h-3.5 w-3.5" aria-hidden="true" /> },
          ]}
        />

        {activeTab === 'attendance' && (
          <div className="space-y-3">
            <Alert variant="info">
              Status <strong>Kehadiran Manual</strong> tidak pernah menimpa status ujian server (<code>observed_exam_status</code>). Jika terjadi ketidaksesuaian (misal ditandai ALPA padahal peserta aktif mengerjakan), tanda konflik ditampilkan otomatis.
            </Alert>
            <div className="flex flex-wrap items-end gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5">
              <div className="min-w-[220px] flex-1 space-y-1">
                <Label htmlFor={`${baseId}-att-qr`}>Verifikasi QR Kehadiran Ruang (Opsional)</Label>
                <Input
                  id={`${baseId}-att-qr`}
                  value={qrPayloadInput}
                  onChange={(e) => setQrPayloadInput(e.target.value)}
                  placeholder="Tempel/pindai muatan QR kehadiran siswa..."
                />
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || !qrPayloadInput.trim()}
                onClick={confirmedStaffHandler(
                  { kind: 'EDIT', action: 'Verifikasi QR kehadiran peserta', target: roomLabel },
                  handleVerifyAttendanceQr
                )}
              >
                <QrCode className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                <span>Verifikasi QR</span>
              </Button>
            </div>
            {(bundle?.attendance.length ?? 0) === 0 ? (
              <GuidedEmptyState
                title="Belum ada peserta terdaftar pada ruang ini"
                explanation="Muat ulang data atau pastikan sesi/ruang yang dipilih tepat."
                actionLabel="Muat Ulang"
                onAction={() => void loadBundle()}
              />
            ) : (
              <ResponsiveDataTable
                caption="Daftar hadir peserta ruang ujian"
                rows={bundle?.attendance ?? []}
                getRowKey={(r) => r.peserta_id}
                columns={[
                  {
                    key: 'student',
                    header: 'Peserta',
                    isRowHeader: true,
                    render: (r) => (
                      <div className="text-xs">
                        <p className="font-semibold text-[var(--fg-primary)]">{r.nama}</p>
                        <p className="text-[11px] text-[var(--fg-muted)]">
                          NIS {r.nis} · {r.kelas} · {r.mapel}
                        </p>
                      </div>
                    ),
                  },
                  {
                    key: 'observed',
                    header: 'Status Sistem',
                    render: (r) => (
                      <div className="flex flex-wrap items-center gap-1">
                        <Badge variant={r.observed_exam_status === 'IN_PROGRESS' ? 'info' : r.observed_exam_status === 'SUBMITTED' ? 'success' : 'neutral'}>
                          {r.observed_exam_status}
                        </Badge>
                        {r.reconciliation_conflict && (
                          <Badge variant="danger">
                            <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                            <span>Konflik Kehadiran</span>
                          </Badge>
                        )}
                      </div>
                    ),
                  },
                  {
                    key: 'manual',
                    header: 'Status Kehadiran Manual',
                    render: (r) => (
                      <div className="flex flex-wrap items-center gap-2">
                        <Select
                          aria-label={`Kehadiran manual ${r.nama}`}
                          value={r.manual_status}
                          disabled={busy}
                          onChange={(e) =>
                            void handleAttendanceUpdate(r, e.target.value as ManualAttendanceStatus)
                          }
                          className="h-8 min-w-[165px] text-xs"
                        >
                          {MANUAL_ATTENDANCE_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </Select>
                        {r.correction_count > 0 && (
                          <Badge variant="neutral">Revisi {r.correction_count}×</Badge>
                        )}
                      </div>
                    ),
                  },
                ]}
              />
            )}

            {(bundle?.attendance_history.length ?? 0) > 0 && (
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-3 text-xs">
                <p className="font-semibold text-[var(--fg-primary)]">
                  Riwayat Koreksi Kehadiran Terbaru ({bundle!.attendance_history.length})
                </p>
                <ul className="mt-1.5 max-h-32 space-y-1 overflow-auto text-[11px] text-[var(--fg-secondary)]">
                  {bundle!.attendance_history.slice(0, 15).map((h) => (
                    <li key={h.id}>
                      {new Date(h.created_at).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB · {h.previous_status} &rarr;{' '}
                      <strong>{h.new_status}</strong> ({h.actor_role})
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {activeTab === 'incidents' && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-[var(--fg-secondary)]">
                Catat kendala teknis atau ketertiban selama sesi berlangsung di ruang {roomLabel}.
              </p>
              <Button type="button" size="xs" variant="primary" onClick={openNewIncident}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Catat Kejadian Baru</span>
              </Button>
            </div>
            {(bundle?.incidents.length ?? 0) === 0 ? (
              <GuidedEmptyState
                title="Tidak ada catatan kejadian ruang"
                explanation="Gunakan tombol Catat Kejadian Baru apabila terdapat gangguan listrik, jaringan, atau ketertiban ruang."
                actionLabel="Catat Kejadian Baru"
                onAction={openNewIncident}
              />
            ) : (
              <div className="space-y-2">
                {bundle!.incidents.map((inc) => (
                  <div
                    key={inc.id}
                    className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-[var(--border-subtle)] p-3 text-xs"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="info">{inc.category}</Badge>
                        <Badge variant={inc.severity === 'BERAT' ? 'danger' : inc.severity === 'SEDANG' ? 'warning' : 'neutral'}>
                          {inc.severity}
                        </Badge>
                        <Badge variant="neutral">v{inc.version}</Badge>
                        {inc.affected_id_siswa && <Badge variant="neutral">Siswa: {inc.affected_id_siswa}</Badge>}
                      </div>
                      <p className="font-medium text-[var(--fg-primary)]">{inc.description}</p>
                      {inc.resolution && (
                        <p className="text-[var(--fg-secondary)]">Tindak lanjut: {inc.resolution}</p>
                      )}
                    </div>
                    <div className="flex gap-1.5">
                      <Button type="button" size="xs" variant="outline" onClick={() => openEditIncident(inc)}>
                        Ubah
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="text-[var(--status-danger)]"
                        onClick={confirmedStaffHandler(
                          { kind: 'STATUS', action: 'Arsipkan kejadian ruang', target: inc.category, tone: 'warning' },
                          () => handleArchiveIncident(inc)
                        )}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Arsip</span>
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {activeTab === 'minutes' && (
          <div className="space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Badge variant={bundle?.minutes?.finalized_at ? 'success' : 'warning'} dot>
                  {bundle?.minutes?.finalized_at ? 'Difinalisasi' : 'Draf Belum Final'}
                </Badge>
                {bundle?.minutes && <Badge variant="neutral">Versi OCC: v{bundle.minutes.version}</Badge>}
              </div>
              <Button type="button" size="xs" variant="outline" onClick={() => window.print()}>
                <Printer className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Cetak Ringkasan</span>
              </Button>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`${baseId}-cond`}>Kondisi Pelaksanaan Ruang</Label>
                <Select
                  id={`${baseId}-cond`}
                  value={roomCondition}
                  onChange={(e) => setRoomCondition(e.target.value)}
                >
                  <option value="TERTIB">TERTIB &amp; LANCAR</option>
                  <option value="CATATAN_KEJADIAN">TERTIB DENGAN CATATAN KEJADIAN</option>
                  <option value="GANGGUAN_TEKNIS">TERDAPAT GANGGUAN TEKNIS</option>
                </Select>
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${baseId}-proc`}>Nama Pengawas Tercetak (Opsional Override)</Label>
                <Input
                  id={`${baseId}-proc`}
                  value={proctorOverride}
                  onChange={(e) => setProctorOverride(e.target.value)}
                  placeholder="Kosongkan untuk menggunakan daftar penugasan resmi"
                />
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${baseId}-notes`}>Catatan Umum Berita Acara</Label>
              <textarea
                id={`${baseId}-notes`}
                rows={4}
                value={generalNotes}
                onChange={(e) => setGeneralNotes(e.target.value)}
                placeholder="Tuliskan ringkasan pelaksanaan, jumlah peserta hadir, dan catatan penting lainnya..."
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--fg-primary)]"
              />
            </div>

            <details className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40 p-3">
              <summary className="cursor-pointer select-none font-semibold text-[var(--fg-primary)]">
                Catatan Serah Terima Pengawas (Opsional)
              </summary>
              <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={`${baseId}-ho-from`}>Pengawas Pemberi Tugas</Label>
                  <Input
                    id={`${baseId}-ho-from`}
                    value={handoverFrom}
                    onChange={(e) => setHandoverFrom(e.target.value)}
                    placeholder="Nama pengawas sebelumnya"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${baseId}-ho-to`}>Pengawas Penerima Tugas</Label>
                  <Input
                    id={`${baseId}-ho-to`}
                    value={handoverTo}
                    onChange={(e) => setHandoverTo(e.target.value)}
                    placeholder="Nama pengawas pengganti"
                  />
                </div>
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor={`${baseId}-ho-summary`}>Ringkasan Kondisi Ruang / Token / Kendala</Label>
                  <Input
                    id={`${baseId}-ho-summary`}
                    value={handoverSummary}
                    onChange={(e) => setHandoverSummary(e.target.value)}
                    placeholder="Contoh: 32 peserta aktif, 1 pindah perangkat selesai, ruang tertib"
                  />
                </div>
              </div>
              <div className="mt-2 flex justify-end">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!handoverFrom.trim() || !handoverTo.trim()}
                  onClick={() => {
                    const waktuWib = new Intl.DateTimeFormat('id-ID', {
                      dateStyle: 'short',
                      timeStyle: 'short',
                      timeZone: 'Asia/Jakarta',
                    }).format(new Date());
                    const entry = `[Serah Terima Pengawas · ${waktuWib} WIB] Dari: ${handoverFrom.trim()} -> Kepada: ${handoverTo.trim()}${handoverSummary.trim() ? ` | Catatan: ${handoverSummary.trim()}` : ''}`;
                    setGeneralNotes((prev) => (prev.trim() ? `${prev.trim()}\n${entry}` : entry));
                    setHandoverSummary('');
                  }}
                >
                  Sisipkan ke Berita Acara
                </Button>
              </div>
            </details>

            <div className="flex flex-wrap justify-between gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                loading={busy}
                onClick={() => void handleLoadBapDraft()}
              >
                <FileText className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                <span>Muat Draf BAP Server</span>
              </Button>
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  loading={busy}
                  disabled={Boolean(bundle?.minutes?.finalized_at)}
                  onClick={confirmedStaffHandler(
                    { kind: 'EDIT', action: 'Simpan draf Berita Acara ruang', target: roomLabel },
                    () => handleSaveMinutes(false)
                  )}
                >
                  Simpan Draf
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  loading={busy}
                  disabled={Boolean(bundle?.minutes?.finalized_at)}
                  onClick={confirmedStaffHandler(
                    {
                      kind: 'EDIT',
                      action: 'Finalisasi Berita Acara ruang ujian',
                      target: roomLabel,
                      consequences: [
                        'Berita Acara ditandai final di server dengan perlindungan konflik versi (OCC).',
                        'Ringkasan ini siap diverifikasi Administrator pada menu Cetak Dokumen.',
                      ],
                    },
                    () => handleSaveMinutes(true)
                  )}
                >
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Finalisasi Berita Acara</span>
                </Button>
              </div>
            </div>

            {bapDraft && (
              <Alert variant="info" title="Ringkasan Draf BAP Otoritatif Server">
                Hadir: {bapDraft.hadir_count ?? 0} · Tidak Hadir: {bapDraft.tidak_hadir_count ?? 0} · Terkumpul: {bapDraft.submitted_count ?? 0} · Insiden Ruang: {bapDraft.incident_count ?? 0}
                {bapDraft.draft_summary ? ` — ${bapDraft.draft_summary}` : ''}
              </Alert>
            )}

            {bundle?.minutes?.finalized_at && (
              <div className="space-y-2 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-3">
                <p className="font-semibold text-[var(--fg-primary)]">
                  Adendum Berita Acara (Tercatat Append-Only Setelah Finalisasi)
                </p>
                <div className="flex flex-wrap items-end gap-2">
                  <div className="min-w-[220px] flex-1 space-y-1">
                    <Label htmlFor={`${baseId}-addendum`}>Catatan Adendum Susulan</Label>
                    <Input
                      id={`${baseId}-addendum`}
                      value={addendumNote}
                      onChange={(e) => setAddendumNote(e.target.value)}
                      placeholder="Tambahkan klarifikasi atau catatan susulan pasca-finalisasi..."
                      maxLength={2000}
                    />
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy || addendumNote.trim().length < 3}
                    onClick={confirmedStaffHandler(
                      {
                        kind: 'EDIT',
                        action: 'Tambahkan adendum Berita Acara ruang',
                        target: roomLabel,
                        consequences: ['Adendum ditambahkan secara append-only tanpa menimpa teks finalisasi awal.'],
                      },
                      handleAppendAddendum
                    )}
                  >
                    Simpan Adendum
                  </Button>
                </div>
              </div>
            )}

            <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
              <p className="font-semibold text-[var(--fg-primary)]">Verifikasi Kode Bukti Pengumpulan Siswa</p>
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-[220px] flex-1 space-y-1">
                  <Label htmlFor={`${baseId}-rcp-verify`}>Kode Verifikasi Bukti (mis. RCP-...)</Label>
                  <Input
                    id={`${baseId}-rcp-verify`}
                    value={receiptCodeInput}
                    onChange={(e) => setReceiptCodeInput(e.target.value)}
                    placeholder="Masukkan kode verifikasi tanda terima..."
                    maxLength={64}
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy || !receiptCodeInput.trim()}
                  onClick={() => void handleVerifyReceiptCode()}
                >
                  <Search className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  <span>Cek Kode Bukti</span>
                </Button>
              </div>
              {receiptVerifyResult && (
                <p className="text-[11px] text-[var(--fg-secondary)]" data-testid="receipt-verify-result">
                  {receiptVerifyResult.verified
                    ? `TERVERIFIKASI: ${receiptVerifyResult.nama || receiptVerifyResult.id_siswa} (${receiptVerifyResult.kelas || '-'}) · ${receiptVerifyResult.mapel || '-'} · Status ${receiptVerifyResult.status || '-'} · Ref ${receiptVerifyResult.id_hasil || '-'}`
                    : 'Kode tanda terima tidak ditemukan pada ruang/mapel Anda.'}
                </p>
              )}
            </div>
          </div>
        )}
      </div>

      <NativeDialog
        open={incidentOpen}
        onOpenChange={setIncidentOpen}
        title={editingIncident ? 'Perbarui Kejadian Ruang' : 'Catat Kejadian Ruang Baru'}
        description="Catatan kejadian tersimpan di server untuk audit Berita Acara."
        closedBy="any"
      >
        <form
          onSubmit={scopedFormHandler(
            {
              action: editingIncident ? 'Perbarui catatan kejadian ruang' : 'Simpan catatan kejadian ruang',
              target: roomLabel,
            },
            handleSaveIncident
          )}
          className="space-y-3 text-xs"
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-cat`}>Kategori Kejadian</Label>
              <Select id={`${baseId}-cat`} value={incCategory} onChange={(e) => setIncCategory(e.target.value)}>
                <option value="TEKNIS_PERANGKAT">TEKNIS_PERANGKAT</option>
                <option value="JARINGAN">JARINGAN</option>
                <option value="KETERTIBAN">KETERTIBAN</option>
                <option value="KESEHATAN_SISWA">KESEHATAN_SISWA</option>
                <option value="LAINNYA">LAINNYA</option>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-sev`}>Tingkat</Label>
              <Select id={`${baseId}-sev`} value={incSeverity} onChange={(e) => setIncSeverity(e.target.value)}>
                <option value="RINGAN">RINGAN</option>
                <option value="SEDANG">SEDANG</option>
                <option value="BERAT">BERAT</option>
              </Select>
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${baseId}-sid`}>ID Siswa Terkait (Opsional)</Label>
            <Input
              id={`${baseId}-sid`}
              value={incStudent}
              onChange={(e) => setIncStudent(e.target.value)}
              placeholder="Contoh: SIS-001 (kosongkan jika kendala umum ruang)"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${baseId}-desc`} requiredMark>
              Uraian Kejadian
            </Label>
            <textarea
              id={`${baseId}-desc`}
              required
              rows={3}
              value={incDescription}
              onChange={(e) => setIncDescription(e.target.value)}
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--fg-primary)]"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${baseId}-res`}>Tindak Lanjut / Resolusi</Label>
            <Input
              id={`${baseId}-res`}
              value={incResolution}
              onChange={(e) => setIncResolution(e.target.value)}
              placeholder="Mis. Dipindahkan ke perangkat cadangan dan diberi Kode Masuk Lagi"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setIncidentOpen(false)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={busy}>
              Simpan Kejadian
            </Button>
          </div>
        </form>
      </NativeDialog>
    </Card>
  );
};
