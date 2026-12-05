import { useEffect, useState } from 'react';
import {
  Activity, Bot, Check, KeyRound, Moon, Pause, Play, RefreshCw, Settings2, ShieldAlert, Sun, Wifi,
} from 'lucide-react';
import type {
  AgentProfile, Api, ConnectionStatus, DiagnosticsReport, ImportJobRecord, Project, Run,
} from '../../lib/api';
import { cn } from '../../lib/cn';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';

export type SettingsTabId = 'general' | 'auth' | 'agents' | 'storage';

interface SettingsDialogProps {
  open: boolean;
  initialTab?: SettingsTabId;
  onOpenChange: (open: boolean) => void;
  api: Api;
  project: Project | null;
  runs: Run[];
  connectionStatus: ConnectionStatus;
  autoRefresh: boolean;
  pendingUpdates: boolean;
  token: string;
  authError: string | null;
  theme: 'light' | 'dark';
  onToggleTheme: (next?: 'light' | 'dark') => void;
  onToggleAutoRefresh: () => void;
  onApplyToken: (token: string) => void;
  onRefresh: () => void;
}

export function SettingsDialog({
  open,
  initialTab = 'general',
  onOpenChange,
  api,
  project,
  runs,
  connectionStatus,
  autoRefresh,
  pendingUpdates,
  token,
  authError,
  theme,
  onToggleTheme,
  onToggleAutoRefresh,
  onApplyToken,
  onRefresh,
}: SettingsDialogProps) {
  const [tab, setTab] = useState<SettingsTabId>(initialTab);
  const [tokenDraft, setTokenDraft] = useState('');
  const [fileError, setFileError] = useState('');
  const [readingToken, setReadingToken] = useState(false);

  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsError, setAgentsError] = useState<string | null>(null);

  const [imports, setImports] = useState<ImportJobRecord[]>([]);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsReport | null>(null);
  const [diagBusy, setDiagBusy] = useState(false);
  const [diagError, setDiagError] = useState<string | null>(null);

  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  useEffect(() => {
    if (!open || !token) return;
    const ctrl = new AbortController();
    setAgentsLoading(true);
    setAgentsError(null);
    api
      .agents(ctrl.signal)
      .then(list => setAgents(list))
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setAgentsError(err instanceof Error ? err.message : '无法加载 Agent Profiles');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setAgentsLoading(false);
      });

    if (project) {
      api
        .importJobs(project.id, ctrl.signal)
        .then(list => setImports(list))
        .catch(() => { /* optional */ });
    } else {
      setImports([]);
    }
    return () => ctrl.abort();
  }, [api, open, token, project]);

  async function handleRunDiagnostics(checkStorage: boolean) {
    setDiagBusy(true);
    setDiagError(null);
    try {
      const rep = await api.diagnostics(checkStorage);
      setDiagnostics(rep);
    } catch (err) {
      setDiagError(err instanceof Error ? err.message : '存储诊断读取失败');
    } finally {
      setDiagBusy(false);
    }
  }

  async function handleCancelImport(jobId: string) {
    if (!project) return;
    try {
      await api.cancelImportJob(project.id, jobId);
      const list = await api.importJobs(project.id);
      setImports(list);
    } catch (err) {
      setDiagError(err instanceof Error ? err.message : '取消导入失败');
    }
  }

  const runningRuns = runs.filter(r => r.status === 'running');
  const dotColor =
    connectionStatus === 'live'
      ? (autoRefresh ? 'var(--status-ok)' : 'var(--status-warn)')
      : connectionStatus === 'unauthorized'
      ? 'var(--status-err)'
      : 'var(--status-warn)';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Settings2 className="h-4 w-4 text-[var(--ink-secondary)]" strokeWidth={1.6} />
            <span>Settings</span>
          </DialogTitle>
          <DialogDescription>
            工作台外观、实时连接、Service Token 鉴权、ACP Agent Profiles 与本地存储诊断。
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[72vh] overflow-y-auto px-6 py-4">
          <Tabs value={tab} onValueChange={value => setTab(value as SettingsTabId)} className="space-y-4">
            <TabsList className="w-full justify-start">
              <TabsTrigger value="general">通用与外观</TabsTrigger>
              <TabsTrigger value="auth">连接与令牌</TabsTrigger>
              <TabsTrigger value="agents">Agent Profiles</TabsTrigger>
              <TabsTrigger value="storage">存储与导入</TabsTrigger>
            </TabsList>

            {/* General & Appearance */}
            <TabsContent value="general" className="space-y-5">
              <div className="space-y-2.5">
                <div className="text-xs font-medium text-[var(--ink-secondary)]">纸面主题（仅驻留当前会话内存）</div>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => onToggleTheme('light')}
                    className={cn(
                      'flex items-center justify-between rounded-xl border px-4 py-3 text-left transition-all cursor-pointer',
                      theme === 'light'
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-default)]',
                    )}
                  >
                    <div className="flex items-center gap-2.5">
                      <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-black/10 bg-[#faf9f7] text-[#1c1b19]">
                        <Sun className="h-3.5 w-3.5" />
                      </span>
                      <div>
                        <div className="text-[13px] font-medium">Warm Paper</div>
                        <div className="text-[11px] text-[var(--ink-muted)]">暖纸浅色</div>
                      </div>
                    </div>
                    {theme === 'light' && <Check className="h-4 w-4 text-[var(--accent)]" />}
                  </button>

                  <button
                    type="button"
                    onClick={() => onToggleTheme('dark')}
                    className={cn(
                      'flex items-center justify-between rounded-xl border px-4 py-3 text-left transition-all cursor-pointer',
                      theme === 'dark'
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-default)]',
                    )}
                  >
                    <div className="flex items-center gap-2.5">
                      <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-white/15 bg-[#131315] text-[#eeede9]">
                        <Moon className="h-3.5 w-3.5" />
                      </span>
                      <div>
                        <div className="text-[13px] font-medium">Quiet Ink</div>
                        <div className="text-[11px] text-[var(--ink-muted)]">沉静深色</div>
                      </div>
                    </div>
                    {theme === 'dark' && <Check className="h-4 w-4 text-[var(--accent)]" />}
                  </button>
                </div>
              </div>

              <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-4">
                <div className="text-xs font-medium text-[var(--ink-secondary)]">实时同步（WebSocket）</div>
                <div className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3">
                  <div className="flex items-center gap-2.5 text-xs">
                    <span className="h-2.5 w-2.5 rounded-full" style={{ background: dotColor }} />
                    <div>
                      <div className="font-medium text-[var(--ink-primary)]">
                        {connectionStatus === 'live'
                          ? (autoRefresh ? '已连接，自动合并刷新开启' : '已连接，自动刷新已暂停')
                          : connectionStatus === 'unauthorized'
                          ? '未鉴权：需要 Service Token'
                          : connectionStatus === 'reconnecting'
                          ? '连接中断，指数退避重连中…'
                          : '正在连接服务…'}
                      </div>
                      <div className="text-[11px] text-[var(--ink-muted)]">
                        {runningRuns.length > 0 ? `${runningRuns.length} 个实验正在写入` : '当前无运行中的写入实验'}
                        {pendingUpdates ? ' · 后台有待合并更新' : ''}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button variant="outline" size="sm" onClick={onToggleAutoRefresh}>
                      {autoRefresh ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                      <span>{autoRefresh ? '暂停自动刷新' : '恢复自动刷新'}</span>
                    </Button>
                    <Button variant="ghost" size="icon-sm" onClick={onRefresh} title="立即刷新">
                      <RefreshCw className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              </div>
            </TabsContent>

            {/* Auth & Token */}
            <TabsContent value="auth" className="space-y-4">
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 p-3.5 text-xs text-[var(--ink-secondary)]">
                <div className="flex items-center gap-1.5 font-medium text-[var(--ink-primary)]">
                  <Wifi className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <span>本机 Loopback 鉴权安全边界</span>
                </div>
                <p className="mt-1 leading-relaxed">
                  Service Token 仅驻留浏览器当前标签页内存，不写入 <code className="font-mono-num">localStorage</code> 或 <code className="font-mono-num">sessionStorage</code>，WebSocket 仅通过首消息鉴权，不进入 URL。
                </p>
              </div>

              <form
                className="space-y-3"
                onSubmit={event => {
                  event.preventDefault();
                  if (readingToken || !tokenDraft.trim()) return;
                  onApplyToken(tokenDraft.trim());
                  setTokenDraft('');
                }}
              >
                <label className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-secondary)]" htmlFor="settings-service-token">
                  <KeyRound className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                  <span>粘贴 Service Token</span>
                </label>
                <div className="flex items-center gap-2">
                  <Input
                    id="settings-service-token"
                    type="password"
                    value={tokenDraft}
                    autoComplete="off"
                    disabled={readingToken}
                    onChange={e => { setFileError(''); setTokenDraft(e.target.value); }}
                    placeholder="粘贴数据目录下的 service.token 内容…"
                    className="font-mono-num text-xs"
                  />
                  <Button type="submit" size="sm" disabled={readingToken || !tokenDraft.trim()}>
                    应用令牌
                  </Button>
                </div>

                <label className="grid gap-1.5 text-xs font-medium text-[var(--ink-secondary)]">
                  <span>或直接选择本机 service.token 文件</span>
                  <Input
                    type="file"
                    disabled={readingToken}
                    className="text-xs"
                    onChange={async event => {
                      const field = event.currentTarget;
                      const file = field.files?.[0];
                      if (!file) return;
                      setFileError('');
                      setTokenDraft('');
                      setReadingToken(true);
                      try {
                        if (file.size > 4096) throw new Error('请选择当前后端生成的 service.token 文件。');
                        const next = (await file.text()).trim();
                        if (!next || /\s/.test(next)) throw new Error('文件应仅包含一条 Service Token。');
                        onApplyToken(next);
                      } catch (error) {
                        setFileError(error instanceof Error ? error.message : '无法读取文件');
                      } finally {
                        field.value = '';
                        setReadingToken(false);
                      }
                    }}
                  />
                </label>

                {(fileError || authError) && (
                  <p role="alert" className="rounded-lg px-3 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                    {fileError || authError}
                  </p>
                )}

                <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-3 text-xs">
                  <span className="text-[var(--ink-muted)]">
                    当前状态：{token ? '已载入内存令牌' : '未提供令牌'}
                  </span>
                  {token && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setTokenDraft('');
                        onApplyToken('');
                      }}
                    >
                      断开并清空内存令牌
                    </Button>
                  )}
                </div>
              </form>
            </TabsContent>

            {/* Agent Profiles */}
            <TabsContent value="agents" className="space-y-3">
              {!token ? (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-5 text-center text-xs text-[var(--ink-muted)]">
                  请先在「连接与令牌」中应用 Service Token 后查看已配置的 ACP Agent Profiles。
                </div>
              ) : agentsLoading ? (
                <div className="space-y-2">
                  {[1, 2].map(i => <div key={i} className="h-14 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />)}
                </div>
              ) : agentsError ? (
                <div className="rounded-xl px-4 py-3 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                  {agentsError}
                </div>
              ) : agents.length === 0 ? (
                <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 text-xs">
                  <div className="flex items-center gap-2 font-medium text-[var(--ink-primary)]">
                    <Bot className="h-4 w-4 text-[var(--ink-muted)]" />
                    <span>当前服务未启用真实 Agent Profile</span>
                  </div>
                  <p className="leading-relaxed text-[var(--ink-secondary)]">
                    默认 <code className="font-mono-num">make dev</code> 不启用外部 CLI Agent。如需在指标研究页或维护会话中发起真实回合，请显式传入本地配置启动服务：
                  </p>
                  <pre className="overflow-x-auto rounded-lg bg-[var(--code-bg)] p-3 font-mono-num text-[11px]">
                    .venv/bin/vis serve --agent-profiles agent-profiles.local.json
                  </pre>
                </div>
              ) : (
                <div className="space-y-2">
                  {agents.map(profile => (
                    <div
                      key={profile.id}
                      className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-xs"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <Bot className="h-3.5 w-3.5 text-[var(--accent)]" />
                          <span className="font-medium text-[var(--ink-primary)]">{profile.label || profile.id}</span>
                          <Badge variant="neutral">{profile.id}</Badge>
                          {!profile.enabled && <Badge variant="warn">disabled</Badge>}
                        </div>
                        <div className="font-mono-num text-[11px] text-[var(--ink-muted)]">
                          {profile.reason} · resume: {profile.capabilities.native_resume} · usage: {profile.capabilities.usage}
                        </div>
                      </div>
                      <Badge variant={profile.available ? 'ok' : 'err'}>
                        {profile.available ? '就绪' : '不可用'}
                      </Badge>
                    </div>
                  ))}
                </div>
              )}
            </TabsContent>

            {/* Storage Diagnostics & Imports */}
            <TabsContent value="storage" className="space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-secondary)]">
                  <Activity className="h-3.5 w-3.5" />
                  <span>本地存储与导入任务诊断</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button size="sm" variant="ghost" disabled={diagBusy || !token} onClick={() => void handleRunDiagnostics(false)}>
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>快速诊断</span>
                  </Button>
                  <Button size="sm" variant="outline" disabled={diagBusy || !token} onClick={() => void handleRunDiagnostics(true)}>
                    <ShieldAlert className="h-3.5 w-3.5" />
                    <span>SQLite 完整性体检</span>
                  </Button>
                </div>
              </div>

              {diagError && (
                <div className="rounded-xl px-4 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                  {diagError}
                </div>
              )}

              {diagnostics && (
                <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 font-mono-num text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={diagnostics.healthy === false ? 'err' : 'ok'}>
                      {diagnostics.healthy === false ? '存在异常' : '存储正常'}
                    </Badge>
                    <span>service: {diagnostics.service ?? '—'}</span>
                    <span className="truncate">dir: {diagnostics.data_dir}</span>
                    {diagnostics.inbox && <span>inbox: {diagnostics.inbox.files} files</span>}
                  </div>
                  {diagnostics.action && <div style={{ color: 'var(--status-warn)' }}>{diagnostics.action}</div>}
                </div>
              )}

              <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                <div className="text-xs font-medium text-[var(--ink-secondary)]">
                  {project ? `${project.name || project.id} · 导入任务 (${imports.length})` : '导入任务（打开项目后查看）'}
                </div>
                {imports.length === 0 ? (
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40 px-4 py-5 text-center text-xs text-[var(--ink-muted)]">
                    当前无记录的导入任务。
                  </div>
                ) : (
                  <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs">
                    {imports.map(job => (
                      <div key={job.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                        <div className="min-w-0 font-mono-num">
                          <div className="flex items-center gap-2">
                            <span className="font-medium">{job.id}</span>
                            <Badge variant={job.status === 'completed' ? 'ok' : job.status === 'failed' ? 'err' : 'warn'}>
                              {job.status}
                            </Badge>
                          </div>
                          <div className="text-[11px] text-[var(--ink-muted)]">
                            run {job.run_id ?? '—'} · rows {job.imported_rows ?? 0}
                            {job.error ? ` · ${job.error}` : ''}
                          </div>
                        </div>
                        {(job.status === 'pending' || job.status === 'running') && (
                          <Button size="sm" variant="outline" onClick={() => void handleCancelImport(job.id)}>
                            取消
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </TabsContent>
          </Tabs>
        </div>
      </DialogContent>
    </Dialog>
  );
}
