const test = require('node:test');
const assert = require('node:assert/strict');
const { renderMarkdownToHtml, resolveMarkdownImageSrc } = require('../.test-build/lib/markdown.js');
const { extractMarkdownHeadings } = require('../.test-build/lib/markdownOutline.js');

test('renders inline and multi-line display KaTeX math inside bullets without italic mangling', () => {
  const md = [
    '- **Non-stationary stabilization**: L2-normalize joint tokens $Z^J$ and codebook vectors before nearest-neighbor lookup to produce quantized tokens $Z^J_V$.',
    '- **Composite Loss**:',
    '  $$\\mathcal{L}_r = \\lambda (\\mathcal{L}_{ecg} + \\mathcal{L}_{ppg}) + (1 - \\lambda)\\mathcal{L}_{cb},',
    '  \\quad \\mathcal{L}_{cb} = |\\ell_2(Z^J) - \\ell_2(Z^J_V)|_2^2$$',
    '- Export discrete token indices $Y$ as supervision targets.',
  ].join('\n');

  const html = renderMarkdownToHtml(md);
  assert.match(html, /class="katex"/);
  assert.match(html, /class="katex-display"/);
  assert.match(html, /class="nb-math-(?:block|display)"/);
  // Raw $$ delimiters and mangled <em> tags from underscores must not appear.
  assert.ok(!html.includes('$$'), 'display $$ delimiters should be rendered');
  assert.ok(!html.includes('$Z^J$'), 'inline $Z^J$ should be rendered');
  assert.ok(!html.includes('$Z^J_V$'), 'inline $Z^J_V$ should be rendered');
  assert.ok(!html.includes('<em>'), 'underscores inside math must not become <em>');
});

test('renders standalone block $$, LaTeX \\[...\\], and \\(...\\) delimiters', () => {
  const md = [
    'Inline paren: \\(\\alpha + \\beta_i\\).',
    '',
    '$$',
    '\\sum_{i=1}^n x_i = \\mu',
    '$$',
    '',
    '\\[',
    '\\nabla_\\theta J(\\theta) = 0',
    '\\]',
  ].join('\n');

  const html = renderMarkdownToHtml(md);
  assert.match(html, /class="katex"/);
  assert.equal((html.match(/class="nb-math-block"/g) || []).length, 2);
  assert.ok(!html.includes('\\('));
  assert.ok(!html.includes('\\['));
});

test('preserves code spans, fenced code blocks, and currency dollar signs untouched', () => {
  const md = [
    'Use `$Z^J$` and `$$a+b$$` inside code.',
    '',
    '```latex',
    '$$E = mc^2$$',
    '```',
    '',
    'Pricing: $100 and $200, range $5-$10, and escaped \\$50 for $x^2$.',
    '',
    'Pricing + inline code: $100 and $200, code `$Z^J$`, and LaTeX \\(E = mc^2\\).',
  ].join('\n');

  const html = renderMarkdownToHtml(md);
  assert.match(html, /<code>\$Z\^J\$<\/code>/);
  assert.match(html, /<code>\$\$a\+b\$\$<\/code>/);
  assert.match(html, /<code class="language-latex">\$\$E = mc\^2\$\$\n<\/code>/);
  assert.match(html, /Pricing: \$100 and \$200, range \$5-\$10, and escaped \$50 for <span class="katex">/);
  assert.match(html, /Pricing \+ inline code: \$100 and \$200, code <code>\$Z\^J\$<\/code>, and LaTeX <span class="katex">/);
});

test('heading IDs match extractMarkdownHeadings even with math in headings and scripts are stripped', () => {
  const md = [
    '---',
    'title: Test',
    '---',
    '',
    '## Stage 1: Loss $\\mathcal{L}_r$',
    '',
    'Safe text <script>alert(1)</script> and invalid $\\unknowncmd{x}$ and $\\frac{1$.',
  ].join('\n');

  const headings = extractMarkdownHeadings(md);
  const html = renderMarkdownToHtml(md);
  assert.equal(headings.length, 1);
  assert.ok(html.includes(`<h2 id="${headings[0].id}">`), `expected heading id ${headings[0].id} in ${html}`);
  assert.ok(!html.includes('<script>'));
  assert.match(html, /#cc0000/);
  assert.match(html, /class="katex-error"/);
});

test('resolves local note images, vis:// media, and external URLs while blocking unsafe srcs', () => {
  assert.equal(
    resolveMarkdownImageSrc('assets/fig1.png', 'projects/my-proj/notes/report.md'),
    '/api/vis/v1/notes-assets/projects/my-proj/notes/assets/fig1.png',
  );
  assert.equal(
    resolveMarkdownImageSrc('./figures/loss curve.jpg', 'projects/my-proj/notes/report.md'),
    '/api/vis/v1/notes-assets/projects/my-proj/notes/figures/loss%20curve.jpg',
  );
  assert.equal(
    resolveMarkdownImageSrc('../shared/diagram.webp', 'projects/my-proj/notes/report.md'),
    '/api/vis/v1/notes-assets/projects/my-proj/shared/diagram.webp',
  );
  assert.equal(
    resolveMarkdownImageSrc('vis://my-proj/media/r1/10/frame.png', 'projects/my-proj/notes/report.md'),
    '/api/vis/v1/projects/my-proj/media?path=r1%2F10%2Fframe.png',
  );
  assert.equal(
    resolveMarkdownImageSrc('https://example.com/a.png', 'projects/my-proj/notes/report.md'),
    'https://example.com/a.png',
  );

  // Security guards: escape traversal, .git, SVG, javascript:, data:
  assert.equal(resolveMarkdownImageSrc('../../../../etc/passwd.png', 'projects/my-proj/notes/report.md'), null);
  assert.equal(resolveMarkdownImageSrc('.git/secret.png', 'report.md'), null);
  assert.equal(resolveMarkdownImageSrc('assets/xss.svg', 'projects/my-proj/notes/report.md'), null);
  assert.equal(resolveMarkdownImageSrc('javascript:alert(1)', 'projects/my-proj/notes/report.md'), null);
  assert.equal(resolveMarkdownImageSrc('data:image/svg+xml,<svg/>', 'projects/my-proj/notes/report.md'), null);

  const html = renderMarkdownToHtml(
    '![Loss](assets/loss.png "Step 100")\n\n![Blocked](assets/bad.svg)',
    { notePath: 'projects/p/notes/report.md' },
  );
  assert.match(html, /<img src="\/api\/vis\/v1\/notes-assets\/projects\/p\/notes\/assets\/loss\.png" alt="Loss" title="Step 100" loading="lazy" decoding="async" \/>/);
  assert.match(html, /<span class="nb-img-blocked">\[Image: Blocked\]<\/span>/);
  assert.ok(!html.includes('bad.svg'));
});
