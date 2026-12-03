import { Component } from 'react';
import type { ReactNode } from 'react';

interface Props {
  children: ReactNode;
  fallbackTitle?: string;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch() {
    // Error is rendered in the boundary UI for local diagnostics.
  }

  render() {
    if (this.state.error) {
      return (
        <div className="wb-page">
          <div className="wb-card" role="alert">
            <h2>{this.props.fallbackTitle || 'Something went wrong rendering this view'}</h2>
            <p className="wb-mono" style={{ color: 'var(--wb-red)' }}>
              {this.state.error.message}
            </p>
            <button
              className="wb-btn wb-btn-primary"
              onClick={() => this.setState({ error: null })}
            >
              Try again
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
