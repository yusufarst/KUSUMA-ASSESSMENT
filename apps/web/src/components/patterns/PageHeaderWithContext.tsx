import React from 'react';
import { ArrowLeft } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export interface PageHeaderWithContextProps {
  breadcrumb: string;
  roleLabel: string;
  title: string;
  whatCanIDoHere: string;
  backTo?: { label: string; to: string; onClick?: () => void };
  primaryAction?: {
    label: string;
    hint?: string;
    onClick: () => void;
    disabled?: boolean;
  };
  secondaryActions?: React.ReactNode;
  /** Optional dedicated full-width compact toolbar strip rendered cleanly below the title row on desktop. */
  actionBar?: React.ReactNode;
  className?: string;
}

/**
 * Compact reference-driven page header bar:
 * 1. Where am I? (subtle breadcrumb + role pill + compact H1)
 * 2. What can I do here? (concise single-line subtitle)
 * 3. What should I do next? (aligned action toolbar)
 * 4. How do I return? (explicit backTo link when nested)
 */
export const PageHeaderWithContext: React.FC<PageHeaderWithContextProps> = ({
  breadcrumb,
  roleLabel,
  title,
  whatCanIDoHere,
  backTo,
  primaryAction,
  secondaryActions,
  actionBar,
  className,
}) => {
  return (
    <section
      aria-labelledby="page-header-heading"
      className={cn(
        'flex flex-col gap-3 border-b border-[var(--border-subtle)] pb-4',
        className
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--fg-muted)]">
          {backTo &&
            (backTo.onClick ? (
              <Button variant="ghost" size="sm" onClick={backTo.onClick} className="-ml-2 min-h-[40px]">
                <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{backTo.label}</span>
              </Button>
            ) : (
              <Link
                to={backTo.to}
                className="inline-flex min-h-[40px] items-center gap-1 rounded-md px-2 text-xs font-medium text-[var(--brand-primary)] hover:bg-[var(--bg-subtle)]"
              >
                <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{backTo.label}</span>
              </Link>
            ))}
          <span>{breadcrumb}</span>
        </div>
        <Badge variant="neutral">{roleLabel}</Badge>
      </div>

      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="min-w-0 space-y-0.5">
          <h1
            id="page-header-heading"
            tabIndex={-1}
            className="text-lg font-semibold tracking-tight text-[var(--fg-primary)] sm:text-xl"
          >
            {title}
          </h1>
          <p className="max-w-3xl text-xs text-[var(--fg-secondary)] sm:text-[13px]">
            {whatCanIDoHere}
          </p>
        </div>

        {(primaryAction || secondaryActions) && (
          <div className="flex flex-wrap items-center gap-2">
            {secondaryActions}
            {primaryAction && (
              <Button
                size="default"
                onClick={primaryAction.onClick}
                disabled={primaryAction.disabled}
              >
                {primaryAction.label}
              </Button>
            )}
          </div>
        )}
      </div>

      {actionBar && (
        <div className="min-w-0 pt-0.5">
          {actionBar}
        </div>
      )}
    </section>
  );
};
