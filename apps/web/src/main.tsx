import { brandName } from "@/platform/workspaces";
import { handleBack } from "@crackrammer/prism-design-react";
import { Action } from "@/components/ui/Controls";
import { Component, StrictMode, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/index.css";
import { AppearanceRoot } from "@/theme/AppearanceRoot";
import { App } from "./App";
import { connectPush } from "./platform/androidPush.logic";

interface ErrorBoundaryState {
  error: Error | null;
}

class RootErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[${brandName}] Uncaught UI error:`, error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex h-dvh w-screen flex-col items-center justify-center bg-[var(--bg-canvas)] p-6 text-[var(--text-primary)]">
          <div className="w-full max-w-lg rounded-2xl border border-[var(--accent-rose)]/40 bg-[var(--bg-surface)] p-5 shadow-lg">
            <h1 className="text-[14px] font-semibold text-[var(--accent-rose)]">{brandName} Render Error</h1>
            <pre className="font-mono-num mt-2 max-h-60 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 text-[11px] text-[var(--text-secondary)]">
              {this.state.error.message}
              {"\n"}
              {this.state.error.stack}
            </pre>
            <Action
              type="button"
              onClick={() => window.location.reload()}
              className="mt-3 rounded-lg bg-[var(--btn-primary-bg)] px-3.5 py-1.5 text-[12px] font-semibold text-[var(--btn-primary-fg)]"
            >
              Reload
            </Action>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("prismrover-back", (event) => {
    if (handleBack(document)) event.preventDefault();
  });
  window.addEventListener("error", (ev) => {
    (window as unknown as { __PRISMROVER_BOOT_ERR__?: string }).__PRISMROVER_BOOT_ERR__ =
      ev.error?.stack || ev.message || String(ev);
  });
  window.addEventListener("unhandledrejection", (ev) => {
    (window as unknown as { __PRISMROVER_BOOT_ERR__?: string }).__PRISMROVER_BOOT_ERR__ =
      String(ev.reason);
  });
}

const presentation = new URLSearchParams(location.search).get("presentation");
if (presentation && /^[a-f0-9-]{36}$/.test(presentation)) {
  void import("./platform/presentation").then(({mount})=>mount(presentation));
} else {
  if (window.PrismPush && window === window.top) {
    window.AndroidPush = connectPush(window.PrismPush, (sync) => {
      window.dispatchEvent(new Event("prismrover-push-state"));
      if (sync) window.dispatchEvent(new Event("prismrover-push-sync"));
    });
    window.AndroidPush.refreshState();
  }
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <RootErrorBoundary>
        <AppearanceRoot><App /></AppearanceRoot>
      </RootErrorBoundary>
    </StrictMode>,
  );
}
