import React, { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface NativeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  closedBy?: 'any' | 'closerequest' | 'none';
  preventEscapeNotice?: string;
  focusTitleOnOpen?: boolean;
  className?: string;
  children: React.ReactNode;
}

/**
 * Accessible native `<dialog>` implementing Modern Web Guidance (`dialog`):
 * - Uses `showModal()` (top-layer + inert background + native focus return)
 * - Omits redundant `role="dialog"` / `aria-modal`
 * - Resets `dialog.returnValue = ''` on close
 * - Provides pointer bounding-box fallback when `closedby="any"` is unsupported
 */
export const NativeDialog: React.FC<NativeDialogProps> = ({
  open,
  onOpenChange,
  title,
  description,
  closedBy = 'closerequest',
  preventEscapeNotice,
  focusTitleOnOpen = false,
  className,
  children,
}) => {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedOutsideRef = useRef(false);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;

    if (open && !dlg.open) {
      if (typeof dlg.showModal === 'function') {
        dlg.showModal();
      } else {
        dlg.setAttribute('open', '');
      }
      // React's autoFocus runs before showModal(), after which the browser focuses the first control (the header close
      // button). Honour an explicit initial-focus marker so confirmation dialogs open on their safe Cancel button.
      const initial = dlg.querySelector<HTMLElement>('[data-autofocus]');
      if (initial) initial.focus();
    } else if (!open && dlg.open) {
      dlg.close();
    }
  }, [open]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;

    const handleClose = () => {
      dlg.returnValue = '';
      if (open) onOpenChange(false);
    };

    const handleCancel = (ev: Event) => {
      if (closedBy === 'none') {
        ev.preventDefault();
      }
    };

    const isOutsideBounds = (e: PointerEvent): boolean => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };

    const handlePointerDown = (e: PointerEvent) => {
      if (closedBy !== 'any' || 'closedBy' in HTMLDialogElement.prototype) return;
      pressedOutsideRef.current = isOutsideBounds(e);
    };

    const handlePointerUp = (e: PointerEvent) => {
      if (closedBy !== 'any' || 'closedBy' in HTMLDialogElement.prototype) return;
      if (pressedOutsideRef.current && isOutsideBounds(e)) {
        dlg.close();
      }
      pressedOutsideRef.current = false;
    };

    dlg.addEventListener('close', handleClose);
    dlg.addEventListener('cancel', handleCancel);
    dlg.addEventListener('pointerdown', handlePointerDown);
    dlg.addEventListener('pointerup', handlePointerUp);
    return () => {
      dlg.removeEventListener('close', handleClose);
      dlg.removeEventListener('cancel', handleCancel);
      dlg.removeEventListener('pointerdown', handlePointerDown);
      dlg.removeEventListener('pointerup', handlePointerUp);
    };
  }, [closedBy, onOpenChange, open]);

  const closedByAttr: Record<string, string> = { closedby: closedBy };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      className={cn('w-full', className)}
      {...closedByAttr}
    >
      <div className="flex flex-col">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="min-w-0 space-y-0.5">
            <h2
              id={titleId}
              tabIndex={focusTitleOnOpen ? -1 : undefined}
              data-autofocus={focusTitleOnOpen ? '' : undefined}
              className="text-base font-semibold tracking-tight text-[var(--fg-primary)]"
            >
              {title}
            </h2>
            {description && (
              <p id={descId} className="text-xs leading-relaxed text-[var(--fg-secondary)]">
                {description}
              </p>
            )}
          </div>
          {closedBy !== 'none' && (
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              aria-label="Tutup jendela"
              className="inline-flex min-h-[40px] min-w-[40px] shrink-0 items-center justify-center rounded-lg text-[var(--fg-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--fg-primary)]"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
        {preventEscapeNotice && closedBy === 'none' && (
          <p className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-2 text-xs text-[var(--fg-secondary)]">
            {preventEscapeNotice}
          </p>
        )}
        <div className="max-h-[72dvh] overflow-y-auto px-5 py-4">{children}</div>
      </div>
    </dialog>
  );
};
