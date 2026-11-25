import { useState } from 'react';
import { UPDATES } from '../data/notes';
import { GROUPS, METRIC_BY_KEY, PROJECT, RUN_BY_ID, getSeries, runStatus, runStep } from '../data/sample';
import { listCards, noteTitle, parseNote, setFrontmatter, type IdeaCard } from '../lib/notes';
import { fmtMetric } from '../lib/reports';
import { openMetricPage, openNote, setNote, setState, useStore } from '../store';
import type { State } from '../types';
import { Md, RunTag } from './common';

const COLUMNS: [string, string][] = [
  ['idea', '想法'],
  ['doing', '进行中'],
  ['done', '已有结论'],
  ['dropped', '放弃'],
];

const VERDICT: Record<string, string> = { supported: '支持假设', refuted: '不支持假设', unclear: '不确定' };

function CardView({ c }: { c: IdeaCard }) {
  return (
    <div className="kcard" draggable onDragStart={e => e.dataTransfer.setData('text/plain', c.path)} onClick={() => openNote(c.path)}>
      <b>{c.title}</b>
      {c.hypothesis && <p>{c.hypothesis}</p>}
      <div className="kcard-foot">
        {c.verdict && <span className={'tag v-' + c.verdict}>{VERDICT[c.verdict] ?? c.verdict}</span>}
        {c.groups.map(g => (
          <span key={g} className="tag">
            {GROUPS.find(x => x.id === g)?.name ?? g}
          </span>
        ))}
        {c.project && c.project !== PROJECT.id && <span className="tag foreign">来自 {c.project}</span>}
      </div>
    </div>
  );
}

function Plan({ st }: { st: State }) {
  const cards = listCards(st.notes);
  const [over, setOver] = useState<string | null>(null);
  return (
    <div className="scroll pad">
      <p className="muted">每张卡片是 cards/ 目录下的一篇 markdown,状态写在文件开头。拖动卡片会改写文件里的 status;点卡片打开文件。</p>
      <div className="kanban">
        {COLUMNS.map(([key, name]) => {
          const list = cards.filter(c => c.status === key);
          return (
            <div
              key={key}
              className={'kcol' + (over === key ? ' over' : '')}
              onDragOver={e => {
                e.preventDefault();
                setOver(key);
              }}
              onDragLeave={() => setOver(o => (o === key ? null : o))}
              onDrop={e => {
                e.preventDefault();
                setOver(null);
                const path = e.dataTransfer.getData('text/plain');
                if (st.notes[path]) setNote(path, setFrontmatter(st.notes[path], 'status', key));
              }}
            >
              <div className="kcol-head">
                {name} <em>{list.length}</em>
              </div>
              {list.map(c => (
                <CardView key={c.path} c={c} />
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Progress({ st }: { st: State }) {
  const doing = listCards(st.notes).filter(c => c.status === 'doing');
  return (
    <div className="scroll pad">
      <p className="muted">run 的状态和进度从数据自动汇总,不靠 agent 汇报。下面的“更新”是 agent 写的判断。</p>
      {!doing.length && <div className="empty">没有进行中的想法</div>}
      {doing.map(c => {
        const groups = GROUPS.filter(g => c.groups.includes(g.id));
        const runIds = [...new Set(groups.flatMap(g => g.runs))];
        const counts: Record<string, number> = {};
        for (const id of runIds) {
          const s = runStatus(RUN_BY_ID[id], st.liveStep);
          counts[s] = (counts[s] ?? 0) + 1;
        }
        return (
          <section key={c.path} className="box">
            <h3>
              <button className="link" onClick={() => openNote(c.path)}>
                {c.title}
              </button>
              {c.project && c.project !== PROJECT.id && <span className="tag foreign">来自 {c.project}</span>}
            </h3>
            <p className="muted">假设:{c.hypothesis}</p>
            <p>
              {runIds.length} 个 run:{counts.finished ?? 0} 完成,{counts.running ?? 0} 运行中,{counts.failed ?? 0} 失败
            </p>
            {groups.map(g => {
              const m = METRIC_BY_KEY[g.objective];
              return (
                <div key={g.id} className="pgroup">
                  <div className="pgroup-head">
                    <b>{g.name}</b>
                    <span className="muted">目标指标 {m.title}</span>
                    <button className="link" onClick={() => openMetricPage(g.objective, g.runs)}>
                      打开对比 ↗
                    </button>
                  </div>
                  {g.runs.map(id => {
                    const r = RUN_BY_ID[id];
                    const step = runStep(r, st.liveStep);
                    const s = getSeries(id, g.objective, step);
                    const last = s.length ? s[s.length - 1][1] : NaN;
                    return (
                      <div key={id} className="prun">
                        <RunTag id={id} liveStep={st.liveStep} />
                        <div className="bar">
                          <span className={runStatus(r, st.liveStep)} style={{ width: `${(step / PROJECT.maxStep) * 100}%` }} />
                        </div>
                        <span className="muted">
                          step {step}/{PROJECT.maxStep}
                        </span>
                        <span>
                          最新 {fmtMetric(m, last)}
                          {m.key === PROJECT.primaryMetric && <em className="muted"> / 目标 {PROJECT.target}</em>}
                        </span>
                      </div>
                    );
                  })}
                </div>
              );
            })}
            <div className="updates">
              <div className="label">更新</div>
              {(UPDATES[c.path] ?? []).map((u, i) => (
                <div key={i} className="update">
                  <span className="muted">{u.minsAgo < 60 ? `${u.minsAgo} 分钟前` : u.minsAgo < 1440 ? `${Math.floor(u.minsAgo / 60)} 小时前` : `${Math.floor(u.minsAgo / 1440)} 天前`}</span>
                  <span className="tag">{u.by}</span>
                  <span>{u.text}</span>
                </div>
              ))}
              {!UPDATES[c.path]?.length && <div className="muted">还没有更新</div>}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function Notes({ st }: { st: State }) {
  const [mode, setMode] = useState<'preview' | 'source'>('preview');
  const path = st.idea.path;
  const text = st.notes[path] ?? '';
  const { fm, body } = parseNote(text);
  const keys = Object.keys(fm);
  return (
    <div className="note">
      <div className="toolbar">
        <span className="mono">{path}</span>
        <div className="seg">
          <button className={mode === 'preview' ? 'on' : ''} onClick={() => setMode('preview')}>
            预览
          </button>
          <button className={mode === 'source' ? 'on' : ''} onClick={() => setMode('source')}>
            源码
          </button>
        </div>
        <span className="muted">普通的 markdown 文件。蓝色的链接是 vis:// 地址,点了会打开对应的指标页。</span>
      </div>
      {mode === 'source' ? (
        <textarea className="source" value={text} spellCheck={false} onChange={e => setNote(path, e.target.value)} />
      ) : (
        <div className="scroll pad">
          <div className="note-body">
            {keys.length > 0 && (
              <dl className="kv props">
                {keys.map(k => (
                  <span key={k} style={{ display: 'contents' }}>
                    <dt>{k}</dt>
                    <dd>{Array.isArray(fm[k]) ? (fm[k] as string[]).join(', ') || '—' : (fm[k] as string) || '—'}</dd>
                  </span>
                ))}
              </dl>
            )}
            <Md text={body} />
          </div>
        </div>
      )}
    </div>
  );
}

export function IdeaTab() {
  const st = useStore(s => s);
  const sub = st.idea.sub;
  const setSub = (s2: State['idea']['sub']) => setState(s => ({ ...s, idea: { ...s.idea, sub: s2 } }));
  const paths = Object.keys(st.notes).sort((a, b) => (a.includes('/') ? 1 : 0) - (b.includes('/') ? 1 : 0) || a.localeCompare(b));
  let dir = '';
  return (
    <div className="idea">
      <aside className="idea-nav">
        <button className={sub === 'plan' ? 'on' : ''} onClick={() => setSub('plan')}>
          plan
        </button>
        <button className={sub === 'progress' ? 'on' : ''} onClick={() => setSub('progress')}>
          progress
        </button>
        <button className={sub === 'notes' ? 'on' : ''} onClick={() => setSub('notes')}>
          notes
        </button>
        <div className="files">
          {paths.map(p => {
            const d = p.includes('/') ? p.slice(0, p.indexOf('/')) : '';
            const head = d !== dir ? <div className="dir">{d}/</div> : null;
            dir = d;
            return (
              <span key={p} style={{ display: 'contents' }}>
                {head}
                <button className={'file' + (sub === 'notes' && st.idea.path === p ? ' on' : '') + (d ? ' in' : '')} title={p} onClick={() => openNote(p)}>
                  {noteTitle(p, st.notes[p])}
                </button>
              </span>
            );
          })}
        </div>
      </aside>
      {sub === 'plan' ? <Plan st={st} /> : sub === 'progress' ? <Progress st={st} /> : <Notes st={st} />}
    </div>
  );
}
