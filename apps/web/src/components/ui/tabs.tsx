import React, { useEffect, useId, useRef } from 'react';
import { cn } from '@/lib/utils';

export interface TabOption<T extends string = string> {
  id: T;
  label: string;
  badge?: string | number;
  icon?: React.ReactNode;
}

export interface AccessibleTabsProps<T extends string = string> {
  options: TabOption<T>[];
  activeTab: T;
  onTabChange: (id: T) => void;
  ariaLabel: string;
  className?: string;
  equalWidth?: boolean;
  disabled?: boolean;
  panelId?: string;
}

/**
 * Single-row scrollable horizontal tabs (`tabs` guide):
 * - No wrapping (`flex-nowrap overflow-x-auto`) to prevent staggered stacked rows
 * - Explicit selected underline indicator alongside tint (never color-only WCAG 1.4.1)
 * - Automatic Left/Right/Home/End keyboard navigation + horizontal-only tablist scrolling
 *   (NEVER calls vertical `scrollIntoView` on parent rerenders or inline `options` arrays).
 */
function scrollTabHorizontallyIntoContainer(container: HTMLDivElement | null, tabEl: HTMLButtonElement | null): void {
  if (!container || !tabEl) return;
  if (container.scrollWidth <= container.clientWidth) return;
  const tabLeft = tabEl.offsetLeft;
  const tabRight = tabLeft + tabEl.offsetWidth;
  const viewLeft = container.scrollLeft;
  const viewRight = viewLeft + container.clientWidth;
  if (tabLeft < viewLeft) {
    container.scrollLeft = Math.max(0, tabLeft - 8);
  } else if (tabRight > viewRight) {
    container.scrollLeft = tabRight - container.clientWidth + 8;
  }
}

export function AccessibleTabs<T extends string = string>({
  options,
  activeTab,
  onTabChange,
  ariaLabel,
  className,
  equalWidth = false,
  disabled = false,
  panelId,
}: AccessibleTabsProps<T>): React.ReactElement {
  const baseId = useId();
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const prevActiveTabRef = useRef<T>(activeTab);

  useEffect(() => {
    if (prevActiveTabRef.current === activeTab) return;
    prevActiveTabRef.current = activeTab;
    const activeIndex = options.findIndex((o) => o.id === activeTab);
    const activeEl = activeIndex >= 0 ? tabRefs.current[activeIndex] : null;
    scrollTabHorizontallyIntoContainer(tablistRef.current, activeEl);
    // Intentionally depends ONLY on activeTab so parent rerenders with inline `options` literals
    // never cause unintended viewport scroll jumps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);

  const focusTab = (index: number) => {
    const bounded = (index + options.length) % options.length;
    const option = options[bounded];
    if (!option) return;
    onTabChange(option.id);
    const targetEl = tabRefs.current[bounded];
    targetEl?.focus({ preventScroll: true });
    scrollTabHorizontallyIntoContainer(tablistRef.current, targetEl);
  };

  return (
    <div
      ref={tablistRef}
      role="tablist"
      aria-label={ariaLabel}
      className={cn(
        'rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-1',
        equalWidth
          ? 'grid w-full min-w-0 grid-cols-2 gap-1 overflow-visible'
          : 'mas-tablist-scroll flex min-w-0 max-w-full flex-nowrap items-center gap-1 overflow-x-auto',
        className
      )}
    >
      {options.map((opt, idx) => {
        const selected = opt.id === activeTab;
        return (
          <button
            key={opt.id}
            ref={(el) => {
              tabRefs.current[idx] = el;
            }}
            id={`${panelId ?? baseId}-tab-${opt.id}`}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={panelId}
            disabled={disabled}
            tabIndex={selected ? 0 : -1}
            onClick={() => onTabChange(opt.id)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowRight') {
                e.preventDefault();
                focusTab(idx + 1);
              } else if (e.key === 'ArrowLeft') {
                e.preventDefault();
                focusTab(idx - 1);
              } else if (e.key === 'Home') {
                e.preventDefault();
                focusTab(0);
              } else if (e.key === 'End') {
                e.preventDefault();
                focusTab(options.length - 1);
              }
            }}
            className={cn(
              'relative inline-flex min-h-[38px] disabled:cursor-wait items-center gap-1.5 whitespace-nowrap rounded-md border-b-2 px-3 py-1.5 text-xs font-medium transition-colors',
              equalWidth ? 'w-full min-w-0 flex-1 justify-center text-center' : 'shrink-0',
              'focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--ring-focus)]',
              selected
                ? 'border-b-[var(--brand-primary)] bg-[var(--bg-surface)] font-semibold text-[var(--fg-primary)] shadow-xs'
                : 'border-b-transparent text-[var(--fg-secondary)] hover:bg-[var(--bg-surface)]/70 hover:text-[var(--fg-primary)]'
            )}
          >
            {opt.icon && <span className="shrink-0 text-current">{opt.icon}</span>}
            <span>{opt.label}</span>
            {opt.badge !== undefined && (
              <span
                className={cn(
                  'rounded-full px-1.5 py-0.5 text-[10px] font-bold tabular-nums',
                  selected
                    ? 'bg-[var(--brand-tint)] text-[var(--brand-primary)]'
                    : 'bg-[var(--border-subtle)] text-[var(--fg-secondary)]'
                )}
              >
                {opt.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
