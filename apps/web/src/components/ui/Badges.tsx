import type { AgentProvider, TargetStatus, ThreadStatus, ToolSource } from "@prism-rover/protocol";

export function ThreadStatusDot({ status, size = "sm" }: { status: ThreadStatus; size?: "xs" | "sm" }) {
  const dim = size === "xs" ? "h-1.5 w-1.5" : "h-2 w-2";
  if (status === "working") return <span className={`inline-block shrink-0 rounded-full dot-working ${dim}`} title="Working" />;
  if (status === "blocked") return <span className={`inline-block shrink-0 rounded-full bg-[#F59E0B] ${dim}`} title="Blocked / Pending" />;
  if (status === "error") return <span className={`inline-block shrink-0 rounded-full bg-[#F43F5E] ${dim}`} title="Error" />;
  return <span className={`inline-block shrink-0 rounded-full bg-[#10B981]/80 ${dim}`} title="Idle" />;
}

export function NodeStatusDot({ status }: { status: TargetStatus }) {
  if (status === "online") return <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-[#10B981]" title="Online" />;
  if (status === "connecting") return <span className="inline-block h-2 w-2 shrink-0 rounded-full dot-working" title="Connecting" />;
  if (status === "error") return <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-[#F43F5E]" title="Error" />;
  return <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-zinc-600" title="Offline" />;
}

const PROVIDER_META: Record<AgentProvider, { short: string; label: string; cls: string }> = {
  claude: { short: "CLAUDE", label: "Claude Code", cls: "border-amber-500/30 bg-amber-500/10 text-amber-300" },
  codex: { short: "CODEX", label: "Codex", cls: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" },
  api: { short: "API", label: "Direct API", cls: "border-indigo-500/30 bg-indigo-500/10 text-indigo-300" },
  opencode: { short: "OPENCODE", label: "OpenCode", cls: "border-sky-500/30 bg-sky-500/10 text-sky-300" },
  cursor: { short: "CURSOR", label: "Cursor", cls: "border-violet-500/30 bg-violet-500/10 text-violet-300" },
  gemini: { short: "GEMINI", label: "Gemini CLI", cls: "border-cyan-500/30 bg-cyan-500/10 text-cyan-300" },
  acp: { short: "ACP", label: "ACP", cls: "border-zinc-500/30 bg-zinc-500/10 text-zinc-300" },
};

export function ProviderBadge({ provider, full = false }: { provider: AgentProvider; full?: boolean }) {
  const m = PROVIDER_META[provider] ?? PROVIDER_META.acp;
  return (
    <span className={`inline-flex items-center rounded border px-1.5 py-px font-mono-num text-[10px] font-medium tracking-wide ${m.cls}`}>
      {full ? m.label : m.short}
    </span>
  );
}

export function ToolSourceBadge({ source }: { source: ToolSource }) {
  const map: Record<ToolSource, { label: string; cls: string }> = {
    acp: { label: "ACP", cls: "border-violet-500/30 bg-violet-500/10 text-violet-300" },
    mcp: { label: "MCP", cls: "border-sky-500/30 bg-sky-500/10 text-sky-300" },
    native: { label: "Native", cls: "border-zinc-700 bg-zinc-800/80 text-zinc-300" },
  };
  const m = map[source];
  return (
    <span className={`inline-flex items-center rounded border px-1 py-px font-mono-num text-[9.5px] font-medium ${m.cls}`}>
      {m.label}
    </span>
  );
}
