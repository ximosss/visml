import type { IdeaCard, IdeaStatus, NoteTreeEntry } from './api';

export const BOARDS_NOTE_FILENAME = '.visml-boards.md';

export interface BoardColumn {
  id: string;
  title: string;
  statusHint?: IdeaStatus;
}

export interface IdeaBoard {
  id: string;
  name: string;
  columns: BoardColumn[];
  /** Maps card.id -> column.id on this board. */
  placements: Record<string, string>;
}

export interface ProjectBoardsDoc {
  boards: IdeaBoard[];
  activeBoardId: string;
}

export function boardsNotePath(projectId: string): string {
  return `projects/${projectId}/${BOARDS_NOTE_FILENAME}`;
}

export function isInternalBoardNote(path: string): boolean {
  return path.endsWith(`/${BOARDS_NOTE_FILENAME}`) || path === BOARDS_NOTE_FILENAME;
}

export function defaultProjectBoards(): ProjectBoardsDoc {
  return {
    activeBoardId: 'board-main',
    boards: [
      {
        id: 'board-main',
        name: 'Main',
        columns: [
          { id: 'col-ideas', title: 'Ideas', statusHint: 'idea' },
          { id: 'col-working', title: 'Working', statusHint: 'doing' },
          { id: 'col-done', title: 'Done', statusHint: 'done' },
        ],
        placements: {},
      },
    ],
  };
}

export function serializeBoardsNote(doc: ProjectBoardsDoc): string {
  return `# Vis-ML Boards\n\n\`\`\`json\n${JSON.stringify(doc, null, 2)}\n\`\`\`\n`;
}

export function parseBoardsNote(text: string | null | undefined): ProjectBoardsDoc {
  if (!text) return defaultProjectBoards();
  const match = /```json\s*([\s\S]*?)```/.exec(text);
  const raw = match ? match[1] : text;
  try {
    const parsed = JSON.parse(raw) as Partial<ProjectBoardsDoc>;
    if (!parsed || !Array.isArray(parsed.boards) || parsed.boards.length === 0) {
      return defaultProjectBoards();
    }
    const validBoards: IdeaBoard[] = parsed.boards
      .filter((b): b is IdeaBoard => Boolean(b && typeof b.id === 'string' && typeof b.name === 'string' && Array.isArray(b.columns)))
      .map(b => ({
        id: b.id,
        name: b.name.trim() || 'Board',
        columns: b.columns.length > 0
          ? b.columns
              .filter(c => c && typeof c.id === 'string' && typeof c.title === 'string')
              .map(c => ({ id: c.id, title: c.title.trim() || 'Column', ...(c.statusHint ? { statusHint: c.statusHint } : {}) }))
          : [{ id: 'col-1', title: 'Ideas' }],
        placements: b.placements && typeof b.placements === 'object' ? { ...b.placements } : {},
      }));
    if (validBoards.length === 0) return defaultProjectBoards();
    const activeBoardId = validBoards.some(b => b.id === parsed.activeBoardId)
      ? (parsed.activeBoardId as string)
      : validBoards[0].id;
    return { boards: validBoards, activeBoardId };
  } catch {
    return defaultProjectBoards();
  }
}

/**
 * Resolves which column a card belongs to on a given board.
 * On the primary (first) board, unplaced cards auto-map by statusHint or fall back to the first column.
 * On secondary boards, only cards explicitly placed on that board appear unless showAll is requested.
 */
export function resolveCardColumn(
  board: IdeaBoard,
  card: IdeaCard,
  isPrimaryBoard: boolean,
): string | null {
  if (board.columns.length === 0) return null;
  const colIds = new Set(board.columns.map(c => c.id));
  const explicit = board.placements[card.id];
  if (explicit && colIds.has(explicit)) return explicit;
  if (!isPrimaryBoard) return null;
  const byHint = board.columns.find(c => c.statusHint === card.frontmatter.status);
  return byHint ? byHint.id : board.columns[0].id;
}

/** Extracts clean Markdown body and raw frontmatter prefix from a note file. */
export function splitFrontmatter(raw: string): { frontmatterBlock: string; body: string } {
  const match = /^(---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$))/.exec(raw);
  if (!match) return { frontmatterBlock: '', body: raw };
  return { frontmatterBlock: match[1], body: raw.slice(match[1].length) };
}

/** Replaces only the Markdown body while faithfully preserving any YAML frontmatter. */
export function replaceNoteBody(raw: string, nextBody: string): string {
  const { frontmatterBlock } = splitFrontmatter(raw);
  if (!frontmatterBlock) return nextBody;
  const prefix = frontmatterBlock.endsWith('\n') ? frontmatterBlock : `${frontmatterBlock}\n`;
  return `${prefix}${nextBody}`;
}

export interface NoteTreeNode {
  name: string;
  path: string;
  kind: 'directory' | 'file';
  isCurrentProject: boolean;
  children: NoteTreeNode[];
}

/**
 * Builds a nested collapsible directory tree from flat NoteTreeEntry[],
 * filtering out internal config notes and sorting the active project FIRST.
 */
export function buildNoteTree(entries: NoteTreeEntry[], currentProjectId: string): NoteTreeNode[] {
  const filtered = entries.filter(e => !isInternalBoardNote(e.path));
  const rootNodes = new Map<string, NoteTreeNode>();
  const currentProjectPrefix = `projects/${currentProjectId}`;

  function ensureDir(segments: string[]): NoteTreeNode {
    let level = rootNodes;
    let current: NoteTreeNode | null = null;
    const acc: string[] = [];
    for (const seg of segments) {
      acc.push(seg);
      const fullPath = acc.join('/');
      let existing = level.get(seg);
      if (!existing) {
        existing = {
          name: seg,
          path: fullPath,
          kind: 'directory',
          isCurrentProject: fullPath === currentProjectPrefix,
          children: [],
        };
        level.set(seg, existing);
        if (current) current.children.push(existing);
      }
      current = existing;
      const nextMap = new Map<string, NoteTreeNode>();
      for (const child of existing.children) nextMap.set(child.name, child);
      level = nextMap;
    }
    return current!;
  }

  // Better: maintain a path -> node lookup so nested inserts never duplicate
  const byPath = new Map<string, NoteTreeNode>();
  const topLevel: NoteTreeNode[] = [];

  function getOrCreateDir(path: string): NoteTreeNode {
    const existing = byPath.get(path);
    if (existing) return existing;
    const parts = path.split('/');
    const name = parts[parts.length - 1] ?? path;
    const node: NoteTreeNode = {
      name,
      path,
      kind: 'directory',
      isCurrentProject: path === currentProjectPrefix,
      children: [],
    };
    byPath.set(path, node);
    if (parts.length === 1) {
      topLevel.push(node);
    } else {
      const parent = getOrCreateDir(parts.slice(0, -1).join('/'));
      parent.children.push(node);
    }
    return node;
  }

  // Suppress unused helper lint
  void ensureDir;

  for (const entry of filtered) {
    if (entry.kind === 'directory') {
      getOrCreateDir(entry.path);
    } else {
      const parts = entry.path.split('/');
      const name = parts[parts.length - 1] ?? entry.path;
      const fileNode: NoteTreeNode = {
        name,
        path: entry.path,
        kind: 'file',
        isCurrentProject: entry.path.startsWith(`${currentProjectPrefix}/`),
        children: [],
      };
      if (parts.length === 1) {
        topLevel.push(fileNode);
      } else {
        const parent = getOrCreateDir(parts.slice(0, -1).join('/'));
        parent.children.push(fileNode);
      }
    }
  }

  function sortNodes(nodes: NoteTreeNode[]): NoteTreeNode[] {
    nodes.sort((a, b) => {
      // Current project ALWAYS first
      if (a.isCurrentProject !== b.isCurrentProject) {
        return a.isCurrentProject ? -1 : 1;
      }
      // Directories before files
      if (a.kind !== b.kind) {
        return a.kind === 'directory' ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
    for (const node of nodes) {
      if (node.children.length > 0) sortNodes(node.children);
    }
    return nodes;
  }

  // Hoist `projects/${currentProjectId}` directly to top of the tree if inside `projects/`
  const projectsDir = topLevel.find(n => n.kind === 'directory' && n.path === 'projects');
  if (projectsDir) {
    const currIdx = projectsDir.children.findIndex(c => c.isCurrentProject);
    if (currIdx >= 0) {
      const [currProjNode] = projectsDir.children.splice(currIdx, 1);
      topLevel.unshift(currProjNode);
      if (projectsDir.children.length === 0) {
        const pIdx = topLevel.indexOf(projectsDir);
        if (pIdx >= 0) topLevel.splice(pIdx, 1);
      }
    }
  }

  return sortNodes(topLevel);
}
