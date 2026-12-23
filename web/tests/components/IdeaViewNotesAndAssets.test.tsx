import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Api, IdeaSnapshot, NoteAssetItem, NoteFile, NoteListItem } from '../../src/lib/api';
import { I18nProvider } from '../../src/lib/i18n';
import { OpenTabContext, type OpenTabApi } from '../../src/lib/openTab';
import { StandaloneNoteTab } from '../../src/components/notebook/NoteDocumentPane';
import { IdeaView } from '../../src/features/idea/IdeaView';
import { ThoughtBlockPeek } from '../../src/features/idea/ThoughtBlockPeek';
import type { ThoughtBlock } from '../../src/lib/thoughtBlocks';

function makeMockApi() {
  const notesStore = new Map<string, NoteFile>([
    [
      'projects/p1/notes/report.md',
      {
        path: 'projects/p1/notes/report.md',
        hash: 'h1',
        text: '---\nproject: p1\n---\n\n# Report\n\n![Loss](assets/old.png)\n',
        frontmatter: { project: 'p1' },
        body: '# Report\n\n![Loss](assets/old.png)\n',
        parse_error: null,
      },
    ],
    [
      'projects/p2/notes/other.md',
      {
        path: 'projects/p2/notes/other.md',
        hash: 'h2',
        text: '# Other Project Note\n',
        frontmatter: { project: 'p2' },
        body: '# Other Project Note\n',
        parse_error: null,
      },
    ],
  ]);

  let assetsStore: NoteAssetItem[] = [
    {
      path: 'projects/p1/notes/assets/old.png',
      project: 'p1',
      name: 'old.png',
      mime: 'image/png',
      size_bytes: 512,
      mtime: 1700000000,
      referenced_by: ['projects/p1/notes/report.md'],
    },
  ];

  const writeNote = vi.fn(async (path: string, text: string, expectedHash?: string | null) => {
    const existing = notesStore.get(path);
    if (existing && expectedHash !== undefined && expectedHash !== existing.hash) {
      throw new Error(`409 Conflict: expected ${existing.hash}, got ${expectedHash}`);
    }
    const next: NoteFile = {
      path,
      hash: `h-${Date.now()}-${Math.random()}`,
      text,
      frontmatter: { project: path.split('/')[1] ?? 'p1' },
      body: text,
      parse_error: null,
    };
    notesStore.set(path, next);
    return next;
  });

  const renameNoteAsset = vi.fn(async (oldPath: string, newPath: string) => {
    const found = assetsStore.find(a => a.path === oldPath);
    if (!found) throw new Error('Asset not found');
    const newName = newPath.split('/').pop() ?? newPath;
    assetsStore = assetsStore.map(a =>
      a.path === oldPath ? { ...a, path: newPath, name: newName } : a,
    );
    const updatedNotes: string[] = [];
    for (const [nPath, note] of notesStore.entries()) {
      if (note.text.includes('assets/old.png')) {
        const nextText = note.text.replaceAll('assets/old.png', `assets/${newName}`);
        notesStore.set(nPath, { ...note, hash: `h-rewritten`, text: nextText, body: nextText });
        updatedNotes.push(nPath);
      }
    }
    return { path: newPath, old_path: oldPath, updated_notes: updatedNotes };
  });

  const deleteNoteAsset = vi.fn(async (path: string) => {
    assetsStore = assetsStore.filter(a => a.path !== path);
    return { path, deleted: true };
  });

  const api = {
    listNotes: vi.fn(async (): Promise<NoteListItem[]> =>
      Array.from(notesStore.values()).map(n => ({
        path: n.path,
        hash: n.hash,
        frontmatter: n.frontmatter,
        parse_error: null,
      })),
    ),
    listNoteAssets: vi.fn(async (): Promise<NoteAssetItem[]> => [...assetsStore]),
    readNote: vi.fn(async (path: string) => {
      const note = notesStore.get(path);
      if (!note) throw new Error(`Not found: ${path}`);
      return note;
    }),
    writeNote,
    renameNoteAsset,
    deleteNoteAsset,
    uploadNoteAsset: vi.fn(async (_file: Blob, opts?: { notePath?: string }) => {
      const uploadedPath = `${(opts?.notePath ?? 'projects/p1/notes/report.md').split('/').slice(0, -1).join('/')}/assets/uploaded123.png`;
      assetsStore = [
        ...assetsStore,
        {
          path: uploadedPath,
          project: 'p1',
          name: 'uploaded123.png',
          mime: 'image/png',
          size_bytes: 64,
          mtime: 1700000001,
          referenced_by: [],
        },
      ];
      return {
        path: uploadedPath,
        relative_path: 'assets/uploaded123.png',
        sha256: 'abc',
        mime: 'image/png',
        size_bytes: 64,
      };
    }),
    noteAssetUrl: (path: string) => `/api/vis/v1/notes-assets/${path}`,
    searchAllNotes: vi.fn(async () => []),
    createIdea: vi.fn(async (project: string, payload: { title: string }) => ({
      id: 'idea-new',
      path: `projects/${project}/cards/idea-new.md`,
      hash: 'h-idea-new',
      frontmatter: { id: 'idea-new', project, title: payload.title, status: 'idea' },
    })),
    setIdeaStatus: vi.fn(async () => ({})),
  } as unknown as Api;

  return { api, writeNote, renameNoteAsset, deleteNoteAsset };
}

const EMPTY_LINEAGE = { nodes: [], edges: [], orphan_runs: [] };

const EMPTY_SNAPSHOT: IdeaSnapshot = {
  project: 'p1',
  revision: '1',
  cards: [],
  lineage: EMPTY_LINEAGE,
  files: [],
};

describe('IdeaView Notes & Image Asset Manager regressions', () => {
  it('clears asset viewer when creating a new note or switching projects, and renames/deletes assets cleanly', async () => {
    const { api, renameNoteAsset, deleteNoteAsset } = makeMockApi();

    const { rerender } = render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <IdeaView
          api={api}
          projectId="p1"
          projects={[
            { id: 'p1', name: 'Project 1', last_opened_at: null },
            { id: 'p2', name: 'Project 2', last_opened_at: null },
          ]}
          initialNotePath="projects/p1/notes/report.md"
          snapshot={EMPTY_SNAPSHOT}
          groups={[]}
          onRefresh={() => {}}
          onOpenGroupInRuns={() => {}}
          onVisLink={() => {}}
        />
      </I18nProvider>,
    );

    // Wait for Notes tab + report.md + asset tree item to render
    expect(await screen.findByText('old.png')).toBeTruthy();

    // Open image asset viewer
    fireEvent.click(screen.getByText('old.png'));
    expect(await screen.findByAltText('old.png')).toBeTruthy();

    // Rename image asset via sidebar rename button (no duplicate rename button in top bar)
    const renameButtons = screen.getAllByRole('button', { name: 'Rename image' });
    expect(renameButtons.length).toBe(1);
    fireEvent.click(renameButtons[0]);
    const renameInput = screen.getByPlaceholderText('New filename…');
    fireEvent.change(renameInput, { target: { value: 'loss-curve' } });
    fireEvent.submit(renameInput.closest('form')!);

    await waitFor(() => {
      expect(renameNoteAsset).toHaveBeenCalledWith(
        'projects/p1/notes/assets/old.png',
        'projects/p1/notes/assets/loss-curve.png',
        true,
      );
    });
    expect(await screen.findByAltText('loss-curve.png')).toBeTruthy();

    // Creating a new note while viewing an asset MUST exit asset viewer and open the new note
    fireEvent.click(screen.getByRole('button', { name: 'New note' }));
    const pathInput = await screen.findByDisplayValue('projects/p1/notes/note.md');
    fireEvent.change(pathInput, { target: { value: 'projects/p1/notes/fresh.md' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => {
      expect(screen.queryByAltText('loss-curve.png')).toBeNull();
    });

    // Re-select asset, then switch projectId -> asset viewer MUST reset instead of leaking p1 asset into p2
    fireEvent.click(await screen.findByText('loss-curve.png'));
    expect(await screen.findByAltText('loss-curve.png')).toBeTruthy();

    rerender(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <IdeaView
          api={api}
          projectId="p2"
          projects={[
            { id: 'p1', name: 'Project 1', last_opened_at: null },
            { id: 'p2', name: 'Project 2', last_opened_at: null },
          ]}
          snapshot={{ project: 'p2', revision: '1', cards: [], lineage: EMPTY_LINEAGE, files: [] }}
          groups={[]}
          onRefresh={() => {}}
          onOpenGroupInRuns={() => {}}
          onVisLink={() => {}}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByAltText('loss-curve.png')).toBeNull();
    });

    // Switch back to p1 and delete asset with confirmation banner
    rerender(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <IdeaView
          api={api}
          projectId="p1"
          projects={[
            { id: 'p1', name: 'Project 1', last_opened_at: null },
            { id: 'p2', name: 'Project 2', last_opened_at: null },
          ]}
          snapshot={EMPTY_SNAPSHOT}
          groups={[]}
          onRefresh={() => {}}
          onOpenGroupInRuns={() => {}}
          onVisLink={() => {}}
        />
      </I18nProvider>,
    );

    fireEvent.click(await screen.findByText('loss-curve.png'));
    expect(await screen.findByAltText('loss-curve.png')).toBeTruthy();
    const deleteButtons = screen.getAllByRole('button', { name: 'Delete image' });
    fireEvent.click(deleteButtons[deleteButtons.length - 1]);
    // Confirm in the red confirmation banner
    const confirmButtons = await screen.findAllByRole('button', { name: 'Delete image' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => {
      expect(deleteNoteAsset).toHaveBeenCalledWith('projects/p1/notes/assets/loss-curve.png');
    });
  });

  it('hides frontmatter in editor, saves silently without a Save button, omits redundant sidebar label, and opens notes in new tabs', async () => {
    const { api, writeNote } = makeMockApi();
    const openTab = vi.fn();
    const tabsApi: OpenTabApi = {
      open: openTab,
      href: (target, title) => `#tab/${target.kind}/${title}`,
      isCurrent: () => false,
    };

    const { container } = render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <OpenTabContext.Provider value={tabsApi}>
          <IdeaView
            api={api}
            projectId="p1"
            projects={[{ id: 'p1', name: 'Project 1', last_opened_at: null }]}
            initialNotePath="projects/p1/notes/report.md"
            snapshot={EMPTY_SNAPSHOT}
            groups={[]}
            onRefresh={() => {}}
            onOpenGroupInRuns={() => {}}
            onVisLink={() => {}}
          />
        </OpenTabContext.Provider>
      </I18nProvider>,
    );

    expect(await screen.findByText('old.png')).toBeTruthy();

    // Sidebar omits redundant "Notes" heading while keeping New note & New folder
    const sidebar = container.querySelector('aside')!;
    expect(sidebar.textContent).not.toContain('Notes');

    // Notes tab omits redundant count
    expect(screen.getByRole('tab', { name: 'Notes' })).toBeTruthy();

    // Default reading mode exposes normal-labeled ghost Edit & Split (no Preview toggle, no Save/Copy/Image buttons)
    expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy Markdown' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Image' })).toBeNull();
    const editBtn = screen.getByRole('button', { name: 'Edit' });
    const splitBtn = screen.getByRole('button', { name: 'Split' });
    expect(editBtn.textContent).toBe('Edit');
    expect(splitBtn.textContent).toBe('Split');

    // Sidebar Open in tab button opens the note as a tab target
    const openButtons = screen.getAllByRole('link', { name: 'Open in tab' });
    fireEvent.click(openButtons[0]);
    expect(openTab).toHaveBeenCalledWith(
      { kind: 'note', path: 'projects/p1/notes/report.md' },
      'report.md',
    );

    // Enter Edit mode -> frontmatter is hidden, typing shows NO pop-in Save button, Done flushes with frontmatter intact
    fireEvent.click(editBtn);
    const editor = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(editor).toBeTruthy();
    expect(editor.value).not.toContain('project: p1');
    expect(editor.value).toContain('# Report');

    fireEvent.change(editor, { target: { value: '# Report\n\nUpdated body\n' } });
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();

    // Clicking Done returns to reading mode and silently flushes edits preserving YAML frontmatter
    const doneBtn = screen.getByRole('button', { name: 'Done' });
    expect(doneBtn.textContent).toBe('Done');
    fireEvent.click(doneBtn);
    await waitFor(() => {
      expect(writeNote).toHaveBeenCalledWith(
        'projects/p1/notes/report.md',
        '---\nproject: p1\n---\n\n# Report\n\nUpdated body\n',
        'h1',
      );
    });
    expect(container.querySelector('textarea')).toBeNull();

    // StandaloneNoteTab supports full reading + editing in a dedicated tab
    const { container: tabContainer } = render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <StandaloneNoteTab api={api} projectId="p1" notePath="projects/p1/notes/report.md" />
      </I18nProvider>,
    );
    expect(await screen.findByText('Updated body')).toBeTruthy();
    const tabEditButtons = screen.getAllByRole('button', { name: 'Edit' });
    fireEvent.click(tabEditButtons[tabEditButtons.length - 1]);
    const tabEditor = tabContainer.querySelector('textarea') as HTMLTextAreaElement;
    expect(tabEditor).toBeTruthy();
    expect(tabEditor.value).not.toContain('project: p1');
  });

  it('uploading an image refreshes sidebar assets without clobbering the inserted Markdown link', async () => {
    const { api } = makeMockApi();

    const { container } = render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <IdeaView
          api={api}
          projectId="p1"
          projects={[{ id: 'p1', name: 'Project 1', last_opened_at: null }]}
          initialNotePath="projects/p1/notes/report.md"
          snapshot={EMPTY_SNAPSHOT}
          groups={[]}
          onRefresh={() => {}}
          onOpenGroupInRuns={() => {}}
          onVisLink={() => {}}
        />
      </I18nProvider>,
    );

    expect(await screen.findByText('old.png')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Split' }));
    const editor = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(editor).toBeTruthy();

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'fresh-plot.png', { type: 'image/png' });
    fireEvent.change(fileInput, { target: { files: [pngFile] } });

    await waitFor(() => {
      expect(editor.value).toContain('![fresh-plot](assets/uploaded123.png)');
    });
    expect(await screen.findByText('uploaded123.png')).toBeTruthy();
    // Wait past a microtask/tick to confirm background asset refresh does NOT overwrite the draft
    await new Promise(r => setTimeout(r, 30));
    expect(editor.value).toContain('![fresh-plot](assets/uploaded123.png)');
  });

  it('StandaloneNoteTab refreshes on refreshKey updates, shows Card title instead of UUID filename, and ignores Ctrl+E on macOS / Shift+V', async () => {
    let remoteText = '---\nid: idea-abc123\nproject: p1\ntitle: Warmup Schedule Card\nstatus: doing\n---\n\nInitial body';
    let remoteHash = 'h1';
    const api = {
      readNote: vi.fn(async (path: string) => ({
        path,
        hash: remoteHash,
        text: remoteText,
        frontmatter: { id: 'idea-abc123', project: 'p1', title: 'Warmup Schedule Card', status: 'doing' },
        body: remoteText.split('---\n\n')[1] ?? '',
        parse_error: null,
      })),
      writeNote: vi.fn(async (path: string, text: string) => {
        remoteText = text;
        remoteHash = 'h2';
        return {
          path,
          hash: remoteHash,
          text,
          frontmatter: { id: 'idea-abc123', project: 'p1', title: 'Warmup Schedule Card', status: 'doing' },
          body: text.split('---\n\n')[1] ?? '',
          parse_error: null,
        };
      }),
    } as unknown as Api;

    const origPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
    try {
      const { container, rerender } = render(
        <I18nProvider locale="en" onChangeLocale={() => {}}>
          <StandaloneNoteTab
            api={api}
            projectId="p1"
            notePath="projects/p1/cards/idea-abc123.md"
            refreshKey="rev-1"
          />
        </I18nProvider>,
      );

      // Header displays human-readable Card title instead of raw UUID filename
      expect(await screen.findByText('Initial body')).toBeTruthy();
      expect(screen.queryByText('idea-abc123.md')).toBeNull();
      expect(screen.getAllByText('Warmup Schedule Card').length).toBeGreaterThanOrEqual(1);

      // External update + refreshKey bump updates the standalone tab cleanly
      remoteText = '---\nid: idea-abc123\nproject: p1\ntitle: Warmup Schedule Card\nstatus: doing\n---\n\nAgent updated body';
      remoteHash = 'h-agent';
      rerender(
        <I18nProvider locale="en" onChangeLocale={() => {}}>
          <StandaloneNoteTab
            api={api}
            projectId="p1"
            notePath="projects/p1/cards/idea-abc123.md"
            refreshKey="rev-2"
          />
        </I18nProvider>,
      );
      expect(await screen.findByText('Agent updated body')).toBeTruthy();

      // Enter Edit mode; macOS Ctrl+E and Cmd+Shift+V must NOT leave Edit mode or toggle Split
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      expect(container.querySelector('textarea')).toBeTruthy();
      fireEvent.keyDown(window, { key: 'e', ctrlKey: true });
      expect(container.querySelector('textarea')).toBeTruthy();
      fireEvent.keyDown(window, { key: 'v', metaKey: true, shiftKey: true });
      expect(screen.queryByRole('separator')).toBeNull();
    } finally {
      Object.defineProperty(navigator, 'platform', { value: origPlatform, configurable: true });
    }
  });

  it('flushes dirty note edits before resetting when switching projects', async () => {
    const { api, writeNote } = makeMockApi();

    const { container, rerender } = render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <IdeaView
          api={api}
          projectId="p1"
          projects={[
            { id: 'p1', name: 'Project 1', last_opened_at: null },
            { id: 'p2', name: 'Project 2', last_opened_at: null },
          ]}
          initialNotePath="projects/p1/notes/report.md"
          snapshot={EMPTY_SNAPSHOT}
          groups={[]}
          onRefresh={() => {}}
          onOpenGroupInRuns={() => {}}
          onVisLink={() => {}}
        />
      </I18nProvider>,
    );

    expect(await screen.findByText('old.png')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const editor = container.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '# Report\n\nSaved before project switch\n' } });

    rerender(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <IdeaView
          api={api}
          projectId="p2"
          projects={[
            { id: 'p1', name: 'Project 1', last_opened_at: null },
            { id: 'p2', name: 'Project 2', last_opened_at: null },
          ]}
          snapshot={{ project: 'p2', revision: '1', cards: [], lineage: EMPTY_LINEAGE, files: [] }}
          groups={[]}
          onRefresh={() => {}}
          onOpenGroupInRuns={() => {}}
          onVisLink={() => {}}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(writeNote).toHaveBeenCalledWith(
        'projects/p1/notes/report.md',
        '---\nproject: p1\n---\n\n# Report\n\nSaved before project switch\n',
        'h1',
      );
    });
  });

  it('ThoughtBlockPeek flushes dirty edits before Open in tab and exposes legacy hypothesis/conclusion + review bar', async () => {
    const events: string[] = [];
    let releaseUpdate!: () => void;
    const cardPath = 'projects/p1/cards/idea-legacy.md';
    const cardFile: NoteFile = {
      path: cardPath,
      hash: 'c1',
      text: '---\nid: idea-legacy\nproject: p1\ntitle: Legacy Card\nstatus: doing\nhypothesis: Old hyp\nconclusion: Verified +5%\n---\n\nBody text',
      frontmatter: {
        id: 'idea-legacy',
        project: 'p1',
        title: 'Legacy Card',
        status: 'doing',
        hypothesis: 'Old hyp',
        conclusion: 'Verified +5%',
      },
      body: '\nBody text',
      parse_error: null,
    };
    const api = {
      readNote: vi.fn(async () => cardFile),
      updateIdea: vi.fn(async (req: { patch: Record<string, unknown> }) => {
        events.push('updateIdea:start');
        await new Promise<void>(resolve => { releaseUpdate = resolve; });
        events.push('updateIdea:done');
        return {
          ...cardFile,
          hash: 'c2',
          frontmatter: { ...cardFile.frontmatter, ...req.patch },
        };
      }),
      writeNote: vi.fn(async () => cardFile),
    } as unknown as Api;

    const openTab = vi.fn(() => { events.push('openTab'); });
    const onClose = vi.fn(() => { events.push('onClose'); });
    const onChanged = vi.fn();
    const tabsApi: OpenTabApi = {
      open: openTab,
      href: (_target, title) => `#tab/${title}`,
      isCurrent: () => false,
    };

    const block: ThoughtBlock = {
      key: JSON.stringify([cardPath, 'idea-legacy']),
      code: 'THO-01',
      stage: 'active',
      parentKey: null,
      childKeys: [],
      card: {
        id: 'idea-legacy',
        path: cardPath,
        draft_scope: 'scope',
        hash: 'c1',
        source_project: 'p1',
        cross_project: false,
        frontmatter: {
          id: 'idea-legacy',
          project: 'p1',
          title: 'Legacy Card',
          status: 'doing',
          hypothesis: 'Old hyp',
          conclusion: 'Verified +5%',
          groups: [],
          runs: [],
          related_cards: [],
          related_notes: [],
          parent: null,
          target_steps: null,
        },
        references: [],
        runs: [],
        related_cards: [],
        related_notes: [],
        progress: { run_count: 0, status_counts: {}, known_target_count: 0, runs: [], fraction: null },
        issues: [],
      },
    };

    render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <OpenTabContext.Provider value={tabsApi}>
          <ThoughtBlockPeek
            api={api}
            block={block}
            allBlocks={[block]}
            groups={[]}
            onClose={onClose}
            onSelectBlock={() => {}}
            onOpenNote={() => {}}
            onChanged={onChanged}
            onOpenGroupInRuns={() => {}}
            onVisLink={() => {}}
          />
        </OpenTabContext.Provider>
      </I18nProvider>,
    );

    // Legacy hypothesis & conclusion are visible & editable, and review bar appears for doing+conclusion
    expect(await screen.findByDisplayValue('Old hyp')).toBeTruthy();
    expect(screen.getByDisplayValue('Verified +5%')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Accept & conclude' })).toBeTruthy();

    // Edit title, then immediately click Open in tab -> MUST wait for updateIdea to finish BEFORE opening tab
    const titleInput = screen.getByDisplayValue('Legacy Card');
    fireEvent.change(titleInput, { target: { value: 'Renamed Legacy Card' } });
    fireEvent.click(screen.getByRole('link', { name: 'Open in tab' }));

    await waitFor(() => expect(events).toEqual(['updateIdea:start']));
    expect(openTab).not.toHaveBeenCalled();

    releaseUpdate();
    await waitFor(() => expect(events).toEqual(['updateIdea:start', 'updateIdea:done', 'openTab', 'onClose']));
    expect(openTab).toHaveBeenCalledWith(
      { kind: 'note', path: cardPath },
      'Renamed Legacy Card',
    );
    expect(onChanged).toHaveBeenCalled();
  });
});
