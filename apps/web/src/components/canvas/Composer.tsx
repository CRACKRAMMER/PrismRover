import { useEffect, useState, type KeyboardEvent } from "react";
import { AtSign, FileCode2, Send, Slash, Sparkles, Square, X } from "lucide-react";
import type { ContextAttachment, Thread } from "@prism-rover/protocol";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

const SLASH_COMMANDS = [
  { cmd: "/test", descZh: "运行完整测试套件 go test ./...", descEn: "Run full test suite go test ./...", fill: "运行 go test ./... 验证当前改动" },
  { cmd: "/review", descZh: "审阅当前 Worktree Diff", descEn: "Review current worktree diff", fill: "请审阅当前 Worktree 的所有变更并指出潜在竞态或边界问题" },
  { cmd: "/plan", descZh: "切换到 Plan 只读规划模式", descEn: "Switch to read-only Plan mode", action: "plan" as const },
  { cmd: "/handoff", descZh: "打开跨 Agent Handoff 面板", descEn: "Open cross-agent Handoff modal", action: "handoff" as const },
  { cmd: "/raw", descZh: "切换到 Raw CLI 终端视图", descEn: "Switch to Raw CLI PTY view", action: "raw" as const },
];

const MCP_REFS: ContextAttachment[] = [
  { type: "mcp", label: "github.get_ci_logs" },
  { type: "mcp", label: "docs.ssh_config" },
  { type: "terminal", label: "Worktree Shell (last 40 lines)" },
];

export function Composer({ thread }: { thread: Thread }) {
  const t = useT();
  const locale = useWorkbenchStore((s) => s.locale);
  const transport = useWorkbenchStore((s) => s.transport);
  const sendPrompt = useWorkbenchStore((s) => s.sendPrompt);
  const cancelTurn = useWorkbenchStore((s) => s.cancelTurn);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const setThreadViewMode = useWorkbenchStore((s) => s.setThreadViewMode);

  const [text, setText] = useState("");
  const [mode, setMode] = useState<"plan" | "execute">("execute");
  const [attachments, setAttachments] = useState<ContextAttachment[]>([]);
  const [menu, setMenu] = useState<"slash" | "at" | null>(null);
  const [files, setFiles] = useState<string[]>([]);

  useEffect(() => {
    let active = true;
    const loadFiles = async () => {
      try {
        const root = await transport.call("fs.listTree", { worktreeId: thread.worktreeId });
        const acc: string[] = [];
        for (const e of root.entries) {
          if (e.isDir) {
            const sub = await transport.call("fs.listTree", { worktreeId: thread.worktreeId, path: e.path });
            for (const s of sub.entries) {
              if (s.isDir) {
                const sub2 = await transport.call("fs.listTree", { worktreeId: thread.worktreeId, path: s.path });
                for (const leaf of sub2.entries) if (!leaf.isDir) acc.push(leaf.path);
              } else {
                acc.push(s.path);
              }
            }
          } else {
            acc.push(e.path);
          }
        }
        if (active) setFiles(acc);
      } catch {
        /* ignore */
      }
    };
    void loadFiles();
    return () => {
      active = false;
    };
  }, [transport, thread.worktreeId]);

  const handleChange = (val: string) => {
    setText(val);
    if (val === "/" || (val.startsWith("/") && !val.includes(" "))) setMenu("slash");
    else if (val.endsWith("@")) setMenu("at");
    else if (menu === "slash" && !val.startsWith("/")) setMenu(null);
  };

  const applySlash = (item: (typeof SLASH_COMMANDS)[number]) => {
    setMenu(null);
    if (item.action === "plan") {
      setMode("plan");
      setText("");
      return;
    }
    if (item.action === "handoff") {
      setText("");
      setModal("handoffOpen", true);
      return;
    }
    if (item.action === "raw") {
      setText("");
      void setThreadViewMode(thread.id, "raw_cli");
      return;
    }
    if (item.fill) setText(item.fill);
  };

  const addAttachment = (att: ContextAttachment) => {
    setAttachments((prev) => (prev.some((x) => x.label === att.label && x.type === att.type) ? prev : [...prev, att]));
    setText((prev) => (prev.endsWith("@") ? prev.slice(0, -1) : prev));
    setMenu(null);
  };

  const submit = async () => {
    if (!text.trim() || thread.status === "blocked") return;
    const msg = text;
    const atts = attachments;
    setText("");
    setAttachments([]);
    setMenu(null);
    await sendPrompt(msg, mode, atts);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape" && menu) {
      e.preventDefault();
      setMenu(null);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  };

  const isWorking = thread.status === "working";
  const isBlocked = thread.status === "blocked";

  return (
    <div className="relative border-t border-[#27272A] bg-[#111114] px-3.5 py-2.5 sm:px-5">
      <div className="mx-auto max-w-3xl">
        {/* Slash / @ Picker Popover */}
        {menu && (
          <div className="mb-2 max-h-56 overflow-y-auto rounded border border-[#3F3F46] bg-[#18181B] p-1.5 shadow-xl">
            <div className="mb-1 flex items-center justify-between px-2 py-0.5 text-[10.5px] font-medium uppercase tracking-wider text-zinc-400">
              <span>{menu === "slash" ? t("composer.slashTitle") : t("composer.refTitle")}</span>
              <button type="button" onClick={() => setMenu(null)} className="text-zinc-500 hover:text-zinc-200">
                <X className="h-3 w-3" />
              </button>
            </div>

            {menu === "slash" ? (
              <div className="space-y-0.5">
                {SLASH_COMMANDS.filter((c) => !text.startsWith("/") || c.cmd.startsWith(text.trim())).map((c) => (
                  <button
                    key={c.cmd}
                    type="button"
                    onClick={() => applySlash(c)}
                    className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-[12px] hover:bg-[#27272A]"
                  >
                    <span className="font-mono-num font-semibold text-sky-300">{c.cmd}</span>
                    <span className="truncate text-[11px] text-zinc-400">{locale === "zh" ? c.descZh : c.descEn}</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="space-y-0.5">
                {MCP_REFS.map((ref) => (
                  <button
                    key={ref.label}
                    type="button"
                    onClick={() => addAttachment(ref)}
                    className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-[11.5px] hover:bg-[#27272A]"
                  >
                    <Sparkles className="h-3 w-3 text-violet-400" />
                    <span className="font-mono-num text-violet-300">@{ref.type}</span>
                    <span className="font-mono-num truncate text-zinc-200">{ref.label}</span>
                  </button>
                ))}
                {files.map((fp) => (
                  <button
                    key={fp}
                    type="button"
                    onClick={() => addAttachment({ type: "file", label: fp.split("/").pop() ?? fp, path: fp })}
                    className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-[11.5px] hover:bg-[#27272A]"
                  >
                    <FileCode2 className="h-3 w-3 text-sky-400" />
                    <span className="font-mono-num truncate text-zinc-200">{fp}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Selected Attachments */}
        {attachments.length > 0 && (
          <div className="mb-1.5 flex flex-wrap gap-1.5">
            {attachments.map((att, idx) => (
              <span
                key={`${att.type}-${att.label}-${idx}`}
                className="font-mono-num inline-flex items-center gap-1 rounded border border-[#27272A] bg-[#18181B] px-2 py-0.5 text-[11px] text-sky-300"
              >
                <span>@{att.type}</span>
                <span className="text-zinc-200">{att.label}</span>
                <button
                  type="button"
                  onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                  className="ml-0.5 text-zinc-500 hover:text-zinc-100"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Input box */}
        <div className="rounded border border-[#27272A] bg-[#09090B] focus-within:border-[#3F3F46]">
          <textarea
            rows={2}
            value={text}
            disabled={isBlocked}
            onChange={(e) => handleChange(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={isBlocked ? t("composer.blockedPlaceholder") : t("composer.placeholder")}
            className="w-full resize-none bg-transparent px-3 pt-2.5 pb-1 text-[13px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
          />

          <div className="flex items-center justify-between gap-2 border-t border-[#27272A]/60 px-2 py-1.5">
            <div className="flex items-center gap-1">
              <button
                type="button"
                title={t("composer.slash")}
                onClick={() => setMenu((m) => (m === "slash" ? null : "slash"))}
                className="flex h-6 w-6 items-center justify-center rounded text-zinc-400 hover:bg-[#18181B] hover:text-zinc-100"
              >
                <Slash className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                title={t("composer.attach")}
                onClick={() => setMenu((m) => (m === "at" ? null : "at"))}
                className="flex h-6 w-6 items-center justify-center rounded text-zinc-400 hover:bg-[#18181B] hover:text-zinc-100"
              >
                <AtSign className="h-3.5 w-3.5" />
              </button>

              {/* Plan / Execute toggle */}
              <div className="ml-1 flex items-center rounded border border-[#27272A] bg-[#111114] p-0.5 text-[10.5px]">
                {(["plan", "execute"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setMode(m)}
                    className={`rounded-sm px-2 py-0.5 font-medium transition-colors ${
                      mode === m
                        ? m === "plan"
                          ? "bg-violet-500/20 text-violet-300"
                          : "bg-[#18181B] text-zinc-100"
                        : "text-zinc-500 hover:text-zinc-300"
                    }`}
                  >
                    {m === "plan" ? t("composer.mode.plan") : t("composer.mode.execute")}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              {isWorking ? (
                <button
                  type="button"
                  onClick={() => void cancelTurn()}
                  className="prism-focus inline-flex items-center gap-1.5 rounded border border-[#F43F5E]/50 bg-[#F43F5E]/15 px-3 py-1 text-[11.5px] font-semibold text-[#F43F5E] hover:bg-[#F43F5E]/25"
                >
                  <Square className="h-3 w-3 fill-current" />
                  <span>{t("composer.stop")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!text.trim() || isBlocked}
                  onClick={() => void submit()}
                  className="prism-focus inline-flex items-center gap-1.5 rounded bg-zinc-100 px-3 py-1 text-[11.5px] font-semibold text-[#09090B] hover:bg-white disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Send className="h-3 w-3" />
                  <span>{t("composer.send")}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
