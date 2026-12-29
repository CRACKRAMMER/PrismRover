import { openStarter } from "@/shortcuts/starter";
import { chatLocator } from "@/shortcuts/reference.logic";
import { openNavigator } from "@/shortcuts/navigator";
import { useShortcutHint } from "@/shortcuts/bindings";
import { host, runCommand } from "@/platform/runtime";
import { features, hasGit } from "@/platform/workspaces";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  CornerDownLeft,
  FolderGit2,
  GitBranch,
  Globe,
  HardDrive,
  MessageSquare,
  Search,
  Server,
  Settings,
  Sparkles,
  SquarePen,
  SquareTerminal,
  Wifi,
  X,
} from "lucide-react";
import { VaultSearchModal, openHistoryThread } from "./VaultSearchModal";
import { WorktreeCleanupModal } from "./WorktreeCleanupModal";
import {
  filterAndGroupPaletteItems,
  formatProviderLabel,
  type PaletteEntry,
  type PaletteGroupId,
} from "./commandPalette.logic";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

type PaletteActionEntry = PaletteEntry & {
  icon: typeof Search;
  run: () => void;
};

import { useLocalPlugins, openPlugin } from "../plugins/catalog";
import { suggested } from "../plugins/plugin.logic";
import { useDocuments as usePluginDocuments, scopeOf } from "@/store/documents";

export function CommandPaletteModal() {
  const open = useWorkbenchStore((s) => s.cmdKOpen);
  const node = useWorkbenchStore(s => s.activeNodeId);
  const [history, setHistory] = useState<{node: string|null; query:string}|null>(null);
  const vaultOpen = history && history.node === node;
  useEffect(() => {setHistory(null);}, [node]);
  const [cleanupOpen, setCleanupOpen] = useState(false);

  if (!open && !vaultOpen && !cleanupOpen) return null;

  return (
    <>
      {open && (
        <CommandPaletteBody
          onOpenVault={(query="") => setHistory({node,query})}
          onOpenCleanup={() => setCleanupOpen(true)}
        />
      )}
      {vaultOpen && (
        <VaultSearchModal
          initial={history.query}
          onClose={() => setHistory(null)}
        />
      )}
      {cleanupOpen && (
        <WorktreeCleanupModal
          open={cleanupOpen}
          onClose={() => setCleanupOpen(false)}
        />
      )}
    </>
  );
}

function CommandPaletteBody({
  onOpenVault,
  onOpenCleanup,
}: {
  onOpenVault: (query?: string) => void;
  onOpenCleanup: () => void;
}) {
  const t = useT();
  const setModal = useWorkbenchStore((s) => s.setModal);
  const scratchKey=useShortcutHint("chat.unassigned");
  const fileKey=useShortcutHint("file.open");
  const textKey=useShortcutHint("project.search");
  const workspaceKey=useShortcutHint("workspace");
  const branchKey=useShortcutHint("branch");
  const localHistory=useWorkbenchStore(s=>s.canManageAgents && s.access==="control");
  const roverOpen=useWorkbenchStore(s=>s.roverOpen);
  const terminalKey = useShortcutHint("terminal");
  const settingsKey = useShortcutHint("settings");
  const commandsKey = useShortcutHint("commands");
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const nodes = useWorkbenchStore((s) => s.nodes);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const threads = useWorkbenchStore((s) => s.threads);
  const agents = useWorkbenchStore((s) => s.agents);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const workbenchPrefix = useWorkbenchStore((s) => s.workbenchPrefix);
  const selectNode = useWorkbenchStore((s) => s.selectNode);
  const selectWorktree = useWorkbenchStore((s) => s.selectWorktree);
  const setWorkspaceView = useWorkbenchStore((s) => s.setWorkspaceView);
  const createPty = useWorkbenchStore((s) => s.createPty);

  const readOnly = useWorkbenchStore((s) => s.access === "view");
  const zh = useWorkbenchStore((s) => s.locale === "zh");

  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pressedOutsideRef = useRef(false);

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const closePalette = useCallback(
    () => setModal("cmdKOpen", false),
    [setModal],
  );

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (!el.open) {
      el.showModal();
    }
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      cancelAnimationFrame(raf);
      if (el.open) el.close();
    };
  }, []);

  const {catalog}=useLocalPlugins();
  const scope=useWorkbenchStore(scopeOf);
  const activeFile=usePluginDocuments(d=>d.tabs.find(t=>t.kind==="file"&&t.id===d.active&&t.scope===scope)?.path);
  const entries = useMemo(() => {
    const groupLabel = (gid: PaletteGroupId) => {
      switch (gid) {
        case "action":
          return zh ? "快捷操作" : "Actions";
        case "thread":
          return zh ? "会话" : "Threads";
        case "worktree":
          return zh ? "工作区与分支" : "Worktrees";
        case "node":
          return zh ? "开发主机" : "Hosts";
        case "extension":
          return zh ? "工具与视图" : "Tools";
      }
    };

    const compactPath = (raw: string) => {
      const parts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
      return parts.length <= 2 ? raw : `…/${parts.slice(-2).join("/")}`;
    };

    const list: PaletteActionEntry[] = [];
    const primaryWt =
      worktrees.find((w) => w.id === activeWorktreeId) ??
      worktrees.find((w) => w.isMain) ??
      worktrees[0];

    if (!readOnly && primaryWt) {
      list.push({
        id: "act-new-thread",
        group: "action",
        groupLabel: groupLabel("action"),
        icon: SquarePen,
        title: t("sidebar.newThread"),
        subtitle: zh ? "在当前工作区开始新对话" : "Start a new conversation",
        keywords: ["new", "thread", "chat", "compose"],
        run: () => {
          openStarter(primaryWt.id);
        },
      });
    }

    if (features.terminal) {
      list.push({
        id: "act-pty",
        group: "action",
        groupLabel: groupLabel("action"),
        icon: SquareTerminal,
        title: t("pty.newTab"),
        subtitle: zh ? "打开或切换到工作区终端" : "Open workspace terminal",
        shortcut: terminalKey,
        keywords: ["terminal", "shell", "pty"],
        disabled: readOnly,
        run: () => void createPty(),
      });
    }

    list.push({
      id: "act-usage",
      group: "action",
      groupLabel: groupLabel("action"),
      icon: BarChart3,
      title: zh ? "总用量" : "Total Usage",
      subtitle: zh
        ? "查看全项目 Token 消耗、缓存命中与成本统计"
        : "Inspect token consumption, cache savings & cost analytics",
      keywords: ["usage", "tokens", "cost", "budget", "analytics", "用量", "账单"],
      run: () => setWorkspaceView("usage"),
    });

    list.push({
      id: "act-diagnostics",
      group: "action",
      groupLabel: groupLabel("action"),
      icon: Wifi,
      title: zh ? "网络诊断" : "Network Diagnostics",
      subtitle: zh
        ? "检测直连、IPv6、UDP STUN 与零中继策略状态"
        : "Probe direct routes, IPv6, UDP STUN & zero-relay status",
      keywords: ["network", "diagnostics", "stun", "ice", "p2p", "网络", "诊断"],
      run: () => setModal("diagnosticsOpen", true),
    });

    list.push({
      id: "act-vault-search",
      group: "action",
      groupLabel: groupLabel("action"),
      icon: Search,
      title: zh ? "全文搜索历史与记忆" : "AI Vault Full-Text Search",
      subtitle: localHistory ? (zh
        ? "检索全部会话、记忆与 Codex / Claude 历史"
        : "Search threads, memories, and Codex / Claude logs") : (zh?"检索工作台会话与记忆":"Search workspace threads and memories"),
      keywords: ["vault", "fts5", "search", "history", "memory"],
      run: () => onOpenVault(),
    });

    if (features.worktree && worktrees.some(hasGit)) {
      list.push({
        id: "act-wt",
        group: "action",
        groupLabel: groupLabel("action"),
        icon: GitBranch,
        title: t("sidebar.newWorktree"),
        subtitle: zh
          ? "为并行任务创建隔离分支目录"
          : "Create an isolated Git branch workspace",
        keywords: ["worktree", "branch", "git"],
        disabled: readOnly,
        run: () => setModal("newWorktreeOpen", true),
      });
    }

    list.push({
      id: "act-settings",
      group: "action",
      groupLabel: groupLabel("action"),
      icon: Settings,
      title: t("sidebar.settings"),
      subtitle: zh
        ? "外观、模型、快捷键与主机配置"
        : "Appearance, models, shortcuts & hosts",
      shortcut: settingsKey,
      keywords: ["settings", "preferences", "theme", "appearance"],
      run: () => openSettings("general"),
    });

    if (features.worktree) {
      list.push({
        id: "act-wt-cleanup",
        group: "action",
        groupLabel: groupLabel("action"),
        icon: HardDrive,
        title: zh
          ? "工作区磁盘空间与安全清理"
          : "Worktree Disk Space & Safe Cleanup",
        subtitle: zh
          ? "检查未提交变更并安全回收工作树空间"
          : "Inspect disk usage and safely clean up worktrees",
        keywords: ["cleanup", "disk", "space", "worktree"],
        run: () => onOpenCleanup(),
      });
    }

    if (features.remoteAccess) {
      list.push({
        id: "act-node",
        group: "action",
        groupLabel: groupLabel("action"),
        icon: Server,
        title: t("sidebar.addNode"),
        subtitle: zh
          ? "通过局域网 / Tailscale / SSH 连接"
          : "Connect via LAN, Tailscale, or SSH",
        keywords: ["node", "host", "ssh", "remote"],
        run: () => setModal("addNodeOpen", true),
      });
    }

    if (activeThreadId) {
      list.push({
        id: "act-grill-me",
        group: "action",
        groupLabel: groupLabel("action"),
        icon: Sparkles,
        title: `${workbenchPrefix}grill-me`,
        subtitle: t("dock.grillMe"),
        keywords: ["grill", "interview", "plan"],
        disabled: readOnly,
        run: () =>
          useWorkbenchStore.setState({
            grillDraft: { threadId: activeThreadId },
          }),
      });
    }

    if(catalog&&activeWorktreeId)for(const item of catalog.items){
      if(!item.enabled&&!suggested(item,activeFile))continue;
      for(const c of item.summary.manifest.contributes.commands){
        list.push({
          id:"package:"+c.id,group:"extension",groupLabel:groupLabel("extension"),icon:Sparkles,
          title:c.title,subtitle:item.summary.manifest.id+(item.enabled?"":zh?" · 建议使用一次":" · Suggested, use once"),
          keywords:[c.id,"plugin","插件"],run:()=>openPlugin(item,c.id),
        });
      }
    }
    for (const c of host.catalog()) {
      const isBrowser = c.id.includes("browser");
      list.push({
        id: c.id,
        group: "extension",
        groupLabel: groupLabel("extension"),
        icon: isBrowser ? Globe : Sparkles,
        title: c.title,
        subtitle: isBrowser
          ? zh
            ? "打开右侧内置浏览器"
            : "Open built-in right-pane browser"
          : undefined,
        shortcut: c.shortcut,
        keywords: [c.id, ...(isBrowser ? ["browser", "web", "浏览器"] : [])],
        run: () => void runCommand(c.id),
      });
    }

    for (const th of threads) {
      if (th.id === "rover_main" || th.lifecycle === "trashed" || th.lifecycle === "removing") continue;
      const providerLabel = formatProviderLabel(th.provider, agents);
      list.push({
        id: `th-${th.id}`,
        group: "thread",
        groupLabel: groupLabel("thread"),
        icon: MessageSquare,
        title: th.title,
        subtitle: [providerLabel, th.model].filter(Boolean).join(" · "),
        keywords: [th.provider, providerLabel, th.model, th.status, chatLocator(th.id)??""],
        run: () => void openHistoryThread(th.id),
      });
    }

    for (const wt of worktrees) {
      list.push({
        id: `wt-${wt.id}`,
        group: "worktree",
        groupLabel: groupLabel("worktree"),
        icon: FolderGit2,
        title: wt.branch || wt.name,
        subtitle: compactPath(wt.path),
        keywords: [wt.name, wt.branch, wt.path],
        run: () => void selectWorktree(wt.id),
      });
    }

    for (const n of nodes) {
      list.push({
        id: `n-${n.id}`,
        group: "node",
        groupLabel: groupLabel("node"),
        icon: Server,
        title: n.name,
        subtitle: `${n.host}${n.rttMs !== undefined ? ` · ${n.rttMs}ms` : ""}`,
        keywords: [n.host, n.kind],
        run: () => selectNode(n.id),
      });
    }

    if(!readOnly)list.push({id:"jump-scratch",group:"action",groupLabel:groupLabel("action"),icon:SquarePen,title:zh?"新建未选项目草稿":"Start without a project",shortcut:scratchKey,keywords:["draft","unassigned"],run:()=>openNavigator("chat.unassigned")});
    const active = worktrees.find(w=>w.id===activeWorktreeId && w.status==="ready");
    for(const [kind,title,shortcut,icon,keywords] of [
      ["file.open",zh?"查找文件":"Find file",fileKey,Search,"path name open"],
      ["project.search",zh?"搜索项目":"Search project",textKey,Search,"content text grep"],
      ["workspace",zh?"选择工作区":"Choose workspace",workspaceKey,FolderGit2,"switch worktree"],
      ["branch",zh?"选择分支":"Choose branch",branchKey,GitBranch,"git checkout worktree"],
    ] as const) {
      if(kind==="workspace"?!worktrees.some(w=>w.status==="ready"):!active||roverOpen||(kind==="branch"&&!hasGit(active)))continue;
      list.push({ id:"jump-"+kind, group:"action",groupLabel:groupLabel("action"), icon,title,shortcut,keywords:keywords.split(" "),run:()=>openNavigator(kind) });
    }
    return list;
  }, [
    terminalKey,settingsKey,catalog,activeFile,scratchKey,fileKey,textKey,workspaceKey,branchKey,roverOpen,localHistory,
    threads,
    agents,
    worktrees,
    nodes,
    activeWorktreeId,
    activeThreadId,
    workbenchPrefix,
    readOnly,
    zh,
    selectWorktree,
    selectNode,
    setWorkspaceView,
    setModal,
    openSettings,
    createPty,
    onOpenVault,
    onOpenCleanup,
    t,
  ]);

  const entryById = useMemo(
    () => new Map(entries.map((e) => [e.id, e])),
    [entries],
  );

  const { flat, groups } = useMemo(
    () => filterAndGroupPaletteItems(entries, query),
    [entries, query],
  );

  const clampedIndex =
    flat.length === 0 ? 0 : Math.min(activeIndex, flat.length - 1);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    const item = flat[clampedIndex];
    if (!item) return;
    const node = listRef.current?.querySelector<HTMLElement>(
      `[data-palette-id="${CSS.escape(item.id)}"]`,
    );
    node?.scrollIntoView({ block: "nearest" });
  }, [clampedIndex, flat]);

  const searchHistory = () => {
    if (!query.trim()) return;
    closePalette();
    onOpenVault(query.trim());
  };

  const executeItem = (id: string) => {
    const found = entryById.get(id);
    if (!found || found.disabled) return;
    closePalette();
    found.run();
  };

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: "any" } as Record<string, unknown>)}
      className="cmdk-dialog"
      aria-label={t("modal.cmdk.title")}
      onClose={() => {
        if (useWorkbenchStore.getState().cmdKOpen) closePalette();
      }}
      onCancel={(e) => {
        e.preventDefault();
        closePalette();
      }}
      onPointerDown={(e) => {
        if (
          typeof HTMLDialogElement !== "undefined" &&
          "closedBy" in HTMLDialogElement.prototype
        ) {
          pressedOutsideRef.current = false;
          return;
        }
        const el = dialogRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        pressedOutsideRef.current =
          e.clientX < rect.left ||
          e.clientX > rect.right ||
          e.clientY < rect.top ||
          e.clientY > rect.bottom;
      }}
      onPointerUp={(e) => {
        if (!pressedOutsideRef.current) return;
        pressedOutsideRef.current = false;
        const el = dialogRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const outside =
          e.clientX < rect.left ||
          e.clientX > rect.right ||
          e.clientY < rect.top ||
          e.clientY > rect.bottom;
        if (outside) closePalette();
      }}
    >
      <div
        className="cmdk-shell"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229 || e.target !== inputRef.current) return;
          if (e.key === "Enter" && query.trim() && (e.ctrlKey || e.metaKey || !flat.length)) {
            e.preventDefault();
            searchHistory();
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            if (flat.length > 0) {
              setActiveIndex((idx) => (idx + 1) % flat.length);
            }
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            if (flat.length > 0) {
              setActiveIndex((idx) => (idx - 1 + flat.length) % flat.length);
            }
          } else if (e.key === "Enter") {
            const target = flat[clampedIndex];
            if (target && !target.disabled) {
              e.preventDefault();
              executeItem(target.id);
            }
          } else if (e.key === "Escape") {
            e.preventDefault();
            closePalette();
          }
        }}
      >
        {/* Search Input Header */}
        <div className="cmdk-input-row">
          <Search size={15} className="shrink-0 text-[var(--text-muted)]" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("top.searchPlaceholder")}
            aria-label={t("modal.cmdk.title")}
            autoComplete="off"
            spellCheck={false}
            className="cmdk-input"
          />
          {query && (
            <button
              type="button"
              aria-label={zh ? "清空搜索" : "Clear search"}
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              className="cmdk-clear-btn"
            >
              <X size={13} />
            </button>
          )}
          <kbd className="cmdk-kbd">Esc</kbd>
        </div>

        {/* Categorized Command List */}
        <div ref={listRef} className="cmdk-list" role="listbox">
          {groups.length === 0 ? (
            <div className="cmdk-empty">
              {zh ? "没有匹配的会话或命令" : "No matching threads or commands"}
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.id} className="cmdk-group">
                <div className="cmdk-group-label">{group.label}</div>
                {group.items.map((item) => {
                  const entry = entryById.get(item.id);
                  if (!entry) return null;
                  const Icon = entry.icon;
                  const idx = flat.findIndex((f) => f.id === item.id);
                  const isActive = idx === clampedIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      disabled={entry.disabled}
                      data-palette-id={item.id}
                      data-active={isActive || undefined}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => executeItem(item.id)}
                      className="cmdk-item"
                    >
                      <Icon size={14} className="cmdk-item-icon" />
                      <span className="cmdk-item-title">{entry.title}</span>
                      {entry.subtitle && (
                        <span className="cmdk-item-sub">{entry.subtitle}</span>
                      )}
                      {entry.shortcut && (
                        <kbd className="cmdk-kbd">{entry.shortcut}</kbd>
                      )}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        {query.trim() && (
          <button type="button" className="cmdk-item" onClick={searchHistory}>
            <Search size={14} className="cmdk-item-icon" />
            <span className="cmdk-item-title">{zh ? "在历史与记忆中搜索" : "Search history and memory"}</span>
            <kbd className="cmdk-kbd">{flat.length ? "Ctrl / ⌘ ↵" : "↵"}</kbd>
          </button>
        )}

        {/* Subtle Keyboard Hint Footer */}
        <div className="cmdk-footer">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> {zh ? "切换" : "Navigate"}
          </span>
          <span>
            <CornerDownLeft size={11} className="inline align-[-1px]" />{" "}
            {zh ? "执行" : "Select"}
          </span>
          <span className="ml-auto">
            {commandsKey && <kbd>{commandsKey}</kbd>}
          </span>
        </div>
      </div>
    </dialog>
  );
}
