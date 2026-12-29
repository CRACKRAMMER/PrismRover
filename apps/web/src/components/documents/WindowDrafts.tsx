import { Fragment, useEffect, useState, type ReactNode } from "react";
import { Files, ChevronDown } from "lucide-react";
import {
  fileDrafts,
  scopeOf,
  useDocuments,
  type DocumentTab,
} from "@/store/documents";
import { useWorkbenchStore as workbench } from "@/store/useWorkbenchStore";
import { Action } from "../ui/Controls";

export function WindowDrafts({
  tab,
  children,
}: {
  tab: DocumentTab;
  children: ReactNode;
}) {
  const zh = workbench((s) => s.locale === "zh");
  const editable = workbench((s) => s.access === "control") && !tab.local;
  const t = (a: string, b: string) => (zh ? a : b);
  const [ready, setReady] = useState("");
  const [failed, fail] = useState(false);
  const [others, list] = useState<string[]>([]);
  const [show, toggle] = useState(false);
  const [busy, wait] = useState(false);
  const id = tab.id;
  useEffect(() => {
    if (!editable) return;
    let live = true;
    const refresh = () => list(fileDrafts.others(id));
    const unsub = fileDrafts.subscribe(refresh);
    void fileDrafts.open(id).then(
      () => {
        if (live) {
          refresh();
          setReady(fileDrafts.key(id));
        }
      },
      () => {
        if (live) fail(true);
      },
    );
    return () => {
      live = false;
      unsub();
    };
  }, [editable, id]);

  if (!editable) return children;
  if (failed)
    return (
      <p role="alert">
        {t(
          "无法打开草稿，请重新打开文件。",
          "Draft unavailable. Reopen the file.",
        )}
      </p>
    );
  if (!ready) return null;

  async function switchDraft(key: string) {
    if (busy || tab.saving) return;
    wait(true);
    const transport = workbench.getState().transport;
    const allowed = () => {
      const s = workbench.getState();
      const docs = useDocuments.getState();
      return (
        s.access === "control" &&
        s.transport === transport &&
        scopeOf(s) === tab.scope &&
        docs.active === id &&
        docs.tabs.some((item) => item.id === id && !item.saving)
      );
    };
    try {
      if (await fileDrafts.select(id, key, allowed)) {
        useDocuments.getState().patch(id, { dirty: true });
        setReady(key);
        toggle(false);
      } else if (allowed()) {
        workbench
          .getState()
          .showToast(
            t(
              "草稿已变化或仍在其他窗口编辑。请先在该窗口保留草稿并关闭文件。",
              "Draft changed or in use. Keep the draft and close the file in the other window first.",
            ),
            "info",
          );
      }
      list(fileDrafts.others(id));
    } finally {
      wait(false);
    }
  }

  return (
    <>
      {(ready !== id || others.length > 0) && (
        <div className="window-drafts">
          <div className="doc-bar">
            <Files size={14} aria-hidden />
            <span>{t("各窗口独立保留草稿", "Separate window drafts")}</span>
            {others.length > 0 && (
              <Action aria-expanded={show} onClick={() => toggle(!show)}>
                {t("其他草稿", "Other drafts")} · {others.length}
                <ChevronDown size={13} />
              </Action>
            )}
          </div>
          {show && others.length > 0 && (
            <div className="window-draft-list">
              {others.map((key, i) => (
                <Action
                  key={key}
                  disabled={busy || tab.saving}
                  onClick={() => void switchDraft(key)}
                >
                  {t("保留当前版本，打开", "Keep current, open")}{" "}
                  {key === id
                    ? t("原草稿", "original draft")
                    : t("草稿", "draft") + " " + (i + 1)}
                </Action>
              ))}
            </div>
          )}
        </div>
      )}
      <Fragment key={ready}>{children}</Fragment>
    </>
  );
}
