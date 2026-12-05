import React from 'react';
import { ClipboardPaste, ImagePlus, RotateCcw, Trash2, ZoomIn, ZoomOut } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { blobToUint8Array, validateSourceImage } from '@/lib/examMedia';

export interface PickedImage {
  bytes: Uint8Array;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  fileName: string;
  width: number;
  height: number;
}

export interface ImageDropInputProps {
  /** Visible label, e.g. "Gambar opsi C". */
  label: string;
  /** Called with a validated image; may be async (upload or local staging). Errors are shown and the previous image is kept. */
  onImage: (image: PickedImage) => void | Promise<void>;
  onRemove?: () => void;
  /** Current image preview (object URL) — kept until a replacement succeeds. */
  previewUrl?: string | null;
  previewAlt?: string;
  disabled?: boolean;
  /** Optional progress text supplied by the caller (e.g. "Mengunggah 2 dari 3 varian"). */
  progressText?: string | null;
  /** Overrides the pick button text (e.g. "Tambah gambar" when adding is not replacing). */
  pickLabel?: string;
}

const ACCEPT = 'image/png,image/jpeg,image/webp';

async function blobToPicked(blob: Blob, fileName: string): Promise<PickedImage> {
  const bytes = await blobToUint8Array(blob);
  const check = validateSourceImage(bytes, blob.type);
  if (!check.valid || !check.mimeType) throw new Error(check.reason || 'Gambar tidak valid.');
  return { bytes, mimeType: check.mimeType, fileName: fileName.slice(0, 120) || 'gambar.png', width: check.width, height: check.height };
}

/**
 * SL6 easy image management: file picker (also opens the phone gallery), drag & drop, clipboard paste, preview,
 * zoom, replace, remove and retry. Never shows storage keys or paths. The previous image stays visible until the
 * caller's `onImage` resolves, so a failed upload never loses the existing valid image or unsaved text.
 */
export const ImageDropInput: React.FC<ImageDropInputProps> = ({ label, onImage, onRemove, previewUrl, previewAlt, disabled, progressText, pickLabel }) => {
  const inputId = React.useId();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [dragOver, setDragOver] = React.useState(false);
  const [zoomed, setZoomed] = React.useState(false);
  const lastBlobRef = React.useRef<{ blob: Blob; name: string } | null>(null);

  const handleBlob = async (blob: Blob, name: string) => {
    if (disabled || busy) return;
    lastBlobRef.current = { blob, name };
    setBusy(true);
    setError(null);
    try {
      const picked = await blobToPicked(blob, name);
      await onImage(picked);
      lastBlobRef.current = null;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gambar gagal diproses. Coba lagi.');
    } finally {
      setBusy(false);
    }
  };

  const pasteFromClipboard = async () => {
    try {
      const nav = navigator as Navigator & { clipboard?: { read?: () => Promise<Array<{ types: string[]; getType: (t: string) => Promise<Blob> }>> } };
      const items = (await nav.clipboard?.read?.()) ?? [];
      for (const item of items) {
        const type = item.types.find((t) => /^image\/(png|jpeg|webp)$/.test(t));
        if (type) {
          await handleBlob(await item.getType(type), `tempel.${type.split('/')[1]}`);
          return;
        }
      }
      setError('Clipboard tidak berisi gambar. Salin gambar terlebih dahulu, atau tekan Ctrl+V di kotak ini.');
    } catch {
      setError('Browser tidak mengizinkan membaca clipboard. Klik kotak ini lalu tekan Ctrl+V.');
    }
  };

  return (
    <div className="space-y-1.5">
      <p className="text-xs font-semibold text-[var(--fg-primary)]">{label}</p>
      <div
        role="group"
        aria-label={`${label}: pilih, seret, atau tempel gambar`}
        tabIndex={disabled ? -1 : 0}
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled) setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          const file = Array.from(e.dataTransfer.files).find((f) => /^image\//.test(f.type));
          if (file) void handleBlob(file, file.name);
          else setError('Yang dilepas bukan berkas gambar PNG/JPEG/WebP.');
        }}
        onPaste={(e) => {
          const file = Array.from(e.clipboardData.files).find((f) => /^image\//.test(f.type));
          if (file) {
            e.preventDefault();
            void handleBlob(file, file.name || 'tempel.png');
          }
        }}
        className={`flex flex-wrap items-center gap-2 rounded-lg border border-dashed p-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring-focus)] ${
          dragOver ? 'border-[var(--brand-primary)] bg-[var(--brand-tint)]' : 'border-[var(--border-control)] bg-[var(--bg-surface)]'
        }`}
      >
        {previewUrl ? (
          <button
            type="button"
            onClick={() => setZoomed((z) => !z)}
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
            aria-label={zoomed ? `Perkecil ${label}` : `Perbesar ${label}`}
          >
            <img src={previewUrl} alt={previewAlt || label} className={zoomed ? 'max-h-80 max-w-full object-contain' : 'h-14 w-20 object-contain'} />
          </button>
        ) : (
          <span className="text-[var(--fg-muted)]">Belum ada gambar. Seret ke sini, tempel (Ctrl+V), atau pilih berkas.</span>
        )}
        <div className="flex flex-wrap gap-1.5">
          <label
            htmlFor={inputId}
            className={`inline-flex min-h-[32px] cursor-pointer items-center gap-1 rounded-md border border-[var(--border-control)] bg-[var(--bg-surface)] px-2 font-medium text-[var(--brand-primary)] ${disabled || busy ? 'pointer-events-none opacity-50' : ''}`}
          >
            <ImagePlus className="h-3.5 w-3.5" aria-hidden="true" />
            {pickLabel ?? (previewUrl ? 'Ganti gambar' : 'Pilih gambar')}
          </label>
          <input
            id={inputId}
            type="file"
            accept={ACCEPT}
            className="sr-only"
            disabled={disabled || busy}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void handleBlob(file, file.name);
            }}
          />
          <Button type="button" size="xs" variant="outline" disabled={disabled || busy} onClick={() => void pasteFromClipboard()}>
            <ClipboardPaste className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Tempel</span>
          </Button>
          {previewUrl && (
            <Button type="button" size="xs" variant="ghost" onClick={() => setZoomed((z) => !z)}>
              {zoomed ? <ZoomOut className="h-3.5 w-3.5" aria-hidden="true" /> : <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />}
              <span>{zoomed ? 'Perkecil' : 'Perbesar'}</span>
            </Button>
          )}
          {previewUrl && onRemove && (
            <Button type="button" size="xs" variant="ghost" disabled={disabled || busy} onClick={onRemove}>
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Hapus</span>
            </Button>
          )}
        </div>
      </div>
      {(busy || progressText) && (
        <p role="status" className="text-[11px] text-[var(--fg-muted)]">
          {progressText || 'Memproses gambar…'}
        </p>
      )}
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--status-danger)]">
          <span>{error} Gambar sebelumnya tetap dipakai.</span>
          {lastBlobRef.current && (
            <Button type="button" size="xs" variant="outline" onClick={() => lastBlobRef.current && void handleBlob(lastBlobRef.current.blob, lastBlobRef.current.name)}>
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Coba lagi</span>
            </Button>
          )}
        </div>
      )}
    </div>
  );
};
