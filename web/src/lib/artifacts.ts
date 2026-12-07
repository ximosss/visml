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

export interface LineageArtifactNode {
  key: string;
  name: string;
  type: string;
  versions: number[];
  runs: string[];
  aliases: string[];
  sizeBytes: number | null;
}

export interface LineageRunNode {
  id: string;
  name: string;
  status: string;
  inputCount: number;
  outputCount: number;
}

export interface LineageGraph {
  inputs: LineageArtifactNode[];
  runs: LineageRunNode[];
  outputs: LineageArtifactNode[];
  edges: LineageEdge[];
}

export interface ArtifactRunLink {
  runId: string;
  runName: string;
  status: string;
  versions: number[];
}

export type LineageSelection =
  | { kind: 'input'; key: string }
  | { kind: 'run'; runId: string }
  | { kind: 'output'; key: string };

export interface LineageHighlight {
  inputKeys: Set<string>;
  runIds: Set<string>;
  outputKeys: Set<string>;
  edgeIndices: Set<number>;
}

export function lineageNodeKey(type: string, name: string): string {
  return `${type}:${name}`;
}

export function buildArtifactLineage(
  runs: Run[],
  runArtifactsMap: Record<string, RunArtifactsResult>,
): LineageGraph {
  const inputMap = new Map<string, { name: string; type: string; versions: Set<number>; runs: Set<string>; aliases: Set<string>; sizeBytes: number | null }>();
  const outputMap = new Map<string, { name: string; type: string; versions: Set<number>; runs: Set<string>; aliases: Set<string>; sizeBytes: number | null }>();
  const edges: LineageEdge[] = [];
  const lineageRuns: LineageRunNode[] = [];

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
      const key = lineageNodeKey(item.type, item.name);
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
      const key = lineageNodeKey(item.type, item.name);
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
    inputs: [...inputMap.entries()].map(([key, v]) => ({
      key,
      name: v.name,
      type: v.type,
      versions: [...v.versions].sort((a, b) => a - b),
      runs: [...v.runs],
      aliases: [...v.aliases].sort(),
      sizeBytes: v.sizeBytes,
    })),
    runs: lineageRuns,
    outputs: [...outputMap.entries()].map(([key, v]) => ({
      key,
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

export function getArtifactRelatedRuns(
  artifactName: string,
  lineage: LineageGraph,
): { producers: ArtifactRunLink[]; consumers: ArtifactRunLink[] } {
  const statusByRun = new Map(lineage.runs.map(r => [r.id, r.status]));
  const prodMap = new Map<string, { runName: string; versions: Set<number> }>();
  const consMap = new Map<string, { runName: string; versions: Set<number> }>();

  for (const edge of lineage.edges) {
    if (edge.artifactName !== artifactName) continue;
    const target = edge.direction === 'output' ? prodMap : consMap;
    const entry = target.get(edge.runId) ?? { runName: edge.runName, versions: new Set<number>() };
    entry.versions.add(edge.version);
    target.set(edge.runId, entry);
  }

  const toLinks = (map: Map<string, { runName: string; versions: Set<number> }>): ArtifactRunLink[] =>
    [...map.entries()].map(([runId, info]) => ({
      runId,
      runName: info.runName,
      status: statusByRun.get(runId) ?? 'unknown',
      versions: [...info.versions].sort((a, b) => a - b),
    }));

  return {
    producers: toLinks(prodMap),
    consumers: toLinks(consMap),
  };
}

export function computeLineageHighlight(
  lineage: LineageGraph,
  selection: LineageSelection | null,
): LineageHighlight | null {
  if (!selection) return null;

  const inputKeys = new Set<string>();
  const runIds = new Set<string>();
  const outputKeys = new Set<string>();
  const edgeIndices = new Set<number>();

  if (selection.kind === 'input') {
    inputKeys.add(selection.key);
    lineage.edges.forEach((edge, idx) => {
      if (edge.direction === 'input' && lineageNodeKey(edge.artifactType, edge.artifactName) === selection.key) {
        runIds.add(edge.runId);
        edgeIndices.add(idx);
      }
    });
    lineage.edges.forEach((edge, idx) => {
      if (edge.direction === 'output' && runIds.has(edge.runId)) {
        outputKeys.add(lineageNodeKey(edge.artifactType, edge.artifactName));
        edgeIndices.add(idx);
      }
    });
  } else if (selection.kind === 'output') {
    outputKeys.add(selection.key);
    lineage.edges.forEach((edge, idx) => {
      if (edge.direction === 'output' && lineageNodeKey(edge.artifactType, edge.artifactName) === selection.key) {
        runIds.add(edge.runId);
        edgeIndices.add(idx);
      }
    });
    lineage.edges.forEach((edge, idx) => {
      if (edge.direction === 'input' && runIds.has(edge.runId)) {
        inputKeys.add(lineageNodeKey(edge.artifactType, edge.artifactName));
        edgeIndices.add(idx);
      }
    });
  } else {
    runIds.add(selection.runId);
    lineage.edges.forEach((edge, idx) => {
      if (edge.runId !== selection.runId) return;
      edgeIndices.add(idx);
      const key = lineageNodeKey(edge.artifactType, edge.artifactName);
      if (edge.direction === 'input') inputKeys.add(key);
      else outputKeys.add(key);
    });
  }

  return { inputKeys, runIds, outputKeys, edgeIndices };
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
