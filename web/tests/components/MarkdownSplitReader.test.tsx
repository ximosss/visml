import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '../../src/lib/i18n';
import { MarkdownSplitReader } from '../../src/components/notebook/MarkdownSplitReader';
import { NoteMetaChips } from '../../src/components/notebook/NoteDocumentPane';

function wrap(ui: React.ReactElement) {
  return (
    <I18nProvider locale="en" onChangeLocale={() => {}}>
      {ui}
    </I18nProvider>
  );
}

describe('MarkdownSplitReader component', () => {
  it('renders KaTeX math, safe relative & HTML images, clean preview without bloated frontmatter box, and intercepts vis:// links', () => {
    const onVisLink = vi.fn();
    const raw = [
      '---',
      'project: demo',
      'status: doing',
      'tags: rl, math',
      '---',
      '',
      '# Loss Analysis',
      '',
      'Inline $Z^J_V$ and currency $100 to $200.',
      '',
      '$$',
      '\\mathcal{L}(\\theta) = \\frac{1}{N} \\sum_i x_i',
      '$$',
      '',
      '![Curve](assets/loss.png "Step 10")',
      '',
      '<img src="assets/html-plot.png" width="320" alt="HTMLPlot" />',
      '<img src="assets/bad.svg" onerror="alert(1)" alt="BlockedSVG" />',
      '',
      'See [Run 1](vis://demo/run/r1).',
      '',
      '## Next Steps',
    ].join('\n');

    const { container } = render(
      wrap(
        <>
          <NoteMetaChips rawText={raw} />
          <MarkdownSplitReader
            value={raw}
            rawText={raw}
            notePath="projects/demo/notes/report.md"
            mode="preview"
            onChange={() => {}}
            onVisLink={onVisLink}
          />
        </>,
      ),
    );

    // Compact metadata chips render in header strip (status dot+value, tags)
    expect(screen.getByText('doing')).toBeTruthy();
    expect(screen.getByText('tags:')).toBeTruthy();
    // No bloated "status:" label inside preview body
    expect(screen.queryByText('status:')).toBeNull();

    // KaTeX rendered inline & display
    expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2);
    expect(container.querySelectorAll('.nb-math-block').length).toBe(1);
    expect(container.textContent).toContain('$100 to $200');

    // Resolved Markdown & raw HTML images, blocked SVG
    const imgs = Array.from(container.querySelectorAll('img'));
    expect(imgs.map(el => el.getAttribute('src'))).toEqual([
      '/api/vis/v1/notes-assets/projects/demo/notes/assets/loss.png',
      '/api/vis/v1/notes-assets/projects/demo/notes/assets/html-plot.png',
    ]);
    expect(container.textContent).toContain('[Image: BlockedSVG]');

    // Floating TOC outline appears for >1 headings
    const nav = screen.getByRole('navigation');
    expect(nav.querySelectorAll('button').length).toBe(2);

    // vis:// link delegates to onVisLink
    fireEvent.click(screen.getByText('Run 1'));
    expect(onVisLink).toHaveBeenCalledWith('vis://demo/run/r1');
  });

  it('renders body-less card frontmatter summary cleanly via rawText', () => {
    const raw = [
      '---',
      'title: Reward shaping hypothesis',
      'hypothesis: KL penalty stabilizes PPO',
      'conclusion: +12% eval accuracy',
      '---',
      '',
    ].join('\n');

    render(
      wrap(
        <MarkdownSplitReader
          value=""
          rawText={raw}
          notePath="projects/demo/cards/idea-1.md"
          mode="preview"
          onChange={() => {}}
        />,
      ),
    );

    expect(screen.getByText('Reward shaping hypothesis')).toBeTruthy();
    expect(screen.getByText('KL penalty stabilizes PPO')).toBeTruthy();
    expect(screen.getByText('+12% eval accuracy')).toBeTruthy();
  });

  it('keeps Idea card title visible in preview even after body text is added without duplicating an existing H1', () => {
    const raw = [
      '---',
      'id: idea-1',
      'project: demo',
      'title: Reward shaping hypothesis',
      '---',
      '',
      'First note paragraph.',
    ].join('\n');

    const { rerender } = render(
      wrap(
        <MarkdownSplitReader
          value="First note paragraph."
          rawText={raw}
          notePath="projects/demo/cards/idea-1.md"
          mode="preview"
          onChange={() => {}}
        />,
      ),
    );

    expect(screen.getByRole('heading', { level: 1, name: 'Reward shaping hypothesis' })).toBeTruthy();
    expect(screen.getByText('First note paragraph.')).toBeTruthy();

    rerender(
      wrap(
        <MarkdownSplitReader
          value={'# Custom Body Heading\n\nBody text.'}
          rawText={raw}
          notePath="projects/demo/cards/idea-1.md"
          mode="preview"
          onChange={() => {}}
        />,
      ),
    );
    expect(screen.queryByRole('heading', { level: 1, name: 'Reward shaping hypothesis' })).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Custom Body Heading' })).toBeTruthy();
  });

  it('renders single-pane edit and split mode without redundant sub-header chrome and supports Cmd+S + image upload', async () => {
    const onChange = vi.fn();
    const onSave = vi.fn();
    const onUploadImage = vi.fn(async () => ({
      path: 'projects/demo/notes/assets/abc123.png',
      relative_path: 'assets/abc123.png',
    }));
    const body = '# Title\nBody';

    const { container, rerender } = render(
      wrap(
        <MarkdownSplitReader
          value={body}
          notePath="projects/demo/notes/report.md"
          mode="edit"
          onChange={onChange}
          onSave={onSave}
          onUploadImage={onUploadImage}
        />,
      ),
    );

    expect(screen.queryByText('Markdown')).toBeNull();
    expect(screen.queryByText('Preview')).toBeNull();
    expect(screen.queryByText('Sync')).toBeNull();
    expect(screen.queryByText(/lines/)).toBeNull();

    rerender(
      wrap(
        <MarkdownSplitReader
          value={body}
          notePath="projects/demo/notes/report.md"
          mode="split"
          onChange={onChange}
          onSave={onSave}
          onUploadImage={onUploadImage}
        />,
      ),
    );

    expect(screen.queryByText('Markdown')).toBeNull();
    expect(screen.queryByText('Preview')).toBeNull();
    expect(screen.queryByText('Sync')).toBeNull();
    expect(screen.queryByText(/lines/)).toBeNull();

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    textarea.selectionStart = 0;
    textarea.selectionEnd = 0;

    fireEvent.keyDown(textarea, { key: 's', metaKey: true });
    expect(onSave).toHaveBeenCalledTimes(1);

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'loss curve.png', { type: 'image/png' });
    fireEvent.change(fileInput, { target: { files: [pngFile] } });

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    const updated = onChange.mock.calls[0][0] as string;
    expect(updated).toContain('![loss curve](assets/abc123.png)');
  });

  it('does not inject uploaded image into a different note if notePath switches mid-upload', async () => {
    const onChange = vi.fn();
    let resolveUpload!: (res: { path: string; relative_path: string }) => void;
    const onUploadImage = vi.fn(
      () => new Promise<{ path: string; relative_path: string }>(resolve => {
        resolveUpload = resolve;
      }),
    );

    const { container, rerender } = render(
      wrap(
        <MarkdownSplitReader
          value="# Note A"
          notePath="projects/demo/notes/a.md"
          mode="split"
          onChange={onChange}
          onUploadImage={onUploadImage}
        />,
      ),
    );

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' });
    fireEvent.change(fileInput, { target: { files: [file] } });

    rerender(
      wrap(
        <MarkdownSplitReader
          value="# Note B"
          notePath="projects/demo/notes/b.md"
          mode="split"
          onChange={onChange}
          onUploadImage={onUploadImage}
        />,
      ),
    );

    resolveUpload({ path: 'projects/demo/notes/assets/a.png', relative_path: 'assets/a.png' });
    await waitFor(() => expect(onUploadImage).toHaveBeenCalledTimes(1));
    await new Promise(r => setTimeout(r, 20));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('shows upload error banner and clears it when switching notes', async () => {
    const onUploadImage = vi.fn(async () => {
      throw new Error('Unsupported SVG image');
    });

    const { container, rerender } = render(
      wrap(
        <MarkdownSplitReader
          value="# Note A"
          notePath="projects/demo/notes/a.md"
          mode="split"
          onChange={() => {}}
          onUploadImage={onUploadImage}
        />,
      ),
    );

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' });
    fireEvent.change(fileInput, { target: { files: [file] } });

    expect(await screen.findByText('Unsupported SVG image')).toBeTruthy();

    rerender(
      wrap(
        <MarkdownSplitReader
          value="# Note B"
          notePath="projects/demo/notes/b.md"
          mode="split"
          onChange={() => {}}
          onUploadImage={onUploadImage}
        />,
      ),
    );
    await waitFor(() => {
      expect(screen.queryByText('Unsupported SVG image')).toBeNull();
    });
  });
});
