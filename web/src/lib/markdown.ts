import katex from 'katex';
import { Marked, type TokenizerAndRendererExtension, type Tokens } from 'marked';
import {
  makeHeadingSlugger,
  normalizeHeadingText,
  stripYamlFrontmatter,
} from './markdownOutline';

interface MathToken extends Tokens.Generic {
  type: 'mathBlock' | 'mathDisplayInline' | 'mathInline';
  raw: string;
  text: string;
}

function renderKatex(expr: string, displayMode: boolean): string {
  return katex.renderToString(expr, {
    displayMode,
    throwOnError: false,
    strict: 'ignore',
    trust: false,
  });
}

const mathBlockExtension: TokenizerAndRendererExtension = {
  name: 'mathBlock',
  level: 'block',
  start(src: string) {
    return src.match(/(?:^|\n)[ \t]*(?:\$\$|\\\[)/)?.index;
  },
  tokenizer(src: string): MathToken | undefined {
    const dollarMatch = /^[ \t]*\$\$([\s\S]+?)(?<!\\)\$\$[ \t]*(?:\n+|$)/.exec(src);
    if (dollarMatch && dollarMatch[1].trim().length > 0) {
      return {
        type: 'mathBlock',
        raw: dollarMatch[0],
        text: dollarMatch[1].trim(),
      };
    }
    const bracketMatch = /^[ \t]*\\\[([\s\S]+?)(?<!\\)\\\][ \t]*(?:\n+|$)/.exec(src);
    if (bracketMatch && bracketMatch[1].trim().length > 0) {
      return {
        type: 'mathBlock',
        raw: bracketMatch[0],
        text: bracketMatch[1].trim(),
      };
    }
    return undefined;
  },
  renderer(token) {
    const math = token as MathToken;
    return `<div class="nb-math-block">${renderKatex(math.text, true)}</div>\n`;
  },
};

const mathDisplayInlineExtension: TokenizerAndRendererExtension = {
  name: 'mathDisplayInline',
  level: 'inline',
  start(src: string) {
    return src.match(/(?<!\\)(?:\$\$|\\\[)/)?.index;
  },
  tokenizer(src: string): MathToken | undefined {
    const dollarMatch = /^\$\$([\s\S]+?)(?<!\\)\$\$/.exec(src);
    if (dollarMatch && dollarMatch[1].trim().length > 0) {
      return {
        type: 'mathDisplayInline',
        raw: dollarMatch[0],
        text: dollarMatch[1].trim(),
      };
    }
    const bracketMatch = /^\\\[([\s\S]+?)(?<!\\)\\\]/.exec(src);
    if (bracketMatch && bracketMatch[1].trim().length > 0) {
      return {
        type: 'mathDisplayInline',
        raw: bracketMatch[0],
        text: bracketMatch[1].trim(),
      };
    }
    return undefined;
  },
  renderer(token) {
    const math = token as MathToken;
    return `<span class="nb-math-display">${renderKatex(math.text, true)}</span>`;
  },
};

const mathInlineExtension: TokenizerAndRendererExtension = {
  name: 'mathInline',
  level: 'inline',
  start(src: string) {
    return src.match(/(?<!\\)\\\(|(?<![\\$])\$(?!\$)/)?.index;
  },
  tokenizer(src: string): MathToken | undefined {
    const parenMatch = /^\\\(((?:(?!\n\s*\n)[\s\S])+?)(?<!\\)\\\)/.exec(src);
    if (parenMatch && parenMatch[1].trim().length > 0) {
      return {
        type: 'mathInline',
        raw: parenMatch[0],
        text: parenMatch[1].trim(),
      };
    }
    // Currency-safe inline $...$: disallow leading/trailing space, backticks (code spans), and trailing digit (e.g. $5-$10).
    const dollarMatch = /^\$(?!\$)(?!\s)((?:\\.|[^$`\\\n]|\n(?!\s*\n))+?)\$(?![0-9$])/.exec(src);
    if (dollarMatch) {
      const expr = dollarMatch[1];
      if (/\s$/.test(expr) && !/\\\s$/.test(expr)) {
        return undefined;
      }
      if (expr.trim().length > 0) {
        return {
          type: 'mathInline',
          raw: dollarMatch[0],
          text: expr,
        };
      }
    }
    return undefined;
  },
  renderer(token) {
    const math = token as MathToken;
    return renderKatex(math.text, false);
  },
};

let activeHeadingSlugger: ((rawText: string) => string) | null = null;
let activeNotePath: string | undefined;

const ALLOWED_IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Resolves a Markdown image `src` into a safe renderable URL:
 * - `https://` / `http://` and `/api/vis/v1/...` pass through directly.
 * - `vis://<project>/media/<rel_path>` maps to `/api/vis/v1/projects/<project>/media?path=<rel_path>`.
 * - Relative raster image paths (`assets/fig.png`, `./figures/loss.png`, `../assets/fig.png`)
 *   resolve against `notePath`'s parent directory into `/api/vis/v1/notes-assets/<resolved>`.
 * - Unsafe schemes (`javascript:`, `data:`, `file:`), `.svg`, `.git`, and escaping `..` return `null`.
 */
export function resolveMarkdownImageSrc(rawHref: string, notePath?: string): string | null {
  const href = (rawHref || '').trim();
  if (!href) return null;
  if (/^https?:\/\//i.test(href)) return href;
  if (href.startsWith('/api/vis/v1/')) return href;

  const visMedia = /^vis:\/\/([^/]+)\/media\/(.+)$/.exec(href);
  if (visMedia) {
    let project: string;
    try {
      project = decodeURIComponent(visMedia[1]);
    } catch {
      return null;
    }
    const relPath = visMedia[2];
    if (!project || !relPath) return null;
    return `/api/vis/v1/projects/${encodeURIComponent(project)}/media?path=${encodeURIComponent(relPath)}`;
  }

  // Reject any other URI scheme (javascript:, data:, file:, vbscript:, etc.) or root-relative paths.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href) || href.startsWith('/') || href.includes('\\')) {
    return null;
  }

  const cleanHref = href.split(/[?#]/, 1)[0];
  if (!cleanHref || !ALLOWED_IMAGE_EXT.test(cleanHref)) {
    return null;
  }

  const baseSegments = notePath
    ? notePath.split('/').slice(0, -1).filter(Boolean)
    : [];
  const resolved: string[] = [...baseSegments];
  for (const rawSeg of cleanHref.split('/')) {
    if (!rawSeg || rawSeg === '.') continue;
    let seg: string;
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      return null;
    }
    if (seg === '..') {
      if (resolved.length === 0) return null;
      resolved.pop();
      continue;
    }
    if (seg === '.git' || seg.includes('/') || seg.includes('\\')) {
      return null;
    }
    resolved.push(seg);
  }
  if (resolved.length === 0) return null;
  return `/api/vis/v1/notes-assets/${resolved.map(encodeURIComponent).join('/')}`;
}

const markdownEngine = new Marked({
  async: false,
  gfm: true,
  breaks: true,
});

markdownEngine.use({
  extensions: [mathBlockExtension, mathDisplayInlineExtension, mathInlineExtension],
  renderer: {
    heading(this, token: Tokens.Heading): string {
      const inner = this.parser.parseInline(token.tokens);
      if (token.depth >= 1 && token.depth <= 4 && activeHeadingSlugger) {
        const id = activeHeadingSlugger(normalizeHeadingText(token.text));
        return `<h${token.depth} id="${id}">${inner}</h${token.depth}>\n`;
      }
      return `<h${token.depth}>${inner}</h${token.depth}>\n`;
    },
    image(token: Tokens.Image): string {
      const resolved = resolveMarkdownImageSrc(token.href || '', activeNotePath);
      const alt = token.text || '';
      if (!resolved) {
        const label = alt ? `[Image: ${alt}]` : '[Image]';
        return `<span class="nb-img-blocked">${escapeHtmlAttr(label)}</span>`;
      }
      const titleAttr = token.title ? ` title="${escapeHtmlAttr(token.title)}"` : '';
      return `<img src="${escapeHtmlAttr(resolved)}" alt="${escapeHtmlAttr(alt)}"${titleAttr} loading="lazy" decoding="async" />`;
    },
  },
});

/**
 * Renders local Markdown with KaTeX math (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`),
 * safe local/media image resolution, and deterministic H1–H4 heading IDs.
 */
export function renderMarkdownToHtml(
  markdown: string,
  options?: { notePath?: string; interactiveCheckboxes?: boolean },
): string {
  const stripped = stripYamlFrontmatter(markdown || '');
  activeHeadingSlugger = makeHeadingSlugger();
  activeNotePath = options?.notePath;
  let raw: string;
  try {
    raw = String(markdownEngine.parse(stripped, { async: false }));
  } finally {
    activeHeadingSlugger = null;
    activeNotePath = undefined;
  }
  // Strip raw <script> tags defensively for local markdown rendering.
  const withoutScripts = raw.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
  // Resolve and guard raw HTML <img> tags the same way as Markdown images (e.g. <img src="assets/plot.png" width="480" />).
  const withImages = withoutScripts.replace(/<img\b([^>]*?)\s*\/?>/gi, (_full, rawAttrs: string) => {
    const cleanedAttrs = rawAttrs.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi, '');
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(cleanedAttrs);
    const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(cleanedAttrs);
    const alt = altMatch ? (altMatch[1] ?? altMatch[2] ?? altMatch[3] ?? '') : '';
    const rawSrc = srcMatch ? (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '') : '';
    const resolved = resolveMarkdownImageSrc(rawSrc, options?.notePath);
    if (!resolved) {
      const label = alt ? `[Image: ${alt}]` : '[Image]';
      return `<span class="nb-img-blocked">${escapeHtmlAttr(label)}</span>`;
    }
    const rewritten = cleanedAttrs.replace(
      /\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/i,
      `src="${escapeHtmlAttr(resolved)}"`,
    );
    const loadingAttr = /\bloading\s*=/i.test(rewritten) ? '' : ' loading="lazy"';
    const decodingAttr = /\bdecoding\s*=/i.test(rewritten) ? '' : ' decoding="async"';
    return `<img${rewritten}${loadingAttr}${decodingAttr} />`;
  });
  if (!options?.interactiveCheckboxes) return withImages;
  return withImages.replace(/<input\s+(checked=""\s+)?disabled=""\s+type="checkbox">/gi, '<input $1type="checkbox">');
}
