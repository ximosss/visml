export interface MarkdownHeading {
  id: string;
  level: number;
  text: string;
  line: number;
}

export interface FrontmatterEntry {
  key: string;
  value: string;
}

/** Strips leading YAML frontmatter block if present. */
export function stripYamlFrontmatter(markdown: string): string {
  return (markdown || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}

/** Deterministic, collision-free heading slug generator for Markdown TOC jumps. */
export function makeHeadingSlugger(): (rawText: string) => string {
  const counts = new Map<string, number>();
  return (rawText: string) => {
    const clean = rawText
      .replace(/<[^>]+>/g, '')
      .replace(/[`*_~[\]()]/g, '')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'section';
    const seen = counts.get(clean) ?? 0;
    counts.set(clean, seen + 1);
    return seen === 0 ? `md-h-${clean}` : `md-h-${clean}-${seen + 1}`;
  };
}

/** Normalizes raw Markdown heading text for consistent outline labels and anchor slugs. */
export function normalizeHeadingText(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .trim();
}

/** Extracts H1–H4 headings outside fenced code blocks for VS Code-style outline navigation. */
export function extractMarkdownHeadings(markdown: string): MarkdownHeading[] {
  const body = stripYamlFrontmatter(markdown).replace(/\r\n/g, '\n');
  const lines = body.split('\n');
  const slug = makeHeadingSlugger();
  const headings: MarkdownHeading[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const text = normalizeHeadingText(match[2]);
    if (!text) continue;
    headings.push({
      id: slug(text),
      level: match[1].length,
      text,
      line: i + 1,
    });
  }
  return headings;
}

export interface CardFrontmatterSummary {
  title?: string;
  hypothesis?: string;
  conclusion?: string;
}

/** Extracts Idea card title/hypothesis/conclusion from YAML frontmatter for previewing body-less card files. */
export function extractCardFrontmatterSummary(markdown: string): CardFrontmatterSummary | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown || '');
  if (!match) return null;
  const out: CardFrontmatterSummary = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^(title|hypothesis|conclusion):\s*(.+?)\s*$/.exec(line);
    if (!kv) continue;
    const key = kv[1] as keyof CardFrontmatterSummary;
    const rawVal = kv[2].replace(/^['"]|['"]$/g, '').trim();
    if (!rawVal || rawVal === 'null' || rawVal === '""' || rawVal === "''") continue;
    out[key] = rawVal;
  }
  return out.title || out.hypothesis || out.conclusion ? out : null;
}

/** Parses simple displayable scalar frontmatter fields for quiet preview badges (omits project, shown in header path). */
export function extractPreviewFrontmatter(markdown: string): FrontmatterEntry[] {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown || '');
  if (!match) return [];
  const entries: FrontmatterEntry[] = [];
  const allowedKeys = new Set(['copied_from', 'status', 'tags', 'updated', 'created']);
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([a-zA-Z0-9_-]+):\s*(.+?)\s*$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    const rawVal = kv[2].replace(/^['"]|['"]$/g, '').trim();
    if (!allowedKeys.has(key) || !rawVal || rawVal === 'null' || rawVal === '[]') continue;
    entries.push({ key, value: rawVal });
  }
  return entries;
}
