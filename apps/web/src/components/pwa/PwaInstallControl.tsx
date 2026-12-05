import React, { useState } from 'react';
import { CheckCircle2, Download, Info, Smartphone, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { usePwaInstall } from '@/hooks/usePwaInstall';
import { cn } from '@/lib/utils';

export interface PwaInstallControlProps {
  variant?: 'button' | 'banner' | 'compact';
  className?: string;
}

/**
 * FD-UNI-01: Discoverable non-intrusive PWA installation control (Login, Dashboard, Header/Menu).
 * NEVER rendered inside the active exam workspace `/siswa/ujian`.
 */
export const PwaInstallControl: React.FC<PwaInstallControlProps> = ({
  variant = 'button',
  className,
}) => {
  const pwa = usePwaInstall();
  const [guideOpen, setGuideOpen] = useState(false);

  const handleAction = () => {
    if (pwa.canPromptNative) {
      void pwa.triggerInstall();
      return;
    }
    setGuideOpen(true);
  };

  if (variant === 'banner') {
    if (pwa.isStandalone || pwa.dismissed) {
      return null;
    }
    return (
      <>
        <div
          className={cn(
            'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs shadow-xs',
            className
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            <Smartphone className="h-4 w-4 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
            <div className="min-w-0">
              <p className="font-semibold text-[var(--fg-primary)]">Pasang Aplikasi KUSUMA ASSESSMENT</p>
              <p className="text-[11px] text-[var(--fg-secondary)]">
                Akses lebih cepat dari layar utama tanpa menyimpan jawaban sensitif secara tidak aman.
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button type="button" variant="outline" size="xs" loading={pwa.installing} onClick={handleAction}>
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{pwa.canPromptNative ? 'Pasang Sekarang' : 'Cara Pasang'}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Sembunyikan saran pemasangan aplikasi"
              onClick={pwa.dismissBanner}
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        </div>
        {pwa.outcomeMessage && (
          <p className="text-[11px] text-[var(--fg-secondary)]">{pwa.outcomeMessage}</p>
        )}
        <PwaGuideDialog
          open={guideOpen}
          onOpenChange={setGuideOpen}
          isIosSafari={pwa.isIosSafari}
          isStandalone={pwa.isStandalone}
          outcomeMessage={pwa.outcomeMessage}
        />
      </>
    );
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size={variant === 'compact' ? 'xs' : 'sm'}
        loading={pwa.installing}
        disabled={pwa.isStandalone}
        onClick={handleAction}
        className={cn('whitespace-nowrap', className)}
      >
        {pwa.isStandalone ? (
          <CheckCircle2 className="h-3.5 w-3.5 text-[var(--status-success)]" aria-hidden="true" />
        ) : (
          <Download className="h-3.5 w-3.5" aria-hidden="true" />
        )}
        <span>
          {pwa.isStandalone
            ? 'Aplikasi Terpasang'
            : pwa.canPromptNative
              ? 'Pasang Aplikasi'
              : 'Panduan Pasang Aplikasi'}
        </span>
      </Button>
      <PwaGuideDialog
        open={guideOpen}
        onOpenChange={setGuideOpen}
        isIosSafari={pwa.isIosSafari}
        isStandalone={pwa.isStandalone}
        outcomeMessage={pwa.outcomeMessage}
      />
    </>
  );
};

const PwaGuideDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isIosSafari: boolean;
  isStandalone: boolean;
  outcomeMessage: string | null;
}> = ({ open, onOpenChange, isIosSafari, isStandalone, outcomeMessage }) => (
  <NativeDialog
    open={open}
    onOpenChange={onOpenChange}
    title="Pemasangan Aplikasi KUSUMA ASSESSMENT (PWA)"
    description="Pasang pintasan aplikasi pada perangkat Anda agar lebih praktis dan siap layar penuh."
    closedBy="any"
  >
    <div className="space-y-3 text-xs leading-relaxed text-[var(--fg-secondary)]">
      {isStandalone ? (
        <div className="flex items-start gap-2 rounded-lg border border-[var(--status-success-border)] bg-[var(--status-success-bg)] p-3 text-[var(--status-success)]">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Aplikasi KUSUMA ASSESSMENT sudah berjalan dalam mode aplikasi terpasang (standalone).</span>
        </div>
      ) : isIosSafari ? (
        <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
          <p className="font-semibold text-[var(--fg-primary)]">Langkah Pemasangan di iPhone / iPad (Safari):</p>
          <ol className="list-decimal space-y-1 pl-4">
            <li>Ketuk tombol <strong>Bagikan (Share)</strong> berbentuk kotak dengan panah ke atas di Safari.</li>
            <li>Gulir ke bawah dan pilih <strong>Tambah ke Layar Utama (Add to Home Screen)</strong>.</li>
            <li>Ketuk <strong>Tambah (Add)</strong> untuk menampilkan ikon KUSUMA ASSESSMENT di layar utama.</li>
          </ol>
        </div>
      ) : (
        <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
          <p className="font-semibold text-[var(--fg-primary)]">Langkah Pemasangan di Browser Desktop / Android:</p>
          <ol className="list-decimal space-y-1 pl-4">
            <li>Pastikan membuka KUSUMA ASSESSMENT melalui alamat HTTPS resmi sekolah.</li>
            <li>Pada Chrome/Edge, klik ikon <strong>Pasang (Install)</strong> di bilah alamat atau menu titik tiga.</li>
            <li>Pilih <strong>Pasang aplikasi / Add to Home screen</strong> lalu konfirmasi.</li>
          </ol>
        </div>
      )}
      {outcomeMessage && (
        <p className="flex items-start gap-1.5 rounded border border-[var(--border-subtle)] px-2.5 py-2 text-[var(--fg-primary)]">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
          <span>{outcomeMessage}</span>
        </p>
      )}
      <div className="flex justify-end">
        <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
          Tutup
        </Button>
      </div>
    </div>
  </NativeDialog>
);
