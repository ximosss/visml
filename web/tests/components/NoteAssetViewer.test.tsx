import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { NoteAssetItem } from '../../src/lib/api';
import { I18nProvider } from '../../src/lib/i18n';
import { NoteAssetViewer } from '../../src/components/notebook/NoteAssetViewer';

const BASE_ASSET: NoteAssetItem = {
  path: 'projects/demo/notes/assets/loss-curve.png',
  project: 'demo',
  name: 'loss-curve.png',
  mime: 'image/png',
  size_bytes: 2048,
  mtime: 1700000000,
  referenced_by: ['projects/demo/notes/report.md', 'projects/demo/cards/idea-1.md'],
};

function renderViewer(overrides: Partial<Parameters<typeof NoteAssetViewer>[0]> = {}) {
  const props: Parameters<typeof NoteAssetViewer>[0] = {
    asset: BASE_ASSET,
    src: '/api/vis/v1/notes-assets/projects/demo/notes/assets/loss-curve.png',
    confirmingDelete: false,
    deleting: false,
    onCancelDelete: vi.fn(),
    onConfirmDelete: vi.fn(),
    onRequestDelete: vi.fn(),
    onOpenNote: vi.fn(),
    ...overrides,
  };
  const rendered = render(
    <I18nProvider locale="en" onChangeLocale={() => {}}>
      <NoteAssetViewer {...props} />
    </I18nProvider>,
  );
  return { ...rendered, props };
}

describe('NoteAssetViewer component', () => {
  it('displays metadata, natural image dimensions on load, and clickable backlinks', () => {
    const { props } = renderViewer();

    expect(screen.getByText('loss-curve.png')).toBeTruthy();
    expect(screen.getByText('2.0 KB')).toBeTruthy();
    expect(screen.getByText('image/png')).toBeTruthy();
    expect(screen.getByText('2 refs')).toBeTruthy();

    const img = screen.getByAltText('loss-curve.png') as HTMLImageElement;
    Object.defineProperty(img, 'naturalWidth', { value: 800, configurable: true });
    Object.defineProperty(img, 'naturalHeight', { value: 600, configurable: true });
    fireEvent.load(img);
    expect(screen.getByText('800 × 600 px')).toBeTruthy();

    fireEvent.click(screen.getByText('projects/demo/notes/report.md'));
    expect(props.onOpenNote).toHaveBeenCalledWith('projects/demo/notes/report.md');
  });

  it('shows unused state and delete trigger when referenced_by is empty', () => {
    const unusedAsset: NoteAssetItem = { ...BASE_ASSET, referenced_by: [] };
    const { props } = renderViewer({ asset: unusedAsset });

    expect(screen.getByText('Unused')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /delete image/i }));
    expect(props.onRequestDelete).toHaveBeenCalledTimes(1);
  });

  it('shows referenced delete confirmation banner and invokes confirm/cancel handlers', () => {
    const { props } = renderViewer({ confirmingDelete: true });

    expect(screen.getByText(/still referenced by 2 note/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    expect(props.onCancelDelete).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /delete image/i }));
    expect(props.onConfirmDelete).toHaveBeenCalledTimes(1);
  });
});
