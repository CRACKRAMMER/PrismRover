import { useKeyActions } from "@/shortcuts/actions";
import { useShortcutHint } from "@/shortcuts/bindings";
import { DocumentRail, RailPicker, useRailOrder, type RailTab } from "./DocumentRail";
import {useFolders} from "../modals/Folders";
import {useEditorWidth,SingleWorkspace} from "../layout/WorkspaceSplit";
import {discardExtension, host, frame} from "@/platform/runtime";
import {ExtensionDocument} from "@/platform/Outlet";
import { Suspense, lazy, useContext, useLayoutEffect, useEffect, useSyncExternalStore, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Bot,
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
  LockKeyhole,
  LockKeyholeOpen,
  Minimize2,
  Plus,
  Puzzle,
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
import { WindowDrafts } from "./WindowDrafts";
import { Action } from "../ui/Controls";
import { Modal } from "../ui/Modal";
import { image, delimited, excel, leaf } from "./formats";
import "./documents.css";

const LazyPluginDocument=lazy(()=>import("../plugins/PluginDocument"));
const LazyDelegationDocument = lazy(() => import("./DelegationDocument"));
import {PlanDocument} from "../inspector/PlanPanel";
const LazyPortPreview = lazy(() =>
  import("../inspector/PortPreviewPanel").then((m) => ({ default: m.PortPreview })),
);
const LazyBrowser = lazy(() =>
  import("./Browser").then((m) => ({ default: m.Browser })),
);
const LazyFileDocument = lazy(() =>
  import("./FileDocument").then((m) => ({ default: m.FileDocument })),
);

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
  if(tab.kind==="plugin")return <Puzzle size={15}/>;
  if (tab.kind === "delegation") return <Bot size={15} />;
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
  if(tab.continuationRevision)return leaf(tab.path)+" · v"+tab.continuationRevision;
  return tab.kind === "file" || tab.kind === "browser" ? leaf(tab.path) : tab.path;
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
  useSyncExternalStore(host.subscribe, host.snapshot);
  const professional = panel && current?.kind === "file" && !current.local &&
    !current.folderId && !current.continuationRevision &&
    host.contributions("editor", { ...frame(), path: current.path })[0]?.preferredLayout === "wide";
  const layout = useEditorWidth(professional);
  const single=useContext(SingleWorkspace)&&panel;
  const returnButton=useRef<HTMLButtonElement>(null);
  useLayoutEffect(()=>{
    const button=returnButton.current;
    if(!single||!button||button.closest("[inert]")||stage.current?.contains(document.activeElement))return;
    if(document.activeElement===document.body||!document.activeElement?.getClientRects().length)
      button.focus({preventScroll:true});
  },[single]);
  const toolTabs = openToolTabs ?? [];
  const activeTool = !current
    ? toolTabs.find((tt) => tt.id === activeToolTab)
    : undefined;
  const totalOpenCount = toolTabs.length + list.length;

  const [full, enlarge] = useState(false),
    [closing, confirm] = useState<DocumentTab>();
  const [discarding, setDiscarding] = useState(false);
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
    const wrap=addMenuRef.current;
    const items=Array.from(wrap?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:enabled")??[]);
    items[0]?.focus({preventScroll:true});
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "Escape") {
        e.preventDefault();
        setAddMenuOpen(false);
        wrap?.querySelector<HTMLButtonElement>("[aria-haspopup=menu]")?.focus();
      } else if (e.key==="Tab"){
        setAddMenuOpen(false);
      } else if(items.length && ["ArrowUp","ArrowDown","Home","End"].includes(e.key)){
        e.preventDefault();
        const i=items.indexOf(document.activeElement as HTMLButtonElement);
        const next=e.key==="Home"?0:e.key==="End"?items.length-1:
          (i+items.length+(e.key==="ArrowUp"?-1:1))%items.length;
        items[next]?.focus();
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
  const reopenHint=useShortcutHint("panel.reopen");
  const closeDocumentTab = (id: string) => {
    const closingTab = useDocuments.getState().tabs.find((d) => d.id === id);
    if (closingTab && !closingTab.local && !closingTab.plugin?.temporary) {
      useClosedTabsStore.getState().pushClosed(closingTab.scope, {
        kind: "doc",
        tab: {
          id: closingTab.id,
          scope: closingTab.scope,
          kind: closingTab.kind,
          plugin:closingTab.plugin,
          path: closingTab.path,
          line: closingTab.line,
          folderId: closingTab.folderId,
          url: closingTab.url,
          threadId: closingTab.threadId,
          ownerThreadId: closingTab.ownerThreadId,
          continuationRevision:closingTab.continuationRevision,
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
  // The compact layout only contains documents. Keep its order separate so
  // rotating a tablet does not move every temporarily hidden tool to the end.
  const rail = useRailOrder((panel ? "panel:" : "compact:") + scope, [
    ...toolTabs.map((tool):RailTab=>({
      id:"tool:"+tool.id,
      active:!current && activeToolTab===tool.id,
      name:tool.title||tool.label,
      icon:<SpecialTabBadge tone={tool.tone}>{tool.icon}</SpecialTabBadge>,
      label:tool.label, badge:tool.badge, live:tool.live,
      activate:()=>{focus(); onSelectToolTab?.(tool.id);},
      close:()=>onCloseToolTab?.(tool.id),
    })),
    ...list.map((tab):RailTab=>{
      const folder=folders.find(w=>w.id===tab.folderId);
      const label=(folder ? folder.name+" / ":"") + (tabLabel(tab) || t("新标签页", "New tab"));
      return {
        id:"document:"+tab.id,
        active:current===tab,
        name:tab.path||label, label, icon:<TabIcon tab={tab}/>,
        dirty:tab.dirty, saving:tab.saving,
        activate:()=>focus(tab.id), close:()=>requestClose(tab),
      };
    }),
  ]);
  const hasTab=!!current||!!activeTool;
  useKeyActions(({action})=>{
    if (!panel || !visible || !stage.current?.getClientRects().length || selecting || closing) return false;
    switch(action){
      case "panel.enlarge":
        if(!hasTab)return false;
        enlarge(v=>!v);
        return true;
      case "panel.close": {
        const active = rail.sorted.find(item=>item.active);
        if(!active)return false;
        rail.close(active);
        return true;
      }
      case "panel.add":
        if(!availableTools?.length)return false;
        setAddMenuOpen(v=>!v);
        return true;
      default:return false;
    }
  });
  useEffect(() => {
    bar.current
      ?.querySelector("[aria-current=true]")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (!hasTab || !visible) enlarge(false);
  }, [current?.id, activeTool?.id, hasTab, visible, rail.signature]);
  useEffect(() => {
    if ((!current && !full) || !visible) return;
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
      else if (e instanceof KeyboardEvent) {
        if (panel && !activeToolTab) useStore.getState().setInspectorOpen(false);
        else focus();
      }
      else if(current) requestClose(current);
    };
    window.addEventListener("prismrover-back", back);
    window.addEventListener("keydown", back);
    return () => {
      window.removeEventListener("prismrover-back", back);
      window.removeEventListener("keydown", back);
    };
  }, [current, full, visible, panel, activeToolTab]);
  if (!panel && list.length === 0) return <>{children}</>;
  return (
    <section
      ref={stage}
      data-panel={panel ? "" : undefined}
      aria-label={t("工作面板", "Workspace panel")}
      className={"document-stage" + (full && hasTab ? " expanded" : "")}
    >
      <header className="document-rail">
        {single&&!full&&<Action ref={returnButton} type="button" className="doc-return"
          aria-label={t("返回工作台","Back to workspace")}
          onClick={()=>useStore.getState().setInspectorOpen(false)}
          onKeyDown={e=>{
            if(e.key==="Escape"&&!e.defaultPrevented&&!e.nativeEvent.isComposing){
              e.preventDefault();useStore.getState().setInspectorOpen(false);
            }
          }}>
          <ArrowLeft size={16}/><span>{t("返回","Back")}</span>
        </Action>}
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
        <DocumentRail key={scope} model={rail} bar={bar} zh={zh} />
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
                      {reopenHint}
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
        {layout && !full && (
          <Action
            aria-pressed={layout.locked}
            title={layout.locked ? t("解锁工作面板宽度", "Unlock workspace width") : t("锁定工作面板宽度", "Lock workspace width")}
            onClick={layout.toggle}
          >
            {layout.locked ? <LockKeyhole size={15} /> : <LockKeyholeOpen size={15} />}
          </Action>
        )}
        {hasTab && (
          <Action
            title={t("切换专注模式", "Toggle focus")}
            onClick={() => enlarge(!full)}
          >
            {full ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </Action>
        )}
        {panel && !single && (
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
        <RailPicker model={rail} zh={zh} dismiss={()=>select(false)} />
      </Modal>
      {!current && children}
      {list.map((tab) =>
        tab.kind === "browser" || tab.kind === "port" || tab.kind==="plugin" ? (
          <div className="doc-viewport" hidden={tab !== current} key={tab.id}>
            <Suspense fallback={<div className="doc-empty"><p>…</p></div>}>
              {tab.kind==="plugin"?<LazyPluginDocument tab={tab}/>:tab.kind === "port" ? (
                <LazyPortPreview id={tab.portId!} />
              ) : (
                <LazyBrowser tab={tab} />
              )}
            </Suspense>
          </div>
        ) : tab === current || tab.saving ? (
          <div className="doc-viewport" hidden={tab !== current} key={tab.id}>
            <Suspense fallback={<div className="doc-empty"><p>…</p></div>}>
              {tab.kind === "delegation" ? (
                <LazyDelegationDocument threadId={tab.threadId!} ownerThreadId={tab.ownerThreadId!} />
              ) : tab.kind === "plan" ? (
                <PlanDocument threadId={tab.threadId!} turn={tab.turn!} />
              ) : (
                <WindowDrafts tab={tab}>
                  {tab.continuationRevision || tab.folderId ? (
                    <LazyFileDocument tab={tab} />
                  ) : (
                    <ExtensionDocument tab={tab}><LazyFileDocument tab={tab} /></ExtensionDocument>
                  )}
                </WindowDrafts>
              )}
            </Suspense>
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
              disabled={discarding}
              onClick={async () => {
                const before = fileDrafts.get(closing.id);
                const docs = useDocuments.getState();
                if (discarding || !docs.tabs.some(tab => tab.id === closing.id && !tab.saving) ||
                    closing.scope !== scopeOf(useStore.getState())) return;
                if (before?.extension) {
                  setDiscarding(true);
                  docs.patch(closing.id, {saving:true});
                  try {
                    await discardExtension(closing.path, before.extension);
                    if (scopeOf(useStore.getState()) !== closing.scope ||
                        fileDrafts.get(closing.id) !== before)
                      throw Error(t("草稿有新修改，已保留。","Draft changed. New edits were kept."));
                  } catch (e) {
                    useStore.getState().showToast(String(e),"error");
                    return;
                  } finally {
                    docs.patch(closing.id, {saving:false});
                    setDiscarding(false);
                  }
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
              disabled={discarding}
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
