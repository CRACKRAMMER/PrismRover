import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RotateCw } from "lucide-react";

interface Props {
  name: string;
  resetKey?: string | number;
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * Isolates rendering faults to a single workspace pane (Diff, Files, Terminal,
 * Browser, Chat Canvas) so one corrupted document or unknown payload never
 * white-screens the whole application (inspired by Orca `error-boundaries/`).
 */
export class PaneErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[PrismRover:${this.props.name}] pane render error:`, error, info.componentStack);
  }

  componentDidUpdate(prevProps: Props) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    const msg = this.state.error.message || String(this.state.error);
    return (
      <div
        role="alert"
        className="flex h-full min-h-[160px] flex-col items-center justify-center gap-3 p-6 text-center text-[12.5px] text-[var(--text-secondary)]"
      >
        <AlertTriangle className="h-6 w-6 text-[var(--accent-amber)]" />
        <div className="space-y-1">
          <div className="font-semibold text-[var(--text-primary)]">
            {this.props.name} encountered a render error
          </div>
          <p className="font-mono-num max-w-md break-words rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11px] text-[var(--accent-rose)]">
            {msg}
          </p>
        </div>
        <button
          type="button"
          onClick={() => this.setState({ error: null })}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
        >
          <RotateCw className="h-3.5 w-3.5" />
          <span>Reload pane</span>
        </button>
      </div>
    );
  }
}
