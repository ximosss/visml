import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, Code2, GitCommitHorizontal, Network } from 'lucide-react';
import type {
  Api, CardChainResult, CardCitationContent, CardSelectionResult, MetricCardRecord,
} from '../../lib/api';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../components/ui/collapsible';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { MarkdownView } from '../../components/notebook/MarkdownView';

interface MetricCardPanelProps {
  api: Api;
  projectId: string;
  metricKey: string;
  runIds: string[];
  onVisLink?: (href: string) => void;
  onOpenEpisodes?: (runId: string, step?: number | null) => void;
}

export function MetricCardPanel({
  api,
  projectId,
  metricKey,
  runIds,
  onVisLink,
  onOpenEpisodes,
}: MetricCardPanelProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const zhRef = useRef(zh);
  zhRef.current = zh;

  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<CardSelectionResult | null>(null);
  const [card, setCard] = useState<MetricCardRecord | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Citation historical code modal (PRD M10)
  const [citationModal, setCitationModal] = useState<CardCitationContent | null>(null);
  const [citationBusy, setCitationBusy] = useState(false);
  const [citationError, setCitationError] = useState<string | null>(null);

  // Structured chain navigation (PRD M12)
  const [chainRunId, setChainRunId] = useState<string>(runIds[0] ?? '');
  const [chainResult, setChainResult] = useState<CardChainResult | null>(null);
  const [chainBusy, setChainBusy] = useState(false);
  const [chainError, setChainError] = useState<string | null>(null);

  const runsKey = runIds.join('\0');

  useEffect(() => {
    setChainRunId(prev => (prev && runIds.includes(prev) ? prev : runIds[0] ?? ''));
  }, [runsKey]);

  useEffect(() => {
    if (runIds.length === 0) return;
    const ctrl = new AbortController();
    setLoadError(null);
    setChainResult(null);
    api
      .cardSelection(projectId, metricKey, runIds, ctrl.signal)
      .then(async sel => {
        setSelection(sel);
        const entries = Object.values(sel);
        const directCard = entries.find(e => e.card !== null)?.card ?? null;
        if (directCard) {
          setCard(directCard);
          return;
        }
        // Fallback: check if any historical card exists for this metric_key even if unverifiable/stale
        const allCards = await api.cards(projectId, metricKey, ctrl.signal).catch(() => [] as MetricCardRecord[]);
        setCard(allCards[0] ?? null);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setLoadError(err instanceof Error ? err.message : (zhRef.current ? '加载指标卡失败' : 'Failed to load metric card'));
      });
    return () => ctrl.abort();
  }, [api, projectId, metricKey, runsKey]);

  async function handleInspectCitation(index: number) {
    if (!card) return;
    setCitationBusy(true);
    setCitationError(null);
    try {
      const content = await api.cardCitation(projectId, card.id, index);
      setCitationModal(content);
    } catch (err) {
      setCitationError(err instanceof Error ? err.message : (zh ? '读取历史源码失败' : 'Failed to load historical source code'));
    } finally {
      setCitationBusy(false);
    }
  }

  async function handleResolveChain() {
    if (!card || !chainRunId) return;
    setChainBusy(true);
    setChainError(null);
    try {
      const res = await api.resolveCardChain(projectId, card.id, { run_id: chainRunId });
      setChainResult(res);
    } catch (err) {
      setChainError(err instanceof Error ? err.message : (zh ? '解析发生链路失败' : 'Failed to resolve provenance chain'));
    } finally {
      setChainBusy(false);
    }
  }

  const selectionEntries = selection ? Object.values(selection) : [];
  const staleOrWarnEntries = selectionEntries.filter(
    e => e.status !== 'applicable' && e.status !== 'matched',
  );
  const payload = card?.payload;
  const sections = payload?.sections ?? {};
  const citations = payload?.citations ?? [];

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="border-t border-[var(--border-subtle)] pt-5">
      <CollapsibleTrigger asChild>
        <button type="button" className="flex w-full items-center justify-between gap-3 py-1 text-left cursor-pointer">
          <div className="flex min-w-0 items-center gap-2">
            {open ? <ChevronDown className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" /> : <ChevronRight className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />}
            <span className="truncate text-[14px] font-medium">
              {zh ? '指标卡 · 定义、源码与发生链路' : 'Metric Card · Definition, Source & Chain'}
            </span>
            {staleOrWarnEntries.length > 0 && (
              <Badge variant="warn">
                <AlertTriangle className="h-3 w-3" />
                <span>
                  {zh
                    ? `${staleOrWarnEntries.length} 个实验需核验`
                    : `${staleOrWarnEntries.length} ${staleOrWarnEntries.length === 1 ? 'run' : 'runs'} need review`}
                </span>
              </Badge>
            )}
          </div>
          <span className="shrink-0 text-xs text-[var(--ink-muted)]">
            {card ? (open ? (zh ? '收起' : 'Collapse') : (zh ? '按需展开' : 'Expand')) : (zh ? '尚未生成' : 'Not generated')}
          </span>
        </button>
      </CollapsibleTrigger>

      <CollapsibleContent className="mt-4 space-y-4">
        {loadError && (
          <div className="rounded-xl px-3.5 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
            {loadError}
          </div>
        )}

        {/* Per-run applicability & code-change warnings (PRD M3 / M9) */}
        {selectionEntries.length > 0 && (
          <div className="space-y-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 text-xs">
            <div className="font-medium text-[var(--ink-muted)]">
              {zh ? '逐实验指标卡适用性（按历史文件哈希校验）' : 'Per-run card applicability (verified by historical file hash)'}
            </div>
            {selectionEntries.map(entry => (
              <div key={entry.run_id} className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono-num text-[var(--ink-primary)]">{entry.run_id}</span>
                <div className="flex items-center gap-2">
                  <Badge variant={entry.card ? 'ok' : entry.status === 'missing' ? 'neutral' : 'warn'}>
                    {entry.status}
                  </Badge>
                  {entry.reason && (
                    <span className="max-w-[320px] truncate text-[var(--ink-muted)]" title={entry.reason}>
                      {entry.reason}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {card && payload ? (
          <div className="space-y-3">
            {payload.commit && (
              <div className="flex items-center gap-1.5 font-mono-num text-xs text-[var(--ink-muted)]">
                <GitCommitHorizontal className="h-3.5 w-3.5" />
                <span>
                  {zh ? `校验基线提交 ${payload.commit.slice(0, 12)}` : `Verified baseline commit ${payload.commit.slice(0, 12)}`}
                </span>
              </div>
            )}

            <Tabs defaultValue="definition" className="space-y-3">
              <TabsList>
                <TabsTrigger value="definition">{zh ? '定义与意义' : 'Definition'}</TabsTrigger>
                <TabsTrigger value="code">{zh ? `定义代码（${citations.length}）` : `Source code (${citations.length})`}</TabsTrigger>
                <TabsTrigger value="chain">{zh ? '发生链路' : 'Chain'}</TabsTrigger>
                <TabsTrigger value="reading">{zh ? '读图指南' : 'Reading guide'}</TabsTrigger>
              </TabsList>

              <TabsContent value="definition">
                <MarkdownView content={String(sections.definition ?? (zh ? '暂无内容' : 'No definition available.'))} onVisLink={onVisLink} />
              </TabsContent>

              <TabsContent value="code" className="space-y-3">
                {sections.code ? <MarkdownView content={String(sections.code)} onVisLink={onVisLink} /> : null}
                {citationError && (
                  <p className="text-xs" style={{ color: 'var(--status-err)' }}>{citationError}</p>
                )}
                {citations.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-xs text-[var(--ink-muted)]">
                      {zh ? '点击引用可查看该提交下的历史源码' : 'Click a citation to inspect historical source code at that commit'}
                    </div>
                    {citations.map((cit, idx) => (
                      <button
                        key={`${cit.file}-${cit.start_line}-${idx}`}
                        type="button"
                        disabled={citationBusy}
                        onClick={() => void handleInspectCitation(idx)}
                        className="flex w-full items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] px-3.5 py-2.5 text-left font-mono-num text-xs transition-colors hover:border-[var(--border-strong)] cursor-pointer"
                      >
                        <span className="flex items-center gap-2 truncate">
                          <Code2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                          <span className="truncate">{cit.file}:{cit.start_line}–{cit.end_line}</span>
                        </span>
                        <span className="shrink-0 text-[var(--accent)]">{zh ? '查看源码' : 'View source'}</span>
                      </button>
                    ))}
                  </div>
                )}
              </TabsContent>

              <TabsContent value="chain" className="space-y-3">
                <MarkdownView content={String(sections.chain ?? (zh ? '暂无发生链路描述' : 'No chain description available.'))} onVisLink={onVisLink} />
                {payload.chain && (
                  <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 font-medium text-[var(--ink-primary)]">
                        <Network className="h-3.5 w-3.5 text-[var(--accent)]" />
                        <span>
                          {zh
                            ? `结构化导航链路（${payload.chain.nodes.length} 个节点）`
                            : `Structured navigation chain (${payload.chain.nodes.length} ${payload.chain.nodes.length === 1 ? 'node' : 'nodes'})`}
                        </span>
                      </span>
                      <div className="flex items-center gap-2">
                        <select
                          value={chainRunId}
                          onChange={e => setChainRunId(e.target.value)}
                          className="h-7 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 font-mono-num text-xs"
                        >
                          {runIds.map(id => <option key={id} value={id}>{id}</option>)}
                        </select>
                        <Button size="sm" variant="outline" disabled={chainBusy || !chainRunId} onClick={() => void handleResolveChain()}>
                          {chainBusy ? (zh ? '解析中…' : 'Resolving…') : (zh ? '解析链路数据' : 'Resolve chain')}
                        </Button>
                      </div>
                    </div>

                    {chainError && <p style={{ color: 'var(--status-err)' }}>{chainError}</p>}

                    {chainResult && (
                      <div className="space-y-2">
                        {chainResult.nodes.map(node => (
                          <div key={node.id} className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <Badge variant={node.status === 'resolved' ? 'ok' : 'warn'}>{node.kind}</Badge>
                                <span className="truncate font-medium">{node.label}</span>
                              </div>
                              {node.reason && <div className="mt-0.5 text-[11px] text-[var(--ink-muted)]">{node.reason}</div>}
                            </div>
                            <div className="shrink-0">
                              {node.kind === 'code' && typeof node.citation_index === 'number' && (
                                <Button size="sm" variant="ghost" onClick={() => void handleInspectCitation(node.citation_index!)}>
                                  {zh ? '查看代码' : 'View code'}
                                </Button>
                              )}
                              {node.kind === 'metric' && node.address && onVisLink && (
                                <Button size="sm" variant="ghost" onClick={() => onVisLink(node.address!)}>
                                  {zh ? '跳转指标' : 'Open metric'}
                                </Button>
                              )}
                              {node.kind === 'episodes' && onOpenEpisodes && (
                                <Button size="sm" variant="ghost" onClick={() => onOpenEpisodes(chainRunId, chainResult.step)}>
                                  {zh ? '查看轨迹' : 'View episodes'}
                                </Button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </TabsContent>

              <TabsContent value="reading">
                <MarkdownView content={String(sections.reading ?? (zh ? '暂无读图说明' : 'No reading guide available.'))} onVisLink={onVisLink} />
              </TabsContent>
            </Tabs>
          </div>
        ) : (
          <p className="text-xs leading-relaxed text-[var(--ink-muted)]">
            {zh
              ? '该指标尚未生成通过源码校验的指标卡。可在右侧直接向助手提问，要求阅读代码并为该指标生成指标卡，经历史源码校验后会自动关联到此页面。'
              : 'No source-verified metric card exists for this metric yet. Ask the agent on the right to inspect the code and generate a metric card via the vis CLI; once verified against historical source, it will attach here automatically.'}
          </p>
        )}
      </CollapsibleContent>

      {/* Historical Citation Source Code Dialog (PRD M10) */}
      <Dialog open={citationModal !== null} onOpenChange={v => { if (!v) setCitationModal(null); }}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle className="font-mono-num text-sm">
              {citationModal?.file}:{citationModal?.start_line}–{citationModal?.end_line}
            </DialogTitle>
            <DialogDescription className="font-mono-num">
              {zh
                ? `提交 ${citationModal?.commit.slice(0, 12)} · 对象 ${citationModal?.blob_hash.slice(0, 12)}`
                : `commit ${citationModal?.commit.slice(0, 12)} · blob ${citationModal?.blob_hash.slice(0, 12)}`}
            </DialogDescription>
          </DialogHeader>
          <div className="flex-1 overflow-auto p-6">
            <pre className="whitespace-pre overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] p-4 font-mono-num text-xs leading-relaxed">
              {citationModal?.text}
            </pre>
          </div>
        </DialogContent>
      </Dialog>
    </Collapsible>
  );
}
