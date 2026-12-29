import { useState, useEffect, useRef } from "react";
import { Puzzle, SendHorizontal, Workflow } from "lucide-react";
import type { PluginOpened } from "@prism-rover/protocol";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { scopeOf, useDocuments, type DocumentTab } from "@/store/documents";
import { UnknownDraftFormat } from "@/store/windowDrafts";
import { forms, formEditors } from "./PluginDrafts";
import { Action, Field, Choice, TextField } from "@/components/ui/Controls";
import { onChange, usePluginRecipe, refreshCatalog } from "./catalog";
import {
  compatibleView,
  renderTemplate,
  validRenewal,
  type Values,
} from "./plugin.logic";
import { IsolatedPreview } from "./IsolatedPreview";
import "./plugins.css";
export default function PluginDocument({ tab }: { tab: DocumentTab }) {
  const { plugin, threadId } = tab;
  const transport = store((s) => s.transport);
  const zh = store((s) => s.locale === "zh");
  const tree = store((s) => s.activeWorktreeId);
  const t = (z: string, en: string) => (zh ? z : en);
  const control = store((s) => s.access === "control");
  const current = store(
    (s) => threadId === s.activeThreadId && tab.scope === scopeOf(s),
  );
  const [response, activate] = useState<PluginOpened>();
  const [values, fields] = useState<Values>({});
  const [copies, listCopies] = useState<string[]>([]);
  const [expanded, showCopies] = useState(false);
  const [error, fail] = useState("");
  const [busy, working] = useState(false);
  const alive = useRef<string | undefined>(undefined);
  const [retry, restart] = useState(0);
  const renewalError = t(
    "无法确认插件授权，已保留草稿。",
    "Could not verify plugin access. Your draft was kept.",
  );
  useEffect(() => {
    if (!plugin || !control || !tree) return;
    let closed = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    function release(lease: string) {
      void transport
        .call("plugin.session", { kind: "close", lease })
        .catch(() => {})
        .finally(() => refreshCatalog());
    }
    function revoke(reason?: unknown) {
      if (closed) return;
      closed = true;
      formEditors.close(tab.id);
      clearInterval(heartbeat);
      if (alive.current) release(alive.current);
      alive.current = undefined;
      if (reason) {
        fail(String(reason));
        activate(undefined);
      }
    }
    const off = onChange((id) => {
      if (id === plugin.id)
        revoke(
          zh
            ? "插件已停用，已保留草稿。"
            : "Plugin disabled. Your draft was kept.",
        );
    });
    const refreshCopies = () => {
      if (!closed) listCopies(formEditors.others(tab.id));
    };
    const unsubscribe = formEditors.subscribe(refreshCopies);
    activate(undefined);
    fail("");
    void transport
      .call("plugin.session", {
        kind: "open",
        scope: { worktreeId: tree, threadId },
        ...plugin,
      })
      .then(async (r) => {
        if (!r || !("lease" in r) || !compatibleView(r)) {
          if (
            r &&
            "lease" in r &&
            typeof r.lease === "string" &&
            r.lease.trim()
          )
            release(r.lease);
          throw Error(
            t("插件视图与当前版本不兼容。", "Incompatible plugin view."),
          );
        }
        if (closed) {
          release(r.lease);
          return;
        }
        alive.current = r.lease;
        await formEditors.open(tab.id);
        if (closed) return;
        fields(formEditors.get(tab.id) ?? {});
        refreshCopies();
        activate(r);
        heartbeat = setInterval(() => {
          void transport
            .call("plugin.session", { kind: "renew", lease: r.lease })
            .then((reply) => {
              if (!closed && !validRenewal(reply)) revoke(renewalError);
            })
            .catch((e) => {
              if (!closed) revoke(e);
            });
        }, 30000);
      })
      .catch((e) => {
        if (!closed)
          revoke(
            e instanceof UnknownDraftFormat
              ? t(
                  "无法识别现有草稿。原稿已保留。",
                  "Unrecognized draft format. The original has not been overwritten.",
                )
              : e,
          );
      });
    return () => {
      unsubscribe();
      off();
      revoke();
    };
  }, [plugin, tab.id, transport, tree, threadId, control, retry]);
  if (!response || !control || !plugin)
    return (
      <div className="plug-center">
        <p>
          {control
            ? error || "…"
            : t(
                "只读设备无法启动插件",
                "A read-only device cannot start a plugin",
              )}
        </p>
        {error && control && (
          <Action onClick={() => restart((v) => v + 1)}>
            {t("重新打开", "Reopen")}
          </Action>
        )}
      </div>
    );
  const { panel, permissions, kind, lease } = response;
  const output = renderTemplate(panel, values);
  const ownsView = () => {
    const s = store.getState();
    return (
      alive.current === lease &&
      s.transport === transport &&
      s.access === "control" &&
      scopeOf(s) === tab.scope &&
      useDocuments.getState().active === tab.id
    );
  };
  const selectDraft = async (key: string) => {
    if (busy || !ownsView()) return;
    working(true);
    fail("");
    try {
      const opened = await formEditors.select(tab.id, key, ownsView);
      if (!ownsView()) return;
      if (opened) {
        fields(formEditors.get(tab.id) ?? {});
      } else {
        fail(
          t(
            "草稿正在其他窗口编辑或已更改。",
            "Draft in use or changed in another window.",
          ),
        );
      }
      listCopies(formEditors.others(tab.id));
    } finally {
      working(false);
    }
  };
  const transfer = async (workflow: boolean) => {
    if (
      !output ||
      busy ||
      !current ||
      !threadId ||
      !permissions.some(
        (p) => p.id === (workflow ? "workflow.template" : "draft.insert"),
      )
    )
      return;
    working(true);
    fail("");
    try {
      const receipt = await transport.call("plugin.session", {
        kind: "renew",
        lease,
      });
      const s = store.getState();
      if (!ownsView() || s.activeThreadId !== threadId) return;
      if (!validRenewal(receipt)) throw Error(renewalError);
      if (workflow) {
        usePluginRecipe.setState({
          recipe: {
            scope: tab.scope,
            name: panel.title,
            prompt: output,
            source: plugin.id,
          },
        });
        s.setAutomationsTab("workflows");
        s.setWorkspaceView("automations");
      } else {
        const event = new CustomEvent("rover-compose", {
          cancelable: true,
          detail: { threadId, text: output },
        });
        if (window.dispatchEvent(event))
          throw Error(
            t("请先打开对话输入框", "Open the conversation composer first"),
          );
        s.showToast(
          t(
            "已插入草稿，请核对后发送",
            "Inserted in draft. Review before sending.",
          ),
          "success",
        );
      }
    } catch (e) {
      if (alive.current === lease) fail(String(e));
    } finally {
      working(false);
    }
  };
  return (
    <section className="plug-center plug-pane" aria-label={panel.title}>
      <small>
        <Puzzle size={14} />
        {plugin.id} ·{" "}
        {plugin.temporary
          ? t("临时使用", "Temporary")
          : t("当前项目", "Project")}
      </small>
      <header>
        <div>
          <h3>{panel.title}</h3>
          <p>{panel.description}</p>
        </div>
      </header>
      {copies.length > 0 && (
        <details
          className="plug-drafts"
          onToggle={(e) => showCopies(e.currentTarget.open)}
        >
          <summary>
            {t("其他窗口的草稿", "Other window drafts")} · {copies.length}
          </summary>
          <p>
            {t(
              "切换会保留当前内容。请先关闭另一窗口中正在编辑的草稿。",
              "Switching keeps this draft. Close a draft in its other window before switching.",
            )}
          </p>
          {expanded &&
            copies.map((key) => {
              const data = forms.readLatest(key);
              const sample = data && Object.values(data).find((v) => v.trim());
              return (
                <Action
                  key={key}
                  disabled={!data || busy}
                  onClick={() => void selectDraft(key)}
                >
                  <span className="truncate">
                    {sample || t("空表单", "Empty form")}
                  </span>
                </Action>
              );
            })}
        </details>
      )}
      {panel.fields.map((f) => {
        const value = values[f.id] ?? "";
        const update = (e: { target: { value: string } }) => {
          const next = { ...values, [f.id]: e.target.value.slice(0, 2048) };
          const before = formEditors.key(tab.id);
          formEditors.set(tab.id, next);
          if (formEditors.key(tab.id) !== before)
            listCopies(formEditors.others(tab.id));
          fields(next);
        };
        return (
          <label key={f.id}>
            {f.label}
            {f.kind === "choice" ? (
              <Choice
                disabled={busy}
                aria-label={f.label}
                value={value}
                onChange={update}
              >
                <option value="">{t("请选择", "Select")}</option>
                {f.options.map((x) => (
                  <option value={x} key={x}>
                    {x}
                  </option>
                ))}
              </Choice>
            ) : f.kind === "multiline" ? (
              <TextField
                aria-label={f.label}
                disabled={busy}
                value={value}
                rows={3}
                maxLength={2048}
                onChange={update}
              />
            ) : (
              <Field
                aria-label={f.label}
                disabled={busy}
                value={value}
                onChange={update}
                maxLength={2048}
              />
            )}
          </label>
        );
      })}
      {error && <p role="alert">{error}</p>}
      {panel.template && (
        <>
          <div className="plug-preview">
            <small>{t("内容预览", "Preview")}</small>
            {output ? (
              kind === "isolated" ? (
                <IsolatedPreview text={output} />
              ) : (
                <pre>{output}</pre>
              )
            ) : (
              <p>
                {t(
                  "填写上面的内容后预览",
                  "Complete the fields above for a preview.",
                )}
              </p>
            )}
          </div>
          {(!current || !threadId) && (
            <p>
              {t(
                "请从目标会话打开此命令。",
                "Open this command from the destination conversation.",
              )}
            </p>
          )}
          <footer>
            {permissions.map(({ id }) => (
              <Action
                key={id}
                disabled={!output || busy || !current || !threadId}
                variant={id === "draft.insert" ? "solid" : "outlined"}
                onClick={() => void transfer(id === "workflow.template")}
              >
                {id === "draft.insert" ? (
                  <>
                    <SendHorizontal size={15} />
                    {t("插入草稿", "Insert in draft")}
                  </>
                ) : (
                  <>
                    <Workflow size={15} />
                    {t("设计工作流", "Design workflow")}
                  </>
                )}
              </Action>
            ))}
          </footer>
        </>
      )}
    </section>
  );
}
