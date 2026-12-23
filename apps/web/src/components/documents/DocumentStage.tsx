import {useFolders} from "../modals/Folders";
import {discardExtension} from "@/platform/runtime";
import {ExtensionDocument} from "@/platform/Outlet";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  ChevronDown,
  ClipboardList,
  Files,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Globe,
  Network,
  Image,
  Maximize2,
  Minimize2,
  Plus,
  PanelRightClose,
  RotateCcw,
  X,
} from "lucide-react";
import { useWorkbenchStore as useStore, type InspectorTab } from "@/store/useWorkbenchStore";
import { useClosedTabsStore } from "@/store/closedTabsStore";
import {
  fileDrafts,
  scopeOf,
  useDocuments,
  type DocumentTab,
} from "@/store/documents";
import { Action } from "../ui/Controls";
import { Modal } from "../ui/Modal";
import { PlanDocument } from "../inspector/PlanPanel";
import { PortPreview } from "../inspector/PortPreviewPanel";
import { Browser } from "./Browser";
import { FileDocument } from "./FileDocument";
import { image, delimited, excel, leaf } from "./formats";
import "./documents.css";

export type TabIconTone = "sky" | "amber" | "emerald" | "violet";

export interface ToolTabDescriptor {
  id: InspectorTab;
  label: string;
  icon: ReactNode;
  tone?: TabIconTone;
  badge?: number;
  live?: boolean;
  title?: string;
}

export function SpecialTabBadge({
  tone,
  children,
}: {
  tone?: TabIconTone;
  children: ReactNode;
}) {
  return (
    <span className="tab-special-icon" data-tone={tone ?? "sky"}>
      {children}
    </span>
  );
}
export function FileIcon({ path }: { path: string }) {
  const Icon = image.test(path)
    ? Image
    : excel.test(path) || delimited.test(path)
      ? FileSpreadsheet
      : FileText;
  return (
    <Icon
      size={15}
      className={
        Icon === FileSpreadsheet
          ? "doc-green"
          : Icon === Image
            ? "doc-purple"
            : "doc-muted"
      }
    />
  );
}
function TabIcon({ tab }: { tab: DocumentTab }) {
  if (tab.kind === "plan") {
    return (
      <SpecialTabBadge tone="violet">
        <ClipboardList size={13} />
      </SpecialTabBadge>
    );
  }
  if (tab.kind === "port") {
    return (
      <SpecialTabBadge tone="emerald">
        <Network size={13} />
      </SpecialTabBadge>
    );
  }
  return tab.kind === "browser" ? (
    <SpecialTabBadge tone="sky">
      <Globe size={13} />
    </SpecialTabBadge>
  ) : (
    <FileIcon path={tab.path} />
  );
}
function tabLabel(tab: DocumentTab) {
  return tab.kind === "plan" || tab.kind === "port" ? tab.path : leaf(tab.path);
}
export function DocumentStage({
  children,
  tools,
  openToolTabs,
  activeToolTab,
  onSelectToolTab,
  onCloseToolTab,
  availableTools,
}: {
  children: ReactNode;
  tools?: ReactNode;
  openToolTabs?: ToolTabDescriptor[];
  activeToolTab?: InspectorTab;
  onSelectToolTab?: (id: InspectorTab) => void;
  onCloseToolTab?: (id: InspectorTab) => void;
  availableTools?: ToolTabDescriptor[];
}) {
  const panel = !!tools || !!availableTools;
  const visible = useStore((s) => !panel || s.inspectorOpen);
  const stage = useRef<HTMLElement>(null);
  const scope = useStore(scopeOf),
    zh = useStore((s) => s.locale === "zh");
  const { tabs, active, focus, close } = useDocuments();
  const folders = useFolders();
  const list = tabs.filter(
    (t) =>
      t.scope === scope &&
      (!t.folderId || folders.some((w) => w.id === t.folderId)),
  );
  const current = list.find((t) => t.id === active);
  const toolTabs = openToolTabs ?? [];
  const activeTool = !current
    ? toolTabs.find((tt) => tt.id === activeToolTab)
    : undefined;
  const totalOpenCount = toolTabs.length + list.length;

  const [full, enlarge] = useState(false),
    [closing, confirm] = useState<DocumentTab>();
  const [selecting, select] = useState(false);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const addMenuRef = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    select(false);
    confirm(undefined);
    setAddMenuOpen(false);
  }, [scope]);
  useEffect(() => {
    if (!addMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!addMenuRef.current?.contains(e.target as Node)) {
        setAddMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setAddMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [addMenuOpen]);
  const t = (a: string, b: string) => (zh ? a : b);
  const lastClosed = useClosedTabsStore((s) => {
    const stack = s.byScope[scope];
    return stack && stack.length > 0 ? stack[stack.length - 1] : undefined;
  });
  const closeDocumentTab = (id: string) => {
    const closingTab = useDocuments.getState().tabs.find((d) => d.id === id);
    if (closingTab && !closingTab.local) {
      useClosedTabsStore.getState().pushClosed(closingTab.scope, {
        kind: "doc",
        tab: {
          id: closingTab.id,
          scope: closingTab.scope,
          kind: closingTab.kind,
          path: closingTab.path,
          line: closingTab.line,
          folderId: closingTab.folderId,
          url: closingTab.url,
          threadId: closingTab.threadId,
          turn: closingTab.turn,
          portId: closingTab.portId,
        },
        closedAt: Date.now(),
      });
    }
    close(id);
    if (panel) {
      const remainingDocs = useDocuments
        .getState()
        .tabs.filter((d) => d.scope === scope);
      if (
        remainingDocs.length === 0 &&
        useStore.getState().openInspectorTabs.length === 0
      ) {
        useStore.getState().setInspectorOpen(false);
      }
    }
  };
  const requestClose = (tab: DocumentTab) => {
    if (tab.saving) return;
    if (tab.dirty) confirm(tab);
    else closeDocumentTab(tab.id);
  };
  useEffect(() => {
    bar.current
      ?.querySelector("[aria-current=true]")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (!current || !visible) enlarge(false);
  }, [current?.id, visible]);
  useEffect(() => {
    if (!current || !visible) return;
    const back = (e: Event) => {
      if (e.defaultPrevented || document.querySelector("dialog[open]")) return;
      if (e instanceof KeyboardEvent && (e.key !== "Escape" || e.isComposing))
        return;
      if (
        panel &&
        !full &&
        e instanceof KeyboardEvent &&
        !stage.current?.contains(e.target as Node)
      )
        return;
      e.preventDefault();
      const cell = document.activeElement;
      if (cell instanceof HTMLElement && cell.matches("[data-grid-editor]")) {
        if (cell.getAttribute("aria-invalid") !== "true") cell.blur();
        return;
      }
      if (full) enlarge(false);
      else if (e instanceof KeyboardEvent) focus();
      else requestClose(current);
    };
    window.addEventListener("prismrover-back", back);
    window.addEventListener("keydown", back);
    return () => {
      window.removeEventListener("prismrover-back", back);
      window.removeEventListener("keydown", back);
    };
  }, [current, full, visible, panel]);
  if (!panel && list.length === 0) return <>{children}</>;
  return (
    <section
      ref={stage}
      data-panel={panel ? "" : undefined}
      aria-label={t("工作面板", "Workspace panel")}
      className={"document-stage" + (full && current ? " expanded" : "")}
    >
      <header className="document-rail">
        {tools ??
          (!panel && (
            <Action
              className="doc-return"
              aria-pressed={!current}
              onClick={() => focus()}
              title={t("返回工作区", "Workspace")}
            >
              <ArrowLeft size={15} />
              <span>{t("工作区", "Workspace")}</span>
            </Action>
          ))}
        <div ref={bar} className="document-tabs" data-pd-no-swipe="">
          {toolTabs.map((tool) => {
            const isActive = !current && activeToolTab === tool.id;
            return (
              <div key={"tool:" + tool.id} aria-current={isActive}>
                <Action
                  title={tool.title || tool.label}
                  onClick={() => {
                    focus();
                    onSelectToolTab?.(tool.id);
                  }}
                >
                  <SpecialTabBadge tone={tool.tone}>
                    {tool.icon}
                  </SpecialTabBadge>
                  {tool.live && (
                    <i
                      className="command-live"
                      aria-label={t("命令执行中", "Running command")}
                    />
                  )}
                  <span>{tool.label}</span>
                  {!!tool.badge && (
                    <small className="tool-tab-badge">{tool.badge}</small>
                  )}
                </Action>
                <Action
                  aria-label={t("关闭 ", "Close ") + tool.label}
                  onClick={() => onCloseToolTab?.(tool.id)}
                >
                  <X size={13} />
                </Action>
              </div>
            );
          })}
          {list.map((tab) => {
            const label =
              (tab.folderId
                ? folders.find((w) => w.id === tab.folderId)?.name + " / "
                : "") + (tabLabel(tab) || t("新标签页", "New tab"));
            return (
              <div key={tab.id} aria-current={tab === current}>
                <Action title={tab.path || label} onClick={() => focus(tab.id)}>
                  <TabIcon tab={tab} />
                  <span>{label}</span>
                  {tab.dirty && <b>●</b>}
                </Action>
                <Action
                  aria-label={t("关闭 ", "Close ") + label}
                  disabled={tab.saving}
                  onClick={() => requestClose(tab)}
                >
                  <X size={13} />
                </Action>
              </div>
            );
          })}
        </div>
        {totalOpenCount > 0 && (
          <div className="compact-tabs">
            <Action
              aria-label={t("已打开的标签", "Open tabs")}
              aria-haspopup="dialog"
              onClick={() => select(true)}
            >
              {current ? (
                <TabIcon tab={current} />
              ) : activeTool ? (
                <SpecialTabBadge tone={activeTool.tone}>
                  {activeTool.icon}
                </SpecialTabBadge>
              ) : (
                <Files size={15} />
              )}
              <span>
                {current
                  ? tabLabel(current) || t("新标签页", "New tab")
                  : activeTool
                    ? activeTool.label
                    : t("标签", "Tabs") + " · " + totalOpenCount}
              </span>
              {current?.dirty && <b aria-label={t("未保存", "Unsaved")}>●</b>}
              <ChevronDown size={14} />
            </Action>
            {current && !panel && (
              <Action
                disabled={current.saving}
                aria-label={
                  t("关闭 ", "Close ") +
                  (tabLabel(current) || t("新标签页", "New tab"))
                }
                onClick={() => requestClose(current)}
              >
                <X size={14} />
              </Action>
            )}
          </div>
        )}
        {availableTools && availableTools.length > 0 ? (
          <div ref={addMenuRef} className="tool-tab-add-wrap">
            <Action
              title={t("打开标签页", "Open tab")}
              aria-label={t("打开标签页", "Open tab")}
              aria-haspopup="menu"
              aria-expanded={addMenuOpen}
              onClick={() => setAddMenuOpen((v) => !v)}
            >
              <Plus size={16} />
            </Action>
            {addMenuOpen && (
              <div
                role="menu"
                aria-label={t("打开工作台标签", "Open workspace tab")}
                className="tool-tab-menu"
              >
                <div className="tool-tab-menu-heading">
                  {t("工作台标签", "Workspace Tabs")}
                </div>
                {availableTools.map((tool) => {
                  const alreadyOpen = toolTabs.some((tt) => tt.id === tool.id);
                  return (
                    <Action
                      key={tool.id}
                      role="menuitem"
                      className="tool-tab-menu-item"
                      onClick={() => {
                        setAddMenuOpen(false);
                        focus();
                        onSelectToolTab?.(tool.id);
                      }}
                    >
                      <SpecialTabBadge tone={tool.tone}>
                        {tool.icon}
                      </SpecialTabBadge>
                      <span className="tool-tab-menu-label">{tool.label}</span>
                      {!!tool.badge && (
                        <small className="tool-tab-badge">{tool.badge}</small>
                      )}
                      {alreadyOpen && (
                        <span
                          className="tool-tab-open-dot"
                          title={t("已打开", "Open")}
                        />
                      )}
                    </Action>
                  );
                })}
                <div className="tool-tab-menu-sep" />
                <Action
                  role="menuitem"
                  className="tool-tab-menu-item"
                  onClick={() => {
                    setAddMenuOpen(false);
                    useStore.getState().openBrowser();
                  }}
                >
                  <SpecialTabBadge tone="sky">
                    <Globe size={13} />
                  </SpecialTabBadge>
                  <span className="tool-tab-menu-label">
                    {t("新浏览器标签", "New browser tab")}
                  </span>
                </Action>
                {lastClosed && (
                  <Action
                    role="menuitem"
                    className="tool-tab-menu-item"
                    onClick={() => {
                      setAddMenuOpen(false);
                      useStore.getState().reopenLastClosedTab();
                    }}
                  >
                    <SpecialTabBadge tone="amber">
                      <RotateCcw size={13} />
                    </SpecialTabBadge>
                    <span className="tool-tab-menu-label">
                      {t("重新打开已关闭标签", "Reopen closed tab")}
                    </span>
                    <kbd className="font-mono-num ml-auto text-[10px] text-[var(--text-muted)]">
                      ⌘⇧T
                    </kbd>
                  </Action>
                )}
              </div>
            )}
          </div>
        ) : (
          <Action
            title={t("新浏览器标签", "New browser tab")}
            onClick={() => useStore.getState().openBrowser()}
          >
            <Plus size={17} />
          </Action>
        )}
        {!panel && (
          <Action
            title={t("文件", "Files")}
            onClick={() => {
              enlarge(false);
              useStore.getState().toggleInspectorTab("files");
            }}
          >
            <FolderOpen size={16} />
          </Action>
        )}
        {current && (
          <Action
            title={t("切换专注模式", "Toggle focus")}
            onClick={() => enlarge(!full)}
          >
            {full ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </Action>
        )}
        {panel && (
          <Action
            title={t("收起工作面板", "Collapse panel")}
            onClick={() => useStore.getState().setInspectorOpen(false)}
          >
            <PanelRightClose size={16} />
          </Action>
        )}
      </header>
      <Modal
        open={selecting}
        title={t("已打开的标签", "Open tabs") + " · " + totalOpenCount}
        onClose={() => select(false)}
        maxWidthClass="max-w-md"
      >
        <div className="tab-picker">
          {toolTabs.map((tool) => (
            <div
              key={"tool:" + tool.id}
              aria-current={!current && activeToolTab === tool.id}
            >
              <Action
                onClick={() => {
                  select(false);
                  focus();
                  onSelectToolTab?.(tool.id);
                }}
              >
                <SpecialTabBadge tone={tool.tone}>
                  {tool.icon}
                </SpecialTabBadge>
                <span>{tool.label}</span>
                {!!tool.badge && <b>{tool.badge}</b>}
              </Action>
              <Action
                aria-label={t("关闭 ", "Close ") + tool.label}
                onClick={() => {
                  select(false);
                  onCloseToolTab?.(tool.id);
                }}
              >
                <X size={16} />
              </Action>
            </div>
          ))}
          {list.map((tab) => {
            const name = tab.path || t("新标签页", "New tab");
            return (
              <div key={tab.id} aria-current={tab === current}>
                <Action
                  onClick={() => {
                    select(false);
                    focus(tab.id);
                  }}
                >
                  <TabIcon tab={tab} />
                  <span>{name}</span>
                  {tab.dirty && <b>{t("未保存", "Unsaved")}</b>}
                </Action>
                <Action
                  disabled={tab.saving}
                  aria-label={t("关闭 ", "Close ") + name}
                  onClick={() => {
                    select(false);
                    requestClose(tab);
                  }}
                >
                  <X size={16} />
                </Action>
              </div>
            );
          })}
        </div>
      </Modal>
      {!current && children}
      {list.map((tab) =>
        tab.kind === "browser" || tab.kind === "port" ? (
          <div className="doc-viewport" hidden={tab !== current} key={tab.id}>
            {tab.kind === "port" ? (
              <PortPreview id={tab.portId!} />
            ) : (
              <Browser tab={tab} />
            )}
          </div>
        ) : tab === current || tab.saving ? (
          <div className="doc-viewport" hidden={tab !== current} key={tab.id}>
            {tab.kind === "plan" ? (
              <PlanDocument threadId={tab.threadId!} turn={tab.turn!} />
            ) : (
              <ExtensionDocument tab={tab}><FileDocument tab={tab} /></ExtensionDocument>
            )}
          </div>
        ) : null,
      )}
      <Modal
        open={!!closing}
        onClose={() => confirm(undefined)}
        title={t("关闭未保存的文件？", "Close unsaved file?")}
        subtitle={closing?.path}
        maxWidthClass="max-w-sm"
      >
        {closing && (
          <div className="doc-bar justify-end">
            <Action onClick={() => confirm(undefined)}>
              {t("取消", "Cancel")}
            </Action>
            <Action
              onClick={async () => {
                const draft=fileDrafts.get(closing.id)?.extension
                if(draft){
                  try{await discardExtension(closing.path,draft)}
                  catch(e){useStore.getState().showToast(String(e),"error");return}
                }
                fileDrafts.delete(closing.id);
                closeDocumentTab(closing.id);
                confirm(undefined);
              }}
            >
              {t("丢弃", "Discard")}
            </Action>
            <Action
              className="doc-accent"
              onClick={() => {
                closeDocumentTab(closing.id);
                confirm(undefined);
              }}
            >
              {t("保留草稿", "Keep draft")}
            </Action>
          </div>
        )}
      </Modal>
    </section>
  );
}
