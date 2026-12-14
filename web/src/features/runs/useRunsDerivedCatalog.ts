import { useMemo } from 'react';
import type { LayoutPanel, Metric, TableCatalogEntry } from '../../lib/api';
import { notebookMetricSearch } from '../../lib/notebookLayout';
import type { CustomVizPanel } from '../../lib/panelBank';
import { orderMetricSections } from '../../lib/runExplorer';
import { isSummaryTableEntry } from '../../lib/tables';
import { DEFAULT_CUSTOM_SECTION } from './runsViewTypes';

export interface UseRunsDerivedCatalogArgs {
  catalog: Metric[];
  tableCatalog: TableCatalogEntry[];
  effectiveRunIdSet: Set<string>;
  search: string;
  hiddenMetrics: string[];
  metricOrder: string[];
  autoPanels: Map<string, LayoutPanel>;
  customPanels: LayoutPanel[];
  vizPanels: CustomVizPanel[];
  customSectionNames: string[];
  sectionRenames: Record<string, string>;
  pinnedSections: string[];
  sectionOrder: string[];
  summaryTableOrder: string[];
  tableSectionOverrides: Record<string, string>;
}

export function useRunsDerivedCatalog({
  catalog,
  tableCatalog,
  effectiveRunIdSet,
  search,
  hiddenMetrics,
  metricOrder,
  autoPanels,
  customPanels,
  vizPanels,
  customSectionNames,
  sectionRenames,
  pinnedSections,
  sectionOrder,
  summaryTableOrder,
  tableSectionOverrides,
}: UseRunsDerivedCatalogArgs) {
  const hiddenMetricSet = useMemo(() => new Set(hiddenMetrics), [hiddenMetrics]);
  const resolveNaturalSection = (raw: string | undefined) => {
    const base = raw || 'Metrics';
    return sectionRenames[base] || base;
  };

  const numericMetrics = useMemo(() => {
    const filter = notebookMetricSearch(search);
    const orderRank = new Map(metricOrder.map((key, idx) => [key, idx]));
    return catalog
      .filter(metric => {
        if (!metric.numeric || hiddenMetricSet.has(metric.key) || effectiveRunIdSet.size === 0) return false;
        if (metric.runs.length > 0 && !metric.runs.some(r => effectiveRunIdSet.has(r))) return false;
        if (!filter) return true;
        const effectiveSec = autoPanels.get(metric.key)?.section || resolveNaturalSection(metric.section);
        const effectiveTitle = autoPanels.get(metric.key)?.title || '';
        return filter.test(metric.key) || filter.test(effectiveSec) || (effectiveTitle ? filter.test(effectiveTitle) : false);
      })
      .sort((a, b) => (orderRank.get(a.key) ?? Infinity) - (orderRank.get(b.key) ?? Infinity));
  }, [catalog, hiddenMetricSet, effectiveRunIdSet, search, metricOrder, autoPanels, sectionRenames]);

  const matchingTableEntries = useMemo(() => {
    const filter = notebookMetricSearch(search);
    return tableCatalog.filter(entry => {
      if (effectiveRunIdSet.size === 0 || !entry.runs.some(r => effectiveRunIdSet.has(r))) return false;
      return !filter || filter.test(entry.key) || filter.test(entry.section);
    });
  }, [tableCatalog, effectiveRunIdSet, search]);

  const summaryTableEntries = useMemo(() => {
    const list = matchingTableEntries.filter(isSummaryTableEntry);
    const rank = new Map(summaryTableOrder.map((k, idx) => [k, idx]));
    return [...list].sort((a, b) => {
      const ra = rank.get(a.key);
      const rb = rank.get(b.key);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.key.localeCompare(b.key);
    });
  }, [matchingTableEntries, summaryTableOrder]);

  const summaryTablesBySection = useMemo(() => {
    const map = new Map<string, TableCatalogEntry[]>();
    for (const entry of summaryTableEntries) {
      const sec = tableSectionOverrides[entry.key] || resolveNaturalSection(entry.section);
      const arr = map.get(sec) ?? [];
      arr.push(entry);
      map.set(sec, arr);
    }
    return map;
  }, [summaryTableEntries, tableSectionOverrides, sectionRenames]);

  const sampleTableEntries = useMemo(
    () => matchingTableEntries.filter(entry => !isSummaryTableEntry(entry)),
    [matchingTableEntries],
  );

  const sectionLinePanelsBySection = useMemo(() => {
    const map = new Map<string, LayoutPanel[]>();
    for (const panel of customPanels) {
      const sec = panel.section || DEFAULT_CUSTOM_SECTION;
      const arr = map.get(sec) ?? [];
      arr.push(panel);
      map.set(sec, arr);
    }
    return map;
  }, [customPanels]);

  const vizPanelsBySection = useMemo(() => {
    const map = new Map<string, CustomVizPanel[]>();
    for (const vp of vizPanels) {
      const sec = vp.section || DEFAULT_CUSTOM_SECTION;
      const arr = map.get(sec) ?? [];
      arr.push(vp);
      map.set(sec, arr);
    }
    return map;
  }, [vizPanels]);

  const naturalSectionNames = useMemo(() => {
    const set = new Set<string>();
    for (const m of catalog) if (m.numeric) set.add(resolveNaturalSection(m.section));
    for (const entry of tableCatalog) {
      if (isSummaryTableEntry(entry)) set.add(resolveNaturalSection(entry.section));
    }
    return set;
  }, [catalog, tableCatalog, sectionRenames]);

  const sections = useMemo(() => {
    const map = new Map<string, Metric[]>();
    for (const customSec of customSectionNames) map.set(customSec, []);
    for (const metric of numericMetrics) {
      const sec = autoPanels.get(metric.key)?.section || resolveNaturalSection(metric.section);
      const arr = map.get(sec) ?? [];
      arr.push(metric);
      map.set(sec, arr);
    }
    for (const sec of sectionLinePanelsBySection.keys()) if (!map.has(sec)) map.set(sec, []);
    for (const sec of vizPanelsBySection.keys()) if (!map.has(sec)) map.set(sec, []);
    for (const sec of summaryTablesBySection.keys()) if (!map.has(sec)) map.set(sec, []);
    return orderMetricSections([...map.keys()], pinnedSections, sectionOrder)
      .map(name => [name, map.get(name) ?? []] as [string, Metric[]]);
  }, [
    numericMetrics, autoPanels, pinnedSections, sectionOrder, customSectionNames,
    sectionRenames, sectionLinePanelsBySection, vizPanelsBySection, summaryTablesBySection,
  ]);

  // Keep the full unfiltered section ordering independent of ephemeral search or
  // run-visibility filters so persisting unrelated layout edits never truncates
  // `section_order` and drag-reordering preserves hidden sections' positions.
  const allSectionNames = useMemo(() => {
    const names = new Set<string>(customSectionNames);
    for (const metric of catalog) {
      if (!metric.numeric || hiddenMetricSet.has(metric.key)) continue;
      const sec = autoPanels.get(metric.key)?.section || resolveNaturalSection(metric.section);
      names.add(sec);
    }
    for (const entry of tableCatalog) {
      if (!isSummaryTableEntry(entry)) continue;
      const sec = tableSectionOverrides[entry.key] || resolveNaturalSection(entry.section);
      names.add(sec);
    }
    for (const sec of sectionLinePanelsBySection.keys()) names.add(sec);
    for (const sec of vizPanelsBySection.keys()) names.add(sec);
    return orderMetricSections([...names], pinnedSections, sectionOrder);
  }, [
    catalog, tableCatalog, hiddenMetricSet, autoPanels, tableSectionOverrides,
    customSectionNames, sectionRenames, sectionLinePanelsBySection, vizPanelsBySection,
    pinnedSections, sectionOrder,
  ]);

  return {
    numericMetrics,
    summaryTableEntries,
    summaryTablesBySection,
    sampleTableEntries,
    sectionLinePanelsBySection,
    vizPanelsBySection,
    naturalSectionNames,
    sections,
    allSectionNames,
  };
}
