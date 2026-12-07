import { useEffect, useState } from 'react';
import { Film, Image as ImageIcon, Maximize2, Volume2 } from 'lucide-react';
import type { Api, MediaRef } from '../../lib/api';
import { cn } from '../../lib/cn';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';

const MAX_BLOB_CACHE = 160;
const blobUrlCache = new Map<string, string>();
const inflightLoads = new Map<string, Promise<string>>();

function cacheKey(projectId: string, runId: string | undefined, media: MediaRef): string {
  if (media.path) return `media:${projectId}:${media.path}`;
  return `res:${projectId}:${runId ?? ''}:${media.resource_id ?? ''}`;
}

async function loadMediaObjectUrl(
  api: Api,
  projectId: string,
  runId: string | undefined,
  media: MediaRef,
): Promise<string> {
  const key = cacheKey(projectId, runId, media);
  const cached = blobUrlCache.get(key);
  if (cached) {
    // Refresh LRU order
    blobUrlCache.delete(key);
    blobUrlCache.set(key, cached);
    return cached;
  }

  const pending = inflightLoads.get(key);
  if (pending) return pending;

  const task = (async () => {
    let blob: Blob;
    if (media.path) {
      blob = await api.fetchProjectMedia(projectId, media.path);
    } else if (media.resource_id && runId) {
      blob = await api.fetchRunResource(projectId, runId, media.resource_id);
    } else {
      throw new Error('Missing media location');
    }
    const url = URL.createObjectURL(blob);
    blobUrlCache.set(key, url);
    if (blobUrlCache.size > MAX_BLOB_CACHE) {
      const oldestKey = blobUrlCache.keys().next().value;
      if (oldestKey) {
        const oldUrl = blobUrlCache.get(oldestKey);
        blobUrlCache.delete(oldestKey);
        if (oldUrl) URL.revokeObjectURL(oldUrl);
      }
    }
    return url;
  })();

  inflightLoads.set(key, task);
  try {
    return await task;
  } finally {
    inflightLoads.delete(key);
  }
}

interface MediaAssetProps {
  api: Api;
  projectId: string;
  runId?: string;
  media: MediaRef;
  compact?: boolean;
  className?: string;
}

export function MediaAsset({
  api,
  projectId,
  runId,
  media,
  compact = false,
  className,
}: MediaAssetProps) {
  const [url, setUrl] = useState<string | null>(() => {
    const existing = blobUrlCache.get(cacheKey(projectId, runId, media));
    return existing ?? null;
  });
  const [error, setError] = useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const key = cacheKey(projectId, runId, media);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    const cached = blobUrlCache.get(key);
    if (cached) {
      setUrl(cached);
      return;
    }
    setUrl(null);
    loadMediaObjectUrl(api, projectId, runId, media)
      .then(nextUrl => {
        if (!cancelled) setUrl(nextUrl);
      })
      .catch(err => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load media');
      });
    return () => { cancelled = true; };
  }, [api, projectId, runId, key, media]);

  if (error) {
    return (
      <div
        className={cn(
          'inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--ink-muted)]',
          className,
        )}
        title={error}
      >
        {media.kind === 'audio'
          ? <Volume2 className="h-3.5 w-3.5 shrink-0" />
          : media.kind === 'video'
          ? <Film className="h-3.5 w-3.5 shrink-0" />
          : <ImageIcon className="h-3.5 w-3.5 shrink-0" />}
        <span className="max-w-[160px] truncate font-mono-num">{media.caption || media.path || media.kind}</span>
      </div>
    );
  }

  if (!url) {
    return (
      <div
        className={cn(
          'animate-pulse rounded-lg bg-[var(--bg-subtle)]',
          media.kind === 'audio' ? 'h-9 w-48' : compact ? 'h-20 w-24' : 'h-36 w-48',
          className,
        )}
      />
    );
  }

  if (media.kind === 'audio') {
    return (
      <div className={cn('space-y-1', compact ? 'min-w-[200px] max-w-[240px]' : 'min-w-[240px] max-w-md', className)}>
        <audio controls preload="metadata" src={url} className="h-8 w-full" />
        {media.caption && (
          <div className="truncate text-[11px] text-[var(--ink-muted)]" title={media.caption}>
            {media.caption}
          </div>
        )}
      </div>
    );
  }

  if (media.kind === 'video') {
    return (
      <>
        <div className={cn('group relative inline-block overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-black/5', className)}>
          <video
            src={url}
            controls
            loop
            muted
            playsInline
            preload="metadata"
            className={cn('block bg-black/80 object-contain', compact ? 'max-h-28 max-w-[190px]' : 'max-h-64 max-w-full')}
          />
          <button
            type="button"
            onClick={() => setLightboxOpen(true)}
            className="absolute right-1.5 top-1.5 inline-flex h-6 w-6 items-center justify-center rounded-md bg-black/55 text-white opacity-0 transition-opacity hover:bg-black/75 group-hover:opacity-100 cursor-pointer"
            title="Expand video"
            aria-label="Expand video"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
          {media.caption && (
            <div className="truncate bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--ink-muted)]" title={media.caption}>
              {media.caption}
            </div>
          )}
        </div>

        <Dialog open={lightboxOpen} onOpenChange={setLightboxOpen}>
          <DialogContent className="max-w-4xl p-0 overflow-hidden">
            <DialogHeader className="sr-only">
              <DialogTitle>{media.caption || media.path || 'Video preview'}</DialogTitle>
              <DialogDescription>{media.mime || 'video'}</DialogDescription>
            </DialogHeader>
            <div className="flex flex-col items-center bg-black/95 p-4">
              <video src={url} controls autoPlay loop playsInline className="max-h-[75vh] max-w-full rounded-lg" />
            </div>
            {(media.caption || media.path) && (
              <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3 text-xs text-[var(--ink-secondary)]">
                {media.caption && <div className="font-medium text-[var(--ink-primary)]">{media.caption}</div>}
                {media.path && <div className="font-mono-num text-[11px] text-[var(--ink-muted)]">{media.path}</div>}
              </div>
            )}
          </DialogContent>
        </Dialog>
      </>
    );
  }

  return (
    <>
      <div className={cn('group inline-flex flex-col gap-1', className)}>
        <button
          type="button"
          onClick={() => setLightboxOpen(true)}
          className="relative overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-left transition-colors hover:border-[var(--accent)] cursor-pointer"
          title={media.caption || media.path || 'Inspect image'}
        >
          <img
            src={url}
            alt={media.caption || media.path || 'media'}
            className={cn(
              'block object-contain',
              compact ? 'max-h-24 max-w-[160px]' : 'max-h-72 max-w-full',
            )}
          />
        </button>
        {media.caption && (
          <div className={cn('truncate text-[11px] text-[var(--ink-muted)]', compact ? 'max-w-[160px]' : 'max-w-sm')} title={media.caption}>
            {media.caption}
          </div>
        )}
      </div>

      <Dialog open={lightboxOpen} onOpenChange={setLightboxOpen}>
        <DialogContent className="max-w-4xl p-0 overflow-hidden">
          <DialogHeader className="sr-only">
            <DialogTitle>{media.caption || media.path || 'Image preview'}</DialogTitle>
            <DialogDescription>{media.mime || 'image'}</DialogDescription>
          </DialogHeader>
          <div className="flex items-center justify-center bg-[var(--bg-canvas)] p-6">
            <img src={url} alt={media.caption || media.path || 'media'} className="max-h-[74vh] max-w-full rounded-lg object-contain" />
          </div>
          {(media.caption || media.path) && (
            <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3 text-xs text-[var(--ink-secondary)]">
              {media.caption && <div className="font-medium text-[var(--ink-primary)]">{media.caption}</div>}
              {media.path && <div className="font-mono-num text-[11px] text-[var(--ink-muted)]">{media.path}</div>}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
