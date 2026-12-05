import React from 'react';
import { cn } from '@/lib/utils';

export type LabelProps = React.LabelHTMLAttributes<HTMLLabelElement> & {
  requiredMark?: boolean;
};

export const Label: React.FC<LabelProps> = ({ className, requiredMark, children, ...props }) => (
  <label
    className={cn(
      'inline-block text-xs font-semibold text-[var(--fg-primary)]',
      className
    )}
    {...props}
  >
    {children}
    {requiredMark && (
      <span className="ml-1 text-[var(--status-danger)]" aria-hidden="true">
        *
      </span>
    )}
  </label>
);

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, type = 'text', ...props }, ref) => (
    <input
      ref={ref}
      type={type}
      className={cn(
        'min-h-[34px] w-full min-w-0 rounded-lg border border-[var(--border-control)] bg-[var(--bg-surface)] px-2.5 py-1 text-base text-[var(--fg-primary)] shadow-xs transition-colors placeholder:text-[var(--fg-muted)] focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--ring-focus)] disabled:cursor-not-allowed disabled:opacity-60 sm:text-xs',
        className
      )}
      {...props}
    />
  )
);
Input.displayName = 'Input';

export const Select = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(
  ({ className, children, ...props }, ref) => (
    <select
      ref={ref}
      className={cn(
        'min-h-[34px] w-full min-w-0 rounded-lg border border-[var(--border-control)] bg-[var(--bg-surface)] px-2.5 py-1 text-base text-[var(--fg-primary)] shadow-xs transition-colors focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--ring-focus)] disabled:cursor-not-allowed disabled:opacity-60 sm:text-xs',
        className
      )}
      {...props}
    >
      {children}
    </select>
  )
);
Select.displayName = 'Select';
