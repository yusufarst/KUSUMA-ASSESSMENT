import React, { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface NativeSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side?: 'bottom' | 'left';
  title: string;
  children: React.ReactNode;
}

export const NativeSheet: React.FC<NativeSheetProps> = ({
  open,
  onOpenChange,
  side = 'bottom',
  title,
  children,
}) => {
  const ref = useRef<HTMLDialogElement | null>(null);
  const pressedOutsideRef = useRef(false);
  const titleId = useId();

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      if (typeof dlg.showModal === 'function') dlg.showModal();
      else dlg.setAttribute('open', '');
    } else if (!open && dlg.open) {
      dlg.close();
    }
  }, [open]);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    const onClose = () => {
      dlg.returnValue = '';
      if (open) onOpenChange(false);
    };
    const isOut = (e: PointerEvent) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onDown = (e: PointerEvent) => {
      if ('closedBy' in HTMLDialogElement.prototype) return;
      pressedOutsideRef.current = isOut(e);
    };
    const onUp = (e: PointerEvent) => {
      if ('closedBy' in HTMLDialogElement.prototype) return;
      if (pressedOutsideRef.current && isOut(e)) dlg.close();
      pressedOutsideRef.current = false;
    };
    dlg.addEventListener('close', onClose);
    dlg.addEventListener('pointerdown', onDown);
    dlg.addEventListener('pointerup', onUp);
    return () => {
      dlg.removeEventListener('close', onClose);
      dlg.removeEventListener('pointerdown', onDown);
      dlg.removeEventListener('pointerup', onUp);
    };
  }, [onOpenChange, open]);

  const closedByAttr: Record<string, string> = { closedby: 'any' };

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      className={cn(
        'mas-drawer bg-[var(--bg-surface)] text-[var(--fg-primary)] shadow-2xl',
        side === 'bottom'
          ? 'fixed inset-x-0 bottom-0 top-auto m-0 max-h-[85dvh] max-w-full rounded-b-none rounded-t-xl border-t border-[var(--border-subtle)]'
          : 'fixed inset-y-0 left-0 right-auto m-0 h-[100dvh] w-[min(86vw,20rem)] max-w-none rounded-none border-r border-[var(--border-subtle)]'
      )}
      {...closedByAttr}
    >
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
          <h2 id={titleId} className="text-base font-bold text-[var(--fg-primary)]">
            {title}
          </h2>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            aria-label="Tutup panel"
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-[var(--fg-secondary)] hover:bg-[var(--bg-subtle)]"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-4">{children}</div>
      </div>
    </dialog>
  );
};
