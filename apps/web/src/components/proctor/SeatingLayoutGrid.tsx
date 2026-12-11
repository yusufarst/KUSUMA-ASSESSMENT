import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Clock,
  HelpCircle,
  Lock,
  PenLine,
  RefreshCw,
  WifiOff,
  XCircle,
} from 'lucide-react';
import { Select } from '@/components/ui/input';
import {
  MONITORING_LEGEND_ITEMS,
  resolveMonitoringVisualStatus,
  type MonitoringIconId,
  type MonitoringSemanticStatus,
  type ResolvedMonitoringStatus,
} from '@/lib/monitoringStatusModel';
import { cn } from '@/lib/utils';

export interface SeatCell {
  key: string;
  /** Official 1-based physical seat index (never renumbered by status changes or filtering). */
  seatNumber?: number;
  nama: string;
  kelas: string;
  groupLabel: string;
  statusLabel: string;
  tone: 'neutral' | 'brand' | 'success' | 'warning' | 'danger' | 'info';
  /** Optional authoritative multi-dimensional status from monitoringStatusModel.ts */
  resolved?: ResolvedMonitoringStatus;
  /** Optional violation count for accessible description */
  violationCount?: number;
}

export interface SeatingLayoutGridProps {
  seats: readonly SeatCell[];
  onSelect?: (key: string) => void;
  /** Optional controlled column count (4..8) for session-scoped persistence */
  cols?: number;
  onColsChange?: (nextCols: number) => void;
  /** Optional controlled animation toggle for session-scoped persistence */
  animationsEnabled?: boolean;
  onAnimationsChange?: (enabled: boolean) => void;
  /** Honest stale indicator when monitoring client connection is interrupted */
  clientDataStale?: boolean;
  lastUpdatedLabel?: string | null;
}

function SeatStatusIcon({
  icon,
  className,
}: {
  icon: MonitoringIconId;
  className?: string;
}): React.ReactElement {
  const cls = cn('h-3.5 w-3.5 shrink-0', className);
  switch (icon) {
    case 'clock':
      return <Clock className={cls} aria-hidden="true" />;
    case 'pencil':
      return <PenLine className={cls} aria-hidden="true" />;
    case 'alert-circle':
      return <AlertCircle className={cls} aria-hidden="true" />;
    case 'alert-triangle':
      return <AlertTriangle className={cls} aria-hidden="true" />;
    case 'lock':
      return <Lock className={cls} aria-hidden="true" />;
    case 'wifi-off':
      return <WifiOff className={cls} aria-hidden="true" />;
    case 'refresh-cw':
      return <RefreshCw className={cls} aria-hidden="true" />;
    case 'check-circle':
      return <CheckCircle2 className={cls} aria-hidden="true" />;
    case 'x-circle':
      return <XCircle className={cls} aria-hidden="true" />;
    default:
      return <HelpCircle className={cls} aria-hidden="true" />;
  }
}

function resolveFallbackSeatStatus(s: SeatCell): ResolvedMonitoringStatus {
  if (s.resolved) return s.resolved;
  const upper = s.statusLabel.toUpperCase();
  if (upper.includes('DIHENTIKAN') || upper.includes('STOPPED')) {
    return resolveMonitoringVisualStatus({ status: 'STOPPED', attemptStatus: 'STOPPED' });
  }
  if (upper.includes('SELESAI') || upper.includes('SUBMITTED')) {
    return resolveMonitoringVisualStatus({ status: 'SUBMITTED', attemptStatus: 'SUBMITTED' });
  }
  if (upper.includes('TERBLOKIR') || upper.includes('TERKUNCI') || upper.includes('BLOCKED')) {
    return resolveMonitoringVisualStatus({ status: 'BLOCKED_VIOLATION', attemptStatus: 'IN_PROGRESS', isBlocked: true });
  }
  if (upper.includes('MASUK LAGI') || upper.includes('BANTUAN') || upper.includes('NEED_REENTRY')) {
    return resolveMonitoringVisualStatus({ status: 'NEED_REENTRY_CODE', attemptStatus: 'IN_PROGRESS', pendingReason: 'NEED_REENTRY_CODE' });
  }
  if (upper.includes('PERINGATAN') || upper.includes('GRACE')) {
    return resolveMonitoringVisualStatus({ status: 'GRACE_25S', attemptStatus: 'IN_PROGRESS' });
  }
  if (upper.includes('TERPUTUS')) {
    return resolveMonitoringVisualStatus({
      status: 'IN_PROGRESS',
      attemptStatus: 'IN_PROGRESS',
      lastHeartbeatAt: '2000-01-01T00:00:00.000Z',
      serverNowMs: Date.now(),
    });
  }
  if (upper.includes('MENGERJAKAN') || upper.includes('IN_PROGRESS') || s.tone === 'brand' || s.tone === 'info') {
    return resolveMonitoringVisualStatus({ status: 'IN_PROGRESS', attemptStatus: 'IN_PROGRESS' });
  }
  return resolveMonitoringVisualStatus({ status: 'NOT_STARTED', attemptStatus: 'NOT_STARTED' });
}

interface SeatCardProps {
  seat: SeatCell;
  displaySeatNo: number;
  resolved: ResolvedMonitoringStatus;
  transitionKind: 'none' | 'active' | 'attention' | 'done';
  motionActive: boolean;
  onSelect?: (key: string) => void;
}

const SeatCard = React.memo(function SeatCard({
  seat,
  displaySeatNo,
  resolved,
  transitionKind,
  motionActive,
  onSelect,
}: SeatCardProps) {
  const paddedNo = String(displaySeatNo).padStart(2, '0');
  const cardTransitionClass =
    transitionKind === 'active'
      ? 'mas-seat-active-enter'
      : transitionKind === 'done'
        ? 'mas-seat-done-once'
        : '';
  const iconTransitionClass = transitionKind === 'attention' ? 'mas-seat-attention-pulse' : '';
  const statusDisplay = seat.resolved ? resolved.shortLabel : seat.statusLabel || resolved.shortLabel;

  return (
    <li data-seat-number={displaySeatNo} data-seat-status={resolved.code}>
      <button
        type="button"
        onClick={() => onSelect?.(seat.key)}
        className={cn(
          'group flex w-full min-w-0 flex-col gap-1 rounded-lg border px-2.5 py-2 text-left text-[11px] leading-tight transition-[background-color,border-color,transform] duration-200 hover:border-[var(--brand-primary)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--brand-primary)]',
          resolved.cardClass,
          cardTransitionClass
        )}
        aria-label={
          seat.resolved
            ? `Kursi ${displaySeatNo}: ${seat.nama}, ${seat.kelas}, ${resolved.label}${
                resolved.dimensions.incidentCount > 0
                  ? `, ${resolved.dimensions.incidentCount} peringatan`
                  : ''
              }`
            : `Kursi ${displaySeatNo}: ${seat.nama}, ${seat.kelas}, ${seat.statusLabel}`
        }
      >
        <div className="flex items-center justify-between gap-1">
          <span className={cn('font-semibold tabular-nums text-[11px]', resolved.numberClass)}>
            {paddedNo}
          </span>
          <span className={cn('inline-flex items-center', iconTransitionClass)}>
            <SeatStatusIcon icon={resolved.icon} className={resolved.iconClass} />
          </span>
        </div>
        <span className="block truncate text-[12px] font-semibold text-[#0F172A]">
          {seat.nama}
        </span>
        <span className={cn('flex items-center gap-1 truncate text-[11px] font-medium', resolved.statusTextClass)}>
          <span className="truncate">{statusDisplay}</span>
          {resolved.code === 'SEDANG_MENGERJAKAN' && (
            <span className="inline-flex shrink-0 items-center gap-0.5" aria-hidden="true">
              <span className={cn('h-1 w-1 rounded-full bg-current', motionActive && 'mas-working-dot')} />
              <span className={cn('h-1 w-1 rounded-full bg-current', motionActive && 'mas-working-dot mas-working-dot-2')} />
              <span className={cn('h-1 w-1 rounded-full bg-current', motionActive && 'mas-working-dot mas-working-dot-3')} />
            </span>
          )}
        </span>
      </button>
    </li>
  );
});

/**
 * RC11 Live Interactive Seat Map — Nordic Navy, Pure White Edition.
 * - Preserves official canonical seat ordering and stable 1-based physical seat numbering.
 * - Never moves a student to another physical seat because of status changes or filtering.
 * - Pure CSS opacity/transform motion triggered ONLY on actual status transitions (zero replay
 *   on unchanged polling responses, zero JS animation loops, respects prefers-reduced-motion & hidden tabs).
 */
export function SeatingLayoutGrid({
  seats,
  onSelect,
  cols: controlledCols,
  onColsChange,
  animationsEnabled: controlledAnimations,
  onAnimationsChange,
  clientDataStale = false,
  lastUpdatedLabel = null,
}: SeatingLayoutGridProps) {
  const [internalCols, setInternalCols] = useState(6);
  const [internalAnimations, setInternalAnimations] = useState(true);
  const [docHidden, setDocHidden] = useState<boolean>(
    () => typeof document !== 'undefined' && document.hidden
  );

  const cols = controlledCols ?? internalCols;
  const animationsEnabled = controlledAnimations ?? internalAnimations;

  const setCols = (next: number) => {
    const clamped = Math.max(4, Math.min(8, Math.round(next)));
    setInternalCols(clamped);
    onColsChange?.(clamped);
  };

  const toggleAnimations = (next: boolean) => {
    setInternalAnimations(next);
    onAnimationsChange?.(next);
  };

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVis = () => setDocHidden(document.hidden);
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  const prevStatusMapRef = useRef<Map<string, MonitoringSemanticStatus>>(new Map());
  const transitionMapRef = useRef<Map<string, 'none' | 'active' | 'attention' | 'done'>>(new Map());

  const resolvedEntries = useMemo(() => {
    const nextPrev = new Map<string, MonitoringSemanticStatus>();
    const nextTrans = new Map<string, 'none' | 'active' | 'attention' | 'done'>();

    const list = seats.map((s, idx) => {
      const resolved = resolveFallbackSeatStatus(s);
      const prevCode = prevStatusMapRef.current.get(s.key);
      let transitionKind: 'none' | 'active' | 'attention' | 'done' = 'none';

      // Trigger transitions ONLY when a known participant's status actually changes
      if (prevCode && prevCode !== resolved.code) {
        if (resolved.code === 'SEDANG_MENGERJAKAN') transitionKind = 'active';
        else if (resolved.code === 'BUTUH_BANTUAN' || resolved.code === 'TERKUNCI') transitionKind = 'attention';
        else if (resolved.code === 'SUDAH_SELESAI') transitionKind = 'done';
      } else if (prevCode === resolved.code) {
        transitionKind = 'none';
      }

      nextPrev.set(s.key, resolved.code);
      nextTrans.set(s.key, transitionKind);
      return {
        seat: s,
        displaySeatNo: s.seatNumber ?? idx + 1,
        resolved,
        transitionKind,
      };
    });

    prevStatusMapRef.current = nextPrev;
    transitionMapRef.current = nextTrans;
    return list;
  }, [seats]);

  const rows = useMemo(() => Math.max(1, Math.ceil(seats.length / cols)), [seats.length, cols]);
  const motionActive = animationsEnabled && !docHidden;

  return (
    <div
      className="space-y-3 bg-[#FFFFFF] p-3 sm:p-4"
      data-testid="seating-layout"
      data-seat-motion={motionActive ? 'on' : 'off'}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-[var(--fg-secondary)]">
          {seats.length} kursi · urutan resmi peserta (kelas, nama, NIS) — bukan koordinat kursi fisik terverifikasi; posisi tetap stabil saat status berubah.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--fg-secondary)]">
            <input
              type="checkbox"
              checked={animationsEnabled}
              onChange={(e) => toggleAnimations(e.target.checked)}
              aria-label="Aktifkan animasi status denah kursi"
              className="h-3.5 w-3.5 rounded border-[var(--border-control)] accent-[var(--brand-primary)]"
            />
            <span>Aktifkan animasi</span>
          </label>
          <label className="flex items-center gap-1.5 text-xs text-[var(--fg-secondary)]">
            <span>Kolom</span>
            <Select
              aria-label="Jumlah kolom denah"
              value={String(cols)}
              onChange={(e) => setCols(Number(e.target.value))}
              className="h-8 w-16 text-xs"
            >
              {[4, 5, 6, 7, 8].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </Select>
          </label>
        </div>
      </div>

      {clientDataStale && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-dashed border-[#7A8A9C] bg-[#F1F3F5] px-3 py-2 text-xs text-[#556275]"
        >
          <WifiOff className="h-3.5 w-3.5 shrink-0 text-[#556275]" aria-hidden="true" />
          <span>
            Data pemantauan belum terverifikasi terbaru{lastUpdatedLabel ? ` (terakhir ${lastUpdatedLabel})` : ''}.
            Status terakhir tetap ditampilkan hingga koneksi pulih.
          </span>
        </div>
      )}

      {/* Structured Nordic Navy Front-of-Room Proctoring Desk Indicator */}
      <div className="flex justify-center">
        <div
          className="w-full max-w-md rounded-lg border border-[#344D67] bg-[#344D67] px-4 py-1.5 text-center text-[11px] font-semibold uppercase tracking-wider text-white"
          role="presentation"
        >
          MEJA PENGAWAS
        </div>
      </div>

      <div className="overflow-x-auto pb-1">
        <ol
          className="grid gap-2"
          style={{ gridTemplateColumns: `repeat(${cols}, minmax(7.25rem, 1fr))` }}
          aria-label={`Denah ${rows} baris × ${cols} kolom`}
        >
          {resolvedEntries.map(({ seat, displaySeatNo, resolved, transitionKind }) => (
            <SeatCard
              key={seat.key}
              seat={seat}
              displaySeatNo={displaySeatNo}
              resolved={resolved}
              transitionKind={transitionKind}
              motionActive={motionActive}
              onSelect={onSelect}
            />
          ))}
        </ol>
      </div>

      {/* Compact Owner-Preferred Status Legend */}
      <div
        className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-[var(--border-subtle)] pt-2.5 text-[11px] text-[var(--fg-secondary)]"
        aria-label="Legenda prioritas tinjauan pengawas dan status peserta"
      >
        {MONITORING_LEGEND_ITEMS.map((item) => (
          <span key={item.category} className="inline-flex items-center gap-1.5">
            <span className={cn('h-2.5 w-2.5 rounded-full', item.dotClass)} aria-hidden="true" />
            <span>{item.label}</span>
          </span>
        ))}
        {clientDataStale && (
          <span className="inline-flex items-center gap-1.5 text-[#556275]">
            <HelpCircle className="h-3 w-3" aria-hidden="true" />
            <span>Data kedaluwarsa</span>
          </span>
        )}
      </div>
    </div>
  );
}
