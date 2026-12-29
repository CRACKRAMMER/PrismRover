import { useRef, useState, useLayoutEffect } from "react";
import { samePluginScope } from "./plugin.logic";
import {
  Puzzle,
  PackagePlus,
  Play,
  ShieldCheck,
  RefreshCw,
  ChevronRight,
  TriangleAlert,
  Undo2,
  Trash2,
} from "lucide-react";
import type {
  PluginAction,
  PluginItem,
  PluginPreview,
  PluginSummary,
} from "@prism-rover/protocol";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Action, Choice } from "@/components/ui/Controls";
import { openPlugin, refreshCatalog, useLocalPlugins } from "./catalog";
import { PluginDrafts } from "./PluginDrafts";
import { useSettingsEditor } from "../modals/useSettingsEditor";
import "./plugins.css";

function short(value: string) {
  return value.slice(0, 10) + "…" + value.slice(-8);
}
function Summary({
  summary,
  added = [],
}: {
  summary: PluginSummary;
  added?: string[];
}) {
  const zh = store((s) => s.locale === "zh");
  return (
    <div className="plug-summary">
      <span>
        {zh ? "签名密钥指纹" : "Signing key fingerprint"}{" "}
        <code title={summary.fingerprint}>{summary.fingerprint}</code>
      </span>
      {summary.manifest.permissions.map((p) => (
        <div key={p.id}>
          <strong>
            {p.id === "draft.insert"
              ? zh
                ? "插入聊天草稿"
                : "Insert chat draft"
              : zh
                ? "创建工作流草稿"
                : "Create workflow draft"}
          </strong>
          {added.includes(p.id) && <small>{zh ? "新增" : "New"}</small>}
          <p>{p.reason}</p>
        </div>
      ))}
      {!summary.manifest.permissions.length && (
        <p>{zh ? "未请求额外能力" : "No additional capabilities"}</p>
      )}
    </div>
  );
}
export function PluginSettings() {
  // Installation previews are decisions on this host and this workspace only.
  const key = store((s) =>
    JSON.stringify([
      s.activeNodeId,
      s.activeWorktreeId,
      s.activeThreadId,
      s.access,
    ]),
  );
  return <ScopedSettings key={key} />;
}
function ScopedSettings() {
  const alive = useRef(false);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const zh = store((s) => s.locale === "zh");
  const t = (z: string, en: string) => (zh ? z : en);
  const { allowed, catalog, error, transport, tree, refresh, scope } =
    useLocalPlugins();
  const thread = store((s) => s.activeThreadId);
  const input = useRef<HTMLInputElement>(null);
  const [preview, show] = useState<{ data: PluginPreview; pack: string }>();
  const [issue, fail] = useState("");
  const [busy, working] = useState(false);
  const [pending, confirm] = useState<{
    id: string;
    kind: "rollback" | "remove";
  }>();
  useSettingsEditor(allowed && (!!preview || !!pending || busy), {
    label: t("插件权限核对", "Plugin review"),
    busy,
    discard() {
      show(undefined);
      confirm(undefined);
      fail("");
    },
  });
  if (!allowed)
    return (
      <div className="plug-center">
        <h2>{t("本机插件", "Local plugins")}</h2>
        <p>
          {t(
            "请在主机桌面端安装和管理插件。",
            "Install and manage plugins on the host desktop.",
          )}
        </p>
      </div>
    );
  const valid = () =>
    alive.current &&
    samePluginScope(scope, store.getState()) &&
    store.getState().activeThreadId === thread;
  const attempt = async (fn: () => Promise<void>) => {
    if (busy || !valid()) return;
    working(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      if (valid()) fail(String(e));
    } finally {
      working(false);
    }
  };
  const inspect = (file: File) =>
    void attempt(async () => {
      show(undefined);
      confirm(undefined);
      if (file.size > 524288)
        throw Error(t("插件包超过 512 KiB 限制", "Package exceeds 512 KiB"));
      const pack = new TextDecoder("utf-8", { fatal: true }).decode(
        await file.arrayBuffer(),
      );
      if (!valid()) return;
      const data = await transport.call("plugin.inspect", { package: pack });
      if (valid()) show({ data, pack });
    });
  function apply(
    summary: PluginSummary,
    action: PluginAction,
    revision = catalog?.revision,
  ) {
    if (revision === undefined) return;
    const id = summary.manifest.id;
    void attempt(async () => {
      await transport.call("plugin.manage", {
        id,
        revision,
        digest: summary.digest,
        action,
      });
      if (!valid()) return;
      show(undefined);
      confirm(undefined);
      refreshCatalog(
        action.kind === "disable" ||
          (action.kind === "project" && !action.enabled) ||
          (action.kind === "global" && !action.enabled)
          ? id
          : undefined,
      );
    });
  }
  const itemCard = (item: PluginItem) => {
    const { summary } = item;
    const { id, version, contributes } = summary.manifest;
    const change = (a: PluginAction) => apply(summary, a);
    const confirmKind = pending?.id === id && pending.kind;
    return (
      <article className="plug-card" key={id}>
        <header>
          <Puzzle size={19} />
          <div>
            <strong>{id}</strong>
            <small>
              v{version} · {short(summary.fingerprint)}
            </small>
          </div>
          <span data-enabled={item.enabled}>
            {item.enabled ? t("已启用", "Enabled") : t("已停用", "Disabled")}
          </span>
        </header>
        <div className="plug-actions">
          <label>
            {t("全局", "Global")}
            <Choice
              aria-label={t("全局启用范围", "Global activation")}
              value={item.global ? "yes" : "no"}
              disabled={busy}
              onChange={(e) =>
                change({ kind: "global", enabled: e.target.value === "yes" })
              }
            >
              <option value="no">{t("按需", "On demand")}</option>
              <option value="yes">{t("默认启用", "Enabled by default")}</option>
            </Choice>
          </label>
          {tree && (
            <label>
              {t("当前项目", "This project")}
              <Choice
                aria-label={t("当前项目启用范围", "Project activation")}
                value={
                  item.project == null ? "auto" : item.project ? "yes" : "no"
                }
                disabled={busy}
                onChange={(e) =>
                  change({
                    kind: "project",
                    worktreeId: tree,
                    enabled:
                      e.target.value === "auto"
                        ? null
                        : e.target.value === "yes",
                  })
                }
              >
                <option value="auto">{t("跟随全局", "Use global")}</option>
                <option value="yes">{t("启用", "Enable")}</option>
                <option value="no">{t("禁止", "Block")}</option>
              </Choice>
            </label>
          )}
        </div>
        <div className="plug-commands">
          {contributes.commands.map((cmd) => (
            <Action
              key={cmd.id}
              variant="text"
              disabled={busy || item.project === false || !tree}
              onClick={() => openPlugin(item, cmd.id)}
            >
              <Play size={14} />
              <span>{cmd.title}</span>
              <small>
                {!tree
                  ? t("先打开项目", "Open a project")
                  : item.project === false
                    ? t("项目已禁止", "Blocked here")
                    : item.enabled
                      ? t("打开", "Open")
                      : t("仅本次", "Use once")}
              </small>
              <ChevronRight size={14} />
            </Action>
          ))}
        </div>
        <details>
          <summary>{t("权限与签名", "Permissions and signature")}</summary>
          <Summary summary={summary} />
        </details>
        <footer>
          {confirmKind ? (
            <>
              <p>
                {confirmKind === "remove"
                  ? t(
                      "将卸载插件并保留本地草稿。",
                      "Remove the plugin and keep local drafts?",
                    )
                  : t(
                      "回退后需要重新启用，保留所有版本草稿。",
                      "Roll back and disable? Drafts for both versions are kept.",
                    )}
              </p>
              <Action variant="text" onClick={() => confirm(undefined)}>
                {t("取消", "Cancel")}
              </Action>
              <Action
                disabled={busy}
                variant="outlined"
                onClick={() => change({ kind: confirmKind })}
              >
                {t("确认", "Confirm")}
              </Action>
            </>
          ) : (
            <>
              {(item.enabled || item.active > 0) && (
                <Action
                  variant="text"
                  disabled={busy}
                  onClick={() => change({ kind: "disable" })}
                >
                  {t("停用所有范围", "Disable everywhere")}
                </Action>
              )}
              {item.active > 0 && (
                <small>
                  {t("请先关闭活动视图", "Close active views first")} ·{" "}
                  {item.active}
                </small>
              )}
              {item.previousVersion && (
                <Action
                  variant="text"
                  disabled={busy || item.active > 0}
                  onClick={() => confirm({ id, kind: "rollback" })}
                >
                  <Undo2 size={14} />
                  {t("回退到", "Roll back to")} {item.previousVersion}
                </Action>
              )}
              <Action
                variant="text"
                disabled={busy || item.active > 0}
                onClick={() => confirm({ id, kind: "remove" })}
              >
                <Trash2 size={14} />
                {t("卸载", "Uninstall")}
              </Action>
            </>
          )}
        </footer>
      </article>
    );
  };
  return (
    <section className="plug-center" data-testid="plugin-settings">
      <header>
        <div>
          <h2>{t("本机插件", "Local plugins")}</h2>
          <p>
            {t(
              "插件按项目启用，也可仅使用一次。",
              "Enable by project or open a command once.",
            )}
          </p>
        </div>
        <Action
          variant="text"
          aria-label={t("刷新插件", "Refresh plugins")}
          disabled={busy}
          onClick={() => {
            fail("");
            refresh();
          }}
        >
          <RefreshCw size={15} />
        </Action>
        <Action
          variant="solid"
          disabled={busy || !!preview || !!pending}
          onClick={() => input.current?.click()}
        >
          <PackagePlus size={16} />
          {t("安装本地包", "Install package")}
        </Action>
        <input
          type="file"
          hidden
          aria-label="Plugin package"
          accept=".prplugin"
          ref={input}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) inspect(file);
          }}
        />
      </header>
      {(issue || error) && (
        <p role="alert">
          <TriangleAlert size={15} />
          {issue || error}
        </p>
      )}
      {preview && (
        <article
          className="plug-card plug-review"
          aria-label={t("核对插件", "Review package")}
        >
          <header>
            <ShieldCheck size={19} />
            <div>
              <strong>{preview.data.summary.manifest.id}</strong>
              <small>
                {preview.data.previousVersion &&
                  preview.data.previousVersion + " → "}
                v{preview.data.summary.manifest.version}
              </small>
            </div>
          </header>
          <p>
            {preview.data.knownPublisher
              ? t(
                  "签名与上次安装一致。更新后需重新启用。",
                  "Signing key matches. Re-enable after updating.",
                )
              : t(
                  "首次安装。请与发布者核对下方密钥指纹。签名只验证包的来源与完整性。",
                  "First installation. Confirm this key fingerprint with the publisher. The signature only verifies origin and integrity.",
                )}
          </p>
          <Summary summary={preview.data.summary} added={preview.data.added} />
          <small>
            {t("命令", "Commands")} ·{" "}
            {preview.data.summary.manifest.contributes.commands
              .map((c) => c.title)
              .join(", ")}
          </small>
          <footer>
            <Action
              variant="text"
              onClick={() => show(undefined)}
              disabled={busy}
            >
              {t("取消", "Cancel")}
            </Action>
            <Action
              variant="solid"
              disabled={busy}
              onClick={() =>
                apply(
                  preview.data.summary,
                  {
                    kind: "install",
                    package: preview.pack,
                    fingerprint: preview.data.summary.fingerprint,
                  },
                  preview.data.revision,
                )
              }
            >
              {t("安装并保持停用", "Install disabled")}
            </Action>
          </footer>
        </article>
      )}
      {catalog?.quarantined.map((id) => (
        <p role="alert" key={id}>
          {t("完整性校验失败，已隔离", "Integrity check failed, quarantined")} ·{" "}
          {id}
        </p>
      ))}
      {!preview &&
        catalog?.native?.map((service) => (
          <section
            key={service.id}
            className="plug-card"
            aria-label="BI Harness"
          >
            <strong>BI Harness</strong>
            <p>
              {t(
                "随主机提供 · 在文件面板打开 .bihx 看板。",
                "Provided by the host · Open .bihx dashboards from Files.",
              )}
            </p>
            {service.analyst && (
              <p>
                {t(
                  "在输入框切换到 BI 分析师，可引用图表。每次发送数据给模型前都需确认。",
                  "Choose BI Analyst in the composer to reference charts. Each release of data to the model requires consent.",
                )}
              </p>
            )}
            <code title={service.sha256}>
              SHA-256 · {short(service.sha256)}
            </code>
          </section>
        ))}
      {!preview &&
        catalog &&
        !catalog.items.length &&
        !catalog.native?.length && (
          <div className="plug-empty">
            <Puzzle size={28} />
            <strong>{t("尚未安装插件", "No plugins installed")}</strong>
            <p>
              {t(
                "选择签名 .prplugin 包，查看权限后再安装。",
                "Choose a signed .prplugin package to review its permissions.",
              )}
            </p>
          </div>
        )}
      {catalog?.items.map(itemCard)}
      {catalog && !preview && (
        <PluginDrafts key={JSON.stringify([tree, thread])} catalog={catalog} />
      )}
    </section>
  );
}
