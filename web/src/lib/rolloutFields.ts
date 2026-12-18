import type { StructuredFilterOp, StructuredFilterRule } from './extendedTypes';

// Both query APIs count Unicode code points. Samples send the raw column,
// while episodes send the full path including the score/component prefix.
export const MAX_QUERY_FIELD_LENGTH = 256;

export function isQueryableField(field: string): boolean {
  if (!field || field.length > 2 * MAX_QUERY_FIELD_LENGTH) return false;
  return field.length <= MAX_QUERY_FIELD_LENGTH || Array.from(field).length <= MAX_QUERY_FIELD_LENGTH;
}

export function serializeFilterRules(rules: readonly StructuredFilterRule[]) {
  const out: Array<{ field: string; op: StructuredFilterOp; value: string }> = [];
  for (const rule of rules) {
    const value = rule.value.trim();
    const field = /^(cell:|scores\.|reward_components\.)/.test(rule.field)
      ? rule.field
      : rule.field.trim();
    if (value && field) out.push({ field, op: rule.op, value });
  }
  return out;
}

export function formatFilterOp(op: StructuredFilterOp): string {
  if (op === 'eq') return '=';
  if (op === 'ne') return '≠';
  if (op === 'gt') return '>';
  if (op === 'gte') return '≥';
  if (op === 'lt') return '<';
  if (op === 'lte') return '≤';
  return '~';
}
