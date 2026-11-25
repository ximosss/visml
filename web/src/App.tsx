import { useEffect } from 'react';
import { FrontPage } from './components/FrontPage';
import { ProjectView } from './components/ProjectView';
import { Modal, ago } from './components/common';
import { METRIC_BY_KEY } from './data/sample';
import { applyHash, getState, resolvePendingOpen, routeToHash, startLive, useStore } from './store';

export default function App() {
  const st = useStore(s => s);
  const hash = routeToHash(st);

  useEffect(() => startLive(), []);

  useEffect(() => {
    if (location.hash && location.hash !== '#/') applyHash(location.hash);
    const on = () => {
      if (decodeURI(location.hash) !== routeToHash(getState())) applyHash(location.hash);
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  useEffect(() => {
    if (decodeURI(location.hash) !== hash) location.hash = hash;
  }, [hash]);

  const po = st.pendingOpen;
  const old = po ? st.pages.find(p => p.id === po.closedId) : undefined;

  return (
    <>
      {st.route.view === 'front' ? <FrontPage /> : <ProjectView />}
      {po && old && (
        <Modal
          title="History 里有同一页"
          onClose={() => resolvePendingOpen('cancel')}
          footer={
            <>
              <button className="btn primary" onClick={() => resolvePendingOpen('restore')}>
                恢复那一页
              </button>
              <button className="btn" onClick={() => resolvePendingOpen('new')}>
                新建一页
              </button>
              <button className="btn" onClick={() => resolvePendingOpen('cancel')}>
                取消
              </button>
            </>
          }
        >
          <p>
            <b>{METRIC_BY_KEY[po.metricKey].title}</b> 加上这 {po.runIds.length} 个 run({po.runIds.join('、')}),之前打开过一页,{old.closedAt ? ago(old.closedAt) : ''}关闭,里面有 {old.events.filter(e => e.type === 'user' || e.type === 'agent').length} 条消息
            {old.trend ? '和一份趋势判断' : ''}。
          </p>
          <p className="muted">恢复会带回原来的对话记录;新建则从空白开始,旧的那页仍留在 History 里。</p>
        </Modal>
      )}
      {st.toast && <div className="toast">{st.toast}</div>}
    </>
  );
}
