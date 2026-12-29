import { useKeyActions } from "@/shortcuts/actions";
import { useMemo, useEffect, useState, useRef } from "react";
import {
  Copy,
  Download,
  Eye,
  FileQuestion,
  FileSpreadsheet,
  Pencil,
  RefreshCw,
  Save,
} from "lucide-react";
import type { RpcResult } from "@prism-rover/protocol";
import {
  fileDrafts,
  scopeOf,
  useDocuments,
  type DocumentTab,
  type Edits,
} from "@/store/documents";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { platform } from "@/platform";
import { Action, Field, TextField } from "../ui/Controls";
import { Modal } from "../ui/Modal";
import { FileLines } from "./FileLines";
import { useWorkbookBudget } from "./useWorkbookBudget";
import {
  excel,
  mediaType,
  resolveReference,
  address,
  image,
  leaf,
  bytesLabel,
  decode,
  base64,
  fileLimit,
  preserveText,
  preflight,
  suggest,
  toBytes,
  validCopy,
  type Payload,
} from "./formats";

import type { SpreadsheetHandle } from "@crackrammer/prism-design-spreadsheet";
import type { ImageEditorHandle } from "@crackrammer/prism-design-image-editor";
import {
  Markdown,
  RichTextEditor,
  ImageEditor,
  Spreadsheet,
  PDFViewer,
  CodeEditor,
  AudioPlayer,
  VideoPlayer,
  DocumentPane,
  EditorBoundary,
  enabled,
} from "./editors";
type Source = RpcResult<"fs.readFile">;
async function readLocal(file: File): Promise<Source> {
  if (file.size > fileLimit) throw Error("10 MiB");
  return {
    path: file.name,
    size: file.size,
    ...decode(new Uint8Array(await file.arrayBuffer())),
  };
}
async function download(name: string, payload: Payload) {
  const data = toBytes(payload);
  if (platform.native.saveDownload)
    return platform.native.saveDownload(
      name,
      payload.encoding === "base64" ? payload.content : base64(data),
    );
  const url = URL.createObjectURL(new Blob([data]));
  const link = document.createElement("a");
  link.download = name;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return true;
}
function originalName(path: string) {
  return path.slice(0, path.lastIndexOf("/") + 1);
}
export function FileDocument({ tab }: { tab: DocumentTab }) {
  const { path, id } = tab;
  const zh = useStore((s) => s.locale === "zh"),
    transport = useStore((s) => s.transport),
    tree = useStore((s) => tab.folderId ?? s.activeWorktreeId);
  const viewOnly = useStore((s) => s.access === "view");
  const [file, setFile] = useState<Source>(),
    [content, setContent] = useState(""),
    [edit, editing] = useState(false);
  const [badImage, markBadImage] = useState(false);
  const [conflict, mark] = useState(false),
    [error, fail] = useState(""),
    [attempt, retry] = useState(0);
  const [compare, toggle] = useState(false);
  const [confirm, ask] = useState(false),
    [copying, copy] = useState(false),
    [name, rename] = useState(""),
    [exporting, exportBusy] = useState(false);
  const writeLock = useRef(false);
  const t = (a: string, b: string) => (zh ? a : b);
  const patch = useDocuments.getState().patch;
  const fileName = leaf(path);
  const dir = tab.local ? "" : originalName(path);
  const read = (target: string) =>
    transport.call("fs.readFile", { worktreeId: tree!, path: target });

  const primaryAction = useRef<HTMLButtonElement>(null);
  const sheet = useRef<SpreadsheetHandle>(null);
  const photo = useRef<ImageEditorHandle>(null);
  const [source, base] = useState<Source>();
  const [edits, change] = useState<Edits>();
  const [overwrite, approve] = useState(false);
  const ext = fileName.includes(".")
    ? fileName.split(".").pop()!.toLowerCase()
    : "";
  const media = mediaType(ext);
  const [plain, setPlain] = useState(false);
  const csv = ext === "csv" || ext === "tsv";
  const isPhoto =
    /^(png|jpe?g|webp)$/.test(ext) &&
    (enabled("image-editor") || edits?.kind === "image");
  const mime = "image/" + (ext === "jpg" ? "jpeg" : ext);
  const blob = useMemo(
    () =>
      source &&
      (isPhoto || media || ["csv", "tsv", "xlsx", "pdf"].includes(ext))
        ? new Blob([toBytes(source)], {
            type: isPhoto ? mime : media || "application/octet-stream",
          })
        : null,
    [source, mime, isPhoto, media, ext],
  );
  const outputName =
    edits?.kind === "image" && edits.data.format !== mime
      ? fileName.replace(/\.[^.]+$/, "." + edits.data.format.slice(6))
      : fileName;
  const convertible = outputName !== fileName;
  const grid =
    !(tab.dirty && !edits) &&
    (ext === "xlsx" || (!plain && csv && source?.encoding === "utf-8")) &&
    (enabled("spreadsheet") || edits?.kind === "sheet");
  const workbook = useWorkbookBudget(ext === "xlsx" && grid ? blob ?? undefined : undefined);
  const rich = /^html?$/.test(ext) && enabled("rich-text");
  const md = /^(md|markdown)$/.test(ext) && enabled("markdown");
  const preferCopy = rich || isPhoto || ext === "xlsx";
  const canWrite = !viewOnly && !!tree && !tab.local;
  useEffect(() => {
    let live = true;
    fail("");
    setFile(undefined);
    markBadImage(false);
    mark(false);
    toggle(false);
    void (tab.local ? readLocal(tab.local) : read(path))
      .then((res) => {
        if (!live) return;
        const draft = tab.local || viewOnly ? undefined : fileDrafts.get(id);
        const hasDraft =
          draft && (!!draft.edits || draft.content !== res.content);
        change(draft?.edits);
        setPlain(!!(csv && hasDraft && !draft?.edits));
        base(
          draft?.edits
            ? {
                ...res,
                content: draft.original,
                revision: draft.revision,
                encoding: ext === "csv" || ext === "tsv" ? "utf-8" : "base64",
              }
            : hasDraft && draft
              ? { ...res, content: draft.content }
              : res,
        );
        if (draft && !hasDraft) fileDrafts.delete(id);
        const stale =
          !!hasDraft &&
          (draft.revision
            ? draft.revision !== res.revision
            : draft.original !== res.content);
        mark(stale);
        setContent(
          hasDraft
            ? draft.edits
              ? draft.original
              : draft.content
            : res.content,
        );
        editing(!!hasDraft);
        setFile(res);
        patch(id, { dirty: !!hasDraft });
      })
      .catch((e) => {
        if (!live) return;
        fail(String(e));
        // Keep the draft recoverable after the original disappears or a
        // reconnect fails. Without a confirmed revision, never save in place.
        const draft = !viewOnly && !tab.local && fileDrafts.get(id);
        if (draft) {
          const original: Source = {
            content: draft.original,
            encoding: draft.edits && !csv ? "base64" : "utf-8",
            path,
            size: toBytes({
              content: draft.original,
              encoding: draft.edits && !csv ? "base64" : "utf-8",
            }).byteLength,
          };
          setFile(original);
          base(original);
          change(draft.edits);
          setContent(draft.edits ? draft.original : draft.content);
          editing(true);
          setPlain(csv && !draft.edits);
          mark(true);
          patch(id, { dirty: true });
        }
      });
    return () => {
      live = false;
    };
  }, [id, transport, tree, attempt, viewOnly]);
  const text =
    !!file &&
    (file.encoding === "utf-8" || !!tab.dirty) &&
    !media &&
    !excel.test(path) &&
    !image.test(path) &&
    !/\.pdf$/i.test(path);
  const dirty = tab.dirty;
  const jump = text && !!tab.line && !dirty && !edits && !compare && !tab.saving;
  const body = useRef<HTMLElement>(null);
  const enterEditor = () => {
    if (tab.line) patch(id, {line:undefined});
    editing(true);
    requestAnimationFrame(() => {
      if (useDocuments.getState().active === id)
        body.current?.querySelector<HTMLElement>(".cm-content, .doc-edit, [contenteditable=true]")?.focus();
    });
  };
  useKeyActions(({action})=>{
    if(action!=="editor" || !text || !canWrite || tab.saving || compare ||
      useDocuments.getState().active!==id || !body.current?.getClientRects().length)return false;
    if(!jump && (edit||grid||md||rich)){
      const field=body.current.querySelector<HTMLElement>(".cm-content, .doc-edit, [contenteditable=true], [data-grid-editor]");
      if(!field)return false;
      field.focus();
    }else enterEditor();
    return true;
  });
  const raw: Payload = {
    encoding: dirty && !edits ? "utf-8" : (source?.encoding ?? "utf-8"),
    content,
  };
  const exportDraft = async (): Promise<Payload> => {
    if (
      grid &&
      document.querySelector(
        ".doc-viewport:not([hidden]) [data-grid-editor][aria-invalid=true]",
      )
    )
      throw Error(
        t("请先修正单元格内容。", "Correct the cell value before saving."),
      );
    if (!edits) return raw;
    if (workbook !== "ok") throw Error(t("工作簿预览不可用", "Workbook preview unavailable"));
    const result = await (edits.kind === "image"
      ? photo.current?.exportImage()
      : sheet.current?.exportFile());
    if (!result) throw Error(t("编辑器未就绪", "Editor not ready"));
    return decode(new Uint8Array(await result.arrayBuffer()));
  };
  function snapshot(dirty: boolean, next: Edits) {
    if (!canWrite || !source || tab.saving) return;
    if (dirty)
      fileDrafts.set(id, {
        content: "", // structured edits only need one copy of the original bytes
        original: source.content,
        revision: source.revision,
        edits: next,
      });
    else {
      fileDrafts.delete(id);
      if (conflict && file) {
        // Undoing the last structured change returns to the current disk
        // version, never to a stale base that might later overwrite it.
        base(file);
        setContent(file.content);
        mark(false);
      }
    }
    patch(id, { dirty });
    change(dirty ? next : undefined);
  }
  const update = (next: string) => {
    if (!canWrite || !file) return;
    const delta = next !== file.content;
    if (delta) {
      const base = fileDrafts.get(id);
      fileDrafts.set(id, {
        content: next,
        original: base?.original ?? file.content,
        revision: base?.revision ?? file.revision,
      });
    } else {
      fileDrafts.delete(id);
      mark(false);
    }
    patch(id, { dirty: delta });
    setContent(next);
  };
  const canSave = !!(
    file?.revision &&
    canWrite &&
    dirty &&
    (edits || text) &&
    workbook === "ok" &&
    !tab.continuationRevision &&
    !convertible &&
    !conflict &&
    !tab.saving
  );
  function discard() {
    fileDrafts.delete(id);
    patch(id, { dirty: false });
    ask(false);
    editing(false);
    retry((n) => n + 1);
  }
  async function startCopy() {
    fail("");
    if (!tree || viewOnly) return;
    const files = await transport
      .call("fs.listTree", {
        worktreeId: tree,
        path: dir.slice(0, -1) || undefined,
      })
      .catch(() => null);
    rename(suggest(outputName, files?.entries.map((f) => f.name) ?? [], zh));
    copy(true);
  }
  async function write(create: boolean) {
    if (
      !tree ||
      !file ||
      viewOnly ||
      writeLock.current ||
      tab.saving ||
      (!create && !canSave) ||
      scopeOf(useStore.getState()) !== tab.scope
    )
      return;
    if (create && (!validCopy(name, outputName) || name === fileName)) return;
    const target = create ? dir + name : path;
    const active = () =>
      scopeOf(useStore.getState()) === tab.scope &&
      useStore.getState().transport === transport;
    const original = file.content;
    // Both an acknowledgement and a matching read-back confirm only the submitted snapshot.
    function acknowledge(saved: Source) {
      const latest = edits
        ? saved.content
        : (fileDrafts.get(id)?.content ?? original);
      const pending = latest !== saved.content;
      if (pending)
        fileDrafts.set(id, {
          content: latest,
          original: saved.content,
          revision: saved.revision,
        });
      else fileDrafts.delete(id);
      patch(id, { dirty: pending });
      setFile(saved);
      base(saved);
      setContent(latest);
      change(undefined);
      mark(false);
    }
    writeLock.current = true;
    patch(id, { saving: true });
    fail("");
    try {
      const payload = await exportDraft();
      if (
        useStore.getState().access === "view" ||
        scopeOf(useStore.getState()) !== tab.scope ||
        useStore.getState().transport !== transport
      )
        return;
      const params = { ...payload, path: target, worktreeId: tree };
      if (!preflight(params)) {
        fail(
          t(
            "文件或传输数据过大，请下载到设备。",
            "Too large to reopen or send. Download a copy.",
          ),
        );
        return;
      }
      let result: RpcResult<"fs.writeFile">;
      try {
        if (create) {
          result = await transport.call("fs.createFile", params);
        } else {
          if (!file.revision) return;
          result = await transport.call("fs.writeFile", {
            ...params,
            expectedRevision: file.revision,
          });
        }
      } catch (e) {
        const disk = await read(target).catch(() => null);
        if (!active()) return;
        // A lost acknowledgment is ambiguous. Re-read without retrying the write.
        if (
          !create &&
          disk?.revision &&
          disk.content === payload.content &&
          disk.encoding === payload.encoding
        ) {
          acknowledge(disk);
          return;
        }
        if (!create && disk?.revision !== file.revision && disk) {
          setFile(disk);
          mark(true);
          return;
        }
        if (create && disk) {
          const list = await transport
            .call("fs.listTree", {
              worktreeId: tree,
              path: dir.slice(0, -1) || undefined,
            })
            .catch(() => null);
          rename(
            suggest(
              outputName,
              [name, ...(list?.entries.map((e) => e.name) ?? [])],
              zh,
            ),
          );
          throw Error(
            t(
              "目标已存在，请先核对内容。已建议新名称，尚未重试。",
              "Target exists. Verify it before retrying with the suggested name.",
            ),
          );
        }
        throw e;
      }
      if (!active()) return;
      if (!create) {
        acknowledge({
          ...file,
          ...payload,
          revision: result.revision,
          size: result.bytesWritten,
        });
      } else copy(false);
      if (useStore.getState().transport === transport)
        useStore
          .getState()
          .showToast(
            (create ? t("已新建 ", "Created ") : t("已保存 ", "Saved ")) +
              target,
            "success",
          );
    } catch (e) {
      fail(String(e));
    } finally {
      writeLock.current = false;
      patch(id, { saving: false });
    }
  }
  const isImage = image.test(path) && file?.encoding === "base64" && !badImage;
  const unsupported = excel.test(path)
    ? t(
        "暂不支持预览工作簿。可下载原件，或在工作区另存副本。",
        "Spreadsheet preview is unavailable. Download the original or save a workspace copy.",
      )
    : t("此格式暂不支持预览", "Preview unavailable for this format");
  const reason = error && (
    <p role="alert" className="doc-warning">
      {error}
    </p>
  );
  if (!file)
    return (
      <div className="doc-empty">
        {reason || t("读取中…", "Loading…")}
        {error && (
          <Action onClick={() => retry((n) => n + 1)}>
            {t("重试", "Retry")}
          </Action>
        )}
      </div>
    );
  const locked = !canWrite || !!tab.saving;
  const props = {
    readOnly: !canWrite,
    value: content.replace(/^\uFEFF/, ""),
    onChange: (v: string) => update(preserveText(v, content)),
  };
  const follow = (href: string) => {
    try {
      if (/^https?:\/\//i.test(href))
        useStore.getState().openBrowser(address(href));
      else if (!tab.local)
        useStore.getState().openFileInEditor(resolveReference(path, href),undefined,tab.folderId);
      else throw Error();
    } catch {
      fail(t("无法打开此链接。", "Cannot open this link."));
    }
  };
  const special = (height: number) =>
    media && blob && enabled("media") ? (
      media.startsWith("audio/") ? (
        <AudioPlayer title={fileName} src={blob} locale={zh ? "zh-CN" : "en"} />
      ) : (
        <VideoPlayer title={fileName} src={blob} locale={zh ? "zh-CN" : "en"} />
      )
    ) : grid && workbook !== "ok" ? (
      <div className="doc-empty" role="status">
        <FileSpreadsheet size={32} />
        <h3>{fileName}</h3>
        <p>{workbook === "checking"
          ? t("正在检查工作簿…","Checking workbook…")
          : workbook === "limit"
            ? t("解压后超过预览上限（64 MiB 或 2,048 项），请下载原件。", "Expanded workbook exceeds the preview limit (64 MiB or 2,048 entries). Download the original instead.")
            : workbook === "invalid"
              ? t("无法读取工作簿结构，请检查文件或下载原件。", "Invalid workbook structure. Check the file or download the original.")
              : t("工作簿检查未完成，请重载或下载原件。", "Workbook check unavailable. Reload or download the original.")}</p>
      </div>
    ) : grid && blob ? (
      <Spreadsheet
        ref={sheet}
        src={blob}
        format={ext}
        height={Math.max(140, height - (ext === "xlsx" ? 152 : 100))}
        initialDraft={edits?.kind === "sheet" ? edits.data : undefined}
        readOnly={locked}
        onChange={(dirty, data) => snapshot(dirty, { kind: "sheet", data })}
      />
    ) : isPhoto && blob ? (
      <ImageEditor
        ref={photo}
        src={blob}
        initialDraft={edits?.kind === "image" ? edits.data : undefined}
        readOnly={locked}
        onChange={(dirty, data) => snapshot(dirty, { kind: "image", data })}
      />
    ) : blob && ext === "pdf" && enabled("pdf-viewer") ? (
      <PDFViewer
        src={blob}
        height={Math.max(180, height - 98)}
        assetBase={
          import.meta.env.PROD
            ? new URL("/pdf-assets/", document.baseURI).href
            : undefined
        }
      />
    ) : text && md ? (
      <Markdown
        {...props}
        height={Math.max(140, height - 56)}
        defaultMode={tab.dirty ? "source" : "split"}
        onLink={follow}
      />
    ) : text && rich ? (
      <RichTextEditor {...props} height={Math.max(140, height - 82)} />
    ) : null;
  const usePane =
    !!(
      blob &&
      (grid ||
        isPhoto ||
        (ext === "pdf" && enabled("pdf-viewer")) ||
        (media && enabled("media")))
    ) ||
    (text && (rich || md));
  return (
    <section
      ref={body}
      className="doc-body"
      onKeyDownCapture={(e) => {
        if (
          (e.ctrlKey || e.metaKey) &&
          e.key.toLowerCase() === "s" &&
          !e.nativeEvent.isComposing
        ) {
          e.preventDefault();
          if (!tab.saving && !copying && !overwrite && !confirm) {
            // Grid commits on blur. Let React publish the new draft before
            // asking the mounted toolbar to submit it, even on the first edit.
            if (
              grid &&
              e.target instanceof HTMLElement &&
              e.target.matches("[data-grid-editor]")
            ) {
              if (e.target.getAttribute("aria-invalid") === "true") return;
              e.target.blur();
              requestAnimationFrame(() => primaryAction.current?.click());
            } else primaryAction.current?.click();
          }
        }
      }}
    >
      <div className="doc-bar doc-actions">
        <span title={path}>{path}</span>
        {jump && (grid || md || rich) && (
          <Action onClick={()=>patch(id,{line:undefined})}>{t("返回文档","Back to document")}</Action>
        )}
        {!jump && csv && text && enabled("spreadsheet") && (
          <Action
            disabled={dirty || tab.saving}
            title={
              dirty
                ? t("请先保存或重载", "Save or reload before switching")
                : undefined
            }
            onClick={() => {
              setPlain(!plain);
              editing(!plain && canWrite);
            }}
          >
            {plain ? t("表格", "Table") : t("源码", "Source")}
          </Action>
        )}
        {text && canWrite && !usePane && (!csv || !enabled("spreadsheet")) && (
          <Action onClick={() => edit&&!jump ? editing(false) : enterEditor()}>
            {edit&&!jump ? <Eye size={15} /> : <Pencil size={15} />}{" "}
            {edit&&!jump ? t("查看", "View") : t("编辑", "Edit")}
          </Action>
        )}
        {(text || isPhoto || grid) && canWrite && (
          <Action
            ref={preferCopy ? undefined : primaryAction}
            disabled={!canSave}
            className={canSave && !preferCopy ? "doc-accent" : ""}
            onClick={() => (preferCopy ? approve(true) : void write(false))}
          >
            <Save size={15} />
            {preferCopy ? t("覆盖原件", "Overwrite") : t("保存", "Save")}
          </Action>
        )}
        {tree && !viewOnly && (
          <Action
            ref={preferCopy && canWrite ? primaryAction : undefined}
            className={preferCopy ? "doc-accent" : ""}
            disabled={tab.saving}
            onClick={() => void startCopy()}
          >
            <Copy size={15} />
            {t("另存副本", "Save copy")}
          </Action>
        )}
        <Action
          aria-label={t("下载到设备", "Download")}
          title={t("下载到设备", "Download")}
          disabled={exporting}
          onClick={() => {
            exportBusy(true);
            void exportDraft()
              .then((payload) => download(outputName, payload))
              .catch((e) => fail(String(e)))
              .finally(() => exportBusy(false));
          }}
        >
          <Download size={16} />
        </Action>
        <Action
          title={t("重载", "Reload")}
          disabled={tab.saving}
          onClick={() => (dirty ? ask(true) : retry((n) => n + 1))}
        >
          <RefreshCw size={15} />
        </Action>
      </div>
      {!copying && reason}
      {tab.continuationRevision && <div className="doc-info doc-bar">
        {t("接续副本 · 请另存为新文件，原文件与本地草稿保持不变。","Continuation copy · Save as a new file to keep both originals.")}
      </div>}
      {conflict && (
        <div className="doc-warning">
          {!file.revision
            ? t(
                "无法确认原件，已恢复本地草稿。请下载或另存副本。",
                "Original unavailable. Recovered your draft. Download or save a copy.",
              )
            : t(
                "原件已更改，草稿已保留。请核对后另存或重载。",
                "Original changed. Compare your draft, save a copy or reload.",
              )}{" "}
          {text && !grid && file.revision && file.encoding === "utf-8" && (
            <Action onClick={() => toggle(!compare)}>
              {compare
                ? t("返回草稿", "Back to draft")
                : t("对照原件", "Compare")}
            </Action>
          )}
        </div>
      )}
      <Modal
        open={overwrite}
        title={t("确定覆盖原件？", "Overwrite original?")}
        onClose={() => approve(false)}
      >
        <p>
          {t(
            "图片会重新编码，HTML 结构或格式可能变化，表格公式不会重算。",
            "Images are re-encoded, HTML may change and formulas are not recalculated.",
          )}
        </p>
        <Action onClick={() => approve(false)}>{t("取消", "Cancel")}</Action>
        <Action
          disabled={!canSave}
          onClick={() => {
            approve(false);
            void write(false);
          }}
        >
          {t("确认覆盖", "Confirm overwrite")}
        </Action>
      </Modal>
      {jump ? (
        <FileLines lines={content.split("\n")} selected={tab.line} edit={()=>canWrite&&enterEditor()}/>
      ) : usePane && !compare ? (
        <DocumentPane zh={zh}>{special}</DocumentPane>
      ) : text ? (
        compare ? (
          <div className="doc-compare">
            {[file.content, content].map((v, i) => (
              <div key={i}>
                <b>{i ? t("草稿", "Draft") : t("磁盘", "Disk")}</b>
                <pre>{v}</pre>
              </div>
            ))}
          </div>
        ) : edit && enabled("code-editor") ? (
          <EditorBoundary zh={zh}>
            <CodeEditor
              documentId={id}
              aria-label={fileName}
              {...props}
              style={{ height: "100%" }}
              language={
                ext === "ts" || ext === "tsx"
                  ? "typescript"
                  : ext === "js" || ext === "jsx"
                    ? "javascript"
                    : ext === "go" || ext === "json"
                      ? ext
                      : "text"
              }
            />
          </EditorBoundary>
        ) : edit ? (
          <TextField
            spellCheck={false}
            className="rover-editor doc-edit"
            aria-label={fileName}
            readOnly={!canWrite}
            value={content.replace(/^\uFEFF/, "")}
            onChange={(e) => update(preserveText(e.target.value, content))}
          />
        ) : (
          <FileLines
            lines={content.split("\n")}
            selected={tab.line}
            edit={() => canWrite && editing(true)}
          />
        )
      ) : isImage ? (
        <div className="doc-image">
          <img
            onError={() => markBadImage(true)}
            alt={fileName}
            src={
              "data:image/" +
              (/jpe?g$/i.test(path)
                ? "jpeg"
                : path.split(".").pop()!.toLowerCase()) +
              ";base64," +
              file.content
            }
          />
        </div>
      ) : (
        <div className="doc-empty">
          {excel.test(path) ? (
            <FileSpreadsheet size={36} />
          ) : (
            <FileQuestion size={36} />
          )}
          <h3>{fileName}</h3>
          <p>{unsupported}</p>
        </div>
      )}
      <footer className="doc-bar doc-info">
        <span>
          {text && !grid
            ? "UTF-8 · " + content.split("\n").length + t(" 行", " lines")
            : ext.toUpperCase() + " · " + bytesLabel(file.size)}{" "}
          {tab.local ? t(" · 设备文件", " · Device file") : ""}
        </span>
        {dirty && <strong>{t("未保存", "Unsaved")}</strong>}
        {(!(text || grid || isPhoto) || !canWrite || workbook !== "ok") && t("只读", "Read only")}
      </footer>
      <Modal
        open={confirm}
        title={t("丢弃草稿并重载？", "Discard draft and reload?")}
        onClose={() => ask(false)}
        maxWidthClass="max-w-sm"
      >
        <div className="doc-bar">
          <Action onClick={() => ask(false)}>{t("取消", "Cancel")}</Action>
          <Action onClick={discard}>
            {t("丢弃并重载", "Discard and reload")}
          </Action>
        </div>
      </Modal>
      <Modal
        open={copying}
        title={t("另存工作区副本", "Save a workspace copy")}
        subtitle={dir || "/"}
        onClose={() => {
          if (!tab.saving) copy(false);
        }}
        maxWidthClass="max-w-md"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void write(true);
          }}
        >
          <Field
            className="doc-input"
            aria-label={t("文件名", "File name")}
            autoFocus
            value={name}
            disabled={tab.saving}
            onChange={(e) => {
              rename(e.target.value);
              fail("");
            }}
          />
          {!validCopy(name, outputName) && (
            <p className="doc-warning">
              {t(
                "请使用不同的文件名，并保留扩展名。",
                "Choose a different name with the same extension.",
              )}
            </p>
          )}
          {reason}
          <div className="doc-bar justify-end">
            <Action
              type="button"
              disabled={tab.saving}
              onClick={() => copy(false)}
            >
              {t("取消", "Cancel")}
            </Action>
            <Action
              className="doc-accent"
              type="submit"
              disabled={!validCopy(name, outputName) || viewOnly || tab.saving}
            >
              {t("新建副本", "Create copy")}
            </Action>
          </div>
        </form>
      </Modal>
    </section>
  );
}
