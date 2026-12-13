import { Component, StrictMode, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/index.css";
import { App } from "./App";

interface ErrorBoundaryState {
  error: Error | null;
}

class RootErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[PrismRover] Uncaught UI error:", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex h-dvh w-screen flex-col items-center justify-center bg-[#09090B] p-6 text-zinc-100">
          <div className="w-full max-w-lg rounded border border-[#F43F5E]/40 bg-[#111114] p-5">
            <h1 className="text-[14px] font-semibold text-[#F43F5E]">PrismRover Render Error</h1>
            <pre className="font-mono-num mt-2 max-h-60 overflow-auto rounded border border-[#27272A] bg-[#09090B] p-3 text-[11px] text-zinc-300">
              {this.state.error.message}
              {"\n"}
              {this.state.error.stack}
            </pre>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-3 rounded bg-zinc-100 px-3 py-1.5 text-[12px] font-semibold text-[#09090B]"
            >
              Reload
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("error", (ev) => {
    (window as unknown as { __PRISMROVER_BOOT_ERR__?: string }).__PRISMROVER_BOOT_ERR__ =
      ev.error?.stack || ev.message || String(ev);
  });
  window.addEventListener("unhandledrejection", (ev) => {
    (window as unknown as { __PRISMROVER_BOOT_ERR__?: string }).__PRISMROVER_BOOT_ERR__ =
      String(ev.reason);
  });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </StrictMode>,
);
