import React, { useEffect, useMemo, useState } from 'react';
import { CornerDownLeft, Search, Star } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

export interface QuickNavEntry {
  id: string;
  label: string;
  groupLabel: string;
  to: string;
  keywords?: string;
}

export interface QuickNavPaletteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  entries: QuickNavEntry[];
  userId?: string;
  role?: string;
  onNavigate: (to: string) => void;
}

const MAX_FAVORITES = 5;

function buildFavKey(userId?: string, role?: string): string {
  return `mas-v4-quicknav-favs:${userId || 'anon'}:${role || 'GUEST'}`;
}

function readFavoriteIds(storageKey: string, validIds: Set<string>): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage?.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is string => typeof x === 'string' && validIds.has(x))
      .slice(0, MAX_FAVORITES);
  } catch {
    return [];
  }
}

/**
 * FD-ADM-03: Client-side role-scoped Quick Navigation Palette (`Ctrl+K` / `Cmd+K`).
 * Strictly searches role-permitted routes (zero extra DB search requests) and guards `Enter` against IME composition.
 */
export const QuickNavPaletteDialog: React.FC<QuickNavPaletteDialogProps> = ({
  open,
  onOpenChange,
  entries,
  userId,
  role,
  onNavigate,
}) => {
  const storageKey = buildFavKey(userId, role);
  const validIds = useMemo(() => new Set(entries.map((e) => e.id)), [entries]);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [favoriteIds, setFavoriteIds] = useState<string[]>(() => readFavoriteIds(storageKey, validIds));

  useEffect(() => {
    setFavoriteIds(readFavoriteIds(storageKey, validIds));
  }, [storageKey, validIds]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
    }
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const favSet = new Set(favoriteIds);
    const matches = entries.filter((entry) => {
      if (!q) return true;
      return (
        entry.label.toLowerCase().includes(q) ||
        entry.groupLabel.toLowerCase().includes(q) ||
        entry.to.toLowerCase().includes(q) ||
        (entry.keywords ?? '').toLowerCase().includes(q)
      );
    });
    return matches.sort((a, b) => {
      const af = favSet.has(a.id) ? 0 : 1;
      const bf = favSet.has(b.id) ? 0 : 1;
      return af - bf;
    });
  }, [entries, favoriteIds, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  const toggleFavorite = (id: string) => {
    setFavoriteIds((prev) => {
      const exists = prev.includes(id);
      const next = exists
        ? prev.filter((x) => x !== id)
        : [id, ...prev].slice(0, MAX_FAVORITES);
      if (typeof window !== 'undefined') {
        try {
          window.localStorage?.setItem(storageKey, JSON.stringify(next));
        } catch {
          // ignore quota error
        }
      }
      return next;
    });
  };

  const selectEntry = (entry: QuickNavEntry) => {
    onOpenChange(false);
    onNavigate(entry.to);
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // Modern Web Guidance `ime-safe-enter-submit` (prevents spurious WebKit/IME confirmation on keyCode 229)
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length > 0) setActiveIndex((i) => (i + 1) % filtered.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length > 0) setActiveIndex((i) => (i - 1 + filtered.length) % filtered.length);
    } else if (e.key === 'Enter') {
      const target = filtered[activeIndex];
      if (target) {
        e.preventDefault();
        selectEntry(target);
      }
    }
  };

  return (
    <NativeDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Navigasi Cepat (Ctrl+K)"
      description="Cari halaman sesuai kewenangan peran Anda tanpa memuat ulang atau kueri basis data tambahan."
      closedBy="any"
      className="mas-dialog-wide"
    >
      <div className="space-y-3">
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--fg-muted)]"
            aria-hidden="true"
          />
          <Input
            data-autofocus
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder="Ketik nama menu, rute, atau fitur..."
            aria-label="Cari menu navigasi cepat"
            className="pl-9"
          />
        </div>

        <p className="text-[11px] text-[var(--fg-muted)]">
          Favorit tersemat ({favoriteIds.length}/{MAX_FAVORITES}) · Gunakan panah ↑/↓ lalu Enter untuk membuka.
        </p>

        {filtered.length === 0 ? (
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-6 text-center text-xs text-[var(--fg-secondary)]">
            Tidak ada menu yang cocok dengan kata kunci &ldquo;{query.trim()}&rdquo;.
          </div>
        ) : (
          <ul
            role="listbox"
            aria-label="Hasil pencarian navigasi"
            className="max-h-[45dvh] divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-lg border border-[var(--border-subtle)]"
          >
            {filtered.map((entry, idx) => {
              const isFav = favoriteIds.includes(entry.id);
              const isActive = idx === activeIndex;
              return (
                <li
                  key={entry.id}
                  role="option"
                  aria-selected={isActive}
                  className={cn(
                    'flex items-center justify-between gap-2 px-3 py-2 text-xs',
                    isActive ? 'bg-[var(--brand-tint)]/60' : 'hover:bg-[var(--bg-subtle)]'
                  )}
                >
                  <button
                    type="button"
                    onClick={() => selectEntry(entry)}
                    className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-semibold text-[var(--fg-primary)]">{entry.label}</p>
                      <p className="truncate text-[11px] text-[var(--fg-muted)]">
                        {entry.groupLabel} · <span className="font-mono">{entry.to}</span>
                      </p>
                    </div>
                    <CornerDownLeft className="h-3.5 w-3.5 shrink-0 text-[var(--fg-muted)]" aria-hidden="true" />
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={isFav ? `Hapus ${entry.label} dari favorit` : `Sematkan ${entry.label} ke favorit`}
                    aria-pressed={isFav}
                    onClick={() => toggleFavorite(entry.id)}
                  >
                    <Star
                      className={cn('h-3.5 w-3.5', isFav ? 'fill-amber-400 text-amber-500' : 'text-[var(--fg-muted)]')}
                      aria-hidden="true"
                    />
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </NativeDialog>
  );
};
