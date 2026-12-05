import React from 'react';
import { Label } from '@/components/ui/input';
import { EXCEPTIONAL_REASON_MAX, EXCEPTIONAL_REASON_MIN } from './exceptionalReason';
import { MEDIA_EXCEPTIONAL_MAX_BYTES, MEDIA_STANDARD_MAX_BYTES } from '@/lib/examMedia';

export interface ExceptionalMediaReasonFieldProps {
  /** Size (bytes) of the optimized full-resolution image that exceeds the ordinary budget. */
  fullBytes: number;
  value: string;
  onChange: (value: string) => void;
}

/**
 * SL6 exceptional media request (ADMIN/GURU only; the server re-validates role, reason and the absolute 500 KiB limit).
 * Shown only when the optimized image still needs more than the ordinary 300 KiB budget to stay readable.
 */
export const ExceptionalMediaReasonField: React.FC<ExceptionalMediaReasonFieldProps> = ({ fullBytes, value, onChange }) => {
  const id = React.useId();
  const length = value.trim().length;
  const tooShort = length > 0 && length < EXCEPTIONAL_REASON_MIN;
  return (
    <div className="space-y-1.5 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-3 text-sm">
      <p className="font-semibold text-[var(--fg-primary)]">Gambar ini perlu ukuran lebih besar agar tetap terbaca</p>
      <p className="text-xs text-[var(--fg-secondary)]">
        Setelah dioptimalkan, gambar masih {Math.ceil(fullBytes / 1024)} KiB. Batas biasa {Math.floor(MEDIA_STANDARD_MAX_BYTES / 1024)} KiB;
        batas mutlak {Math.floor(MEDIA_EXCEPTIONAL_MAX_BYTES / 1024)} KiB hanya untuk gambar yang benar-benar perlu detail
        dan harus disertai alasan. Bila ragu, ganti gambar dengan versi yang lebih sederhana, teks, tabel, atau rumus.
      </p>
      <Label htmlFor={id} requiredMark>
        Alasan gambar perlu detail ({EXCEPTIONAL_REASON_MIN}–{EXCEPTIONAL_REASON_MAX} karakter)
      </Label>
      <textarea
        id={id}
        rows={2}
        maxLength={EXCEPTIONAL_REASON_MAX}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={tooShort}
        aria-describedby={`${id}-count`}
        placeholder="Contoh: peta dengan label kecil yang harus terbaca siswa."
        className="min-h-[56px] w-full rounded-md border border-[var(--border-control)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-sm text-[var(--fg-primary)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring-focus)]"
      />
      <p id={`${id}-count`} className={`text-[11px] ${tooShort ? 'text-[var(--status-danger)]' : 'text-[var(--fg-muted)]'}`}>
        {length}/{EXCEPTIONAL_REASON_MAX} karakter{tooShort ? ` — minimal ${EXCEPTIONAL_REASON_MIN}` : ''}
      </p>
    </div>
  );
};
