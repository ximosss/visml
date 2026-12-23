import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  Check, Columns2, CopyPlus, FileText, Pencil, RotateCcw, X,
} from 'lucide-react';
import type { Api, NoteFile } from '../../lib/api';
import { buildRenamedNotePath, extractNoteProject } from '../../lib/boards';
import { extractPreviewFrontmatter, type FrontmatterEntry } from '../../lib/markdownOutline';
import { NoteDraftSession, readNoteBody } from '../../lib/noteDraft';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  MarkdownSplitReader,
  type MarkdownReaderMode,
} from './MarkdownSplitReader';

function statusDotColor(status: string): string {
  switch (status.toLowerCase()) {
    case 'done':
    case 'concluded':
      return 'var(--status-ok)';
    case 'doing':
    case 'active':
    case 'review':
      return 'var(--accent)';
    case 'dropped':
    case 'archived':
      return 'var(--ink-muted)';
    default:
      return 'var(--status-warn)';
  }
}

/** Compact inline frontmatter chips for the unified top bar (zero extra document height). */
export function NoteMetaChips({ rawText }: { rawText: string }) {
  const entries = useMemo<FrontmatterEntry[]>(() => extractPreviewFrontmatter(rawText), [rawText]);
  if (entries.length === 0) return null;

  return (
    <div className="hidden min-w-0 items-center gap-1 sm:flex">
      {entries.map(entry => {
        const isStatus = entry.key === 'status';
        return (
          <span
            key={entry.key}
            title={`${entry.key}: ${entry.value}`}
            className="inline-flex h-5 max-w-[180px] shrink-0 items-center gap-1 rounded-md bg-[var(--bg-subtle)] px-1.5 font-mono-num text-[11px] text-[var(--ink-secondary)]"
          >
            {isStatus ? (
              <>
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ background: statusDotColor(entry.value) }}
                />
                <span className="truncate">{entry.value}</span>
              </>
            ) : (
              <>
                <span className="shrink-0 text-[var(--ink-muted)]">{entry.key}:</span>
                <span className="truncate">{entry.value}</span>
              </>
            )}
          </span>
        );
      })}
    </div>
  );
}

interface NoteHeaderActionsProps {
  mode: MarkdownReaderMode;
  onChangeMode: (next: MarkdownReaderMode) => void;
}

/**
 * Quiet ghost-style top-right action strip for Notes (matches Workspace's New section / Add panel):
 * - Reading (default): [Edit] [Split]
 * - Edit / Split: [Split / Edit] [Done]
 */
export function NoteHeaderActions({
  mode,
  onChangeMode,
}: NoteHeaderActionsProps) {
  const { t } = useI18n();

  if (mode === 'preview') {
    return (
      <div className="flex shrink-0 items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onChangeMode('edit')}
          title={t('notes.mode.edit')}
          aria-label={t('notes.mode.edit')}
        >
          <Pencil className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
          <span>{t('notes.mode.edit')}</span>
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onChangeMode('split')}
          title={t('notes.mode.split')}
          aria-label={t('notes.mode.split')}
        >
          <Columns2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
          <span>{t('notes.mode.split')}</span>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex shrink-0 items-center gap-1">
      {mode === 'edit' ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onChangeMode('split')}
          title={t('notes.mode.split')}
          aria-label={t('notes.mode.split')}
        >
          <Columns2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
          <span>{t('notes.mode.split')}</span>
        </Button>
      ) : (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onChangeMode('edit')}
          title={t('notes.mode.edit')}
          aria-label={t('notes.mode.edit')}
        >
          <Pencil className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
          <span>{t('notes.mode.edit')}</span>
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        onClick={() => onChangeMode('preview')}
        title={t('notes.mode.done')}
        aria-label={t('notes.mode.done')}
        className="text-[var(--ink-primary)]"
      >
        <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
        <span>{t('notes.mode.done')}</span>
      </Button>
    </div>
  );
}

interface NoteConflictAndErrorBannersProps {
  conflict: NoteFile | null;
  error: string | null;
  saving: boolean;
  onResolve: (choice: 'local' | 'remote') => void;
  onRetry: () => void;
  onDismissError?: () => void;
}

/** Shown ONLY when silent autosave encounters a 409 conflict or write error. */
export function NoteConflictAndErrorBanners({
  conflict,
  error,
  saving,
  onResolve,
  onRetry,
  onDismissError,
}: NoteConflictAndErrorBannersProps) {
  const { t } = useI18n();
  return (
    <>
      {conflict && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--border-subtle)] px-4 py-2 text-xs"
          style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}
        >
          <span className="font-medium">{t('notes.conflictNotice')}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button size="sm" variant="outline" disabled={saving} onClick={() => onResolve('remote')}>
              <RotateCcw className="h-3 w-3" />
              <span>{t('block.useRemote')}</span>
            </Button>
            <Button size="sm" variant="default" disabled={saving} onClick={() => onResolve('local')}>
              <span>{t('block.keepDraft')}</span>
            </Button>
          </div>
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2.5 border-b border-[var(--border-subtle)] px-4 py-1.5 text-xs"
          style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}
        >
          <span className="truncate">{error}</span>
          <div className="flex shrink-0 items-center gap-1">
            <Button size="sm" variant="ghost" disabled={saving} onClick={onRetry} className="h-6 px-2 text-xs">
              {t('common.retry')}
            </Button>
            {onDismissError && (
              <button type="button" onClick={onDismissError} className="rounded p-0.5 hover:opacity-75 cursor-pointer">
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}

export function isPrimaryShortcut(event: KeyboardEvent): boolean {
  const platform = typeof navigator !== 'undefined' ? (navigator.platform || navigator.userAgent || '') : '';
  const isMac = /mac|iphone|ipad|ipod/i.test(platform);
  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

export function isTextInputTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.tagName === 'INPUT' || target.isContentEditable);
}

interface StandaloneNoteTabProps {
  api: Api;
  projectId: string;
  notePath: string;
  refreshKey?: string | number;
  onVisLink?: (href: string) => void;
  onRenamed?: (oldPath: string, nextPath: string) => void;
  onSaved?: () => void;
}

/**
 * Full-featured standalone Note page rendered inside a dynamic TopBar tab or browser new tab.
 * Shares the exact same Reading / Edit / Split Edit experience and silent autosave as IdeaView.
 */
export function StandaloneNoteTab({
  api,
  projectId,
  notePath,
  refreshKey,
  onVisLink,
  onRenamed,
  onSaved,
}: StandaloneNoteTabProps) {
  const { t } = useI18n();
  const [mode, setMode] = useState<MarkdownReaderMode>('preview');
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [renamingBusy, setRenamingBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;

  const session = useMemo(
    () => new NoteDraftSession(api, { onSaved: () => onSavedRef.current?.() }),
    [api],
  );
  const { file, body, loading, saving, error, conflict } = useSyncExternalStore(
    session.subscribe,
    session.get,
  );

  useEffect(() => {
    setMode('preview');
    setRenaming(false);
    setRenameError(null);
  }, [notePath]);

  useEffect(() => {
    void session.open(notePath);
  }, [session, notePath, refreshKey]);

  useEffect(() => () => {
    if (session.dirty && !session.get().conflict) {
      void session.flush();
    } else {
      session.dispose();
    }
  }, [session]);

  useEffect(() => {
    if (!session.dirty && !saving && !conflict) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [body, file, saving, conflict, session]);

  const handleChangeMode = useCallback((next: MarkdownReaderMode) => {
    if (next === 'preview' && session.dirty && !session.get().conflict) {
      void session.flush();
    }
    setMode(next);
  }, [session]);

  useEffect(() => {
    if (!file) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && key === 's') {
        event.preventDefault();
        if (session.dirty && !session.get().saving) void session.flush();
        return;
      }
      if (!isPrimaryShortcut(event) || event.altKey || isTextInputTarget(event.target)) return;
      if (key === '\\') {
        event.preventDefault();
        handleChangeMode(mode === 'split' ? 'preview' : 'split');
      } else if (key === 'e' && !event.shiftKey) {
        event.preventDefault();
        handleChangeMode(mode === 'edit' ? 'preview' : 'edit');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [file, session, mode, handleChangeMode]);

  const activePath = file?.path ?? notePath;
  const noteName = activePath.split('/').pop() ?? activePath;
  const cardTitle = typeof file?.frontmatter.title === 'string' && file.frontmatter.title.trim()
    ? file.frontmatter.title.trim()
    : null;
  const isCardFile = Boolean(
    file && typeof file.frontmatter.id === 'string' && typeof file.frontmatter.project === 'string' && cardTitle,
  );
  const displayTitle = cardTitle ?? noteName;
  const ownerProject = useMemo(
    () => extractNoteProject(activePath, file?.frontmatter),
    [activePath, file],
  );
  const isForeignNote = Boolean(ownerProject && ownerProject !== projectId);

  const startRename = () => {
    setRenameDraft(noteName.endsWith('.md') ? noteName.slice(0, -3) : noteName);
    setRenameError(null);
    setRenaming(true);
  };

  const confirmRename = async () => {
    if (renamingBusy || !file) return;
    const nextPath = buildRenamedNotePath(file.path, renameDraft);
    if (!nextPath || nextPath === file.path) {
      setRenaming(false);
      return;
    }
    setRenamingBusy(true);
    setRenameError(null);
    try {
      if (session.dirty) {
        const ok = await session.flush();
        if (!ok) return;
      }
      const renamed = await api.renameNote(file.path, nextPath);
      session.hydrate(renamed);
      setRenaming(false);
      onSavedRef.current?.();
      onRenamed?.(file.path, renamed.path);
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : 'Failed to rename note');
    } finally {
      setRenamingBusy(false);
    }
  };

  const combinedError = renameError ?? error;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]">
      {/* Unified 44px Header — matches IdeaView Notes top bar */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5">
        <div className="flex min-w-0 items-center gap-2">
          <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" strokeWidth={1.65} />
          {renaming ? (
            <form
              onSubmit={e => {
                e.preventDefault();
                void confirmRename();
              }}
              className="flex min-w-0 items-center gap-1"
            >
              <Input
                value={renameDraft}
                onChange={e => setRenameDraft(e.target.value)}
                onKeyDown={e => { if (e.key === 'Escape') setRenaming(false); }}
                disabled={renamingBusy}
                placeholder={t('notes.renamePlaceholder')}
                className="h-7 w-44 font-mono-num text-xs"
                autoFocus
              />
              <span className="font-mono-num text-xs text-[var(--ink-muted)]">.md</span>
              <Button type="submit" size="icon-sm" variant="ghost" disabled={renamingBusy} title={t('common.save')} aria-label={t('common.save')}>
                <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" />
              </Button>
              <Button type="button" size="icon-sm" variant="ghost" onClick={() => setRenaming(false)} title={t('common.cancel')} aria-label={t('common.cancel')}>
                <X className="h-3.5 w-3.5" />
              </Button>
            </form>
          ) : (
            <span
              className="truncate text-xs font-medium text-[var(--ink-primary)]"
              title={activePath}
              onDoubleClick={() => { if (!isForeignNote && !isCardFile && file) startRename(); }}
            >
              {displayTitle}
            </span>
          )}

          {file && <NoteMetaChips rawText={file.text} />}
          {isForeignNote && (
            <Badge variant="accent" className="shrink-0">
              {ownerProject ?? t('notes.globalShared')}
            </Badge>
          )}
        </div>

        {file && (
          <NoteHeaderActions
            mode={mode}
            onChangeMode={handleChangeMode}
          />
        )}
      </div>

      {isForeignNote && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--accent-soft)] px-5 py-1.5 text-xs">
          <span className="inline-flex items-center gap-1.5 truncate text-[var(--ink-secondary)]">
            <CopyPlus className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
            <span className="truncate">{t('notes.viewingOtherProject', { project: ownerProject ?? t('notes.globalShared') })}</span>
          </span>
        </div>
      )}

      <NoteConflictAndErrorBanners
        conflict={conflict}
        error={combinedError}
        saving={saving}
        onResolve={choice => void session.resolve(choice)}
        onRetry={() => {
          setRenameError(null);
          if (file) void session.flush();
          else void session.open(notePath, { force: true });
        }}
        onDismissError={renameError ? () => setRenameError(null) : undefined}
      />

      {loading && !file ? (
        <div className="flex flex-1 items-center justify-center p-10 text-xs text-[var(--ink-muted)]" role="status">
          {t('common.loading')}
        </div>
      ) : file ? (
        <MarkdownSplitReader
          value={body}
          rawText={file.text}
          notePath={file.path}
          mode={mode}
          onChange={nextBody => session.edit(nextBody)}
          onSave={() => { if (session.dirty && !saving) void session.flush(); }}
          onVisLink={onVisLink}
          onUploadImage={async uploadFile => {
            const uploaded = await api.uploadNoteAsset(uploadFile, {
              notePath: file.path,
              filename: uploadFile.name,
            });
            return uploaded;
          }}
          placeholder={t('block.markdownPlaceholder')}
        />
      ) : (
        <div className="flex flex-1 items-center justify-center p-10 text-xs text-[var(--ink-muted)]" role="status">
          {t('tab.notFound')}
        </div>
      )}
    </div>
  );
}

export { readNoteBody };
