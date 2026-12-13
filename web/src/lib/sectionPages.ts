import { selectLookaheadSections, type MetricPriority } from './metricScheduler';

/** A single card order for rendering and prefetch, including non-line cards. */
export function sectionPage<V, L, M>(viz: V[], lines: L[], metrics: M[], size: number, index: number) {
  const totalCards = viz.length + lines.length + metrics.length;
  const totalPages = Math.max(1, Math.ceil(totalCards / size));
  const safePage = Math.max(0, Math.min(index, totalPages - 1));
  const pageStart = safePage * size;
  const pageEnd = Math.min(totalCards, pageStart + size);
  const take = <T>(items: T[], offset: number) =>
    items.slice(Math.max(0, pageStart - offset), Math.max(0, pageEnd - offset));
  return {
    totalCards, totalPages, safePage, pageStart, pageEnd,
    pageViz: take(viz, 0), pageCustomLines: take(lines, viz.length),
    pageMetrics: take(metrics, viz.length + lines.length),
  };
}

export function indexSectionPages<V, L, M>(
  sections: readonly (readonly [string, M[]])[],
  visuals: ReadonlyMap<string, V[]>, lines: ReadonlyMap<string, L[]>,
  size: number, pages: Record<string, number>,
) {
  return new Map(sections.map(([name, metrics]) => {
    const at = (page: number) => sectionPage(
      visuals.get(name) ?? [], lines.get(name) ?? [], metrics, size, page,
    );
    return [name, { current: at(pages[name] ?? 0), at }] as const;
  }));
}

export function planViewport<P extends { safePage: number; totalPages: number }>(
  sections: ReadonlyMap<string, { current: P; at: (index: number) => P }>,
  collapsed: ReadonlySet<string>, visible: ReadonlySet<string>, direction: 'up' | 'down',
) {
  const expanded = [...sections.keys()].filter(name => !collapsed.has(name));
  const active = new Set(expanded.filter(name => visible.has(name)));
  // Removed/collapsed nodes can still have pending observer notifications.
  if (!active.size) for (const name of expanded.slice(0, 3)) active.add(name);
  const requests: { page: P; priority: MetricPriority }[] = [];
  for (const name of active) requests.push({ page: sections.get(name)!.current, priority: 0 });
  for (const name of active) {
    const { current, at } = sections.get(name)!;
    for (const index of [current.safePage + 1, current.safePage - 1]) {
      if (index >= 0 && index < current.totalPages) requests.push({ page: at(index), priority: 1 });
    }
  }
  for (const name of selectLookaheadSections(expanded, active, direction, 1, 1)) {
    requests.push({ page: sections.get(name)!.current, priority: 1 });
  }
  return { active, requests };
}

export type DragItem =
  | { kind: 'section'; name: string }
  | { kind: 'metric' | 'table'; key: string; fromSection: string }
  | { kind: 'viz' | 'custom-line'; id: string; fromSection: string };

/** Reorder only within a card type. A different target type names the destination section. */
export function planDrop(
  item: DragItem, section: string, target?: { kind: Exclude<DragItem['kind'], 'section'>; id: string },
) {
  if (item.kind === 'section') {
    return item.name === section ? null : { kind: item.kind, id: item.name, section };
  }
  const id = 'key' in item ? item.key : item.id;
  const before = item.kind === target?.kind ? target.id : undefined;
  if (id === before || (!before && item.fromSection === section)) return null;
  return { kind: item.kind, id, section, before };
}
