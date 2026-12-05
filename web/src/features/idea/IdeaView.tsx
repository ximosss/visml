import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot, Check, ChevronDown, ChevronLeft, ChevronRight, FilePlus, FileText, Folder,
  GitFork, History, Kanban, List, MoreHorizontal, PanelLeftClose, PanelLeftOpen,
  Pencil, Plus, RotateCcw, Save, Search, ShieldCheck, Trash2, X,
} from 'lucide-react';
import type {
  Api, IdeaSnapshot, MaintenanceSession, NoteFile, NoteProposal,
  NoteSearchHit, NoteVerifyResult, RunGroup,
} from '../../lib/api';
import { buildThoughtBlocks, type ThoughtBlock } from '../../lib/thoughtBlocks';
import {
  boardsNotePath, buildNoteTree, defaultProjectBoards, isInternalBoardNote,
  parseBoardsNote, replaceNoteBody, resolveCardColumn, serializeBoardsNote,
  splitFrontmatter, type BoardColumn, type IdeaBoard, type NoteTreeNode, type ProjectBoardsDoc,
} from '../../lib/boards';
import { runColor, shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu';
import { Input } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { RunStatusDot } from '../../components/notebook/StatusGlyph';
import { MarkdownView } from '../../components/notebook/MarkdownView';
import { DiffView } from '../../components/notebook/DiffView';
import { ThoughtBlockPeek } from './ThoughtBlockPeek';
import { MaintenanceView } from './MaintenanceView';

interface IdeaViewProps {
  api: Api;
  projectId: string;
  snapshot: IdeaSnapshot | null;
  proposals: NoteProposal[];
  groups: RunGroup[];
  onRefresh: () => void;
  onOpenGroupInRuns: (groupId: string) => void;
  onOpenCollabTab: (session: MaintenanceSession) => void;
  onStartCollabForPath: (docPath: string, title: string) => Promise<void>;
  onVisLink: (href: string) => void;
}

function makeShortId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function IdeaView({
  api,
  projectId,
  snapshot,
  proposals,
  groups,
  onRefresh,
  onOpenGroupInRuns,
  onOpenCollabTab,
  onStartCollabForPath,
  onVisLink,
}: IdeaViewProps) {
  const { t } = useI18n();
  const [section, setSection] = useState<'blocks' | 'notes' | 'changes' | 'agents'>('blocks');
  const [blockLayout, setBlockLayout] = useState<'board' | 'list' | 'lineage'>('board');
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const [draggingCardId, setDraggingCardId] = useState<string | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);

  // Multi-board & custom columns state persisted via projects/{projectId}/.visml-boards.md
  const [boardsDoc, setBoardsDoc] = useState<ProjectBoardsDoc>(() => defaultProjectBoards());
  const boardsHashRef = useRef<string | null>(null);
  const [addingColumn, setAddingColumn] = useState(false);
  const [newColTitle, setNewColTitle] = useState('');
  const [editingColId, setEditingColId] = useState<string | null>(null);
  const [editingColDraft, setEditingColDraft] = useState('');
  const [addingBoard, setAddingBoard] = useState(false);
  const [newBoardName, setNewBoardName] = useState('');
  const [renamingBoardId, setRenamingBoardId] = useState<string | null>(null);
  const [renameBoardDraft, setRenameBoardDraft] = useState('');

  // Inline quick-create card inside any column
  const [inlineAddColId, setInlineAddColId] = useState<string | null>(null);
  const [inlineCardTitle, setInlineCardTitle] = useState('');
  const [creatingCard, setCreatingCard] = useState(false);

  // Quick New Card dialog (for top-right button / orphan run conversion)
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newRunAddress, setNewRunAddress] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);

  // Notes collapsible sidebar + tree + editor state
  const [notesSidebarOpen, setNotesSidebarOpen] = useState(true);
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());
  const dirsInitializedRef = useRef<string>('');
  const [selectedNotePath, setSelectedNotePath] = useState<string | null>(null);
  const [noteFile, setNoteFile] = useState<NoteFile | null>(null);
  const [noteBodyDraft, setNoteBodyDraft] = useState('');
  const [noteRawDraft, setNoteRawDraft] = useState('');
  const [noteMode, setNoteMode] = useState<'preview' | 'split' | 'source'>('preview');
  const [savingNote, setSavingNote] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [newNoteOpen, setNewNoteOpen] = useState(false);
  const [newNotePath, setNewNotePath] = useState(`projects/${projectId}/notes/note.md`);
  const [noteSearchQuery, setNoteSearchQuery] = useState('');
  const [noteSearchHits, setNoteSearchHits] = useState<NoteSearchHit[] | null>(null);
  const [verifyResult, setVerifyResult] = useState<NoteVerifyResult | null>(null);
  const [verifying, setVerifying] = useState(false);

  // Change history actions state
  const [changeBusy, setChangeBusy] = useState<string | null>(null);
  const [changeError, setChangeError] = useState<string | null>(null);

  const blocks = useMemo(
    () => buildThoughtBlocks(snapshot?.cards ?? [], proposals),
    [snapshot, proposals],
  );

  // Load persisted project boards definition
  useEffect(() => {
    const ctrl = new AbortController();
    boardsHashRef.current = null;
    api
      .readNote(boardsNotePath(projectId), ctrl.signal)
      .then(file => {
        if (ctrl.signal.aborted) return;
        boardsHashRef.current = file.hash;
        setBoardsDoc(parseBoardsNote(file.text));
      })
      .catch(() => {
        if (!ctrl.signal.aborted) {
          boardsHashRef.current = null;
          setBoardsDoc(defaultProjectBoards());
        }
      });
    return () => ctrl.abort();
  }, [api, projectId]);

  const persistBoards = useCallback(async (nextDoc: ProjectBoardsDoc) => {
    setBoardsDoc(nextDoc);
    try {
      const saved = await api.writeNote(
        boardsNotePath(projectId),
        serializeBoardsNote(nextDoc),
        boardsHashRef.current,
      );
      boardsHashRef.current = saved.hash;
    } catch {
      // Retry without CAS hash if note was created/updated externally
      try {
        const fresh = await api.readNote(boardsNotePath(projectId));
        const saved = await api.writeNote(boardsNotePath(projectId), serializeBoardsNote(nextDoc), fresh.hash);
        boardsHashRef.current = saved.hash;
      } catch (err) {
        setBoardError(err instanceof Error ? err.message : 'Failed to save board');
      }
    }
  }, [api, projectId]);

  const activeBoard: IdeaBoard = useMemo(
    () => boardsDoc.boards.find(b => b.id === boardsDoc.activeBoardId) ?? boardsDoc.boards[0],
    [boardsDoc],
  );
  const isPrimaryBoard = boardsDoc.boards[0]?.id === activeBoard.id;

  const updateActiveBoard = useCallback((updater: (board: IdeaBoard) => IdeaBoard) => {
    const nextDoc: ProjectBoardsDoc = {
      ...boardsDoc,
      boards: boardsDoc.boards.map(b => (b.id === activeBoard.id ? updater(b) : b)),
    };
    void persistBoards(nextDoc);
  }, [boardsDoc, activeBoard.id, persistBoards]);

  const treeEntries = useMemo(
    () => (snapshot?.files ?? []).filter(f => !isInternalBoardNote(f.path)),
    [snapshot],
  );
  const noteFiles = useMemo(() => treeEntries.filter(f => f.kind === 'file'), [treeEntries]);
  const noteTree = useMemo(() => buildNoteTree(treeEntries, projectId), [treeEntries, projectId]);

  // Collapse non-current project folders by default once per project
  useEffect(() => {
    if (dirsInitializedRef.current === projectId || noteTree.length === 0) return;
    dirsInitializedRef.current = projectId;
    const initialCollapsed = new Set<string>();
    for (const node of noteTree) {
      if (node.kind === 'directory' && !node.isCurrentProject) {
        initialCollapsed.add(node.path);
      }
    }
    setCollapsedDirs(initialCollapsed);
  }, [noteTree, projectId]);

  const activeBlock = useMemo(
    () => (selectedCardId ? blocks.find(b => b.card.id === selectedCardId) ?? null : null),
    [blocks, selectedCardId],
  );

  // Auto-select first note in current project when opening Notes tab
  useEffect(() => {
    if (section === 'notes' && !selectedNotePath && noteFiles.length > 0) {
      const ownFirst = noteFiles.find(f => f.path.startsWith(`projects/${projectId}/`));
      setSelectedNotePath((ownFirst ?? noteFiles[0]).path);
    }
  }, [section, selectedNotePath, noteFiles, projectId]);

  // Load selected note content
  useEffect(() => {
    if (section !== 'notes' || !selectedNotePath) return;
    const ctrl = new AbortController();
    setNoteError(null);
    setVerifyResult(null);
    api
      .readNote(selectedNotePath, ctrl.signal)
      .then(file => {
        setNoteFile(file);
        setNoteRawDraft(file.text);
        setNoteBodyDraft(splitFrontmatter(file.text).body);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setNoteError(err instanceof Error ? err.message : 'Failed to load note');
      });
    return () => ctrl.abort();
  }, [api, section, selectedNotePath, snapshot?.revision]);

  // Full-text note search
  useEffect(() => {
    const q = noteSearchQuery.trim();
    if (section !== 'notes' || !q) {
      setNoteSearchHits(null);
      return;
    }
    const ctrl = new AbortController();
    api
      .searchNotes(projectId, q, 50, ctrl.signal)
      .then(hits => setNoteSearchHits(hits.filter(h => !isInternalBoardNote(h.path))))
      .catch(() => { /* ignore */ });
    return () => ctrl.abort();
  }, [api, projectId, section, noteSearchQuery]);

  async function createCardInColumn(title: string, colId?: string, runAddr?: string) {
    const trimmed = title.trim();
    if (!trimmed) return;
    setCreatingCard(true);
    setCreateError(null);
    setBoardError(null);
    try {
      const created = await api.createIdea(projectId, {
        title: trimmed,
        hypothesis: '',
        runs: runAddr?.trim() ? [runAddr.trim()] : [],
      });
      const createdId = created.id ?? created.frontmatter?.id;
      const targetColId = colId ?? activeBoard.columns[0]?.id;
      if (createdId && targetColId) {
        const targetCol = activeBoard.columns.find(c => c.id === targetColId);
        if (targetCol?.statusHint && targetCol.statusHint !== created.frontmatter.status) {
          await api.setIdeaStatus(created.path, targetCol.statusHint, created.hash).catch(() => {});
        }
        updateActiveBoard(b => ({
          ...b,
          placements: { ...b.placements, [createdId]: targetColId },
        }));
      }
      onRefresh();
      if (createdId) setSelectedCardId(createdId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create card';
      setCreateError(msg);
      setBoardError(msg);
    } finally {
      setCreatingCard(false);
    }
  }

  async function handleMoveCardToColumn(cardId: string, columnId: string) {
    const block = blocks.find(b => b.card.id === cardId);
    const col = activeBoard.columns.find(c => c.id === columnId);
    if (!block || !col) return;
    updateActiveBoard(b => ({
      ...b,
      placements: { ...b.placements, [cardId]: columnId },
    }));
    if (col.statusHint && block.card.frontmatter.status !== col.statusHint) {
      try {
        await api.setIdeaStatus(block.card.path, col.statusHint, block.card.hash);
        onRefresh();
      } catch (err) {
        setBoardError(err instanceof Error ? err.message : 'Failed to update status');
      }
    }
  }

  function handleAddColumn() {
    const title = newColTitle.trim();
    if (!title) return;
    const col: BoardColumn = { id: makeShortId('col'), title };
    updateActiveBoard(b => ({ ...b, columns: [...b.columns, col] }));
    setNewColTitle('');
    setAddingColumn(false);
  }

  function handleRenameColumn(colId: string) {
    const title = editingColDraft.trim();
    if (title) {
      updateActiveBoard(b => ({
        ...b,
        columns: b.columns.map(c => (c.id === colId ? { ...c, title } : c)),
      }));
    }
    setEditingColId(null);
  }

  function handleMoveColumn(colIndex: number, dir: -1 | 1) {
    const target = colIndex + dir;
    if (target < 0 || target >= activeBoard.columns.length) return;
    updateActiveBoard(b => {
      const cols = [...b.columns];
      [cols[colIndex], cols[target]] = [cols[target], cols[colIndex]];
      return { ...b, columns: cols };
    });
  }

  function handleDeleteColumn(colId: string) {
    if (activeBoard.columns.length <= 1) return;
    updateActiveBoard(b => {
      const remaining = b.columns.filter(c => c.id !== colId);
      const fallbackId = remaining[0].id;
      const nextPlacements: Record<string, string> = {};
      for (const [cid, placedCol] of Object.entries(b.placements)) {
        nextPlacements[cid] = placedCol === colId ? fallbackId : placedCol;
      }
      return { ...b, columns: remaining, placements: nextPlacements };
    });
  }

  function handleCreateBoard() {
    const name = newBoardName.trim();
    if (!name) return;
    const newBoard: IdeaBoard = {
      id: makeShortId('board'),
      name,
      columns: [
        { id: makeShortId('col'), title: 'Ideas' },
        { id: makeShortId('col'), title: 'Working' },
        { id: makeShortId('col'), title: 'Done' },
      ],
      placements: {},
    };
    void persistBoards({
      boards: [...boardsDoc.boards, newBoard],
      activeBoardId: newBoard.id,
    });
    setNewBoardName('');
    setAddingBoard(false);
  }

  function handleRenameBoard(boardId: string) {
    const name = renameBoardDraft.trim();
    if (name) {
      void persistBoards({
        ...boardsDoc,
        boards: boardsDoc.boards.map(b => (b.id === boardId ? { ...b, name } : b)),
      });
    }
    setRenamingBoardId(null);
  }

  function handleDeleteBoard(boardId: string) {
    if (boardsDoc.boards.length <= 1) return;
    const remaining = boardsDoc.boards.filter(b => b.id !== boardId);
    void persistBoards({
      boards: remaining,
      activeBoardId: boardsDoc.activeBoardId === boardId ? remaining[0].id : boardsDoc.activeBoardId,
    });
  }

  async function handleSaveNote() {
    if (!noteFile) return;
    setSavingNote(true);
    setNoteError(null);
    try {
      const nextText = noteMode === 'source'
        ? noteRawDraft
        : replaceNoteBody(noteFile.text, noteBodyDraft);
      const updated = await api.writeNote(noteFile.path, nextText, noteFile.hash);
      setNoteFile(updated);
      setNoteRawDraft(updated.text);
      setNoteBodyDraft(splitFrontmatter(updated.text).body);
      onRefresh();
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : 'Failed to save note');
    } finally {
      setSavingNote(false);
    }
  }

  async function handleCreateNewNote(event: React.FormEvent) {
    event.preventDefault();
    const path = newNotePath.trim();
    if (!path) return;
    setSavingNote(true);
    setNoteError(null);
    try {
      const heading = path.split('/').pop()?.replace(/\.md$/, '') ?? 'Note';
      const created = await api.writeNote(path, `# ${heading}\n\n`, null);
      setNewNoteOpen(false);
      setSelectedNotePath(created.path);
      setNoteFile(created);
      setNoteRawDraft(created.text);
      setNoteBodyDraft(splitFrontmatter(created.text).body);
      onRefresh();
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : 'Failed to create note');
    } finally {
      setSavingNote(false);
    }
  }

  async function handleVerifyNote() {
    if (!noteFile) return;
    setVerifying(true);
    setNoteError(null);
    try {
      const res = await api.verifyNote(projectId, noteFile.path);
      setVerifyResult(res);
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : 'Verification failed');
    } finally {
      setVerifying(false);
    }
  }

  async function handleChangeAction(id: string, action: 'apply' | 'reject' | 'revert') {
    setChangeBusy(id);
    setChangeError(null);
    try {
      if (action === 'apply') {
        await api.applyNoteChange(id);
      } else if (action === 'reject') {
        await api.rejectNoteChange(id);
      } else {
        const rev = await api.revertNoteChange(id);
        await api.applyNoteChange(rev.id);
      }
      onRefresh();
    } catch (err) {
      setChangeError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setChangeBusy(null);
    }
  }

  const noteDirty = noteFile
    ? (noteMode === 'source'
      ? noteRawDraft !== noteFile.text
      : noteBodyDraft !== splitFrontmatter(noteFile.text).body)
    : false;

  const selectedNoteChanges = useMemo(
    () => (noteFile ? proposals.filter(p => p.path === noteFile.path) : []),
    [proposals, noteFile],
  );

  // Group cards by active board's columns
  const cardsByColumn = useMemo(() => {
    const map = new Map<string, ThoughtBlock[]>();
    for (const col of activeBoard.columns) map.set(col.id, []);
    for (const block of blocks) {
      const colId = resolveCardColumn(activeBoard, block.card, isPrimaryBoard);
      if (colId && map.has(colId)) {
        map.get(colId)!.push(block);
      }
    }
    return map;
  }, [activeBoard, blocks, isPrimaryBoard]);

  const activeBlockColId = activeBlock
    ? resolveCardColumn(activeBoard, activeBlock.card, isPrimaryBoard)
    : null;

  // Render preview content for a note cleanly (never blank if it's a card with frontmatter title)
  const previewMarkdown = useMemo(() => {
    if (!noteFile) return '';
    if (noteBodyDraft.trim()) return noteBodyDraft;
    const title = typeof noteFile.frontmatter?.title === 'string' ? noteFile.frontmatter.title : '';
    const hyp = typeof noteFile.frontmatter?.hypothesis === 'string' ? noteFile.frontmatter.hypothesis : '';
    if (title || hyp) {
      return [title ? `# ${title}` : '', hyp].filter(Boolean).join('\n\n');
    }
    return '';
  }, [noteFile, noteBodyDraft]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Quiet Sub-Header */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6">
        <div className="flex min-w-0 items-center gap-4">
          <Tabs value={section} onValueChange={v => setSection(v as 'blocks' | 'notes' | 'changes' | 'agents')}>
            <TabsList>
              <TabsTrigger value="blocks">{t('idea.tab.blocks')}</TabsTrigger>
              <TabsTrigger value="notes">{t('idea.tab.notes')} ({noteFiles.length})</TabsTrigger>
              <TabsTrigger value="changes">{t('idea.tab.changes')}</TabsTrigger>
              <TabsTrigger value="agents">{t('idea.tab.agents')}</TabsTrigger>
            </TabsList>
          </Tabs>

          {section === 'blocks' && (
            <div className="flex items-center gap-1 border-l border-[var(--border-subtle)] pl-4">
              {([
                ['board', Kanban, t('idea.layout.board')],
                ['list', List, t('idea.layout.list')],
                ['lineage', GitFork, t('idea.layout.lineage')],
              ] as const).map(([key, Icon, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setBlockLayout(key)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs transition-colors cursor-pointer',
                    blockLayout === key
                      ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                      : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  <Icon className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {section === 'blocks' && (
            <Button size="sm" onClick={() => { setNewTitle(''); setNewRunAddress(''); setCreateError(null); setCreateOpen(true); }}>
              <Plus className="h-3.5 w-3.5" strokeWidth={1.7} />
              <span>{t('idea.newCard')}</span>
            </Button>
          )}
        </div>
      </div>

      {/* SECTION 1: MULTI-BOARD KANBAN + LIST + LINEAGE */}
      {section === 'blocks' && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Multi-Board Switcher Bar (Board layout) */}
          {blockLayout === 'board' && (
            <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-6 py-2">
              {boardsDoc.boards.map(board => {
                const isActive = board.id === activeBoard.id;
                if (renamingBoardId === board.id) {
                  return (
                    <form
                      key={board.id}
                      onSubmit={e => { e.preventDefault(); handleRenameBoard(board.id); }}
                      className="flex items-center gap-1"
                    >
                      <Input
                        value={renameBoardDraft}
                        onChange={e => setRenameBoardDraft(e.target.value)}
                        onBlur={() => handleRenameBoard(board.id)}
                        className="h-7 w-32 text-xs"
                        autoFocus
                      />
                    </form>
                  );
                }
                return (
                  <div
                    key={board.id}
                    className={cn(
                      'group flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-xs transition-colors',
                      isActive
                        ? 'bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)] shadow-xs border border-[var(--border-subtle)]'
                        : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => void persistBoards({ ...boardsDoc, activeBoardId: board.id })}
                      className="cursor-pointer"
                    >
                      {board.name}
                    </button>
                    {isActive && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button type="button" className="rounded p-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer">
                            <MoreHorizontal className="h-3 w-3" />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" className="w-36">
                          <DropdownMenuItem onSelect={() => { setRenamingBoardId(board.id); setRenameBoardDraft(board.name); }}>
                            <Pencil className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                            <span>{t('common.rename')}</span>
                          </DropdownMenuItem>
                          {boardsDoc.boards.length > 1 && (
                            <>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                onSelect={() => handleDeleteBoard(board.id)}
                                className="text-[var(--status-err)] focus:text-[var(--status-err)]"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                <span>{t('common.delete')}</span>
                              </DropdownMenuItem>
                            </>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </div>
                );
              })}

              {addingBoard ? (
                <form
                  onSubmit={e => { e.preventDefault(); handleCreateBoard(); }}
                  className="flex items-center gap-1"
                >
                  <Input
                    value={newBoardName}
                    onChange={e => setNewBoardName(e.target.value)}
                    placeholder={t('idea.boardPlaceholder')}
                    className="h-7 w-36 text-xs"
                    autoFocus
                  />
                  <Button type="submit" size="sm" variant="secondary">{t('common.add')}</Button>
                  <Button type="button" size="icon-sm" variant="ghost" onClick={() => setAddingBoard(false)}>
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </form>
              ) : (
                <button
                  type="button"
                  onClick={() => setAddingBoard(true)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{t('idea.newBoard')}</span>
                </button>
              )}
            </div>
          )}

          <div className="flex-1 overflow-auto px-6 py-6">
            {boardError && (
              <div className="mx-auto mb-4 max-w-7xl rounded-xl px-4 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                {boardError}
              </div>
            )}

            {/* Open Customizable Board View (Notion-style) */}
            {blockLayout === 'board' && (
              <div className="flex items-start gap-5 pb-8">
                {activeBoard.columns.map((col, colIndex) => {
                  const items = cardsByColumn.get(col.id) ?? [];
                  return (
                    <div
                      key={col.id}
                      onDragOver={e => e.preventDefault()}
                      onDrop={() => {
                        if (draggingCardId) {
                          void handleMoveCardToColumn(draggingCardId, col.id);
                          setDraggingCardId(null);
                        }
                      }}
                      className="w-[290px] shrink-0 space-y-2.5 rounded-xl p-1"
                    >
                      {/* Editable Column Header */}
                      <div className="group flex items-center justify-between gap-1 px-1">
                        {editingColId === col.id ? (
                          <form
                            onSubmit={e => { e.preventDefault(); handleRenameColumn(col.id); }}
                            className="flex flex-1 items-center gap-1"
                          >
                            <Input
                              value={editingColDraft}
                              onChange={e => setEditingColDraft(e.target.value)}
                              onBlur={() => handleRenameColumn(col.id)}
                              className="h-7 text-xs"
                              autoFocus
                            />
                          </form>
                        ) : (
                          <button
                            type="button"
                            onClick={() => { setEditingColId(col.id); setEditingColDraft(col.title); }}
                            className="flex min-w-0 items-center gap-2 rounded-md px-1.5 py-0.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                            title={t('idea.renameColumn')}
                          >
                            <span className="truncate text-sm font-medium text-[var(--ink-primary)]">{col.title}</span>
                            <span className="font-mono-num text-xs text-[var(--ink-muted)]">{items.length}</span>
                          </button>
                        )}

                        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                          <button
                            type="button"
                            disabled={colIndex === 0}
                            onClick={() => handleMoveColumn(colIndex, -1)}
                            className="inline-flex h-6 w-6 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30 cursor-pointer"
                          >
                            <ChevronLeft className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={colIndex === activeBoard.columns.length - 1}
                            onClick={() => handleMoveColumn(colIndex, 1)}
                            className="inline-flex h-6 w-6 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30 cursor-pointer"
                          >
                            <ChevronRight className="h-3.5 w-3.5" />
                          </button>
                          {activeBoard.columns.length > 1 && (
                            <button
                              type="button"
                              onClick={() => handleDeleteColumn(col.id)}
                              className="inline-flex h-6 w-6 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-err)] cursor-pointer"
                              title={t('idea.deleteColumn')}
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Cards */}
                      <div className="min-h-[60px] space-y-2">
                        {items.map(block => (
                          <NotionThoughtCard
                            key={block.card.id}
                            block={block}
                            onDragStart={() => setDraggingCardId(block.card.id)}
                            onClick={() => setSelectedCardId(block.card.id)}
                          />
                        ))}

                        {/* Inline "+ New" card creator (like Notion's "+ New page") */}
                        {inlineAddColId === col.id ? (
                          <form
                            onSubmit={e => {
                              e.preventDefault();
                              const title = inlineCardTitle;
                              setInlineCardTitle('');
                              setInlineAddColId(null);
                              void createCardInColumn(title, col.id);
                            }}
                            className="space-y-1.5 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-2.5"
                          >
                            <Input
                              value={inlineCardTitle}
                              onChange={e => setInlineCardTitle(e.target.value)}
                              placeholder={t('idea.newCardPlaceholder')}
                              className="h-8 text-sm"
                              autoFocus
                              onKeyDown={e => {
                                if (e.key === 'Escape') {
                                  setInlineAddColId(null);
                                  setInlineCardTitle('');
                                }
                              }}
                            />
                            <div className="flex justify-end gap-1">
                              <Button type="button" size="sm" variant="ghost" onClick={() => { setInlineAddColId(null); setInlineCardTitle(''); }}>
                                {t('common.cancel')}
                              </Button>
                              <Button type="submit" size="sm" disabled={creatingCard || !inlineCardTitle.trim()}>
                                {t('common.add')}
                              </Button>
                            </div>
                          </form>
                        ) : (
                          <button
                            type="button"
                            onClick={() => { setInlineAddColId(col.id); setInlineCardTitle(''); }}
                            className="flex w-full items-center gap-1.5 rounded-xl px-3 py-2 text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                          >
                            <Plus className="h-3.5 w-3.5" />
                            <span>{t('idea.addCardInCol')}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}

                {/* + Add Column Slot */}
                <div className="w-[240px] shrink-0 pt-1">
                  {addingColumn ? (
                    <form
                      onSubmit={e => { e.preventDefault(); handleAddColumn(); }}
                      className="space-y-2 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-3"
                    >
                      <Input
                        value={newColTitle}
                        onChange={e => setNewColTitle(e.target.value)}
                        placeholder={t('idea.columnPlaceholder')}
                        className="h-8 text-sm"
                        autoFocus
                      />
                      <div className="flex justify-end gap-1.5">
                        <Button type="button" size="sm" variant="ghost" onClick={() => { setAddingColumn(false); setNewColTitle(''); }}>
                          {t('common.cancel')}
                        </Button>
                        <Button type="submit" size="sm" disabled={!newColTitle.trim()}>{t('common.add')}</Button>
                      </div>
                    </form>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setAddingColumn(true)}
                      className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-[var(--border-default)] px-3 py-2.5 text-xs text-[var(--ink-muted)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{t('idea.addColumn')}</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Clean List View */}
            {blockLayout === 'list' && (
              <div className="mx-auto max-w-4xl space-y-6">
                {activeBoard.columns.map(col => {
                  const items = cardsByColumn.get(col.id) ?? [];
                  if (items.length === 0) return null;
                  return (
                    <div key={col.id} className="space-y-2">
                      <div className="flex items-center gap-2 px-1">
                        <span className="text-xs font-medium text-[var(--ink-secondary)]">{col.title}</span>
                        <span className="font-mono-num text-xs text-[var(--ink-muted)]">{items.length}</span>
                      </div>
                      <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]" style={{ boxShadow: 'var(--shadow-card)' }}>
                        {items.map(block => (
                          <button
                            key={block.card.id}
                            type="button"
                            onClick={() => setSelectedCardId(block.card.id)}
                            className="flex w-full items-center justify-between gap-4 px-4 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]/65 cursor-pointer"
                          >
                            <span className="truncate text-sm font-medium text-[var(--ink-primary)]">
                              {block.card.frontmatter.title}
                            </span>
                            {block.card.runs.length > 0 && (
                              <div className="flex shrink-0 items-center -space-x-1">
                                {block.card.runs.slice(0, 4).map((r, i) => (
                                  <span
                                    key={r.address}
                                    className="h-2.5 w-2.5 rounded-full ring-2 ring-[var(--bg-surface)]"
                                    style={{ background: runColor(r.id, i) }}
                                  />
                                ))}
                              </div>
                            )}
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })}
                {blocks.length === 0 && (
                  <EmptyBlocks onCreate={() => setCreateOpen(true)} />
                )}
              </div>
            )}

            {/* Lineage View */}
            {blockLayout === 'lineage' && (
              <div className="mx-auto max-w-4xl space-y-8">
                <section className="space-y-3">
                  <h2 className="text-xs font-medium text-[var(--ink-muted)]">{t('idea.lineageHeading')}</h2>
                  {blocks.length === 0 ? (
                    <EmptyBlocks onCreate={() => setCreateOpen(true)} />
                  ) : (
                    <div className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5" style={{ boxShadow: 'var(--shadow-card)' }}>
                      {blocks
                        .filter(b => !b.card.frontmatter.parent || !blocks.some(p => p.card.id === b.card.frontmatter.parent))
                        .map(root => (
                          <LineageBranch
                            key={root.card.id}
                            block={root}
                            allBlocks={blocks}
                            depth={0}
                            onSelect={id => setSelectedCardId(id)}
                            onVisLink={onVisLink}
                          />
                        ))}
                    </div>
                  )}
                </section>

                <section className="space-y-3">
                  <h2 className="text-xs font-medium text-[var(--ink-muted)]">
                    {t('idea.orphanRuns', { n: snapshot?.lineage.orphan_runs.length ?? 0 })}
                  </h2>
                  {(snapshot?.lineage.orphan_runs.length ?? 0) === 0 ? (
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-6 text-center text-xs text-[var(--ink-muted)]">
                      {t('idea.noOrphanRuns')}
                    </div>
                  ) : (
                    <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]" style={{ boxShadow: 'var(--shadow-card)' }}>
                      {(snapshot?.lineage.orphan_runs ?? []).map((run, idx) => (
                        <div key={run.id} className="flex items-center justify-between gap-4 px-4 py-3">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: runColor(run.id, idx) }} />
                            <span className="truncate text-sm font-medium">{shortRunLabel(run.name, run.id)}</span>
                            <RunStatusDot status={run.status} />
                            <span className="font-mono-num text-xs text-[var(--ink-muted)]">step {run.last_step ?? 0}</span>
                          </div>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setNewTitle(run.name || run.id);
                              setNewRunAddress(`vis://${projectId}/run/${encodeURIComponent(run.id)}`);
                              setCreateOpen(true);
                            }}
                          >
                            {t('idea.convertToCard')}
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}
          </div>
        </div>
      )}

      {/* SECTION 2: COLLAPSIBLE NOTES TREE (Current project FIRST) + MARKDOWN EDITOR */}
      {section === 'notes' && (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {notesSidebarOpen && (
            <aside className="flex w-64 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
              <div className="space-y-2 border-b border-[var(--border-subtle)] p-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-[var(--ink-muted)]">{t('notes.sidebarTitle')}</span>
                  <div className="flex items-center gap-0.5">
                    <Button size="icon-sm" variant="ghost" onClick={() => setNewNoteOpen(true)} title={t('notes.newNote')}>
                      <FilePlus className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon-sm" variant="ghost" onClick={() => setNotesSidebarOpen(false)} title={t('notes.collapseSidebar')}>
                      <PanelLeftClose className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] px-2 py-1 text-xs">
                  <Search className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                  <input
                    type="text"
                    value={noteSearchQuery}
                    onChange={e => setNoteSearchQuery(e.target.value)}
                    placeholder={t('notes.searchPlaceholder')}
                    className="w-full bg-transparent text-xs focus:outline-none"
                  />
                  {noteSearchQuery && (
                    <button type="button" onClick={() => setNoteSearchQuery('')} className="cursor-pointer">
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-2">
                {noteSearchHits ? (
                  noteSearchHits.length === 0 ? (
                    <p className="px-2 py-4 text-xs text-[var(--ink-muted)]">{t('notes.noMatches')}</p>
                  ) : (
                    <div className="space-y-1.5">
                      {noteSearchHits.map(hit => (
                        <button
                          key={hit.path}
                          type="button"
                          onClick={() => setSelectedNotePath(hit.path)}
                          className="w-full rounded-lg border border-[var(--border-subtle)] p-2 text-left text-xs hover:bg-[var(--bg-hover)] cursor-pointer"
                        >
                          <div className="truncate font-mono-num font-medium">{hit.path}</div>
                          {hit.matching_lines[0] && (
                            <div className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
                              L{hit.matching_lines[0].line}: {hit.matching_lines[0].text}
                            </div>
                          )}
                        </button>
                      ))}
                    </div>
                  )
                ) : noteTree.length === 0 ? (
                  <p className="px-2 py-4 text-xs text-[var(--ink-muted)]">{t('notes.emptyTree')}</p>
                ) : (
                  <div className="space-y-0.5">
                    {noteTree.map(node => (
                      <NoteTreeBranch
                        key={node.path}
                        node={node}
                        depth={0}
                        selectedPath={selectedNotePath}
                        collapsedDirs={collapsedDirs}
                        onToggleDir={dirPath => {
                          setCollapsedDirs(prev => {
                            const next = new Set(prev);
                            if (next.has(dirPath)) next.delete(dirPath);
                            else next.add(dirPath);
                            return next;
                          });
                        }}
                        onSelectFile={setSelectedNotePath}
                      />
                    ))}
                  </div>
                )}
              </div>
            </aside>
          )}

          <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4">
              <div className="flex min-w-0 items-center gap-2">
                {!notesSidebarOpen && (
                  <Button size="icon-sm" variant="ghost" onClick={() => setNotesSidebarOpen(true)} title={t('notes.expandSidebar')}>
                    <PanelLeftOpen className="h-4 w-4" />
                  </Button>
                )}
                <span className="truncate font-mono-num text-xs text-[var(--ink-secondary)]">
                  {noteFile?.path ?? t('notes.sidebarTitle')}
                </span>
              </div>

              {noteFile && (
                <div className="flex shrink-0 items-center gap-1.5">
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button size="sm" variant="ghost">
                        <History className="h-3.5 w-3.5" />
                        <span>{t('block.history')}</span>
                        {selectedNoteChanges.length > 0 && (
                          <span className="font-mono-num text-xs text-[var(--ink-muted)]">({selectedNoteChanges.length})</span>
                        )}
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-96 max-h-96 overflow-y-auto space-y-2.5 text-xs">
                      <div className="font-medium text-[var(--ink-secondary)]">{t('block.recentChanges')}</div>
                      {selectedNoteChanges.length === 0 ? (
                        <p className="py-3 text-center text-[var(--ink-muted)]">{t('block.noChanges')}</p>
                      ) : (
                        selectedNoteChanges.map(p => (
                          <div key={p.id} className="overflow-hidden rounded-xl border border-[var(--border-subtle)]">
                            <div className="flex items-center justify-between gap-2 bg-[var(--bg-subtle)] px-3 py-2">
                              <Badge variant={p.status === 'applied' ? 'ok' : p.status === 'proposed' ? 'warn' : 'neutral'}>
                                {p.status === 'applied' ? t('changes.status.applied') : p.status === 'proposed' ? t('changes.status.proposed') : t('changes.status.rejected')}
                              </Badge>
                              <div className="flex items-center gap-1">
                                {p.status === 'proposed' && (
                                  <Button size="sm" disabled={changeBusy === p.id} onClick={() => void handleChangeAction(p.id, 'apply')}>
                                    <Check className="h-3 w-3" />{t('block.applyChange')}
                                  </Button>
                                )}
                                {p.status === 'applied' && (
                                  <Button size="sm" variant="outline" disabled={changeBusy === p.id} onClick={() => void handleChangeAction(p.id, 'revert')}>
                                    <RotateCcw className="h-3 w-3" />{t('block.undoChange')}
                                  </Button>
                                )}
                              </div>
                            </div>
                            <DiffView diff={p.diff} />
                          </div>
                        ))
                      )}
                    </PopoverContent>
                  </Popover>

                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void onStartCollabForPath(noteFile.path, noteFile.path.split('/').pop() ?? noteFile.path)}
                  >
                    <Bot className="h-3.5 w-3.5" />
                    <span className="hidden md:inline">{t('notes.openWithAgent')}</span>
                  </Button>

                  <Button size="sm" variant="outline" disabled={verifying} onClick={() => void handleVerifyNote()}>
                    <ShieldCheck className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">{verifying ? t('notes.verifying') : t('notes.verifyNumbers')}</span>
                  </Button>

                  {noteDirty && (
                    <Button size="sm" disabled={savingNote} onClick={() => void handleSaveNote()}>
                      <Save className="h-3.5 w-3.5" />{savingNote ? t('common.saving') : t('notes.saveChanges')}
                    </Button>
                  )}

                  <Tabs value={noteMode} onValueChange={v => setNoteMode(v as 'preview' | 'split' | 'source')}>
                    <TabsList>
                      <TabsTrigger value="preview">{t('notes.mode.preview')}</TabsTrigger>
                      <TabsTrigger value="split">{t('notes.mode.split')}</TabsTrigger>
                      <TabsTrigger value="source">{t('notes.mode.source')}</TabsTrigger>
                    </TabsList>
                  </Tabs>
                </div>
              )}
            </div>

            {noteError && (
              <div className="px-6 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                {noteError}
              </div>
            )}

            {verifyResult && (
              <div className="space-y-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-6 py-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium">{t('notes.verifySummary', { n: verifyResult.results.length })}</span>
                  <button type="button" onClick={() => setVerifyResult(null)} className="cursor-pointer"><X className="h-3.5 w-3.5" /></button>
                </div>
                {verifyResult.results.length === 0 ? (
                  <div className="text-[var(--ink-muted)]">{t('notes.verifyNone')}</div>
                ) : (
                  <div className="space-y-1">
                    {verifyResult.results.map((r, i) => (
                      <div key={i} className="flex flex-wrap items-center justify-between gap-2 font-mono-num">
                        <span className="truncate">{r.address}</span>
                        <div className="flex items-center gap-2">
                          <Badge variant={r.status === 'match' ? 'ok' : r.status === 'mismatch' ? 'err' : 'warn'}>{r.status}</Badge>
                          <span>expected={String(r.expected)} actual={String(r.actual)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {noteFile ? (
              <div className={cn('grid min-h-0 flex-1 overflow-hidden', noteMode === 'split' ? 'grid-cols-2 divide-x divide-[var(--border-subtle)]' : 'grid-cols-1')}>
                {noteMode !== 'source' && (
                  <div className="overflow-y-auto bg-[var(--bg-surface)] px-10 py-8">
                    {previewMarkdown ? (
                      <MarkdownView content={previewMarkdown} className="mx-auto max-w-[68ch]" onVisLink={onVisLink} />
                    ) : (
                      <p className="mx-auto max-w-[68ch] text-sm text-[var(--ink-muted)]">{t('block.emptyBody')}</p>
                    )}
                  </div>
                )}
                {noteMode !== 'preview' && (
                  <textarea
                    value={noteMode === 'source' ? noteRawDraft : noteBodyDraft}
                    onChange={e => {
                      if (noteMode === 'source') setNoteRawDraft(e.target.value);
                      else setNoteBodyDraft(e.target.value);
                    }}
                    className="h-full w-full resize-none bg-[var(--code-bg)] p-6 font-mono-num text-sm leading-relaxed text-[var(--ink-primary)] focus:outline-none"
                  />
                )}
              </div>
            ) : (
              <div className="flex flex-1 items-center justify-center text-sm text-[var(--ink-muted)]">
                {t('notes.selectHint')}
              </div>
            )}
          </section>
        </div>
      )}

      {/* SECTION 3: CHANGE HISTORY ARCHIVE (Apply / Revert) */}
      {section === 'changes' && (
        <div className="flex-1 overflow-y-auto px-6 py-8">
          <div className="mx-auto max-w-3xl space-y-5">
            <div className="space-y-1">
              <h2 className="text-base font-semibold">{t('changes.title')}</h2>
              <p className="text-xs text-[var(--ink-muted)]">{t('changes.desc')}</p>
            </div>

            {changeError && (
              <div className="rounded-xl px-4 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                {changeError}
              </div>
            )}

            {proposals.length === 0 ? (
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-12 text-center text-sm text-[var(--ink-muted)]">
                {t('changes.empty')}
              </div>
            ) : (
              proposals.map(proposal => (
                <div
                  key={proposal.id}
                  className="overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                  style={{ boxShadow: 'var(--shadow-card)' }}
                >
                  <div className="flex items-center justify-between gap-4 border-b border-[var(--border-subtle)] px-5 py-3.5">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-mono-num text-sm font-medium">{proposal.path}</span>
                        <Badge variant={proposal.status === 'proposed' ? 'warn' : proposal.status === 'applied' ? 'ok' : 'neutral'}>
                          {proposal.status === 'proposed'
                            ? t('changes.status.proposed')
                            : proposal.status === 'applied'
                            ? t('changes.status.applied')
                            : t('changes.status.rejected')}
                        </Badge>
                      </div>
                      <div className="font-mono-num text-xs text-[var(--ink-muted)]">
                        {proposal.source} · {proposal.operation}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {proposal.status === 'proposed' && (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={changeBusy === proposal.id}
                            onClick={() => void handleChangeAction(proposal.id, 'reject')}
                          >
                            <X className="h-3.5 w-3.5" />{t('changes.dismiss')}
                          </Button>
                          <Button
                            size="sm"
                            disabled={changeBusy === proposal.id}
                            onClick={() => void handleChangeAction(proposal.id, 'apply')}
                          >
                            <Check className="h-3.5 w-3.5" />{t('changes.apply')}
                          </Button>
                        </>
                      )}
                      {proposal.status === 'applied' && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={changeBusy === proposal.id}
                          onClick={() => void handleChangeAction(proposal.id, 'revert')}
                        >
                          <RotateCcw className="h-3.5 w-3.5" />{t('changes.revert')}
                        </Button>
                      )}
                    </div>
                  </div>
                  <DiffView diff={proposal.diff} />
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* SECTION 4: UNIFIED AGENT SESSIONS HUB */}
      {section === 'agents' && (
        <MaintenanceView
          api={api}
          projectId={projectId}
          cards={snapshot?.cards ?? []}
          proposals={proposals}
          onOpenInTab={onOpenCollabTab}
          onChanged={onRefresh}
          onVisLink={onVisLink}
        />
      )}

      {/* Notion-style Center Peek for Thought Block */}
      <ThoughtBlockPeek
        api={api}
        projectId={projectId}
        block={activeBlock}
        allBlocks={blocks}
        groups={groups}
        proposals={proposals}
        columns={activeBoard.columns}
        currentColumnId={activeBlockColId}
        onMoveColumn={(cid, colId) => void handleMoveCardToColumn(cid, colId)}
        onClose={() => setSelectedCardId(null)}
        onSelectBlock={id => setSelectedCardId(id)}
        onChanged={onRefresh}
        onOpenGroupInRuns={onOpenGroupInRuns}
        onCollaborate={(ideaPath, title) => void onStartCollabForPath(ideaPath, title)}
        onVisLink={onVisLink}
      />

      {/* Minimal Create Thought Block Dialog (just a title!) */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t('idea.newCardTitle')}</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={e => {
              e.preventDefault();
              void createCardInColumn(newTitle, activeBoard.columns[0]?.id, newRunAddress).then(() => {
                setCreateOpen(false);
                setNewTitle('');
                setNewRunAddress('');
              });
            }}
            className="space-y-4 p-6"
          >
            <Input
              value={newTitle}
              onChange={e => setNewTitle(e.target.value)}
              placeholder={t('idea.newCardPlaceholder')}
              required
              autoFocus
            />
            {newRunAddress && (
              <div className="rounded-lg bg-[var(--bg-subtle)] px-3 py-1.5 font-mono-num text-xs text-[var(--ink-secondary)]">
                {newRunAddress}
              </div>
            )}
            {createError && <p className="text-xs" style={{ color: 'var(--status-err)' }}>{createError}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setCreateOpen(false)}>{t('common.cancel')}</Button>
              <Button type="submit" disabled={creatingCard || !newTitle.trim()}>
                {creatingCard ? t('common.creating') : t('common.create')}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* New Markdown Note Dialog */}
      <Dialog open={newNoteOpen} onOpenChange={setNewNoteOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t('notes.newNoteTitle')}</DialogTitle>
            <DialogDescription>{t('notes.newNoteDesc')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateNewNote} className="space-y-4 p-6 text-xs">
            <div className="space-y-1.5">
              <label className="font-medium text-[var(--ink-secondary)]">{t('notes.notePath')}</label>
              <Input value={newNotePath} onChange={e => setNewNotePath(e.target.value)} className="font-mono-num text-xs" required />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setNewNoteOpen(false)}>{t('common.cancel')}</Button>
              <Button type="submit" disabled={savingNote || !newNotePath.trim()}>{t('common.create')}</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Minimalist Notion-style Board Card */
function NotionThoughtCard({
  block,
  onClick,
  onDragStart,
}: {
  block: ThoughtBlock;
  onClick: () => void;
  onDragStart: () => void;
}) {
  const { card } = block;
  const fm = card.frontmatter;
  const hasFooter = card.runs.length > 0 || block.childIds.length > 0 || card.cross_project;

  return (
    <button
      type="button"
      draggable
      onDragStart={onDragStart}
      onClick={onClick}
      className="group flex w-full flex-col gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-3 text-left transition-all hover:border-[var(--border-default)] cursor-pointer"
      style={{ boxShadow: 'var(--shadow-card)' }}
    >
      <div className="text-sm font-medium leading-snug text-[var(--ink-primary)]">{fm.title}</div>
      {fm.hypothesis && (
        <p className="line-clamp-2 text-xs leading-relaxed text-[var(--ink-secondary)]">{fm.hypothesis}</p>
      )}
      {hasFooter && (
        <div className="flex items-center gap-2 pt-1">
          {card.runs.length > 0 && (
            <div className="flex items-center -space-x-1">
              {card.runs.slice(0, 4).map((r, i) => (
                <span
                  key={r.address}
                  className="h-2 w-2 rounded-full ring-2 ring-[var(--bg-surface)]"
                  style={{ background: runColor(r.id, i) }}
                />
              ))}
            </div>
          )}
          {card.cross_project && (
            <span className="text-xs text-[var(--ink-muted)]">{card.source_project}</span>
          )}
        </div>
      )}
    </button>
  );
}

function NoteTreeBranch({
  node,
  depth,
  selectedPath,
  collapsedDirs,
  onToggleDir,
  onSelectFile,
}: {
  node: NoteTreeNode;
  depth: number;
  selectedPath: string | null;
  collapsedDirs: Set<string>;
  onToggleDir: (path: string) => void;
  onSelectFile: (path: string) => void;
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
          {node.isCurrentProject && (
            <Badge variant="accent" className="ml-auto shrink-0">{t('notes.currentProjectBadge')}</Badge>
          )}
        </button>
        {!collapsed && node.children.map(child => (
          <NoteTreeBranch
            key={child.path}
            node={child}
            depth={depth + 1}
            selectedPath={selectedPath}
            collapsedDirs={collapsedDirs}
            onToggleDir={onToggleDir}
            onSelectFile={onSelectFile}
          />
        ))}
      </div>
    );
  }

  const active = selectedPath === node.path;
  return (
    <button
      type="button"
      onClick={() => onSelectFile(node.path)}
      style={{ paddingLeft: 18 + depth * 12 }}
      className={cn(
        'flex w-full items-center gap-2 rounded-lg py-1.5 pr-2 text-left text-xs transition-colors cursor-pointer',
        active
          ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
          : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
      )}
      title={node.path}
    >
      <FileText className="h-3.5 w-3.5 shrink-0 opacity-60" strokeWidth={1.6} />
      <span className="truncate">{node.name}</span>
    </button>
  );
}

function LineageBranch({
  block,
  allBlocks,
  depth,
  onSelect,
  onVisLink,
}: {
  block: ThoughtBlock;
  allBlocks: ThoughtBlock[];
  depth: number;
  onSelect: (id: string) => void;
  onVisLink: (href: string) => void;
}) {
  const children = allBlocks.filter(b => block.childIds.includes(b.card.id));
  const groupRefs = block.card.references.filter(r => r.kind === 'group');
  return (
    <div style={{ paddingLeft: depth > 0 ? 22 : 0 }}>
      <button
        type="button"
        onClick={() => onSelect(block.card.id)}
        className="flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
      >
        <span className="truncate text-sm font-medium">{block.card.frontmatter.title}</span>
      </button>

      {(groupRefs.length > 0 || block.card.runs.length > 0) && (
        <div className="mb-1.5 ml-6 flex flex-wrap gap-1.5 border-l border-[var(--border-subtle)] py-1 pl-3">
          {groupRefs.map(ref => (
            <button
              key={ref.address}
              type="button"
              onClick={() => onVisLink(ref.address)}
              className="rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 font-mono-num text-xs text-[var(--ink-secondary)] hover:text-[var(--accent)] cursor-pointer"
            >
              {ref.id || ref.address}
            </button>
          ))}
          {block.card.runs.map((r, i) => (
            <button
              key={r.address}
              type="button"
              onClick={() => onVisLink(r.address)}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-0.5 font-mono-num text-xs text-[var(--ink-secondary)] hover:border-[var(--accent)] cursor-pointer"
            >
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: runColor(r.id, i) }} />
              <span>{shortRunLabel(r.name, r.id)}</span>
            </button>
          ))}
        </div>
      )}

      {children.length > 0 && (
        <div className="ml-4 border-l border-[var(--border-default)] pl-1">
          {children.map(child => (
            <LineageBranch key={child.card.id} block={child} allBlocks={allBlocks} depth={depth + 1} onSelect={onSelect} onVisLink={onVisLink} />
          ))}
        </div>
      )}
    </div>
  );
}

function EmptyBlocks({ onCreate }: { onCreate: () => void }) {
  const { t } = useI18n();
  return (
    <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-8 py-14 text-center" style={{ boxShadow: 'var(--shadow-card)' }}>
      <p className="text-base font-medium">{t('idea.emptyBoardTitle')}</p>
      <p className="mx-auto max-w-md text-sm text-[var(--ink-secondary)]">{t('idea.emptyBoardDesc')}</p>
      <div className="pt-1">
        <Button variant="outline" size="sm" onClick={onCreate}>{t('idea.createFirstCard')}</Button>
      </div>
    </div>
  );
}
