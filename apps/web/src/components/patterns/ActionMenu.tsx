import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { MoreVertical } from 'lucide-react';
import { Button, type ButtonSize } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export interface ActionMenuItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  tone?: 'default' | 'danger' | 'warning';
}

export interface ActionMenuProps {
  items: ActionMenuItem[];
  triggerLabel?: string;
  triggerText?: string;
  size?: Extract<ButtonSize, 'xs' | 'sm' | 'default'>;
  variant?: 'ghost' | 'outline';
  align?: 'end' | 'start';
  className?: string;
}

/**
 * Viewport-aware contextual action menu (`viewport-aware-dropdowns` guide):
 * Uses accessible disclosure button group (no false `aria-haspopup="menu"`), native Top-Layer
 * Popover API when supported + progressive viewport-clamped `position: fixed` placement,
 * Escape / outside-click dismissal, and Up/Down/Home/End keyboard navigation.
 */
export const ActionMenu: React.FC<ActionMenuProps> = ({
  items,
  triggerLabel = 'Aksi lainnya',
  triggerText,
  size = 'sm',
  variant = 'outline',
  align = 'end',
  className,
}) => {
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ top: number; left: number; ready: boolean }>({
    top: 0,
    left: 0,
    ready: false,
  });

  const supportsPopover =
    typeof HTMLElement !== 'undefined' && Object.prototype.hasOwnProperty.call(HTMLElement.prototype, 'popover');

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!trigger || !panel) return;
    const tRect = trigger.getBoundingClientRect();
    const pRect = panel.getBoundingClientRect();
    const gap = 4;
    const pad = 8;

    let top = tRect.bottom + gap;
    if (top + pRect.height > window.innerHeight - pad && tRect.top - pRect.height - gap >= pad) {
      top = tRect.top - pRect.height - gap;
    } else if (top + pRect.height > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - pRect.height - pad);
    }

    let left = align === 'end' ? tRect.right - pRect.width : tRect.left;
    if (left + pRect.width > window.innerWidth - pad) {
      left = window.innerWidth - pRect.width - pad;
    }
    if (left < pad) {
      left = pad;
    }

    setCoords({ top: Math.round(top), left: Math.round(left), ready: true });
  }, [align]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const handleOutsideClick = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !triggerRef.current?.contains(target) &&
        !panelRef.current?.contains(target)
      ) {
        setOpen(false);
        const el = panelRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
        if (supportsPopover && el && typeof el.hidePopover === 'function') {
          try {
            el.hidePopover();
          } catch {
            // ignore
          }
        }
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const handleScrollOrResize = () => updatePosition();

    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleKey);
    window.addEventListener('resize', handleScrollOrResize);
    window.addEventListener('scroll', handleScrollOrResize, true);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKey);
      window.removeEventListener('resize', handleScrollOrResize);
      window.removeEventListener('scroll', handleScrollOrResize, true);
    };
  }, [open, supportsPopover, updatePosition]);

  if (items.length === 0) return null;

  const toggleMenu = () => {
    const next = !open;
    setOpen(next);
    const el = panelRef.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null;
    if (supportsPopover && el) {
      try {
        if (next && typeof el.showPopover === 'function') el.showPopover();
        else if (!next && typeof el.hidePopover === 'function') el.hidePopover();
      } catch {
        // fallback cleanly to positioned container
      }
    }
  };

  const handlePanelKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const btns = Array.from(
      panelRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []
    );
    if (btns.length === 0) return;
    const activeIdx = btns.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      btns[(activeIdx + 1 + btns.length) % btns.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      btns[(activeIdx - 1 + btns.length) % btns.length]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      btns[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      btns[btns.length - 1]?.focus();
    }
  };

  return (
    <div className={cn('relative inline-flex shrink-0', className)}>
      <Button
        ref={triggerRef}
        type="button"
        size={size}
        variant={variant}
        aria-label={triggerLabel}
        aria-expanded={open}
        aria-controls={menuId}
        title={triggerLabel}
        onClick={toggleMenu}
        className={cn(
          triggerText
            ? 'max-w-full overflow-hidden'
            : size === 'xs'
              ? 'w-7 px-1.5'
              : 'px-2'
        )}
      >
        <MoreVertical className="h-4 w-4 shrink-0" aria-hidden="true" />
        {triggerText && <span className="truncate">{triggerText}</span>}
      </Button>

      <div
        ref={panelRef}
        id={menuId}
        role="group"
        aria-label={triggerLabel}
        onKeyDown={handlePanelKeyDown}
        hidden={!open}
        className={cn('mas-popover-menu fixed z-50 flex-col gap-0.5', open ? 'flex' : 'hidden')}
        style={{
          top: `${coords.top}px`,
          left: `${coords.left}px`,
          visibility: open && coords.ready ? 'visible' : 'hidden',
        }}
      >
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            disabled={item.disabled}
            onClick={() => {
              setOpen(false);
              item.onSelect();
            }}
            className={cn(
              'mas-touch-target flex min-h-[38px] w-full items-center gap-2 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-left text-xs font-medium transition-colors',
              'focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--ring-focus)]',
              'disabled:cursor-not-allowed disabled:opacity-50',
              item.tone === 'danger'
                ? 'text-[var(--status-danger)] hover:bg-[var(--status-danger-bg)]'
                : item.tone === 'warning'
                  ? 'text-[var(--status-warning)] hover:bg-[var(--status-warning-bg)]'
                  : 'text-[var(--fg-primary)] hover:bg-[var(--bg-subtle)]'
            )}
          >
            {item.icon && <span className="shrink-0">{item.icon}</span>}
            <span>{item.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
};
