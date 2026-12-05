import React from 'react';
import { AlertCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';

export interface HumanReadableErrorAlertProps {
  whatHappened: string;
  whatToDoNext: string;
  retryLabel?: string;
  onRetry?: () => void;
}

export const HumanReadableErrorAlert: React.FC<HumanReadableErrorAlertProps> = ({
  whatHappened,
  whatToDoNext,
  retryLabel,
  onRetry,
}) => {
  return (
    <div
      role="alert"
      className="flex items-start gap-3 rounded-xl border border-[var(--status-danger)] bg-[var(--status-danger-bg)] p-4"
    >
      <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-[var(--status-danger)]" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-1.5 text-sm">
        <p className="font-bold text-[var(--fg-primary)]">{whatHappened}</p>
        <p className="text-[var(--fg-secondary)]">
          <strong>Yang dapat Anda lakukan:</strong> {whatToDoNext}
        </p>
        {onRetry && retryLabel && (
          <div className="pt-1">
            <Button size="sm" variant="outline" onClick={onRetry}>
              {retryLabel}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
};
