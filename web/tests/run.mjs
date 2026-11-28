import { spawnSync } from 'node:child_process';
import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = new URL('../.test-build/', import.meta.url);
function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Test command failed (${result.status ?? result.signal})`);
}

rmSync(output, { recursive: true, force: true });
try {
  // TS7 is the application compiler; TS6 exists only for ESLint's compiler API.
  run(['node_modules/typescript-compiler/bin/tsc', '-p', 'tsconfig.test.json']);
  writeFileSync(new URL('package.json', output), '{"type":"commonjs"}\n');
  run(['--test', ...readdirSync(new URL('./', import.meta.url)).filter(name => name.endsWith('.test.cjs')).sort().map(name => `tests/${name}`)]);
} finally {
  rmSync(output, { recursive: true, force: true });
}
