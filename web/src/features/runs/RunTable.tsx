import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import type { Run } from '../../lib/api';
import { formatCompactNumber, runColor, shortRunLabel } from '../../lib/colors';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table';
import { RunStatusDot } from '../../components/notebook/StatusGlyph';

interface RunTableProps {
  runs: Run[];
  selectedIds: Set<string>;
  onToggleRun: (id: string) => void;
  onInspectRun: (id: string) => void;
  onHoverRun: (id: string | null) => void;
}

type SortDir = 'asc' | 'desc';

export function RunTable({ runs, selectedIds, onToggleRun, onInspectRun, onHoverRun }: RunTableProps) {
  const [sortCol, setSortCol] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<SortDir>('desc');

  const dynamicColumns = useMemo(() => {
    const summaryKeys: string[] = [];
    const configKeys: string[] = [];
    const seenSummary = new Set<string>();
    const seenConfig = new Set<string>();
    for (const run of runs) {
      for (const [k, v] of Object.entries(run.summary)) {
        if (k.startsWith('_') || typeof v !== 'number' || seenSummary.has(k)) continue;
        seenSummary.add(k);
        summaryKeys.push(k);
      }
      for (const [k, v] of Object.entries(run.config)) {
        if (k.startsWith('_') || (typeof v !== 'number' && typeof v !== 'string') || seenConfig.has(k)) continue;
        seenConfig.add(k);
        configKeys.push(k);
      }
    }
    return {
      summary: summaryKeys.slice(0, 2),
      config: configKeys.slice(0, 1),
    };
  }, [runs]);

  const sortedRuns = useMemo(() => {
    if (!sortCol) return runs;
    const factor = sortDir === 'asc' ? 1 : -1;
    const valueOf = (run: Run): number | string => {
      if (sortCol === 'name') return (run.name || run.id).toLowerCase();
      if (sortCol === 'step') return run.last_step ?? -1;
      if (sortCol.startsWith('cfg:')) {
        const v = run.config[sortCol.slice(4)];
        return typeof v === 'number' ? v : typeof v === 'string' ? v.toLowerCase() : '';
      }
      if (sortCol.startsWith('sum:')) {
        const v = run.summary[sortCol.slice(4)];
        return typeof v === 'number' ? v : Number.NEGATIVE_INFINITY;
      }
      return '';
    };
    return [...runs].sort((a, b) => {
      const va = valueOf(a);
      const vb = valueOf(b);
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * factor;
      return String(va).localeCompare(String(vb)) * factor;
    });
  }, [runs, sortCol, sortDir]);

  function toggleSort(col: string) {
    if (sortCol === col) {
      setSortDir(d => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortCol(col);
      setSortDir('desc');
    }
  }

  function renderSortIcon(col: string) {
    if (sortCol !== col) return <ArrowUpDown className="h-3 w-3 opacity-45" strokeWidth={1.6} />;
    return sortDir === 'asc'
      ? <ArrowUp className="h-3 w-3 text-[var(--accent)]" strokeWidth={1.8} />
      : <ArrowDown className="h-3 w-3 text-[var(--accent)]" strokeWidth={1.8} />;
  }

  return (
    <div className="overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="whitespace-nowrap">
              <button type="button" onClick={() => toggleSort('name')} className="inline-flex items-center gap-1 hover:text-[var(--ink-primary)] cursor-pointer">
                <span>Run</span>
                {renderSortIcon('name')}
              </button>
            </TableHead>
            <TableHead className="whitespace-nowrap">
              <button type="button" onClick={() => toggleSort('step')} className="inline-flex items-center gap-1 hover:text-[var(--ink-primary)] cursor-pointer">
                <span>Step</span>
                {renderSortIcon('step')}
              </button>
            </TableHead>
            {dynamicColumns.config.map(key => (
              <TableHead key={`cfg:${key}`} className="whitespace-nowrap">
                <button type="button" onClick={() => toggleSort(`cfg:${key}`)} className="inline-flex items-center gap-1 hover:text-[var(--ink-primary)] cursor-pointer">
                  <span>{key.split('.').pop() ?? key}</span>
                  {renderSortIcon(`cfg:${key}`)}
                </button>
              </TableHead>
            ))}
            {dynamicColumns.summary.map(key => (
              <TableHead key={`sum:${key}`} className="whitespace-nowrap">
                <button type="button" onClick={() => toggleSort(`sum:${key}`)} className="inline-flex items-center gap-1 hover:text-[var(--ink-primary)] cursor-pointer">
                  <span>{key.split('/').pop() ?? key}</span>
                  {renderSortIcon(`sum:${key}`)}
                </button>
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {sortedRuns.map((run, idx) => {
            const checked = selectedIds.has(run.id);
            const color = runColor(run.id, idx);
            return (
              <TableRow
                key={run.id}
                onMouseEnter={() => onHoverRun(run.id)}
                onMouseLeave={() => onHoverRun(null)}
              >
                <TableCell className="whitespace-nowrap">
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onToggleRun(run.id)}
                      aria-label={`选择 ${run.name || run.id}`}
                      className="h-3.5 w-3.5 cursor-pointer accent-[var(--accent)]"
                    />
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ background: color, opacity: checked ? 1 : 0.25 }}
                    />
                    <button
                      type="button"
                      onClick={() => onInspectRun(run.id)}
                      className="max-w-[140px] truncate text-left font-medium hover:underline cursor-pointer"
                      style={{ color: checked ? 'var(--ink-primary)' : 'var(--ink-muted)' }}
                    >
                      {shortRunLabel(run.name, run.id)}
                    </button>
                    <RunStatusDot status={run.status} />
                  </div>
                </TableCell>
                <TableCell className="whitespace-nowrap font-mono-num text-xs text-[var(--ink-secondary)]">
                  {run.last_step ?? '—'}
                </TableCell>
                {dynamicColumns.config.map(key => {
                  const v = run.config[key];
                  return (
                    <TableCell key={`cfg:${key}`} className="whitespace-nowrap font-mono-num text-xs text-[var(--ink-secondary)]">
                      {typeof v === 'number' ? formatCompactNumber(v, 3) : typeof v === 'string' ? v : '—'}
                    </TableCell>
                  );
                })}
                {dynamicColumns.summary.map(key => {
                  const v = run.summary[key];
                  return (
                    <TableCell key={`sum:${key}`} className="whitespace-nowrap font-mono-num text-xs font-medium text-[var(--ink-primary)]">
                      {typeof v === 'number' ? formatCompactNumber(v, 3) : '—'}
                    </TableCell>
                  );
                })}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
