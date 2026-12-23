import { ChevronDown, ChevronRight, CopyPlus, FileText, Folder, Image as ImageIcon, Pencil, Trash2 } from 'lucide-react';
import type { GlobalNoteProjectGroup, NoteTreeNode } from '../../lib/boards';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { OpenInTabButton } from '../../components/notebook/OpenInTabButton';

export function ProjectNotesGroupSection({
  group,
  collapsed,
  selectedPath,
  collapsedDirs,
  renamingPath,
  renameDraft,
  renamingBusy,
  onChangeRenameDraft,
  onStartRename,
  onStartRenameAsset,
  onConfirmRename,
  onCancelRename,
  onToggleGroup,
  onToggleDir,
  onSelectFile,
  onSelectAsset,
  onRequestDeleteAsset,
  onCopyToCurrent,
  onBeforeOpenInTab,
}: {
  group: GlobalNoteProjectGroup;
  collapsed: boolean;
  selectedPath: string | null;
  collapsedDirs: Set<string>;
  renamingPath?: string | null;
  renameDraft?: string;
  renamingBusy?: boolean;
  onChangeRenameDraft?: (next: string) => void;
  onStartRename?: (path: string) => void;
  onStartRenameAsset?: (path: string) => void;
  onConfirmRename?: (path: string) => void;
  onCancelRename?: () => void;
  onToggleGroup: () => void;
  onToggleDir: (path: string) => void;
  onSelectFile: (path: string) => void;
  onSelectAsset?: (path: string) => void;
  onRequestDeleteAsset?: (path: string) => void;
  onCopyToCurrent?: (path: string) => void;
  onBeforeOpenInTab?: (path: string) => Promise<boolean> | boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="space-y-0.5">
      <button
        type="button"
        onClick={onToggleGroup}
        className="flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1.5 text-left text-xs font-medium text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
      >
        {collapsed
          ? <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          : <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />}
        <span className="truncate">{group.projectId === null ? t('notes.globalShared') : group.label}</span>
        {group.isCurrentProject ? (
          <Badge variant="accent" className="ml-auto shrink-0">{t('notes.currentProjectBadge')}</Badge>
        ) : (
          <span className="ml-auto shrink-0 font-mono-num text-[11px] text-[var(--ink-muted)]">
            {group.noteCount}
          </span>
        )}
      </button>

      {!collapsed && (
        <div className="space-y-0.5 pl-1">
          {group.tree.map(node => (
            <NoteTreeBranch
              key={node.path}
              node={node}
              depth={1}
              selectedPath={selectedPath}
              collapsedDirs={collapsedDirs}
              allowCopy={!group.isCurrentProject}
              allowRename={group.isCurrentProject}
              renamingPath={renamingPath}
              renameDraft={renameDraft}
              renamingBusy={renamingBusy}
              onChangeRenameDraft={onChangeRenameDraft}
              onStartRename={onStartRename}
              onStartRenameAsset={onStartRenameAsset}
              onConfirmRename={onConfirmRename}
              onCancelRename={onCancelRename}
              onToggleDir={onToggleDir}
              onSelectFile={onSelectFile}
              onSelectAsset={onSelectAsset}
              onRequestDeleteAsset={onRequestDeleteAsset}
              onCopyToCurrent={onCopyToCurrent}
              onBeforeOpenInTab={onBeforeOpenInTab}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function NoteTreeBranch({
  node,
  depth,
  selectedPath,
  collapsedDirs,
  allowCopy,
  allowRename = false,
  renamingPath,
  renameDraft = '',
  renamingBusy = false,
  onChangeRenameDraft,
  onStartRename,
  onStartRenameAsset,
  onConfirmRename,
  onCancelRename,
  onToggleDir,
  onSelectFile,
  onSelectAsset,
  onRequestDeleteAsset,
  onCopyToCurrent,
  onBeforeOpenInTab,
}: {
  node: NoteTreeNode;
  depth: number;
  selectedPath: string | null;
  collapsedDirs: Set<string>;
  allowCopy: boolean;
  allowRename?: boolean;
  renamingPath?: string | null;
  renameDraft?: string;
  renamingBusy?: boolean;
  onChangeRenameDraft?: (next: string) => void;
  onStartRename?: (path: string) => void;
  onStartRenameAsset?: (path: string) => void;
  onConfirmRename?: (path: string) => void;
  onCancelRename?: () => void;
  onToggleDir: (path: string) => void;
  onSelectFile: (path: string) => void;
  onSelectAsset?: (path: string) => void;
  onRequestDeleteAsset?: (path: string) => void;
  onCopyToCurrent?: (path: string) => void;
  onBeforeOpenInTab?: (path: string) => Promise<boolean> | boolean;
}) {
  const { t } = useI18n();
  if (node.kind === 'directory') {
    const collapsed = collapsedDirs.has(node.path);
    return (
      <div>
        <button
          type="button"
          onClick={() => onToggleDir(node.path)}
          style={{ paddingLeft: 6 + depth * 12 }}
          className="flex w-full items-center gap-1.5 rounded-lg py-1 pr-2 text-left text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
        >
          {collapsed
            ? <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
            : <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />}
          <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          <span className="truncate">{node.name}</span>
        </button>
        {!collapsed && node.children.map(child => (
          <NoteTreeBranch
            key={child.path}
            node={child}
            depth={depth + 1}
            selectedPath={selectedPath}
            collapsedDirs={collapsedDirs}
            allowCopy={allowCopy}
            allowRename={allowRename}
            renamingPath={renamingPath}
            renameDraft={renameDraft}
            renamingBusy={renamingBusy}
            onChangeRenameDraft={onChangeRenameDraft}
            onStartRename={onStartRename}
            onStartRenameAsset={onStartRenameAsset}
            onConfirmRename={onConfirmRename}
            onCancelRename={onCancelRename}
            onToggleDir={onToggleDir}
            onSelectFile={onSelectFile}
            onSelectAsset={onSelectAsset}
            onRequestDeleteAsset={onRequestDeleteAsset}
            onCopyToCurrent={onCopyToCurrent}
            onBeforeOpenInTab={onBeforeOpenInTab}
          />
        ))}
      </div>
    );
  }

  const isAsset = node.kind === 'asset';
  const active = selectedPath === node.path;
  const isRenaming = renamingPath === node.path;
  const isUnusedAsset = isAsset && (node.asset?.referenced_by.length ?? 0) === 0;

  if (isRenaming) {
    return (
      <form
        onSubmit={e => {
          e.preventDefault();
          onConfirmRename?.(node.path);
        }}
        style={{ paddingLeft: 14 + depth * 12 }}
        className="flex items-center gap-1 rounded-lg bg-[var(--bg-subtle)] py-1 pr-1"
      >
        {isAsset
          ? <ImageIcon className="h-3.5 w-3.5 shrink-0 opacity-60" strokeWidth={1.6} />
          : <FileText className="h-3.5 w-3.5 shrink-0 opacity-60" strokeWidth={1.6} />}
        <input
          type="text"
          value={renameDraft}
          onChange={e => onChangeRenameDraft?.(e.target.value)}
          onBlur={() => onConfirmRename?.(node.path)}
          onKeyDown={e => {
            if (e.key === 'Escape') {
              e.preventDefault();
              onCancelRename?.();
            }
          }}
          disabled={renamingBusy}
          placeholder={t('notes.renamePlaceholder')}
          className="min-w-0 flex-1 rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono-num text-xs text-[var(--ink-primary)] ring-1 ring-[var(--accent)] focus:outline-none"
          autoFocus
        />
      </form>
    );
  }

  return (
    <div
      className={cn(
        'group flex items-center gap-1 rounded-lg pr-1 transition-colors',
        active
          ? 'bg-[var(--bg-subtle)] text-[var(--ink-primary)]'
          : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
      )}
    >
      <button
        type="button"
        onClick={() => (isAsset ? onSelectAsset?.(node.path) : onSelectFile(node.path))}
        style={{ paddingLeft: 18 + depth * 12 }}
        className={cn(
          'flex min-w-0 flex-1 items-center gap-2 py-1.5 pr-1 text-left text-xs cursor-pointer',
          active && 'font-medium',
        )}
        title={isUnusedAsset ? `${node.path} (${t('notes.assetUnused')})` : node.path}
      >
        {isAsset
          ? <ImageIcon className="h-3.5 w-3.5 shrink-0 opacity-70" strokeWidth={1.6} />
          : <FileText className="h-3.5 w-3.5 shrink-0 opacity-60" strokeWidth={1.6} />}
        <span className="truncate">{node.name}</span>
        {isUnusedAsset && (
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ background: 'var(--status-warn)' }}
            title={t('notes.assetUnused')}
          />
        )}
      </button>
      {!isAsset && (
        <OpenInTabButton
          variant="icon"
          target={{ kind: 'note', path: node.path }}
          title={node.name}
          onBeforeOpen={onBeforeOpenInTab ? () => onBeforeOpenInTab(node.path) : undefined}
          className="h-6 w-6 opacity-0 transition-opacity group-hover:opacity-100"
        />
      )}
      {allowRename && !isAsset && onStartRename && (
        <button
          type="button"
          onClick={e => {
            e.stopPropagation();
            onStartRename(node.path);
          }}
          title={t('notes.renameNote')}
          aria-label={t('notes.renameNote')}
          className="rounded p-1 text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] group-hover:opacity-100 cursor-pointer"
        >
          <Pencil className="h-3 w-3" />
        </button>
      )}
      {allowRename && isAsset && onStartRenameAsset && (
        <button
          type="button"
          onClick={e => {
            e.stopPropagation();
            onStartRenameAsset(node.path);
          }}
          title={t('notes.assetRename')}
          aria-label={t('notes.assetRename')}
          className="rounded p-1 text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] group-hover:opacity-100 cursor-pointer"
        >
          <Pencil className="h-3 w-3" />
        </button>
      )}
      {allowRename && isAsset && onRequestDeleteAsset && (
        <button
          type="button"
          onClick={e => {
            e.stopPropagation();
            onRequestDeleteAsset(node.path);
          }}
          title={t('notes.assetDelete')}
          aria-label={t('notes.assetDelete')}
          className="rounded p-1 text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-surface)] hover:text-[var(--status-err)] group-hover:opacity-100 cursor-pointer"
        >
          <Trash2 className="h-3 w-3" />
        </button>
      )}
      {allowCopy && !isAsset && onCopyToCurrent && (
        <button
          type="button"
          onClick={e => {
            e.stopPropagation();
            onCopyToCurrent(node.path);
          }}
          title={t('notes.copyToCurrentShort')}
          aria-label={t('notes.copyToCurrentShort')}
          className="rounded p-1 text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-surface)] hover:text-[var(--accent)] group-hover:opacity-100 cursor-pointer"
        >
          <CopyPlus className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}
