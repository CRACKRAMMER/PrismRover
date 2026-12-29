import { useState } from "react";
import type { PluginCatalog } from "@prism-rover/protocol";
import { LocalDrafts } from "@/store/persistent";
import { scopeOf } from "@/store/documents";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { claim, WindowDrafts } from "@/store/windowDrafts";
import { formMarker, storedForm, type Values } from "./plugin.logic";

export const forms = new LocalDrafts<Values>(
  "plugin-forms",
  (v) =>
    !Array.isArray(v) &&
    Object.keys(v).length <= 12 &&
    Object.keys(v).every((k) => /^[a-z][a-z0-9-]{0,39}$/.test(k)) &&
    Object.values(v).every((x) => typeof x === "string" && x.length <= 2048),
);

export const formEditors = new WindowDrafts(
  forms,
  formMarker,
  (id) => "prism.rover.plugin-window." + id,
  (key) => claim("rover.plugin." + key),
  "block",
);

// The host reads past versions as plain text only, including after uninstall.
// Do not pass historical field values to a new panel or to its iframe.
export function PluginDrafts({ catalog }: { catalog: PluginCatalog }) {
  const scope = store(scopeOf);
  const thread = store((s) => s.activeThreadId);
  const zh = store((s) => s.locale === "zh");
  const t = (a: string, b: string) => (zh ? a : b);
  const [open, show] = useState(false);
  const entries = forms.storedKeys().flatMap((key) => {
    const item = storedForm(key, scope, thread);
    return item ? [item] : [];
  });
  if (!entries.length) return null;
  return (
    <details
      className="plug-drafts"
      onToggle={(e) => show(e.currentTarget.open)}
    >
      <summary>
        {thread
          ? t("本会话的表单草稿", "Form drafts in this chat")
          : t("工作区表单草稿", "Workspace form drafts")}{" "}
        · {entries.length}
      </summary>
      {open && (
        <>
          <p>
            {t(
              "仅在此设备上查看和复制。打开相同版本的命令可继续编辑。",
              "View and copy on this device. Reopen the same command version to continue editing.",
            )}
          </p>
          {entries.map((entry) => {
            const active = catalog.items.find(
              (i) =>
                i.summary.manifest.id === entry.id &&
                i.summary.digest === entry.digest,
            );
            const data = forms.readLatest(entry.key);
            return (
              <details key={entry.key}>
                <summary>
                  <span>{entry.command}</span>{" "}
                  <small>
                    {active
                      ? "v" + active.summary.manifest.version
                      : t("其他版本 · 只读", "Other version · Read only")}
                  </small>
                </summary>
                <code>{entry.digest}</code>
                {!data ? (
                  <p role="alert">
                    {t(
                      "草稿格式无法读取，已保留原稿。",
                      "Unrecognized format. Original kept.",
                    )}
                  </p>
                ) : (
                  <dl>
                    {Object.entries(data).map(([key, value]) => (
                      <div key={key}>
                        <dt>{key}</dt>
                        <dd>{value}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </details>
            );
          })}
        </>
      )}
    </details>
  );
}
