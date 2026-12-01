import { useMemo } from 'react';
import { marked } from 'marked';
import { cn } from '../../lib/cn';

interface MarkdownViewProps {
  content: string;
  className?: string;
  onVisLink?: (href: string) => void;
}

export function MarkdownView({ content, className, onVisLink }: MarkdownViewProps) {
  const html = useMemo(() => {
    // Strip leading YAML frontmatter before rendering Markdown body.
    const stripped = (content || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
    const raw = marked.parse(stripped, { async: false, gfm: true, breaks: true });
    // Strip raw <script> tags defensively for local markdown rendering.
    return String(raw).replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
  }, [content]);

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
