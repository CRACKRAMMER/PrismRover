import {useFolders} from "../modals/Folders";
import {discardExtension} from "@/platform/runtime";
import {ExtensionDocument} from "@/platform/Outlet";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  ChevronDown,
  Files,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Globe,
  ListChecks,
  Network,
  Image,
  Maximize2,
  Minimize2,
  Plus,
  PanelRightClose,
  X,
} from "lucide-react";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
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
  if (tab.kind === "plan") return <ListChecks size={15} />;
  if (tab.kind === "port") return <Network size={15} />;
  return tab.kind === "browser" ? (
    <Globe size={15} />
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
}: {
  children: ReactNode;
  tools?: ReactNode;
}) {
  const panel = !!tools;
  const visible = useStore((s) => !panel || s.inspectorOpen);
  const stage = useRef<HTMLElement>(null);
  const scope = useStore(scopeOf),
    zh = useStore((s) => s.locale === "zh");
  const { tabs, active, focus, close } = useDocuments();
  const folders=useFolders();
  const list = tabs.filter((t) => t.scope === scope && (!t.folderId||folders.some(w=>w.id===t.folderId)));
  const current = list.find((t) => t.id === active);
  const [full, enlarge] = useState(false),
    [closing, confirm] = useState<DocumentTab>();
  const [selecting, select] = useState(false);
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    select(false);
    confirm(undefined);
  }, [scope]);
  const t = (a: string, b: string) => (zh ? a : b);
  const requestClose = (tab: DocumentTab) => {
    if (tab.saving) return;
    if (tab.dirty) confirm(tab);
    else close(tab.id);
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
  if (!tools && list.length === 0) return <>{children}</>;
  return (
    <section
      ref={stage}
      data-panel={tools ? "" : undefined}
      aria-label={t("工作面板", "Workspace panel")}
      className={"document-stage" + (full && current ? " expanded" : "")}
    >
      <header className="document-rail">
        {tools ?? (
          <Action
            className="doc-return"
            aria-pressed={!current}
            onClick={() => focus()}
            title={t("返回工作区", "Workspace")}
          >
            <ArrowLeft size={15} />
            <span>{t("工作区", "Workspace")}</span>
          </Action>
        )}
        <div ref={bar} className="document-tabs" data-pd-no-swipe="">
          {list.map((tab) => {
            const label = (tab.folderId ? folders.find(w=>w.id===tab.folderId)?.name+" / " : "")+(tabLabel(tab) || t("新标签页", "New tab"));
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
        {list.length > 0 && (
          <div className="compact-tabs">
            <Action
              aria-label={t("已打开的标签", "Open tabs")}
              aria-haspopup="dialog"
              onClick={() => select(true)}
            >
              {current ? <TabIcon tab={current} /> : <Files size={15} />}
              <span>
                {current
                  ? tabLabel(current) || t("新标签页", "New tab")
                  : t("标签", "Tabs") + " · " + list.length}
              </span>
              {current?.dirty && <b aria-label={t("未保存", "Unsaved")}>●</b>}
              <ChevronDown size={14} />
            </Action>
            {current && !tools && (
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
        <Action
          title={t("新浏览器标签", "New browser tab")}
          onClick={() => useStore.getState().openBrowser()}
        >
          <Plus size={17} />
        </Action>
        {!tools && (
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
        {tools && (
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
        title={t("已打开的标签", "Open tabs") + " · " + list.length}
        onClose={() => select(false)}
        maxWidthClass="max-w-md"
      >
        <div className="tab-picker">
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
                close(closing.id);
                confirm(undefined);
              }}
            >
              {t("丢弃", "Discard")}
            </Action>
            <Action
              className="doc-accent"
              onClick={() => {
                close(closing.id);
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
