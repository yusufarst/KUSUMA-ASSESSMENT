import React from 'react';
import { Inbox } from 'lucide-react';
import { Button } from '@/components/ui/button';

export interface GuidedEmptyStateProps {
  title: string;
  explanation: string;
  actionLabel?: string;
  onAction?: () => void;
}

export const GuidedEmptyState: React.FC<GuidedEmptyStateProps> = ({
  title,
  explanation,
  actionLabel,
  onAction,
}) => {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-[var(--border-control)] bg-[var(--bg-surface)] px-5 py-10 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[var(--bg-subtle)] text-[var(--fg-secondary)]">
        <Inbox className="h-6 w-6" aria-hidden="true" />
      </div>
      <div className="max-w-md space-y-1">
        <h2 className="text-base font-bold text-[var(--fg-primary)]">{title}</h2>
        <p className="text-sm text-[var(--fg-secondary)]">{explanation}</p>
      </div>
      {actionLabel && onAction && (
        <Button size="default" onClick={onAction}>
          {actionLabel}
        </Button>
      )}
    </div>
  );
};
