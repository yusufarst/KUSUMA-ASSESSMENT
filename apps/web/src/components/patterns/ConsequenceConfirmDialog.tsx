import React from 'react';
import { AlertTriangle, Check } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { runConfirmedStaffAction, type AcxActionMeta } from '@/lib/acx/acxClient';

export interface ConsequenceConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  summary: string;
  consequences: string[];
  confirmLabel: string;
  cancelLabel?: string;
  riskTone?: 'primary' | 'destructive' | 'warning';
  /**
   * Return the action's promise so every server mutation it issues runs inside ONE confirmed ACX scope
   * (X-Action-Confirmed + deterministic Idempotency-Key). Cancel never calls it.
   */
  onConfirm: () => void | Promise<unknown>;
  /** ACX metadata for this confirmation; `false` for non-staff (student) confirmations. Defaults to the title. */
  acxAction?: AcxActionMeta | false;
  extraContent?: React.ReactNode;
  /** Keeps the affirmative button disabled until the dialog's own required input (e.g. a reason) is valid. */
  confirmDisabled?: boolean;
  focusTitleOnOpen?: boolean;
}

/**
 * Answers Mandatory UX Question 5 ("What happens when I perform this action?"):
 * Displays explicit consequences. Long confirmations may put initial focus on the title.
 * SL6A: this is the central ACX confirmation component for staff operational actions.
 */
export const ConsequenceConfirmDialog: React.FC<ConsequenceConfirmDialogProps> = ({
  open,
  onOpenChange,
  title,
  summary,
  consequences,
  confirmLabel,
  cancelLabel = 'Batal / Periksa Kembali',
  riskTone = 'destructive',
  onConfirm,
  acxAction,
  extraContent,
  confirmDisabled = false,
  focusTitleOnOpen = false,
}) => {
  const firingRef = React.useRef(false);
  return (
    <NativeDialog open={open} onOpenChange={onOpenChange} title={title} description={summary} focusTitleOnOpen={focusTitleOnOpen}>
      <div className="space-y-4">
        <div className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-3.5">
          <div className="mb-2 flex items-center gap-2 text-sm font-bold text-[var(--status-warning)]">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Dampak jika Anda melanjutkan tindakan ini:</span>
          </div>
          <ul className="space-y-1.5 text-sm text-[var(--fg-primary)]">
            {consequences.map((item) => (
              <li key={item} className="flex items-start gap-2">
                <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warning)]" aria-hidden="true" />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </div>

        {extraContent}

        <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
          <Button
            variant="outline"
            autoFocus={!focusTitleOnOpen}
            data-autofocus={focusTitleOnOpen ? undefined : ''}
            onClick={() => onOpenChange(false)}
          >
            {cancelLabel}
          </Button>
          <Button
            variant={riskTone}
            disabled={confirmDisabled}
            onClick={() => {
              if (confirmDisabled) return;
              // Duplicate-click guard: one confirmation => one execution.
              if (firingRef.current) return;
              firingRef.current = true;
              onOpenChange(false);
              const run =
                acxAction === false
                  ? Promise.resolve().then(() => onConfirm())
                  : runConfirmedStaffAction(acxAction ?? { action: title }, () => onConfirm());
              void Promise.resolve(run)
                .catch(() => undefined)
                .finally(() => {
                  firingRef.current = false;
                });
            }}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </NativeDialog>
  );
};
