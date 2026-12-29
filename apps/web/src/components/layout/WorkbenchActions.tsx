import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Archive,
  Download,
  Ellipsis,
  FileSearch,
  GitBranch,
  GitPullRequest,
  Keyboard,
  Pin,
  PinOff,
  Puzzle,
  Search,
  Settings2,
  Sparkles,
  SquarePen,
  Workflow,
} from "lucide-react";
import { useShortcutHint } from "@/shortcuts/bindings";
import { openStarter } from "@/shortcuts/starter";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { LocalDrafts } from "@/store/persistent";
import { activeGit, features } from "@/platform/workspaces";
import { openPlugin, useLocalPlugins } from "../plugins/catalog";
import { Action } from "../ui/Controls";
import { useAnchoredMenu } from "../ui/useAnchoredMenu";
import { reviewWorkspace } from "./navigation";
import "./workspaceRail.css";

const pins = new LocalDrafts<{ ids: string[] }>(
  "sidebar.actions",
  (item) => Array.isArray(item.ids) && item.ids.every((id) => typeof id === "string"),
);

function PluginCommands({ close }: { close: () => void }) {
  const { catalog, error, allowed, tree, refresh } = useLocalPlugins();
  const zh = store((s) => s.locale === "zh");
  const items =
    catalog?.items
      .filter((i) => i.enabled && i.project !== false)
      .flatMap((i) => i.summary.manifest.contributes.commands.map((cmd) => ({ item: i, cmd }))) ??
    [];
  return (
    <>
      {tree &&
        items.map(({ item, cmd }) => (
          <Action
            key={JSON.stringify([item.summary.manifest.id, cmd.id])}
            className="model-row"
            role="menuitem"
            onClick={() => {
              close();
              openPlugin(item, cmd.id);
            }}
          >
            <Puzzle size={16} />
            <span>{cmd.title}</span>
            <small>{item.summary.manifest.id}</small>
          </Action>
        ))}
      {!tree ? (
        <p>{zh ? "先选择项目，再打开插件。" : "Select a project to open a plugin."}</p>
      ) : !allowed ? (
        <p>{zh ? "请在主机上管理插件。" : "Manage plugins on the host."}</p>
      ) : error ? (
        <Action className="model-row" role="menuitem" onClick={refresh}>
          {zh ? "加载失败，重试" : "Could not load. Retry"}
        </Action>
      ) : (
        !items.length && (
          <p>
            {!catalog
              ? zh
                ? "正在加载…"
                : "Loading…"
              : zh
                ? "此项目暂无已启用的插件命令。"
                : "No plugin commands enabled here."}
          </p>
        )
      )}
      <Action
        className="model-row"
        role="menuitem"
        onClick={() => {
          close();
          store.getState().openSettings("plugins");
        }}
      >
        <Settings2 size={16} />
        {zh ? "管理插件" : "Manage plugins"}
      </Action>
    </>
  );
}

type Entry = {
  id: string;
  title: string;
  icon: typeof Puzzle;
  go: () => void;
  active?: boolean;
  hint?: string;
  disabled?: boolean;
};
type Props = {
  mobile: boolean;
  leave?: () => void;
  tree?: string;
  canImport: boolean;
  filter: () => void;
};
export function WorkbenchActions({ mobile, leave, tree, canImport, filter }: Props) {
  const zh = store((s) => s.locale === "zh");
  const view = store((s) => s.workspaceView);
  const rover = store((s) => s.roverOpen);
  const readOnly = store((s) => s.access !== "control");
  const git = store(activeGit);
  const hasWorktree = store((s) => s.worktrees.some((w) => w.status === "ready"));
  const [menu, setMenu] = useState<{ anchor: HTMLElement; page: "more" | "plugins" } | null>(null);
  const [pinned, update] = useState(() => pins.get("v1")?.ids ?? []);
  const popup = useAnchoredMenu(menu, () => setMenu(null));
  const commands = useShortcutHint("commands");
  const newChat = useShortcutHint("chat.new");
  const act = store.getState;
  const t = (cn: string, en: string) => (zh ? cn : en);
  const close = () => {
    setMenu(null);
    leave?.();
  };
  const extra: Entry[] = [
    {
      id: "rover",
      title: t("Rover 与全局记忆", "Rover & context"),
      icon: Sparkles,
      go: () => act().setWorkspaceView("rover"),
      active: rover,
    },
    {
      id: "filter",
      title: t("筛选项目或会话", "Filter projects or threads"),
      icon: FileSearch,
      go: filter,
    },
    {
      id: "sessions",
      title: t("会话管理", "Manage sessions"),
      icon: Archive,
      go: () => act().openSettings("sessions"),
    },
    {
      id: "shortcuts",
      title: t("快捷键", "Shortcuts"),
      icon: Keyboard,
      go: () => act().openSettings("shortcuts"),
    },
  ];
  if (features.worktree && git && !readOnly)
    extra.push({
      id: "worktree",
      title: t("创建工作树", "New worktree"),
      icon: GitBranch,
      go: () => act().setModal("newWorktreeOpen", true),
    });
  if (canImport)
    extra.push({
      id: "import",
      title: t("导入本机 CLI 会话", "Adopt local CLI session"),
      icon: Download,
      go: () => act().setModal("adoptOpen", true),
    });
  function entry({ id, title, icon: Icon, go, active, hint, disabled }: Entry, submenu = false) {
    return (
      <Action
        type="button"
        className={submenu ? "model-row" : "rail-action prism-focus"}
        aria-current={active ? "page" : undefined}
        key={id}
        data-testid={"nav-" + id}
        role={submenu ? "menuitem" : undefined}
        disabled={disabled}
        onClick={() => {
          setMenu(null);
          if (id !== "filter") leave?.();
          go();
        }}
      >
        <Icon size={17} aria-hidden />
        <span>{title}</span>
        {!mobile && hint && <kbd>{hint}</kbd>}
      </Action>
    );
  }
  function expand(page: "more" | "plugins", icon: ReactNode, title: string) {
    return (
      <Action
        type="button"
        className="rail-action prism-focus"
        data-testid={"nav-" + page}
        aria-haspopup="menu"
        aria-expanded={menu?.page === page}
        onClick={(e) => setMenu(menu?.page === page ? null : { page, anchor: e.currentTarget })}
      >
        {icon}
        <span>{title}</span>
      </Action>
    );
  }
  return (
    <div className="rail-actions">
      {!readOnly &&
        entry({
          id: "new",
          title: t("新聊天", "New chat"),
          icon: SquarePen,
          hint: newChat,
          go: () => {
            if (tree && openStarter(tree)) return;
            if (!hasWorktree) {
              act().setWorkspaceView("chat");
              act().setOnboardingDismissed(false);
            } else act().showToast(t("请先选择可用的工作树", "Select a ready worktree"), "info");
          },
        })}
      {entry({
        id: "search",
        title: t("搜索", "Search"),
        icon: Search,
        hint: commands,
        go: () => act().setModal("cmdKOpen", true),
      })}
      {features.codingAgents &&
        (git || !tree) &&
        entry({
          id: "review",
          title: t("代码审查", "Code review"),
          icon: GitPullRequest,
          disabled: !git,
          go: reviewWorkspace,
        })}
      {entry({
        id: "automations",
        title: t("编排", "Orchestration"),
        icon: Workflow,
        active: view === "automations",
        go: () => act().setWorkspaceView("automations"),
      })}
      {expand("plugins", <Puzzle size={17} />, t("插件", "Plugins"))}
      {extra.filter((row) => pinned.includes(row.id)).map((row) => entry(row))}
      {expand("more", <Ellipsis size={17} />, t("更多", "More"))}
      {menu &&
        createPortal(
          <div
            className="workspace-overview rail-menu"
            ref={popup}
            role="menu"
            aria-label={menu.page === "plugins" ? t("插件", "Plugins") : t("更多", "More")}
          >
            {menu.page === "plugins" ? (
              <PluginCommands close={close} />
            ) : (
              extra.map((row) => {
                const saved = pinned.includes(row.id),
                  Icon = saved ? PinOff : Pin;
                return (
                  <div className="rail-menu-item" key={row.id}>
                    {entry(row, true)}
                    <Action
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={saved}
                      className="model-row rail-pin"
                      aria-label={
                        (saved ? t("取消固定 ", "Unpin ") : t("固定 ", "Pin ")) + row.title
                      }
                      onClick={() => {
                        const ids = saved
                          ? pinned.filter((id) => id !== row.id)
                          : [...pinned, row.id];
                        pins.set("v1", { ids });
                        update(ids);
                      }}
                    >
                      <Icon size={15} />
                    </Action>
                  </div>
                );
              })
            )}
          </div>,
          menu.anchor.closest("dialog, [aria-modal=true], .rover-root") ?? document.body,
        )}
    </div>
  );
}
