import { Component, StrictMode, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "@/index.css";
import { EmberMcpApp } from "./app";

class McpAppErrorBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state: { error: string | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : "Something went wrong." };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("Ember MCP App render error:", error, info.componentStack);
  }

  override render() {
    if (this.state.error) {
      return (
        <div className="flex h-dvh items-center justify-center bg-background p-6 text-center text-foreground">
          <div className="max-w-sm rounded-xl border border-border bg-surface p-5">
            <h1 className="text-sm font-semibold">Ember ran into a problem</h1>
            <p className="mt-1 text-xs text-muted-foreground">{this.state.error}</p>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <McpAppErrorBoundary>
      <EmberMcpApp />
    </McpAppErrorBoundary>
  </StrictMode>,
);
