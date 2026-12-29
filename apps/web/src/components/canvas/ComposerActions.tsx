import { useState } from "react";
import { createPortal } from "react-dom";
import {
  Plus,
  Archive,
  BookmarkPlus,
  MonitorSmartphone,
  Paperclip,
  FolderOpen,
  Lightbulb,
  Slash,
  Command,
  Blocks,
  Plug,
  Zap,
  Settings2,
  MessagesSquare,
  CalendarClock,
} from "lucide-react";
import type { AgentCommandItem } from "@prism-rover/protocol";
import { Action } from "../ui/Controls";
import { useWorkbenchStore as store, useT } from "@/store/useWorkbenchStore";
import { useAnchoredMenu } from "../ui/useAnchoredMenu";
import { useKeys } from "../modals/Shortcuts";
export type Tool =
  | "at"
  | "project"
  | "upload"
  | "plan"
  | "agent"
  | "workbench"
  | "extensions"
  | "schedules";
export type DraftTools = {
  save?: () => void;
  open: () => void;
  count: number;
};
export function ComposerActions({
  disabled,
  plan,
  select,
  continueHere,
  drafts,
  commands,
}: {
  disabled: boolean;
  plan: boolean;
  continueHere?: (anchor:HTMLElement)=>void;
  drafts?: DraftTools;
  commands: AgentCommandItem[];
  select: (item: Tool | AgentCommandItem) => void;
}) {
  const [menu, show] = useState<{
    anchor: HTMLElement;
    page: string;
    hover?: boolean;
  } | null>(null);
  const zh = store((s) => s.locale === "zh"),
    keys = useKeys(),
    t = useT();
  const popup = useAnchoredMenu(menu, () => show(null));
  const label = zh ? "添加上下文与指令" : "Add context and commands";
  function row(
    key: Tool | AgentCommandItem,
    Icon: typeof Plus,
    name: string,
    detail = "",
    shortcut = "",
    title = "",
  ) {
    return (
      <Action
        key={typeof key === "string" ? key + name : key.category + key.name}
        className="model-row"
        type="button"
        title={title || name}
        onClick={() => {
          show(null);
          select(key);
        }}
      >
        <Icon size={16} />
        <span>{name}</span>
        {detail && <small>{detail}</small>}
        {shortcut && <kbd>{shortcut}</kbd>}
      </Action>
    );
  }
  return (
    <>
      <Action
        type="button"
        className="compose-add"
        data-stashed={drafts?.count || undefined}
        disabled={disabled}
        aria-expanded={!!menu}
        aria-label={label}
        title={label}
        onClick={(e) =>
          show(
            menu
              ? null
              : { page: "add", anchor: e.currentTarget, hover: !!e.detail },
          )
        }
      >
        <Plus size={19} />
      </Action>
      {menu &&
        createPortal(
          <div
            ref={popup}
            role="group"
            aria-label={label}
            className="runtime-menu add-menu"
          >
            <header>{zh ? "添加" : "Add"}</header>
            {row(
              "upload",
              Paperclip,
              zh ? "选择文件" : "Choose files",
              "",
              keys.upload,
            )}
            {row(
              "at",
              FolderOpen,
              zh ? "工作区文件" : "Workspace files",
              "",
              keys.at,
              t("composer.filesTitle"),
            )}
            {row(
              "project",
              MessagesSquare,
              zh ? "引用其他项目的对话" : "Reference project chat",
              "",
              keys.project,
            )}
            {continueHere && <Action className="model-row" type="button" onClick={()=>{
               show(null);continueHere(menu.anchor);
            }}><MonitorSmartphone size={16}/><span>{zh?"跨设备接续":"Continue on another device"}</span></Action>}
            {row(
              "plan",
              Lightbulb,
              plan
                ? zh
                  ? "取消规划"
                  : "Exit Plan mode"
                : zh
                  ? "计划"
                  : "Plan",
              zh ? "仅规划下一条消息" : "Plan the next message",
              "",
              zh ? "规划下一条消息" : "Plan next message",
            )}
            {drafts?.save && (
              <Action className="model-row" type="button" onClick={() => {
                show(null);
                drafts.save?.();
              }}>
                <BookmarkPlus size={16} />
                <span>{zh ? "暂存当前草稿" : "Stash draft"}</span>
              </Action>
            )}
            {!!drafts?.count && (
              <Action className="model-row" type="button" onClick={() => {
                show(null);
                drafts.open();
              }}>
                <Archive size={16} />
                <span>{zh ? "暂存草稿" : "Stashed drafts"}</span>
                <small>{drafts.count}</small>
              </Action>
            )}
            <header>{zh ? "指令" : "Commands"}</header>
            {row(
              "agent",
              Slash,
              zh ? "助手指令" : "Agent commands",
              "",
              keys.agent,
              t("composer.agentTitle"),
            )}
            {row(
              "workbench",
              Command,
              zh ? "工作台指令" : "Workbench commands",
              "",
              keys.workbench,
              t("composer.workbenchTitle"),
            )}
            {row("schedules", CalendarClock, zh ? "定时任务" : "Schedules")}
            <header>{zh ? "扩展" : "Extensions"}</header>
            {(["skill", "mcp"] as const).map((kind) => {
              const all = commands.filter((c) => c.category === kind);
              return all.length
                ? all
                    .slice(0, 5)
                    .map((c) =>
                      row(
                        c,
                        kind === "skill" ? Zap : Plug,
                        c.serverName || c.name.replace(/^\//, ""),
                        kind === "skill" ? c.description : "MCP",
                      ),
                    )
                : row(
                    "extensions",
                    kind === "skill" ? Blocks : Plug,
                    kind === "skill" ? "Skills" : "MCP",
                    zh ? "管理" : "Manage",
                  );
            })}
            {commands.some(
              (c) => c.category === "skill" || c.category === "mcp",
            ) &&
              row(
                "extensions",
                Settings2,
                zh ? "管理扩展" : "Manage extensions",
              )}
          </div>,
          menu.anchor.closest(".rover-root") ?? document.body,
        )}
    </>
  );
}
