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
  it('displays concise metadata, natural image dimensions on load, and clickable backlinks without duplicate header chrome', () => {
    const { props } = renderViewer();

    expect(screen.queryByText('loss-curve.png')).toBeNull();
    expect(screen.queryByText('image/png')).toBeNull();
    expect(screen.getByText('2.0 KB')).toBeTruthy();
    expect(screen.getByText('2 refs')).toBeTruthy();

    const img = screen.getByAltText('loss-curve.png') as HTMLImageElement;
    Object.defineProperty(img, 'naturalWidth', { value: 800, configurable: true });
    Object.defineProperty(img, 'naturalHeight', { value: 600, configurable: true });
    fireEvent.load(img);
    expect(screen.getByText('800 × 600 px')).toBeTruthy();

    fireEvent.click(screen.getByText('projects/demo/notes/report.md'));
    expect(props.onOpenNote).toHaveBeenCalledWith('projects/demo/notes/report.md');
  });

  it('shows concise unused status without duplicate delete button or empty backlinks box', () => {
    const unusedAsset: NoteAssetItem = { ...BASE_ASSET, referenced_by: [] };
    renderViewer({ asset: unusedAsset });

    expect(screen.getByText('Unused')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /delete image/i })).toBeNull();
    expect(screen.queryByText(/referenced by/i)).toBeNull();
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
