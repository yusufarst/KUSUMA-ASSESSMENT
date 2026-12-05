import React, { useRef, useState } from 'react';
import { Search, SlidersHorizontal, X } from 'lucide-react';
import { ActionMenu, type ActionMenuItem } from '@/components/patterns/ActionMenu';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

export interface ResponsiveToolbarProps {
  ariaLabel: string;
  search?: {
    id: string;
    label: string;
    value: string;
    onChange: (value: string) => void;
    placeholder: string;
  };
  /** Filter selects or pills rendered beside search on desktop and collapsible on small screens when needed */
  filters?: React.ReactNode;
  activeFilterCount?: number;
  /** Primary action kept visible and never wrapped */
  primaryAction?: React.ReactNode;
  /** Secondary buttons rendered cleanly beside primaryAction on wide desktop or tucked neatly into overflow */
  secondaryActions?: React.ReactNode;
  overflowItems?: ActionMenuItem[];
  overflowLabel?: string;
  className?: string;
}

/**
 * Adaptive single-row/compact toolbar (`toolbar` guide):
 * - Explicit `role="toolbar"` + `aria-label` + `role="group"` + `role="separator"`
 * - Progressive ArrowLeft/ArrowRight/Home/End keyboard navigation when native focusgroup isn't present
 * - Search fills available width; buttons never wrap text mid-label (`whitespace-nowrap shrink-0`)
 */
export const ResponsiveToolbar: React.FC<ResponsiveToolbarProps> = ({
  ariaLabel,
  search,
  filters,
  activeFilterCount = 0,
  primaryAction,
  secondaryActions,
  overflowItems = [],
  overflowLabel = 'Aksi lainnya',
  className,
}) => {
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);

  const handleToolbarKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (!target || target.tagName === 'INPUT' || target.tagName === 'SELECT') return;
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;

    const focusables = Array.from(
      toolbarRef.current?.querySelectorAll<HTMLElement>(
        'button:not(:disabled), a[href], select:not(:disabled), input:not(:disabled)'
      ) ?? []
    ).filter((el) => el.offsetParent !== null);

    const idx = focusables.indexOf(target);
    if (idx < 0 || focusables.length === 0) return;
    e.preventDefault();
    if (e.key === 'ArrowRight') focusables[(idx + 1) % focusables.length]?.focus();
    else if (e.key === 'ArrowLeft') focusables[(idx - 1 + focusables.length) % focusables.length]?.focus();
    else if (e.key === 'Home') focusables[0]?.focus();
    else if (e.key === 'End') focusables[focusables.length - 1]?.focus();
  };

  const hasActions = Boolean(primaryAction || secondaryActions || overflowItems.length > 0);

  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={ariaLabel}
      onKeyDown={handleToolbarKeyDown}
      className={cn(
        'flex flex-col gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2 sm:px-4',
        className
      )}
    >
      <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
        <div role="group" aria-label="Pencarian dan filter" className="flex min-w-0 flex-1 flex-wrap items-center gap-2 sm:flex-nowrap">
          {search && (
            <div className="relative min-w-0 flex-1">
              <label htmlFor={search.id} className="sr-only">
                {search.label}
              </label>
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--fg-muted)]"
                aria-hidden="true"
              />
              <Input
                id={search.id}
                type="search"
                value={search.value}
                onChange={(e) => search.onChange(e.target.value)}
                placeholder={search.placeholder}
                className="pl-9 pr-8"
              />
              {search.value && (
                <button
                  type="button"
                  aria-label="Hapus pencarian"
                  onClick={() => search.onChange('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-[var(--fg-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--fg-primary)]"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {filters && (
            <>
              <Button
                type="button"
                size="sm"
                variant={mobileFiltersOpen || activeFilterCount > 0 ? 'secondary' : 'outline'}
                onClick={() => setMobileFiltersOpen((v) => !v)}
                aria-expanded={mobileFiltersOpen}
                className="shrink-0 sm:hidden"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Filter{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}</span>
              </Button>
              <div className="hidden min-w-0 items-center gap-2 sm:flex">{filters}</div>
            </>
          )}
        </div>

        {hasActions && (
          <>
            <div
              role="separator"
              aria-orientation="vertical"
              className="hidden h-6 w-px shrink-0 bg-[var(--border-subtle)] lg:block"
            />
            <div role="group" aria-label="Aksi utama" className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2 sm:shrink-0 sm:flex-nowrap">
              {secondaryActions}
              {primaryAction}
              {overflowItems.length > 0 && (
                <ActionMenu items={overflowItems} triggerLabel={overflowLabel} variant="outline" size="sm" />
              )}
            </div>
          </>
        )}
      </div>

      {filters && mobileFiltersOpen && (
        <div className="grid grid-cols-1 gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 sm:hidden">
          {filters}
        </div>
      )}
    </div>
  );
};
