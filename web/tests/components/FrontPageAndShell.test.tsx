import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Project } from '../../src/lib/api';
import { I18nProvider } from '../../src/lib/i18n';
import { AllProjectsPage, FrontPage } from '../../src/features/shell/FrontPage';
import { NotebookErrorBoundary } from '../../src/components/notebook/ErrorBoundary';

const NOW = Math.floor(Date.now() / 1000);
const PROJECTS: Project[] = [
  { id: 'p-1', name: 'Alpha RL', brief: 'First', last_opened_at: NOW - 3600 },
  { id: 'p-2', name: 'Beta Vision', brief: 'Second', last_opened_at: NOW - 60 },
  { id: 'p-3', name: 'Gamma LLM', last_opened_at: NOW - 7200 },
  { id: 'p-4', name: 'Delta Audio', last_opened_at: NOW - 10800 },
  { id: 'p-5', name: 'Epsilon World', last_opened_at: NOW - 14400 },
  { id: 'p-6', name: 'Zeta Oldest', last_opened_at: NOW - 86400 * 5 },
];

describe('FrontPage, AllProjectsPage & NotebookErrorBoundary', () => {
  it('lists up to 5 recent projects sorted by latest opened and opens create/import/export dialogs', async () => {
    const onOpenProject = vi.fn();
    const onShowAllProjects = vi.fn();
    const onCreateProject = vi.fn(async () => {});

    render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <FrontPage
          projects={PROJECTS}
          loading={false}
          error={null}
          onOpenProject={onOpenProject}
          onShowAllProjects={onShowAllProjects}
          onCreateProject={onCreateProject}
          onRefresh={() => {}}
        />
      </I18nProvider>,
    );

    // Most recent 5 shown; 6th oldest omitted from front page
    expect(screen.getByText('Beta Vision')).toBeTruthy();
    expect(screen.queryByText('Zeta Oldest')).toBeNull();

    fireEvent.click(screen.getByText('Beta Vision'));
    expect(onOpenProject).toHaveBeenCalledWith('p-2');

    fireEvent.click(screen.getByText('All projects'));
    expect(onShowAllProjects).toHaveBeenCalledTimes(1);

    // Open New project dialog and submit
    fireEvent.click(screen.getByText('New project'));
    const idInput = await screen.findByPlaceholderText(/e\.g\./i);
    fireEvent.change(idInput, { target: { value: '  new-exp  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => {
      expect(onCreateProject).toHaveBeenCalledWith({
        id: 'new-exp',
        brief: undefined,
        repo: undefined,
      });
    });

    // Open Import dialog and check generated CLI command
    fireEvent.click(screen.getByText('Import project'));
    expect(await screen.findByText(/vis import-project --file/)).toBeTruthy();
  });

  it('renders AllProjectsPage with all 6 projects', () => {
    const onOpenProject = vi.fn();
    render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <AllProjectsPage
          projects={PROJECTS}
          loading={false}
          error={null}
          onOpenProject={onOpenProject}
        />
      </I18nProvider>,
    );
    expect(screen.getByText('Zeta Oldest')).toBeTruthy();
    fireEvent.click(screen.getByText('Zeta Oldest'));
    expect(onOpenProject).toHaveBeenCalledWith('p-6');
  });

  it('NotebookErrorBoundary catches child render error and allows retry', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let shouldThrow = true;
    function FlakyChild() {
      if (shouldThrow) throw new Error('Simulated chart crash');
      return <div>Recovered content</div>;
    }

    render(
      <NotebookErrorBoundary title="Metrics crashed">
        <FlakyChild />
      </NotebookErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText('Simulated chart crash')).toBeTruthy();

    shouldThrow = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(screen.getByText('Recovered content')).toBeTruthy();
    spy.mockRestore();
  });
});
