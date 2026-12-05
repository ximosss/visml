import { useState } from 'react';
import {
  Activity, BookOpen, ChevronDown, FolderKanban, KeyRound, Moon, MoreHorizontal,
  Pause, Play, RefreshCw, Settings2, Sun, X,
} from 'lucide-react';
import type { ConnectionStatus, PageRecord, Project, Run } from '../../lib/api';
import type { LiveSection } from '../../lib/liveRoute';
import { shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu';
import type { SettingsTabId } from './SettingsDialog';

export type StaticTabId = 'overview' | 'idea' | 'workspace' | 'history';

interface TopBarProps {
  project: Project | null;
  projects: Project[];
  activeSection: LiveSection;
  activePageId: string | null;
  activeRunId: string | null;
  openPages: PageRecord[];
  openRunTabs: Run[];
  runs: Run[];
  reviewCount: number;
  connectionStatus: ConnectionStatus;
  autoRefresh: boolean;
  pendingUpdates: boolean;
  token: string;
  authError: string | null;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onToggleAutoRefresh: () => void;
  onSelectProject: (id: string) => void;
  onShowAllProjects: () => void;
  onNavigate: (section: StaticTabId) => void;
  onSelectPage: (pageId: string) => void;
  onClosePage: (page: PageRecord) => void;
  onSelectRunTab: (runId: string) => void;
  onCloseRunTab: (runId: string) => void;
  onOpenSettings: (tab?: SettingsTabId) => void;
  onApplyToken: (token: string) => void;
  onRefresh: () => void;
}

function shortMetricTitle(key: string): string {
  const parts = key.split('/');
  if (parts.length <= 1) return key;
  return parts.slice(1).join('/');
}

export function TopBar({
  project,
  projects,
  activeSection,
  activePageId,
  activeRunId,
  openPages,
  openRunTabs,
  runs,
  reviewCount,
  connectionStatus,
  autoRefresh,
  pendingUpdates,
  token,
  authError,
  theme,
  onToggleTheme,
  onToggleAutoRefresh,
  onSelectProject,
  onShowAllProjects,
  onNavigate,
  onSelectPage,
  onClosePage,
  onSelectRunTab,
  onCloseRunTab,
  onOpenSettings,
  onApplyToken,
  onRefresh,
}: TopBarProps) {
  const [tokenDraft, setTokenDraft] = useState('');
  const [fileError, setFileError] = useState('');
  const [readingToken, setReadingToken] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);

  const runningRuns = runs.filter(r => r.status === 'running');
  const dotColor =
    connectionStatus === 'live'
      ? (autoRefresh ? 'var(--status-ok)' : 'var(--status-warn)')
      : connectionStatus === 'unauthorized'
      ? 'var(--status-err)'
      : 'var(--status-warn)';

  // Exact static tab order from Sketch 1: project-name | overview | idea | workspace | history
  const fixedTabs: { id: StaticTabId; label: string; badge?: number }[] = [
    { id: 'overview', label: 'Overview' },
    { id: 'idea', label: 'Idea', badge: reviewCount > 0 ? reviewCount : undefined },
    { id: 'workspace', label: 'Workspace' },
    { id: 'history', label: 'History' },
  ];

  const isStaticActive = (id: StaticTabId): boolean => {
    if (id === 'workspace') {
      return activeSection === 'workspace' || activeSection === 'runs' || activeSection === 'episodes';
    }
    return activeSection === id;
  };

  return (
    <header className="flex h-11 shrink-0 select-none items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5">
      {/* Project Switcher -> Front Page / Other Projects */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="flex shrink-0 items-center gap-2 rounded-lg px-2 py-1 text-[13.5px] font-medium text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
          >
            <BookOpen className="h-4 w-4 text-[var(--ink-secondary)]" strokeWidth={1.65} />
            <span className="max-w-[180px] truncate tracking-tight">
              {project ? (project.name || project.id) : 'Vis-ML'}
            </span>
            <ChevronDown className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-60">
          <DropdownMenuLabel>切换研究项目</DropdownMenuLabel>
          {projects.map(item => (
            <DropdownMenuItem key={item.id} onSelect={() => onSelectProject(item.id)}>
              <span className="flex-1 truncate">{item.name || item.id}</span>
              {project?.id === item.id && (
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
              )}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onShowAllProjects}>
            <FolderKanban className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
            <span>Front Page · 所有项目</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {/* Static Tab Group + Dynamic Extra Tabs */}
      {project && (
        <>
          <div className="h-4 w-px shrink-0 bg-[var(--border-subtle)]" />

          <nav className="flex shrink-0 items-center gap-0.5" aria-label="主导航">
            {fixedTabs.map(tab => {
              const active = isStaticActive(tab.id);
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => onNavigate(tab.id)}
                  className={cn(
                    'relative inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[13.5px] transition-colors cursor-pointer',
                    active
                      ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                      : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  <span>{tab.label}</span>
                  {tab.badge !== undefined && (
                    <span
                      className="inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-mono-num text-[11px] font-medium"
                      style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}
                      title={`${tab.badge} 个思维块或提案待验收`}
                    >
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Subtle Divider between Static Tabs and Dynamic Tabs */}
          <div className="mx-1 h-4 w-px shrink-0 bg-[var(--border-default)]" />

          {/* Dynamic Tabs: Persisted Metric Research Pages + Open Run Detail Tabs */}
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-0.5">
            {openPages.map(page => {
              const active = activeSection === 'research' && activePageId === page.id;
              return (
                <div
                  key={`page-${page.id}`}
                  onClick={() => onSelectPage(page.id)}
                  className={cn(
                    'group flex max-w-[210px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[13px] transition-all',
                    active
                      ? 'border-[var(--border-default)] bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)] shadow-xs'
                      : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                  )}
                  title={`研究页 · ${page.metric_key} (${page.runs.length} runs)`}
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)] opacity-75" />
                  <span className="truncate">{shortMetricTitle(page.metric_key)}</span>
                  <button
                    type="button"
                    onClick={event => {
                      event.stopPropagation();
                      onClosePage(page);
                    }}
                    className={cn(
                      'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--ink-muted)] transition-opacity hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer',
                      active ? 'opacity-70 hover:opacity-100' : 'opacity-0 group-hover:opacity-75',
                    )}
                    aria-label={`关闭 ${page.metric_key}`}
                    title="关闭并移入 History"
                  >
                    <X className="h-3 w-3" strokeWidth={1.8} />
                  </button>
                </div>
              );
            })}

            {openRunTabs.map(run => {
              const active = activeSection === 'run' && activeRunId === run.id;
              return (
                <div
                  key={`run-${run.id}`}
                  onClick={() => onSelectRunTab(run.id)}
                  className={cn(
                    'group flex max-w-[190px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[13px] transition-all',
                    active
                      ? 'border-[var(--border-default)] bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)] shadow-xs'
                      : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                  )}
                  title={`Run 详情 · ${run.name || run.id}`}
                >
                  <Activity className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                  <span className="truncate font-mono-num text-[12px]">{shortRunLabel(run.name, run.id)}</span>
                  <button
                    type="button"
                    onClick={event => {
                      event.stopPropagation();
                      onCloseRunTab(run.id);
                    }}
                    className={cn(
                      'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--ink-muted)] transition-opacity hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer',
                      active ? 'opacity-70 hover:opacity-100' : 'opacity-0 group-hover:opacity-75',
                    )}
                    aria-label={`关闭 Run ${run.name || run.id}`}
                    title="关闭 Run 标签"
                  >
                    <X className="h-3 w-3" strokeWidth={1.8} />
                  </button>
                </div>
              );
            })}
          </div>
        </>
      )}

      {!project && <div className="flex-1" />}

      {/* Right Utility Strip: Live Status Popover + (more) [...] -> Settings */}
      <div className="flex shrink-0 items-center gap-1 pl-2">
        <Popover open={statusOpen || connectionStatus === 'unauthorized'} onOpenChange={setStatusOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
              aria-label="连接与鉴权状态"
              title={
                connectionStatus === 'live'
                  ? `实时同步正常${runningRuns.length ? ` · ${runningRuns.length} run 运行中` : ''}`
                  : connectionStatus === 'unauthorized'
                  ? '需要 Service Token 鉴权'
                  : '正在连接服务…'
              }
            >
              <span
                className={cn(
                  'h-2 w-2 rounded-full',
                  runningRuns.length > 0 && connectionStatus === 'live' && 'animate-pulse',
                )}
                style={{ background: dotColor }}
              />
            </button>
          </PopoverTrigger>
          <PopoverContent className="w-80 space-y-3.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-[13px] font-medium">
                <span className="h-2 w-2 rounded-full" style={{ background: dotColor }} />
                <span>
                  {connectionStatus === 'live'
                    ? (autoRefresh ? '实时同步已连接' : '实时刷新已暂停')
                    : connectionStatus === 'unauthorized'
                    ? '需要服务令牌'
                    : connectionStatus === 'reconnecting'
                    ? '连接中断，正在重连…'
                    : '连接中…'}
                </span>
              </div>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={onToggleAutoRefresh}
                  title={autoRefresh ? '暂停实时自动刷新' : '恢复实时自动刷新'}
                >
                  {autoRefresh ? <Pause className="h-3.5 w-3.5" strokeWidth={1.6} /> : <Play className="h-3.5 w-3.5" strokeWidth={1.6} />}
                </Button>
                <Button variant="ghost" size="icon-sm" onClick={onRefresh} title="立即刷新">
                  <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.6} />
                </Button>
              </div>
            </div>

            {!autoRefresh && pendingUpdates && (
              <div className="flex items-center justify-between rounded-lg px-2.5 py-1.5 text-xs" style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}>
                <span>后台有新写入数据</span>
                <button type="button" onClick={onToggleAutoRefresh} className="font-medium underline cursor-pointer">
                  恢复并更新
                </button>
              </div>
            )}

            {runningRuns.length > 0 && (
              <div className="space-y-1.5 rounded-lg bg-[var(--bg-subtle)] p-2.5">
                <div className="text-xs text-[var(--ink-muted)]">正在写入的实验</div>
                {runningRuns.slice(0, 4).map(r => (
                  <div key={r.id} className="flex items-center justify-between text-xs font-mono-num">
                    <span className="truncate">{r.name || r.id}</span>
                    <span className="text-[var(--ink-muted)]">step {r.last_step ?? 0}</span>
                  </div>
                ))}
              </div>
            )}

            <form
              className="space-y-2 border-t border-[var(--border-subtle)] pt-3"
              onSubmit={event => {
                event.preventDefault();
                if (readingToken || !tokenDraft.trim()) return;
                onApplyToken(tokenDraft.trim());
                setTokenDraft('');
                setStatusOpen(false);
              }}
            >
              <label className="flex items-center gap-1.5 text-xs text-[var(--ink-secondary)]" htmlFor="visml-service-token">
                <KeyRound className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
                <span>Service token（仅保存在内存）</span>
              </label>
              <div className="flex items-center gap-1.5">
                <Input
                  id="visml-service-token"
                  type="password"
                  value={tokenDraft}
                  autoComplete="off"
                  disabled={readingToken}
                  onChange={e => { setFileError(''); setTokenDraft(e.target.value); }}
                  placeholder="粘贴 service.token…"
                  className="font-mono-num text-xs"
                />
                <Button type="submit" size="sm" disabled={readingToken || !tokenDraft.trim()}>应用</Button>
              </div>
              <label className="grid gap-1 text-xs text-[var(--ink-secondary)]">
                选择 service.token
                <Input type="file" disabled={readingToken} className="text-xs" onChange={async event => {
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
                    setTokenDraft(next);
                  } catch (error) {
                    setFileError(error instanceof Error ? error.message : '无法读取文件');
                  } finally {
                    field.value = '';
                    setReadingToken(false);
                  }
                }} />
              </label>
              {(fileError || authError) && <p role="alert" className="text-xs text-[var(--status-err)]">{fileError || authError}</p>}
              <div className="flex items-center justify-between pt-1">
                {token ? (
                  <Button type="button" variant="ghost" size="sm" onClick={() => {
                    setTokenDraft(''); onApplyToken(''); setStatusOpen(false);
                  }}>断开连接</Button>
                ) : <span />}
                <Button type="button" variant="ghost" size="sm" onClick={() => { setStatusOpen(false); onOpenSettings('auth'); }}>
                  打开 Settings…
                </Button>
              </div>
            </form>
          </PopoverContent>
        </Popover>

        {/* (more) [...] -> Settings & quick actions */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="更多操作与设置" title="更多操作 / Settings">
              <MoreHorizontal className="h-4 w-4" strokeWidth={1.65} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem onSelect={() => onOpenSettings('general')}>
              <Settings2 className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
              <span>Settings · 工作台设置</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onOpenSettings('agents')}>
              <Activity className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
              <span>Agent Profiles & 诊断</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onToggleTheme}>
              {theme === 'light'
                ? <Moon className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
                : <Sun className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />}
              <span>{theme === 'light' ? '切换深色纸面' : '切换暖纸浅色'}</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onRefresh}>
              <RefreshCw className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
              <span>刷新当前数据</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onShowAllProjects}>
              <FolderKanban className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
              <span>Front Page · 所有项目</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}
