import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '../../lib/cn';
import { MarkdownView } from './MarkdownView';

interface LiveMarkdownEditorProps {
  value: string;
  notePath?: string;
  onChange: (next: string) => void;
  onSave?: () => void;
  onVisLink?: (href: string) => void;
  placeholder?: string;
  className?: string;
  minHeight?: number;
}

/**
 * Splits a Markdown document into editable logical blocks while preserving
 * fenced code blocks, tables, and multi-line lists intact.
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  const normalized = (markdown || '').replace(/\r\n/g, '\n');
  if (!normalized.trim()) return [''];

  const lines = normalized.split('\n');
  const blocks: string[] = [];
  let buf: string[] = [];
  let inFence = false;
  let mathDelim: '$$' | '\\[' | null = null;

  const flush = () => {
    if (buf.length > 0) {
      blocks.push(buf.join('\n'));
      buf = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!mathDelim && (trimmed.startsWith('```') || trimmed.startsWith('~~~'))) {
      if (!inFence && buf.length > 0) flush();
      buf.push(line);
      inFence = !inFence;
      if (!inFence) flush();
      continue;
    }
    if (inFence) {
      buf.push(line);
      continue;
    }
    if (mathDelim) {
      buf.push(line);
      if ((mathDelim === '$$' && trimmed.endsWith('$$')) || (mathDelim === '\\[' && trimmed.endsWith('\\]'))) {
        mathDelim = null;
        flush();
      }
      continue;
    }
    if (trimmed.startsWith('$$')) {
      const closedOnSameLine = trimmed.length > 2 && trimmed.endsWith('$$');
      if (!closedOnSameLine) {
        if (buf.length > 0) flush();
        buf.push(line);
        mathDelim = '$$';
        continue;
      }
    } else if (trimmed.startsWith('\\[')) {
      const closedOnSameLine = trimmed.length > 2 && trimmed.endsWith('\\]');
      if (!closedOnSameLine) {
        if (buf.length > 0) flush();
        buf.push(line);
        mathDelim = '\\[';
        continue;
      }
    }
    if (trimmed === '') {
      flush();
      continue;
    }
    if (/^#{1,6}\s/.test(line) || /^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flush();
      blocks.push(line);
      continue;
    }
    buf.push(line);
  }
  flush();

  return blocks.length > 0 ? blocks : [''];
}

function joinMarkdownBlocks(blocks: string[]): string {
  // Preserve trailing empty block only while editing; strip trailing whitespace cleanly
  const cleaned = blocks.map(b => b.replace(/\r\n/g, '\n'));
  while (cleaned.length > 1 && cleaned[cleaned.length - 1] === '') {
    cleaned.pop();
  }
  return cleaned.join('\n\n');
}

function activeInputStyle(block: string): string {
  if (/^#\s/.test(block)) return 'text-2xl font-semibold tracking-tight leading-snug';
  if (/^##\s/.test(block)) return 'text-lg font-semibold tracking-tight leading-snug';
  if (/^###\s/.test(block)) return 'text-base font-semibold leading-snug';
  if (/^(```|~~~)/.test(block.trim())) {
    return 'rounded-lg border border-[var(--border-subtle)] bg-[var(--code-bg)] p-3 font-mono-num text-xs leading-relaxed';
  }
  if (/^>\s?/.test(block)) {
    return 'border-l-2 border-[var(--border-strong)] pl-3 text-[0.95rem] leading-[1.72] text-[var(--ink-secondary)]';
  }
  return 'text-[0.95rem] leading-[1.72]';
}

function AutoSizeBlockInput({
  value,
  placeholder,
  onChange,
  onBlur,
  onKeyDown,
  focusPosition,
}: {
  value: string;
  placeholder?: string;
  onChange: (next: string) => void;
  onBlur: () => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  focusPosition: 'start' | 'end';
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${Math.max(el.scrollHeight, 28)}px`;
  }, [value]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    const pos = focusPosition === 'start' ? 0 : el.value.length;
    el.setSelectionRange(pos, pos);
  }, [focusPosition]);

  return (
    <textarea
      ref={ref}
      rows={1}
      value={value}
      placeholder={placeholder}
      onChange={e => onChange(e.target.value)}
      onBlur={onBlur}
      onKeyDown={onKeyDown}
      className={cn(
        'block w-full resize-none overflow-hidden bg-transparent text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none',
        activeInputStyle(value),
      )}
    />
  );
}

/**
 * Obsidian / Typora-inspired real-time Markdown editor:
 * Every block renders as rich Markdown at rest; clicking any block edits it inline
 * with live heading/code/quote styling and immediately renders back on Enter or blur.
 */
export function LiveMarkdownEditor({
  value,
  notePath,
  onChange,
  onSave,
  onVisLink,
  placeholder,
  className,
  minHeight = 260,
}: LiveMarkdownEditorProps) {
  const [blocks, setBlocks] = useState<string[]>(() => splitMarkdownBlocks(value));
  const [activeIdx, setActiveIdx] = useState<number | null>(() => (value.trim() ? null : 0));
  const [focusPos, setFocusPos] = useState<'start' | 'end'>('end');
  const lastEmittedRef = useRef<string>(value);

  // Sync external document updates (e.g. switching cards or reloading a file)
  useEffect(() => {
    if (value === lastEmittedRef.current) return;
    lastEmittedRef.current = value;
    const nextBlocks = splitMarkdownBlocks(value);
    setBlocks(nextBlocks);
    setActiveIdx(value.trim() ? null : 0);
  }, [value]);

  function commitBlocks(nextBlocks: string[]) {
    const safeBlocks = nextBlocks.length > 0 ? nextBlocks : [''];
    setBlocks(safeBlocks);
    const joined = joinMarkdownBlocks(safeBlocks);
    lastEmittedRef.current = joined;
    onChange(joined);
  }

  function handleBlockChange(idx: number, nextText: string) {
    const next = blocks.map((b, i) => (i === idx ? nextText : b));
    commitBlocks(next);
  }

  function handleBlockKeyDown(idx: number, event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      onSave?.();
      return;
    }
    if (event.nativeEvent.isComposing) return;

    const el = event.currentTarget;
    const text = blocks[idx] ?? '';
    const isFence = text.trim().startsWith('```') || text.trim().startsWith('~~~');

    // Escape finishes editing the active block and renders it immediately without closing parent dialogs
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setActiveIdx(null);
      return;
    }

    // Enter inside a heading or after a blank line commits this block and creates a new block below
    if (event.key === 'Enter' && !event.shiftKey && !isFence) {
      const selStart = el.selectionStart;
      const selEnd = el.selectionEnd;
      const isHeading = /^#{1,6}\s/.test(text);
      const isList = /^(\s*([-*+]|\d+\.)\s)/.test(text.slice(0, selStart).split('\n').pop() ?? '');
      const before = text.slice(0, selStart);
      const after = text.slice(selEnd);

      // Single Enter in a heading or plain paragraph splits cleanly into two blocks so the first renders live!
      if (isHeading || (!isList && !text.includes('\n')) || before.endsWith('\n')) {
        event.preventDefault();
        const next = [...blocks];
        next.splice(idx, 1, before.replace(/\n$/, ''), after.replace(/^\n/, ''));
        commitBlocks(next);
        setFocusPos('start');
        setActiveIdx(idx + 1);
        return;
      }
    }

    // Backspace on an empty block removes it and moves cursor to previous block
    if (event.key === 'Backspace' && text === '' && blocks.length > 1 && idx > 0) {
      event.preventDefault();
      const next = blocks.filter((_, i) => i !== idx);
      commitBlocks(next);
      setFocusPos('end');
      setActiveIdx(idx - 1);
      return;
    }

    // ArrowUp on first line -> previous block
    if (event.key === 'ArrowUp' && el.selectionStart === 0 && el.selectionEnd === 0 && idx > 0) {
      event.preventDefault();
      setFocusPos('end');
      setActiveIdx(idx - 1);
      return;
    }

    // ArrowDown at end -> next block
    if (event.key === 'ArrowDown' && el.selectionStart === text.length && el.selectionEnd === text.length && idx < blocks.length - 1) {
      event.preventDefault();
      setFocusPos('start');
      setActiveIdx(idx + 1);
    }
  }

  function handleCanvasClick(event: React.MouseEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget) return;
    // Clicking blank space below blocks focuses the trailing empty block or appends one
    const lastIdx = blocks.length - 1;
    if (blocks[lastIdx]?.trim() === '') {
      setFocusPos('end');
      setActiveIdx(lastIdx);
    } else {
      const next = [...blocks, ''];
      setBlocks(next);
      setFocusPos('start');
      setActiveIdx(next.length - 1);
    }
  }

  return (
    <div
      onClick={handleCanvasClick}
      className={cn('cursor-text space-y-2', className)}
      style={{ minHeight }}
    >
      {blocks.map((block, idx) => {
        const isEditing = activeIdx === idx;
        if (isEditing) {
          return (
            <div key={idx} className="rounded-md bg-[var(--bg-subtle)]/35 px-1.5 py-0.5 -mx-1.5">
              <AutoSizeBlockInput
                value={block}
                placeholder={idx === 0 && blocks.length === 1 ? placeholder : ''}
                focusPosition={focusPos}
                onChange={nextText => handleBlockChange(idx, nextText)}
                onBlur={() => {
                  // Clean up trailing empty block on blur so preview stays crisp
                  if (blocks.length > 1 && blocks[idx].trim() === '') {
                    const next = blocks.filter((_, i) => i !== idx);
                    commitBlocks(next);
                  }
                  setActiveIdx(curr => (curr === idx ? null : curr));
                }}
                onKeyDown={e => handleBlockKeyDown(idx, e)}
              />
            </div>
          );
        }

        if (!block.trim()) {
          return (
            <div
              key={idx}
              onClick={() => { setFocusPos('start'); setActiveIdx(idx); }}
              className="min-h-[1.75rem] text-sm text-[var(--ink-muted)]"
            >
              {idx === 0 && blocks.length === 1 ? placeholder : ''}
            </div>
          );
        }

        return (
          <div
            key={idx}
            onClick={e => {
              // Let vis:// links and external links work without jumping into edit mode
              if ((e.target as HTMLElement | null)?.closest('a')) return;
              // Support toggling GFM task list checkboxes directly in live preview
              const input = (e.target as HTMLElement | null)?.closest('input[type="checkbox"]');
              if (input) {
                e.preventDefault();
                const allBoxes = Array.from(e.currentTarget.querySelectorAll('input[type="checkbox"]'));
                const boxIndex = allBoxes.indexOf(input as HTMLInputElement);
                if (boxIndex >= 0) {
                  let count = 0;
                  const toggled = block.replace(/^(\s*[-*+]\s+\[)([ xX])(\])/gm, (m, pre, mark, post) => {
                    if (count++ === boxIndex) {
                      return `${pre}${mark === ' ' ? 'x' : ' '}${post}`;
                    }
                    return m;
                  });
                  handleBlockChange(idx, toggled);
                }
                return;
              }
              setFocusPos('end');
              setActiveIdx(idx);
            }}
            className="rounded-md px-1.5 py-0.5 -mx-1.5 transition-colors hover:bg-[var(--bg-hover)]/45 [&_.prose-notebook>*:first-child]:mt-0 [&_.prose-notebook>*:last-child]:mb-0"
          >
            <MarkdownView content={block} notePath={notePath} interactiveCheckboxes onVisLink={onVisLink} />
          </div>
        );
      })}
    </div>
  );
}
