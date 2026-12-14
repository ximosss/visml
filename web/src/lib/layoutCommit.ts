import {
  ApiError,
  type Api,
  type ExplorerPrefsPayload,
  type ExplorerPrefsRecord,
  type LayoutRecord,
} from './api';
import {
  applyExplorerPrefEdit, applySidebarEdit, isSameExplorerPrefs, isSameLayoutPayload,
  reconcileLayoutConflict, serializeProjectLayoutWrite,
  type LayoutConflictState, type SidebarEdit,
} from './notebookLayout';

type Payload = LayoutRecord['payload'];
type LayoutApi = Pick<Api, 'getSavedLayout' | 'getLayout' | 'commitLayout'>;
type Result = { saved: LayoutRecord } | { conflict: LayoutConflictState };

export function rebaseDraft(base: LayoutRecord, draft: Payload, remote: LayoutRecord) {
  const result = reconcileLayoutConflict(base.payload, draft, remote.payload);
  if (result.status === 'conflict') {
    return { conflict: {
      baseRevision: base.revision, basePayload: base.payload,
      remoteRevision: remote.revision, remotePayload: remote.payload,
      localPayload: draft, conflictingFields: result.conflictingFields,
    } };
  }
  return { payload: result.status === 'merged' ? result.payload : remote.payload };
}

/** The editor and sidebar use a single queue, receipt check and retry policy. */
export function runsLayoutStore(api: LayoutApi, project: string, signal?: AbortSignal) {
  const queue = project + ':runs';
  async function read(previous?: LayoutRecord | null): Promise<LayoutRecord> {
    signal?.throwIfAborted();
    const record = await api.getSavedLayout(project, 'runs', signal);
    if (!record.payload) return api.getLayout(project, 'runs', signal);
    return {
      ...record, payload: record.payload,
      missing_metrics: previous?.missing_metrics ?? [], new_metrics: previous?.new_metrics ?? [],
    };
  }

  async function commit(base: LayoutRecord, payload: Payload): Promise<LayoutRecord> {
    signal?.throwIfAborted();
    try {
      const receipt = await api.commitLayout(project, 'runs', {
        expected_revision: base.revision, payload,
      }, signal);
      return { ...base, ...receipt };
    } catch (err) {
      if (signal?.aborted || err instanceof ApiError) throw err;
      const verified = await read(base).catch(() => null);
      if (verified && verified.revision > base.revision && isSameLayoutPayload(verified.payload, payload)) {
        return verified;
      }
      throw err;
    }
  }

  function save(base: LayoutRecord, draft: Payload): Promise<Result> {
    return serializeProjectLayoutWrite<Result>(queue, async () => {
      try {
        return { saved: await commit(base, draft) };
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 409)) throw err;
        const remote = await read(base);
        const result = rebaseDraft(base, draft, remote);
        if (result.conflict) return { conflict: result.conflict };
        if (isSameLayoutPayload(result.payload, remote.payload)) return { saved: remote };
        return { saved: await commit(remote, result.payload) };
      }
    });
  }

  function patchSidebar(edit: SidebarEdit, previous?: LayoutRecord | null) {
    return serializeProjectLayoutWrite(queue, async () => {
      // Reapply just the targeted run/group edit on a race, preserving other
      // entries in the same field. A conflicting edit belongs to the latest writer.
      const attempt = async () => {
        const base = await read(previous);
        const draft = applySidebarEdit(base.payload, edit);
        return draft ? commit(base, draft) : base;
      };
      try {
        return await attempt();
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 409)) throw err;
        return attempt();
      }
    });
  }
  return { save, patchSidebar };
}

type ExplorerPrefsApi = Pick<Api, 'getExplorerPrefs' | 'commitExplorerPrefs'>;

/**
 * Orthogonal Run Explorer preferences store (`layouts/explorer`).
 * Uses an independent queue and CAS revision from `runs` panel layouts so
 * sidebar edits (pin/color/group_by) in Metrics or Rollouts never contend with panel saves.
 */
export function explorerPrefsStore(api: ExplorerPrefsApi, project: string, signal?: AbortSignal) {
  const queue = project + ':explorer';

  async function commit(base: ExplorerPrefsRecord, payload: ExplorerPrefsPayload): Promise<ExplorerPrefsRecord> {
    signal?.throwIfAborted();
    try {
      return await api.commitExplorerPrefs(project, {
        expected_revision: base.revision,
        payload,
      }, signal);
    } catch (err) {
      if (signal?.aborted || err instanceof ApiError) throw err;
      const verified = await api.getExplorerPrefs(project, signal).catch(() => null);
      if (verified && verified.revision > base.revision && isSameExplorerPrefs(verified.payload, payload)) {
        return verified;
      }
      throw err;
    }
  }

  function patch(edit: SidebarEdit): Promise<ExplorerPrefsRecord> {
    return serializeProjectLayoutWrite(queue, async () => {
      const attempt = async () => {
        signal?.throwIfAborted();
        const base = await api.getExplorerPrefs(project, signal);
        const draft = applyExplorerPrefEdit(base.payload ?? {}, edit, { generated: base.generated });
        return draft ? commit(base, draft) : base;
      };
      try {
        return await attempt();
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 409)) throw err;
        return attempt();
      }
    });
  }

  return { patch };
}
