import React, { useEffect, useState } from 'react';
import { Maximize2, Minimize2, Monitor } from 'lucide-react';
import { QrCodeSvg } from '@/components/qr/QrCodeSvg';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { extractAdminErrorInfo } from '@/lib/adminApi';
import { queryInsforgeRecords } from '@/lib/insforge';

export interface TokenProjectorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accessToken: string;
  sesiId: string;
  namaSesi: string;
  sessionStatus: string;
  roomLabel: string;
  tanggal?: string | null;
  jamMulai?: string | null;
  jamSelesai?: string | null;
}

/**
 * FD-PGW-01: Classroom projector view displaying ONLY the active session entry token + local QR.
 * NEVER renders future session tokens, 6-digit private unlock codes, or device transfer secrets.
 */
export const TokenProjectorDialog: React.FC<TokenProjectorDialogProps> = ({
  open,
  onOpenChange,
  accessToken,
  sesiId,
  namaSesi,
  sessionStatus,
  roomLabel,
  tanggal,
  jamMulai,
  jamSelesai,
}) => {
  const [tokenValue, setTokenValue] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorInfo, setErrorInfo] = useState<{ title: string; hint: string } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    if (!open || !sesiId || sessionStatus !== 'AKTIF') {
      setTokenValue(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setErrorInfo(null);
    queryInsforgeRecords<{ sesi_id: string; token?: string | null; status: string }>(
      `exam_sessions?select=sesi_id,token,status&sesi_id=eq.${encodeURIComponent(sesiId)}&status=eq.AKTIF&limit=1`,
      accessToken
    )
      .then((rows) => {
        if (cancelled) return;
        const row = Array.isArray(rows) ? rows[0] : undefined;
        const tok = row?.token?.trim() || null;
        if (!tok) {
          setErrorInfo({
            title: 'Token sesi aktif belum tersedia.',
            hint: 'Pastikan sesi sudah diaktifkan oleh Administrator atau muat ulang halaman.',
          });
          return;
        }
        setTokenValue(tok);
      })
      .catch((err) => {
        if (!cancelled) setErrorInfo(extractAdminErrorInfo(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accessToken, open, sesiId, sessionStatus]);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(typeof document !== 'undefined' && document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await document.documentElement.requestFullscreen?.();
      }
    } catch {
      // ignore if fullscreen blocked by browser/test env
    }
  };

  return (
    <NativeDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && typeof document !== 'undefined' && document.fullscreenElement) {
          void document.exitFullscreen().catch(() => undefined);
        }
        onOpenChange(next);
      }}
      className="mas-dialog-wide"
      title={`Proyektor Token Sesi Aktif — ${namaSesi}`}
      description="Tampilan aman untuk layar LCD kelas. Tekan Esc atau Tutup untuk kembali ke dasbor pengawas."
      closedBy="any"
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={sessionStatus === 'AKTIF' ? 'success' : 'warning'}>{sessionStatus}</Badge>
            <span className="font-semibold text-[var(--fg-primary)]">{roomLabel}</span>
            {tanggal && (
              <span className="text-[var(--fg-secondary)]">
                {tanggal}
                {jamMulai && jamSelesai ? ` · ${jamMulai}–${jamSelesai} WIB` : ''}
              </span>
            )}
          </div>
          <Button type="button" size="xs" variant="outline" onClick={() => void toggleFullscreen()}>
            {isFullscreen ? (
              <>
                <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Keluar Layar Penuh</span>
              </>
            ) : (
              <>
                <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Layar Penuh</span>
              </>
            )}
          </Button>
        </div>

        {sessionStatus !== 'AKTIF' ? (
          <Alert variant="warning" title="Hanya untuk Sesi Aktif">
            Token sesi masa mendatang (status {sessionStatus}) disembunyikan demi menjaga integritas ujian.
          </Alert>
        ) : loading ? (
          <p className="py-8 text-center text-sm text-[var(--fg-secondary)]">Memuat token sesi aktif...</p>
        ) : errorInfo ? (
          <HumanReadableErrorAlert whatHappened={errorInfo.title} whatToDoNext={errorInfo.hint} />
        ) : tokenValue ? (
          <div className="flex flex-col items-center justify-center gap-5 rounded-2xl border-2 border-[var(--brand-tint-border)] bg-[var(--bg-surface)] p-6 text-center sm:flex-row sm:p-8">
            <div className="rounded-xl border border-[var(--border-subtle)] bg-white p-3">
              <QrCodeSvg
                value={tokenValue}
                size={220}
                ecLevel="H"
                crestSrc="/icons/sman1mlati-logo-original.png"
                label="QR Code Token Masuk Sesi Ujian Resmi"
              />
            </div>
            <div className="space-y-3">
              <p className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--brand-primary)]">
                <Monitor className="h-4 w-4" aria-hidden="true" />
                <span>Kode Masuk Ujian (Token Sesi)</span>
              </p>
              <p
                data-testid="projector-session-token"
                className="font-mono text-5xl font-extrabold tracking-[0.18em] text-[var(--fg-primary)] sm:text-6xl"
              >
                {tokenValue}
              </p>
              <p className="max-w-sm text-xs leading-relaxed text-[var(--fg-secondary)]">
                Siswa mengetik kode ini di halaman <strong>Persiapan Ujian Resmi</strong>. Layar proyektor ini tidak menampilkan kode buka blokir atau kode pindah perangkat.
              </p>
            </div>
          </div>
        ) : null}

        <div className="flex justify-end">
          <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
            Tutup Proyektor
          </Button>
        </div>
      </div>
    </NativeDialog>
  );
};
