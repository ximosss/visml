import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Api, IdeaSnapshot, NoteAssetItem, NoteFile, NoteListItem } from '../../src/lib/api';
import { I18nProvider } from '../../src/lib/i18n';
import { IdeaView } from '../../src/features/idea/IdeaView';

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

    // Rename image asset via header pencil button
    const renameButtons = screen.getAllByRole('button', { name: 'Rename image' });
    fireEvent.click(renameButtons[renameButtons.length - 1]);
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
});
