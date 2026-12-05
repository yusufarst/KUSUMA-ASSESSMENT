import React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';

export const buttonVariants = cva(
  'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg font-medium transition-colors focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--ring-focus)] disabled:pointer-events-none disabled:opacity-55',
  {
    variants: {
      variant: {
        primary:
          'border border-transparent bg-[var(--brand-primary)] text-[var(--brand-primary-fg)] shadow-xs hover:bg-[var(--brand-primary-hover)]',
        secondary:
          'border border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--fg-primary)] hover:bg-[var(--border-subtle)]',
        outline:
          'border border-[var(--border-control)] bg-[var(--bg-surface)] text-[var(--fg-primary)] shadow-xs hover:bg-[var(--bg-subtle)]',
        ghost:
          'border border-transparent bg-transparent text-[var(--fg-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--fg-primary)]',
        destructive:
          'border border-transparent bg-[var(--status-danger-fill)] text-[var(--status-danger-fg)] shadow-xs hover:opacity-90',
        warning:
          'border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning)] hover:opacity-90',
      },
      size: {
        xs: 'h-7 min-h-[28px] px-2 py-0.5 text-xs gap-1 rounded-md [&_svg]:h-3.5 [&_svg]:w-3.5',
        sm: 'h-8 min-h-[32px] px-2.5 py-1 text-xs gap-1.5 rounded-md [&_svg]:h-3.5 [&_svg]:w-3.5',
        default: 'min-h-[36px] px-3 py-1.5 text-[13px] sm:text-sm',
        lg: 'min-h-[44px] px-5 py-2 text-sm font-semibold',
        'icon-xs': 'h-7 w-7 min-h-[28px] min-w-[28px] p-1 rounded-md [&_svg]:h-3.5 [&_svg]:w-3.5',
        icon: 'h-8 w-8 min-h-[32px] min-w-[32px] p-1.5 rounded-md',
      },
    },
    defaultVariants: {
      variant: 'primary',
      size: 'default',
    },
  }
);

export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'destructive' | 'warning';
export type ButtonSize = 'xs' | 'sm' | 'default' | 'lg' | 'icon-xs' | 'icon';

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  variant?: ButtonVariant | null;
  size?: ButtonSize | null;
  loading?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, type = 'button', loading = false, disabled, children, ...props }, ref) => {
    return (
      <button
        ref={ref}
        type={type}
        disabled={Boolean(disabled || loading)}
        className={cn(buttonVariants({ variant, size }), className)}
        {...props}
      >
        {loading && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
        {children}
      </button>
    );
  }
);
Button.displayName = 'Button';
