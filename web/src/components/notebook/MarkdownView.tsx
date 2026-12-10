import { useMemo } from 'react';
import { marked } from 'marked';
import { cn } from '../../lib/cn';
import { makeHeadingSlugger, stripYamlFrontmatter } from '../../lib/markdownOutline';

interface MarkdownViewProps {
  content: string;
  className?: string;
  onVisLink?: (href: string) => void;
}

export function MarkdownView({ content, className, onVisLink }: MarkdownViewProps) {
  const html = useMemo(() => {
    const stripped = stripYamlFrontmatter(content || '');
    const raw = marked.parse(stripped, { async: false, gfm: true, breaks: true });
    // Strip raw <script> tags defensively for local markdown rendering.
    const sanitized = String(raw).replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
    // Inject deterministic heading IDs (h1–h4) so Outline / TOC jumps scroll directly to sections.
    const slug = makeHeadingSlugger();
    return sanitized.replace(/<h([1-4])>([\s\S]*?)<\/h\1>/gi, (_full, level: string, inner: string) => {
      const id = slug(inner);
      return `<h${level} id="${id}">${inner}</h${level}>`;
    });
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
