import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { X } from 'lucide-react';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import {
  extractCardFrontmatterSummary,
  extractMarkdownHeadings,
  stripYamlFrontmatter,
  type MarkdownHeading,
} from '../../lib/markdownOutline';
import { MarkdownView } from './MarkdownView';

export type MarkdownReaderMode = 'preview' | 'edit' | 'split';

interface MarkdownSplitReaderProps {
  /** Clean Markdown body (without YAML frontmatter) to view and edit. */
  value: string;
  /** Optional raw file text (with frontmatter) for body-less Idea card summaries in preview. */
  rawText?: string;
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
 * Editorial Markdown Reader, Focused Editor, and Clean Split View:
 * - preview: default clean reading canvas with subtle hover-expanding left TOC rail
 * - edit: distraction-free single-pane body editor (centered, paste/drop image upload)
 * - split: side-by-side body editor + live preview with zero sub-header chrome and always-on auto scroll sync
 */
export function MarkdownSplitReader({
  value,
  rawText,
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
    const [draggingDivider, setDraggingDivider] = useState(false);
    const [outlineHover, setOutlineHover] = useState(false);
    const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
    const [uploadError, setUploadError] = useState<string | null>(null);
    const [dragOverEditor, setDragOverEditor] = useState(false);

    const containerRef = useRef<HTMLDivElement>(null);
    const editorRef = useRef<HTMLTextAreaElement>(null);
    const previewRef = useRef<HTMLDivElement>(null);
    const valueRef = useRef(value);
    valueRef.current = value;
    const notePathRef = useRef(notePath);
    notePathRef.current = notePath;
    const scrollLockRef = useRef<'editor' | 'preview' | null>(null);
    const scrollRafRef = useRef<number | null>(null);

    useEffect(() => {
      setUploadError(null);
    }, [notePath]);

    // Auto-focus editor cleanly when switching into Edit or Split mode
    useEffect(() => {
      if (mode === 'edit' || mode === 'split') {
        const frame = requestAnimationFrame(() => {
          editorRef.current?.focus();
        });
        return () => cancelAnimationFrame(frame);
      }
      return undefined;
    }, [mode]);

    const cardFrontmatter = useMemo(
      () => extractCardFrontmatterSummary(rawText ?? value),
      [rawText, value],
    );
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

    useEffect(() => {
      return () => {
        if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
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
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = requestAnimationFrame(() => {
          scrollLockRef.current = null;
          scrollRafRef.current = null;
        });
      });
    }, []);

    const handleEditorScroll = useCallback(() => {
      if (mode !== 'split' || scrollLockRef.current === 'preview') return;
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
    }, [mode, releaseScrollLock, updateActiveHeading]);

    const handlePreviewScroll = useCallback(() => {
      updateActiveHeading();
      if (mode !== 'split' || scrollLockRef.current === 'editor') return;
      const editor = editorRef.current;
      const preview = previewRef.current;
      if (!editor || !preview) return;
      const maxEditor = editor.scrollHeight - editor.clientHeight;
      const maxPreview = preview.scrollHeight - preview.clientHeight;
      if (maxEditor <= 0 || maxPreview <= 0) return;
      scrollLockRef.current = 'preview';
      editor.scrollTop = (preview.scrollTop / maxPreview) * maxEditor;
      releaseScrollLock();
    }, [mode, releaseScrollLock, updateActiveHeading]);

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
      try {
        const snippets: string[] = [];
        for (const file of files) {
          const uploaded = await onUploadImage(file);
          const rawAlt = (file.name || 'image').replace(/\.[^.]+$/, '').replace(/[[\]()]/g, '').trim() || 'image';
          snippets.push(`![${rawAlt}](${uploaded.relative_path})`);
        }
        if (notePathRef.current !== targetNotePath) return;
        const insertion = snippets.join('\n');
        const el = editorRef.current;
        const cur = valueRef.current;
        const fmMatch = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(cur);
        const minInsertPos = fmMatch ? fmMatch[0].length : 0;
        const rawStart = el ? el.selectionStart : cur.length;
        const rawEnd = el ? el.selectionEnd : cur.length;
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

    const hiddenFileInput = onUploadImage ? (
      <input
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
    ) : null;

    const uploadErrorBanner = uploadError ? (
      <div
        className="flex shrink-0 items-center justify-between gap-2 px-4 py-1.5 text-xs"
        style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}
      >
        <span className="truncate">{uploadError}</span>
        <button type="button" onClick={() => setUploadError(null)} className="cursor-pointer">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    ) : null;

    const previewSurface = (
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]">
        {/* Left-edge floating tick-bar outline (expands on hover) */}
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
              ? (headings.length > 1 ? 'py-5 pl-10 pr-7' : 'px-7 py-5')
              : (headings.length > 1 ? 'pb-10 pt-6 pl-12 pr-10' : 'px-10 pb-10 pt-6'),
          )}
        >
          <div className={cn('mx-auto', mode === 'split' ? 'max-w-none' : 'max-w-[82ch]')}>
            {cardFrontmatter?.title && bodyText && !/^#\s+/.test(bodyText) && (
              <h1 className="mb-4 text-2xl font-semibold tracking-tight text-[var(--ink-primary)]">
                {cardFrontmatter.title}
              </h1>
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

    if (mode === 'edit') {
      return (
        <div
          className={cn(
            'relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]',
            dragOverEditor && 'ring-2 ring-inset ring-[var(--accent)]',
          )}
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
          {hiddenFileInput}
          {uploadErrorBanner}
          <textarea
            ref={editorRef}
            value={value}
            onChange={e => onChange(e.target.value)}
            onKeyDown={handleEditorKeyDown}
            onPaste={handleEditorPaste}
            spellCheck={false}
            placeholder={placeholder}
            className="mx-auto h-full w-full max-w-[82ch] flex-1 resize-none bg-transparent px-10 pb-10 pt-6 font-mono-num text-[13.5px] leading-[1.72] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            style={{ tabSize: 2 }}
          />
        </div>
      );
    }

    // Clean Side-by-Side Split Edit: zero pane sub-headers, automatic scroll sync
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
          {hiddenFileInput}
          {uploadErrorBanner}
          <textarea
            ref={editorRef}
            value={value}
            onChange={e => onChange(e.target.value)}
            onScroll={handleEditorScroll}
            onKeyDown={handleEditorKeyDown}
            onPaste={handleEditorPaste}
            spellCheck={false}
            placeholder={placeholder}
            className="h-full w-full flex-1 resize-none bg-transparent px-6 py-5 font-mono-num text-[13px] leading-[1.68] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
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
          {previewSurface}
        </div>
      </div>
    );
}
