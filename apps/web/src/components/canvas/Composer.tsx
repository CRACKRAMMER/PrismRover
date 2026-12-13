import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowUp,
  AtSign,
  ChevronDown,
  Command,
  FileCode2,
  RefreshCw,
  Shield,
  Slash,
  Sparkles,
  Square,
  Terminal,
  X,
} from "lucide-react";
import type {
  AgentCommandItem,
  ContextAttachment,
  PermissionPolicy,
  Thread,
} from "@prism-rover/protocol";
import { ProviderBadge } from "@/components/ui/Badges";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

interface WorkbenchCmd {
  id: string;
  name: string;
  descZh: string;
  descEn: string;
}

const WORKBENCH_COMMANDS: WorkbenchCmd[] = [
  { id: "grill-me", name: "grill-me", descZh: "发起底部弹出式 Grill-Me 架构访谈", descEn: "Start interactive Grill-Me bottom-sheet interview" },
  { id: "handoff", name: "handoff", descZh: "跨 Agent / 模型无损交接当前 Worktree", descEn: "Hand off this worktree to another Agent or model" },
  { id: "raw", name: "raw", descZh: "切换到 Raw CLI 原生 PTY 终端视图", descEn: "Switch to Raw CLI PTY terminal view" },
  { id: "chat", name: "chat", descZh: "切换回结构化 Chat 视图", descEn: "Switch back to structured Chat view" },
  { id: "diff", name: "diff", descZh: "展开或收起右侧 Diff 审阅抽屉", descEn: "Toggle right Diff review drawer" },
  { id: "files", name: "files", descZh: "打开右侧工作区文件浏览器", descEn: "Open workspace file browser drawer" },
  { id: "terminal", name: "terminal", descZh: "打开右侧持久化 PTY 终端", descEn: "Open persistent PTY terminal drawer" },
  { id: "ports", name: "ports", descZh: "打开端口转发与预览面板", descEn: "Open forwarded ports preview drawer" },
  { id: "worktree", name: "worktree", descZh: "新建并行 Git Worktree", descEn: "Create a new parallel Git worktree" },
  { id: "theme", name: "theme", descZh: "切换浅色 / 深色 / 跟随系统主题", descEn: "Cycle Light / Dark / System theme" },
  { id: "remote", name: "remote", descZh: "开启或关闭远程控制 (proverd)", descEn: "Toggle Remote Control (proverd)" },
  { id: "settings", name: "settings", descZh: "打开左下角设置与控制面", descEn: "Open Settings & Appearance modal" },
];

type MenuKind = "agent" | "workbench" | "at" | null;

export function Composer({ thread }: { thread: Thread }) {
  const t = useT();
  const locale = useWorkbenchStore((s) => s.locale);
  const workbenchPrefix = useWorkbenchStore((s) => s.workbenchPrefix);
  const agentCommands = useWorkbenchStore((s) => s.agentCommands);
  const refreshAgentCommands = useWorkbenchStore((s) => s.refreshAgentCommands);
  const searchWorktreeFiles = useWorkbenchStore((s) => s.searchWorktreeFiles);
  const sendPrompt = useWorkbenchStore((s) => s.sendPrompt);
  const startGrillMe = useWorkbenchStore((s) => s.startGrillMe);
  const cancelTurn = useWorkbenchStore((s) => s.cancelTurn);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const setThreadViewMode = useWorkbenchStore((s) => s.setThreadViewMode);
  const setThreadPolicy = useWorkbenchStore((s) => s.setThreadPolicy);
  const toggleInspectorTab = useWorkbenchStore((s) => s.toggleInspectorTab);
  const themePreference = useWorkbenchStore((s) => s.themePreference);
  const setThemePreference = useWorkbenchStore((s) => s.setThemePreference);
  const remoteControlEnabled = useWorkbenchStore((s) => s.remoteControlEnabled);
  const toggleRemoteControl = useWorkbenchStore((s) => s.toggleRemoteControl);
  const policyRestartBanner = useWorkbenchStore((s) => s.policyRestartBanner);
  const restartThreadRuntime = useWorkbenchStore((s) => s.restartThreadRuntime);
  const dismissPolicyRestart = useWorkbenchStore((s) => s.dismissPolicyRestart);
  const permissions = useWorkbenchStore((s) => s.permissions);

  const [text, setText] = useState("");
  const [mode, setMode] = useState<"plan" | "execute">("execute");
  const [attachments, setAttachments] = useState<ContextAttachment[]>([]);
  const [menu, setMenu] = useState<MenuKind>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [atQuery, setAtQuery] = useState("");
  const [indexedFiles, setIndexedFiles] = useState<Array<{ path: string; size?: number }>>([]);
  const [policyMenuOpen, setPolicyMenuOpen] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    void refreshAgentCommands();
  }, [thread.id, thread.provider, thread.worktreeId, refreshAgentCommands]);

  // Debounced recursive @ file search against proverd fs.searchFiles
  useEffect(() => {
    if (menu !== "at") return;
    let alive = true;
    const timer = setTimeout(() => {
      void searchWorktreeFiles(atQuery).then((files) => {
        if (alive) setIndexedFiles(files);
      });
    }, 90);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [menu, atQuery, searchWorktreeFiles, thread.worktreeId]);

  const filteredAgentCommands = useMemo(() => {
    if (menu !== "agent") return [];
    const q = text.startsWith("/") ? text.slice(1).trim().toLowerCase() : "";
    return agentCommands.filter(
      (c) =>
        !q ||
        c.name.toLowerCase().includes(q) ||
        c.description.toLowerCase().includes(q) ||
        c.category.toLowerCase().includes(q),
    );
  }, [menu, text, agentCommands]);

  const filteredWorkbenchCommands = useMemo(() => {
    if (menu !== "workbench") return [];
    const q = text.startsWith(workbenchPrefix) ? text.slice(1).trim().toLowerCase() : "";
    return WORKBENCH_COMMANDS.filter(
      (c) =>
        !q ||
        c.name.toLowerCase().includes(q) ||
        c.descZh.toLowerCase().includes(q) ||
        c.descEn.toLowerCase().includes(q),
    );
  }, [menu, text, workbenchPrefix]);

  const atContextRefs: ContextAttachment[] = useMemo(
    () => [
      { type: "terminal", label: locale === "zh" ? "当前终端最近输出" : "Active Terminal Tail" },
      { type: "diff_comment", label: locale === "zh" ? "当前 Worktree Diff" : "Current Worktree Diff" },
    ],
    [locale],
  );

  const totalMenuCount =
    menu === "agent"
      ? filteredAgentCommands.length
      : menu === "workbench"
        ? filteredWorkbenchCommands.length
        : menu === "at"
          ? atContextRefs.length + indexedFiles.length
          : 0;

  useEffect(() => {
    setActiveIndex(0);
  }, [menu, text, atQuery]);

  const handleChange = (val: string) => {
    setText(val);
    if (val.startsWith("/") && !val.includes(" ")) {
      setMenu("agent");
      return;
    }
    if (val.startsWith(workbenchPrefix) && !val.includes(" ")) {
      setMenu("workbench");
      return;
    }
    const atMatch = val.match(/(?:^|\s)@([^\s]*)$/);
    if (atMatch) {
      setAtQuery(atMatch[1] ?? "");
      setMenu("at");
      return;
    }
    setMenu(null);
  };

  const runWorkbenchCommand = async (cmdId: string, argText?: string) => {
    setMenu(null);
    setText("");
    switch (cmdId) {
      case "grill-me":
        await startGrillMe(argText);
        break;
      case "handoff":
        setModal("handoffOpen", true);
        break;
      case "raw":
        await setThreadViewMode(thread.id, "raw_cli");
        break;
      case "chat":
        await setThreadViewMode(thread.id, "chat");
        break;
      case "diff":
        toggleInspectorTab("diff");
        break;
      case "files":
        toggleInspectorTab("files");
        break;
      case "terminal":
        toggleInspectorTab("pty");
        break;
      case "ports":
        toggleInspectorTab("ports");
        break;
      case "worktree":
        setModal("newWorktreeOpen", true);
        break;
      case "theme": {
        const order = ["system", "light", "dark"] as const;
        setThemePreference(order[(order.indexOf(themePreference) + 1) % order.length]);
        break;
      }
      case "remote":
        await toggleRemoteControl(!remoteControlEnabled);
        break;
      case "settings":
        openSettings("general");
        break;
    }
  };

  const applyAgentCommand = (item: AgentCommandItem) => {
    setMenu(null);
    setText(`${item.name} `);
    textareaRef.current?.focus();
  };

  const addAttachment = (att: ContextAttachment) => {
    setAttachments((prev) => (prev.some((x) => x.label === att.label && x.type === att.type) ? prev : [...prev, att]));
    setText((prev) => prev.replace(/(?:^|\s)@[^\s]*$/, (m) => (m.startsWith(" ") ? " " : "")));
    setMenu(null);
    textareaRef.current?.focus();
  };

  const selectMenuItem = (index: number) => {
    if (menu === "agent") {
      const item = filteredAgentCommands[index];
      if (item) applyAgentCommand(item);
    } else if (menu === "workbench") {
      const item = filteredWorkbenchCommands[index];
      if (item) void runWorkbenchCommand(item.id);
    } else if (menu === "at") {
      if (index < atContextRefs.length) {
        addAttachment(atContextRefs[index]);
      } else {
        const fp = indexedFiles[index - atContextRefs.length];
        if (fp) {
          addAttachment({ type: "file", label: fp.path.split("/").pop() ?? fp.path, path: fp.path });
        }
      }
    }
  };

  const submit = async () => {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (trimmed.startsWith(workbenchPrefix)) {
      const rest = trimmed.slice(1).trim();
      const [cmdWord, ...argParts] = rest.split(/\s+/);
      const match = WORKBENCH_COMMANDS.find((c) => c.name === cmdWord?.toLowerCase());
      if (match) {
        await runWorkbenchCommand(match.id, argParts.join(" "));
        return;
      }
    }
    const atts = attachments;
    setText("");
    setAttachments([]);
    setMenu(null);
    await sendPrompt(trimmed, mode, atts);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (menu && totalMenuCount > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((i) => (i + 1) % totalMenuCount);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((i) => (i - 1 + totalMenuCount) % totalMenuCount);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        selectMenuItem(activeIndex);
        return;
      }
    }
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
  const hasThreadPending = permissions.some((p) => p.status === "pending" && p.threadId === thread.id);
  const showRestartBanner = policyRestartBanner?.threadId === thread.id;

  const accessModes: Array<{ id: PermissionPolicy; label: string; hint: string; dot: string }> = [
    { id: "request_review", label: t("thread.policy.request_review"), hint: t("thread.policy.request_reviewHint"), dot: "bg-[var(--accent-amber)]" },
    { id: "auto", label: t("thread.policy.auto"), hint: t("thread.policy.autoHint"), dot: "bg-[var(--accent-sky)]" },
    { id: "turbo", label: t("thread.policy.turbo"), hint: t("thread.policy.turboHint"), dot: "bg-[var(--accent-emerald)]" },
  ];
  const currentPolicyMeta = accessModes.find((m) => m.id === thread.policy) ?? accessModes[1];

  return (
    <div className="relative px-3.5 pb-3 pt-1 sm:px-6">
      <div className="mx-auto max-w-3xl">
        {/* Codex Restart & Resume Notice (only shown when switching CLI flags requires restart) */}
        {showRestartBanner && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/10 px-3 py-2 text-[12px]">
            <span className="text-[var(--text-primary)]">{policyRestartBanner.reason}</span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void restartThreadRuntime(thread.id)}
                className="prism-focus inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--btn-primary-fg)]"
              >
                <RefreshCw className="h-3 w-3" />
                <span>{t("thread.policy.restartNow")}</span>
              </button>
              <button
                type="button"
                onClick={dismissPolicyRestart}
                className="rounded-lg px-2 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                {t("thread.policy.dismissRestart")}
              </button>
            </div>
          </div>
        )}

        {/* Dual Command & @ File Index Popover */}
        {menu && (
          <div
            role="listbox"
            className="prism-bottom-sheet mb-2 max-h-64 overflow-y-auto rounded-2xl p-1.5"
          >
            <div className="mb-1 flex items-center justify-between px-2.5 py-1 text-[11px] font-medium text-[var(--text-muted)]">
              <span>
                {menu === "agent"
                  ? t("composer.agentTitle")
                  : menu === "workbench"
                    ? `${t("composer.workbenchTitle")} (${workbenchPrefix})`
                    : t("composer.filesTitle")}
              </span>
              <button type="button" onClick={() => setMenu(null)} className="text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {totalMenuCount === 0 ? (
              <div className="px-3 py-4 text-center text-[12px] text-[var(--text-muted)]">{t("composer.noMatches")}</div>
            ) : menu === "agent" ? (
              <div className="space-y-0.5">
                {filteredAgentCommands.map((c, idx) => (
                  <button
                    key={`${c.category}-${c.name}`}
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => applyAgentCommand(c)}
                    className={`flex w-full items-center justify-between gap-3 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors ${
                      idx === activeIndex ? "bg-[var(--bg-hover)] text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="font-mono-num font-semibold text-[var(--text-primary)]">{c.name}</span>
                      <span
                        className={`rounded-full px-1.5 py-px text-[9.5px] font-semibold uppercase ${
                          c.category === "skill"
                            ? "bg-[var(--accent-violet)]/15 text-[var(--accent-violet)]"
                            : c.category === "mcp"
                              ? "bg-[var(--accent-emerald)]/15 text-[var(--accent-emerald)]"
                              : c.category === "command"
                                ? "bg-[var(--accent-sky)]/15 text-[var(--accent-sky)]"
                                : "bg-[var(--bg-elevated)] text-[var(--text-muted)]"
                        }`}
                      >
                        {c.category}
                      </span>
                    </div>
                    <span className="truncate text-[11.5px] text-[var(--text-muted)]">{c.description}</span>
                  </button>
                ))}
              </div>
            ) : menu === "workbench" ? (
              <div className="space-y-0.5">
                {filteredWorkbenchCommands.map((c, idx) => (
                  <button
                    key={c.id}
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => void runWorkbenchCommand(c.id)}
                    className={`flex w-full items-center justify-between gap-3 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors ${
                      idx === activeIndex ? "bg-[var(--bg-hover)] text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <span className="font-mono-num font-semibold text-[var(--accent-sky)]">
                      {workbenchPrefix}
                      {c.name}
                    </span>
                    <span className="truncate text-[11.5px] text-[var(--text-muted)]">
                      {locale === "zh" ? c.descZh : c.descEn}
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="space-y-0.5">
                {atContextRefs.map((ref, idx) => (
                  <button
                    key={ref.label}
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => addAttachment(ref)}
                    className={`flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] ${
                      idx === activeIndex ? "bg-[var(--bg-hover)] text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    {ref.type === "terminal" ? (
                      <Terminal className="h-3.5 w-3.5 text-[var(--accent-violet)]" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5 text-[var(--accent-emerald)]" />
                    )}
                    <span className="font-mono-num truncate text-[var(--text-primary)]">{ref.label}</span>
                  </button>
                ))}
                {indexedFiles.map((f, fIdx) => {
                  const idx = atContextRefs.length + fIdx;
                  return (
                    <button
                      key={f.path}
                      type="button"
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() =>
                        addAttachment({
                          type: "file",
                          label: f.path.split("/").pop() ?? f.path,
                          path: f.path,
                        })
                      }
                      className={`flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] ${
                        idx === activeIndex ? "bg-[var(--bg-hover)] text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent-sky)]" />
                      <span className="font-mono-num truncate text-[var(--text-primary)]">{f.path}</span>
                    </button>
                  );
                })}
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
                className="font-mono-num inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] text-[var(--text-primary)]"
              >
                <span className="text-[var(--accent-sky)]">@</span>
                <span>{att.path ?? att.label}</span>
                <button
                  type="button"
                  onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                  className="ml-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Unified Codex-Style Rounded Composer Card */}
        <div className="rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-xs transition-colors focus-within:border-[var(--accent-sky)]/60">
          <textarea
            ref={textareaRef}
            rows={2}
            value={text}
            disabled={hasThreadPending}
            onChange={(e) => handleChange(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={
              hasThreadPending
                ? t("composer.blockedPlaceholder")
                : locale === "zh"
                  ? `输入消息…  / 调用 Agent 指令与 Skills，${workbenchPrefix} 唤起工作台指令（如 ${workbenchPrefix}grill-me），@ 索引文件`
                  : `Ask anything… / for Agent skills & MCP, ${workbenchPrefix} for workbench (${workbenchPrefix}grill-me), @ to index files`
            }
            className="w-full resize-none bg-transparent px-4 pt-3 pb-1.5 text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
          />

          {/* Compact Bottom Controls: Provider/Model · Access Mode · Triggers · Send/Stop */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5 pt-1">
            <div className="flex flex-wrap items-center gap-1">
              {/* Provider & Model pill (click for Handoff) */}
              <button
                type="button"
                onClick={() => setModal("handoffOpen", true)}
                title={t("thread.handoffTitle")}
                className="prism-focus inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ProviderBadge provider={thread.provider} />
                {thread.model && (
                  <span className="font-mono-num hidden max-w-[130px] truncate sm:inline">{thread.model}</span>
                )}
              </button>

              {/* Access Mode Dropdown: Request Review / Auto / Turbo */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setPolicyMenuOpen((v) => !v)}
                  title={currentPolicyMeta.hint}
                  className="prism-focus inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-2 text-[11.5px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${currentPolicyMeta.dot}`} />
                  <span>{currentPolicyMeta.label}</span>
                  <ChevronDown className="h-3 w-3 text-[var(--text-muted)]" />
                </button>

                {policyMenuOpen && (
                  <div className="absolute bottom-full left-0 z-40 mb-1.5 w-64 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 shadow-xl">
                    <div className="flex items-center gap-1.5 px-2 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                      <Shield className="h-3 w-3" />
                      <span>{locale === "zh" ? "访问模式 (对接底层 Agent)" : "Access Mode"}</span>
                    </div>
                    {accessModes.map((am) => {
                      const active = am.id === thread.policy;
                      return (
                        <button
                          key={am.id}
                          type="button"
                          onClick={() => {
                            setPolicyMenuOpen(false);
                            void setThreadPolicy(thread.id, am.id);
                          }}
                          className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                            active ? "bg-[var(--bg-hover)]" : "hover:bg-[var(--bg-hover)]/70"
                          }`}
                        >
                          <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${am.dot}`} />
                          <div className="min-w-0">
                            <div className="text-[12px] font-medium text-[var(--text-primary)]">{am.label}</div>
                            <div className="text-[11px] text-[var(--text-muted)]">{am.hint}</div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Subtle Trigger Icons: / (Agent) · ! (Workbench) · @ (Files) */}
              <button
                type="button"
                title={t("composer.agentTitle")}
                onClick={() => {
                  setMenu((m) => (m === "agent" ? null : "agent"));
                  textareaRef.current?.focus();
                }}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Slash className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                title={`${t("composer.workbenchTitle")} (${workbenchPrefix})`}
                onClick={() => {
                  setMenu((m) => (m === "workbench" ? null : "workbench"));
                  textareaRef.current?.focus();
                }}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Command className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                title={t("composer.filesTitle")}
                onClick={() => {
                  setAtQuery("");
                  setMenu((m) => (m === "at" ? null : "at"));
                  textareaRef.current?.focus();
                }}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <AtSign className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              {/* Subtle Plan Mode Toggle */}
              <button
                type="button"
                onClick={() => setMode((m) => (m === "plan" ? "execute" : "plan"))}
                className={`rounded-lg px-2 py-1 text-[11px] font-medium transition-colors ${
                  mode === "plan"
                    ? "bg-[var(--accent-violet)]/15 text-[var(--accent-violet)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                Plan
              </button>

              {isWorking ? (
                <button
                  type="button"
                  onClick={() => void cancelTurn()}
                  aria-label={t("composer.stop")}
                  className="prism-focus flex h-8 w-8 items-center justify-center rounded-full bg-[var(--accent-rose)] text-white hover:opacity-90"
                >
                  <Square className="h-3 w-3 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!text.trim() || hasThreadPending}
                  onClick={() => void submit()}
                  aria-label={t("composer.send")}
                  className="prism-focus flex h-8 w-8 items-center justify-center rounded-full bg-[var(--btn-primary-bg)] text-[var(--btn-primary-fg)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-30"
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
