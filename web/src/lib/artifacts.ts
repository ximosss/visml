import type { ArtifactCatalogEntry, Run, RunArtifactsResult } from './api';

export type ArtifactCategory = 'model' | 'dataset' | 'other';

const MODEL_KEYWORDS = ['model', 'checkpoint', 'ckpt', 'weight', 'weights', 'lora', 'adapter', 'policy', 'sft', 'rl'];
const DATASET_KEYWORDS = ['dataset', 'data', 'corpus', 'eval', 'benchmark', 'split', 'table', 'rollout', 'prompt'];

export function classifyArtifactType(type: string | null | undefined, name?: string | null): ArtifactCategory {
  const t = (type ?? '').trim().toLowerCase();
  const n = (name ?? '').trim().toLowerCase();

  if (MODEL_KEYWORDS.some(k => t === k || t.includes(k))) return 'model';
  if (DATASET_KEYWORDS.some(k => t === k || t.includes(k))) return 'dataset';

  if (MODEL_KEYWORDS.some(k => n.includes(k))) return 'model';
  if (DATASET_KEYWORDS.some(k => n.includes(k))) return 'dataset';
  return 'other';
}

export interface LineageEdge {
  artifactName: string;
  artifactType: string;
  version: number;
  runId: string;
  runName: string;
  direction: 'input' | 'output';
  aliases: string[];
  sizeBytes: number | null;
}

export interface LineageGraph {
  inputs: { name: string; type: string; versions: number[]; runs: string[]; aliases: string[]; sizeBytes: number | null }[];
  runs: { id: string; name: string; status: string; inputCount: number; outputCount: number }[];
  outputs: { name: string; type: string; versions: number[]; runs: string[]; aliases: string[]; sizeBytes: number | null }[];
  edges: LineageEdge[];
}

export function buildArtifactLineage(
  runs: Run[],
  runArtifactsMap: Record<string, RunArtifactsResult>,
): LineageGraph {
  const inputMap = new Map<string, { name: string; type: string; versions: Set<number>; runs: Set<string>; aliases: Set<string>; sizeBytes: number | null }>();
  const outputMap = new Map<string, { name: string; type: string; versions: Set<number>; runs: Set<string>; aliases: Set<string>; sizeBytes: number | null }>();
  const edges: LineageEdge[] = [];
  const lineageRuns: LineageGraph['runs'] = [];

  for (const run of runs) {
    const io = runArtifactsMap[run.id];
    if (!io) continue;
    const ins = io.input ?? [];
    const outs = io.output ?? [];
    if (ins.length === 0 && outs.length === 0) continue;

    lineageRuns.push({
      id: run.id,
      name: run.name || run.id,
      status: run.status,
      inputCount: ins.length,
      outputCount: outs.length,
    });

    for (const item of ins) {
      const key = `${item.type}:${item.name}`;
      const existing = inputMap.get(key) ?? {
        name: item.name,
        type: item.type,
        versions: new Set<number>(),
        runs: new Set<string>(),
        aliases: new Set<string>(),
        sizeBytes: item.size_bytes ?? null,
      };
      existing.versions.add(item.version);
      existing.runs.add(run.id);
      for (const a of item.aliases ?? []) existing.aliases.add(a);
      if (existing.sizeBytes === null && item.size_bytes !== undefined) existing.sizeBytes = item.size_bytes;
      inputMap.set(key, existing);

      edges.push({
        artifactName: item.name,
        artifactType: item.type,
        version: item.version,
        runId: run.id,
        runName: run.name || run.id,
        direction: 'input',
        aliases: item.aliases ?? [],
        sizeBytes: item.size_bytes ?? null,
      });
    }

    for (const item of outs) {
      const key = `${item.type}:${item.name}`;
      const existing = outputMap.get(key) ?? {
        name: item.name,
        type: item.type,
        versions: new Set<number>(),
        runs: new Set<string>(),
        aliases: new Set<string>(),
        sizeBytes: item.size_bytes ?? null,
      };
      existing.versions.add(item.version);
      existing.runs.add(run.id);
      for (const a of item.aliases ?? []) existing.aliases.add(a);
      if (existing.sizeBytes === null && item.size_bytes !== undefined) existing.sizeBytes = item.size_bytes;
      outputMap.set(key, existing);

      edges.push({
        artifactName: item.name,
        artifactType: item.type,
        version: item.version,
        runId: run.id,
        runName: run.name || run.id,
        direction: 'output',
        aliases: item.aliases ?? [],
        sizeBytes: item.size_bytes ?? null,
      });
    }
  }

  return {
    inputs: [...inputMap.values()].map(v => ({
      name: v.name,
      type: v.type,
      versions: [...v.versions].sort((a, b) => a - b),
      runs: [...v.runs],
      aliases: [...v.aliases].sort(),
      sizeBytes: v.sizeBytes,
    })),
    runs: lineageRuns,
    outputs: [...outputMap.values()].map(v => ({
      name: v.name,
      type: v.type,
      versions: [...v.versions].sort((a, b) => a - b),
      runs: [...v.runs],
      aliases: [...v.aliases].sort(),
      sizeBytes: v.sizeBytes,
    })),
    edges,
  };
}

export interface CodeCommitGroup {
  commit: string;
  shortCommit: string;
  dirtyCount: number;
  commands: string[];
  runs: Run[];
}

function readProvenanceString(provenance: Record<string, unknown> | undefined, keys: string[]): string | null {
  if (!provenance || typeof provenance !== 'object') return null;
  for (const key of keys) {
    const val = provenance[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

function readProvenanceBool(provenance: Record<string, unknown> | undefined, keys: string[]): boolean {
  if (!provenance || typeof provenance !== 'object') return false;
  for (const key of keys) {
    if (provenance[key] === true) return true;
  }
  return false;
}

export function groupRunsByCodeCommit(runs: Run[]): CodeCommitGroup[] {
  const map = new Map<string, CodeCommitGroup>();
  for (const run of runs) {
    const prov = run.provenance as Record<string, unknown> | undefined;
    const commit = readProvenanceString(prov, ['git_commit', 'commit', 'sha']) ?? 'unknown';
    const dirty = readProvenanceBool(prov, ['git_dirty', 'dirty']);
    const command = readProvenanceString(prov, ['command', 'cmd']);

    const entry = map.get(commit) ?? {
      commit,
      shortCommit: commit === 'unknown' ? 'unknown' : commit.slice(0, 10),
      dirtyCount: 0,
      commands: [],
      runs: [],
    };
    entry.runs.push(run);
    if (dirty) entry.dirtyCount += 1;
    if (command && !entry.commands.includes(command)) entry.commands.push(command);
    map.set(commit, entry);
  }
  return [...map.values()].sort((a, b) => {
    if (a.commit === 'unknown' && b.commit !== 'unknown') return 1;
    if (b.commit === 'unknown' && a.commit !== 'unknown') return -1;
    return b.runs.length - a.runs.length;
  });
}

export function splitArtifactsByCategory(artifacts: ArtifactCatalogEntry[]): {
  models: ArtifactCatalogEntry[];
  datasets: ArtifactCatalogEntry[];
  others: ArtifactCatalogEntry[];
} {
  const models: ArtifactCatalogEntry[] = [];
  const datasets: ArtifactCatalogEntry[] = [];
  const others: ArtifactCatalogEntry[] = [];
  for (const item of artifacts) {
    const cat = classifyArtifactType(item.type, item.name);
    if (cat === 'model') models.push(item);
    else if (cat === 'dataset') datasets.push(item);
    else others.push(item);
  }
  return { models, datasets, others };
}

export function formatArtifactBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} KB`;
  return `${bytes} B`;
}
