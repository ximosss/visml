import type {
  EpisodeContent, EpisodeContentPart, EpisodeDetail, EpisodeMessage, EpisodeToolEvent, JsonValue,
} from './api';

export type RolloutBlockKind = 'user' | 'assistant' | 'tool_call' | 'tool_response';

export interface RolloutTimelineBlock {
  id: string;
  turn: number;
  kind: RolloutBlockKind;
  roleLabel: string;
  heading?: string;
  content: string;
  parts: EpisodeContentPart[];
  status?: string;
  callId?: string;
}

export interface StructuredRollout {
  systemPrompts: (EpisodeMessage & { textContent: string; parts: EpisodeContentPart[] })[];
  blocks: RolloutTimelineBlock[];
}

export function extractContentParts(content: EpisodeContent | undefined): EpisodeContentPart[] {
  if (content === undefined) return [];
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content;
  return [];
}

export function flattenContentText(content: EpisodeContent | undefined): string {
  if (content === undefined) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(part => {
      if (part.type === 'text') return part.text;
      const cap = part.caption ? `: ${part.caption}` : '';
      return `[${part.kind}${cap}]`;
    })
    .filter(Boolean)
    .join('\n');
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
  const systemPrompts: (EpisodeMessage & { textContent: string; parts: EpisodeContentPart[] })[] = [];
  const byTurn = new Map<number, { messages: EpisodeMessage[]; tools: EpisodeToolEvent[] }>();

  for (const msg of detail.messages ?? []) {
    if (msg.role.trim().toLowerCase() === 'system') {
      systemPrompts.push({
        ...msg,
        textContent: flattenContentText(msg.content),
        parts: extractContentParts(msg.content),
      });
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
      const parts = extractContentParts(msg.content);
      const text = flattenContentText(msg.content);
      if (role === 'tool' || role === 'tool_response') {
        blocks.push({
          id: `b-${seq++}`,
          turn,
          kind: 'tool_response',
          roleLabel: 'Tool response',
          content: text,
          parts,
        });
      } else if (role === 'assistant' || role === 'model') {
        blocks.push({
          id: `b-${seq++}`,
          turn,
          kind: 'assistant',
          roleLabel: 'assistant',
          content: text,
          parts,
        });
      } else {
        blocks.push({
          id: `b-${seq++}`,
          turn,
          kind: 'user',
          roleLabel: 'user',
          heading: turn === 0 || turn === 1 ? 'Tasks' : undefined,
          content: text,
          parts,
        });
      }
    }

    for (const tool of group.tools) {
      const toolName = tool.name || tool.kind || 'tool';
      const eventType = typeof tool.type === 'string' ? tool.type.trim().toLowerCase() : '';

      if (eventType === 'tool_result') {
        const parts = tool.content !== undefined
          ? extractContentParts(tool.content)
          : [{ type: 'text' as const, text: formatJsonValue(tool.output !== undefined ? tool.output : tool.result) || '(empty result)' }];
        const resultBody = tool.content !== undefined
          ? flattenContentText(tool.content)
          : formatJsonValue(tool.output !== undefined ? tool.output : tool.result);
        blocks.push({
          id: `b-${seq++}`,
          turn,
          kind: 'tool_response',
          roleLabel: 'Tool response',
          heading: toolName,
          content: resultBody || '(empty result)',
          parts,
          status: tool.status,
          callId: tool.call_id,
        });
        continue;
      }

      if (eventType === 'tool_call') {
        const parts = tool.content !== undefined
          ? extractContentParts(tool.content)
          : [{ type: 'text' as const, text: formatJsonValue(tool.input !== undefined ? tool.input : tool.arguments) || '(no arguments)' }];
        const callBody = tool.content !== undefined
          ? flattenContentText(tool.content)
          : formatJsonValue(tool.input !== undefined ? tool.input : tool.arguments);
        blocks.push({
          id: `b-${seq++}`,
          turn,
          kind: 'tool_call',
          roleLabel: 'Tools',
          heading: toolName,
          content: callBody || '(no arguments)',
          parts,
          status: tool.status,
          callId: tool.call_id,
        });
        continue;
      }

      const callInput = tool.input !== undefined ? tool.input : tool.arguments;
      const callText = callInput !== undefined ? formatJsonValue(callInput) : (flattenContentText(tool.content) || '(no arguments)');
      const callParts = callInput !== undefined
        ? [{ type: 'text' as const, text: callText }]
        : (tool.content !== undefined ? extractContentParts(tool.content) : [{ type: 'text' as const, text: '(no arguments)' }]);
      blocks.push({
        id: `b-${seq++}`,
        turn,
        kind: 'tool_call',
        roleLabel: 'Tools',
        heading: toolName,
        content: callText,
        parts: callParts,
        status: tool.status,
        callId: tool.call_id,
      });

      const callOutput = tool.output !== undefined ? tool.output : tool.result;
      if (callOutput !== undefined) {
        const outText = formatJsonValue(callOutput);
        blocks.push({
          id: `b-${seq++}`,
          turn,
          kind: 'tool_response',
          roleLabel: 'Tool response',
          heading: toolName,
          content: outText,
          parts: [{ type: 'text', text: outText }],
          status: tool.status,
          callId: tool.call_id,
        });
      }
    }
  }

  return { systemPrompts, blocks };
}

export interface TraceEntry {
  id: string;
  seq: number;
  turn: number;
  kind: 'system' | 'user' | 'assistant' | 'tool_call' | 'tool_result';
  roleTag: string;
  toolName?: string;
  status?: string;
  callId?: string;
  rawText: string;
  preview: string;
  parts: EpisodeContentPart[];
}

function makeOneLinePreview(text: string, parts: EpisodeContentPart[]): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned) return cleaned.length > 160 ? `${cleaned.slice(0, 160)}…` : cleaned;
  const mediaCount = parts.filter(p => p.type === 'media').length;
  if (mediaCount > 0) return `[${mediaCount} media]`;
  return '(empty)';
}

/**
 * Build a 100% raw, chronological list of collapsible trace entries (Prime-RL style).
 * Zero markdown formatting, zero synthetic headings, zero tag rewriting.
 */
export function buildRawTraceEntries(detail: EpisodeDetail): TraceEntry[] {
  const entries: TraceEntry[] = [];
  const systemMsgs: EpisodeMessage[] = [];
  const byTurn = new Map<number, { messages: EpisodeMessage[]; tools: EpisodeToolEvent[] }>();

  for (const msg of detail.messages ?? []) {
    if (msg.role.trim().toLowerCase() === 'system' && msg.turn === 0) {
      systemMsgs.push(msg);
      continue;
    }
    const bucket = byTurn.get(msg.turn) ?? { messages: [], tools: [] };
    bucket.messages.push(msg);
    byTurn.set(msg.turn, bucket);
  }
  for (const tool of detail.tool_events ?? []) {
    const bucket = byTurn.get(tool.turn) ?? { messages: [], tools: [] };
    bucket.tools.push(tool);
    byTurn.set(tool.turn, bucket);
  }

  let seq = 1;
  for (const msg of systemMsgs) {
    const parts = extractContentParts(msg.content);
    const rawText = flattenContentText(msg.content);
    entries.push({
      id: `t-${seq}`,
      seq: seq++,
      turn: msg.turn,
      kind: 'system',
      roleTag: 'SYSTEM',
      rawText,
      preview: makeOneLinePreview(rawText, parts),
      parts,
    });
  }

  const sortedTurns = [...byTurn.entries()].sort((a, b) => a[0] - b[0]);
  for (const [turn, group] of sortedTurns) {
    for (const msg of group.messages) {
      const role = msg.role.trim().toLowerCase();
      const parts = extractContentParts(msg.content);
      const rawText = flattenContentText(msg.content);
      if (role === 'system') {
        entries.push({
          id: `t-${seq}`,
          seq: seq++,
          turn,
          kind: 'system',
          roleTag: 'SYSTEM',
          rawText,
          preview: makeOneLinePreview(rawText, parts),
          parts,
        });
      } else if (role === 'tool' || role === 'tool_response') {
        entries.push({
          id: `t-${seq}`,
          seq: seq++,
          turn,
          kind: 'tool_result',
          roleTag: 'TOOL',
          rawText,
          preview: makeOneLinePreview(rawText, parts),
          parts,
        });
      } else if (role === 'assistant' || role === 'model') {
        entries.push({
          id: `t-${seq}`,
          seq: seq++,
          turn,
          kind: 'assistant',
          roleTag: 'ASSISTANT',
          rawText,
          preview: makeOneLinePreview(rawText, parts),
          parts,
        });
      } else {
        entries.push({
          id: `t-${seq}`,
          seq: seq++,
          turn,
          kind: 'user',
          roleTag: 'USER',
          rawText,
          preview: makeOneLinePreview(rawText, parts),
          parts,
        });
      }
    }

    for (const tool of group.tools) {
      const toolName = tool.name || tool.kind || 'tool';
      const eventType = typeof tool.type === 'string' ? tool.type.trim().toLowerCase() : '';
      if (eventType === 'tool_result') {
        const parts = tool.content !== undefined
          ? extractContentParts(tool.content)
          : [{ type: 'text' as const, text: formatJsonValue(tool.output !== undefined ? tool.output : tool.result) }];
        const rawText = tool.content !== undefined
          ? flattenContentText(tool.content)
          : formatJsonValue(tool.output !== undefined ? tool.output : tool.result);
        entries.push({
          id: `t-${seq}`,
          seq: seq++,
          turn,
          kind: 'tool_result',
          roleTag: 'TOOL',
          toolName,
          status: tool.status,
          callId: tool.call_id,
          rawText,
          preview: makeOneLinePreview(rawText, parts),
          parts,
        });
        continue;
      }

      const rawCall = tool.content !== undefined
        ? flattenContentText(tool.content)
        : formatJsonValue(tool.input !== undefined ? tool.input : tool.arguments);
      const callParts = tool.content !== undefined
        ? extractContentParts(tool.content)
        : [{ type: 'text' as const, text: rawCall }];
      entries.push({
        id: `t-${seq}`,
        seq: seq++,
        turn,
        kind: 'tool_call',
        roleTag: 'TOOL CALL',
        toolName,
        status: tool.status,
        callId: tool.call_id,
        rawText: rawCall,
        preview: makeOneLinePreview(`${toolName}(${rawCall})`, callParts),
        parts: callParts,
      });

      if (eventType !== 'tool_call') {
        const callOutput = tool.output !== undefined ? tool.output : tool.result;
        if (callOutput !== undefined) {
          const outText = formatJsonValue(callOutput);
          const outParts: EpisodeContentPart[] = [{ type: 'text', text: outText }];
          entries.push({
            id: `t-${seq}`,
            seq: seq++,
            turn,
            kind: 'tool_result',
            roleTag: 'TOOL',
            toolName,
            status: tool.status,
            callId: tool.call_id,
            rawText: outText,
            preview: makeOneLinePreview(outText, outParts),
            parts: outParts,
          });
        }
      }
    }
  }

  return entries;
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
