import { useState, type FormEvent } from "react";
import { ArrowRightLeft } from "lucide-react";
import type { AgentProvider } from "@prism-rover/protocol";
import { Modal } from "@/components/ui/Modal";
import { ProviderBadge } from "@/components/ui/Badges";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

const TARGETS: Array<{ provider: AgentProvider; label: string; defaultModel: string }> = [
  { provider: "claude", label: "Claude Code", defaultModel: "claude-sonnet-4.5" },
  { provider: "codex", label: "Codex", defaultModel: "gpt-5-codex" },
  { provider: "opencode", label: "OpenCode", defaultModel: "opencode/qwen3-coder" },
  { provider: "cursor", label: "Cursor Agent", defaultModel: "cursor-agent" },
  { provider: "gemini", label: "Gemini CLI", defaultModel: "gemini-2.5-pro" },
  { provider: "acp", label: "ACP Agent", defaultModel: "acp-agent" },
];

export function HandoffModal() {
  const t = useT();
  const open = useWorkbenchStore((s) => s.handoffOpen);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const threads = useWorkbenchStore((s) => s.threads);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const handoffThread = useWorkbenchStore((s) => s.handoffThread);

  const thread = threads.find((x) => x.id === activeThreadId);
  const [provider, setProvider] = useState<AgentProvider>("codex");
  const [model, setModel] = useState("gpt-5-codex");
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState(false);

  if (!thread) return null;

  const choose = (p: AgentProvider, defaultModel: string) => {
    setProvider(p);
    setModel(defaultModel);
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await handoffThread(thread.id, provider, model.trim() || undefined, instructions.trim() || undefined);
      setInstructions("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => setModal("handoffOpen", false)}
      title={t("thread.handoffTitle")}
      subtitle={t("thread.handoffDesc")}
    >
      <form onSubmit={(e) => void onSubmit(e)} className="space-y-3">
        <div className="flex items-center gap-2 rounded border border-[#27272A] bg-[#09090B] px-3 py-2 text-[11.5px]">
          <ProviderBadge provider={thread.provider} full />
          <ArrowRightLeft className="h-3.5 w-3.5 text-zinc-500" />
          <ProviderBadge provider={provider} full />
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          {TARGETS.map((item) => (
            <button
              key={item.provider}
              type="button"
              onClick={() => choose(item.provider, item.defaultModel)}
              className={`rounded border px-2.5 py-2 text-left transition-colors ${
                provider === item.provider
                  ? "border-[#38BDF8] bg-[#18181B] text-zinc-100"
                  : "border-[#27272A] bg-[#09090B] text-zinc-400 hover:border-[#3F3F46] hover:text-zinc-200"
              }`}
            >
              <div className="text-[12px] font-medium">{item.label}</div>
              <div className="font-mono-num text-[10.5px] text-zinc-500">{item.defaultModel}</div>
            </button>
          ))}
        </div>

        <div>
          <label className="mb-1 block text-[11px] text-zinc-400">Model</label>
          <input
            type="text"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            className="font-mono-num prism-focus w-full rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 text-[12px] text-zinc-100"
          />
        </div>

        <div>
          <label className="mb-1 block text-[11px] text-zinc-400">Handoff Notes (optional)</label>
          <textarea
            rows={2}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder="继续审阅 Diff 并补齐边界测试…"
            className="prism-focus w-full resize-none rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 text-[12px] text-zinc-100 placeholder:text-zinc-500"
          />
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={() => setModal("handoffOpen", false)}
            className="rounded border border-[#27272A] bg-[#18181B] px-3 py-1.5 text-[12px] text-zinc-300"
          >
            {t("modal.cancel")}
          </button>
          <button
            type="submit"
            disabled={busy}
            className="prism-focus rounded bg-zinc-100 px-3.5 py-1.5 text-[12px] font-semibold text-[#09090B] hover:bg-white disabled:opacity-50"
          >
            {t("thread.handoff")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
