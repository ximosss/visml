import { Fragment, useMemo, useState } from 'react';
import type { Api, Run, RunFilterSpec, RunGroup } from '../../lib/api';
import { Pager } from '../../app/ui';
import { liveHref } from '../../lib/liveRoute';
import {
  extractDynamicColumns,
  filterAndSortRuns,
  groupRunsByField,
  makeFilterSpec,
  resolveRunField,
  runsToCsv,
} from '../../lib/runsTable';
import { formatMetricValue, MAX_PLOTTED_RUNS, statusColorClass } from '../../lib/workspace';

const PAGE_SIZE = 50;

interface Props {
  api: Api;
  projectId: string;
  runs: Run[];
  runsLoaded: boolean;
  groups: RunGroup[];
  selectedRunIds: string[];
  onChangeSelectedRuns: (ids: string[]) => void;
  colorMap: Map<string, string>;
  authenticated: boolean;
  onRefresh: () => void;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error' | 'warn') => void;
}

export function RunsTableView({
  api,
  projectId,
  runs,
  runsLoaded,
  groups,
  selectedRunIds,
  onChangeSelectedRuns,
  colorMap,
  authenticated,
  onRefresh,
  onToast,
}: Props) {
  const [pageIndex, setPageIndex] = useState(0);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [groupFilter, setGroupFilter] = useState('');
  const [groupBy, setGroupBy] = useState('');
  const [sortBy, setSortBy] = useState('last_timestamp');
  const [descending, setDescending] = useState(true);
  const [filters, setFilters] = useState<RunFilterSpec[]>([]);

  // New filter draft
  const [fField, setFField] = useState('');
  const [fOp, setFOp] = useState<RunFilterSpec['op']>('contains');
  const [fVal, setFVal] = useState('');

  // Column customization
  const [showColPicker, setShowColPicker] = useState(false);
  const [diffOnlyConfigs, setDiffOnlyConfigs] = useState(true);
  const [customCols, setCustomCols] = useState<string[] | null>(null);
  const [colSearch, setColSearch] = useState('');

  // Bulk add-to-group
  const [targetGroup, setTargetGroup] = useState('');
  const [busyGroup, setBusyGroup] = useState(false);

  const { configCols, summaryCols } = useMemo(() => extractDynamicColumns(runs), [runs]);
  const allDynamic = useMemo(() => [...configCols, ...summaryCols], [configCols, summaryCols]);

  const activeDynamicCols = useMemo(() => {
    if (customCols !== null) {
      return allDynamic.filter(c => customCols.includes(c.id));
    }
    const defaultCfg = (diffOnlyConfigs ? configCols.filter(c => c.differs) : configCols).slice(0, 4);
    const defaultSum = summaryCols.filter(c => c.numeric).slice(0, 4);
    return [...defaultCfg, ...defaultSum];
  }, [customCols, allDynamic, configCols, summaryCols, diffOnlyConfigs]);

  const visibleRuns = useMemo(
    () =>
      filterAndSortRuns(runs, {
        search,
        statusFilter,
        groupId: groupFilter || undefined,
        filters,
        sortBy,
        descending,
      }),
    [runs, search, statusFilter, groupFilter, filters, sortBy, descending],
  );

  const groupedRows = useMemo(() => groupRunsByField(visibleRuns, groupBy)
    .flatMap(group => group.runs.map(run => ({ label: group.label, run }))), [visibleRuns, groupBy]);
  const currentPage = Math.min(pageIndex, Math.max(0, Math.ceil(groupedRows.length / PAGE_SIZE) - 1));
  const pageRows = groupedRows.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
  const grouped = [...new Set(pageRows.map(row => row.label))].map(label => ({
    label, runs: pageRows.filter(row => row.label === label).map(row => row.run),
  }));

  function toggleSort(colId: string) {
    if (sortBy === colId) setDescending(d => !d);
    else {
      setSortBy(colId);
      setDescending(colId.startsWith('summary.') || colId === 'row_count' || colId === 'last_step' || colId === 'last_timestamp');
    }
  }

  function addFilter() {
    if (!fField) return;
    setFilters(prev => [...prev, makeFilterSpec(fField, fOp, fVal)]);
    setFVal('');
  }

  function toggleColumn(colId: string) {
    const current = new Set(activeDynamicCols.map(c => c.id));
    if (current.has(colId)) current.delete(colId);
    else current.add(colId);
    setCustomCols([...current]);
  }

  function exportCsv() {
    const cols = [
      { id: 'name', label: 'name' },
      { id: 'id', label: 'id' },
      { id: 'status', label: 'status' },
      { id: 'source', label: 'source' },
      { id: 'row_count', label: 'row_count' },
      { id: 'last_step', label: 'last_step' },
      ...activeDynamicCols.map(c => ({ id: c.id, label: c.id })),
    ];
    const csv = runsToCsv(visibleRuns, cols);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${projectId}-runs.csv`;
    a.click();
    URL.revokeObjectURL(url);
    onToast(`Exported ${visibleRuns.length} runs to CSV`, 'success');
  }

  async function addSelectedToGroup() {
    if (!authenticated || !targetGroup || !selectedRunIds.length) return;
    setBusyGroup(true);
    try {
      await Promise.all(selectedRunIds.map(rid => api.setGroupMember(projectId, targetGroup, rid, true)));
      onToast(`Added ${selectedRunIds.length} run(s) to group`, 'success');
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to update group', 'error');
    } finally {
      setBusyGroup(false);
    }
  }

  const shownSelected = pageRows.filter(({ run }) => selectedRunIds.includes(run.id));
  const allChecked = pageRows.length > 0 && shownSelected.length >= Math.min(pageRows.length, MAX_PLOTTED_RUNS);
  const full = selectedRunIds.length >= MAX_PLOTTED_RUNS;

  return (
    <div className="wb-page">
      <div className="wb-page-header">
        <div>
          <h1>Runs Table</h1>
          <p>
            {visibleRuns.length} of {runs.length} runs · {activeDynamicCols.length} dynamic config/summary columns
          </p>
        </div>
        <div className="wb-topbar-group">
          <button className="wb-btn wb-btn-sm" onClick={() => setShowColPicker(true)}>
            Columns ({activeDynamicCols.length})
          </button>
          <button className="wb-btn wb-btn-sm" disabled={!visibleRuns.length} onClick={exportCsv}>
            Export CSV
          </button>
          {selectedRunIds.length >= 2 && (
            <a
              className="wb-btn wb-btn-sm wb-btn-primary"
              href={liveHref(projectId, 'compare', undefined, {
                compareLeft: selectedRunIds[0],
                compareRight: selectedRunIds[1],
              })}
            >
              Compare Selected (2)
            </a>
          )}
          {selectedRunIds.length >= 1 && (
            <a className="wb-btn wb-btn-sm" href={liveHref(projectId, 'runs')}>
              Plot {selectedRunIds.length} in Workspace →
            </a>
          )}
        </div>
      </div>

      {/* Search, Filter & Group Bar */}
      <div className="wb-filter-bar">
        <input
          className="wb-input"
          style={{ width: 220 }}
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Search name, ID, tags, source…"
          aria-label="Search runs table"
        />

        <select className="wb-select" aria-label="Status filter" value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
          <option value="all">All states</option>
          <option value="running">Running</option>
          <option value="finished">Finished</option>
          <option value="failed">Failed</option>
          <option value="stale">Stale</option>
        </select>

        <select className="wb-select" aria-label="Group filter" value={groupFilter} onChange={e => setGroupFilter(e.target.value)}>
          <option value="">All groups</option>
          {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
        </select>

        <label className="wb-toolbar-field">
          Group by
          <select className="wb-select" aria-label="Group rows by" value={groupBy} onChange={e => setGroupBy(e.target.value)}>
            <option value="">None</option>
            <option value="status">status</option>
            <option value="source">source</option>
            <option value="groups">run groups</option>
            {configCols.slice(0, 40).map(c => <option key={c.id} value={c.id}>{c.id}</option>)}
          </select>
        </label>

        <div className="wb-topbar-spacer" />

        {authenticated && selectedRunIds.length > 0 && groups.length > 0 && (
          <div className="wb-topbar-group">
            <select className="wb-select" aria-label="Target group" value={targetGroup} onChange={e => setTargetGroup(e.target.value)}>
              <option value="">Add {selectedRunIds.length} to group…</option>
              {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
            <button className="wb-btn wb-btn-sm" disabled={!targetGroup || busyGroup} onClick={() => void addSelectedToGroup()}>
              Add
            </button>
          </div>
        )}
      </div>

      {/* Structured Query Filter Builder */}
      <div className="wb-filter-bar">
        <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
          Filter Rule:
        </span>
        <select className="wb-select" aria-label="Filter field" value={fField} onChange={e => setFField(e.target.value)}>
          <option value="">Select field…</option>
          <option value="status">status</option>
          <option value="source">source</option>
          <option value="row_count">row_count</option>
          <option value="last_step">last_step</option>
          <option value="tags">tags</option>
          {allDynamic.slice(0, 120).map(c => <option key={c.id} value={c.id}>{c.id}</option>)}
        </select>
        <select className="wb-select" aria-label="Filter operator" value={fOp} onChange={e => setFOp(e.target.value as RunFilterSpec['op'])}>
          <option value="contains">contains</option>
          <option value="eq">=</option>
          <option value="ne">≠</option>
          <option value="gt">&gt;</option>
          <option value="gte">≥</option>
          <option value="lt">&lt;</option>
          <option value="lte">≤</option>
          <option value="exists">exists</option>
        </select>
        <input
          className="wb-input"
          style={{ width: 150 }}
          value={fVal}
          onChange={e => setFVal(e.target.value)}
          placeholder={fOp === 'exists' ? 'true / false' : 'Value'}
          aria-label="Filter value"
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addFilter(); } }}
        />
        <button className="wb-btn wb-btn-sm" disabled={!fField} onClick={addFilter}>+ Add Filter</button>

        {filters.length > 0 && (
          <div className="wb-chips" style={{ marginLeft: 8 }}>
            {filters.map((f, i) => (
              <span key={`${f.field}-${f.op}-${i}`} className="wb-chip wb-chip-accent">
                <code>{f.field} {f.op} {String(f.value ?? '')}</code>
                <button
                  type="button"
                  style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: '0 2px' }}
                  onClick={() => setFilters(prev => prev.filter((_, idx) => idx !== i))}
                >
                  ×
                </button>
              </span>
            ))}
            <button className="wb-btn wb-btn-ghost wb-btn-sm" onClick={() => setFilters([])}>Clear all</button>
          </div>
        )}
      </div>

      {/* Main Data Table */}
      {!runsLoaded ? (
        <div className="wb-empty">
          <strong>Authenticate to view runs</strong>
          <span>Apply your service token in the top bar to load runs and metrics.</span>
        </div>
      ) : !visibleRuns.length ? (
        <div className="wb-empty">
          <strong>No runs match your filters</strong>
          <span>Try clearing search or structured filter rules.</span>
        </div>
      ) : (
        <div className="wb-table-wrap">
          <table className="wb-table">
            <thead>
              <tr>
                <th style={{ width: 32 }}>
                  <input
                    type="checkbox"
                    className="wb-checkbox"
                    aria-label="Select visible runs (up to eight)"
                    checked={allChecked}
                    disabled={full && shownSelected.length === 0}
                    onChange={e =>
                      onChangeSelectedRuns(
                        e.target.checked
                          ? [...new Set([...selectedRunIds, ...pageRows.map(({ run }) => run.id)])].slice(0, MAX_PLOTTED_RUNS)
                          : selectedRunIds.filter(id => !pageRows.some(({ run }) => run.id === id)),
                      )
                    }
                  />
                </th>
                <th aria-sort={sortBy === 'name' ? (descending ? 'descending' : 'ascending') : 'none'}><button className="vm-sort-button" onClick={() => toggleSort('name')}>
                  Name {sortBy === 'name' ? (descending ? '↓' : '↑') : ''}
                </button></th>
                <th aria-sort={sortBy === 'status' ? (descending ? 'descending' : 'ascending') : 'none'}><button className="vm-sort-button" onClick={() => toggleSort('status')}>
                  State {sortBy === 'status' ? (descending ? '↓' : '↑') : ''}
                </button></th>
                <th aria-sort={sortBy === 'last_step' ? (descending ? 'descending' : 'ascending') : 'none'}><button className="vm-sort-button" onClick={() => toggleSort('last_step')}>
                  Step {sortBy === 'last_step' ? (descending ? '↓' : '↑') : ''}
                </button></th>
                <th aria-sort={sortBy === 'row_count' ? (descending ? 'descending' : 'ascending') : 'none'}><button className="vm-sort-button" onClick={() => toggleSort('row_count')}>
                  Rows {sortBy === 'row_count' ? (descending ? '↓' : '↑') : ''}
                </button></th>
                <th aria-sort={sortBy === 'source' ? (descending ? 'descending' : 'ascending') : 'none'}><button className="vm-sort-button" onClick={() => toggleSort('source')}>
                  Source {sortBy === 'source' ? (descending ? '↓' : '↑') : ''}
                </button></th>
                <th>Groups / Tags</th>
                {activeDynamicCols.map(col => (
                  <th key={col.id} aria-sort={sortBy === col.id ? (descending ? 'descending' : 'ascending') : 'none'} title={col.id}><button className="vm-sort-button" onClick={() => toggleSort(col.id)}>
                    <span style={{ color: col.group === 'config' ? 'var(--wb-cyan)' : 'var(--wb-yellow)', fontSize: 10, marginRight: 4 }}>
                      {col.group === 'config' ? 'C' : 'S'}
                    </span>
                    {col.label} {sortBy === col.id ? (descending ? '↓' : '↑') : ''}
                  </button></th>
                ))}
              </tr>
            </thead>
            <tbody>
              {grouped.map(group => (
                <Fragment key={group.label}>
                  {groupBy && (
                    <tr className="wb-table-group-row">
                      <td colSpan={7 + activeDynamicCols.length}>
                        {groupBy}: <code>{group.label}</code> ({group.runs.length})
                      </td>
                    </tr>
                  )}
                  {group.runs.map(run => {
                    const checked = selectedRunIds.includes(run.id);
                    return (
                      <tr key={run.id} className={checked ? 'selected' : ''}>
                        <td>
                          <input
                            type="checkbox"
                            className="wb-checkbox"
                            aria-label={`Select ${run.name}`}
                            checked={checked}
                            disabled={full && !checked}
                            onChange={e =>
                              onChangeSelectedRuns(
                                e.target.checked
                                  ? [...selectedRunIds, run.id].slice(0, MAX_PLOTTED_RUNS)
                                  : selectedRunIds.filter(id => id !== run.id),
                              )
                            }
                          />
                        </td>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                            <span className="wb-swatch" style={{ background: colorMap.get(run.id) || '#2e78c7', marginTop: 0 }} />
                            <a href={liveHref(projectId, 'run', run.id)} style={{ fontWeight: 600 }} title={run.id}>
                              {run.name}
                            </a>
                          </div>
                        </td>
                        <td>
                          <span className={`wb-status-badge ${statusColorClass(run.status)}`}>{run.status}</span>
                        </td>
                        <td className="wb-num">{run.last_step ?? '—'}</td>
                        <td className="wb-num">{run.row_count.toLocaleString()}</td>
                        <td><span className="wb-chip">{run.source}</span></td>
                        <td>
                          <div className="wb-chips">
                            {run.groups.map(g => <span key={g} className="wb-chip wb-chip-accent">{g}</span>)}
                            {run.tags.map(t => <span key={t} className="wb-chip">{t}</span>)}
                          </div>
                        </td>
                        {activeDynamicCols.map(col => {
                          const val = resolveRunField(run, col.id);
                          return (
                            <td key={col.id} className={col.numeric ? 'wb-num' : ''} title={val != null ? String(val) : ''}>
                              {formatMetricValue(val)}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {groupedRows.length > PAGE_SIZE && <Pager current={currentPage} count={groupedRows.length} size={PAGE_SIZE} onChange={setPageIndex} label="runs" />}

      {/* Column Picker Modal */}
      {showColPicker && (
        <div className="wb-modal-backdrop" onClick={() => setShowColPicker(false)}>
          <div className="wb-modal" role="dialog" aria-label="Configure table columns" onClick={e => e.stopPropagation()}>
            <div className="wb-modal-head">
              <h3>Configure Columns ({activeDynamicCols.length} active)</h3>
              <button className="wb-btn wb-btn-ghost wb-btn-sm" onClick={() => setShowColPicker(false)}>✕</button>
            </div>
            <div className="wb-modal-body">
              <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  className="wb-input"
                  style={{ flex: 1 }}
                  value={colSearch}
                  onChange={e => setColSearch(e.target.value)}
                  placeholder="Search config.* and summary.* columns…"
                />
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                  <input
                    type="checkbox"
                    className="wb-checkbox"
                    checked={diffOnlyConfigs}
                    onChange={e => setDiffOnlyConfigs(e.target.checked)}
                  />
                  Only differing config keys
                </label>
                <button className="wb-btn wb-btn-sm" onClick={() => setCustomCols(null)}>Reset defaults</button>
              </div>

              <div className="wb-grid-2">
                <div>
                  <h4 style={{ margin: '0 0 8px', fontSize: 12, color: 'var(--wb-cyan)' }}>
                    Config Columns ({configCols.length})
                  </h4>
                  <div style={{ maxHeight: 340, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 4, padding: 6 }}>
                    {configCols
                      .filter(c => (!diffOnlyConfigs || c.differs) && c.label.toLowerCase().includes(colSearch.toLowerCase()))
                      .map(c => (
                        <label key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 6px', cursor: 'pointer', fontSize: 12 }}>
                          <input
                            type="checkbox"
                            className="wb-checkbox"
                            checked={activeDynamicCols.some(a => a.id === c.id)}
                            onChange={() => toggleColumn(c.id)}
                          />
                          <code style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{c.label}</code>
                          {c.differs && <span className="wb-chip" style={{ marginLeft: 'auto', fontSize: 10 }}>diff</span>}
                        </label>
                      ))}
                  </div>
                </div>
                <div>
                  <h4 style={{ margin: '0 0 8px', fontSize: 12, color: 'var(--wb-yellow)' }}>
                    Summary Metric Columns ({summaryCols.length})
                  </h4>
                  <div style={{ maxHeight: 340, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 4, padding: 6 }}>
                    {summaryCols
                      .filter(c => c.label.toLowerCase().includes(colSearch.toLowerCase()))
                      .slice(0, 200)
                      .map(c => (
                        <label key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 6px', cursor: 'pointer', fontSize: 12 }}>
                          <input
                            type="checkbox"
                            className="wb-checkbox"
                            checked={activeDynamicCols.some(a => a.id === c.id)}
                            onChange={() => toggleColumn(c.id)}
                          />
                          <code style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{c.label}</code>
                        </label>
                      ))}
                  </div>
                </div>
              </div>
            </div>
            <div className="wb-modal-foot">
              <button className="wb-btn wb-btn-primary" onClick={() => setShowColPicker(false)}>Done</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
