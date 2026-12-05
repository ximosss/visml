import { useEffect, useState } from 'react';
import {
  Activity, Bot, Check, Globe, KeyRound, Moon, Pause, Play, RefreshCw, Settings2, ShieldAlert, Sun, Type, Wifi,
} from 'lucide-react';
import type {
  AgentProfile, Api, ConnectionStatus, DiagnosticsReport, ImportJobRecord, Project, Run,
} from '../../lib/api';
import { cn } from '../../lib/cn';
import {
  FONT_SCALE_OPTIONS, SUPPORTED_LOCALES, useI18n, type FontScaleId, type Locale,
} from '../../lib/i18n';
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
  fontScale: FontScaleId;
  onToggleTheme: (next?: 'light' | 'dark') => void;
  onChangeLocale: (locale: Locale) => void;
  onChangeFontScale: (scale: FontScaleId) => void;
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
  fontScale,
  onToggleTheme,
  onChangeLocale,
  onChangeFontScale,
  onToggleAutoRefresh,
  onApplyToken,
  onRefresh,
}: SettingsDialogProps) {
  const { locale, t } = useI18n();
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
        setAgentsError(err instanceof Error ? err.message : 'Failed to load agent profiles');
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
      setDiagError(err instanceof Error ? err.message : 'Diagnostics failed');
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
      setDiagError(err instanceof Error ? err.message : 'Failed to cancel import');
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
            <span>{t('settings.title')}</span>
          </DialogTitle>
          <DialogDescription>{t('settings.desc')}</DialogDescription>
        </DialogHeader>

        <div className="max-h-[72vh] overflow-y-auto px-6 py-4">
          <Tabs value={tab} onValueChange={value => setTab(value as SettingsTabId)} className="space-y-5">
            <TabsList className="w-full justify-start">
              <TabsTrigger value="general">{t('settings.tab.general')}</TabsTrigger>
              <TabsTrigger value="auth">{t('settings.tab.auth')}</TabsTrigger>
              <TabsTrigger value="agents">{t('settings.tab.agents')}</TabsTrigger>
              <TabsTrigger value="storage">{t('settings.tab.storage')}</TabsTrigger>
            </TabsList>

            {/* General: Theme, Language, Font Size, Live Sync */}
            <TabsContent value="general" className="space-y-5">
              {/* Language */}
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-secondary)]">
                  <Globe className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
                  <span>{t('settings.language')}</span>
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  {SUPPORTED_LOCALES.map(item => {
                    const active = locale === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => onChangeLocale(item.id)}
                        className={cn(
                          'flex items-center justify-between rounded-xl border px-3.5 py-2.5 text-left text-sm transition-all cursor-pointer',
                          active
                            ? 'border-[var(--accent)] bg-[var(--accent-soft)] font-medium text-[var(--ink-primary)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--border-default)]',
                        )}
                      >
                        <span>{item.nativeLabel}</span>
                        {active && <Check className="h-4 w-4 text-[var(--accent)]" />}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Font Size */}
              <div className="space-y-2 border-t border-[var(--border-subtle)] pt-4">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-secondary)]">
                    <Type className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={1.6} />
                    <span>{t('settings.fontSize')}</span>
                  </span>
                  <span className="text-xs text-[var(--ink-muted)]">{t('settings.fontSizeHint')}</span>
                </div>
                <div className="grid grid-cols-4 gap-2">
                  {FONT_SCALE_OPTIONS.map(opt => {
                    const active = fontScale === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => onChangeFontScale(opt.id)}
                        className={cn(
                          'flex flex-col items-center justify-center gap-0.5 rounded-xl border px-3 py-2 text-center transition-all cursor-pointer',
                          active
                            ? 'border-[var(--accent)] bg-[var(--accent-soft)] font-medium text-[var(--ink-primary)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--border-default)]',
                        )}
                      >
                        <span className="text-sm">{t(opt.labelKey)}</span>
                        <span className="font-mono-num text-xs text-[var(--ink-muted)]">{opt.rootPx}px</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Theme */}
              <div className="space-y-2 border-t border-[var(--border-subtle)] pt-4">
                <div className="text-xs font-medium text-[var(--ink-secondary)]">{t('settings.theme')}</div>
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
                        <div className="text-sm font-medium">{t('settings.theme.light')}</div>
                        <div className="text-xs text-[var(--ink-muted)]">{t('settings.theme.lightSub')}</div>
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
                        <div className="text-sm font-medium">{t('settings.theme.dark')}</div>
                        <div className="text-xs text-[var(--ink-muted)]">{t('settings.theme.darkSub')}</div>
                      </div>
                    </div>
                    {theme === 'dark' && <Check className="h-4 w-4 text-[var(--accent)]" />}
                  </button>
                </div>
              </div>

              {/* Live Sync */}
              <div className="space-y-2 border-t border-[var(--border-subtle)] pt-4">
                <div className="text-xs font-medium text-[var(--ink-secondary)]">{t('settings.liveSync')}</div>
                <div className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3">
                  <div className="flex items-center gap-2.5 text-xs">
                    <span className="h-2.5 w-2.5 rounded-full" style={{ background: dotColor }} />
                    <div>
                      <div className="text-sm font-medium text-[var(--ink-primary)]">
                        {connectionStatus === 'live'
                          ? (autoRefresh ? t('conn.live') : t('conn.paused'))
                          : connectionStatus === 'unauthorized'
                          ? t('conn.unauthorized')
                          : connectionStatus === 'reconnecting'
                          ? t('conn.reconnecting')
                          : t('conn.connecting')}
                      </div>
                      <div className="text-xs text-[var(--ink-muted)]">
                        {runningRuns.length > 0 ? t('conn.runningRuns', { n: runningRuns.length }) : t('conn.noRunningRuns')}
                        {pendingUpdates ? ` · ${t('conn.pendingUpdates')}` : ''}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button variant="outline" size="sm" onClick={onToggleAutoRefresh}>
                      {autoRefresh ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                      <span>{autoRefresh ? t('conn.pauseAutoRefresh') : t('conn.resumeAutoRefresh')}</span>
                    </Button>
                    <Button variant="ghost" size="icon-sm" onClick={onRefresh} title={t('common.refresh')}>
                      <RefreshCw className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              </div>
            </TabsContent>

            {/* Auth & Token */}
            <TabsContent value="auth" className="space-y-4">
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 p-3.5 text-xs text-[var(--ink-secondary)]">
                <div className="flex items-center gap-1.5 text-sm font-medium text-[var(--ink-primary)]">
                  <Wifi className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <span>{t('settings.authBoundaryTitle')}</span>
                </div>
                <p className="mt-1 leading-relaxed">{t('settings.authBoundaryDesc')}</p>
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
                  <span>{t('conn.tokenLabel')}</span>
                </label>
                <div className="flex items-center gap-2">
                  <Input
                    id="settings-service-token"
                    type="password"
                    value={tokenDraft}
                    autoComplete="off"
                    disabled={readingToken}
                    onChange={e => { setFileError(''); setTokenDraft(e.target.value); }}
                    placeholder={t('conn.tokenPlaceholder')}
                    className="font-mono-num text-xs"
                  />
                  <Button type="submit" size="sm" disabled={readingToken || !tokenDraft.trim()}>
                    {t('settings.applyToken')}
                  </Button>
                </div>

                <label className="grid gap-1.5 text-xs font-medium text-[var(--ink-secondary)]">
                  <span>{t('conn.tokenFileLabel')}</span>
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
                        if (file.size > 4096) throw new Error(t('conn.tokenTooLarge'));
                        const next = (await file.text()).trim();
                        if (!next || /\s/.test(next)) throw new Error(t('conn.tokenInvalidFormat'));
                        onApplyToken(next);
                      } catch (error) {
                        setFileError(error instanceof Error ? error.message : t('conn.fileReadError'));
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
                    {token ? t('conn.tokenStatusLoaded') : t('conn.tokenStatusEmpty')}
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
                      {t('settings.clearToken')}
                    </Button>
                  )}
                </div>
              </form>
            </TabsContent>

            {/* Agent Profiles */}
            <TabsContent value="agents" className="space-y-3">
              {!token ? (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-5 text-center text-xs text-[var(--ink-muted)]">
                  {t('settings.agentsNeedToken')}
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
                  <div className="flex items-center gap-2 text-sm font-medium text-[var(--ink-primary)]">
                    <Bot className="h-4 w-4 text-[var(--ink-muted)]" />
                    <span>{t('settings.agentsEmptyTitle')}</span>
                  </div>
                  <p className="leading-relaxed text-[var(--ink-secondary)]">{t('settings.agentsEmptyDesc')}</p>
                  <pre className="overflow-x-auto rounded-lg bg-[var(--code-bg)] p-3 font-mono-num text-xs">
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
                          <span className="text-sm font-medium text-[var(--ink-primary)]">{profile.label || profile.id}</span>
                          <Badge variant="neutral">{profile.id}</Badge>
                          {!profile.enabled && <Badge variant="warn">{t('settings.agentDisabled')}</Badge>}
                        </div>
                        <div className="font-mono-num text-xs text-[var(--ink-muted)]">
                          {profile.reason} · resume: {profile.capabilities.native_resume} · usage: {profile.capabilities.usage}
                        </div>
                      </div>
                      <Badge variant={profile.available ? 'ok' : 'err'}>
                        {profile.available ? t('settings.agentReady') : t('settings.agentUnavailable')}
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
                  <span>{t('settings.storageDiag')}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button size="sm" variant="ghost" disabled={diagBusy || !token} onClick={() => void handleRunDiagnostics(false)}>
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>{t('settings.quickDiag')}</span>
                  </Button>
                  <Button size="sm" variant="outline" disabled={diagBusy || !token} onClick={() => void handleRunDiagnostics(true)}>
                    <ShieldAlert className="h-3.5 w-3.5" />
                    <span>{t('settings.integrityCheck')}</span>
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
                      {diagnostics.healthy === false ? t('settings.storageUnhealthy') : t('settings.storageHealthy')}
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
                  {project ? `${project.name || project.id} · ${t('settings.importJobs')} (${imports.length})` : t('settings.importJobsOpenProject')}
                </div>
                {imports.length === 0 ? (
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40 px-4 py-5 text-center text-xs text-[var(--ink-muted)]">
                    {t('settings.noImportJobs')}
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
                          <div className="text-xs text-[var(--ink-muted)]">
                            run {job.run_id ?? '—'} · rows {job.imported_rows ?? 0}
                            {job.error ? ` · ${job.error}` : ''}
                          </div>
                        </div>
                        {(job.status === 'pending' || job.status === 'running') && (
                          <Button size="sm" variant="outline" onClick={() => void handleCancelImport(job.id)}>
                            {t('common.cancel')}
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
