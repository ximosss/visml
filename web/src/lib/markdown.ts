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
  },
});

/**
 * Renders local Markdown with KaTeX math (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`)
 * and deterministic H1–H4 heading IDs matching `extractMarkdownHeadings`.
 */
export function renderMarkdownToHtml(markdown: string): string {
  const stripped = stripYamlFrontmatter(markdown || '');
  activeHeadingSlugger = makeHeadingSlugger();
  let raw: string;
  try {
    raw = String(markdownEngine.parse(stripped, { async: false }));
  } finally {
    activeHeadingSlugger = null;
  }
  // Strip raw <script> tags defensively for local markdown rendering.
  return raw.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
}
