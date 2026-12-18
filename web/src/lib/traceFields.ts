import { isQueryableField, MAX_QUERY_FIELD_LENGTH } from './rolloutFields';

interface TraceField {
  value: string;
  label: string;
  disabled?: boolean;
  title?: string;
}

function needsLiteralTraceLabel(key: string): boolean {
  if (!key || key.trim() !== key || key.startsWith('"') || key.includes('  ')) return true;
  for (const ch of key) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      code < 0x20
      || code === 0x7f
      || (code >= 0x80 && /\s/.test(ch))
      || ch === '\u200b'
      || ch === '\ufeff'
    ) {
      return true;
    }
  }
  return false;
}

/** The picker, chips, sort menu and headers must agree on the exact field. */
export function buildTraceFields(
  known: { rc: readonly string[]; sc: readonly string[] },
  active: readonly string[],
  zh: boolean,
) {
  const fixed: TraceField[] = [
    { value: 'step', label: zh ? '步数' : 'Step' },
    { value: 'status', label: zh ? '状态' : 'Status' },
    { value: 'reward', label: zh ? '奖励' : 'Reward' },
    { value: 'sample_id', label: zh ? '样本 ID' : 'Sample ID' },
    { value: 'num_turns', label: zh ? '轮数' : 'Turns' },
    { value: 'num_tokens', label: 'Tokens' },
    { value: 'split', label: zh ? '划分' : 'Split' },
    { value: 'run_id', label: zh ? '实验' : 'Run' },
    { value: 'sampling_group', label: zh ? '采样分组' : 'Sampling group' },
  ];
  const sampleLabel = zh ? '样本 / 任务' : 'Sample / Task';
  const turnsLabel = zh ? '轮数 / Token' : 'Turns / Tokens';
  const reserved = new Set([...fixed.map(f => f.label), sampleLabel, turnsLabel].map(s => s.toLowerCase()));
  const rc = new Set(known.rc);
  const sc = new Set(known.sc);
  for (const field of active) {
    if (field.startsWith('reward_components.')) rc.add(field.slice('reward_components.'.length));
    if (field.startsWith('scores.')) sc.add(field.slice('scores.'.length));
  }
  function dynamicField(prefix: string, key: string): TraceField {
    const value = prefix + key;
    // Qualify ambiguous names, including literals that themselves look qualified.
    const qualify = reserved.has(key.toLowerCase()) || (rc.has(key) && sc.has(key))
      || key.startsWith('scores.') || key.startsWith('reward_components.');
    const label = needsLiteralTraceLabel(key)
      ? JSON.stringify(value)
      : qualify ? value : key;
    if (!key) {
      return {
        value,
        label,
        disabled: true,
        title: zh
          ? '字段名为空，无法筛选或排序'
          : 'Empty field key. Filtering and sorting are disabled.',
      };
    }
    if (isQueryableField(value)) return { value, label };
    return {
      value, label, disabled: true,
      title: zh
        ? `完整字段名超过 ${MAX_QUERY_FIELD_LENGTH} 字符，无法筛选或排序`
        : `Full field name exceeds ${MAX_QUERY_FIELD_LENGTH} characters. Filtering and sorting are disabled.`,
    };
  }
  const dynamic = [
    ...[...rc].sort().map(k => dynamicField('reward_components.', k)),
    ...[...sc].sort().map(k => dynamicField('scores.', k)),
  ];
  const traceFilterFields = [...fixed, ...dynamic];
  const labelById = new Map(fixed.map(f => [f.value, f.label]));
  const traceAllColumns = [
    ...['run_id', 'step', 'reward', 'status', 'turns', 'split'].map(id => ({
      id, label: id === 'turns' ? turnsLabel : labelById.get(id)!, disabled: false, title: undefined,
    })),
    ...dynamic.map(({ value, label, disabled, title }) => ({ id: value, label, disabled, title })),
  ];
  return {
    sampleLabel,
    hasDynamicFields: dynamic.length > 0,
    traceFilterFields,
    traceSortFields: traceFilterFields.filter(f => f.value !== 'sampling_group'),
    traceAllColumns,
  };
}
