import { useMemo } from 'react';
import { cn } from '../../lib/cn';
import { renderMarkdownToHtml } from '../../lib/markdown';

interface MarkdownViewProps {
  content: string;
  notePath?: string;
  interactiveCheckboxes?: boolean;
  className?: string;
  onVisLink?: (href: string) => void;
}

export function MarkdownView({ content, notePath, interactiveCheckboxes, className, onVisLink }: MarkdownViewProps) {
  const html = useMemo(
    () => renderMarkdownToHtml(content || '', { notePath, interactiveCheckboxes }),
    [content, notePath, interactiveCheckboxes],
  );

  return (
    <div
      className={cn('prose-notebook', className)}
      onClick={event => {
        const target = (event.target as HTMLElement | null)?.closest('a');
        if (!target) return;
        const href = target.getAttribute('href') ?? '';
        if (href.startsWith('vis://') && onVisLink) {
          event.preventDefault();
          onVisLink(href);
        }
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
