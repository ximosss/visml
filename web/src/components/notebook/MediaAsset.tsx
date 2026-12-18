import { useEffect, useState } from 'react';
import { Film, Image as ImageIcon, Maximize2, Play, Volume2 } from 'lucide-react';
import type { Api, MediaRef } from '../../lib/api';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';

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
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const [error, setError] = useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [inlinePlaying, setInlinePlaying] = useState(false);
  const [posterFailed, setPosterFailed] = useState(false);

  const directUrl = media.path
    ? api.projectMediaUrl(projectId, media.path)
    : media.resource_id && runId
      ? api.runResourceContentUrl(projectId, runId, media.resource_id)
      : null;

  const compactImageUrl = media.kind === 'image' && compact && media.path
    ? api.projectMediaUrl(projectId, media.path, { maxWidth: 320 })
    : directUrl;

  const posterUrl = media.kind === 'video' && media.path
    ? api.projectMediaUrl(projectId, media.path, { preview: 'poster', maxWidth: 480 })
    : null;

  useEffect(() => {
    setError(null);
    setInlinePlaying(false);
    setPosterFailed(false);
  }, [projectId, runId, media.path, media.resource_id, media.kind]);

  if (!directUrl || error) {
    return (
      <div
        className={cn(
          'inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--ink-muted)]',
          className,
        )}
        title={error || (zh ? '媒体文件不可用' : 'Media unavailable')}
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

  if (media.kind === 'audio') {
    return (
      <div className={cn('w-full space-y-1', compact ? 'min-w-[244px] max-w-[300px]' : 'min-w-[244px] max-w-md', className)}>
        <audio
          controls
          preload="metadata"
          src={directUrl}
          onError={() => setError(zh ? '无法加载音频' : 'Unable to load audio')}
          className="h-8 w-full"
        />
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
        <div className={cn('group relative inline-block max-w-full overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-black/5', className)}>
          {compact && !inlinePlaying ? (
            <button
              type="button"
              onClick={() => setInlinePlaying(true)}
              className="relative flex h-24 w-40 max-w-full items-center justify-center bg-black/85 text-white cursor-pointer"
              title={zh ? '播放视频' : 'Play video'}
              aria-label={zh ? '播放视频' : 'Play video'}
            >
              {posterUrl && !posterFailed ? (
                <img
                  src={posterUrl}
                  alt={media.caption || media.path || 'video poster'}
                  loading="lazy"
                  onError={() => setPosterFailed(true)}
                  className="h-full w-full object-cover opacity-90 transition-opacity group-hover:opacity-100"
                />
              ) : (
                <div className="flex flex-col items-center gap-1 px-2 text-[10px] text-white/70">
                  <Film className="h-5 w-5 opacity-80" />
                  <span className="max-w-[136px] truncate font-mono-num">
                    {media.caption || media.path?.split('/').pop() || 'Video'}
                  </span>
                </div>
              )}
              <span className="absolute inline-flex h-8 w-8 items-center justify-center rounded-full bg-black/65 text-white shadow-sm ring-1 ring-white/25 transition-transform group-hover:scale-105">
                <Play className="h-4 w-4 fill-current pl-0.5" />
              </span>
            </button>
          ) : (
            <video
              src={directUrl}
              poster={posterUrl && !posterFailed ? posterUrl : undefined}
              controls
              autoPlay={compact && inlinePlaying}
              loop
              muted
              playsInline
              preload="metadata"
              onError={() => setError(zh ? '无法加载视频' : 'Unable to load video')}
              className={cn('block bg-black/80 object-contain', compact ? 'max-h-28 w-full max-w-[190px]' : 'max-h-64 max-w-full')}
            />
          )}
          <button
            type="button"
            onClick={() => setLightboxOpen(true)}
            className="absolute right-1.5 top-1.5 inline-flex h-6 w-6 items-center justify-center rounded-md bg-black/55 text-white opacity-0 transition-opacity hover:bg-black/75 group-hover:opacity-100 cursor-pointer"
            title={zh ? '放大视频' : 'Expand video'}
            aria-label={zh ? '放大视频' : 'Expand video'}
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
              <DialogTitle>{media.caption || media.path?.split('/').pop() || (zh ? '视频预览' : 'Video')}</DialogTitle>
              <DialogDescription>{zh ? '视频预览' : 'Video preview'}</DialogDescription>
            </DialogHeader>
            <div className="flex flex-col items-center bg-black/95 p-4">
              <video
                src={directUrl}
                controls
                autoPlay
                loop
                playsInline
                preload="metadata"
                className="max-h-[75vh] max-w-full rounded-lg"
              />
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
      <div className={cn('group inline-flex max-w-full flex-col gap-1', className)}>
        <button
          type="button"
          onClick={() => setLightboxOpen(true)}
          className="relative max-w-full overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-left transition-colors hover:border-[var(--accent)] cursor-pointer"
          title={media.caption || (zh ? '查看图片' : 'View image')}
        >
          <img
            src={compactImageUrl ?? directUrl}
            alt={media.caption || media.path?.split('/').pop() || (zh ? '图片' : 'image')}
            loading="lazy"
            onError={() => setError(zh ? '无法加载图片' : 'Unable to load image')}
            className={cn(
              'block object-contain',
              compact ? 'max-h-24 max-w-[min(100%,160px)]' : 'max-h-72 max-w-full',
            )}
          />
        </button>
        {media.caption && (
          <div className={cn('truncate text-[11px] text-[var(--ink-muted)]', compact ? 'max-w-[min(100%,160px)]' : 'max-w-sm')} title={media.caption}>
            {media.caption}
          </div>
        )}
      </div>

      <Dialog open={lightboxOpen} onOpenChange={setLightboxOpen}>
        <DialogContent className="max-w-4xl p-0 overflow-hidden">
          <DialogHeader className="sr-only">
            <DialogTitle>{media.caption || media.path?.split('/').pop() || (zh ? '图片预览' : 'Image')}</DialogTitle>
            <DialogDescription>{zh ? '图片预览' : 'Image preview'}</DialogDescription>
          </DialogHeader>
          <div className="flex items-center justify-center bg-[var(--bg-canvas)] p-6">
            <img src={directUrl} alt={media.caption || media.path || 'media'} className="max-h-[74vh] max-w-full rounded-lg object-contain" />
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
