import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '../../lib/cn';

const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium whitespace-nowrap',
  {
    variants: {
      variant: {
        neutral: 'bg-[var(--bg-subtle)] text-[var(--ink-secondary)]',
        accent: 'bg-[var(--accent-soft)] text-[var(--accent)]',
        ok: 'bg-[var(--status-ok-soft)] text-[var(--status-ok)]',
        warn: 'bg-[var(--status-warn-soft)] text-[var(--status-warn)]',
        err: 'bg-[var(--status-err-soft)] text-[var(--status-err)]',
      },
    },
    defaultVariants: {
      variant: 'neutral',
    },
  },
);

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
