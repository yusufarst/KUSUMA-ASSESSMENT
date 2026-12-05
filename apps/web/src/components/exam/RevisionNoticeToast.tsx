import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  REVISION_NOTICE_ACK_LABEL,
  REVISION_NOTICE_CLOSE_LABEL,
  REVISION_NOTICE_TITLE,
  formatRevisionNoticeBody,
  resolveDisplayNumber,
  type RevisionNoticeControllerOptions,
} from '@/lib/sl5/studentNotices';
import { useRevisionNotices, type UseRevisionNoticesArgs } from '@/lib/sl5/useRevisionNotices';
import { cn } from '@/lib/utils';

export interface RevisionNoticeToastProps {
  attemptId: string | null | undefined;
  accessToken: string | null | undefined;
  /** Questions in the exact order rendered to the student (number = index + 1). */
  questions: ReadonlyArray<{ id_soal: string }>;
  enabled?: boolean;
  className?: string;
  /** Test seam only. */
  controllerOptions?: Partial<Omit<RevisionNoticeControllerOptions, 'attemptId' | 'getAccessToken'>>;
  /** Test seam only: realtime transport (default: real SSE stream); `null` = polling only. */
  realtimeOpener?: UseRevisionNoticesArgs['realtimeOpener'];
}

const FALLBACK_GAP_PX = 8;

/** Bottom edge of the sticky/fixed page header(s), so the toast always sits below the header/timer row. */
function useHeaderClearancePx(active: boolean): number {
  const [px, setPx] = useState(FALLBACK_GAP_PX);
  useEffect(() => {
    if (!active || typeof window === 'undefined' || typeof document === 'undefined') return;
    const measure = () => {
      let bottom = 0;
      document.querySelectorAll('header').forEach((h) => {
        const pos = window.getComputedStyle(h).position;
        if (pos !== 'sticky' && pos !== 'fixed') return;
        const r = h.getBoundingClientRect();
        if (r.height > 0 && r.top <= 1 && r.bottom > bottom && r.bottom < window.innerHeight / 2) bottom = r.bottom;
      });
      setPx(Math.round(bottom) + FALLBACK_GAP_PX);
    };
    measure();
    window.addEventListener('resize', measure);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      document.querySelectorAll('header').forEach((h) => ro?.observe(h));
    }
    return () => {
      window.removeEventListener('resize', measure);
      ro?.disconnect();
    };
  }, [active]);
  return px;
}

/**
 * F30 "Pembaruan soal" toast — compact, top-right, persistent (no timeout), non-modal and never focus-stealing.
 * It is rendered in normal flow at the top of the exam column and becomes sticky just below the header while the
 * student scrolls, so at rest it covers nothing (timer, answers, navigator, autosave and submit stay reachable).
 * One notice at a time with "1 dari N"; only the fixed text and the student's own displayed number are shown.
 */
export const RevisionNoticeToast: React.FC<RevisionNoticeToastProps> = ({
  attemptId,
  accessToken,
  questions,
  enabled = true,
  className,
  controllerOptions,
  realtimeOpener,
}) => {
  const { status, visible, acknowledge, dismiss } = useRevisionNotices({
    attemptId,
    accessToken,
    enabled,
    controllerOptions,
    ...(realtimeOpener !== undefined ? { realtimeOpener } : {}),
  });

  const displayable = useMemo(() => {
    const out: Array<{ noticeId: string; displayNumber: number }> = [];
    for (const n of visible) {
      const displayNumber = resolveDisplayNumber(n, questions);
      if (displayNumber !== null) out.push({ noticeId: n.noticeId, displayNumber });
    }
    return out;
  }, [visible, questions]);

  const isShown = status === 'ACTIVE' && displayable.length > 0;
  const headerClearancePx = useHeaderClearancePx(isShown);
  const titleId = useId();
  const bodyId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const focusBeforeRef = useRef<HTMLElement | null>(null);

  if (!isShown) return null;

  const current = displayable[0]!;
  const total = displayable.length;

  const settle = (resolveFn: (id: string) => void) => {
    const container = containerRef.current;
    const focusInside = Boolean(container && document.activeElement && container.contains(document.activeElement));
    resolveFn(current.noticeId);
    // Last notice closed by keyboard/mouse: hand focus back to where the student was (user-initiated, not stolen).
    if (total === 1 && focusInside) {
      const prev = focusBeforeRef.current;
      if (prev && prev.isConnected) prev.focus({ preventScroll: true });
    }
  };

  return (
    <div
      ref={containerRef}
      data-testid="revision-notice-toast"
      onFocus={(e) => {
        const from = e.relatedTarget;
        if (from instanceof HTMLElement && !e.currentTarget.contains(from)) focusBeforeRef.current = from;
      }}
      className={cn(
        'sticky z-20 ml-auto w-full max-w-[22rem] rounded-lg border border-[var(--border-subtle)] border-l-[3px] border-l-[var(--brand-primary)] bg-[var(--bg-surface)] py-2.5 pl-3 pr-2 text-[var(--fg-primary)] shadow-xs',
        className
      )}
      style={{
        top: `max(${headerClearancePx}px, calc(env(safe-area-inset-top, 0px) + ${FALLBACK_GAP_PX}px))`,
        marginRight: 'env(safe-area-inset-right, 0px)',
      }}
    >
      <div className="flex items-start gap-2">
        <div role="status" aria-live="polite" aria-atomic="true" className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-2">
            <p id={titleId} className="text-sm font-semibold leading-5 text-[var(--fg-primary)]">
              {REVISION_NOTICE_TITLE}
            </p>
            {total > 1 && (
              <p className="tabular-nums-strict shrink-0 text-xs text-[var(--fg-secondary)]">{`1 dari ${total}`}</p>
            )}
          </div>
          <p id={bodyId} className="mt-0.5 text-[13px] leading-5 text-[var(--fg-primary)]">
            {formatRevisionNoticeBody(current.displayNumber)}
          </p>
        </div>
        <button
          type="button"
          aria-label={REVISION_NOTICE_CLOSE_LABEL}
          onClick={() => settle(dismiss)}
          className="-mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[var(--fg-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--fg-primary)] focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--ring-focus)] motion-reduce:transition-none"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="mt-2 flex justify-end pr-1">
        <Button
          size="sm"
          variant="secondary"
          aria-describedby={bodyId}
          onClick={() => settle(acknowledge)}
          className="motion-reduce:transition-none"
        >
          {REVISION_NOTICE_ACK_LABEL}
        </Button>
      </div>
    </div>
  );
};
