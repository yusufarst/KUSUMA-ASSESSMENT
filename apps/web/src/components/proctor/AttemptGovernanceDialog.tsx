import React, { useCallback, useEffect, useId, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { confirmedStaffHandler } from '@/lib/acx/acxClient';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import { AccessibleTabs, type TabOption } from '@/components/ui/tabs';
import { extractAdminErrorInfo } from '@/lib/adminApi';
import {
  FLAG_REVIEW_DECISION_OPTIONS,
  WARNING_SEVERITY_OPTIONS,
  staffListAttemptTimelineRpc,
  staffManageAccommodationRpc,
  staffRecordFlagReviewRpc,
  staffSetInspectionHoldRpc,
  sendDirectedWarningRpc,
  type AttemptTimelineEvent,
  type DirectedWarningSeverity,
  type FlagReviewDecisionType,
} from '@/lib/sl10GovernanceApi';

export interface AttemptGovernanceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accessToken: string;
  attemptId: string | null;
  idSiswa: string;
  studentName: string;
  sesiId: string;
  ruangId: string;
  isAdmin?: boolean;
  onActionCompleted?: () => void;
}

type GovernanceTab = 'timeline' | 'review' | 'warning' | 'accommodation';

const TAB_OPTIONS: TabOption<GovernanceTab>[] = [
  { id: 'timeline', label: 'Linimasa' },
  { id: 'review', label: 'Tinjauan & Eskalasi' },
  { id: 'warning', label: 'Peringatan & Tahan' },
  { id: 'accommodation', label: 'Akomodasi' },
];

export const AttemptGovernanceDialog: React.FC<AttemptGovernanceDialogProps> = ({
  open,
  onOpenChange,
  accessToken,
  attemptId,
  idSiswa,
  studentName,
  sesiId,
  ruangId,
  isAdmin = false,
  onActionCompleted,
}) => {
  const [activeTab, setActiveTab] = useState<GovernanceTab>('timeline');
  const [busy, setBusy] = useState(false);
  const [errorInfo, setErrorInfo] = useState<{ title: string; hint: string } | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Timeline state
  const [timeline, setTimeline] = useState<AttemptTimelineEvent[]>([]);
  const [timelineLoading, setTimelineLoading] = useState(false);

  // Flag review / escalation state
  const [decisionType, setDecisionType] = useState<FlagReviewDecisionType>('INSPECTION_NOTE');
  const [reviewCode, setReviewCode] = useState('PROCTOR_REVIEW');
  const [reviewNote, setReviewNote] = useState('');

  // Directed warning + hold state
  const [warningSeverity, setWarningSeverity] = useState<DirectedWarningSeverity>('PERINGATAN');
  const [warningText, setWarningText] = useState('');
  const [holdActive, setHoldActive] = useState(true);
  const [holdReason, setHoldReason] = useState('');

  // Accessibility accommodation state
  const [extraGraceSeconds, setExtraGraceSeconds] = useState(0);
  const [fullscreenExempt, setFullscreenExempt] = useState(false);
  const [accomReason, setAccomReason] = useState('');
  const [accomActive, setAccomActive] = useState(true);

  const baseId = useId();
  const selectedDecision = FLAG_REVIEW_DECISION_OPTIONS.find((o) => o.value === decisionType);
  const availableDecisions = isAdmin
    ? FLAG_REVIEW_DECISION_OPTIONS
    : FLAG_REVIEW_DECISION_OPTIONS.filter((o) => o.value !== 'ACADEMIC_REVIEW_CLEARED' && o.value !== 'ACADEMIC_REVIEW_RETAINED');

  const loadTimeline = useCallback(async () => {
    if (!attemptId) return;
    setTimelineLoading(true);
    setErrorInfo(null);
    try {
      const res = await staffListAttemptTimelineRpc(accessToken, { attemptId, limit: 50 });
      setTimeline(Array.isArray(res.items) ? res.items : []);
    } catch (err) {
      setErrorInfo(extractAdminErrorInfo(err));
    } finally {
      setTimelineLoading(false);
    }
  }, [accessToken, attemptId]);

  useEffect(() => {
    if (!open || !attemptId) return;
    setErrorInfo(null);
    setSuccessMsg(null);
    void loadTimeline();
  }, [attemptId, loadTimeline, open]);

  const handleSubmitReview = async () => {
    if (!attemptId) return;
    if (reviewCode.trim().length < 2 || reviewNote.trim().length < 3) {
      setErrorInfo({
        title: 'Kode alasan dan catatan tinjauan wajib diisi.',
        hint: 'Masukkan kode alasan (min. 2 karakter) dan keterangan tinjauan (min. 3 karakter).',
      });
      return;
    }
    setBusy(true);
    setErrorInfo(null);
    setSuccessMsg(null);
    try {
      await staffRecordFlagReviewRpc(accessToken, {
        attemptId,
        decisionType,
        reasonCode: reviewCode.trim(),
        reasonNote: reviewNote.trim(),
      });
      setSuccessMsg(`Catatan tinjauan (${decisionType}) tersimpan secara append-only.`);
      setReviewNote('');
      await loadTimeline();
      onActionCompleted?.();
    } catch (err) {
      setErrorInfo(extractAdminErrorInfo(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSendWarning = async () => {
    if (!attemptId) return;
    if (warningText.trim().length < 3) {
      setErrorInfo({
        title: 'Isi pesan peringatan masih terlalu singkat.',
        hint: 'Tulis pesan peringatan yang jelas untuk peserta sebelum mengirim.',
      });
      return;
    }
    setBusy(true);
    setErrorInfo(null);
    setSuccessMsg(null);
    try {
      await sendDirectedWarningRpc(accessToken, {
        sesiId,
        ruangId,
        messageText: warningText.trim(),
        severity: warningSeverity,
        targetAttemptId: attemptId,
      });
      setSuccessMsg('Peringatan tertib telah dikirim ke layar peserta.');
      setWarningText('');
      await loadTimeline();
      onActionCompleted?.();
    } catch (err) {
      setErrorInfo(extractAdminErrorInfo(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSetHold = async () => {
    if (!attemptId) return;
    if (holdReason.trim().length < 3) {
      setErrorInfo({
        title: 'Alasan penahanan pemeriksaan wajib diisi.',
        hint: 'Masukkan alasan minimal 3 karakter sebelum mengubah status penahanan pemeriksaan.',
      });
      return;
    }
    setBusy(true);
    setErrorInfo(null);
    setSuccessMsg(null);
    try {
      await staffSetInspectionHoldRpc(accessToken, {
        attemptId,
        holdActive,
        reason: holdReason.trim(),
      });
      setSuccessMsg(
        holdActive
          ? 'Penahanan pemeriksaan sementara diaktifkan (progres peserta terjeda secara non-destruktif).'
          : 'Penahanan pemeriksaan dilepas; peserta dapat melanjutkan pengerjaan.'
      );
      setHoldReason('');
      await loadTimeline();
      onActionCompleted?.();
    } catch (err) {
      setErrorInfo(extractAdminErrorInfo(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAccommodation = async () => {
    if (!idSiswa) return;
    if (accomReason.trim().length < 3) {
      setErrorInfo({
        title: 'Alasan akomodasi aksesibilitas wajib diisi.',
        hint: 'Tuliskan dasar pemberian akomodasi minimal 3 karakter untuk jejak audit.',
      });
      return;
    }
    setBusy(true);
    setErrorInfo(null);
    setSuccessMsg(null);
    try {
      await staffManageAccommodationRpc(accessToken, {
        idSiswa,
        attemptId,
        extraGraceSeconds,
        fullscreenExempt,
        reason: accomReason.trim(),
        active: accomActive,
      });
      setSuccessMsg('Pengaturan akomodasi peserta telah disimpan dan dicatat ke log audit.');
      setAccomReason('');
      await loadTimeline();
      onActionCompleted?.();
    } catch (err) {
      setErrorInfo(extractAdminErrorInfo(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <NativeDialog
      open={open}
      onOpenChange={onOpenChange}
      className="mas-dialog-wide"
      title={`Tata Kelola Peserta — ${studentName || idSiswa}`}
      description={`Sesi ${sesiId || '-'} · Ruang ${ruangId || '-'}`}
      closedBy="any"
    >
      <div className="space-y-3 text-xs">
        <AccessibleTabs<GovernanceTab>
          options={TAB_OPTIONS}
          activeTab={activeTab}
          onTabChange={setActiveTab}
          ariaLabel="Menu tata kelola percobaan peserta"
        />

        {errorInfo && <HumanReadableErrorAlert whatHappened={errorInfo.title} whatToDoNext={errorInfo.hint} />}
        {successMsg && (
          <Alert variant="success" title="Berhasil Dicatat">
            {successMsg}
          </Alert>
        )}

        {activeTab === 'timeline' && (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] text-[var(--fg-secondary)]">
                Linimasa kronologis aktivitas, pelanggaran, bantuan, peringatan, dan tinjauan staf (urut server).
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void loadTimeline()}
                disabled={timelineLoading || !attemptId}
              >
                <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${timelineLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
                Muat Ulang
              </Button>
            </div>
            {timelineLoading ? (
              <p className="py-4 text-[var(--fg-muted)]">Memuat linimasa kejadian dari server...</p>
            ) : timeline.length === 0 ? (
              <p className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 text-[var(--fg-secondary)]">
                Belum ada catatan kejadian pada percobaan ini.
              </p>
            ) : (
              <ul className="max-h-72 space-y-2 overflow-y-auto pr-1" data-testid="attempt-timeline-list">
                {timeline.map((ev) => (
                  <li
                    key={ev.id}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5">
                        <Badge variant="neutral">{ev.category}</Badge>
                        <span className="font-semibold text-[var(--fg-primary)]">{ev.event_type}</span>
                      </div>
                      <span className="tabular-nums text-[11px] text-[var(--fg-muted)]">
                        {ev.created_at}
                      </span>
                    </div>
                    <p className="mt-1 text-[var(--fg-secondary)]">{ev.summary}</p>
                    {ev.actor_role && (
                      <p className="mt-0.5 text-[10px] text-[var(--fg-muted)]">
                        Pelaksana: {ev.actor_label || ev.actor_role}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {activeTab === 'review' && (
          <div className="space-y-3">
            <Alert variant="info" title="Catatan Bukti Bersifat Kekal (Append-Only)">
              Peninjauan staf menambahkan catatan keputusan atau eskalasi ke Administrator, dan tidak pernah menghapus log pelanggaran ataupun mengubah jawaban serta nilai peserta.
            </Alert>
            <div className="space-y-1.5">
              <Label htmlFor={`${baseId}-decision`}>Jenis Keputusan Tinjauan</Label>
              <Select
                id={`${baseId}-decision`}
                value={decisionType}
                onChange={(e) => setDecisionType(e.target.value as FlagReviewDecisionType)}
              >
                {availableDecisions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
            </div>
            {selectedDecision?.requiresReauth && (
              <Alert variant="warning" title="Memerlukan Re-Autentikasi Kata Sandi">
                Keputusan pembalikan tanda (False Positive) atau pengecualian darurat memerlukan konfirmasi ulang kata sandi di server.
              </Alert>
            )}
            <div className="space-y-1.5">
              <Label htmlFor={`${baseId}-reason-code`}>Kode Alasan</Label>
              <Input
                id={`${baseId}-reason-code`}
                value={reviewCode}
                onChange={(e) => setReviewCode(e.target.value)}
                placeholder="mis. PROCTOR_REVIEW"
                maxLength={64}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${baseId}-reason-note`}>Catatan Pemeriksaan / Dasar Tinjauan</Label>
              <Input
                id={`${baseId}-reason-note`}
                value={reviewNote}
                onChange={(e) => setReviewNote(e.target.value)}
                placeholder="Jelaskan hasil verifikasi lapangan..."
                maxLength={1000}
              />
            </div>
            <div className="flex justify-end">
              <Button
                disabled={busy || !attemptId}
                onClick={confirmedStaffHandler(
                  {
                    kind: 'RESOLVE',
                    action: 'Catat tinjauan pelanggaran atau eskalasi',
                    target: studentName || idSiswa,
                    consequences: [
                      `Keputusan ${decisionType} dicatat permanen ke log tinjauan (append-only).`,
                      'Riwayat pelanggaran awal dan jawaban ujian tetap terjaga.',
                    ],
                  },
                  handleSubmitReview
                )}
              >
                Simpan Tinjauan
              </Button>
            </div>
          </div>
        )}

        {activeTab === 'warning' && (
          <div className="space-y-4">
            <div className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
              <p className="font-semibold text-[var(--fg-primary)]">Kirim Peringatan Tertib ke Layar Peserta</p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <div>
                  <Label htmlFor={`${baseId}-warn-sev`}>Tingkat</Label>
                  <Select
                    id={`${baseId}-warn-sev`}
                    value={warningSeverity}
                    onChange={(e) => setWarningSeverity(e.target.value as DirectedWarningSeverity)}
                  >
                    {WARNING_SEVERITY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="sm:col-span-2">
                  <Label htmlFor={`${baseId}-warn-msg`}>Pesan Peringatan</Label>
                  <Input
                    id={`${baseId}-warn-msg`}
                    value={warningText}
                    onChange={(e) => setWarningText(e.target.value)}
                    placeholder="Contoh: Harap tetap berada pada jendela ujian dan perhatikan pengawas."
                    maxLength={500}
                  />
                </div>
              </div>
              <div className="flex justify-end">
                <Button
                  disabled={busy || !attemptId}
                  onClick={confirmedStaffHandler(
                    {
                      kind: 'EDIT',
                      action: 'Kirim peringatan tertib langsung',
                      target: studentName || idSiswa,
                      consequences: ['Peringatan tampil langsung pada layar ujian peserta bersangkutan.'],
                    },
                    handleSendWarning
                  )}
                >
                  Kirim Peringatan
                </Button>
              </div>
            </div>

            <div className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <p className="font-semibold text-[var(--fg-primary)]">Penahanan Pemeriksaan Sementara (Non-Destruktif)</p>
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-2 text-xs text-[var(--fg-primary)]">
                  <input
                    type="checkbox"
                    checked={holdActive}
                    onChange={(e) => setHoldActive(e.target.checked)}
                  />
                  Aktifkan penahanan pemeriksaan sementara (Jeda layar peserta)
                </label>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${baseId}-hold-reason`}>Alasan Penahanan / Pelepasan</Label>
                <Input
                  id={`${baseId}-hold-reason`}
                  value={holdReason}
                  onChange={(e) => setHoldReason(e.target.value)}
                  placeholder="Contoh: Pemeriksaan perangkat oleh pengawas ruang."
                  maxLength={500}
                />
              </div>
              <div className="flex justify-end">
                <Button
                  variant="outline"
                  disabled={busy || !attemptId}
                  onClick={confirmedStaffHandler(
                    {
                      kind: 'EDIT',
                      action: holdActive ? 'Aktifkan tahan pemeriksaan' : 'Lepas tahan pemeriksaan',
                      target: studentName || idSiswa,
                      consequences: ['Status penahanan dicatat ke log pemeriksaan server tanpa menghapus jawaban.'],
                    },
                    handleSetHold
                  )}
                >
                  {holdActive ? 'Aktifkan Tahan Pemeriksaan' : 'Lepas Tahan Pemeriksaan'}
                </Button>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'accommodation' && (
          <div className="space-y-3">
            <Alert variant="info" title="Akomodasi Aksesibilitas Peserta">
              Penambahan masa tenggang (maks. 95 detik) atau pengecualian layar penuh hanya untuk kebutuhan aksesibilitas terverifikasi. Mengaktifkan pengecualian layar penuh memerlukan re-autentikasi kata sandi staf.
            </Alert>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${baseId}-accom-grace`}>Tambahan Masa Tenggang (0–95 detik)</Label>
                <Input
                  id={`${baseId}-accom-grace`}
                  type="number"
                  min={0}
                  max={95}
                  value={extraGraceSeconds}
                  onChange={(e) => setExtraGraceSeconds(Math.max(0, Math.min(95, Number(e.target.value) || 0)))}
                />
              </div>
              <div className="flex flex-col justify-end gap-2 pt-2">
                <label className="flex items-center gap-2 text-xs text-[var(--fg-primary)]">
                  <input
                    type="checkbox"
                    checked={fullscreenExempt}
                    onChange={(e) => setFullscreenExempt(e.target.checked)}
                  />
                  Pengecualian wajib layar penuh (alat bantu aksesibilitas)
                </label>
                <label className="flex items-center gap-2 text-xs text-[var(--fg-primary)]">
                  <input
                    type="checkbox"
                    checked={accomActive}
                    onChange={(e) => setAccomActive(e.target.checked)}
                  />
                  Aktifkan akomodasi ini
                </label>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${baseId}-accom-reason`}>Alasan / Dasar Akomodasi</Label>
              <Input
                id={`${baseId}-accom-reason`}
                value={accomReason}
                onChange={(e) => setAccomReason(e.target.value)}
                placeholder="Contoh: Pembaca layar disabilitas netra memerlukan jendela bantu."
                maxLength={500}
              />
            </div>
            <div className="flex justify-end">
              <Button
                disabled={busy}
                onClick={confirmedStaffHandler(
                  {
                    kind: 'EDIT',
                    action: 'Simpan akomodasi aksesibilitas peserta',
                    target: studentName || idSiswa,
                    consequences: ['Akomodasi dicatat di tabel terotorisasi beserta jejak audit staf.'],
                  },
                  handleSaveAccommodation
                )}
              >
                Simpan Akomodasi
              </Button>
            </div>
          </div>
        )}
      </div>
    </NativeDialog>
  );
};
