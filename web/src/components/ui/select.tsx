import * as React from 'react';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import { Check, ChevronDown } from 'lucide-react';
import { cn } from '../../lib/cn';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
  title?: string;
}

export interface SelectProps {
  value: string;
  onValueChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  contentClassName?: string;
  align?: 'start' | 'center' | 'end';
  size?: 'sm' | 'default';
  mono?: boolean;
  ariaLabel?: string;
  title?: string;
}

export function Select({
  value,
  onValueChange,
  options,
  placeholder = '',
  disabled = false,
  className,
  contentClassName,
  align = 'start',
  size = 'default',
  mono = false,
  ariaLabel,
  title,
}: SelectProps) {
  const [open, setOpen] = React.useState(false);
  const selected = options.find(opt => opt.value === value);
  const displayLabel = selected ? selected.label : placeholder;

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={next => { if (!disabled) setOpen(next); }}>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-label={ariaLabel}
          title={title ?? displayLabel}
          disabled={disabled}
          className={cn(
            'inline-flex items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] text-left text-xs text-[var(--ink-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:pointer-events-none disabled:opacity-45 cursor-pointer select-none',
            size === 'sm' ? 'h-7 px-2' : 'h-8 px-2.5',
            mono && 'font-mono-num',
            className,
          )}
        >
          <span className={cn('min-w-0 flex-1 truncate whitespace-pre', !selected && 'text-[var(--ink-muted)]')}>
            {displayLabel}
          </span>
          <ChevronDown
            className={cn(
              'h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] transition-transform duration-150',
              open && 'rotate-180',
            )}
            strokeWidth={1.7}
          />
        </button>
      </PopoverPrimitive.Trigger>

      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          align={align}
          sideOffset={4}
          onOpenAutoFocus={e => e.preventDefault()}
          className={cn(
            'z-50 min-w-[var(--radix-popover-trigger-width)] max-w-[min(22rem,calc(100vw-2rem))] overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 pl-1 pr-0.5 text-xs text-[var(--ink-primary)] nb-animate-pop focus:outline-none',
            contentClassName,
          )}
          style={{ boxShadow: 'var(--shadow-popover)' }}
        >
          <div role="listbox" className="max-h-60 overflow-y-auto pr-1">
            {options.length === 0 ? (
              <div className="px-2 py-1.5 text-[var(--ink-muted)]">—</div>
            ) : (
              options.map(opt => {
                const isSelected = opt.value === value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={opt.disabled}
                    title={opt.title ?? opt.label}
                    onClick={() => {
                      if (opt.disabled) return;
                      onValueChange(opt.value);
                      setOpen(false);
                    }}
                    className={cn(
                      'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs leading-snug transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-40',
                      mono && 'font-mono-num',
                      isSelected
                        ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                        : 'text-[var(--ink-primary)] enabled:hover:bg-[var(--bg-hover)]',
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate whitespace-pre">{opt.label}</span>
                    {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" strokeWidth={2} />}
                  </button>
                );
              })
            )}
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
