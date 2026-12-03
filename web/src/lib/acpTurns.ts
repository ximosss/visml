import type { JsonObject, JsonValue, PermissionOption, ThreadEvent } from './api';
import { turnStates } from './researchState';

export interface ProjectedToolCall {
  id: string;
  title: string;
  kind?: string;
  status?: string;
  rawInput?: string;
  rawOutput?: string;
}

export interface ProjectedPermission {
  id: string;
  title: string;
  toolCall?: JsonObject;
  options: PermissionOption[];
  expiresAt: number | null;
  resolved: { optionId: string | null; allowed: boolean } | null;
}

export interface ProjectedSessionInfo {
  agent?: string;
  continuation?: string;
  mode?: string;
  promptHash?: string;
  loadSessionSupported?: boolean;
}

export interface ProjectedTurn {
  id: string;
  status: string;
  userText: string;
  snapshotId?: string;
  promptHash?: string;
  contextChanges?: JsonObject;
  session?: ProjectedSessionInfo;
  agentText: string;
  thoughtText: string;
  tools: ProjectedToolCall[];
  permissions: ProjectedPermission[];
  stopReason?: string;
  usage?: JsonObject;
  error?: string;
}

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : null;
}

function stringifyField(value: JsonValue | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function extractTextFromContent(content: JsonValue | undefined): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(item => extractTextFromContent(item)).filter(Boolean).join('\n');
  }
  const obj = asObject(content);
  if (!obj) return '';
  if (typeof obj.text === 'string') return obj.text;
  if (obj.content !== undefined) return extractTextFromContent(obj.content);
  return '';
}

/**
 * Project canonical backend vis_thread_events into structured UI turns.
 * Matches visml/agents.py wire events:
 *   user.message (payload.text), session.started, acp.agent_message_chunk,
 *   acp.agent_thought_chunk, acp.tool_call, acp.tool_call_update,
 *   permission.requested (payload.tool_call, payload.options, payload.expires_at),
 *   permission.resolved (payload.option_id, payload.allowed),
 *   turn.result, turn.error, turn.completed/failed/cancelled/interrupted.
 */
export function projectAcpTurns(events: ThreadEvent[]): ProjectedTurn[] {
  const states = turnStates(events);
  const order: string[] = [];
  const byTurn = new Map<string, ProjectedTurn>();

  const ensure = (turnId: string): ProjectedTurn => {
    let item = byTurn.get(turnId);
    if (!item) {
      item = {
        id: turnId,
        status: states.get(turnId) ?? 'running',
        userText: '',
        agentText: '',
        thoughtText: '',
        tools: [],
        permissions: [],
      };
      byTurn.set(turnId, item);
      order.push(turnId);
    }
    return item;
  };

  for (const ev of events) {
    if (!ev.turn_id) continue;
    const item = ensure(ev.turn_id);
    const p = ev.payload;

    if (ev.type === 'user.message') {
      const text = typeof p.text === 'string' ? p.text : typeof p.message === 'string' ? p.message : '';
      if (text) item.userText = text;
      if (typeof p.snapshot_id === 'string') item.snapshotId = p.snapshot_id;
      if (typeof p.prompt_hash === 'string') item.promptHash = p.prompt_hash;
      const changes = asObject(p.context_changes);
      if (changes && Object.keys(changes).length > 0) item.contextChanges = changes;
    } else if (ev.type === 'session.started') {
      const caps = asObject(p.capabilities);
      item.session = {
        agent: typeof p.agent === 'string' ? p.agent : undefined,
        continuation: typeof p.continuation === 'string' ? p.continuation : undefined,
        mode: typeof p.mode === 'string' ? p.mode : undefined,
        promptHash: typeof p.prompt_hash === 'string' ? p.prompt_hash : undefined,
        loadSessionSupported: typeof caps?.load_session === 'boolean' ? caps.load_session : undefined,
      };
    } else if (ev.type === 'acp.agent_message_chunk') {
      const chunk = extractTextFromContent(p.content);
      if (chunk) item.agentText += chunk;
    } else if (ev.type === 'acp.agent_thought_chunk') {
      const thought = extractTextFromContent(p.content);
      if (thought) item.thoughtText += thought;
    } else if (ev.type === 'acp.tool_call' || ev.type === 'acp.tool_call_update') {
      const toolId = String(p.toolCallId ?? p.tool_call_id ?? p.id ?? ev.seq);
      const title = typeof p.title === 'string' && p.title
        ? p.title
        : typeof p.kind === 'string'
        ? p.kind
        : '工具调用';
      const kind = typeof p.kind === 'string' ? p.kind : undefined;
      const status = typeof p.status === 'string' ? p.status : undefined;
      const rawInput = stringifyField(p.rawInput ?? p.raw_input);
      const contentText = extractTextFromContent(p.content);
      const rawOutput = stringifyField(p.rawOutput ?? p.raw_output) || contentText || undefined;
      const existing = item.tools.find(t => t.id === toolId);
      if (existing) {
        if (typeof p.title === 'string' && p.title) existing.title = p.title;
        if (kind) existing.kind = kind;
        if (status) existing.status = status;
        if (rawInput) existing.rawInput = rawInput;
        if (rawOutput) existing.rawOutput = rawOutput;
      } else {
        item.tools.push({ id: toolId, title, kind, status, rawInput, rawOutput });
      }
    } else if (ev.type === 'permission.requested') {
      const permId = String(p.id ?? p.permission_id ?? ev.seq);
      const toolCall = asObject(p.tool_call) ?? undefined;
      const title = typeof toolCall?.title === 'string' && toolCall.title
        ? toolCall.title
        : typeof p.title === 'string'
        ? p.title
        : typeof toolCall?.kind === 'string'
        ? toolCall.kind
        : '请求执行操作';
      const rawOpts = Array.isArray(p.options) ? (p.options as unknown as PermissionOption[]) : [];
      const expiresAt = typeof p.expires_at === 'number' ? p.expires_at : null;
      if (!item.permissions.some(x => x.id === permId)) {
        item.permissions.push({
          id: permId,
          title,
          toolCall,
          options: rawOpts,
          expiresAt,
          resolved: null,
        });
      }
    } else if (ev.type === 'permission.resolved') {
      const permId = String(p.id ?? p.permission_id ?? '');
      const match = item.permissions.find(x => x.id === permId);
      if (match) {
        match.resolved = {
          optionId: typeof p.option_id === 'string' ? p.option_id : null,
          allowed: p.allowed === true,
        };
      }
    } else if (ev.type === 'turn.result') {
      if (typeof p.stopReason === 'string') item.stopReason = p.stopReason;
      else if (typeof p.stop_reason === 'string') item.stopReason = p.stop_reason;
      const usage = asObject(p.usage);
      if (usage) item.usage = usage;
    } else if (ev.type === 'turn.error') {
      const msg = typeof p.message === 'string' ? p.message : typeof p.error === 'string' ? p.error : '回合执行出错';
      const kind = typeof p.type === 'string' ? p.type : '';
      item.error = kind ? `${kind}: ${msg}` : msg;
    } else if (ev.type === 'turn.failed' && !item.error) {
      item.error = typeof p.error === 'string' ? p.error : typeof p.message === 'string' ? p.message : '回合执行失败';
    }
  }

  return order.map(id => byTurn.get(id)!);
}
