import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`VISML_E2E_PORT must be an integer from 1 to 65535, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

const dir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(dir, '..');
const port = parsePort(process.env.VISML_E2E_PORT, 17869);
const baseURL = `http://127.0.0.1:${port}`;
const pythonBin = process.platform === 'win32'
  ? path.join(repoRoot, '.venv', 'Scripts', 'python.exe')
  : path.join(repoRoot, '.venv', 'bin', 'python');

export default defineConfig({
  testDir: './e2e',
  testIgnore: ['**/perf/**'],
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL,
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: `"${pythonBin}" "${path.join(dir, 'e2e', 'server.py')}" --port ${port}`,
    url: `${baseURL}/api/vis/v1/health`,
    reuseExistingServer: parseBoolEnv(process.env.VISML_E2E_REUSE_SERVER),
    timeout: 60_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
