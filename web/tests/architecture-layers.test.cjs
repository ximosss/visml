const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const SRC_ROOT = path.resolve(__dirname, '../src');

function collectTsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectTsFiles(full, out);
    else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out.sort();
}

function layerOf(relPosix) {
  if (relPosix === 'main.tsx') return { name: 'main', rank: 5 };
  if (relPosix.startsWith('features/shell/')) return { name: 'shell', rank: 4 };
  if (relPosix.startsWith('features/')) return { name: 'features', rank: 3 };
  if (relPosix.startsWith('components/notebook/')) return { name: 'components/notebook', rank: 2 };
  if (relPosix.startsWith('components/ui/')) return { name: 'components/ui', rank: 1 };
  if (relPosix.startsWith('lib/')) return { name: 'lib', rank: 0 };
  return null;
}

/**
 * Single authoritative TypeScript AST dependency graph for `web/src`
 * (covering static `import`, `import type`, `export ... from`, and dynamic `import()`).
 */
function buildAstImportGraph() {
  const files = collectTsFiles(SRC_ROOT);
  const fileSet = new Set(files);
  const unresolved = [];

  function resolveImport(fromFile, spec) {
    if (!spec.startsWith('.')) return null;
    if (spec.endsWith('.css')) return null;
    const base = path.resolve(path.dirname(fromFile), spec);
    for (const cand of [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, 'index.ts'),
      path.join(base, 'index.tsx'),
    ]) {
      if (fileSet.has(cand)) return cand;
    }
    unresolved.push(`${path.relative(SRC_ROOT, fromFile)} -> ${spec}`);
    return null;
  }

  const edges = new Map();
  for (const file of files) {
    const relSrc = path.relative(SRC_ROOT, file).split(path.sep).join('/');
    const targets = new Set();
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);

    function visit(node) {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
        && node.moduleSpecifier
        && ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const target = resolveImport(file, node.moduleSpecifier.text);
        if (target && target !== file) {
          targets.add(path.relative(SRC_ROOT, target).split(path.sep).join('/'));
        }
      } else if (
        ts.isCallExpression(node)
        && node.expression.kind === ts.SyntaxKind.ImportKeyword
        && node.arguments.length === 1
        && ts.isStringLiteral(node.arguments[0])
      ) {
        const target = resolveImport(file, node.arguments[0].text);
        if (target && target !== file) {
          targets.add(path.relative(SRC_ROOT, target).split(path.sep).join('/'));
        }
      }
      ts.forEachChild(node, visit);
    }

    visit(sf);
    edges.set(relSrc, [...targets].sort());
  }

  return { edges, unresolved };
}

function findMultiNodeSccs(edges) {
  const nodes = [...edges.keys()];
  const reach = new Map(nodes.map(n => [n, new Set([n, ...(edges.get(n) ?? [])])]));
  for (const k of nodes) {
    for (const i of nodes) {
      if (reach.get(i).has(k)) {
        for (const t of reach.get(k)) reach.get(i).add(t);
      }
    }
  }
  const groups = new Set();
  for (const k of nodes) {
    const scc = nodes.filter(j => reach.get(k).has(j) && reach.get(j).has(k)).sort();
    if (scc.length > 1) groups.add(scc.join(' <-> '));
  }
  return [...groups].sort();
}

const AST_GRAPH = buildAstImportGraph();

test('web/src TypeScript AST import graph has zero unresolved relative imports and is a strict DAG', () => {
  assert.deepEqual(AST_GRAPH.unresolved, []);
  assert.deepEqual(findMultiNodeSccs(AST_GRAPH.edges), []);
});

test('web/src enforces strict unidirectional logical layers (shell -> features -> components/notebook -> components/ui -> lib)', () => {
  const violations = [];
  for (const [srcRel, targets] of AST_GRAPH.edges.entries()) {
    const srcLayer = layerOf(srcRel);
    if (!srcLayer) continue;
    for (const dstRel of targets) {
      const dstLayer = layerOf(dstRel);
      if (!dstLayer) continue;
      if (dstLayer.rank > srcLayer.rank) {
        violations.push(`${srcRel} (${srcLayer.name}) -> ${dstRel} (${dstLayer.name})`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Upward cross-layer imports forbidden:\n${violations.join('\n')}`,
  );
});
