import { memo, useMemo, useState } from 'react';
import { GROUPS, METRICS, METRIC_BY_KEY, PROJECT, RUNS, RUN_BY_ID, SECTIONS, getSeries, runStatus, runStep } from '../data/sample';
import { openMetricPage, setState, toggleRun, useStore } from '../store';
import { Chart } from './Chart';
import { StatusBadge } from './common';

const Panel = memo(function Panel({ metricKey, runIds, stepsKey, smooth, summary, opened }: { metricKey: string; runIds: string[]; stepsKey: string; smooth: number; summary: string | null; opened: number }) {
  const m = METRIC_BY_KEY[metricKey];
  const series = useMemo(() => {
    const steps = stepsKey.split(',').map(Number);
    return runIds.map((id, i) => ({ id, name: id, color: RUN_BY_ID[id].color, data: getSeries(id, metricKey, steps[i]) }));
  }, [runIds, metricKey, stepsKey]);
  return (
    <div className="panel">
      <div className="panel-head">
        <div className="panel-title" title={m.key}>
          {m.title}
        </div>
        {opened > 0 && <span className="tag">已打开 {opened}</span>}
        <button className="expand" title="展开为指标页" onClick={() => openMetricPage(metricKey, runIds)}>
          ↗ 展开
        </button>
      </div>
      <div className={'panel-sub' + (summary ? '' : ' none')} title={summary ?? ''}>
        {summary ?? '还没有指标卡'}
      </div>
      {runIds.length ? <Chart series={series} smooth={smooth} height={190} digits={m.digits} /> : <div className="empty" style={{ height: 190 }}>没有选中的 run</div>}
    </div>
  );
});

export function RunsTab() {
  const st = useStore(s => s);
  const [q, setQ] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  let re: RegExp | null = null;
  try {
    re = q ? new RegExp(q, 'i') : null;
  } catch {
    re = null;
  }
  const shown = METRICS.filter(m => !re || re.test(m.title) || re.test(m.key));
  const stepsKey = st.visibleRuns.map(id => runStep(RUN_BY_ID[id], st.liveStep)).join(',');

  return (
    <div className="runs">
      <aside className="runlist">
        <div className="label">Runs · {RUNS.length}</div>
        {RUNS.map(r => {
          const status = runStatus(r, st.liveStep);
          const step = runStep(r, st.liveStep);
          const on = st.visibleRuns.includes(r.id);
          return (
            <label key={r.id} className={'runrow' + (on ? ' on' : '')}>
              <input type="checkbox" checked={on} onChange={() => toggleRun(r.id)} />
              <i style={{ background: r.color }} />
              <div className="runrow-main">
                <div className="runrow-id">
                  {r.id} <StatusBadge status={status} />
                </div>
                <div className="runrow-name" title={r.name}>
                  {r.name}
                </div>
                <div className="runrow-meta">
                  step {step}/{PROJECT.maxStep} · {r.commit}
                  {r.dirty ? '+' : ''}
                </div>
                <div className="bar">
                  <span className={status} style={{ width: `${(step / PROJECT.maxStep) * 100}%` }} />
                </div>
              </div>
            </label>
          );
        })}
        <div className="label" style={{ marginTop: 16 }}>
          Run 组 · {GROUPS.length}
        </div>
        {GROUPS.map(g => (
          <button key={g.id} className="grouprow" title="只显示这一组的 run" onClick={() => setState(s => ({ ...s, visibleRuns: [...g.runs] }))}>
            <b>{g.name}</b>
            <span className="muted">{g.runs.join(' · ')}</span>
          </button>
        ))}
      </aside>
      <div className="runs-main">
        <div className="toolbar">
          <input className="search" placeholder="用正则筛选面板,例如 reward|kl" value={q} onChange={e => setQ(e.target.value)} />
          <label className="slider">
            平滑 {st.runsSmooth.toFixed(2)}
            <input type="range" min={0} max={0.99} step={0.01} value={st.runsSmooth} onChange={e => setState(s => ({ ...s, runsSmooth: +e.target.value }))} />
          </label>
          <span className="muted">点面板右上角的“展开”,把指标打开成带 agent 对话的标签页</span>
        </div>
        <div className="scroll">
          {SECTIONS.map(sec => {
            const ms = shown.filter(m => m.section === sec);
            if (!ms.length) return null;
            return (
              <div key={sec} className="section">
                <button className="section-head" onClick={() => setCollapsed(c => ({ ...c, [sec]: !c[sec] }))}>
                  <span>{collapsed[sec] ? '▸' : '▾'}</span> {sec} <em>{ms.length}</em>
                </button>
                {!collapsed[sec] && (
                  <div className="panels">
                    {ms.map(m => (
                      <Panel
                        key={m.key}
                        metricKey={m.key}
                        runIds={st.visibleRuns}
                        stepsKey={stepsKey}
                        smooth={st.runsSmooth}
                        summary={st.cards[m.key]?.summary ?? null}
                        opened={st.pages.filter(p => p.status === 'open' && p.metricKey === m.key).length}
                      />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          {!shown.length && <div className="empty">没有匹配的面板</div>}
        </div>
      </div>
    </div>
  );
}
