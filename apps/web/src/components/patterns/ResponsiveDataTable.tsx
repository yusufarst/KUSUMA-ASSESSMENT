import React, { useEffect, useId, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  ArrowUpDown,
  Columns3,
  RotateCcw,
  Rows3,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { cn } from '@/lib/utils';

export type SortValue = string | number | Date | boolean | null | undefined;

export interface ResponsiveColumn<T> {
  key: string;
  header: string;
  isRowHeader?: boolean;
  headerClassName?: string;
  cellClassName?: string;
  render: (row: T, rowIndex: number) => React.ReactNode;
  /** Enables client-side sorting when provided (or sortable=true). */
  sortValue?: (row: T) => SortValue;
  sortable?: boolean;
  /** Locks critical identity/status/action columns from being hidden. */
  essential?: boolean;
  /** Optionally hide secondary columns initially until the user toggles them on. */
  defaultHidden?: boolean;
}

export interface ResponsiveTableSelection<T> {
  selectedKeys: Set<string>;
  onToggleRow: (key: string) => void;
  onToggleAllPage: (pageSelectableKeys: string[]) => void;
  isRowSelectable?: (row: T) => boolean;
  rowSelectionLabel?: (row: T) => string;
}

export interface ResponsiveDataTableProps<T> {
  caption: string;
  columns: Array<ResponsiveColumn<T>>;
  rows: T[];
  getRowKey: (row: T) => string;
  className?: string;
  showRowNumbers?: boolean;
  rowNumberOffset?: number;
  selection?: ResponsiveTableSelection<T>;
  /** Scope ID to persist column visibility, column order & density per userId+tableId. */
  tableId?: string;
  userId?: string;
  /** Displays an explicit badge clarifying that sorting applies to the active page only. */
  isPaginatedSubset?: boolean;
  enableColumnControls?: boolean;
  enableDensityToggle?: boolean;
  defaultDensity?: 'compact' | 'standard';
  /** Auto-enable sorting when columns declare sortValue (default true). */
  enableSorting?: boolean;
}

interface TablePrefs {
  density: 'compact' | 'standard';
  hiddenKeys: string[];
  orderKeys: string[];
}

const idCollator = new Intl.Collator('id', { numeric: true, sensitivity: 'base' });

function toComparableNumber(val: SortValue): number | null {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (val instanceof Date) {
    const ms = val.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof val === 'boolean') return val ? 1 : 0;
  return null;
}

function compareSortValues(a: SortValue, b: SortValue): number {
  const aMissing = a === null || a === undefined || a === '';
  const bMissing = b === null || b === undefined || b === '';
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;

  const numA = toComparableNumber(a);
  const numB = toComparableNumber(b);
  if (numA !== null && numB !== null) {
    return numA - numB;
  }
  return idCollator.compare(String(a), String(b));
}

function readTablePrefs(storageKey: string | null, columns: Array<{ key: string; essential?: boolean; defaultHidden?: boolean }>, defaultDensity: 'compact' | 'standard'): TablePrefs {
  const fallback: TablePrefs = {
    density: defaultDensity,
    hiddenKeys: columns.filter((c) => !c.essential && c.defaultHidden).map((c) => c.key),
    orderKeys: columns.map((c) => c.key),
  };
  if (!storageKey || typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage?.getItem(storageKey);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
    const p = parsed as Partial<TablePrefs>;
    const known = new Set(columns.map((c) => c.key));
    const essential = new Set(columns.filter((c) => c.essential || c.key === 'aksi' || c.key === 'actions').map((c) => c.key));
    const density = p.density === 'standard' || p.density === 'compact' ? p.density : fallback.density;
    const hiddenKeys = Array.isArray(p.hiddenKeys)
      ? p.hiddenKeys.filter((k): k is string => typeof k === 'string' && known.has(k) && !essential.has(k))
      : fallback.hiddenKeys;
    const rawOrder = Array.isArray(p.orderKeys)
      ? p.orderKeys.filter((k): k is string => typeof k === 'string' && known.has(k))
      : [];
    const seen = new Set(rawOrder);
    const orderKeys = [...rawOrder, ...columns.map((c) => c.key).filter((k) => !seen.has(k))];
    return { density, hiddenKeys, orderKeys };
  } catch {
    return fallback;
  }
}

/**
 * Container-aware semantic table (`responsive-table` + `sortable-table` Modern Web Guidance):
 * - `<button type="button">` inside `<th scope="col">`; `aria-sort` strictly on active `<th>` only (never `'none'`, never on button)
 * - Numeric-aware `Intl.Collator('id')`, single `role="status"` announcer (never `aria-live` on `<table>`)
 * - Bounded paginated-subset disclosure + persisted column visibility/order/density (`userId+tableId`) with locked essentials
 */
export function ResponsiveDataTable<T>({
  caption,
  columns,
  rows,
  getRowKey,
  className,
  showRowNumbers = true,
  rowNumberOffset = 0,
  selection,
  tableId,
  userId,
  isPaginatedSubset = false,
  enableColumnControls = false,
  enableDensityToggle = false,
  defaultDensity = 'compact',
  enableSorting = true,
}: ResponsiveDataTableProps<T>) {
  const captionId = useId();
  const storageKey = tableId ? `mas-v4-table:${userId || 'anon'}:${tableId}` : null;

  const [prefs, setPrefs] = useState<TablePrefs>(() => readTablePrefs(storageKey, columns, defaultDensity));
  const [sortState, setSortState] = useState<{ key: string; dir: 'ascending' | 'descending' } | null>(null);
  const [sortAnnouncement, setSortAnnouncement] = useState<string>('');
  const [customizeOpen, setCustomizeOpen] = useState(false);

  useEffect(() => {
    setPrefs(readTablePrefs(storageKey, columns, defaultDensity));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey, defaultDensity]);

  const persistPrefs = (next: TablePrefs) => {
    setPrefs(next);
    if (storageKey && typeof window !== 'undefined') {
      try {
        window.localStorage?.setItem(storageKey, JSON.stringify(next));
      } catch {
        // ignore quota errors
      }
    }
  };

  const orderedColumns = useMemo(() => {
    if (!enableColumnControls && !tableId) return columns;
    const byKey = new Map(columns.map((c) => [c.key, c]));
    const out: Array<ResponsiveColumn<T>> = [];
    for (const key of prefs.orderKeys) {
      const col = byKey.get(key);
      if (col) out.push(col);
    }
    for (const col of columns) {
      if (!out.some((x) => x.key === col.key)) out.push(col);
    }
    return out;
  }, [columns, enableColumnControls, prefs.orderKeys, tableId]);

  const hiddenSet = useMemo(() => new Set(prefs.hiddenKeys), [prefs.hiddenKeys]);

  const visibleColumns = useMemo(
    () =>
      orderedColumns.filter(
        (col) => col.essential || col.key === 'aksi' || col.key === 'actions' || !hiddenSet.has(col.key)
      ),
    [hiddenSet, orderedColumns]
  );

  const hasSortableColumn = enableSorting && visibleColumns.some((c) => typeof c.sortValue === 'function' || c.sortable);

  const sortedRows = useMemo(() => {
    if (!enableSorting || !sortState) return rows;
    const col = columns.find((c) => c.key === sortState.key);
    if (!col || !col.sortValue) return rows;
    const extractor = col.sortValue;
    const dirMult = sortState.dir === 'ascending' ? 1 : -1;
    return rows
      .map((item, idx) => ({ item, idx, v: extractor(item) }))
      .sort((a, b) => {
        const cmp = compareSortValues(a.v, b.v);
        if (cmp !== 0) return cmp * dirMult;
        return a.idx - b.idx;
      })
      .map((x) => x.item);
  }, [columns, enableSorting, rows, sortState]);

  const handleSortClick = (col: ResponsiveColumn<T>) => {
    if (!enableSorting || typeof col.sortValue !== 'function') return;
    setSortState((prev) => {
      let next: { key: string; dir: 'ascending' | 'descending' };
      if (prev && prev.key === col.key) {
        next = { key: col.key, dir: prev.dir === 'ascending' ? 'descending' : 'ascending' };
      } else {
        next = { key: col.key, dir: 'ascending' };
      }
      setSortAnnouncement(
        `Tabel diurutkan menurut ${col.header} secara ${next.dir === 'ascending' ? 'menaik' : 'menurun'}${isPaginatedSubset ? ' pada halaman aktif' : ''}.`
      );
      return next;
    });
  };

  const toggleColumnVisibility = (col: ResponsiveColumn<T>) => {
    if (col.essential || col.key === 'aksi' || col.key === 'actions') return;
    const nextHidden = hiddenSet.has(col.key)
      ? prefs.hiddenKeys.filter((k) => k !== col.key)
      : [...prefs.hiddenKeys, col.key];
    persistPrefs({ ...prefs, hiddenKeys: nextHidden });
  };

  const moveColumnOrder = (key: string, delta: -1 | 1) => {
    const order = [...orderedColumns.map((c) => c.key)];
    const idx = order.indexOf(key);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= order.length) return;
    const [moved] = order.splice(idx, 1);
    order.splice(nextIdx, 0, moved!);
    persistPrefs({ ...prefs, orderKeys: order });
  };

  const resetTablePrefs = () => {
    const clean: TablePrefs = {
      density: defaultDensity,
      hiddenKeys: columns.filter((c) => !c.essential && c.defaultHidden).map((c) => c.key),
      orderKeys: columns.map((c) => c.key),
    };
    persistPrefs(clean);
    setSortState(null);
    setSortAnnouncement('Pengaturan kolom dan urutan tabel dikembalikan ke bawaan.');
  };

  const hasExplicitRowHeader = visibleColumns.some((col) => Boolean(col.isRowHeader));
  const selectableKeysOnPage = selection
    ? sortedRows
        .filter((row) => (selection.isRowSelectable ? selection.isRowSelectable(row) : true))
        .map((row) => getRowKey(row))
    : [];
  const selectedOnPageCount = selection
    ? selectableKeysOnPage.filter((k) => selection.selectedKeys.has(k)).length
    : 0;
  const allPageSelected =
    Boolean(selection) &&
    selectableKeysOnPage.length > 0 &&
    selectedOnPageCount === selectableKeysOnPage.length;

  const showToolbar =
    enableColumnControls || enableDensityToggle || (isPaginatedSubset && (sortState !== null || hasSortableColumn));

  return (
    <div className="space-y-1.5">
      {showToolbar && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            {isPaginatedSubset && (
              <span className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--fg-secondary)]">
                <ArrowUpDown className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>Mengurutkan halaman aktif saja</span>
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {enableDensityToggle && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() =>
                  persistPrefs({
                    ...prefs,
                    density: prefs.density === 'compact' ? 'standard' : 'compact',
                  })
                }
              >
                <Rows3 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Kepadatan: {prefs.density === 'compact' ? 'Ringkas' : 'Standar'}</span>
              </Button>
            )}
            {enableColumnControls && (
              <Button type="button" variant="outline" size="xs" onClick={() => setCustomizeOpen(true)}>
                <Columns3 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Kolom</span>
              </Button>
            )}
          </div>
        </div>
      )}

      <div
        tabIndex={0}
        role="region"
        aria-labelledby={captionId}
        className={cn(
          'table-region-wrapper',
          prefs.density === 'standard' ? '[&_td]:py-2.5 [&_th]:py-2.5' : undefined,
          className
        )}
      >
        <Table>
          <TableCaption id={captionId}>{caption}</TableCaption>
          <TableHeader>
            <TableRow>
              {selection && (
                <TableHead scope="col" className="w-10 text-center">
                  <input
                    type="checkbox"
                    aria-label="Pilih semua baris di halaman ini"
                    disabled={selectableKeysOnPage.length === 0}
                    checked={allPageSelected}
                    onChange={() => selection.onToggleAllPage(selectableKeysOnPage)}
                    className="h-4 w-4 cursor-pointer accent-[var(--brand-primary)] disabled:cursor-not-allowed"
                  />
                </TableHead>
              )}
              {showRowNumbers && (
                <TableHead scope="col" className="w-12 text-center tabular-nums">
                  No.
                </TableHead>
              )}
              {visibleColumns.map((col) => {
                const isSortable = enableSorting && typeof col.sortValue === 'function';
                const activeSort = sortState?.key === col.key ? sortState.dir : undefined;
                return (
                  <TableHead
                    key={col.key}
                    scope="col"
                    aria-sort={activeSort}
                    className={col.headerClassName}
                  >
                    {isSortable ? (
                      <button
                        type="button"
                        aria-description={`Urutkan tabel berdasarkan kolom ${col.header}`}
                        onClick={() => handleSortClick(col)}
                        className="inline-flex w-full items-center gap-1 rounded px-0.5 py-0.5 text-left font-semibold text-inherit hover:text-[var(--brand-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring-focus)]"
                      >
                        <span className="truncate">{col.header}</span>
                        {activeSort === 'ascending' ? (
                          <ArrowUp className="h-3.5 w-3.5 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
                        ) : activeSort === 'descending' ? (
                          <ArrowDown className="h-3.5 w-3.5 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
                        ) : (
                          <ArrowDownUp className="h-3 w-3 shrink-0 opacity-45" aria-hidden="true" />
                        )}
                      </button>
                    ) : (
                      col.header
                    )}
                  </TableHead>
                );
              })}
            </TableRow>
          </TableHeader>
          <TableBody>
            {sortedRows.map((row, rowIndex) => {
              const rowKey = getRowKey(row);
              const rowSelectable = selection
                ? selection.isRowSelectable
                  ? selection.isRowSelectable(row)
                  : true
                : false;
              const isSelected = Boolean(selection && selection.selectedKeys.has(rowKey));
              return (
                <TableRow
                  key={rowKey}
                  className={isSelected ? 'bg-[var(--brand-tint)]/35' : undefined}
                >
                  {selection && (
                    <TableCell data-label="Pilih" className="w-10 text-center">
                      <input
                        type="checkbox"
                        aria-label={
                          selection.rowSelectionLabel
                            ? selection.rowSelectionLabel(row)
                            : `Pilih baris ${rowNumberOffset + rowIndex + 1}`
                        }
                        disabled={!rowSelectable}
                        checked={isSelected}
                        onChange={() => selection.onToggleRow(rowKey)}
                        className="h-4 w-4 cursor-pointer accent-[var(--brand-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                      />
                    </TableCell>
                  )}
                  {showRowNumbers && (
                    <TableCell
                      data-label="No."
                      className="w-12 text-center font-mono text-xs tabular-nums text-[var(--fg-muted)]"
                    >
                      {rowNumberOffset + rowIndex + 1}
                    </TableCell>
                  )}
                  {visibleColumns.map((col, idx) =>
                    (hasExplicitRowHeader ? Boolean(col.isRowHeader) : idx === 0) ? (
                      <th
                        key={col.key}
                        scope="row"
                        className={cn('align-middle font-medium text-[var(--fg-primary)]', col.cellClassName)}
                      >
                        {col.render(row, rowIndex)}
                      </th>
                    ) : (
                      <TableCell key={col.key} data-label={col.header} className={col.cellClassName}>
                        {col.render(row, rowIndex)}
                      </TableCell>
                    )
                  )}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      {/* Single polite live region for sortable-table screen reader updates */}
      <div role="status" aria-live="polite" className="sr-only">
        {sortAnnouncement}
      </div>

      {enableColumnControls && (
        <NativeDialog
          open={customizeOpen}
          onOpenChange={setCustomizeOpen}
          title="Pengaturan Kolom & Tampilan Tabel"
          description="Tampilkan, sembunyikan, atau atur urutan kolom non-esensial. Kolom identitas, status, dan aksi tetap terkunci."
          closedBy="any"
        >
          <div className="space-y-3 text-xs">
            <ul className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)]">
              {orderedColumns.map((col, idx) => {
                const locked = Boolean(col.essential || col.key === 'aksi' || col.key === 'actions');
                const visible = locked || !hiddenSet.has(col.key);
                return (
                  <li key={col.key} className="flex items-center justify-between gap-2 px-3 py-2">
                    <label className="flex min-w-0 cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={visible}
                        disabled={locked}
                        onChange={() => toggleColumnVisibility(col)}
                        className="h-4 w-4 accent-[var(--brand-primary)] disabled:opacity-50"
                      />
                      <span className="truncate font-medium text-[var(--fg-primary)]">{col.header}</span>
                      {locked && (
                        <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--fg-muted)]">
                          Wajib
                        </span>
                      )}
                    </label>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={idx === 0}
                        aria-label={`Geser kolom ${col.header} ke atas`}
                        onClick={() => moveColumnOrder(col.key, -1)}
                      >
                        <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={idx === orderedColumns.length - 1}
                        aria-label={`Geser kolom ${col.header} ke bawah`}
                        onClick={() => moveColumnOrder(col.key, 1)}
                      >
                        <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <Button type="button" variant="outline" size="xs" onClick={resetTablePrefs}>
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Reset Tampilan</span>
              </Button>
              <Button type="button" size="sm" onClick={() => setCustomizeOpen(false)}>
                Selesai
              </Button>
            </div>
          </div>
        </NativeDialog>
      )}
    </div>
  );
}
