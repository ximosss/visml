import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ImagePlus, Link2, Unlink2, X } from 'lucide-react';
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
  notePath?: string;
  mode: MarkdownReaderMode;
  onChange: (next: string) => void;
  onSave?: () => void;
  onVisLink?: (href: string) => void;
  onUploadImage?: (file: File) => Promise<{ relative_path: string; path: string }>;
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
  notePath,
  mode,
  onChange,
  onSave,
  onVisLink,
  onUploadImage,
  placeholder,
}: MarkdownSplitReaderProps) {
  const { t } = useI18n();
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [syncScroll, setSyncScroll] = useState(true);
  const [draggingDivider, setDraggingDivider] = useState(false);
  const [outlineHover, setOutlineHover] = useState(false);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragOverEditor, setDragOverEditor] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const notePathRef = useRef(notePath);
  notePathRef.current = notePath;
  const scrollLockRef = useRef<'editor' | 'preview' | null>(null);
  const scrollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setUploadError(null);
  }, [notePath]);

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

  const handleUploadFiles = useCallback(async (files: File[]) => {
    if (!onUploadImage || files.length === 0) return;
    const targetNotePath = notePathRef.current;
    setUploadError(null);
    setUploadingImage(true);
    try {
      const snippets: string[] = [];
      for (const file of files) {
        const uploaded = await onUploadImage(file);
        const rawAlt = (file.name || 'image').replace(/\.[^.]+$/, '').replace(/[[\]()]/g, '').trim() || 'image';
        snippets.push(`![${rawAlt}](${uploaded.relative_path})`);
      }
      // Do not insert uploaded links into a different note if the user switched files mid-upload.
      if (notePathRef.current !== targetNotePath) return;
      const insertion = snippets.join('\n');
      const el = editorRef.current;
      const cur = valueRef.current;
      const fmMatch = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(cur);
      const minInsertPos = fmMatch ? fmMatch[0].length : 0;
      const rawStart = el ? el.selectionStart : cur.length;
      const rawEnd = el ? el.selectionEnd : cur.length;
      // Avoid inserting image Markdown above/inside YAML frontmatter when clicking toolbar before focusing body.
      const start = rawStart < minInsertPos ? (rawStart === 0 && rawEnd === 0 ? cur.length : minInsertPos) : rawStart;
      const end = rawEnd < start ? start : rawEnd;
      const prefix = start > 0 && cur[start - 1] !== '\n' ? '\n' : '';
      const suffix = end < cur.length && cur[end] !== '\n' ? '\n' : '';
      const inserted = `${prefix}${insertion}${suffix}`;
      const next = `${cur.slice(0, start)}${inserted}${cur.slice(end)}`;
      onChange(next);
      requestAnimationFrame(() => {
        if (!editorRef.current) return;
        const pos = start + inserted.length;
        editorRef.current.focus();
        editorRef.current.selectionStart = pos;
        editorRef.current.selectionEnd = pos;
      });
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : t('notes.imageUploadFailed'));
    } finally {
      setUploadingImage(false);
    }
  }, [onUploadImage, onChange, t]);

  const handleEditorPaste = useCallback((event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (!onUploadImage) return;
    const items = Array.from(event.clipboardData?.items ?? []);
    const imageFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length === 0) return;
    event.preventDefault();
    void handleUploadFiles(imageFiles);
  }, [onUploadImage, handleUploadFiles]);

  const handleEditorDrop = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    setDragOverEditor(false);
    if (!onUploadImage) return;
    const files = Array.from(event.dataTransfer?.files ?? []).filter(
      file => file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(file.name),
    );
    if (files.length === 0) return;
    event.preventDefault();
    void handleUploadFiles(files);
  }, [onUploadImage, handleUploadFiles]);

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
        <div className={cn('mx-auto', mode === 'split' ? 'max-w-none' : 'max-w-[92ch]')}>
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
                  <MarkdownView content={cardFrontmatter.hypothesis} notePath={notePath} onVisLink={onVisLink} />
                </div>
              )}
              {cardFrontmatter.conclusion && (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-[var(--ink-muted)]">Conclusion</div>
                  <MarkdownView content={cardFrontmatter.conclusion} notePath={notePath} onVisLink={onVisLink} />
                </div>
              )}
            </div>
          )}
          {bodyText ? (
            <MarkdownView content={value} notePath={notePath} onVisLink={onVisLink} />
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
        className={cn(
          'relative flex min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--code-bg)]',
          dragOverEditor && 'ring-2 ring-inset ring-[var(--accent)]',
        )}
        style={{ width: `${splitRatio * 100}%` }}
        onDragOver={e => {
          if (!onUploadImage) return;
          if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) {
            e.preventDefault();
            if (!dragOverEditor) setDragOverEditor(true);
          }
        }}
        onDragLeave={e => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDragOverEditor(false);
          }
        }}
        onDrop={handleEditorDrop}
      >
        <div className="flex h-7 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-3 text-[11px] text-[var(--ink-muted)]">
          <div className="flex items-center gap-2">
            <span className="font-medium">{t('notes.paneMarkdown')}</span>
            {onUploadImage && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  multiple
                  className="hidden"
                  onChange={e => {
                    const files = Array.from(e.target.files ?? []);
                    e.target.value = '';
                    if (files.length > 0) void handleUploadFiles(files);
                  }}
                />
                <button
                  type="button"
                  disabled={uploadingImage}
                  onClick={() => fileInputRef.current?.click()}
                  title={t('notes.insertImage')}
                  aria-label={t('notes.insertImage')}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50 cursor-pointer"
                >
                  <ImagePlus className="h-3 w-3" />
                  <span>{uploadingImage ? t('notes.uploadingImage') : t('notes.insertImage')}</span>
                </button>
              </>
            )}
          </div>
          <span className="font-mono-num">{t('notes.lineCount', { n: lineCount })}</span>
        </div>
        {uploadError && (
          <div
            className="flex shrink-0 items-center justify-between gap-2 px-3 py-1.5 text-[11px]"
            style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}
          >
            <span className="truncate">{uploadError}</span>
            <button type="button" onClick={() => setUploadError(null)} className="cursor-pointer">
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
        <textarea
          ref={editorRef}
          value={value}
          onChange={e => onChange(e.target.value)}
          onScroll={handleEditorScroll}
          onKeyDown={handleEditorKeyDown}
          onPaste={handleEditorPaste}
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
