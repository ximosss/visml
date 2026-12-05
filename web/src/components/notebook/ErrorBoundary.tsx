import { Component, type ReactNode } from 'react';
import { Button } from '../ui/button';

interface Props {
  children: ReactNode;
  title?: string;
}

interface State {
  error: Error | null;
}

export class NotebookErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch() {
    // Surfaced directly in fallback UI for local debugging.
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex flex-1 items-center justify-center p-8">
          <div className="max-w-lg space-y-3 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-6" role="alert">
            <h2 className="text-sm font-semibold text-[var(--ink-primary)]">
              {this.props.title || 'Something went wrong while rendering this view'}
            </h2>
            <p className="font-mono-num text-xs" style={{ color: 'var(--status-err)' }}>
              {this.state.error.message}
            </p>
            <Button size="sm" onClick={() => this.setState({ error: null })}>
              Retry
            </Button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
