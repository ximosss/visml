import { METRIC_BY_KEY } from '../data/sample';
import { deletePage, restorePage, useStore } from '../store';
import { RunTag, ago } from './common';

export function HistoryTab() {
  const st = useStore(s => s);
  const closed = st.pages.filter(p => p.status === 'closed').sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
  return (
    <div className="scroll pad">
      <h2>History</h2>
      <p className="muted">关闭的指标页保存在这里。恢复的是原来那一页:图、指标卡、趋势判断和对话记录都在。agent 会话不会保留,继续提问时会开新会话并带入摘要。</p>
      {!closed.length ? (
        <div className="empty">还没有关闭过的页面</div>
      ) : (
        <table className="tbl">
          <thead>
            <tr>
              <th>指标</th>
              <th>Runs</th>
              <th>对话</th>
              <th>趋势判断</th>
              <th>Agent</th>
              <th>关闭于</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {closed.map(p => {
              const m = METRIC_BY_KEY[p.metricKey];
              const n = p.events.filter(e => e.type === 'user' || e.type === 'agent').length;
              return (
                <tr key={p.id}>
                  <td>
                    <b>{m.title}</b>
                    <div className="mono muted">{m.key}</div>
                  </td>
                  <td>
                    {p.runIds.map(id => (
                      <RunTag key={id} id={id} liveStep={st.liveStep} />
                    ))}
                  </td>
                  <td>{n ? `${n} 条消息` : '—'}</td>
                  <td>{p.trend ? '有' : '—'}</td>
                  <td>{n ? p.agent : '—'}</td>
                  <td className="muted">{p.closedAt ? ago(p.closedAt) : ''}</td>
                  <td className="nowrap">
                    <button className="btn primary" onClick={() => restorePage(p.id)}>
                      恢复
                    </button>
                    <button className="btn" onClick={() => deletePage(p.id)}>
                      删除
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
