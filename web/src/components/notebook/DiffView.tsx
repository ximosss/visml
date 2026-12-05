import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';

interface DiffViewProps {
  diff: string;
  className?: string;
}

export function DiffView({ diff, className }: DiffViewProps) {
  const { locale } = useI18n();
  const lines = (diff || '').split('\n');
  if (lines.length === 1 && !lines[0]) {
    return <div className="px-4 py-3 text-xs text-[var(--ink-muted)]">{locale === 'zh-CN' ? '无文本变更' : 'No text changes'}</div>;
  }

  return (
    <div className={cn('overflow-x-auto py-1.5 font-mono-num text-xs leading-6', className)}>
      {lines.map((line, index) => {
        const isAdd = line.startsWith('+') && !line.startsWith('+++');
        const isDel = line.startsWith('-') && !line.startsWith('---');
        const isHunk = line.startsWith('@@') || line.startsWith('+++') || line.startsWith('---');
        return (
          <div
            key={index}
            className="flex gap-3 whitespace-pre px-4"
            style={{
              background: isAdd ? 'var(--diff-add)' : isDel ? 'var(--diff-del)' : 'transparent',
              color: isAdd
                ? 'var(--status-ok)'
                : isDel
                ? 'var(--status-err)'
                : isHunk
                ? 'var(--ink-muted)'
                : 'var(--ink-secondary)',
            }}
          >
            <span className="w-6 shrink-0 select-none text-right opacity-50">{index + 1}</span>
            <span>{line || ' '}</span>
          </div>
        );
      })}
    </div>
  );
}
