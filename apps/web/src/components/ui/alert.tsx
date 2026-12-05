import * as React from 'react';
import { AlertCircle, CheckCircle2, Info, AlertTriangle, type LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

type AlertVariant = 'info' | 'success' | 'warning' | 'danger';

export interface AlertProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: AlertVariant;
  title?: string;
}

const VARIANT_CLASSES: Record<AlertVariant, string> = {
  info: 'border-[var(--status-info)] bg-[var(--status-info-bg)] text-[var(--status-info)]',
  success: 'border-[var(--status-success)] bg-[var(--status-success-bg)] text-[var(--status-success)]',
  warning: 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning)]',
  danger: 'border-[var(--status-danger)] bg-[var(--status-danger-bg)] text-[var(--status-danger)]',
};

const VARIANT_ICON: Record<AlertVariant, LucideIcon> = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  danger: AlertCircle,
};

export const Alert: React.FC<AlertProps> = ({
  variant = 'info',
  title,
  className,
  children,
  ...props
}) => {
  const Icon = VARIANT_ICON[variant];
  return (
    <div
      className={cn(
        'flex items-start gap-3 rounded-xl border p-4 text-sm',
        VARIANT_CLASSES[variant],
        className
      )}
      {...props}
    >
      <Icon className="mt-0.5 h-5 w-5 shrink-0" aria-hidden={true} />
      <div className="min-w-0 flex-1 space-y-1">
        {title && <p className="font-bold text-[var(--fg-primary)]">{title}</p>}
        <div className="text-[var(--fg-primary)]">{children}</div>
      </div>
    </div>
  );
};
