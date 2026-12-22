import type { Dispatch, SetStateAction } from 'react';
import type { LayoutPanel, Metric, TableCatalogEntry } from '../../lib/api';
import type { CustomVizPanel } from '../../lib/panelBank';
import { reorderItems, reorderVisibleSubset } from '../../lib/runExplorer';
import { planDrop, type DragItem } from '../../lib/sectionPages';
import {
  DEFAULT_CUSTOM_SECTION,
  type ExpandedMetricTarget,
  type PendingDelete,
} from './runsViewTypes';

export interface UseRunsSectionActionsArgs {
  catalog: Metric[];
  tableCatalog: TableCatalogEntry[];
  summaryTableEntries: TableCatalogEntry[];
  summaryTablesBySection: Map<string, TableCatalogEntry[]>;
  allSectionNames: string[];
  visibleSectionNames?: string[];
  naturalSectionNames: Set<string>;
  customSectionNames: string[];
  sectionRenames: Record<string, string>;
  pinnedSections: string[];
  collapsedSections: Set<string>;
  customPanelsCount: number;
  editedMetricPanels: number;
  dragItem: DragItem | null;
  pendingDelete: PendingDelete | null;
  prioritize: (sectionName: string) => void;
  markLayoutDirty: (delayMs?: number) => void;
  setCollapsedSections: Dispatch<SetStateAction<Set<string>>>;
  setPinnedSections: Dispatch<SetStateAction<string[]>>;
  setSectionOrder: Dispatch<SetStateAction<string[]>>;
  setCustomSectionNames: Dispatch<SetStateAction<string[]>>;
  setSectionRenames: Dispatch<SetStateAction<Record<string, string>>>;
  setAutoPanels: Dispatch<SetStateAction<Map<string, LayoutPanel>>>;
  setCustomPanels: Dispatch<SetStateAction<LayoutPanel[]>>;
  setVizPanels: Dispatch<SetStateAction<CustomVizPanel[]>>;
  setMetricOrder: Dispatch<SetStateAction<string[]>>;
  setHiddenMetrics: Dispatch<SetStateAction<string[]>>;
  setHiddenUndo: Dispatch<SetStateAction<{ key: string; title: string } | null>>;
  setTableSectionOverrides: Dispatch<SetStateAction<Record<string, string>>>;
  setSummaryTableOrder: Dispatch<SetStateAction<string[]>>;
  setExpandedTarget: Dispatch<SetStateAction<ExpandedMetricTarget | null>>;
  setExpandedVizPanel: Dispatch<SetStateAction<CustomVizPanel | null>>;
  setDragItem: Dispatch<SetStateAction<DragItem | null>>;
  setDragOverSection: Dispatch<SetStateAction<string | null>>;
  setPendingDelete: Dispatch<SetStateAction<PendingDelete | null>>;
}

export function useRunsSectionActions({
  catalog,
  tableCatalog,
  summaryTableEntries,
  summaryTablesBySection,
  allSectionNames,
  visibleSectionNames,
  naturalSectionNames,
  customSectionNames,
  sectionRenames,
  pinnedSections,
  collapsedSections,
  customPanelsCount,
  editedMetricPanels,
  dragItem,
  pendingDelete,
  prioritize,
  markLayoutDirty,
  setCollapsedSections,
  setPinnedSections,
  setSectionOrder,
  setCustomSectionNames,
  setSectionRenames,
  setAutoPanels,
  setCustomPanels,
  setVizPanels,
  setMetricOrder,
  setHiddenMetrics,
  setHiddenUndo,
  setTableSectionOverrides,
  setSummaryTableOrder,
  setExpandedTarget,
  setExpandedVizPanel,
  setDragItem,
  setDragOverSection,
  setPendingDelete,
}: UseRunsSectionActionsArgs) {
  function toggleSection(sec: string) {
    const wasCollapsed = collapsedSections.has(sec);
    setCollapsedSections(prev => {
      const next = new Set(prev);
      if (next.has(sec)) next.delete(sec);
      else next.add(sec);
      return next;
    });
    if (wasCollapsed) prioritize(sec);
    markLayoutDirty();
  }

  function togglePinSection(sec: string) {
    setPinnedSections(prev =>
      prev.includes(sec) ? prev.filter(s => s !== sec) : [sec, ...prev],
    );
    markLayoutDirty();
  }

  function moveSectionBy(sec: string, delta: -1 | 1) {
    const isPinned = pinnedSections.includes(sec);
    const visible = (visibleSectionNames ?? allSectionNames).filter(
      s => pinnedSections.includes(s) === isPinned,
    );
    const visIdx = visible.indexOf(sec);
    const visTarget = visIdx + delta;
    if (visIdx < 0 || visTarget < 0 || visTarget >= visible.length) return;
    const neighbor = visible[visTarget];
    const nextOrder = reorderVisibleSubset(allSectionNames, visible, sec, neighbor);
    setSectionOrder(nextOrder);
    if (isPinned) {
      setPinnedSections(nextOrder.filter(s => pinnedSections.includes(s)));
    }
    markLayoutDirty();
  }

  function ensureCustomSectionExists(name: string) {
    const clean = name.trim();
    if (!clean) return;
    if (!naturalSectionNames.has(clean)) {
      setCustomSectionNames(prev => (prev.includes(clean) ? prev : [...prev, clean]));
    }
    setSectionOrder(prev => (prev.includes(clean) ? prev : [...prev, clean]));
  }

  function handleCreateSection(name: string) {
    if (!customSectionNames.includes(name) && !allSectionNames.includes(name)) {
      setCustomSectionNames(prev => [name, ...prev]);
      setSectionOrder(prev => [name, ...prev.filter(s => s !== name)]);
      markLayoutDirty(0);
    }
  }

  function handleRenameSection(oldName: string, rawNewName: string) {
    const newName = rawNewName.trim();
    if (!newName || newName === oldName || allSectionNames.includes(newName)) return;

    const rawNaturalKeys = new Set<string>();
    for (const m of catalog) {
      if (m.numeric) {
        const raw = m.section || 'Metrics';
        if ((sectionRenames[raw] || raw) === oldName) rawNaturalKeys.add(raw);
      }
    }
    for (const entry of tableCatalog) {
      const raw = entry.section || 'Metrics';
      if ((sectionRenames[raw] || raw) === oldName) rawNaturalKeys.add(raw);
    }
    for (const [raw, mapped] of Object.entries(sectionRenames)) {
      if (mapped === oldName) rawNaturalKeys.add(raw);
    }

    if (rawNaturalKeys.size > 0) {
      setSectionRenames(prev => {
        const next = { ...prev };
        for (const raw of rawNaturalKeys) {
          if (newName === raw) delete next[raw];
          else next[raw] = newName;
        }
        return next;
      });
    }

    setCustomSectionNames(prev => {
      if (!prev.includes(oldName)) return prev;
      return prev.map(s => (s === oldName ? newName : s));
    });
    setSectionOrder(prev => {
      const base = prev.length > 0 ? prev : allSectionNames;
      return base.map(s => (s === oldName ? newName : s));
    });
    setPinnedSections(prev => prev.map(s => (s === oldName ? newName : s)));
    setCollapsedSections(prev => {
      if (!prev.has(oldName)) return prev;
      const next = new Set(prev);
      next.delete(oldName);
      next.add(newName);
      return next;
    });
    setAutoPanels(prev => {
      let changed = false;
      const next = new Map(prev);
      for (const [k, p] of next.entries()) {
        if (p.section === oldName) {
          next.set(k, { ...p, section: newName });
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setCustomPanels(prev =>
      prev.map(p => (p.section === oldName ? { ...p, section: newName } : p)),
    );
    setVizPanels(prev =>
      prev.map(vp => ((vp.section || DEFAULT_CUSTOM_SECTION) === oldName ? { ...vp, section: newName } : vp)),
    );
    setTableSectionOverrides(prev => {
      let changed = false;
      const next = { ...prev };
      for (const [k, v] of Object.entries(next)) {
        if (v === oldName) {
          next[k] = newName;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setExpandedTarget(prev => (prev && prev.section === oldName ? { ...prev, section: newName } : prev));
    markLayoutDirty(0);
  }

  function handleDeleteSection(sectionName: string) {
    const fallbackSection = allSectionNames.find(s => s !== sectionName) ?? null;
    setCustomSectionNames(prev => prev.filter(s => s !== sectionName));
    setSectionOrder(prev => prev.filter(s => s !== sectionName));
    setPinnedSections(prev => prev.filter(s => s !== sectionName));
    setCollapsedSections(prev => {
      if (!prev.has(sectionName)) return prev;
      const next = new Set(prev);
      next.delete(sectionName);
      return next;
    });
    setAutoPanels(prev => {
      let changed = false;
      const next = new Map(prev);
      for (const [k, p] of next.entries()) {
        if (p.section === sectionName) {
          const rest = { ...p };
          delete rest.section;
          next.set(k, rest);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setTableSectionOverrides(prev => {
      let changed = false;
      const next = { ...prev };
      for (const [k, v] of Object.entries(next)) {
        if (v === sectionName) {
          delete next[k];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setCustomPanels(prev => {
      if (fallbackSection) {
        return prev.map(p => (p.pinned === false && (p.section || DEFAULT_CUSTOM_SECTION) === sectionName ? { ...p, section: fallbackSection } : p));
      }
      return prev.filter(p => !(p.pinned === false && (p.section || DEFAULT_CUSTOM_SECTION) === sectionName));
    });
    setVizPanels(prev => {
      if (fallbackSection) {
        return prev.map(vp => ((vp.section || DEFAULT_CUSTOM_SECTION) === sectionName ? { ...vp, section: fallbackSection } : vp));
      }
      return prev.filter(vp => (vp.section || DEFAULT_CUSTOM_SECTION) !== sectionName);
    });
    markLayoutDirty(0);
  }

  function moveSummaryTableBy(sectionName: string, key: string, delta: -1 | 1) {
    const list = summaryTablesBySection.get(sectionName) ?? [];
    const keys = list.map(e => e.key);
    const idx = keys.indexOf(key);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= keys.length) return;
    const allKeys = summaryTableEntries.map(e => e.key);
    setSummaryTableOrder(reorderItems(allKeys, keys[idx], keys[target]));
    markLayoutDirty();
  }

  function moveMetricToSection(metricKey: string, targetSection: string, beforeKey?: string) {
    setAutoPanels(prev => {
      const next = new Map(prev);
      const existing = next.get(metricKey);
      next.set(metricKey, {
        ...(existing ?? { id: crypto.randomUUID(), metric_keys: [metricKey] }),
        section: targetSection,
      });
      return next;
    });
    setMetricOrder(prev => {
      const base = prev.length > 0 ? [...prev] : catalog.filter(m => m.numeric).map(m => m.key);
      if (!base.includes(metricKey)) base.push(metricKey);
      if (beforeKey && beforeKey !== metricKey && base.includes(beforeKey)) {
        return reorderItems(base, metricKey, beforeKey);
      }
      return base;
    });
    markLayoutDirty();
  }

  function moveVizPanelToSection(vizId: string, targetSection: string, beforeVizId?: string) {
    setVizPanels(prev => {
      const updated = prev.map(vp => (vp.id === vizId ? { ...vp, section: targetSection } : vp));
      if (beforeVizId && beforeVizId !== vizId) {
        const from = updated.find(p => p.id === vizId);
        const to = updated.find(p => p.id === beforeVizId);
        if (from && to) return reorderItems(updated, from, to);
      }
      return updated;
    });
    markLayoutDirty();
  }

  function moveCustomLinePanelToSection(panelId: string, targetSection: string, beforePanelId?: string) {
    setCustomPanels(prev => {
      const updated = prev.map(p => (p.id === panelId ? { ...p, section: targetSection, pinned: false } : p));
      if (beforePanelId && beforePanelId !== panelId) {
        const from = updated.find(p => p.id === panelId);
        const to = updated.find(p => p.id === beforePanelId);
        if (from && to) return reorderItems(updated, from, to);
      }
      return updated;
    });
    markLayoutDirty();
  }

  function moveTableToSection(tableKey: string, targetSection: string, beforeKey?: string) {
    setTableSectionOverrides(prev => ({ ...prev, [tableKey]: targetSection }));
    setSummaryTableOrder(prev => {
      const base = prev.length > 0 ? [...prev] : summaryTableEntries.map(e => e.key);
      if (!base.includes(tableKey)) base.push(tableKey);
      if (beforeKey && beforeKey !== tableKey && base.includes(beforeKey)) {
        return reorderItems(base, tableKey, beforeKey);
      }
      return base;
    });
    markLayoutDirty();
  }

  function endDrag() {
    setDragItem(null);
    setDragOverSection(null);
  }

  function handleDrop(section: string, target?: Parameters<typeof planDrop>[2]) {
    const move = dragItem && planDrop(dragItem, section, target);
    endDrag();
    if (!move) return;
    if (move.kind === 'section') {
      const fromPinned = pinnedSections.includes(move.id);
      const toPinned = pinnedSections.includes(section);
      if (fromPinned !== toPinned) return;
      const visible = (visibleSectionNames ?? allSectionNames).filter(
        s => pinnedSections.includes(s) === fromPinned,
      );
      const nextOrder = reorderVisibleSubset(allSectionNames, visible, move.id, section);
      setSectionOrder(nextOrder);
      if (fromPinned) {
        setPinnedSections(nextOrder.filter(s => pinnedSections.includes(s)));
      }
      markLayoutDirty();
      return;
    }
    const movers = {
      metric: moveMetricToSection,
      table: moveTableToSection,
      viz: moveVizPanelToSection,
      'custom-line': moveCustomLinePanelToSection,
    };
    movers[move.kind](move.id, move.section, move.before);
  }

  function handleSaveEditorLinePanel(result: {
    mode: 'create' | 'edit-logged' | 'edit-custom-line';
    originalKey?: string;
    panel: LayoutPanel;
    section: string;
  }) {
    ensureCustomSectionExists(result.section);
    if (result.mode === 'create') {
      if (customPanelsCount + editedMetricPanels >= 500) return;
      setCustomPanels(prev => [...prev, { ...result.panel, custom: true, pinned: false, section: result.section }]);
      markLayoutDirty(0);
      return;
    }
    if (result.mode === 'edit-custom-line') {
      setCustomPanels(prev =>
        prev.map(p => (p.id === result.panel.id ? { ...result.panel, custom: true, pinned: false, section: result.section } : p)),
      );
      markLayoutDirty(0);
      return;
    }
    const origKey = result.originalKey ?? result.panel.metric_keys[0];
    if (result.panel.metric_keys.length === 1 && result.panel.metric_keys[0] === origKey) {
      const nextPanel: LayoutPanel = { ...result.panel, pinned: false };
      delete nextPanel.custom;
      setAutoPanels(prev => new Map(prev).set(origKey, nextPanel));
    } else {
      const promotedId = crypto.randomUUID();
      setCustomPanels(prev => [...prev, { ...result.panel, id: promotedId, custom: true, pinned: false, section: result.section }]);
      setHiddenMetrics(prev => (prev.includes(origKey) ? prev : [...prev, origKey]));
      setExpandedTarget(prev =>
        prev?.kind === 'logged' && prev.metricKey === origKey
          ? { kind: 'custom', panelId: promotedId, section: result.section }
          : prev,
      );
    }
    markLayoutDirty(0);
  }

  function handleResetLoggedPanel(metricKey: string) {
    setAutoPanels(prev => {
      if (!prev.has(metricKey)) return prev;
      const next = new Map(prev);
      next.delete(metricKey);
      return next;
    });
    markLayoutDirty(0);
  }

  function handleSaveEditorVizPanel(result: {
    mode: 'create' | 'edit-viz';
    panel: CustomVizPanel;
    section: string;
  }) {
    ensureCustomSectionExists(result.section);
    const nextPanel = { ...result.panel, section: result.section };
    setVizPanels(prev =>
      result.mode === 'edit-viz'
        ? prev.map(p => (p.id === nextPanel.id ? nextPanel : p))
        : [...prev, nextPanel],
    );
    if (result.mode === 'edit-viz') {
      setExpandedVizPanel(prev => (prev && prev.id === nextPanel.id ? nextPanel : prev));
    }
    markLayoutDirty(0);
  }

  function handleHideLoggedMetric(metricKey: string) {
    setHiddenMetrics(prev => (prev.includes(metricKey) ? prev : [...prev, metricKey]));
    markLayoutDirty(0);
  }

  function handleConfirmDelete() {
    if (!pendingDelete) return;
    if (pendingDelete.kind === 'logged') {
      handleHideLoggedMetric(pendingDelete.id);
      setHiddenUndo({ key: pendingDelete.id, title: pendingDelete.title });
    } else if (pendingDelete.kind === 'custom-line') {
      setCustomPanels(prev => prev.filter(p => p.id !== pendingDelete.id));
      setExpandedTarget(prev => (prev?.kind === 'custom' && prev.panelId === pendingDelete.id ? null : prev));
      markLayoutDirty(0);
    } else if (pendingDelete.kind === 'viz') {
      setVizPanels(prev => prev.filter(p => p.id !== pendingDelete.id));
      setExpandedVizPanel(prev => (prev?.id === pendingDelete.id ? null : prev));
      markLayoutDirty(0);
    } else if (pendingDelete.kind === 'section') {
      handleDeleteSection(pendingDelete.name);
    }
    setPendingDelete(null);
  }

  function handleRestoreHiddenMetric(metricKey: string) {
    setHiddenMetrics(prev => prev.filter(k => k !== metricKey));
    setHiddenUndo(prev => (prev?.key === metricKey ? null : prev));
    markLayoutDirty(0);
  }

  function handleRestoreAllHiddenMetrics() {
    setHiddenMetrics([]);
    setHiddenUndo(null);
    markLayoutDirty(0);
  }

  function handleClearAllPanelOverrides() {
    setAutoPanels(prev => {
      const next = new Map<string, LayoutPanel>();
      for (const [key, panel] of prev.entries()) {
        if (panel.section) {
          next.set(key, { id: panel.id, metric_keys: panel.metric_keys, section: panel.section });
        }
      }
      return next;
    });
    setCustomPanels(prev =>
      prev.map(p => ({
        id: p.id,
        metric_keys: p.metric_keys,
        ...(p.title ? { title: p.title } : {}),
        ...(p.section ? { section: p.section } : {}),
        custom: true,
        pinned: false,
      })),
    );
    markLayoutDirty(0);
  }

  return {
    toggleSection,
    togglePinSection,
    moveSectionBy,
    handleCreateSection,
    handleRenameSection,
    moveSummaryTableBy,
    endDrag,
    handleDrop,
    handleSaveEditorLinePanel,
    handleResetLoggedPanel,
    handleSaveEditorVizPanel,
    handleConfirmDelete,
    handleRestoreHiddenMetric,
    handleRestoreAllHiddenMetrics,
    handleClearAllPanelOverrides,
  };
}
