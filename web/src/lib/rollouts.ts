import type { EpisodeDetail, EpisodeMessage, EpisodeToolEvent, JsonValue } from './api';

export type RolloutBlockKind = 'user' | 'assistant' | 'tool_call' | 'tool_response';

export interface RolloutTimelineBlock {
  id: string;
  turn: number;
  kind: RolloutBlockKind;
  roleLabel: string;
  heading?: string;
  content: string;
  status?: string;
  callId?: string;
}

export interface StructuredRollout {
  systemPrompts: EpisodeMessage[];
  blocks: RolloutTimelineBlock[];
}

function formatJsonValue(value: JsonValue | undefined): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function structureRolloutConversation(detail: EpisodeDetail): StructuredRollout {
  const systemPrompts: EpisodeMessage[] = [];
  const byTurn = new Map<number, { messages: EpisodeMessage[]; tools: EpisodeToolEvent[] }>();

  for (const msg of detail.messages ?? []) {
    if (msg.role.trim().toLowerCase() === 'system') {
      systemPrompts.push(msg);
      continue;
    }
    const entry = byTurn.get(msg.turn) ?? { messages: [], tools: [] };
    entry.messages.push(msg);
    byTurn.set(msg.turn, entry);
  }

  for (const tool of detail.tool_events ?? []) {
    const entry = byTurn.get(tool.turn) ?? { messages: [], tools: [] };
    entry.tools.push(tool);
    byTurn.set(tool.turn, entry);
  }

  const blocks: RolloutTimelineBlock[] = [];
  const sortedTurns = [...byTurn.entries()].sort((a, b) => a[0] - b[0]);

  let seq = 0;
  for (const [turn, group] of sortedTurns) {
    for (const msg of group.messages) {
      const role = msg.role.trim().toLowerCase();
      if (role === 'tool' || role === 'tool_response') {
        blocks.push({
          id: `b-${seq++}`,
          turn,
          kind: 'tool_response',
          roleLabel: 'Tool response',
          content: msg.content,
        });
      } else if (role === 'assistant' || role === 'model') {
        blocks.push({
          id: `b-${seq++}`,
          turn,
          kind: 'assistant',
          roleLabel: 'assistant',
          content: msg.content,
        });
      } else {
        blocks.push({
          id: `b-${seq++}`,
          turn,
          kind: 'user',
          roleLabel: 'user',
          heading: turn === 0 || turn === 1 ? 'Tasks' : undefined,
          content: msg.content,
        });
      }
    }

    for (const tool of group.tools) {
      const toolName = tool.name || tool.kind || 'tool';
      const eventType = typeof tool.type === 'string' ? tool.type.trim().toLowerCase() : '';

      if (eventType === 'tool_result') {
        const resultBody = tool.content !== undefined
          ? tool.content
          : formatJsonValue(tool.output !== undefined ? tool.output : tool.result);
        blocks.push({
          id: `b-${seq++}`,
          turn,
          kind: 'tool_response',
          roleLabel: 'Tool response',
          heading: toolName,
          content: resultBody || '(empty result)',
          status: tool.status,
          callId: tool.call_id,
        });
        continue;
      }

      if (eventType === 'tool_call') {
        const callBody = tool.content !== undefined
          ? tool.content
          : formatJsonValue(tool.input !== undefined ? tool.input : tool.arguments);
        blocks.push({
          id: `b-${seq++}`,
          turn,
          kind: 'tool_call',
          roleLabel: 'Tools',
          heading: toolName,
          content: callBody || '(no arguments)',
          status: tool.status,
          callId: tool.call_id,
        });
        continue;
      }

      const callInput = tool.input !== undefined ? tool.input : tool.arguments;
      blocks.push({
        id: `b-${seq++}`,
        turn,
        kind: 'tool_call',
        roleLabel: 'Tools',
        heading: toolName,
        content: callInput !== undefined ? formatJsonValue(callInput) : (tool.content ?? '(no arguments)'),
        status: tool.status,
        callId: tool.call_id,
      });

      const callOutput = tool.output !== undefined ? tool.output : tool.result;
      if (callOutput !== undefined) {
        blocks.push({
          id: `b-${seq++}`,
          turn,
          kind: 'tool_response',
          roleLabel: 'Tool response',
          heading: toolName,
          content: formatJsonValue(callOutput),
          status: tool.status,
          callId: tool.call_id,
        });
      }
    }
  }

  return { systemPrompts, blocks };
}

export function computeTokenStreamStats(values: number[] | undefined): {
  min: number;
  max: number;
  mean: number;
} | null {
  if (!values || values.length === 0) return null;
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let count = 0;
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
    count += 1;
  }
  if (count === 0) return null;
  return { min, max, mean: sum / count };
}

export function tokenStreamBgColor(value: number, minVal: number, maxVal: number): string {
  if (!Number.isFinite(value)) return 'transparent';
  const maxAbs = Math.max(Math.abs(minVal), Math.abs(maxVal), 1e-9);
  if (minVal < 0 && maxVal > 0) {
    const intensity = Math.min(0.65, (Math.abs(value) / maxAbs) * 0.65);
    return value >= 0
      ? `rgba(22, 163, 74, ${intensity.toFixed(3)})`
      : `rgba(220, 38, 38, ${intensity.toFixed(3)})`;
  }
  const span = Math.max(maxVal - minVal, 1e-9);
  const norm = Math.max(0, Math.min(1, (value - minVal) / span));
  return `rgba(37, 99, 235, ${(0.08 + norm * 0.55).toFixed(3)})`;
}
