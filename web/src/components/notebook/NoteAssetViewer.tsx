import { useEffect, useState } from 'react';
import { AlertTriangle, FileText, Trash2 } from 'lucide-react';
import type { NoteAssetItem } from '../../lib/api';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';

interface NoteAssetViewerProps {
  asset: NoteAssetItem;
  src: string;
  confirmingDelete: boolean;
  deleting: boolean;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
  onRequestDelete: () => void;
  onOpenNote: (notePath: string) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function NoteAssetViewer({
  asset,
  src,
  confirmingDelete,
  deleting,
  onCancelDelete,
  onConfirmDelete,
  onRequestDelete,
  onOpenNote,
}: NoteAssetViewerProps) {
  const { t } = useI18n();
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    setDims(null);
  }, [asset.path, asset.mtime]);

  const refCount = asset.referenced_by.length;

  return (
    <div className="flex-1 overflow-y-auto bg-[var(--bg-surface)] px-8 py-7">
      <div className="mx-auto max-w-[92ch] space-y-6">
        {confirmingDelete && (
          <div
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs"
            style={{
              background: 'var(--status-err-soft)',
              borderColor: 'var(--status-err)',
              color: 'var(--status-err)',
            }}
          >
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>
                {refCount > 0
                  ? t('notes.assetConfirmDeleteReferenced', { n: refCount })
                  : t('notes.assetConfirmDelete')}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <Button size="sm" variant="ghost" disabled={deleting} onClick={onCancelDelete}>
                {t('common.cancel')}
              </Button>
              <Button
                size="sm"
                variant="destructive"
                disabled={deleting}
                onClick={onConfirmDelete}
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t('notes.assetDelete')}</span>
              </Button>
            </div>
          </div>
        )}

        {/* Metadata chips */}
        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] pb-3 text-xs">
          <span className="font-mono-num font-medium text-[var(--ink-primary)]">{asset.name}</span>
          <Badge variant={refCount > 0 ? 'neutral' : 'warn'}>
            {refCount > 0 ? t('notes.assetRefCount', { n: refCount }) : t('notes.assetUnused')}
          </Badge>
          {dims && (
            <span className="rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 font-mono-num text-[11px] text-[var(--ink-secondary)]">
              {dims.w} × {dims.h} px
            </span>
          )}
          <span className="rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 font-mono-num text-[11px] text-[var(--ink-secondary)]">
            {formatBytes(asset.size_bytes)}
          </span>
          <span className="rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 font-mono-num text-[11px] text-[var(--ink-muted)]">
            {asset.mime}
          </span>
          <span className="truncate font-mono-num text-[11px] text-[var(--ink-muted)]" title={asset.path}>
            {asset.path}
          </span>
        </div>

        {/* Crisp preview frame */}
        <div className="flex min-h-[220px] items-center justify-center rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-6">
          <img
            src={src}
            alt={asset.name}
            onLoad={e => {
              const img = e.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setDims({ w: img.naturalWidth, h: img.naturalHeight });
              }
            }}
            className="max-h-[62vh] max-w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] object-contain shadow-xs"
          />
        </div>

        {/* Backlinks / Usage */}
        <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/35 p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--ink-secondary)]">
              {t('notes.assetReferencedBy')} ({refCount})
            </span>
            {refCount === 0 && !confirmingDelete && (
              <Button size="sm" variant="ghost" onClick={onRequestDelete} className="h-7 text-xs text-[var(--status-err)]">
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t('notes.assetDelete')}</span>
              </Button>
            )}
          </div>
          {refCount === 0 ? (
            <p className="text-xs text-[var(--ink-muted)]">{t('notes.assetUnusedHint')}</p>
          ) : (
            <div className="space-y-1">
              {asset.referenced_by.map(notePath => (
                <button
                  key={notePath}
                  type="button"
                  onClick={() => onOpenNote(notePath)}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                  <span className="truncate font-mono-num">{notePath}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
