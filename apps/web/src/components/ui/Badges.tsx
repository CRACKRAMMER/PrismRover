import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import type { AgentProvider, TargetStatus, ThreadStatus, ToolSource } from "@prism-rover/protocol";

export function ThreadStatusDot({ status, size = "sm" }: { status: ThreadStatus; size?: "xs" | "sm" }) {
  const dim = size === "xs" ? "h-1.5 w-1.5" : "h-2 w-2";
  if (status === "working") return <span className={`inline-block shrink-0 rounded-full dot-working ${dim}`} title="Working" />;
  if (status === "blocked") return <span className={`inline-block shrink-0 rounded-full bg-[var(--accent-amber)] ${dim}`} title="Blocked / Pending" />;
  if (status === "error" || status === "quota_exhausted") return <span className={`inline-block shrink-0 rounded-full bg-[var(--accent-rose)] ${dim}`} title="Error" />;
  return <span className={`inline-block shrink-0 rounded-full bg-[var(--accent-emerald)]/80 ${dim}`} title="Idle" />;
}

export function NodeStatusDot({ status }: { status: TargetStatus }) {
  if (status === "online") return <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-[var(--accent-emerald)]" title="Online" />;
  if (status === "connecting") return <span className="inline-block h-2 w-2 shrink-0 rounded-full dot-working" title="Connecting" />;
  if (status === "error") return <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-[var(--accent-rose)]" title="Error" />;
  return <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-[var(--text-muted)]" title="Offline" />;
}

const PROVIDER_META: Record<AgentProvider, { short: string; label: string; cls: string }> = {
  claude_code: { short: "CLAUDE", label: "Claude Code", cls: "border-[var(--accent-amber)]/30 bg-[var(--accent-amber)]/10 text-[var(--accent-amber)]" },
  codex: { short: "CODEX", label: "Codex", cls: "border-[var(--accent-emerald)]/30 bg-[var(--accent-emerald)]/10 text-[var(--accent-emerald)]" },
  api: { short: "API", label: "Native API", cls: "border-[var(--accent-violet)]/30 bg-[var(--accent-violet)]/10 text-[var(--accent-violet)]" },
};

export function ProviderBadge({ provider, full = false }: { provider: AgentProvider; full?: boolean }) {
  const label = useWorkbenchStore(s=>s.agents.find(a=>a.id===provider)?.label);
  const m = Object.hasOwn(PROVIDER_META,provider) ? PROVIDER_META[provider] : {
    short: label ?? provider, label: label ?? provider,
    cls: "max-w-40 truncate border-[var(--accent-sky)]/30 bg-[var(--accent-sky)]/10 text-[var(--accent-sky)]",
  };
  return (
    <span className={`inline-flex items-center rounded-md border px-1.5 py-px font-mono-num text-[9.5px] font-semibold tracking-wide ${m.cls}`}>
      {full ? m.label : m.short}
    </span>
  );
}

export function ToolSourceBadge({ source }: { source: ToolSource }) {
  const map: Record<ToolSource, { label: string; cls: string }> = {
    acp: { label: "ACP", cls: "border-[var(--accent-violet)]/30 bg-[var(--accent-violet)]/10 text-[var(--accent-violet)]" },
    mcp: { label: "MCP", cls: "border-[var(--accent-sky)]/30 bg-[var(--accent-sky)]/10 text-[var(--accent-sky)]" },
    native: { label: "Native", cls: "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]" },
  };
  const m = map[source] ?? map.native;
  return (
    <span className={`inline-flex items-center rounded-md border px-1.5 py-px font-mono-num text-[9.5px] font-medium ${m.cls}`}>
      {m.label}
    </span>
  );
}
