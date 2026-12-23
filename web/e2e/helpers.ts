import { expect, type Page } from '@playwright/test';

/**
 * Attaches pageerror & console.error listeners to catch uncaught runtime errors in every E2E spec.
 */
export function trackRuntimeErrors(page: Page) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  page.on('pageerror', err => {
    pageErrors.push(err.message || String(err));
  });
  page.on('console', msg => {
    if (msg.type() === 'error') {
      const text = msg.text();
      // Ignore benign aborted fetch messages during rapid route transitions
      if (text.includes('AbortError') || text.includes('ERR_ABORTED')) return;
      consoleErrors.push(text);
    }
  });

  return {
    assertClean() {
      expect(pageErrors, `Uncaught page errors:\n${pageErrors.join('\n')}`).toEqual([]);
      expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    },
  };
}

/** Valid 1x1 RGB PNG bytes for upload E2E tests. */
export const PNG_1X1_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);
