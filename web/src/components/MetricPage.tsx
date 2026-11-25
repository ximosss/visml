import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { cancelTurn, resolvePermission, runTurn, switchAgent, type Intent } from '../agent';
import { CHANGED_SINCE, METRIC_BY_KEY, PROJECT, RUN_BY_ID, getSeries, runStep } from '../data/sample';
import { KIND_WORD, assemble, mentionCandidates, pageChips, type Candidate } from '../lib/context';
import { nextId, updatePage, useStore } from '../store';
import { AGENTS, type Page, type State, type ThreadEvent } from '../types';
import { Chart, type Mark } from './Chart';
import { Md, Modal, RunTag, ago } from './common';

function Section({ n, title, extra, children }: { n: number; title: string; extra?: ReactNode; children: ReactNode }) {
  return (
    <section className="msec">
      <h3>
        <span className="num">{n}</span>
        {title}
        <span className="grow" />
        {extra}
      </h3>
      {children}
    </section>
  );
}

function EventView({ e, pageId }: { e: ThreadEvent; pageId: string }) {
  if (e.type === 'notice') return <div className="ev notice">{e.text}</div>;
  if (e.type === 'user')
    return (
      <div className="ev user">
        <div className="bubble">{e.text}</div>
        <div className="ev-meta" title={e.context.labels.join('\n')}>
          上下文 {e.context.labels.length} 项
          {e.changes.length > 0 && <span className="changes">变化:{e.changes.join(' ')}</span>}
        </div>
      </div>
    );
  if (e.type === 'tool')
    return (
      <div className={'ev tool ' + e.status}>
        <span className="ico">{e.status === 'running' ? <i className="spin" /> : e.status === 'done' ? '✓' : e.status === 'error' ? '✕' : '–'}</span>
        <code>{e.title}</code>
        {e.result && <span className="res">{e.result}</span>}
        {e.status === 'cancelled' && <span className="res">已取消</span>}
      </div>
    );
  if (e.type === 'permission')
    return (
      <div className={'ev perm ' + e.status}>
        <b>{e.title}</b>
        <code>{e.detail}</code>
        {e.status === 'pending' ? (
          <div className="perm-actions">
            <button className="btn primary" onClick={() => resolvePermission(e.id, true)}>
              允许
            </button>
            <button className="btn" onClick={() => resolvePermission(e.id, false)}>
              拒绝
            </button>
            <span className="muted">agent 的写操作要经过你同意;没有浏览器连接时会超时拒绝</span>
          </div>
        ) : (
          <span className="muted">{e.status === 'allowed' ? '已允许' : '已拒绝'}</span>
        )}
      </div>
    );
  return (
    <div className="ev agent" data-page={pageId}>
      <Md text={e.text || '…'} />
      {e.streaming && <i className="cursor" />}
    </div>
  );
}

function Chat({ page, st, onPreview }: { page: Page; st: State; onPreview: () => void }) {
  const chips = pageChips(page, st);
  const [menu, setMenu] = useState<{ query: string; fromInput: boolean } | null>(null);
  const [idx, setIdx] = useState(0);
  const msgs = useRef<HTMLDivElement>(null);
  const last = page.events[page.events.length - 1];
  const lastLen = last && last.type === 'agent' ? last.text.length : 0;
  useEffect(() => {
    const el = msgs.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [page.id, page.events.length, lastLen]);

  const cands: Candidate[] = menu
    ? mentionCandidates(page, st).filter(c => !menu.query || (c.label + ' ' + (c.hint ?? '')).toLowerCase().includes(menu.query.toLowerCase()))
    : [];
  const active = Math.min(idx, Math.max(0, cands.length - 1));

  const pick = (c: Candidate) => {
    updatePage(page.id, p => ({
      ...p,
      extraChips: [...p.extraChips, { id: nextId('chip'), kind: c.kind, label: c.label, address: c.address }],
      draft: menu?.fromInput ? p.draft.replace(/@[^\s@]*$/, '') : p.draft,
    }));
    setMenu(null);
  };

  const removeChip = (id: string, auto: boolean) => {
    if (id === 'selection') updatePage(page.id, p => ({ ...p, selection: null }));
    else if (auto) updatePage(page.id, p => ({ ...p, removedAuto: [...p.removedAuto, id] }));
    else updatePage(page.id, p => ({ ...p, extraChips: p.extraChips.filter(c => c.id !== id) }));
  };

  const send = (text: string, intent?: Intent) => {
    const t = text.trim();
    if (!t || page.running) return;
    setMenu(null);
    void runTurn(page.id, t, intent);
  };

  const onDraft = (v: string) => {
    updatePage(page.id, p => ({ ...p, draft: v }));
    const m = v.match(/@([^\s@]*)$/);
    if (m) {
      setMenu({ query: m[1], fromInput: true });
      setIdx(0);
    } else if (menu?.fromInput) setMenu(null);
  };

  const card = st.cards[page.metricKey];
  const quick: [string, Intent][] = [['判断趋势', 'trend'], ['解释这个指标', 'explain']];
  if (page.runIds.length > 1) quick.push(['比较这些 run', 'compare']);
  if (page.selection) quick.push([`这段(${page.selection.from}..${page.selection.to})为什么变化`, 'region']);
  if (!card) quick.push(['生成指标卡', 'card']);

  let lastKind = '';
  return (
    <div className="chat">
      <div className="ctxbar">
        <div className="ctx-head">
          <span className="label">上下文 · {chips.length} 项</span>
          <button className="link" onClick={() => { setMenu({ query: '', fromInput: false }); setIdx(0); }}>
            ＋ 添加
          </button>
          <button className="link" onClick={onPreview}>
            预览发送内容
          </button>
          {page.removedAuto.length > 0 && (
            <button className="link" onClick={() => updatePage(page.id, p => ({ ...p, removedAuto: [] }))}>
              恢复默认
            </button>
          )}
        </div>
        <div className="chips">
          {chips.map(c => (
            <span key={c.id} className={'chip k-' + c.kind + (c.auto ? '' : ' extra')} title={c.address ?? c.label}>
              {c.label}
              {c.removable && (
                <button aria-label="移除" onClick={() => removeChip(c.id, c.auto)}>
                  ×
                </button>
              )}
            </span>
          ))}
        </div>
      </div>

      <div className="msgs" ref={msgs}>
        {!page.events.length && (
          <div className="empty">
            还没有对话。
            <br />
            可以点下方的快捷问题,或直接输入。输入 @ 可以把 run、指标、笔记、代码文件等加进上下文。
          </div>
        )}
        {page.events.map(e => (
          <EventView key={e.id} e={e} pageId={page.id} />
        ))}
      </div>

      <div className="composer">
        {menu && (
          <div className="mention">
            {!menu.fromInput && <input autoFocus className="search" placeholder="搜索要加入上下文的对象" value={menu.query} onChange={e => { setMenu({ query: e.target.value, fromInput: false }); setIdx(0); }} onKeyDown={e => e.key === 'Escape' && setMenu(null)} />}
            <div className="mention-list">
              {cands.slice(0, 60).map((c, i) => {
                const head = c.kind !== lastKind ? <div className="mention-kind">{KIND_WORD[c.kind] ?? c.kind}</div> : null;
                lastKind = c.kind;
                return (
                  <span key={c.kind + c.label} style={{ display: 'contents' }}>
                    {head}
                    <button className={'mention-item' + (i === active ? ' on' : '')} onMouseEnter={() => setIdx(i)} onClick={() => pick(c)}>
                      <b>{c.label}</b>
                      {c.hint && <span className="muted">{c.hint}</span>}
                    </button>
                  </span>
                );
              })}
              {!cands.length && <div className="empty small">没有匹配的对象</div>}
            </div>
            <div className="mention-foot">
              <span className="muted">@ 加入的是地址。发送时才解析,大的内容只给地址,由 agent 自己取。</span>
              <button className="link" onClick={() => setMenu(null)}>
                关闭
              </button>
            </div>
          </div>
        )}
        <div className="quick">
          {quick.map(([label, intent]) => (
            <button key={label} disabled={page.running} onClick={() => send(label, intent)}>
              {label}
            </button>
          ))}
        </div>
        <div className="inputrow">
          <textarea
            rows={2}
            placeholder={page.running ? 'agent 正在回答…' : '问 agent,输入 @ 引用上下文,Enter 发送'}
            value={page.draft}
            onChange={e => onDraft(e.target.value)}
            onKeyDown={e => {
              if (menu && cands.length) {
                if (e.key === 'ArrowDown') { e.preventDefault(); setIdx((active + 1) % cands.length); return; }
                if (e.key === 'ArrowUp') { e.preventDefault(); setIdx((active - 1 + cands.length) % cands.length); return; }
                if (e.key === 'Enter') { e.preventDefault(); pick(cands[active]); return; }
              }
              if (e.key === 'Escape' && menu) { setMenu(null); return; }
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(page.draft); }
            }}
          />
          {page.running ? (
            <button className="btn danger" onClick={() => cancelTurn(page.id)}>
              停止
            </button>
          ) : (
            <button className="btn primary" disabled={!page.draft.trim()} onClick={() => send(page.draft)}>
              发送
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function Inner({ page, st }: { page: Page; st: State }) {
  const m = METRIC_BY_KEY[page.metricKey];
  const card = st.cards[m.key];
  const [preview, setPreview] = useState(false);
  const stepsKey = page.runIds.map(id => runStep(RUN_BY_ID[id], st.liveStep)).join(',');
  const series = useMemo(() => {
    const steps = stepsKey.split(',').map(Number);
    return page.runIds.map((id, i) => ({ id, name: id, color: RUN_BY_ID[id].color, data: getSeries(id, m.key, steps[i]) }));
  }, [page.runIds, m.key, stepsKey]);
  const marks: Mark[] = useMemo(() => (page.trend?.ranges ?? []).map(r => ({ from: r.from, to: r.to, color: 'rgba(217,164,65,0.16)', label: r.label })), [page.trend]);
  const onSelect = useCallback((from: number, to: number) => updatePage(page.id, p => ({ ...p, selection: { from, to } })), [page.id]);

  const commits = [...new Set(page.runIds.map(id => RUN_BY_ID[id].commit))];
  const stale = page.trend ? page.runIds.filter(id => runStep(RUN_BY_ID[id], st.liveStep) > (page.trend!.fingerprint[id] ?? 0)) : [];
  const blocks = preview ? assemble(page, st) : [];
  const ask = (text: string, intent: Intent) => void runTurn(page.id, text, intent);

  return (
    <div className="mpage">
      <div className="mhead">
        <div className="mhead-main">
          <h2>{m.title}</h2>
          <code>{m.key}</code>
          {page.runIds.map(id => (
            <RunTag key={id} id={id} liveStep={st.liveStep} />
          ))}
        </div>
        <div className="mhead-side">
          {commits.map(c => {
            const ids = page.runIds.filter(id => RUN_BY_ID[id].commit === c);
            const dirty = ids.some(id => RUN_BY_ID[id].dirty);
            const same = c === PROJECT.head;
            return (
              <span key={c} className={'codestat' + (same && !dirty ? '' : ' warn')} title={ids.join('、')}>
                {same ? `代码 ${c} = 当前 HEAD` : `${ids.join('、')} 的代码 ${c} ≠ 当前 HEAD ${PROJECT.head}`}
                {dirty ? ' · 含未提交改动' : ''}
              </span>
            );
          })}
          <label className="agentsel">
            Agent
            <select value={page.agent} onChange={e => switchAgent(page.id, e.target.value)}>
              {AGENTS.map(a => (
                <option key={a}>{a}</option>
              ))}
            </select>
          </label>
          <span className="tag demo">演示:对话是脚本</span>
        </div>
      </div>

      <div className="mbody">
        <div className="mleft">
          <div className="chartbox">
            <div className="chart-tools">
              <label className="slider">
                平滑 {page.smooth.toFixed(2)}
                <input type="range" min={0} max={0.99} step={0.01} value={page.smooth} onChange={e => updatePage(page.id, p => ({ ...p, smooth: +e.target.value }))} />
              </label>
              {page.selection ? (
                <span className="selinfo">
                  选区 step {page.selection.from}–{page.selection.to}
                  <button className="link" onClick={() => updatePage(page.id, p => ({ ...p, selection: null }))}>
                    清除
                  </button>
                </span>
              ) : (
                <span className="muted">在图上按住拖动,可以选出一段步数加入上下文</span>
              )}
            </div>
            <Chart series={series} smooth={page.smooth} height={280} digits={m.digits} marks={marks} selection={page.selection} onSelect={onSelect} />
          </div>

          {!card && (
            <div className="nocard">
              <b>这个指标还没有指标卡。</b>
              <span className="muted">指标卡说明它的定义、代码位置和计算链路,由 agent 读代码后写入,同一份代码只需要生成一次。</span>
              <button className="btn primary" disabled={page.running} onClick={() => ask('生成指标卡', 'card')}>
                让 agent 生成指标卡
              </button>
            </div>
          )}

          {card && (
            <>
              <Section n={1} title="定义和意义" extra={<span className="muted">指标卡 · {card.author} · commit {card.commit} · {ago(card.createdAt)}</span>}>
                <p className="summary">{card.summary}</p>
                <Md text={card.definition} />
              </Section>

              <Section n={2} title="定义代码">
                {card.code.map(c => (
                  <div key={c.file + c.lines[0]} className="coderef">
                    <div className="coderef-head">
                      <span className="tag">{c.role}</span>
                      <code>
                        {c.file}:L{c.lines[0]}–{c.lines[1]}
                      </code>
                    </div>
                    <pre>{c.snippet}</pre>
                  </div>
                ))}
                <div className="reuse">
                  <div className="label">这张卡对各个 run 是否适用</div>
                  {page.runIds.map(id => {
                    const r = RUN_BY_ID[id];
                    const changed = (CHANGED_SINCE[r.commit] ?? []).filter(f => card.citedFiles.includes(f));
                    const same = r.commit === card.commit;
                    return (
                      <div key={id} className={'reuse-row' + (changed.length ? ' warn' : '')}>
                        <RunTag id={id} liveStep={st.liveStep} />
                        <code>{r.commit}</code>
                        <span>{same ? '与指标卡同一个 commit' : changed.length ? `引用的 ${changed.map(f => f.replace(/^.*\//, '')).join('、')} 有改动,定义可能已变` : '引用的文件没有变化,可以沿用'}</span>
                      </div>
                    );
                  })}
                </div>
              </Section>

              <Section n={3} title="发生链路">
                <ol className="chain">
                  {card.chain.map((n, i) => (
                    <li key={i}>
                      <b>{n.title}</b>
                      <span>{n.desc}</span>
                      <div className="chain-meta">
                        {n.loc && <code>{n.loc}</code>}
                        {n.data && <span className="tag">数据:{n.data}</span>}
                      </div>
                    </li>
                  ))}
                </ol>
              </Section>

              <Section n={4} title="怎么读这张图">
                <Md text={card.reading} />
              </Section>
            </>
          )}

          <Section
            n={5}
            title="趋势判断"
            extra={
              <button className="btn" disabled={page.running} onClick={() => ask(page.trend ? '重新判断趋势' : '判断趋势', 'trend')}>
                {page.trend ? '重新生成' : '让 agent 判断'}
              </button>
            }
          >
            {!page.trend ? (
              <p className="muted">这一段随数据变化,不属于指标卡。点右上角的按钮生成;数据更新后只会标记过期,不会自动重算。</p>
            ) : (
              <div className="trend">
                {stale.length > 0 && (
                  <div className="stale">
                    已过期:生成之后 {stale.map(id => `${id} 新增了 ${runStep(RUN_BY_ID[id], st.liveStep) - (page.trend!.fingerprint[id] ?? 0)} 步`).join(',')}。
                  </div>
                )}
                <div className="trend-meta muted">
                  {page.trend.author} · {ago(page.trend.createdAt)} · 基于 {Object.entries(page.trend.fingerprint).map(([id, s]) => `${id}@${s}`).join(' ')}
                </div>
                <h4>结论</h4>
                <p>{page.trend.conclusion}</p>
                <h4>依据</h4>
                <Md text={page.trend.evidence.map(x => `- ${x}`).join('\n')} />
                {page.trend.ranges.length > 0 && (
                  <div className="ranges">
                    图上标出的区间:
                    {page.trend.ranges.map(r => (
                      <button key={r.runId + r.from} className="chip rangechip" title="点击把它设为选区" onClick={() => updatePage(page.id, p => ({ ...p, selection: { from: r.from, to: r.to } }))}>
                        {r.label} {r.from}..{r.to}
                      </button>
                    ))}
                  </div>
                )}
                <h4>不确定</h4>
                <Md text={page.trend.uncertain.map(x => `- ${x}`).join('\n')} />
                <h4>建议查看</h4>
                <Md text={page.trend.next.map(x => `- ${x}`).join('\n')} />
              </div>
            )}
          </Section>
        </div>

        <Chat page={page} st={st} onPreview={() => setPreview(true)} />
      </div>

      {preview && (
        <Modal
          title="将要发送给 agent 的上下文"
          onClose={() => setPreview(false)}
          footer={
            <span className="muted">
              共 {blocks.length} 块,约 {blocks.reduce((n, b) => n + b.body.length, 0)} 字。每块有大小上限,超出的只保留地址。文本块和资源链接是所有 agent 都支持的两种内容。
            </span>
          }
        >
          {blocks.map((b, i) => (
            <div key={i} className="block">
              <div className="block-head">
                <span className={'tag t-' + b.type}>{b.type === 'text' ? '文本' : '资源链接'}</span>
                <b>{b.title}</b>
                {b.address && <code>{b.address}</code>}
              </div>
              {b.body && <pre>{b.body}</pre>}
            </div>
          ))}
        </Modal>
      )}
    </div>
  );
}

export function MetricPage({ pageId }: { pageId: string }) {
  const st = useStore(s => s);
  const page = st.pages.find(p => p.id === pageId);
  if (!page) return <div className="empty">页面不存在</div>;
  return <Inner key={page.id} page={page} st={st} />;
}
