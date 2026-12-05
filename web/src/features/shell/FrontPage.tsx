import { useMemo, useState } from 'react';
import { ArrowRight, Check, Copy, Download, FolderPlus, Terminal, Upload } from 'lucide-react';
import type { Project } from '../../lib/api';
import { formatRelativeTime } from '../../lib/colors';
import { useI18n } from '../../lib/i18n';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input, Textarea } from '../../components/ui/input';

interface FrontPageProps {
  projects: Project[];
  loading: boolean;
  error: string | null;
  onOpenProject: (id: string) => void;
  onShowAllProjects: () => void;
  onCreateProject: (payload: { id: string; brief?: string; repo?: string }) => Promise<void>;
  onRefresh: () => void;
}

function sortProjectsByLatest(projects: Project[]): Project[] {
  return [...projects].sort((a, b) => {
    const ta = a.last_opened_at ?? 0;
    const tb = b.last_opened_at ?? 0;
    if (tb !== ta) return tb - ta;
    return (a.name || a.id).localeCompare(b.name || b.id);
  });
}

export function FrontPage({
  projects,
  loading,
  error,
  onOpenProject,
  onShowAllProjects,
  onCreateProject,
  onRefresh,
}: FrontPageProps) {
  const { locale, t } = useI18n();
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);

  const [projectId, setProjectId] = useState('');
  const [brief, setBrief] = useState('');
  const [repo, setRepo] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Import / Export CLI builders
  const [importFile, setImportFile] = useState('./project-archive.tar.gz');
  const [importDest, setImportDest] = useState('~/.vis-ml');
  const [exportProjectId, setExportProjectId] = useState('');
  const [exportOutput, setExportOutput] = useState('');
  const [copiedCmd, setCopiedCmd] = useState<'import' | 'export' | null>(null);

  const sortedProjects = useMemo(() => sortProjectsByLatest(projects), [projects]);

  const effectiveExportId = exportProjectId || sortedProjects[0]?.id || '';
  const effectiveExportOutput = exportOutput.trim() || `./${effectiveExportId || 'project'}.tar.gz`;
  const importCmd = `vis import-project --file ${JSON.stringify(importFile.trim() || './project-archive.tar.gz')} --destination ${JSON.stringify(importDest.trim() || '~/.vis-ml')}`;
  const exportCmd = `vis export-project ${JSON.stringify(effectiveExportId || '<project-id>')} --output ${JSON.stringify(effectiveExportOutput)}`;

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault();
    const id = projectId.trim();
    if (!id) return;
    setSubmitting(true);
    setFormError(null);
    try {
      await onCreateProject({
        id,
        brief: brief.trim() || undefined,
        repo: repo.trim() || undefined,
      });
      setCreateOpen(false);
      setProjectId('');
      setBrief('');
      setRepo('');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t('front.createFailed'));
    } finally {
      setSubmitting(false);
    }
  }

  function copyCommand(kind: 'import' | 'export', cmd: string) {
    void navigator.clipboard?.writeText(cmd);
    setCopiedCmd(kind);
    window.setTimeout(() => setCopiedCmd(curr => (curr === kind ? null : curr)), 1500);
  }

  return (
    <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-10">
      <div className="w-full max-w-3xl space-y-6">
        {error && (
          <div className="rounded-xl px-4 py-3 text-sm" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
            {error}
          </div>
        )}

        {/* Sketch 1 Home Card: Left Actions | Right "All" sorted by latest time */}
        <div
          className="grid grid-cols-1 gap-8 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] sm:p-10"
          style={{ boxShadow: 'var(--shadow-card)' }}
        >
          {/* Left: Clean Actions */}
          <div className="flex flex-col justify-center space-y-2">
            <button
              type="button"
              onClick={() => setCreateOpen(true)}
              className="group flex items-center gap-3 rounded-xl px-4 py-3 text-left text-base font-medium text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <FolderPlus className="h-4 w-4 shrink-0 text-[var(--ink-secondary)] transition-colors group-hover:text-[var(--accent)]" strokeWidth={1.65} />
              <span>{t('front.newProject')}</span>
            </button>

            <button
              type="button"
              onClick={() => { setCopiedCmd(null); setImportOpen(true); }}
              className="group flex items-center gap-3 rounded-xl px-4 py-3 text-left text-base font-medium text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <Upload className="h-4 w-4 shrink-0 text-[var(--ink-secondary)] transition-colors group-hover:text-[var(--accent)]" strokeWidth={1.65} />
              <span>{t('front.importProject')}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setCopiedCmd(null);
                setExportProjectId(sortedProjects[0]?.id ?? '');
                setExportOutput('');
                setExportOpen(true);
              }}
              className="group flex items-center gap-3 rounded-xl px-4 py-3 text-left text-base font-medium text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <Download className="h-4 w-4 shrink-0 text-[var(--ink-secondary)] transition-colors group-hover:text-[var(--accent)]" strokeWidth={1.65} />
              <span>{t('front.exportProject')}</span>
            </button>
          </div>

          {/* Right: "All" sorted by most recent time */}
          <div className="flex flex-col space-y-2.5">
            <div className="flex items-center justify-between px-1">
              <h2 className="text-sm font-medium text-[var(--ink-secondary)]">{t('front.allHeading')}</h2>
              {sortedProjects.length > 0 && (
                <button
                  type="button"
                  onClick={onShowAllProjects}
                  className="inline-flex items-center gap-1 text-xs text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <span>{t('front.viewAllProjects')}</span>
                  <ArrowRight className="h-3 w-3" />
                </button>
              )}
            </div>

            <div className="min-h-[196px] max-h-[300px] overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-2">
              {loading && sortedProjects.length === 0 ? (
                <div className="space-y-2 p-1">
                  {[1, 2, 3].map(i => (
                    <div key={i} className="h-10 animate-pulse rounded-lg bg-[var(--bg-subtle)]" />
                  ))}
                </div>
              ) : sortedProjects.length === 0 ? (
                <div className="flex h-full min-h-[176px] flex-col items-center justify-center px-4 text-center">
                  <p className="text-sm font-medium text-[var(--ink-secondary)]">{t('front.noProjects')}</p>
                  <p className="mt-1 text-xs text-[var(--ink-muted)]">{t('front.noProjectsHint')}</p>
                </div>
              ) : (
                <div className="space-y-0.5">
                  {sortedProjects.map(p => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => onOpenProject(p.id)}
                      className="group flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left transition-colors hover:bg-[var(--bg-surface)] cursor-pointer"
                    >
                      <span className="truncate text-sm font-medium text-[var(--ink-primary)]">
                        {p.name || p.id}
                      </span>
                      <span className="shrink-0 text-xs text-[var(--ink-muted)]">
                        {p.last_opened_at ? formatRelativeTime(p.last_opened_at, locale) : ''}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Quiet Slogan */}
        <p className="text-center text-xs tracking-wide text-[var(--ink-muted)]">
          {t('brand.slogan')}
        </p>
      </div>

      {/* Create Project Dialog (minimal, user decides metrics later) */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t('front.createTitle')}</DialogTitle>
            <DialogDescription>{t('front.createDesc')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreate} className="space-y-4 p-6">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">{t('front.projectId')}</label>
              <Input
                value={projectId}
                onChange={e => setProjectId(e.target.value)}
                placeholder={t('front.projectIdPlaceholder')}
                required
                autoFocus
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">{t('front.brief')}</label>
              <Textarea
                value={brief}
                onChange={e => setBrief(e.target.value)}
                placeholder={t('front.briefPlaceholder')}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">{t('front.repo')}</label>
              <Input
                value={repo}
                onChange={e => setRepo(e.target.value)}
                placeholder={t('front.repoPlaceholder')}
                className="font-mono-num text-xs"
              />
            </div>
            {formError && <p className="text-xs" style={{ color: 'var(--status-err)' }}>{formError}</p>}
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="ghost" onClick={() => setCreateOpen(false)}>{t('common.cancel')}</Button>
              <Button type="submit" disabled={submitting || !projectId.trim()}>
                {submitting ? t('common.creating') : t('common.create')}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Import Project Dialog */}
      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('front.importTitle')}</DialogTitle>
            <DialogDescription>{t('front.importDesc')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 p-6 text-xs">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label className="font-medium text-[var(--ink-secondary)]">{t('front.importFile')}</label>
                <Input value={importFile} onChange={e => setImportFile(e.target.value)} className="font-mono-num text-xs" />
              </div>
              <div className="space-y-1.5">
                <label className="font-medium text-[var(--ink-secondary)]">{t('front.importDest')}</label>
                <Input value={importDest} onChange={e => setImportDest(e.target.value)} className="font-mono-num text-xs" />
              </div>
            </div>
            <p className="text-[var(--ink-secondary)]">{t('front.importCmdHint')}</p>
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] p-3 font-mono-num text-xs">
              <div className="mb-1.5 flex items-center gap-1.5 text-[var(--ink-muted)]">
                <Terminal className="h-3.5 w-3.5" />
                <span>CLI</span>
              </div>
              <pre className="overflow-x-auto whitespace-pre-wrap">{importCmd}</pre>
            </div>
            <div className="flex items-center justify-between pt-1">
              <Button type="button" variant="outline" size="sm" onClick={() => copyCommand('import', importCmd)}>
                {copiedCmd === 'import' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedCmd === 'import' ? t('common.copied') : t('common.copy')}</span>
              </Button>
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setImportOpen(false)}>{t('common.close')}</Button>
                <Button type="button" size="sm" onClick={() => { onRefresh(); setImportOpen(false); }}>
                  {t('common.refresh')}
                </Button>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Export Project Dialog */}
      <Dialog open={exportOpen} onOpenChange={setExportOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('front.exportTitle')}</DialogTitle>
            <DialogDescription>{t('front.exportDesc')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 p-6 text-xs">
            {sortedProjects.length === 0 ? (
              <p className="py-4 text-center text-sm text-[var(--ink-muted)]">{t('front.noProjectsToExport')}</p>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label className="font-medium text-[var(--ink-secondary)]">{t('front.exportSelectProject')}</label>
                    <select
                      value={effectiveExportId}
                      onChange={e => setExportProjectId(e.target.value)}
                      className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-sm"
                    >
                      {sortedProjects.map(p => (
                        <option key={p.id} value={p.id}>{p.name || p.id}</option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <label className="font-medium text-[var(--ink-secondary)]">{t('front.exportOutput')}</label>
                    <Input
                      value={exportOutput}
                      onChange={e => setExportOutput(e.target.value)}
                      placeholder={`./${effectiveExportId || 'project'}.tar.gz`}
                      className="font-mono-num text-xs"
                    />
                  </div>
                </div>
                <p className="text-[var(--ink-secondary)]">{t('front.exportCmdHint')}</p>
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] p-3 font-mono-num text-xs">
                  <div className="mb-1.5 flex items-center gap-1.5 text-[var(--ink-muted)]">
                    <Terminal className="h-3.5 w-3.5" />
                    <span>CLI</span>
                  </div>
                  <pre className="overflow-x-auto whitespace-pre-wrap">{exportCmd}</pre>
                </div>
                <div className="flex items-center justify-between pt-1">
                  <Button type="button" variant="outline" size="sm" onClick={() => copyCommand('export', exportCmd)}>
                    {copiedCmd === 'export' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>{copiedCmd === 'export' ? t('common.copied') : t('common.copy')}</span>
                  </Button>
                  <Button type="button" variant="ghost" size="sm" onClick={() => setExportOpen(false)}>{t('common.close')}</Button>
                </div>
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

interface AllProjectsPageProps {
  projects: Project[];
  loading: boolean;
  error: string | null;
  onOpenProject: (id: string) => void;
}

/** Clean All Projects page (#/projects): no brand eyebrow, no redundant New Project button. */
export function AllProjectsPage({ projects, loading, error, onOpenProject }: AllProjectsPageProps) {
  const { locale, t } = useI18n();
  const sortedProjects = useMemo(() => sortProjectsByLatest(projects), [projects]);

  return (
    <div className="flex-1 overflow-y-auto px-8 py-10">
      <div className="mx-auto max-w-3xl space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight">{t('front.projectsTitle')}</h1>

        {error && (
          <div className="rounded-xl px-4 py-3 text-sm" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
            {error}
          </div>
        )}

        {loading && sortedProjects.length === 0 ? (
          <div className="space-y-2.5">
            {[1, 2, 3].map(i => (
              <div key={i} className="h-20 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
            ))}
          </div>
        ) : sortedProjects.length === 0 ? (
          <div
            className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-8 py-12 text-center space-y-2"
            style={{ boxShadow: 'var(--shadow-card)' }}
          >
            <p className="text-base font-medium">{t('front.noProjects')}</p>
            <p className="mx-auto max-w-md text-sm text-[var(--ink-secondary)]">{t('front.noProjectsHint')}</p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {sortedProjects.map(p => (
              <button
                key={p.id}
                type="button"
                onClick={() => onOpenProject(p.id)}
                className="group flex w-full items-center justify-between gap-6 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-4 text-left transition-colors hover:border-[var(--border-default)] cursor-pointer"
                style={{ boxShadow: 'var(--shadow-card)' }}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2.5">
                    <span className="truncate text-base font-medium text-[var(--ink-primary)]">
                      {p.name || p.id}
                    </span>
                    {p.last_opened_at && (
                      <span className="shrink-0 text-xs text-[var(--ink-muted)]">
                        {formatRelativeTime(p.last_opened_at, locale)}
                      </span>
                    )}
                  </div>
                  {p.brief ? (
                    <p className="line-clamp-1 text-sm text-[var(--ink-secondary)]">{p.brief}</p>
                  ) : (
                    <p className="text-xs text-[var(--ink-muted)]">{t('front.openProjectHint')}</p>
                  )}
                </div>
                <ArrowRight className="h-4 w-4 shrink-0 text-[var(--ink-muted)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--ink-primary)]" strokeWidth={1.6} />
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
