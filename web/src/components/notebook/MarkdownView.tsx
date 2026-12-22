import { useMemo } from 'react';
import { cn } from '../../lib/cn';
import { renderMarkdownToHtml } from '../../lib/markdown';

interface MarkdownViewProps {
  content: string;
  className?: string;
  onVisLink?: (href: string) => void;
}

export function MarkdownView({ content, className, onVisLink }: MarkdownViewProps) {
  const html = useMemo(() => renderMarkdownToHtml(content || ''), [content]);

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
