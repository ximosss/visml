import type { MouseEvent } from 'react';
import { SquareArrowOutUpRight } from 'lucide-react';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { useOpenTab, type TabTarget } from '../../lib/openTab';
import { Button } from '../ui/button';

interface OpenInTabButtonProps {
  target: TabTarget;
  /** Tab label shown in the top bar. */
  title: string;
  /** `labeled` for dialog headers; `icon` for compact hover toolbars. */
  variant?: 'labeled' | 'icon';
  /** Optional async guard (e.g. flush pending draft) before opening the tab; returning false aborts navigation. */
  onBeforeOpen?: () => Promise<boolean> | boolean;
  onOpened?: () => void;
  /** Draw a divider before the button; use when it trails other header controls. */
  separated?: boolean;
  className?: string;
}

/** Opens content as an in-app tab; it is a real link, so Cmd/Ctrl/middle-click still opens a browser tab. */
export function OpenInTabButton({ target, title, variant = 'labeled', onBeforeOpen, onOpened, separated = false, className }: OpenInTabButtonProps) {
  const tabs = useOpenTab();
  const { t } = useI18n();
  if (!tabs || tabs.isCurrent(target)) return null;
  const label = t('nav.openInTab');
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    if (onBeforeOpen) {
      const result = onBeforeOpen();
      if (typeof result === 'boolean') {
        if (!result) return;
      } else {
        void result.then(proceed => {
          if (!proceed) return;
          tabs.open(target, title);
          onOpened?.();
        });
        return;
      }
    }
    tabs.open(target, title);
    onOpened?.();
  };
  const icon = <SquareArrowOutUpRight className="h-3.5 w-3.5" strokeWidth={1.65} />;
  if (variant === 'icon') {
    return (
      <a
        href={tabs.href(target, title)}
        onClick={handleClick}
        title={label}
        aria-label={label}
        className={cn(
          'inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer',
          className,
        )}
      >
        {icon}
      </a>
    );
  }
  return (
    <>
      {separated && <span className="mx-1 h-4 w-px shrink-0 bg-[var(--border-default)]" aria-hidden />}
      <Button asChild size="sm" variant="ghost" className={cn('h-7 shrink-0 gap-1.5 px-2 text-xs', className)}>
        <a href={tabs.href(target, title)} onClick={handleClick}>
          {icon}
          <span>{label}</span>
        </a>
      </Button>
    </>
  );
}
