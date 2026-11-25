import { GROUPS } from '../data/sample';

export type Frontmatter = Record<string, string | string[]>;

export function parseNote(text: string): { fm: Frontmatter; body: string } {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { fm: {}, body: text };
  const fm: Frontmatter = {};
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':');
    if (i < 0) continue;
    const key = line.slice(0, i).trim();
    const val = line.slice(i + 1).trim();
    const list = val.match(/^\[(.*)\]$/);
    fm[key] = list ? list[1].split(',').map(s => s.trim()).filter(Boolean) : val;
  }
  return { fm, body: text.slice(m[0].length) };
}

export function setFrontmatter(text: string, key: string, value: string): string {
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return `---\n${key}: ${value}\n---\n\n${text}`;
  const lines = m[1].split('\n');
  const i = lines.findIndex(l => l.startsWith(key + ':'));
  if (i >= 0) lines[i] = `${key}: ${value}`;
  else lines.push(`${key}: ${value}`);
  return `---\n${lines.join('\n')}\n---` + text.slice(m[0].length);
}

export function noteTitle(path: string, text: string): string {
  const { fm, body } = parseNote(text);
  if (typeof fm.title === 'string' && fm.title) return fm.title;
  const h = body.match(/^#\s+(.+)$/m);
  return h ? h[1] : path.replace(/^.*\//, '').replace(/\.md$/, '');
}

export interface IdeaCard {
  path: string;
  id: string;
  title: string;
  status: string;
  verdict: string;
  hypothesis: string;
  groups: string[];
  parent: string;
  project: string;
}

export function listCards(notes: Record<string, string>): IdeaCard[] {
  return Object.keys(notes)
    .filter(p => p.startsWith('cards/'))
    .map(path => {
      const { fm } = parseNote(notes[path]);
      const s = (k: string) => (typeof fm[k] === 'string' ? (fm[k] as string) : '');
      return {
        path,
        id: path.replace(/^cards\//, '').replace(/\.md$/, ''),
        title: s('title') || path,
        status: s('status') || 'idea',
        verdict: s('verdict'),
        hypothesis: s('hypothesis'),
        groups: Array.isArray(fm.groups) ? fm.groups : [],
        parent: s('parent'),
        project: s('project'),
      };
    });
}

export function cardsForRuns(notes: Record<string, string>, runIds: string[]): IdeaCard[] {
  const groupIds = GROUPS.filter(g => runIds.every(id => g.runs.includes(id))).map(g => g.id);
  return listCards(notes).filter(c => c.groups.some(g => groupIds.includes(g)));
}
