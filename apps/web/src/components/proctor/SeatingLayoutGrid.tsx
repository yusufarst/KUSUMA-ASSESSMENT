import { useMemo, useState } from 'react';
import { Select } from '@/components/ui/input';
import { cn } from '@/lib/utils';

export interface SeatCell {
  key: string;
  nama: string;
  kelas: string;
  groupLabel: string;
  statusLabel: string;
  tone: 'neutral' | 'brand' | 'success' | 'warning' | 'danger' | 'info';
}

const TONE: Record<SeatCell['tone'], string> = {
  neutral: 'border-[var(--border-subtle)] bg-[var(--bg-surface)]',
  brand: 'border-[var(--brand-tint-border)] bg-[var(--brand-tint)]',
  info: 'border-[var(--brand-tint-border)] bg-[var(--brand-tint)]',
  success: 'border-[var(--status-success-border)] bg-[var(--status-success-bg)]',
  warning: 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)]',
  danger: 'border-[var(--status-danger)] bg-[var(--destructive-surface)]',
};

/**
 * SL6 F02 — interactive seating layout for the Pengawas Ruang. Seat numbers follow the official canonical order
 * (class → name → NIS) of the participants already loaded for the room snapshot; no per-seat requests are made.
 * The layout is an order aid, not a verified physical seat map (the database has no seat coordinates).
 */
export function SeatingLayoutGrid({ seats, onSelect }: { seats: readonly SeatCell[]; onSelect?: (key: string) => void }) {
  const [cols, setCols] = useState(6);
  const rows = useMemo(() => Math.ceil(seats.length / cols), [seats.length, cols]);
  return (
    <div className="space-y-2.5 p-3" data-testid="seating-layout">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-[var(--fg-secondary)]">
          {seats.length} kursi · denah urutan daftar hadir saja (bukan koordinat kursi fisik terverifikasi; urutan resmi: kelas, nama, NIS).
        </p>
        <label className="flex items-center gap-1.5 text-xs text-[var(--fg-secondary)]">
          Kolom
          <Select aria-label="Jumlah kolom denah" value={String(cols)} onChange={(e) => setCols(Number(e.target.value))} className="h-7 w-16 text-xs">
            {[4, 5, 6, 7, 8].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </Select>
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--fg-secondary)]" aria-label="Legenda prioritas tinjauan pengawas">
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded-sm border border-[var(--status-danger)] bg-[var(--destructive-surface)]" aria-hidden="true" />
          <span>Perlu bantuan / terblokir</span>
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded-sm border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)]" aria-hidden="true" />
          <span>Butuh perhatian / grace</span>
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded-sm border border-[var(--brand-tint-border)] bg-[var(--brand-tint)]" aria-hidden="true" />
          <span>Sedang mengerjakan</span>
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded-sm border border-[var(--status-success-border)] bg-[var(--status-success-bg)]" aria-hidden="true" />
          <span>Sudah selesai</span>
        </span>
      </div>
      <p className="text-center text-[10px] font-semibold uppercase tracking-wide text-[var(--fg-muted)]">Depan ruang (meja pengawas)</p>
      <div className="overflow-x-auto pb-1">
        <ol
          className="grid gap-1.5"
          style={{ gridTemplateColumns: `repeat(${cols}, minmax(5.25rem, 1fr))` }}
          aria-label={`Denah ${rows} baris × ${cols} kolom`}
        >
          {seats.map((s, i) => (
            <li key={s.key}>
              <button
                type="button"
                onClick={() => onSelect?.(s.key)}
                className={cn('w-full min-w-0 rounded-lg border p-1.5 text-left text-[11px] leading-tight transition-colors hover:border-[var(--brand-primary)] focus-visible:outline-2 focus-visible:outline-[var(--brand-primary)]', TONE[s.tone])}
                aria-label={`Kursi ${i + 1}: ${s.nama}, ${s.kelas}, ${s.statusLabel}`}
              >
                <span className="block font-semibold tabular-nums text-[var(--fg-muted)]">{i + 1}</span>
                <span className="block truncate font-medium text-[var(--fg-primary)]">{s.nama}</span>
                <span className="block truncate text-[var(--fg-secondary)]">{s.statusLabel}</span>
              </button>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
