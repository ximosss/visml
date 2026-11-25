import { closePage } from '../agent';
import { METRIC_BY_KEY, PROJECT, RUNS, runStatus } from '../data/sample';
import { goFront, navigate, useStore } from '../store';
import type { Tab } from '../types';
import { HistoryTab } from './HistoryTab';
import { IdeaTab } from './IdeaTab';
import { MetricPage } from './MetricPage';
import { OverviewTab } from './OverviewTab';
import { RunsTab } from './RunsTab';

const FIXED: [Tab, string, string][] = [
  ['overview', '◎', 'Overview'],
  ['runs', '▤', 'Runs'],
  ['idea', '✎', 'Idea'],
  ['history', '↺', 'History'],
];

export function ProjectView() {
  const st = useStore(s => s);
  if (st.route.view !== 'project') return null;
  const tab = st.route.tab;
  const open = st.pages.filter(p => p.status === 'open');
  const closed = st.pages.filter(p => p.status === 'closed').length;
  const live = RUNS.some(r => runStatus(r, st.liveStep) === 'running');
  return (
    <div className="project">
      <header className="topbar">
        <button className="crumb" onClick={goFront}>
          Vis-ML
        </button>
        <span className="muted">/</span>
        <b>{PROJECT.id}</b>
        <span className="grow" />
        {live && (
          <span className="livebadge">
            <i /> 有 run 在运行,数据实时更新
          </span>
        )}
        <span className="tag demo">前端演示 · 样例数据</span>
      </header>
      <nav className="tabbar">
        <div className="tabs fixed">
          {FIXED.map(([id, icon, name]) => (
            <button key={id} className={'tab' + (tab === id ? ' on' : '')} onClick={() => navigate(id)}>
              <span className="tab-ico">{icon}</span>
              {name}
              {id === 'history' && closed > 0 && <em>{closed}</em>}
            </button>
          ))}
        </div>
        <div className="tabs extra">
          {open.map(p => {
            const id: Tab = `page:${p.id}`;
            const m = METRIC_BY_KEY[p.metricKey];
            return (
              <div
                key={p.id}
                className={'tab page' + (tab === id ? ' on' : '')}
                title={`${m.key}\n${p.runIds.join(' · ')}`}
                onClick={() => navigate(id)}
                onAuxClick={e => e.button === 1 && closePage(p.id)}
              >
                {p.running && <i className="spin" />}
                <span className="tab-title">{m.title}</span>
                <em>{p.runIds.length} run</em>
                <button
                  className="x"
                  aria-label="关闭"
                  onClick={e => {
                    e.stopPropagation();
                    closePage(p.id);
                  }}
                >
                  ×
                </button>
              </div>
            );
          })}
          {!open.length && <span className="tabs-hint">从 Runs 里展开一个指标,它会出现在这里</span>}
        </div>
      </nav>
      <main className="content">
        {tab === 'overview' ? <OverviewTab /> : tab === 'runs' ? <RunsTab /> : tab === 'idea' ? <IdeaTab /> : tab === 'history' ? <HistoryTab /> : <MetricPage pageId={tab.slice(5)} />}
      </main>
    </div>
  );
}
