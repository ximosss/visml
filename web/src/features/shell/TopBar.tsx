import { useState } from 'react';
import {
  Activity, Bot, FolderKanban, Home, Info, KeyRound, Moon, MoreHorizontal,
  Pause, Play, RefreshCw, Settings2, Sun, X,
} from 'lucide-react';
import type { ConnectionStatus, MaintenanceSession, PageRecord, Project, Run } from '../../lib/api';
import type { LiveSection } from '../../lib/liveRoute';
import { shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator,
  DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu';
import type { SettingsTabId } from './SettingsDialog';

export type StaticTabId = 'overview' | 'idea' | 'workspace' | 'history';

interface TopBarProps {
  project: Project | null;
  projects: Project[];
  activeSection: LiveSection;
  activePageId: string | null;
  activeRunId: string | null;
  activeCollabId: string | null;
  openPages: PageRecord[];
  openRunTabs: Run[];
  openCollabTabs: MaintenanceSession[];
  runs: Run[];
  connectionStatus: ConnectionStatus;
  autoRefresh: boolean;
  pendingUpdates: boolean;
  token: string;
  authError: string | null;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onToggleAutoRefresh: () => void;
  onSelectProject: (id: string) => void;
  onGoHome: () => void;
  onShowAllProjects: () => void;
  onOpenAbout: () => void;
  onNavigate: (section: StaticTabId) => void;
  onSelectPage: (pageId: string) => void;
  onClosePage: (page: PageRecord) => void;
  onSelectRunTab: (runId: string) => void;
  onCloseRunTab: (runId: string) => void;
  onSelectCollabTab: (sessionId: string) => void;
  onCloseCollabTab: (sessionId: string) => void;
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
  activeCollabId,
  openPages,
  openRunTabs,
  openCollabTabs,
  runs,
  connectionStatus,
  autoRefresh,
  pendingUpdates,
  token,
  authError,
  theme,
  onToggleTheme,
  onToggleAutoRefresh,
  onSelectProject,
  onGoHome,
  onShowAllProjects,
  onOpenAbout,
  onNavigate,
  onSelectPage,
  onClosePage,
  onSelectRunTab,
  onCloseRunTab,
  onSelectCollabTab,
  onCloseCollabTab,
  onOpenSettings,
  onApplyToken,
  onRefresh,
}: TopBarProps) {
  const { t } = useI18n();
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

  const otherProjects = project ? projects.filter(item => item.id !== project.id) : [];

  const fixedTabs: { id: StaticTabId; label: string }[] = [
    { id: 'overview', label: t('nav.overview') },
    { id: 'idea', label: t('nav.idea') },
    { id: 'workspace', label: t('nav.workspace') },
    { id: 'history', label: t('nav.history') },
  ];

  const isStaticActive = (id: StaticTabId): boolean => {
    if (id === 'workspace') {
      return activeSection === 'workspace' || activeSection === 'runs' || activeSection === 'episodes';
    }
    return activeSection === id;
  };

  return (
    <header className="flex h-11 shrink-0 select-none items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5">
      {/* Left Brand / Project Menu — zero left icon, zero chevron clutter */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="flex shrink-0 items-center rounded-lg px-2 py-1 text-[0.9375rem] font-semibold tracking-tight text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
          >
            <span className="max-w-[200px] truncate">
              {project ? (project.name || project.id) : t('brand.name')}
            </span>
          </button>
        </DropdownMenuTrigger>

        {!project ? (
          /* Non-project dropdown: ONLY Home & About */
          <DropdownMenuContent align="start" className="w-36">
            <DropdownMenuItem onSelect={onGoHome}>
              <Home className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
              <span>{t('nav.home')}</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onOpenAbout}>
              <Info className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
              <span>{t('nav.about')}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        ) : (
          /* Project dropdown: Home + Other projects (hover -> flyout right), no duplicate current project */
          <DropdownMenuContent align="start" className="w-44">
            <DropdownMenuItem onSelect={onGoHome}>
              <Home className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
              <span>{t('nav.home')}</span>
            </DropdownMenuItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <FolderKanban className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
                <span>{t('nav.otherProjects')}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-72 overflow-y-auto pr-1.5">
                {otherProjects.length === 0 ? (
                  <div className="px-2.5 py-2 text-xs text-[var(--ink-muted)]">
                    {t('nav.noOtherProjects')}
                  </div>
                ) : (
                  otherProjects.map(item => (
                    <DropdownMenuItem key={item.id} onSelect={() => onSelectProject(item.id)}>
                      <span className="truncate">{item.name || item.id}</span>
                    </DropdownMenuItem>
                  ))
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={onShowAllProjects}>
                  <span>{t('nav.allProjects')}</span>
                </DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        )}
      </DropdownMenu>

      {/* Static Tab Group + Dynamic Extra Tabs */}
      {project && (
        <>
          <div className="h-4 w-px shrink-0 bg-[var(--border-subtle)]" />

          <nav className="flex shrink-0 items-center gap-0.5" aria-label={t('nav.mainNav')}>
            {fixedTabs.map(tab => {
              const active = isStaticActive(tab.id);
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => onNavigate(tab.id)}
                  className={cn(
                    'relative inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-sm transition-colors cursor-pointer',
                    active
                      ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                      : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </nav>

          {(openPages.length > 0 || openRunTabs.length > 0 || openCollabTabs.length > 0) && (
            <div className="mx-1 h-4 w-px shrink-0 bg-[var(--border-default)]" />
          )}

          {/* Dynamic Tabs: Metric Research + Run Detail + Agent Collab */}
          <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-0.5">
            {openPages.map(page => {
              const active = activeSection === 'research' && activePageId === page.id;
              return (
                <div
                  key={`page-${page.id}`}
                  onClick={() => onSelectPage(page.id)}
                  className={cn(
                    'group flex max-w-[210px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-all',
                    active
                      ? 'border-[var(--border-default)] bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)] shadow-xs'
                      : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                  )}
                  title={`${page.metric_key} (${page.runs.length})`}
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
                    aria-label={`${t('common.close')} ${page.metric_key}`}
                    title={t('nav.closeToHistory')}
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
                    'group flex max-w-[190px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-all',
                    active
                      ? 'border-[var(--border-default)] bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)] shadow-xs'
                      : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                  )}
                  title={run.name || run.id}
                >
                  <Activity className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                  <span className="truncate font-mono-num">{shortRunLabel(run.name, run.id)}</span>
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
                    aria-label={`${t('common.close')} ${run.name || run.id}`}
                    title={t('nav.closeTab')}
                  >
                    <X className="h-3 w-3" strokeWidth={1.8} />
                  </button>
                </div>
              );
            })}

            {openCollabTabs.map(session => {
              const active = activeSection === 'collab' && activeCollabId === session.id;
              return (
                <div
                  key={`collab-${session.id}`}
                  onClick={() => onSelectCollabTab(session.id)}
                  className={cn(
                    'group flex max-w-[210px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-all',
                    active
                      ? 'border-[var(--border-default)] bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)] shadow-xs'
                      : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                  )}
                  title={session.title}
                >
                  <Bot className="h-3 w-3 shrink-0 text-[var(--accent)]" />
                  <span className="truncate">{session.title}</span>
                  <button
                    type="button"
                    onClick={event => {
                      event.stopPropagation();
                      onCloseCollabTab(session.id);
                    }}
                    className={cn(
                      'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--ink-muted)] transition-opacity hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer',
                      active ? 'opacity-70 hover:opacity-100' : 'opacity-0 group-hover:opacity-75',
                    )}
                    aria-label={`${t('common.close')} ${session.title}`}
                    title={t('nav.closeTab')}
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

      {/* Right Utility Strip: Connection Popover + concise [...] Menu */}
      <div className="flex shrink-0 items-center gap-0.5 pl-2">
        <Popover open={statusOpen || connectionStatus === 'unauthorized'} onOpenChange={setStatusOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
              aria-label={t('nav.connectionStatus')}
              title={
                connectionStatus === 'live'
                  ? (autoRefresh ? t('conn.live') : t('conn.paused'))
                  : connectionStatus === 'unauthorized'
                  ? t('conn.unauthorized')
                  : t('conn.connecting')
              }
            >
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  runningRuns.length > 0 && connectionStatus === 'live' && 'animate-pulse',
                )}
                style={{ background: dotColor }}
              />
            </button>
          </PopoverTrigger>
          <PopoverContent className="w-80 space-y-3.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-medium">
                <span className="h-2 w-2 rounded-full" style={{ background: dotColor }} />
                <span>
                  {connectionStatus === 'live'
                    ? (autoRefresh ? t('conn.live') : t('conn.paused'))
                    : connectionStatus === 'unauthorized'
                    ? t('conn.unauthorized')
                    : connectionStatus === 'reconnecting'
                    ? t('conn.reconnecting')
                    : t('conn.connecting')}
                </span>
              </div>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={onToggleAutoRefresh}
                  title={autoRefresh ? t('conn.pauseAutoRefresh') : t('conn.resumeAutoRefresh')}
                >
                  {autoRefresh ? <Pause className="h-3.5 w-3.5" strokeWidth={1.6} /> : <Play className="h-3.5 w-3.5" strokeWidth={1.6} />}
                </Button>
                <Button variant="ghost" size="icon-sm" onClick={onRefresh} title={t('common.refresh')}>
                  <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.6} />
                </Button>
              </div>
            </div>

            {!autoRefresh && pendingUpdates && (
              <div className="flex items-center justify-between rounded-lg px-2.5 py-1.5 text-xs" style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}>
                <span>{t('conn.pendingUpdates')}</span>
                <button type="button" onClick={onToggleAutoRefresh} className="font-medium underline cursor-pointer">
                  {t('conn.resumeAndUpdate')}
                </button>
              </div>
            )}

            {runningRuns.length > 0 && (
              <div className="space-y-1.5 rounded-lg bg-[var(--bg-subtle)] p-2.5">
                <div className="text-xs text-[var(--ink-muted)]">{t('conn.activeRuns')}</div>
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
                <span>{t('conn.tokenLabel')}</span>
              </label>
              <div className="flex items-center gap-1.5">
                <Input
                  id="visml-service-token"
                  type="password"
                  value={tokenDraft}
                  autoComplete="off"
                  disabled={readingToken}
                  onChange={e => { setFileError(''); setTokenDraft(e.target.value); }}
                  placeholder={t('conn.tokenPlaceholder')}
                  className="font-mono-num text-xs"
                />
                <Button type="submit" size="sm" disabled={readingToken || !tokenDraft.trim()}>{t('common.apply')}</Button>
              </div>
              <label className="grid gap-1 text-xs text-[var(--ink-secondary)]">
                <span>{t('conn.tokenFileLabel')}</span>
                <Input type="file" disabled={readingToken} className="text-xs" onChange={async event => {
                  const field = event.currentTarget;
                  const file = field.files?.[0];
                  if (!file) return;
                  setFileError('');
                  setTokenDraft('');
                  setReadingToken(true);
                  try {
                    if (file.size > 4096) throw new Error(t('conn.tokenTooLarge'));
                    const next = (await file.text()).trim();
                    if (!next || /\s/.test(next)) throw new Error(t('conn.tokenInvalidFormat'));
                    setTokenDraft(next);
                  } catch (error) {
                    setFileError(error instanceof Error ? error.message : t('conn.fileReadError'));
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
                  }}>{t('conn.disconnect')}</Button>
                ) : <span />}
                <Button type="button" variant="ghost" size="sm" onClick={() => { setStatusOpen(false); onOpenSettings('auth'); }}>
                  {t('conn.openSettings')}
                </Button>
              </div>
            </form>
          </PopoverContent>
        </Popover>

        {/* Concise [...] menu: Settings, Agents, Dark/Light mode, Refresh (no redundant Home) */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label={t('nav.moreActions')} title={t('nav.moreActions')}>
              <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.6} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-40">
            <DropdownMenuItem onSelect={() => onOpenSettings('general')}>
              <Settings2 className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
              <span>{t('nav.settings')}</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onOpenSettings('agents')}>
              <Bot className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
              <span>{t('nav.agents')}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onToggleTheme}>
              {theme === 'light'
                ? <Moon className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
                : <Sun className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />}
              <span>{theme === 'light' ? t('nav.darkMode') : t('nav.lightMode')}</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onRefresh}>
              <RefreshCw className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
              <span>{t('nav.refresh')}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}
