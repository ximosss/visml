import { useEffect, useState } from 'react';
import { AlertTriangle, FileText, Trash2 } from 'lucide-react';
import type { NoteAssetItem } from '../../lib/api';
import { useI18n } from '../../lib/i18n';
import { Button } from '../ui/button';

interface NoteAssetViewerProps {
  asset: NoteAssetItem;
  src: string;
  confirmingDelete: boolean;
  deleting: boolean;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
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
  onOpenNote,
}: NoteAssetViewerProps) {
  const { t } = useI18n();
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    setDims(null);
  }, [asset.path, asset.mtime]);

  const refCount = asset.referenced_by.length;

  return (
    <div className="flex-1 overflow-y-auto bg-[var(--bg-surface)] px-8 py-6">
      <div className="mx-auto max-w-[92ch] space-y-5">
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

        {/* Crisp preview frame */}
        <div className="flex min-h-[240px] items-center justify-center rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-6">
          <img
            src={src}
            alt={asset.name}
            onLoad={e => {
              const img = e.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setDims({ w: img.naturalWidth, h: img.naturalHeight });
              }
            }}
            className="max-h-[64vh] max-w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] object-contain shadow-xs"
          />
        </div>

        {/* Single quiet metadata line */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 font-mono-num text-xs text-[var(--ink-muted)]">
          {dims && (
            <>
              <span>{dims.w} × {dims.h} px</span>
              <span aria-hidden>·</span>
            </>
          )}
          <span>{formatBytes(asset.size_bytes)}</span>
          <span aria-hidden>·</span>
          <span style={refCount === 0 ? { color: 'var(--status-warn)' } : undefined}>
            {refCount > 0 ? t('notes.assetRefCount', { n: refCount }) : t('notes.assetUnused')}
          </span>
        </div>

        {/* Backlinks (only shown when referenced by at least one note) */}
        {refCount > 0 && (
          <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-4">
            <div className="px-1 text-xs font-medium text-[var(--ink-muted)]">
              {t('notes.assetReferencedBy')}
            </div>
            <div className="space-y-0.5">
              {asset.referenced_by.map(notePath => (
                <button
                  key={notePath}
                  type="button"
                  onClick={() => onOpenNote(notePath)}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                  <span className="truncate font-mono-num">{notePath}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
