import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check, ChevronDown, ChevronLeft, ChevronRight, Columns2, Copy, CopyPlus,
  Download, Eye, FilePlus, FileText, Folder, FolderPlus, GitFork, Globe,
  Image as ImageIcon, Kanban, Link2, List, PanelLeftClose, PanelLeftOpen,
  Pencil, Plus, Save, Search, Trash2, X,
} from 'lucide-react';
import type {
  Api, IdeaSnapshot, NoteAssetItem, NoteFile, NoteListItem,
  NoteSearchHit, Project, RunGroup,
} from '../../lib/api';
import { buildThoughtBlocks, type ThoughtBlock } from '../../lib/thoughtBlocks';
import {
  boardsNotePath, buildGlobalNoteGroups, buildRenamedAssetPath, buildRenamedNotePath,
  cardKey, defaultProjectBoards, extractNoteProject, formatAssetMarkdownLink, isInternalBoardNote,
  parseBoardsNote, prepareCopiedNoteContent, relativeAssetMarkdownPath,
  resolveCardColumn, serializeBoardsNote, suggestCopyTargetPath,
  type BoardColumn, type GlobalNoteProjectGroup, type IdeaBoard, type NoteTreeNode,
  type ProjectBoardsDoc,
} from '../../lib/boards';
import { runColor, shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { RunStatusDot } from '../../components/notebook/StatusGlyph';
import {
  MarkdownSplitReader, type MarkdownReaderMode,
} from '../../components/notebook/MarkdownSplitReader';
import { NoteAssetViewer } from '../../components/notebook/NoteAssetViewer';
import { matchIdeaCard, type IdeaCardJumpIntent } from '../../lib/liveRoute';
import { ThoughtBlockPeek } from './ThoughtBlockPeek';

interface IdeaViewProps {
  api: Api;
  projectId: string;
  projects?: Project[];
  initialNotePath?: string | null;
  onConsumedInitialNote?: () => void;
  initialCardIntent?: IdeaCardJumpIntent | null;
  onConsumedInitialCard?: (seq: number) => void;
  onMissingInitialCard?: (intent: IdeaCardJumpIntent) => void;
  snapshot: IdeaSnapshot | null;
  groups: RunGroup[];
  runColorMap?: Map<string, string>;
  onRefresh: () => void;
  onOpenGroupInRuns: (groupId: string) => void;
  onVisLink: (href: string) => void;
}

function makeShortId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function formatSearchHitLine(item: number | { line: number; text: string } | undefined): string | null {
  if (item === undefined) return null;
  if (typeof item === 'number') return `L${item}`;
  return `L${item.line}: ${item.text}`;
}

export function IdeaView({
  api,
  projectId,
  projects = [],
  initialNotePath,
  onConsumedInitialNote,
  initialCardIntent,
  onConsumedInitialCard,
  onMissingInitialCard,
  snapshot,
  groups,
  runColorMap,
  onRefresh,
  onOpenGroupInRuns,
  onVisLink,
}: IdeaViewProps) {
  const { t } = useI18n();
  const [section, setSection] = useState<'blocks' | 'notes'>('blocks');
  const [blockLayout, setBlockLayout] = useState<'board' | 'list' | 'lineage'>('board');
  const [selectedCardKey, setSelectedCardKey] = useState<string | null>(null);
  const [draggingCardKey, setDraggingCardKey] = useState<string | null>(null);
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

  // Notes sidebar, global navigation, VS Code preview/split/source reader & copy-to-project state
  const DEFAULT_NOTES_SIDEBAR_WIDTH = 288;
  const MIN_NOTES_SIDEBAR_WIDTH = 180;
  const MAX_NOTES_SIDEBAR_WIDTH = 520;
  const NOTES_SIDEBAR_WIDTH_KEY = 'visml:notes-sidebar-width';
  const [notesSidebarOpen, setNotesSidebarOpen] = useState(true);
  const [notesSidebarWidth, setNotesSidebarWidth] = useState<number>(() => {
    try {
      const raw = window.localStorage.getItem(NOTES_SIDEBAR_WIDTH_KEY);
      const parsed = raw ? Number(raw) : NaN;
      if (Number.isFinite(parsed)) {
        return Math.min(MAX_NOTES_SIDEBAR_WIDTH, Math.max(MIN_NOTES_SIDEBAR_WIDTH, Math.round(parsed)));
      }
    } catch {
      // ignore storage errors
    }
    return DEFAULT_NOTES_SIDEBAR_WIDTH;
  });
  const [draggingNotesSidebar, setDraggingNotesSidebar] = useState(false);
  const notesSidebarDragRef = useRef<{ startX: number; startW: number } | null>(null);
  const notesSidebarWidthRef = useRef(notesSidebarWidth);
  notesSidebarWidthRef.current = notesSidebarWidth;

  useEffect(() => {
    if (!draggingNotesSidebar) return;
    const onMove = (event: MouseEvent) => {
      const drag = notesSidebarDragRef.current;
      if (!drag) return;
      const maxWidth = Math.min(MAX_NOTES_SIDEBAR_WIDTH, Math.max(MIN_NOTES_SIDEBAR_WIDTH, Math.floor(window.innerWidth * 0.55)));
      const next = Math.min(maxWidth, Math.max(MIN_NOTES_SIDEBAR_WIDTH, Math.round(drag.startW + (event.clientX - drag.startX))));
      setNotesSidebarWidth(next);
    };
    const onUp = () => {
      notesSidebarDragRef.current = null;
      setDraggingNotesSidebar(false);
      try {
        window.localStorage.setItem(NOTES_SIDEBAR_WIDTH_KEY, String(notesSidebarWidthRef.current));
      } catch {
        // ignore storage errors
      }
    };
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
  }, [draggingNotesSidebar]);
  const [notesScope, setNotesScope] = useState<'current' | 'global'>('current');
  const [allSystemNotes, setAllSystemNotes] = useState<NoteListItem[]>([]);
  const [allSystemAssets, setAllSystemAssets] = useState<NoteAssetItem[]>([]);
  const [globalNotesRev, setGlobalNotesRev] = useState(0);
  const [noteAssetsRev, setNoteAssetsRev] = useState(0);
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() => new Set());
  const [selectedNotePath, setSelectedNotePath] = useState<string | null>(null);
  const [selectedAssetPath, setSelectedAssetPath] = useState<string | null>(null);
  const [noteFile, setNoteFile] = useState<NoteFile | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [noteReaderMode, setNoteReaderMode] = useState<MarkdownReaderMode>('preview');
  const [copiedMarkdown, setCopiedMarkdown] = useState(false);
  const [copiedAssetMarkdown, setCopiedAssetMarkdown] = useState(false);
  const [confirmDeleteAssetPath, setConfirmDeleteAssetPath] = useState<string | null>(null);
  const [deletingAsset, setDeletingAsset] = useState(false);
  const [savingNote, setSavingNote] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [noteToast, setNoteToast] = useState<string | null>(null);

  // Inline note/asset rename (sidebar tree & header)
  const [renamingNotePath, setRenamingNotePath] = useState<string | null>(null);
  const [renamingKind, setRenamingKind] = useState<'note' | 'asset'>('note');
  const [renamingInHeader, setRenamingInHeader] = useState(false);
  const [renameNoteDraft, setRenameNoteDraft] = useState('');
  const [renamingBusy, setRenamingBusy] = useState(false);

  const [newNoteOpen, setNewNoteOpen] = useState(false);
  const [newNotePath, setNewNotePath] = useState(`projects/${projectId}/notes/note.md`);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [noteSearchQuery, setNoteSearchQuery] = useState('');
  const [noteSearchHits, setNoteSearchHits] = useState<NoteSearchHit[] | null>(null);

  // Copy note from another project to current project dialog
  const [copySourcePath, setCopySourcePath] = useState<string | null>(null);
  const [copyTargetPath, setCopyTargetPath] = useState('');
  const [copyOpenAfter, setCopyOpenAfter] = useState(true);
  const [copyBusy, setCopyBusy] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const blocks = useMemo(
    () => buildThoughtBlocks(snapshot?.cards ?? []),
    [snapshot],
  );

  const [hasBoardsNote, setHasBoardsNote] = useState<boolean | null>(null);
  const boardsHydratedProjectRef = useRef<string | null>(null);

  // Keep newNotePath and open modal state synced when switching projects
  useEffect(() => {
    boardsHydratedProjectRef.current = null;
    boardsHashRef.current = null;
    setHasBoardsNote(null);
    setNewNotePath(`projects/${projectId}/notes/note.md`);
    setSelectedCardKey(null);
    setSelectedNotePath(null);
    setSelectedAssetPath(null);
    setConfirmDeleteAssetPath(null);
    setRenamingNotePath(null);
    setRenamingInHeader(false);
    setRenameNoteDraft('');
    setNoteFile(null);
    setNoteDraft('');
  }, [projectId]);

  // Load persisted project boards definition only when the board file exists (avoids 404 noise)
  useEffect(() => {
    if (hasBoardsNote === null) return;
    if (!hasBoardsNote) {
      boardsHydratedProjectRef.current = projectId;
      boardsHashRef.current = null;
      setBoardsDoc(defaultProjectBoards());
      return;
    }
    if (boardsHydratedProjectRef.current === projectId && boardsHashRef.current !== null) {
      return;
    }
    const ctrl = new AbortController();
    boardsHashRef.current = null;
    api
      .readNote(boardsNotePath(projectId), ctrl.signal)
      .then(file => {
        if (ctrl.signal.aborted) return;
        boardsHydratedProjectRef.current = projectId;
        boardsHashRef.current = file.hash;
        setBoardsDoc(parseBoardsNote(file.text));
      })
      .catch(() => {
        if (!ctrl.signal.aborted) {
          boardsHydratedProjectRef.current = projectId;
          boardsHashRef.current = null;
          setBoardsDoc(defaultProjectBoards());
        }
      });
    return () => ctrl.abort();
  }, [api, projectId, hasBoardsNote]);

  const persistBoards = useCallback(async (nextDoc: ProjectBoardsDoc) => {
    setBoardsDoc(nextDoc);
    try {
      const saved = await api.writeNote(
        boardsNotePath(projectId),
        serializeBoardsNote(nextDoc),
        boardsHashRef.current,
      );
      boardsHydratedProjectRef.current = projectId;
      boardsHashRef.current = saved.hash;
      setHasBoardsNote(true);
    } catch {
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

  // Load all notes and image assets across the Vis-ML system for Global Navigation & asset management
  useEffect(() => {
    const ctrl = new AbortController();
    api
      .listNotes(undefined, ctrl.signal)
      .then(list => {
        if (!ctrl.signal.aborted) {
          const targetBoardPath = boardsNotePath(projectId);
          setHasBoardsNote(list.some(n => n.path === targetBoardPath));
          setAllSystemNotes(list.filter(n => !isInternalBoardNote(n.path)));
        }
      })
      .catch(() => { /* keep existing list if temporarily unavailable */ });
    api
      .listNoteAssets(undefined, ctrl.signal)
      .then(list => {
        if (!ctrl.signal.aborted) {
          setAllSystemAssets(list);
        }
      })
      .catch(() => { /* keep existing asset list if temporarily unavailable */ });
    return () => ctrl.abort();
  }, [api, projectId, section, snapshot?.revision, globalNotesRev, noteAssetsRev]);

  const globalNoteGroups = useMemo<GlobalNoteProjectGroup[]>(
    () => buildGlobalNoteGroups(allSystemNotes, projectId, projects, allSystemAssets),
    [allSystemNotes, projectId, projects, allSystemAssets],
  );

  const selectedAsset = useMemo<NoteAssetItem | null>(
    () => (selectedAssetPath ? allSystemAssets.find(a => a.path === selectedAssetPath) ?? null : null),
    [allSystemAssets, selectedAssetPath],
  );

  const matchingAssetSearchHits = useMemo<NoteAssetItem[]>(() => {
    const q = noteSearchQuery.trim().toLowerCase();
    if (!q) return [];
    return allSystemAssets.filter(asset => {
      if (notesScope === 'current' && asset.project !== projectId) return false;
      return asset.name.toLowerCase().includes(q) || asset.path.toLowerCase().includes(q);
    });
  }, [allSystemAssets, noteSearchQuery, notesScope, projectId]);

  const activeTreeSelectedPath = selectedAsset ? selectedAsset.path : selectedNotePath;

  const currentProjectGroup = useMemo(
    () => globalNoteGroups.find(g => g.isCurrentProject) ?? null,
    [globalNoteGroups],
  );

  const otherProjectGroups = useMemo(
    () => globalNoteGroups.filter(g => !g.isCurrentProject),
    [globalNoteGroups],
  );

  const currentProjectNoteCount = currentProjectGroup?.noteCount ?? 0;
  const totalSystemNoteCount = allSystemNotes.length;

  const allExistingNotePaths = useMemo(
    () => new Set(allSystemNotes.map(n => n.path)),
    [allSystemNotes],
  );

  const activeBlock = useMemo(
    () => (selectedCardKey ? blocks.find(b => b.key === selectedCardKey) ?? null : null),
    [blocks, selectedCardKey],
  );

  const openNoteByPath = useCallback((path: string) => {
    const owner = extractNoteProject(path);
    setSection('notes');
    setSelectedAssetPath(null);
    setConfirmDeleteAssetPath(null);
    if (owner && owner !== projectId) {
      setNotesScope('global');
      setCollapsedProjects(prev => {
        const next = new Set(prev);
        next.delete(owner);
        return next;
      });
    }
    setSelectedNotePath(path);
    setCollapsedDirs(prev => {
      const next = new Set(prev);
      const parts = path.split('/');
      let cur = '';
      for (let i = 0; i < parts.length - 1; i += 1) {
        cur = cur ? `${cur}/${parts[i]}` : parts[i];
        next.delete(cur);
      }
      return next;
    });
  }, [projectId]);

  // Open a requested note directly (e.g., Code Map shortcut from Overview or vis:// note link)
  useEffect(() => {
    if (!initialNotePath) return;
    openNoteByPath(initialNotePath);
    onConsumedInitialNote?.();
  }, [initialNotePath, openNoteByPath, onConsumedInitialNote]);

  // Open a requested Idea card only once the target project's snapshot is ready
  // and the exact card (by path + id) is present, never consuming on a stale project.
  useEffect(() => {
    if (!initialCardIntent || initialCardIntent.projectId !== projectId) return;
    if (!snapshot || snapshot.project !== projectId) return;
    const matched = matchIdeaCard(snapshot.cards, initialCardIntent);
    if (matched) {
      setSection('blocks');
      setSelectedCardKey(cardKey(matched));
      onConsumedInitialCard?.(initialCardIntent.seq);
    } else {
      onMissingInitialCard?.(initialCardIntent);
    }
  }, [initialCardIntent, projectId, snapshot, onConsumedInitialCard, onMissingInitialCard]);

  // Auto-select first note in current project when opening Notes tab
  useEffect(() => {
    if (section === 'notes' && !selectedNotePath && allSystemNotes.length > 0) {
      const ownFirst = allSystemNotes.find(n => extractNoteProject(n.path, n.frontmatter) === projectId);
      setSelectedNotePath((ownFirst ?? allSystemNotes[0]).path);
    }
  }, [section, selectedNotePath, allSystemNotes, projectId]);

  const noteDirty = noteFile ? noteDraft !== noteFile.text : false;
  const noteDirtyRef = useRef(false);
  noteDirtyRef.current = noteDirty;
  const noteFileRef = useRef<NoteFile | null>(null);
  noteFileRef.current = noteFile;

  // Load selected note content (never clobber unsaved local edits on same-file background refresh)
  useEffect(() => {
    if (section !== 'notes' || !selectedNotePath) return;
    if (noteFileRef.current?.path === selectedNotePath && noteDirtyRef.current) return;
    const ctrl = new AbortController();
    setNoteError(null);
    api
      .readNote(selectedNotePath, ctrl.signal)
      .then(file => {
        if (ctrl.signal.aborted) return;
        if (noteFileRef.current?.path === selectedNotePath && noteDirtyRef.current) return;
        setNoteFile(file);
        setNoteDraft(file.text);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setNoteError(err instanceof Error ? err.message : 'Failed to load note');
      });
    return () => ctrl.abort();
  }, [api, section, selectedNotePath, snapshot?.revision, globalNotesRev]);

  // Full-text note search (scoped to current project or all projects)
  useEffect(() => {
    const q = noteSearchQuery.trim();
    if (section !== 'notes' || !q) {
      setNoteSearchHits(null);
      return;
    }
    const ctrl = new AbortController();
    const searchProject = notesScope === 'current' ? projectId : undefined;
    api
      .searchAllNotes(q, searchProject, 60, ctrl.signal)
      .then(hits => setNoteSearchHits(hits.filter(h => !isInternalBoardNote(h.path))))
      .catch(() => {
        // Fallback to project-scoped endpoint if needed
        if (notesScope === 'current') {
          api
            .searchNotes(projectId, q, 60, ctrl.signal)
            .then(hits => setNoteSearchHits(hits.filter(h => !isInternalBoardNote(h.path))))
            .catch(() => { /* ignore */ });
        }
      });
    return () => ctrl.abort();
  }, [api, projectId, section, noteSearchQuery, notesScope]);

  // Ephemeral toast cleanup
  useEffect(() => {
    if (!noteToast) return;
    const timer = window.setTimeout(() => setNoteToast(null), 3500);
    return () => window.clearTimeout(timer);
  }, [noteToast]);

  const handleSaveNote = useCallback(async () => {
    if (!noteFile) return;
    setSavingNote(true);
    setNoteError(null);
    try {
      const updated = await api.writeNote(noteFile.path, noteDraft, noteFile.hash);
      setNoteFile(updated);
      setNoteDraft(updated.text);
      setGlobalNotesRev(v => v + 1);
      onRefresh();
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : 'Failed to save note');
    } finally {
      setSavingNote(false);
    }
  }, [api, noteFile, noteDraft, onRefresh]);

  // Debounced autosave for Notes edits so edits are not silently lost on reload
  useEffect(() => {
    if (section !== 'notes' || !noteFile || !noteDirty || savingNote || renamingBusy) return;
    const timer = window.setTimeout(() => {
      void handleSaveNote();
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [section, noteFile, noteDirty, savingNote, renamingBusy, handleSaveNote]);

  // Guard reload/close while a note still has unsaved local edits
  useEffect(() => {
    if (!noteDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [noteDirty]);

  // VS Code keyboard shortcuts inside Notes view (Cmd/Ctrl+S, Cmd/Ctrl+\, Cmd/Ctrl+Shift+V)
  useEffect(() => {
    if (section !== 'notes' || !noteFile) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      const key = event.key.toLowerCase();
      if (key === 's') {
        event.preventDefault();
        if (noteDirty && !savingNote) void handleSaveNote();
      } else if (key === '\\' || (event.shiftKey && key === 'v')) {
        event.preventDefault();
        setNoteReaderMode(curr => (curr === 'split' ? 'preview' : 'split'));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [section, noteFile, noteDirty, savingNote, handleSaveNote]);

  const activeNoteOwner = useMemo(
    () => (noteFile ? extractNoteProject(noteFile.path, noteFile.frontmatter) : null),
    [noteFile],
  );
  const isForeignNote = Boolean(noteFile && activeNoteOwner !== projectId);
  const isForeignAsset = Boolean(selectedAsset && selectedAsset.project !== projectId);

  function selectNoteFile(path: string) {
    setSelectedAssetPath(null);
    setConfirmDeleteAssetPath(null);
    setSelectedNotePath(path);
  }

  function selectAssetFile(path: string) {
    setSelectedAssetPath(path);
    setConfirmDeleteAssetPath(null);
    setNoteError(null);
    setCollapsedDirs(prev => {
      const next = new Set(prev);
      const parts = path.split('/');
      let cur = '';
      for (let i = 0; i < parts.length - 1; i += 1) {
        cur = cur ? `${cur}/${parts[i]}` : parts[i];
        next.delete(cur);
      }
      return next;
    });
  }

  function startRenameNote(path: string, inHeader = false) {
    const fileName = path.split('/').pop() ?? path;
    setRenamingKind('note');
    setRenamingNotePath(path);
    setRenamingInHeader(inHeader);
    setRenameNoteDraft(fileName.endsWith('.md') ? fileName.slice(0, -3) : fileName);
    setNoteError(null);
  }

  function startRenameAsset(path: string, inHeader = false) {
    const fileName = path.split('/').pop() ?? path;
    const stem = fileName.replace(/\.(png|jpe?g|webp|gif)$/i, '');
    setRenamingKind('asset');
    setRenamingNotePath(path);
    setRenamingInHeader(inHeader);
    setRenameNoteDraft(stem);
    setNoteError(null);
  }

  function cancelRenameNote() {
    setRenamingNotePath(null);
    setRenamingInHeader(false);
    setRenameNoteDraft('');
  }

  async function handleConfirmRenameNote(oldPath: string) {
    if (renamingBusy) return;
    if (renamingKind === 'asset') {
      await handleConfirmRenameAsset(oldPath);
      return;
    }
    const nextPath = buildRenamedNotePath(oldPath, renameNoteDraft);
    if (!nextPath || nextPath === oldPath) {
      cancelRenameNote();
      return;
    }
    setRenamingBusy(true);
    setNoteError(null);
    try {
      if (noteFile && noteFile.path === oldPath && noteDirty) {
        const saved = await api.writeNote(oldPath, noteDraft, noteFile.hash);
        setNoteFile(saved);
      }
      const renamed = await api.renameNote(oldPath, nextPath);
      cancelRenameNote();
      if (selectedNotePath === oldPath) {
        setSelectedNotePath(renamed.path);
        setNoteFile(renamed);
        setNoteDraft(renamed.text);
      }
      setGlobalNotesRev(v => v + 1);
      onRefresh();
      setNoteToast(t('notes.renamedToast', { name: renamed.path.split('/').pop() ?? renamed.path }));
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : 'Failed to rename note');
    } finally {
      setRenamingBusy(false);
    }
  }

  async function handleConfirmRenameAsset(oldPath: string) {
    if (renamingBusy) return;
    const nextPath = buildRenamedAssetPath(oldPath, renameNoteDraft);
    if (!nextPath || nextPath === oldPath) {
      cancelRenameNote();
      return;
    }
    setRenamingBusy(true);
    setNoteError(null);
    try {
      if (noteFile && noteDirty) {
        const saved = await api.writeNote(noteFile.path, noteDraft, noteFile.hash);
        setNoteFile(saved);
      }
      const renamed = await api.renameNoteAsset(oldPath, nextPath, true);
      cancelRenameNote();
      if (selectedAssetPath === oldPath) {
        setSelectedAssetPath(renamed.path);
      }
      if (noteFile && renamed.updated_notes.includes(noteFile.path)) {
        const refreshed = await api.readNote(noteFile.path);
        setNoteFile(refreshed);
        setNoteDraft(refreshed.text);
      }
      setGlobalNotesRev(v => v + 1);
      onRefresh();
      const shortName = renamed.path.split('/').pop() ?? renamed.path;
      setNoteToast(
        renamed.updated_notes.length > 0
          ? t('notes.assetRenamedUpdatedToast', { name: shortName, n: renamed.updated_notes.length })
          : t('notes.assetRenamedToast', { name: shortName }),
      );
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : 'Failed to rename image');
    } finally {
      setRenamingBusy(false);
    }
  }

  async function handleDeleteAsset(assetPath: string) {
    if (deletingAsset) return;
    setDeletingAsset(true);
    setNoteError(null);
    try {
      await api.deleteNoteAsset(assetPath);
      setConfirmDeleteAssetPath(null);
      if (selectedAssetPath === assetPath) {
        setSelectedAssetPath(null);
      }
      setGlobalNotesRev(v => v + 1);
      setNoteToast(t('notes.assetDeletedToast', { name: assetPath.split('/').pop() ?? assetPath }));
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : 'Failed to delete image');
    } finally {
      setDeletingAsset(false);
    }
  }

  function openCopyToCurrentDialog(sourcePath: string) {
    setCopySourcePath(sourcePath);
    setCopyTargetPath(suggestCopyTargetPath(sourcePath, projectId, allExistingNotePaths));
    setCopyOpenAfter(true);
    setCopyError(null);
  }

  async function handleConfirmCopyNote(event: React.FormEvent) {
    event.preventDefault();
    const src = copySourcePath;
    const dst = copyTargetPath.trim();
    if (!src || !dst) return;
    setCopyBusy(true);
    setCopyError(null);
    try {
      const sourceFile = noteFile && noteFile.path === src
        ? noteFile
        : await api.readNote(src);
      const nextText = prepareCopiedNoteContent(sourceFile.text, src, projectId);
      const created = await api.writeNote(dst, nextText, null);
      setCopySourcePath(null);
      setGlobalNotesRev(v => v + 1);
      onRefresh();
      setNoteToast(t('notes.copiedToast', { path: created.path }));
      if (copyOpenAfter) {
        setNotesScope('current');
        openNoteByPath(created.path);
        setNoteFile(created);
        setNoteDraft(created.text);
      }
    } catch (err) {
      setCopyError(err instanceof Error ? err.message : 'Failed to copy note');
    } finally {
      setCopyBusy(false);
    }
  }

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
      const createdKey = createdId && cardKey({ id: createdId, path: created.path });
      const targetColId = colId ?? activeBoard.columns[0]?.id;
      if (createdKey && targetColId) {
        const targetCol = activeBoard.columns.find(c => c.id === targetColId);
        if (targetCol?.statusHint && targetCol.statusHint !== created.frontmatter.status) {
          await api.setIdeaStatus(created.path, targetCol.statusHint, created.hash).catch(() => {});
        }
        updateActiveBoard(b => ({
          ...b,
          placements: { ...b.placements, [createdKey]: targetColId },
        }));
      }
      setGlobalNotesRev(v => v + 1);
      onRefresh();
      if (createdKey) setSelectedCardKey(createdKey);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create card';
      setCreateError(msg);
      setBoardError(msg);
    } finally {
      setCreatingCard(false);
    }
  }

  async function handleMoveCardToColumn(key: string, columnId: string) {
    const block = blocks.find(b => b.key === key);
    const col = activeBoard.columns.find(c => c.id === columnId);
    if (!block || !col) return;
    updateActiveBoard(b => {
      const nextPlacements = { ...b.placements, [key]: columnId };
      if (!block.card.cross_project && Object.hasOwn(nextPlacements, block.card.id)) {
        delete nextPlacements[block.card.id];
      }
      return {
        ...b,
        placements: nextPlacements,
      };
    });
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

  async function handleCreateNewNote(event: React.FormEvent) {
    event.preventDefault();
    const path = newNotePath.trim();
    if (!path) return;
    setSavingNote(true);
    setNoteError(null);
    try {
      const heading = path.split('/').pop()?.replace(/\.md$/, '') ?? 'Note';
      const created = await api.writeNote(
        path,
        `---\nproject: ${projectId}\n---\n\n# ${heading}\n\n`,
        null,
      );
      setNewNoteOpen(false);
      setSelectedAssetPath(null);
      setConfirmDeleteAssetPath(null);
      setSelectedNotePath(created.path);
      setNoteFile(created);
      setNoteDraft(created.text);
      setNoteReaderMode('split');
      setGlobalNotesRev(v => v + 1);
      onRefresh();
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : 'Failed to create note');
    } finally {
      setSavingNote(false);
    }
  }

  async function handleCreateNewFolder(event: React.FormEvent) {
    event.preventDefault();
    const clean = newFolderName.trim().replace(/^\/+|\/+$/g, '');
    if (!clean) return;
    setSavingNote(true);
    setNoteError(null);
    try {
      const folderPath = clean.startsWith('projects/')
        ? clean
        : `projects/${projectId}/${clean}`;
      const indexPath = `${folderPath}/index.md`;
      const heading = clean.split('/').pop() || 'Notes';
      const created = await api.writeNote(
        indexPath,
        `---\nproject: ${projectId}\n---\n\n# ${heading}\n\n`,
        null,
      );
      setNewFolderOpen(false);
      setNewFolderName('');
      openNoteByPath(created.path);
      setNoteFile(created);
      setNoteDraft(created.text);
      setNoteReaderMode('split');
      setGlobalNotesRev(v => v + 1);
      onRefresh();
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : 'Failed to create folder');
    } finally {
      setSavingNote(false);
    }
  }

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

  const copyTargetExists = copyTargetPath.trim() !== '' && allExistingNotePaths.has(copyTargetPath.trim());

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Quiet Sub-Header */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6">
        <div className="flex min-w-0 items-center gap-4">
          <Tabs value={section} onValueChange={v => setSection(v as 'blocks' | 'notes')}>
            <TabsList>
              <TabsTrigger value="blocks">{t('idea.tab.blocks')}</TabsTrigger>
              <TabsTrigger value="notes">{t('idea.tab.notes')} ({currentProjectNoteCount})</TabsTrigger>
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
          {blockLayout === 'board' && (
            <div className="no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-6 py-2">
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
                        onKeyDown={e => { if (e.key === 'Escape') setRenamingBoardId(null); }}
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
                      onClick={() => {
                        if (isActive) {
                          setRenamingBoardId(board.id);
                          setRenameBoardDraft(board.name);
                        } else {
                          void persistBoards({ ...boardsDoc, activeBoardId: board.id });
                        }
                      }}
                      title={isActive ? t('idea.renameBoard') : board.name}
                      className="cursor-pointer"
                    >
                      {board.name}
                    </button>
                    {boardsDoc.boards.length > 1 && (
                      <button
                        type="button"
                        onClick={e => { e.stopPropagation(); handleDeleteBoard(board.id); }}
                        className="rounded p-0.5 text-[var(--ink-muted)] opacity-0 transition-opacity hover:text-[var(--status-err)] group-hover:opacity-100 cursor-pointer"
                        title={t('idea.deleteBoard')}
                        aria-label={t('idea.deleteBoard')}
                      >
                        <X className="h-3 w-3" />
                      </button>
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

            {/* Open Customizable Board View */}
            {blockLayout === 'board' && (
              <div className="flex items-start gap-5 pb-8">
                {activeBoard.columns.map((col, colIndex) => {
                  const items = cardsByColumn.get(col.id) ?? [];
                  return (
                    <div
                      key={col.id}
                      onDragOver={e => e.preventDefault()}
                      onDrop={() => {
                        if (draggingCardKey) {
                          void handleMoveCardToColumn(draggingCardKey, col.id);
                          setDraggingCardKey(null);
                        }
                      }}
                      className="w-[290px] shrink-0 space-y-2.5 rounded-xl p-1"
                    >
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

                      <div className="min-h-[60px] space-y-2">
                        {items.map(block => (
                          <NotionThoughtCard
                            key={block.key}
                            block={block}
                            runColorMap={runColorMap}
                            onDragStart={() => setDraggingCardKey(block.key)}
                            onClick={() => setSelectedCardKey(block.key)}
                          />
                        ))}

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
                        {items.map(block => {
                          const fm = block.card.frontmatter;
                          const summaryText =
                            (typeof fm.conclusion === 'string' && fm.conclusion.trim())
                            || (typeof fm.hypothesis === 'string' && fm.hypothesis.trim())
                            || '';
                          const relCardsCount = (block.card.related_cards?.length ?? 0) + block.childKeys.length + (block.parentKey ? 1 : 0);
                          const relNotesCount = block.card.related_notes?.length ?? 0;
                          return (
                            <button
                              key={block.key}
                              type="button"
                              onClick={() => setSelectedCardKey(block.key)}
                              className="flex w-full items-center justify-between gap-4 px-4 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]/65 cursor-pointer"
                            >
                              <div className="min-w-0 flex-1 space-y-0.5">
                                <div className="flex items-center gap-2">
                                  <span className="truncate text-sm font-medium text-[var(--ink-primary)]">
                                    {fm.title}
                                  </span>
                                  {block.stage === 'review' && <Badge variant="warn">{t('block.stageReview')}</Badge>}
                                  {block.stage === 'concluded' && <Badge variant="ok">{t('block.stageConcluded')}</Badge>}
                                </div>
                                {summaryText && (
                                  <p className="truncate text-xs text-[var(--ink-secondary)]">
                                    {summaryText}
                                  </p>
                                )}
                              </div>
                              <div className="flex shrink-0 items-center gap-2.5 text-xs text-[var(--ink-muted)]">
                                {relCardsCount > 0 && (
                                  <span className="inline-flex items-center gap-1 font-mono-num">
                                    <Link2 className="h-3 w-3 opacity-70" />
                                    {relCardsCount}
                                  </span>
                                )}
                                {relNotesCount > 0 && (
                                  <span className="inline-flex items-center gap-1 font-mono-num">
                                    <FileText className="h-3 w-3 opacity-70" />
                                    {relNotesCount}
                                  </span>
                                )}
                                {block.card.runs.length > 0 && (
                                  <div className="flex items-center -space-x-1">
                                    {block.card.runs.slice(0, 4).map((r, i) => (
                                      <span
                                        key={r.address}
                                        className="h-2.5 w-2.5 rounded-full ring-2 ring-[var(--bg-surface)]"
                                        style={{ background: runColorMap?.get(r.id) ?? runColor(r.id, i) }}
                                      />
                                    ))}
                                  </div>
                                )}
                              </div>
                            </button>
                          );
                        })}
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
                        .filter(b => !b.parentKey)
                        .map(root => (
                          <LineageBranch
                            key={root.key}
                            block={root}
                            allBlocks={blocks}
                            runColorMap={runColorMap}
                            depth={0}
                            onSelect={setSelectedCardKey}
                            onOpenNote={openNoteByPath}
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
                            <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: runColorMap?.get(run.id) ?? runColor(run.id, idx) }} />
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

      {/* SECTION 2: NOTES GLOBAL NAVIGATION + VS CODE PREVIEW / SPLIT / SOURCE READER */}
      {section === 'notes' && (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {notesSidebarOpen && (
            <>
            <aside
              style={{ width: notesSidebarWidth }}
              className="flex shrink-0 flex-col bg-[var(--bg-surface)]"
            >
              <div className="space-y-2.5 border-b border-[var(--border-subtle)] p-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-[var(--ink-muted)]">{t('notes.sidebarTitle')}</span>
                  <div className="flex items-center gap-0.5">
                    <Button size="icon-sm" variant="ghost" onClick={() => setNewNoteOpen(true)} title={t('notes.newNote')} aria-label={t('notes.newNote')}>
                      <FilePlus className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon-sm" variant="ghost" onClick={() => setNewFolderOpen(true)} title={t('notes.newFolder')} aria-label={t('notes.newFolder')}>
                      <FolderPlus className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon-sm" variant="ghost" onClick={() => setNotesSidebarOpen(false)} title={t('notes.collapseSidebar')} aria-label={t('notes.collapseSidebar')}>
                      <PanelLeftClose className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                {/* System-wide Scope Switcher: Current Project vs All Projects Global Navigation */}
                <div className="grid grid-cols-2 gap-1 rounded-lg bg-[var(--bg-subtle)] p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setNotesScope('current')}
                    className={cn(
                      'inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1 transition-colors cursor-pointer',
                      notesScope === 'current'
                        ? 'bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)] shadow-xs'
                        : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                    )}
                  >
                    <Folder className="h-3 w-3 opacity-70" />
                    <span className="truncate">{t('notes.scopeCurrent')}</span>
                    <span className="font-mono-num text-[10px] text-[var(--ink-muted)]">{currentProjectNoteCount}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setNotesScope('global')}
                    className={cn(
                      'inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1 transition-colors cursor-pointer',
                      notesScope === 'global'
                        ? 'bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)] shadow-xs'
                        : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                    )}
                  >
                    <Globe className="h-3 w-3 opacity-70" />
                    <span className="truncate">{t('notes.scopeGlobal')}</span>
                    <span className="font-mono-num text-[10px] text-[var(--ink-muted)]">{totalSystemNoteCount}</span>
                  </button>
                </div>

                <div className="flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] px-2 py-1 text-xs">
                  <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                  <input
                    type="text"
                    value={noteSearchQuery}
                    onChange={e => setNoteSearchQuery(e.target.value)}
                    placeholder={notesScope === 'global' ? t('notes.searchGlobalPlaceholder') : t('notes.searchPlaceholder')}
                    className="w-full bg-transparent text-xs focus:outline-none"
                  />
                  {noteSearchQuery && (
                    <button type="button" onClick={() => setNoteSearchQuery('')} className="cursor-pointer">
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-2 pr-2.5">
                {noteSearchHits ? (
                  noteSearchHits.length === 0 && matchingAssetSearchHits.length === 0 ? (
                    <p className="px-2 py-4 text-xs text-[var(--ink-muted)]">{t('notes.noMatches')}</p>
                  ) : (
                    <div className="space-y-2">
                      {noteSearchHits.map(hit => {
                        const hitOwner = extractNoteProject(hit.path, hit.frontmatter);
                        const isForeignHit = hitOwner !== projectId;
                        const snippet = formatSearchHitLine(hit.matching_lines[0]);
                        return (
                          <div
                            key={hit.path}
                            className="group flex items-start gap-1 rounded-lg border border-[var(--border-subtle)] p-2 hover:bg-[var(--bg-hover)]"
                          >
                            <button
                              type="button"
                              onClick={() => openNoteByPath(hit.path)}
                              className="min-w-0 flex-1 text-left text-xs cursor-pointer"
                            >
                              <div className="flex items-center gap-1.5">
                                <span className="truncate font-mono-num font-medium">{hit.path.split('/').pop()}</span>
                                {notesScope === 'global' && hitOwner && (
                                  <Badge variant={hitOwner === projectId ? 'accent' : 'neutral'} className="shrink-0">
                                    {hitOwner}
                                  </Badge>
                                )}
                              </div>
                              <div className="mt-0.5 truncate font-mono-num text-[10px] text-[var(--ink-muted)]">
                                {hit.path}
                              </div>
                              {snippet && (
                                <div className="mt-0.5 truncate text-xs text-[var(--ink-secondary)]">
                                  {snippet}
                                </div>
                              )}
                            </button>
                            {isForeignHit && (
                              <button
                                type="button"
                                onClick={() => openCopyToCurrentDialog(hit.path)}
                                title={t('notes.copyToProject', { project: projectId })}
                                aria-label={t('notes.copyToProject', { project: projectId })}
                                className="rounded p-1 text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-subtle)] hover:text-[var(--accent)] group-hover:opacity-100 cursor-pointer"
                              >
                                <CopyPlus className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        );
                      })}
                      {matchingAssetSearchHits.length > 0 && (
                        <div className="space-y-1.5 pt-1">
                          <div className="px-1 text-[11px] font-medium text-[var(--ink-muted)]">
                            {t('notes.assetSearchGroup')} ({matchingAssetSearchHits.length})
                          </div>
                          {matchingAssetSearchHits.map(asset => (
                            <button
                              key={asset.path}
                              type="button"
                              onClick={() => selectAssetFile(asset.path)}
                              className="flex w-full items-center gap-2 rounded-lg border border-[var(--border-subtle)] p-2 text-left text-xs hover:bg-[var(--bg-hover)] cursor-pointer"
                            >
                              <ImageIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                              <div className="min-w-0 flex-1">
                                <div className="truncate font-mono-num font-medium">{asset.name}</div>
                                <div className="truncate font-mono-num text-[10px] text-[var(--ink-muted)]">{asset.path}</div>
                              </div>
                              {asset.referenced_by.length === 0 && (
                                <Badge variant="warn" className="shrink-0">{t('notes.assetUnused')}</Badge>
                              )}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                ) : notesScope === 'current' ? (
                  !currentProjectGroup || currentProjectGroup.tree.length === 0 ? (
                    <p className="px-2 py-4 text-xs text-[var(--ink-muted)]">{t('notes.emptyTree')}</p>
                  ) : (
                    <div className="space-y-0.5">
                      {currentProjectGroup.tree.map(node => (
                        <NoteTreeBranch
                          key={node.path}
                          node={node}
                          depth={0}
                          selectedPath={activeTreeSelectedPath}
                          collapsedDirs={collapsedDirs}
                          allowCopy={false}
                          allowRename={true}
                          renamingPath={!renamingInHeader ? renamingNotePath : null}
                          renameDraft={renameNoteDraft}
                          renamingBusy={renamingBusy}
                          onChangeRenameDraft={setRenameNoteDraft}
                          onStartRename={p => startRenameNote(p, false)}
                          onStartRenameAsset={p => startRenameAsset(p, false)}
                          onConfirmRename={p => void handleConfirmRenameNote(p)}
                          onCancelRename={cancelRenameNote}
                          onToggleDir={dirPath => {
                            setCollapsedDirs(prev => {
                              const next = new Set(prev);
                              if (next.has(dirPath)) next.delete(dirPath);
                              else next.add(dirPath);
                              return next;
                            });
                          }}
                          onSelectFile={selectNoteFile}
                          onSelectAsset={selectAssetFile}
                          onRequestDeleteAsset={p => {
                            selectAssetFile(p);
                            setConfirmDeleteAssetPath(p);
                          }}
                        />
                      ))}
                    </div>
                  )
                ) : (
                  /* System-wide Global Notes Navigator */
                  <div className="space-y-3">
                    {currentProjectGroup && (
                      <ProjectNotesGroupSection
                        group={currentProjectGroup}
                        collapsed={collapsedProjects.has(currentProjectGroup.projectId ?? '__shared__')}
                        selectedPath={activeTreeSelectedPath}
                        collapsedDirs={collapsedDirs}
                        renamingPath={!renamingInHeader ? renamingNotePath : null}
                        renameDraft={renameNoteDraft}
                        renamingBusy={renamingBusy}
                        onChangeRenameDraft={setRenameNoteDraft}
                        onStartRename={p => startRenameNote(p, false)}
                        onStartRenameAsset={p => startRenameAsset(p, false)}
                        onConfirmRename={p => void handleConfirmRenameNote(p)}
                        onCancelRename={cancelRenameNote}
                        onToggleGroup={() => {
                          const key = currentProjectGroup.projectId ?? '__shared__';
                          setCollapsedProjects(prev => {
                            const next = new Set(prev);
                            if (next.has(key)) next.delete(key);
                            else next.add(key);
                            return next;
                          });
                        }}
                        onToggleDir={dirPath => {
                          setCollapsedDirs(prev => {
                            const next = new Set(prev);
                            if (next.has(dirPath)) next.delete(dirPath);
                            else next.add(dirPath);
                            return next;
                          });
                        }}
                        onSelectFile={selectNoteFile}
                        onSelectAsset={selectAssetFile}
                        onRequestDeleteAsset={p => {
                          selectAssetFile(p);
                          setConfirmDeleteAssetPath(p);
                        }}
                      />
                    )}

                    <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2.5">
                      <div className="px-2 text-xs font-medium text-[var(--ink-muted)]">
                        {t('notes.globalOtherProjects')}
                      </div>
                      {otherProjectGroups.length === 0 ? (
                        <p className="px-2 py-2 text-xs text-[var(--ink-muted)]">
                          {t('notes.noOtherProjectNotes')}
                        </p>
                      ) : (
                        otherProjectGroups.map(group => {
                          const groupKey = group.projectId ?? '__shared__';
                          return (
                            <ProjectNotesGroupSection
                              key={groupKey}
                              group={group}
                              collapsed={collapsedProjects.has(groupKey)}
                              selectedPath={activeTreeSelectedPath}
                              collapsedDirs={collapsedDirs}
                              onToggleGroup={() => {
                                setCollapsedProjects(prev => {
                                  const next = new Set(prev);
                                  if (next.has(groupKey)) next.delete(groupKey);
                                  else next.add(groupKey);
                                  return next;
                                });
                              }}
                              onToggleDir={dirPath => {
                                setCollapsedDirs(prev => {
                                  const next = new Set(prev);
                                  if (next.has(dirPath)) next.delete(dirPath);
                                  else next.add(dirPath);
                                  return next;
                                });
                              }}
                              onSelectFile={selectNoteFile}
                              onSelectAsset={selectAssetFile}
                              onCopyToCurrent={openCopyToCurrentDialog}
                            />
                          );
                        })
                      )}
                    </div>
                  </div>
                )}
              </div>
            </aside>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t('notes.resizeSidebar')}
              title={t('notes.resizeSidebar')}
              onMouseDown={e => {
                e.preventDefault();
                notesSidebarDragRef.current = { startX: e.clientX, startW: notesSidebarWidth };
                setDraggingNotesSidebar(true);
              }}
              onDoubleClick={() => {
                setNotesSidebarWidth(DEFAULT_NOTES_SIDEBAR_WIDTH);
                try {
                  window.localStorage.setItem(NOTES_SIDEBAR_WIDTH_KEY, String(DEFAULT_NOTES_SIDEBAR_WIDTH));
                } catch {
                  // ignore storage errors
                }
              }}
              className="group relative w-px shrink-0 cursor-col-resize bg-[var(--border-subtle)] transition-colors hover:bg-[var(--accent)]"
            >
              <div
                className={cn(
                  'absolute inset-y-0 -left-1 -right-1 z-20',
                  draggingNotesSidebar && 'bg-[var(--accent)]/20',
                )}
              />
            </div>
            </>
          )}

          {/* Main Notes Reader / Split Editor / Image Asset Viewer Pane */}
          <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4">
              <div className="flex min-w-0 items-center gap-2">
                {!notesSidebarOpen && (
                  <Button size="icon-sm" variant="ghost" onClick={() => setNotesSidebarOpen(true)} title={t('notes.expandSidebar')} aria-label={t('notes.expandSidebar')}>
                    <PanelLeftOpen className="h-4 w-4" />
                  </Button>
                )}
                {selectedAsset && renamingInHeader && renamingKind === 'asset' && renamingNotePath === selectedAsset.path && (
                  <form
                    onSubmit={e => {
                      e.preventDefault();
                      void handleConfirmRenameAsset(selectedAsset.path);
                    }}
                    className="flex min-w-0 items-center gap-1"
                  >
                    <Input
                      value={renameNoteDraft}
                      onChange={e => setRenameNoteDraft(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Escape') cancelRenameNote(); }}
                      disabled={renamingBusy}
                      placeholder={t('notes.renamePlaceholder')}
                      className="h-7 w-48 font-mono-num text-xs"
                      autoFocus
                    />
                    <span className="font-mono-num text-xs text-[var(--ink-muted)]">
                      {selectedAsset.name.match(/\.(png|jpe?g|webp|gif)$/i)?.[0] ?? ''}
                    </span>
                    <Button type="submit" size="icon-sm" variant="ghost" disabled={renamingBusy} title={t('common.save')} aria-label={t('common.save')}>
                      <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" />
                    </Button>
                    <Button type="button" size="icon-sm" variant="ghost" onClick={cancelRenameNote} title={t('common.cancel')} aria-label={t('common.cancel')}>
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </form>
                )}
                {!selectedAsset && noteFile && renamingInHeader && renamingKind === 'note' && renamingNotePath === noteFile.path && (
                  <form
                    onSubmit={e => {
                      e.preventDefault();
                      void handleConfirmRenameNote(noteFile.path);
                    }}
                    className="flex min-w-0 items-center gap-1"
                  >
                    <Input
                      value={renameNoteDraft}
                      onChange={e => setRenameNoteDraft(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Escape') cancelRenameNote(); }}
                      disabled={renamingBusy}
                      placeholder={t('notes.renamePlaceholder')}
                      className="h-7 w-44 font-mono-num text-xs"
                      autoFocus
                    />
                    <span className="font-mono-num text-xs text-[var(--ink-muted)]">.md</span>
                    <Button type="submit" size="icon-sm" variant="ghost" disabled={renamingBusy} title={t('common.save')} aria-label={t('common.save')}>
                      <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" />
                    </Button>
                    <Button type="button" size="icon-sm" variant="ghost" onClick={cancelRenameNote} title={t('common.cancel')} aria-label={t('common.cancel')}>
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </form>
                )}
                {!selectedAsset && noteDirty && (
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ background: 'var(--accent)' }}
                    title={t('notes.saveChanges')}
                  />
                )}
                {selectedAsset && isForeignAsset && (
                  <Badge variant="accent" className="shrink-0">
                    {selectedAsset.project ?? t('notes.globalShared')}
                  </Badge>
                )}
                {!selectedAsset && isForeignNote && (
                  <Badge variant="accent" className="shrink-0">
                    {activeNoteOwner ?? t('notes.globalShared')}
                  </Badge>
                )}
              </div>

              {selectedAsset ? (
                <div className="flex shrink-0 items-center gap-1.5">
                  {!isForeignAsset && !(renamingInHeader && renamingKind === 'asset') && (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      onClick={() => startRenameAsset(selectedAsset.path, true)}
                      title={t('notes.assetRename')}
                      aria-label={t('notes.assetRename')}
                    >
                      <Pencil className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                    </Button>
                  )}

                  <Button
                    size="icon-sm"
                    variant="ghost"
                    onClick={() => {
                      const rel = relativeAssetMarkdownPath(selectedAsset.path, selectedNotePath);
                      void navigator.clipboard?.writeText(formatAssetMarkdownLink(selectedAsset.name, rel));
                      setCopiedAssetMarkdown(true);
                      window.setTimeout(() => setCopiedAssetMarkdown(false), 1500);
                    }}
                    title={copiedAssetMarkdown ? t('common.copied') : t('notes.assetCopyMarkdown')}
                    aria-label={t('notes.assetCopyMarkdown')}
                  >
                    {copiedAssetMarkdown ? <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" /> : <Copy className="h-3.5 w-3.5" />}
                  </Button>

                  <a
                    href={api.noteAssetUrl(selectedAsset.path)}
                    download={selectedAsset.name}
                    title={t('notes.assetDownload')}
                    aria-label={t('notes.assetDownload')}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                  >
                    <Download className="h-3.5 w-3.5" />
                  </a>

                  {!isForeignAsset && (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      disabled={deletingAsset}
                      onClick={() => setConfirmDeleteAssetPath(selectedAsset.path)}
                      title={t('notes.assetDelete')}
                      aria-label={t('notes.assetDelete')}
                      className="text-[var(--ink-muted)] hover:text-[var(--status-err)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              ) : noteFile && (
                <div className="flex shrink-0 items-center gap-1.5">
                  {noteDirty && (
                    <Button
                      size="sm"
                      disabled={savingNote}
                      onClick={() => void handleSaveNote()}
                      title={savingNote ? t('common.saving') : t('notes.saveChanges')}
                    >
                      <Save className="h-3.5 w-3.5" />
                      <span>{savingNote ? t('common.saving') : t('notes.saveChanges')}</span>
                    </Button>
                  )}

                  {!isForeignNote && !renamingInHeader && (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      onClick={() => startRenameNote(noteFile.path, true)}
                      title={t('notes.renameNote')}
                      aria-label={t('notes.renameNote')}
                    >
                      <Pencil className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                    </Button>
                  )}

                  {/* Copy raw Markdown to clipboard (positioned left of Preview | Split) */}
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    onClick={() => {
                      void navigator.clipboard?.writeText(noteDraft);
                      setCopiedMarkdown(true);
                      window.setTimeout(() => setCopiedMarkdown(false), 1500);
                    }}
                    title={copiedMarkdown ? t('common.copied') : t('notes.copyMarkdown')}
                    aria-label={t('notes.copyMarkdown')}
                  >
                    {copiedMarkdown ? <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" /> : <Copy className="h-3.5 w-3.5" />}
                  </Button>

                  {/* VS Code Mode Switcher: Preview | Split */}
                  <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5">
                    {([
                      ['preview', Eye, t('notes.mode.preview')],
                      ['split', Columns2, t('notes.mode.split')],
                    ] as const).map(([modeKey, Icon, label]) => (
                      <button
                        key={modeKey}
                        type="button"
                        onClick={() => setNoteReaderMode(modeKey)}
                        title={label}
                        aria-label={label}
                        aria-pressed={noteReaderMode === modeKey}
                        className={cn(
                          'inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors cursor-pointer',
                          noteReaderMode === modeKey
                            ? 'bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)] shadow-xs'
                            : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                        )}
                      >
                        <Icon className="h-3.5 w-3.5" strokeWidth={1.65} />
                        <span className="hidden md:inline">{label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Cross-project viewing banner */}
            {!selectedAsset && noteFile && isForeignNote && (
              <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--accent-soft)] px-4 py-1.5 text-xs">
                <span className="truncate text-[var(--ink-secondary)]">
                  {t('notes.viewingOtherProject', { project: activeNoteOwner ?? t('notes.globalShared') })}
                </span>
                <button
                  type="button"
                  onClick={() => openCopyToCurrentDialog(noteFile.path)}
                  className="inline-flex shrink-0 items-center gap-1 font-medium text-[var(--accent)] hover:underline cursor-pointer"
                >
                  <CopyPlus className="h-3.5 w-3.5" />
                  <span>{t('notes.copyToProject', { project: projectId })}</span>
                </button>
              </div>
            )}

            {noteToast && (
              <div className="flex shrink-0 items-center justify-between gap-2 px-4 py-1.5 text-xs" style={{ background: 'var(--status-ok-soft)', color: 'var(--status-ok)' }}>
                <span className="truncate">{noteToast}</span>
                <button type="button" onClick={() => setNoteToast(null)} className="cursor-pointer">
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {noteError && (
              <div className="shrink-0 px-6 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                {noteError}
              </div>
            )}

            {selectedAsset ? (
              <NoteAssetViewer
                asset={selectedAsset}
                src={`${api.noteAssetUrl(selectedAsset.path)}?v=${Math.round(selectedAsset.mtime * 1000)}`}
                confirmingDelete={confirmDeleteAssetPath === selectedAsset.path}
                deleting={deletingAsset}
                onCancelDelete={() => setConfirmDeleteAssetPath(null)}
                onConfirmDelete={() => void handleDeleteAsset(selectedAsset.path)}
                onRequestDelete={() => setConfirmDeleteAssetPath(selectedAsset.path)}
                onOpenNote={openNoteByPath}
              />
            ) : noteFile ? (
              <MarkdownSplitReader
                value={noteDraft}
                notePath={noteFile.path}
                mode={noteReaderMode}
                onChange={setNoteDraft}
                onSave={() => { if (noteDirty && !savingNote) void handleSaveNote(); }}
                onVisLink={onVisLink}
                onUploadImage={async file => {
                  const uploaded = await api.uploadNoteAsset(file, {
                    notePath: noteFile.path,
                    filename: file.name,
                  });
                  setNoteAssetsRev(v => v + 1);
                  return uploaded;
                }}
                placeholder={t('block.markdownPlaceholder')}
              />
            ) : (
              <div className="flex flex-1 items-center justify-center text-sm text-[var(--ink-muted)]">
                {t('notes.selectHint')}
              </div>
            )}
          </section>
        </div>
      )}

      {/* Minimalist Thought Card Modal (Agent-populated supplementary info) */}
      <ThoughtBlockPeek
        key={activeBlock?.key}
        api={api}
        projectId={projectId}
        block={activeBlock}
        allBlocks={blocks}
        groups={groups}
        runColorMap={runColorMap}
        onClose={() => setSelectedCardKey(null)}
        onSelectBlock={setSelectedCardKey}
        onOpenNote={path => {
          setSelectedCardKey(null);
          openNoteByPath(path);
        }}
        onChanged={() => {
          setGlobalNotesRev(v => v + 1);
          onRefresh();
        }}
        onOpenGroupInRuns={onOpenGroupInRuns}
        onVisLink={onVisLink}
      />

      {/* Minimal Create Thought Block Dialog */}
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

      {/* New Folder Dialog */}
      <Dialog open={newFolderOpen} onOpenChange={setNewFolderOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('notes.newFolderTitle')}</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleCreateNewFolder} className="space-y-4 p-6 text-xs">
            <div className="space-y-1.5">
              <label className="font-medium text-[var(--ink-secondary)]">{t('notes.folderPath')}</label>
              <Input
                value={newFolderName}
                onChange={e => setNewFolderName(e.target.value)}
                placeholder={t('notes.newFolderPlaceholder')}
                className="font-mono-num text-xs"
                autoFocus
                required
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setNewFolderOpen(false)}>{t('common.cancel')}</Button>
              <Button type="submit" disabled={savingNote || !newFolderName.trim()}>{t('common.create')}</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Copy Note From Another Project Dialog */}
      <Dialog open={copySourcePath !== null} onOpenChange={open => { if (!open) setCopySourcePath(null); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('notes.copyDialogTitle')}</DialogTitle>
            <DialogDescription>{t('notes.copyDialogDesc', { project: projectId })}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleConfirmCopyNote} className="space-y-4 p-6 text-xs">
            <div className="space-y-1.5">
              <div className="font-medium text-[var(--ink-secondary)]">{t('notes.copySource')}</div>
              <div className="truncate rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 font-mono-num text-[var(--ink-secondary)]">
                {copySourcePath}
              </div>
            </div>
            <div className="space-y-1.5">
              <label className="font-medium text-[var(--ink-secondary)]">
                {t('notes.copyDestination', { project: projectId })}
              </label>
              <Input
                value={copyTargetPath}
                onChange={e => setCopyTargetPath(e.target.value)}
                className="font-mono-num text-xs"
                required
                autoFocus
              />
              {copyTargetExists && (
                <p className="text-xs" style={{ color: 'var(--status-warn)' }}>
                  {t('notes.copyExistsWarning')}
                </p>
              )}
            </div>
            <label className="flex items-center gap-2 text-xs text-[var(--ink-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={copyOpenAfter}
                onChange={e => setCopyOpenAfter(e.target.checked)}
              />
              <span>{t('notes.copyOpenAfter')}</span>
            </label>
            {copyError && <p className="text-xs" style={{ color: 'var(--status-err)' }}>{copyError}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setCopySourcePath(null)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={copyBusy || !copyTargetPath.trim() || copyTargetExists}>
                <CopyPlus className="h-3.5 w-3.5" />
                <span>{copyBusy ? t('notes.copying') : t('notes.copyConfirm')}</span>
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Ultra-minimalist Notion-style Board Card (no preset properties; quiet agent-linked badges only) */
function NotionThoughtCard({
  block,
  runColorMap,
  onClick,
  onDragStart,
}: {
  block: ThoughtBlock;
  runColorMap?: Map<string, string>;
  onClick: () => void;
  onDragStart: () => void;
}) {
  const { t } = useI18n();
  const { card } = block;
  const fm = card.frontmatter;
  const summaryText =
    (typeof fm.conclusion === 'string' && fm.conclusion.trim())
    || (typeof fm.hypothesis === 'string' && fm.hypothesis.trim())
    || '';
  const relCardsCount = (card.related_cards?.length ?? 0) + block.childKeys.length + (block.parentKey ? 1 : 0);
  const relNotesCount = card.related_notes?.length ?? 0;
  const hasStageBadge = block.stage === 'review' || block.stage === 'concluded';
  const hasFooter = hasStageBadge || card.runs.length > 0 || relCardsCount > 0 || relNotesCount > 0 || card.cross_project;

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
      {summaryText && (
        <p className="line-clamp-2 text-xs leading-relaxed text-[var(--ink-secondary)]">
          {summaryText}
        </p>
      )}
      {hasFooter && (
        <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] text-[var(--ink-muted)]">
          {block.stage === 'review' && <Badge variant="warn">{t('block.stageReview')}</Badge>}
          {block.stage === 'concluded' && <Badge variant="ok">{t('block.stageConcluded')}</Badge>}
          {card.runs.length > 0 && (
            <div className="flex items-center -space-x-1">
              {card.runs.slice(0, 4).map((r, i) => (
                <span
                  key={r.address}
                  className="h-2 w-2 rounded-full ring-2 ring-[var(--bg-surface)]"
                  style={{ background: runColorMap?.get(r.id) ?? runColor(r.id, i) }}
                />
              ))}
            </div>
          )}
          {relCardsCount > 0 && (
            <span className="inline-flex items-center gap-1 font-mono-num">
              <Link2 className="h-3 w-3 opacity-70" />
              {relCardsCount}
            </span>
          )}
          {relNotesCount > 0 && (
            <span className="inline-flex items-center gap-1 font-mono-num">
              <FileText className="h-3 w-3 opacity-70" />
              {relNotesCount}
            </span>
          )}
          {card.cross_project && (
            <span>{card.source_project}</span>
          )}
        </div>
      )}
    </button>
  );
}

function ProjectNotesGroupSection({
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
            />
          ))}
        </div>
      )}
    </div>
  );
}

function NoteTreeBranch({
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

function LineageBranch({
  block,
  allBlocks,
  runColorMap,
  depth,
  onSelect,
  onOpenNote,
  onVisLink,
}: {
  block: ThoughtBlock;
  allBlocks: ThoughtBlock[];
  runColorMap?: Map<string, string>;
  depth: number;
  onSelect: (key: string) => void;
  onOpenNote: (path: string) => void;
  onVisLink: (href: string) => void;
}) {
  const { t } = useI18n();
  const children = allBlocks.filter(b => b.parentKey === block.key);
  const groupRefs = block.card.references.filter(r => r.kind === 'group');
  const relatedCards = (block.card.related_cards ?? []).filter(c => c.status === 'resolved');
  const relatedNotes = (block.card.related_notes ?? []).filter(n => n.status === 'resolved' && n.path);
  const hasLinks = groupRefs.length > 0 || block.card.runs.length > 0 || relatedCards.length > 0 || relatedNotes.length > 0;
  const summaryText =
    (typeof block.card.frontmatter.conclusion === 'string' && block.card.frontmatter.conclusion.trim())
    || (typeof block.card.frontmatter.hypothesis === 'string' && block.card.frontmatter.hypothesis.trim())
    || '';

  return (
    <div style={{ paddingLeft: depth > 0 ? 22 : 0 }}>
      <button
        type="button"
        onClick={() => onSelect(block.key)}
        className="flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium">{block.card.frontmatter.title}</span>
            {block.stage === 'review' && <Badge variant="warn">{t('block.stageReview')}</Badge>}
            {block.stage === 'concluded' && <Badge variant="ok">{t('block.stageConcluded')}</Badge>}
          </div>
          {summaryText && (
            <p className="mt-0.5 truncate text-xs text-[var(--ink-secondary)]">{summaryText}</p>
          )}
        </div>
      </button>

      {hasLinks && (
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
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: runColorMap?.get(r.id) ?? runColor(r.id, i) }} />
              <span>{shortRunLabel(r.name, r.id)}</span>
            </button>
          ))}
          {relatedCards.map(rel => (
            <button
              key={rel.path || rel.ref}
              type="button"
              onClick={() => {
                const target = allBlocks.find(b => b.card.path === rel.path && b.card.id === rel.id);
                if (target) {
                  onSelect(target.key);
                } else if (rel.path) {
                  onOpenNote(rel.path);
                }
              }}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-0.5 text-xs text-[var(--ink-secondary)] hover:border-[var(--accent)] cursor-pointer"
            >
              <Link2 className="h-3 w-3 opacity-60" />
              <span>{rel.title}</span>
            </button>
          ))}
          {relatedNotes.map(rel => (
            <button
              key={rel.path || rel.ref}
              type="button"
              onClick={() => { if (rel.path) onOpenNote(rel.path); }}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-0.5 text-xs text-[var(--ink-secondary)] hover:border-[var(--accent)] cursor-pointer"
            >
              <FileText className="h-3 w-3 opacity-60" />
              <span>{rel.title}</span>
            </button>
          ))}
        </div>
      )}

      {children.length > 0 && (
        <div className="ml-4 border-l border-[var(--border-default)] pl-1">
          {children.map(child => (
            <LineageBranch
              key={child.key}
              block={child}
              allBlocks={allBlocks}
              runColorMap={runColorMap}
              depth={depth + 1}
              onSelect={onSelect}
              onOpenNote={onOpenNote}
              onVisLink={onVisLink}
            />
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
