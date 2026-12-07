import { useEffect, useState } from 'react';
import { QrCodeSvg } from '@/components/qr/QrCodeSvg';
import { Button } from '@/components/ui/button';
import { unlockSecondsLeft, type ExamUnlockIssueResponse } from '@/lib/sl6/unlockApi';

interface UnlockAuthorizationCardProps {
  participantName: string;
  issued: ExamUnlockIssueResponse;
  /** Client clock (ms) when the issue response arrived — used with server_now to count down on server time. */
  issuedClientMs: number;
  busy?: boolean;
  onReissue: () => void;
  onCancel: () => void;
  onClose: () => void;
}

const CREST = '/icons/sman1mlati-logo-original.png';

function mmss(total: number): string {
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Staff view of ONE single-use unlock authorization: the student either scans the QR or types the 6 digits — whichever
 * is used first consumes both. The QR carries no name, NIS or class (only a random credential).
 */
export function UnlockAuthorizationCard({ participantName, issued, issuedClientMs, busy, onReissue, onCancel, onClose }: UnlockAuthorizationCardProps) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const left = unlockSecondsLeft(issued.expires_at, issued.server_now, issuedClientMs, now);
  const expired = left <= 0;
  const purposeLabel = issued.purpose === 'VIOLATION' ? 'Buka Blokir Pelanggaran' : 'Masuk Lagi';
  const pct = Math.max(0, Math.min(100, (left / Math.max(1, issued.ttl_seconds)) * 100));

  return (
    <div className="space-y-4" data-testid="unlock-authorization-card">
      <div className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3 py-2 text-xs font-semibold text-[var(--status-warning)]">
        Tampilan Privat — Jangan Diproyeksikan (khusus ditunjukkan kepada satu siswa terkait).
      </div>
      <p className="text-sm text-[var(--fg-secondary)]">
        Untuk <strong className="text-[var(--fg-primary)]">{participantName}</strong> — {purposeLabel}. Siswa memindai QR{' '}
        <em>atau</em> mengetik kode 6 angka. Berlaku satu kali.
      </p>
      <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-stretch">
        <div
          className={`rounded-xl border border-[var(--border-subtle)] bg-white p-2 ${expired ? 'opacity-30' : ''}`}
          aria-hidden={expired}
        >
          <QrCodeSvg
            value={issued.qr_payload}
            label="QR Code buka kunci ujian sekali pakai"
            crestSrc={CREST}
            size={208}
            className="h-auto w-[min(208px,62vw)]"
          />
        </div>
        <div className="flex w-full flex-1 flex-col justify-center rounded-xl border border-[var(--brand-tint-border)] bg-[var(--brand-tint)] p-4 text-center">
          <p className="text-xs font-semibold uppercase tracking-wide text-[var(--brand-primary)]">Kode 6 Angka</p>
          <p className={`tabular-nums-strict mt-1 text-4xl font-bold tracking-[0.25em] ${expired ? 'text-[var(--fg-muted)] line-through' : 'text-[var(--fg-primary)]'}`}>
            {issued.token_code}
          </p>
          <div className="mt-3" aria-live="off">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--border-subtle)]">
              <div className="h-full rounded-full bg-[var(--brand-primary)] transition-[width] duration-1000" style={{ width: `${pct}%` }} />
            </div>
            <p className="mt-1.5 text-xs text-[var(--fg-secondary)]" data-testid="unlock-countdown">
              {expired ? 'Kedaluwarsa — terbitkan ulang bila siswa belum membuka kunci.' : `Sisa waktu ${mmss(left)}`}
            </p>
          </div>
        </div>
      </div>
      {issued.reason_code ? (
        <div
          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--fg-secondary)]"
          data-testid="unlock-reason-badge"
        >
          <span className="font-semibold text-[var(--fg-primary)]">Alasan tercatat:</span>{' '}
          <code className="font-mono text-[11px]">{issued.reason_code}</code>
          {issued.reason_note ? <span> — {issued.reason_note}</span> : null}
        </div>
      ) : null}
      {issued.replaced_previous ? (
        <p className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--fg-secondary)]">
          Kode dan QR sebelumnya sudah tidak berlaku.
        </p>
      ) : null}
      <p className="text-xs leading-relaxed text-[var(--fg-secondary)]">
        Setelah dipakai, dibatalkan, diganti, atau kedaluwarsa, kode dan QR ini tidak dapat dipakai lagi. Jangan memotret
        atau membagikannya di luar ruang ujian.
      </p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" onClick={onCancel} disabled={busy || expired}>
          Batalkan Otorisasi
        </Button>
        <Button variant="outline" onClick={onReissue} disabled={busy}>
          Terbitkan Ulang
        </Button>
        <Button onClick={onClose}>Selesai &amp; Tutup</Button>
      </div>
    </div>
  );
}
