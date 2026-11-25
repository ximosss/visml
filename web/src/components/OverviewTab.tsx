import { GROUPS, METRIC_BY_KEY, PROJECT, REGISTRY, RUNS, RUN_BY_ID, runStatus } from '../data/sample';
import { listCards } from '../lib/notes';
import { openMetricPage, useStore } from '../store';
import { RunTag } from './common';

export function OverviewTab() {
  const st = useStore(s => s);
  const counts = { finished: 0, running: 0, failed: 0 };
  for (const r of RUNS) counts[runStatus(r, st.liveStep)]++;
  const cards = listCards(st.notes);
  return (
    <div className="scroll pad">
      <div className="ov-grid">
        <section className="box">
          <h3>
            项目简介 <span className="tag">agent 的默认上下文</span>
          </h3>
          <p>{PROJECT.brief}</p>
        </section>
        <section className="box">
          <h3>元信息</h3>
          <dl className="kv">
            <dt>项目</dt>
            <dd>{PROJECT.id}</dd>
            <dt>代码仓库</dt>
            <dd className="mono">{PROJECT.repo}</dd>
            <dt>当前 HEAD</dt>
            <dd className="mono">{PROJECT.head}</dd>
            <dt>主要指标</dt>
            <dd>
              {METRIC_BY_KEY[PROJECT.primaryMetric].title} · 目标 {PROJECT.target}
            </dd>
            <dt>基线</dt>
            <dd>
              <RunTag id={PROJECT.baselineRun} liveStep={st.liveStep} />
            </dd>
            <dt>Runs</dt>
            <dd>
              {RUNS.length} 个:{counts.finished} 完成,{counts.running} 运行中,{counts.failed} 失败
            </dd>
            <dt>想法卡片</dt>
            <dd>{cards.length} 张</dd>
          </dl>
        </section>
        <section className="box wide">
          <h3>Run 组</h3>
          <table className="tbl">
            <thead>
              <tr>
                <th>名称</th>
                <th>类型</th>
                <th>Runs</th>
                <th>目标指标</th>
                <th>关联的想法</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {GROUPS.map(g => (
                <tr key={g.id}>
                  <td>{g.name}</td>
                  <td className="muted">{g.kind}</td>
                  <td>
                    {g.runs.map(id => (
                      <RunTag key={id} id={id} liveStep={st.liveStep} />
                    ))}
                  </td>
                  <td>
                    {METRIC_BY_KEY[g.objective].title} · {g.goal === 'max' ? '越大越好' : '越小越好'}
                  </td>
                  <td className="muted">
                    {cards
                      .filter(c => c.groups.includes(g.id))
                      .map(c => c.title)
                      .join('、') || '—'}
                  </td>
                  <td>
                    <button className="link" onClick={() => openMetricPage(g.objective, g.runs)}>
                      打开对比 ↗
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <section className="box wide">
          <h3>
            Registry <span className="tag">只登记引用,不复制文件</span>
          </h3>
          <table className="tbl">
            <thead>
              <tr>
                <th>模型</th>
                <th>版本</th>
                <th>别名</th>
                <th>大小</th>
                <th>产出它的 run</th>
                <th>位置</th>
              </tr>
            </thead>
            <tbody>
              {REGISTRY.models.map(m => (
                <tr key={m.name + m.version}>
                  <td>{m.name}</td>
                  <td>{m.version}</td>
                  <td>
                    <span className="tag">{m.alias}</span>
                  </td>
                  <td>{m.size}</td>
                  <td>{RUN_BY_ID[m.producedBy] ? <RunTag id={m.producedBy} liveStep={st.liveStep} /> : '—'}</td>
                  <td className="mono muted">{m.ref}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <table className="tbl" style={{ marginTop: 12 }}>
            <thead>
              <tr>
                <th>数据集</th>
                <th>版本</th>
                <th>别名</th>
                <th>行数</th>
                <th>用过它的 run</th>
                <th>位置</th>
              </tr>
            </thead>
            <tbody>
              {REGISTRY.datasets.map(d => (
                <tr key={d.name}>
                  <td>{d.name}</td>
                  <td>{d.version}</td>
                  <td>
                    <span className="tag">{d.alias}</span>
                  </td>
                  <td>{d.rows.toLocaleString('en-US')}</td>
                  <td>{d.usedBy} 个</td>
                  <td className="mono muted">{d.ref}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </div>
    </div>
  );
}
