import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { LiveMarkdownEditor, splitMarkdownBlocks } from '../../src/components/notebook/LiveMarkdownEditor';

describe('LiveMarkdownEditor component', () => {
  it('keeps multi-line $$ and \\[ display math blocks intact when splitting', () => {
    const md = [
      '# Title',
      '',
      '$$',
      'a = b + c',
      '',
      'd = e + f',
      '$$',
      '',
      '\\[',
      'x = 1',
      '\\]',
      '',
      '- [ ] First task',
      '- [x] Second task',
    ].join('\n');

    const blocks = splitMarkdownBlocks(md);
    expect(blocks).toHaveLength(4);
    expect(blocks[1]).toContain('a = b + c\n\nd = e + f');
    expect(blocks[2]).toContain('x = 1');
  });

  it('toggles GFM checkboxes directly in preview and edits blocks inline on click', () => {
    const onChange = vi.fn();
    const onVisLink = vi.fn();
    const md = '# Heading\n\n- [ ] Check reward\n- [x] Done\n\nLink to [run](vis://p/run/r1)';

    const { container } = render(
      <LiveMarkdownEditor value={md} onChange={onChange} onVisLink={onVisLink} />,
    );

    // Clicking vis:// link fires onVisLink without entering edit mode
    fireEvent.click(screen.getByText('run'));
    expect(onVisLink).toHaveBeenCalledWith('vis://p/run/r1');
    expect(container.querySelector('textarea')).toBeNull();

    // Clicking first checkbox toggles [ ] -> [x]
    const checkboxes = container.querySelectorAll('input[type="checkbox"]');
    expect(checkboxes.length).toBe(2);
    fireEvent.click(checkboxes[0]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]).toContain('- [x] Check reward');

    // Clicking heading opens inline textarea, Escape closes back to preview
    fireEvent.click(screen.getByText('Heading'));
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    expect(textarea.value).toBe('# Heading');

    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(container.querySelector('textarea')).toBeNull();
  });
});
