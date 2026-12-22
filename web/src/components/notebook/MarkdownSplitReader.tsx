import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link2, Unlink2 } from 'lucide-react';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import {
  extractCardFrontmatterSummary, extractMarkdownHeadings, extractPreviewFrontmatter,
  stripYamlFrontmatter, type MarkdownHeading,
} from '../../lib/markdownOutline';
import { MarkdownView } from './MarkdownView';

export type MarkdownReaderMode = 'preview' | 'split';

interface MarkdownSplitReaderProps {
  value: string;
  mode: MarkdownReaderMode;
  onChange: (next: string) => void;
  onSave?: () => void;
  onVisLink?: (href: string) => void;
  placeholder?: string;
}

function tickWidthClass(level: number, active: boolean): string {
  if (active) return 'w-5';
  if (level <= 1) return 'w-3.5';
  if (level === 2) return 'w-2.5';
  return 'w-1.5';
}

/**
 * VS Code-inspired Markdown Reader & Split Editor with Codex-style floating left outline:
 * - Preview: clean editorial reading view with subtle floating left tick-bar TOC on hover
 * - Split: resizable side-by-side Markdown Source (left) + Live Preview (right) with sync scroll
 */
export function MarkdownSplitReader({
  value,
  mode,
  onChange,
  onSave,
  onVisLink,
  placeholder,
}: MarkdownSplitReaderProps) {
  const { t } = useI18n();
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [syncScroll, setSyncScroll] = useState(true);
  const [draggingDivider, setDraggingDivider] = useState(false);
  const [outlineHover, setOutlineHover] = useState(false);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const scrollLockRef = useRef<'editor' | 'preview' | null>(null);
  const scrollTimerRef = useRef<number | null>(null);

  const lineCount = useMemo(() => (value ? value.split('\n').length : 1), [value]);
  const frontmatterMeta = useMemo(() => extractPreviewFrontmatter(value), [value]);
  const cardFrontmatter = useMemo(() => extractCardFrontmatterSummary(value), [value]);
  const bodyText = useMemo(() => stripYamlFrontmatter(value).trim(), [value]);
  const headings = useMemo<MarkdownHeading[]>(() => extractMarkdownHeadings(value), [value]);

  const updateActiveHeading = useCallback(() => {
    const preview = previewRef.current;
    if (!preview || headings.length === 0) {
      setActiveHeadingId(null);
      return;
    }
    const containerTop = preview.getBoundingClientRect().top;
    let current: string = headings[0].id;
    for (const h of headings) {
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(h.id)
        : h.id.replace(/"/g, '\\"');
      const el = preview.querySelector<HTMLElement>(`#${escaped}`);
      if (!el) continue;
      if (el.getBoundingClientRect().top - containerTop <= 72) {
        current = h.id;
      } else {
        break;
      }
    }
    setActiveHeadingId(current);
  }, [headings]);

  useEffect(() => {
    const frame = requestAnimationFrame(updateActiveHeading);
    return () => cancelAnimationFrame(frame);
  }, [updateActiveHeading, value, mode]);

  const jumpToHeading = useCallback((headingId: string) => {
    const preview = previewRef.current;
    if (!preview) return;
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(headingId)
      : headingId.replace(/"/g, '\\"');
    const target = preview.querySelector<HTMLElement>(`#${escaped}`);
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setActiveHeadingId(headingId);
    }
  }, []);

  // Clean up scroll lock timer
  useEffect(() => {
    return () => {
      if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
    };
  }, []);

  // Dragging split divider
  useEffect(() => {
    if (!draggingDivider) return;
    const onMove = (event: MouseEvent) => {
      const container = containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = (event.clientX - rect.left) / rect.width;
      setSplitRatio(Math.min(0.75, Math.max(0.25, ratio)));
    };
    const onUp = () => setDraggingDivider(false);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [draggingDivider]);

  const releaseScrollLock = useCallback(() => {
    if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = window.setTimeout(() => {
      scrollLockRef.current = null;
    }, 60);
  }, []);

  const handleEditorScroll = useCallback(() => {
    if (!syncScroll || mode !== 'split' || scrollLockRef.current === 'preview') return;
    const editor = editorRef.current;
    const preview = previewRef.current;
    if (!editor || !preview) return;
    const maxEditor = editor.scrollHeight - editor.clientHeight;
    const maxPreview = preview.scrollHeight - preview.clientHeight;
    if (maxEditor <= 0 || maxPreview <= 0) return;
    scrollLockRef.current = 'editor';
    preview.scrollTop = (editor.scrollTop / maxEditor) * maxPreview;
    updateActiveHeading();
    releaseScrollLock();
  }, [syncScroll, mode, releaseScrollLock, updateActiveHeading]);

  const handlePreviewScroll = useCallback(() => {
    updateActiveHeading();
    if (!syncScroll || mode !== 'split' || scrollLockRef.current === 'editor') return;
    const editor = editorRef.current;
    const preview = previewRef.current;
    if (!editor || !preview) return;
    const maxEditor = editor.scrollHeight - editor.clientHeight;
    const maxPreview = preview.scrollHeight - preview.clientHeight;
    if (maxEditor <= 0 || maxPreview <= 0) return;
    scrollLockRef.current = 'preview';
    editor.scrollTop = (preview.scrollTop / maxPreview) * maxEditor;
    releaseScrollLock();
  }, [syncScroll, mode, releaseScrollLock, updateActiveHeading]);

  const handleEditorKeyDown = useCallback((event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      onSave?.();
      return;
    }
    if (event.key === 'Tab' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      const el = event.currentTarget;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const next = `${value.slice(0, start)}  ${value.slice(end)}`;
      onChange(next);
      requestAnimationFrame(() => {
        el.selectionStart = start + 2;
        el.selectionEnd = start + 2;
      });
    }
  }, [onSave, onChange, value]);

  const previewSurface = (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]">
      {/* Codex-style left-edge floating tick-bar outline (expands on hover) */}
      {headings.length > 1 && (
        <div
          className="absolute left-2.5 top-1/2 z-20 -translate-y-1/2"
          onMouseEnter={() => setOutlineHover(true)}
          onMouseLeave={() => setOutlineHover(false)}
        >
          <div
            role="navigation"
            aria-label={t('notes.outline')}
            className="flex flex-col items-start gap-1.5 rounded-lg px-1 py-2"
          >
            {headings.slice(0, 28).map(heading => {
              const active = heading.id === (activeHeadingId ?? headings[0]?.id);
              return (
                <button
                  key={heading.id}
                  type="button"
                  onClick={() => jumpToHeading(heading.id)}
                  title={heading.text}
                  aria-label={heading.text}
                  className="group flex h-2 items-center cursor-pointer"
                >
                  <span
                    className={cn(
                      'block h-[2px] rounded-full transition-all duration-150',
                      tickWidthClass(heading.level, active),
                      active
                        ? 'bg-[var(--ink-primary)]'
                        : 'bg-[var(--border-strong)]/65 group-hover:bg-[var(--ink-secondary)]',
                    )}
                  />
                </button>
              );
            })}
          </div>

          {outlineHover && (
            <div className="absolute left-full top-1/2 z-30 -translate-y-1/2 pl-1.5">
              <div
                className="w-64 max-h-[58vh] overflow-y-auto rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 nb-animate-fade"
                style={{ boxShadow: 'var(--shadow-popover)' }}
              >
                <div className="space-y-0.5">
                  {headings.map(heading => {
                    const active = heading.id === (activeHeadingId ?? headings[0]?.id);
                    return (
                      <button
                        key={heading.id}
                        type="button"
                        onClick={() => {
                          jumpToHeading(heading.id);
                          setOutlineHover(false);
                        }}
                        style={{ paddingLeft: 10 + (heading.level - 1) * 10 }}
                        className={cn(
                          'flex w-full items-center rounded-lg py-1.5 pr-2.5 text-left text-xs leading-snug transition-colors cursor-pointer',
                          active
                            ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                            : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                        )}
                      >
                        <span className="truncate">{heading.text}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      <div
        ref={previewRef}
        onScroll={handlePreviewScroll}
        className={cn(
          'flex-1 overflow-y-auto',
          mode === 'split'
            ? (headings.length > 1 ? 'py-6 pl-10 pr-6' : 'px-7 py-6')
            : (headings.length > 1 ? 'py-8 pl-12 pr-10' : 'px-10 py-8'),
        )}
      >
        <div className={cn('mx-auto', mode === 'split' ? 'max-w-[66ch]' : 'max-w-[74ch]')}>
          {frontmatterMeta.length > 0 && (
            <div className="mb-5 flex flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] pb-3">
              {frontmatterMeta.map(entry => (
                <span
                  key={entry.key}
                  title={`${entry.key}: ${entry.value}`}
                  className="inline-flex max-w-full items-center gap-1 rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 font-mono-num text-[11px] text-[var(--ink-secondary)]"
                >
                  <span className="shrink-0 text-[var(--ink-muted)]">{entry.key}:</span>
                  <span className="truncate">{entry.value}</span>
                </span>
              ))}
            </div>
          )}
          {cardFrontmatter && !bodyText && (
            <div className="mb-5 space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/45 p-4 text-sm">
              {cardFrontmatter.title && (
                <h1 className="text-lg font-semibold text-[var(--ink-primary)]">{cardFrontmatter.title}</h1>
              )}
              {cardFrontmatter.hypothesis && (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-[var(--ink-muted)]">Hypothesis</div>
                  <MarkdownView content={cardFrontmatter.hypothesis} onVisLink={onVisLink} />
                </div>
              )}
              {cardFrontmatter.conclusion && (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-[var(--ink-muted)]">Conclusion</div>
                  <MarkdownView content={cardFrontmatter.conclusion} onVisLink={onVisLink} />
                </div>
              )}
            </div>
          )}
          {bodyText ? (
            <MarkdownView content={value} onVisLink={onVisLink} />
          ) : !cardFrontmatter ? (
            <p className="text-sm text-[var(--ink-muted)]">{placeholder || t('common.empty')}</p>
          ) : null}
        </div>
      </div>
    </div>
  );

  if (mode === 'preview') {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {previewSurface}
      </div>
    );
  }

  // VS Code Side-by-Side Split View
  return (
    <div ref={containerRef} className="flex min-h-0 flex-1 overflow-hidden">
      <div
        className="flex min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--code-bg)]"
        style={{ width: `${splitRatio * 100}%` }}
      >
        <div className="flex h-7 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-3 text-[11px] text-[var(--ink-muted)]">
          <span className="font-medium">{t('notes.paneMarkdown')}</span>
          <span className="font-mono-num">{t('notes.lineCount', { n: lineCount })}</span>
        </div>
        <textarea
          ref={editorRef}
          value={value}
          onChange={e => onChange(e.target.value)}
          onScroll={handleEditorScroll}
          onKeyDown={handleEditorKeyDown}
          spellCheck={false}
          placeholder={placeholder}
          className="h-full w-full flex-1 resize-none bg-transparent p-5 font-mono-num text-[13px] leading-[1.68] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
          style={{ tabSize: 2 }}
        />
      </div>

      {/* Draggable Resizer Handle (double-click resets to 50/50) */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t('notes.resizeSplit')}
        title={t('notes.resizeSplit')}
        onMouseDown={() => setDraggingDivider(true)}
        onDoubleClick={() => setSplitRatio(0.5)}
        className="group relative w-px shrink-0 cursor-col-resize bg-[var(--border-subtle)] transition-colors hover:bg-[var(--accent)]"
      >
        <div
          className={cn(
            'absolute inset-y-0 -left-1 -right-1 z-10',
            draggingDivider && 'bg-[var(--accent)]/20',
          )}
        />
      </div>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]">
        <div className="flex h-7 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-3 text-[11px] text-[var(--ink-muted)]">
          <span className="font-medium">{t('notes.mode.preview')}</span>
          <button
            type="button"
            onClick={() => setSyncScroll(v => !v)}
            title={t('notes.syncScroll')}
            aria-label={t('notes.syncScroll')}
            className={cn(
              'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors cursor-pointer',
              syncScroll
                ? 'text-[var(--accent)] hover:bg-[var(--bg-hover)]'
                : 'text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
            )}
          >
            {syncScroll ? <Link2 className="h-3 w-3" /> : <Unlink2 className="h-3 w-3" />}
            <span>{t('notes.syncScrollShort')}</span>
          </button>
        </div>
        {previewSurface}
      </div>
    </div>
  );
}
