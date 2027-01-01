import { useEffect, useRef, useState } from 'react';
import {
  Activity, Check, Columns2, FileText, FolderKanban, GitCompare, Home, Info, LineChart, ListTree,
  MoreHorizontal, Radio, RefreshCw, Rows3, Settings2, Table2, X, type LucideIcon,
} from 'lucide-react';
import type {
  ConnectionStatus, Project,
} from '../../lib/api';
import type { LiveSection } from '../../lib/liveRoute';
import type { TabTarget } from '../../lib/openTab';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import type { MessageKey } from '../../lib/i18nDict';
import { Button } from '../../components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator,
  DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu';
import type { SettingsTabId } from './SettingsDialog';

export type StaticTabId = 'overview' | 'idea' | 'workspace';

export interface TopBarTab {
  key: string;
  kind: TabTarget['kind'];
  /** Short label shown in the tab; empty falls back to the kind name. */
  label: string;
  /** Full name for the hover tooltip. */
  hint: string;
  active: boolean;
}

const TAB_KIND_META: Record<TabTarget['kind'], { icon: LucideIcon; fallbackKey: MessageKey }> = {
  run: { icon: Activity, fallbackKey: 'tab.run' },
  panel: { icon: LineChart, fallbackKey: 'tab.panel' },
  table: { icon: Table2, fallbackKey: 'tab.table' },
  trace: { icon: ListTree, fallbackKey: 'tab.trace' },
  sample: { icon: Rows3, fallbackKey: 'tab.sample' },
  note: { icon: FileText, fallbackKey: 'tab.note' },
  'compare-runs': { icon: GitCompare, fallbackKey: 'tab.compareRuns' },
  'compare-samples': { icon: Columns2, fallbackKey: 'tab.compareSamples' },
  'compare-traces': { icon: Columns2, fallbackKey: 'tab.compareTraces' },
};

interface TopBarProps {
  project: Project | null;
  projects: Project[];
  activeSection: LiveSection;
  openTabs: TopBarTab[];
  connectionStatus: ConnectionStatus;
  autoRefresh: boolean;
  pendingUpdates: boolean;
  backgroundRefreshing?: boolean;
  refreshSpinDelayMs?: number;
  refreshMinSpinMs?: number;
  connectionError: string | null;
  onToggleAutoRefresh: () => void;
  onSelectProject: (id: string) => void;
  onGoHome: () => void;
  onShowAllProjects: () => void;
  onOpenAbout: () => void;
  onNavigate: (section: StaticTabId) => void;
  onSelectTab: (key: string) => void;
  onCloseTab: (key: string) => void;
  onOpenSettings: (tab?: SettingsTabId) => void;
  onRefresh: () => void;
}

export function TopBar({
  project,
  projects,
  activeSection,
  openTabs,
  connectionStatus,
  autoRefresh,
  pendingUpdates,
  backgroundRefreshing = false,
  refreshSpinDelayMs = 250,
  refreshMinSpinMs = 600,
  connectionError,
  onToggleAutoRefresh,
  onSelectProject,
  onGoHome,
  onShowAllProjects,
  onOpenAbout,
  onNavigate,
  onSelectTab,
  onCloseTab,
  onOpenSettings,
  onRefresh,
}: TopBarProps) {
  const { t } = useI18n();
  const [refreshSpinning, setRefreshSpinning] = useState(false);
  const spinStartedAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (backgroundRefreshing) {
      if (refreshSpinning) return;
      const timer = setTimeout(() => {
        spinStartedAtRef.current = Date.now();
        setRefreshSpinning(true);
      }, refreshSpinDelayMs);
      return () => clearTimeout(timer);
    }
    if (!refreshSpinning) return;
    const elapsed = spinStartedAtRef.current === null ? refreshMinSpinMs : Date.now() - spinStartedAtRef.current;
    const remaining = Math.max(0, refreshMinSpinMs - elapsed);
    const timer = setTimeout(() => {
      spinStartedAtRef.current = null;
      setRefreshSpinning(false);
    }, remaining);
    return () => clearTimeout(timer);
  }, [backgroundRefreshing, refreshSpinning, refreshSpinDelayMs, refreshMinSpinMs]);

  const isPaused = connectionStatus === 'live' && !autoRefresh;
  const showStatusPill = connectionStatus !== 'live' || isPaused;
  const statusTone =
    connectionStatus === 'forbidden'
      ? 'err'
      : isPaused && pendingUpdates
      ? 'accent'
      : 'warn';
  const statusLabel =
    isPaused
      ? (pendingUpdates ? t('conn.pausedUpdate') : t('conn.paused'))
      : connectionStatus === 'reconnecting'
      ? t('conn.reconnecting')
      : connectionStatus === 'connecting'
      ? t('conn.connecting')
      : t('conn.disconnected');
  const statusTitle = connectionError ? `${statusLabel} — ${connectionError}` : statusLabel;

  const otherProjects = project ? projects.filter(item => item.id !== project.id) : [];

  const fixedTabs: { id: StaticTabId; label: string }[] = [
    { id: 'overview', label: t('nav.overview') },
    { id: 'idea', label: t('nav.idea') },
    { id: 'workspace', label: t('nav.workspace') },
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

          {openTabs.length > 0 && (
            <div className="mx-1 h-4 w-px shrink-0 bg-[var(--border-default)]" />
          )}

          {/* Dynamic Tabs: run detail, panels, tables, rollouts, samples and comparisons */}
          <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-0.5">
            {openTabs.map(tab => {
              const meta = TAB_KIND_META[tab.kind];
              const Icon = meta.icon;
              const label = tab.label || t(meta.fallbackKey);
              return (
                <div
                  key={tab.key}
                  onClick={() => onSelectTab(tab.key)}
                  className={cn(
                    'group flex max-w-[190px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-all',
                    tab.active
                      ? 'border-[var(--border-default)] bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)] shadow-xs'
                      : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                  )}
                  title={tab.hint || label}
                >
                  <Icon className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                  <span className={cn('truncate', tab.kind === 'run' && 'font-mono-num')}>{label}</span>
                  <button
                    type="button"
                    onClick={event => {
                      event.stopPropagation();
                      onCloseTab(tab.key);
                    }}
                    className={cn(
                      'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--ink-muted)] transition-opacity hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer',
                      tab.active ? 'opacity-70 hover:opacity-100' : 'opacity-0 group-hover:opacity-75',
                    )}
                    aria-label={`${t('common.close')} ${tab.hint || label}`}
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

      {/* Right Utility Strip: Exceptional Status Pill + Reload + Menu */}
      <div className="flex shrink-0 items-center gap-1 pl-2">
        {showStatusPill && (
          <>
            <span className="sr-only" role="status" aria-live="polite">
              {statusTitle}
            </span>
            <button
              type="button"
              onClick={isPaused ? onToggleAutoRefresh : onRefresh}
              title={isPaused ? t('conn.resumeAndUpdate') : statusTitle}
              aria-label={statusTitle}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs font-medium transition-opacity hover:opacity-85 cursor-pointer"
              style={{
                background:
                  statusTone === 'err'
                    ? 'var(--status-err-soft)'
                    : statusTone === 'accent'
                    ? 'var(--accent-soft)'
                    : 'var(--status-warn-soft)',
                color:
                  statusTone === 'err'
                    ? 'var(--status-err)'
                    : statusTone === 'accent'
                    ? 'var(--accent)'
                    : 'var(--status-warn)',
              }}
            >
              <span
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{
                  background:
                    statusTone === 'err'
                      ? 'var(--status-err)'
                      : statusTone === 'accent'
                      ? 'var(--accent)'
                      : 'var(--status-warn)',
                }}
              />
              <span>{statusLabel}</span>
            </button>
          </>
        )}

        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onRefresh}
          aria-label={t('nav.refresh')}
          aria-busy={refreshSpinning || undefined}
          title={refreshSpinning ? t('nav.refreshing') : t('nav.refresh')}
        >
          <RefreshCw
            className={cn(
              'h-3.5 w-3.5',
              refreshSpinning && 'animate-spin [animation-duration:1.5s] text-[var(--ink-secondary)]',
            )}
            strokeWidth={1.6}
          />
        </Button>

        {/* Concise [...] menu: Auto-refresh toggle, Settings */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label={t('nav.moreActions')} title={t('nav.moreActions')}>
              <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.6} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuItem onSelect={onToggleAutoRefresh}>
              <Radio className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
              <span className="flex-1">{t('conn.autoRefresh')}</span>
              {autoRefresh && <Check className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={1.8} />}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onOpenSettings('general')}>
              <Settings2 className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
              <span>{t('nav.settings')}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}
