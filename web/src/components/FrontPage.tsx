import { PROJECT, RUNS } from '../data/sample';
import { navigate, toast } from '../store';

const RECENT = [
  { id: PROJECT.id, desc: 'RLVR · Qwen3-4B · BIRD text-to-SQL', runs: RUNS.length, when: '刚刚', real: true },
  { id: 'rlvr-math', desc: 'RLVR · 数学推理', runs: 11, when: '2 天前', real: false },
  { id: 'opd-distill', desc: 'OPD · 从 32B 蒸馏到 4B', runs: 6, when: '上周', real: false },
  { id: 'sft-sql-warmup', desc: 'SFT · SQL 预热', runs: 3, when: '3 周前', real: false },
];

export function FrontPage() {
  return (
    <div className="front">
      <div className="front-box">
        <h1>Vis-ML</h1>
        <p className="muted">个人用的实验平台:看实验、问 agent、记想法。这是前端演示,数据是写死的样例。</p>
        <div className="front-grid">
          <div className="front-actions">
            <button onClick={() => toast('演示里没有实现新建项目')}>＋ New project</button>
            <button onClick={() => toast('演示里没有实现导入项目')}>↓ Import project</button>
            <button onClick={() => toast('演示里没有实现导出项目')}>↑ Export project</button>
          </div>
          <div className="front-recent">
            <div className="label">History</div>
            {RECENT.map(p => (
              <button key={p.id} className={'recent' + (p.real ? '' : ' off')} onClick={() => (p.real ? navigate('runs') : toast('演示里只有 bird-text2sql-rl 可以打开'))}>
                <b>{p.id}</b>
                <span className="muted">{p.desc}</span>
                <span className="muted right">
                  {p.runs} runs · {p.when}
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
