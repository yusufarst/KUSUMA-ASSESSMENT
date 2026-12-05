import { useEffect, useState } from 'react';
import { QrCodeSvg } from '@/components/qr/QrCodeSvg';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { Label, Select } from '@/components/ui/input';
import { runWithStaffConfirmation } from '@/lib/acx/acxClient';
import { InsforgeApiError } from '@/lib/insforge';
import {
  TRANSFER_QR_PREFIX,
  authorizeDeviceTransfer,
  cancelDeviceTransfer,
  fetchAttemptRecoveryContext,
  groupTicket,
  type AttemptRecoveryContext,
} from '@/lib/sl6/recoveryApi';
import { sl5ErrorMessage } from '@/lib/sl5/sl5Http';

interface DeviceRecoveryDialogProps {
  open: boolean;
  accessToken: string;
  attemptId: string | null;
  participantName: string;
  onClose: () => void;
}

const REASONS = [
  'Perangkat rusak atau mati',
  'Baterai perangkat habis',
  'Browser macet dan tidak dapat dibuka kembali',
  'Perangkat diganti atas instruksi Pengawas Ruang',
];

/**
 * Pengawas/Admin guided device replacement: shows what the server already holds for the attempt, then authorizes a
 * one-time supervised session transfer. The student logs in on the new device with the transfer code, then continues
 * with a Kode Masuk Lagi. Answers stay on the server; the old device's local data is never wiped remotely.
 */
export function DeviceRecoveryDialog({ open, accessToken, attemptId, participantName, onClose }: DeviceRecoveryDialogProps) {
  const [ctx, setCtx] = useState<AttemptRecoveryContext | null>(null);
  const [loading, setLoading] = useState(false);
  const [reason, setReason] = useState(REASONS[0]!);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ticket, setTicket] = useState<{ value: string; expiresAt: string | null } | null>(null);

  useEffect(() => {
    if (!open || !attemptId) return;
    let alive = true;
    setCtx(null);
    setTicket(null);
    setError(null);
    setLoading(true);
    fetchAttemptRecoveryContext(accessToken, attemptId)
      .then((c) => alive && setCtx(c))
      .catch((err) => alive && setError(err instanceof InsforgeApiError ? err.userMessage : 'Data pemulihan tidak dapat dimuat.'))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [open, attemptId, accessToken]);

  const handleError = (err: unknown) => {
    setError(sl5ErrorMessage(err, 'Pemindahan perangkat ditolak server.'));
  };

  const authorize = async () => {
    if (!ctx?.student_user_id || !attemptId) return;
    setBusy(true);
    setError(null);
    try {
      const out = await runWithStaffConfirmation(
        {
          kind: 'RESOLVE',
          action: 'Izinkan peserta pindah perangkat',
          target: participantName,
          consequences: [
            'Sesi di perangkat lama ditutup dan tidak dapat dipakai lagi.',
            'Waktu ujian tidak diperpanjang; jawaban yang tersimpan di server tetap aman.',
          ],
          confirmLabel: 'Izinkan Pindah Perangkat',
        },
        () => authorizeDeviceTransfer(accessToken, { studentUserId: ctx.student_user_id!, attemptId, reason })
      );
      if (out.ran && out.value) {
        if (out.value.transferTicket) {
          setTicket({ value: out.value.transferTicket, expiresAt: out.value.transferTicketExpiresAt ?? null });
        } else {
          setError('Pemindahan sudah tercatat sebelumnya; kode tidak ditampilkan ulang demi keamanan. Batalkan lalu izinkan kembali bila perlu.');
        }
      }
    } catch (err) {
      handleError(err);
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (!ctx?.student_user_id) return;
    setBusy(true);
    setError(null);
    try {
      const out = await runWithStaffConfirmation(
        { kind: 'RESOLVE', action: 'Batalkan izin pindah perangkat', target: participantName, tone: 'destructive' },
        () => cancelDeviceTransfer(accessToken, { studentUserId: ctx.student_user_id!, reason: 'Dibatalkan oleh Pengawas' })
      );
      if (out.ran) setTicket(null);
    } catch (err) {
      handleError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <NativeDialog open={open} onOpenChange={(o) => !o && onClose()} title="Pindah Perangkat Peserta" description={participantName} closedBy="any">
      <div className="space-y-4 text-sm">
        <div className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3 py-2 text-xs font-semibold text-[var(--status-warning)]">
          Tampilan Privat — Jangan Diproyeksikan (kode pindah perangkat hanya untuk satu peserta terkait).
        </div>
        {loading ? <p className="text-[var(--fg-secondary)]">Memuat data dari server…</p> : null}
        {ctx ? (
          <dl className="grid grid-cols-2 gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 text-xs">
            <dt className="text-[var(--fg-secondary)]">Jawaban tersimpan di server</dt>
            <dd className="font-semibold tabular-nums">{ctx.answers_saved_on_server}</dd>
            <dt className="text-[var(--fg-secondary)]">Status ujian</dt>
            <dd className="font-semibold">{ctx.status === 'IN_PROGRESS' ? 'Sedang dikerjakan' : ctx.status}</dd>
            <dt className="text-[var(--fg-secondary)]">Layar terkunci</dt>
            <dd className="font-semibold">{ctx.is_blocked ? 'Ya' : 'Tidak'}</dd>
          </dl>
        ) : null}
        {ctx && !ctx.student_user_id ? (
          <p className="text-xs text-[var(--fg-secondary)]">Akun siswa belum aktif sehingga tidak ada sesi untuk dipindahkan.</p>
        ) : null}

        {ticket ? (
          <div className="space-y-3" data-testid="device-transfer-ticket">
            <div className="flex flex-col items-center gap-3 sm:flex-row">
              <div className="rounded-xl border border-[var(--border-subtle)] bg-white p-2">
                <QrCodeSvg value={`${TRANSFER_QR_PREFIX}${ticket.value}`} ecLevel="M" size={180} label="QR Code pindah perangkat sekali pakai" />
              </div>
              <div className="flex-1 text-center sm:text-left">
                <p className="text-xs font-semibold uppercase tracking-wide text-[var(--brand-primary)]">Kode Pindah Perangkat</p>
                <p className="mt-1 break-all font-mono text-base font-semibold tracking-wide">{groupTicket(ticket.value)}</p>
              </div>
            </div>
            <ol className="list-decimal space-y-1 pl-5 text-xs text-[var(--fg-secondary)]">
              <li>Siswa membuka KUSUMA ASSESSMENT di perangkat baru lalu masuk dengan NIS/username dan kata sandinya.</li>
              <li>Saat muncul pesan akun aktif di perangkat lain, siswa memindai QR ini atau mengetik kodenya.</li>
              <li>Setelah masuk, terbitkan <strong>Kode Masuk Lagi</strong> agar ujian dilanjutkan dari jawaban di server.</li>
            </ol>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" onClick={() => void cancel()} disabled={busy}>
                Batalkan Izin
              </Button>
              <Button onClick={onClose}>Selesai</Button>
            </div>
          </div>
        ) : ctx?.student_user_id ? (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="sl6-recovery-reason">Alasan</Label>
              <Select id="sl6-recovery-reason" value={reason} onChange={(e) => setReason(e.target.value)}>
                {REASONS.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </Select>
            </div>
            <p className="text-xs text-[var(--fg-secondary)]">
              Ujian tidak diulang, waktu tidak ditambah, dan catatan pelanggaran tetap tersimpan.
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" onClick={onClose}>
                Tutup
              </Button>
              <Button onClick={() => void authorize()} loading={busy}>
                Izinkan Pindah Perangkat
              </Button>
            </div>
          </div>
        ) : null}
        {error ? <HumanReadableErrorAlert whatHappened={error} whatToDoNext="Periksa data lalu coba lagi, atau hubungi Administrator." /> : null}
      </div>
    </NativeDialog>
  );
}
