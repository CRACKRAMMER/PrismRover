import { useMemo, useState, useEffect } from "react";
import { create } from "zustand";
import { FolderPlus, Folder, Minus, Plus } from "lucide-react";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { folderName, linkedFolders } from "@/store/folders";
import { platform } from "@/platform";
import { features } from "@/platform/workspaces";
import { Modal } from "../ui/Modal";
import { Action, Field } from "../ui/Controls";
import { useDocuments } from "@/store/documents";
type Scope = { host: string | null; repoId: string; threadId?: string };
const usePicker = create<{ scope?: Scope }>(() => ({}));
export function useFolders() {
  const worktrees = store((s) => s.worktrees),
    folderLinks = store((s) => s.folderLinks),
    folderTargets = store((s) => s.folderTargets);
  const activeWorktreeId = store((s) => s.activeWorktreeId),
    activeThreadId = store((s) => s.activeThreadId);
  return useMemo(
    () =>
      linkedFolders({
        worktrees,
        folderLinks,
        folderTargets,
        activeWorktreeId,
        activeThreadId,
      }),
    [worktrees, folderLinks, folderTargets, activeWorktreeId, activeThreadId],
  );
}
export function FolderAction({
  repoId,
  threadId,
  close,
}: {
  repoId: string;
  threadId?: string;
  close: () => void;
}) {
  const zh = store((s) => s.locale === "zh");
  if (!features.worktree) return null;
  return (
    <Action
      className="model-row"
      type="button"
      onClick={() => {
        close();
        usePicker.setState({
          scope: { host: store.getState().activeNodeId, repoId, threadId },
        });
      }}
    >
      <FolderPlus size={15} />
      {threadId
        ? zh
          ? "会话目录…"
          : "Session folders…"
        : zh
          ? "项目目录…"
          : "Project folders…"}
    </Action>
  );
}
export function FolderManager() {
  const scope = usePicker((s) => s.scope);
  const host = store((s) => s.activeNodeId);
  const access = store((s) => s.access);
  useEffect(() => {
    if (scope && (host !== scope.host || access !== "control"))
      usePicker.setState({ scope: undefined });
  }, [host, scope, access]);
  return scope && host === scope.host && access === "control" ? (
    <Picker {...scope} />
  ) : null;
}
function Picker({ repoId, threadId, host }: Scope) {
  const zh = store((s) => s.locale === "zh");
  const tr = (a: string, b: string) => (zh ? a : b);
  const targets = store((s) => s.folderTargets);
  const links = store((s) => s.folderLinks).filter(
    (l) => l.repoId === repoId && (!l.threadId || l.threadId === threadId),
  );
  const session = store((s) => s.threads.find((t) => t.id === threadId));
  const repo = store((s) => s.repos.find((r) => r.id === repoId));
  const local = store(
    (s) => s.nodes.find((n) => n.id === host)?.kind === "local",
  );
  const [busy, wait] = useState(false),
    [error, fail] = useState(""),
    [query, search] = useState("");
  const items = targets.filter((w) => w.repoId !== repoId);
  const current = items.filter((w) => links.some((l) => l.targetId === w.id));
  const candidates = items.filter(
    (w) =>
      !current.includes(w) &&
      w.path.toLowerCase().includes(query.trim().toLowerCase()),
  );
  async function change(targetId?: string, remove = false) {
    if (busy) return;
    wait(true);
    fail("");
    const { transport } = store.getState();
    try {
      if (!targetId) {
        const path = await platform.native.pickLocalFolder();
        if (!path) return;
        if (store.getState().transport !== transport) return;
        const { repository, selectedPath } = await transport.call("repo.add", { path });
        if (repository.id === repoId)
          throw Error(tr("该目录已属于当前项目", "Already in this project"));
        const { worktrees } = await transport.call("worktree.list", {
          repoId: repository.id,
        });
        targetId = worktrees.find((w) => w.path === (selectedPath || path))?.id;
        if (!targetId) throw Error(tr("找不到目录", "Folder unavailable"));
      }
      if (store.getState().transport !== transport) return;
      if (
        remove &&
        useDocuments
          .getState()
          .tabs.some((t) => t.folderId === targetId && (t.dirty || t.saving))
      )
        throw Error(
          tr(
            "请先保存或关闭此目录中有修改的文件",
            "Save or close modified files in this folder first",
          ),
        );
      await transport.call("worktree.linkFolder", {
        repoId,
        threadId,
        targetId,
        remove,
      });
      search("");
    } catch (e) {
      fail(String(e));
    } finally {
      if (store.getState().transport === transport)
        await store.getState().refreshAll();
      wait(false);
    }
  }
  if (!repo || (threadId && !session)) return null;
  return (
    <Modal
      open
      onClose={() => {
        if (!busy) usePicker.setState({ scope: undefined });
      }}
      maxWidthClass="max-w-lg"
      title={
        threadId
          ? tr("会话目录", "Session folders")
          : tr("项目目录", "Project folders")
      }
      subtitle={session?.title || repo.name}
    >
      <div className="roots-form">
        <p>
          {threadId
            ? tr(
                "仅当前会话使用。项目继承的目录请在项目菜单中管理。",
                "Only this session. Manage inherited folders in the project menu.",
              )
            : tr(
                "项目下所有工作树和会话共享。",
                "Shared by all worktrees and sessions of this project.",
              )}
          {tr(
            "下轮消息生效，沿用助手权限。移除关联会保留文件。",
            " Applies next turn under the agent’s permissions. Unlinking keeps files.",
          )}
        </p>
        <div>
          <b>
            {tr("已关联", "Linked")} · {current.length}
          </b>
          {current.map((w) => {
            const inherited =
              threadId && links.some((l) => !l.threadId && l.targetId === w.id);
            return (
              <div className="root-row" key={w.id}>
                <Folder size={16} />
                <span>
                  <b>{folderName(w)}</b>
                  <small title={w.path}>{w.path}</small>
                </span>
                {inherited ? (
                  <small>{tr("继承自项目", "Inherited")}</small>
                ) : (
                  <Action
                    disabled={busy}
                    title={tr("移除关联", "Unlink")}
                    onClick={() => void change(w.id, true)}
                  >
                    <Minus size={16} />
                  </Action>
                )}
              </div>
            );
          })}
        </div>
        {local && (
          <Action
            className="root-meta"
            disabled={busy}
            onClick={() => void change()}
          >
            <FolderPlus size={16} />
            {tr("添加本地文件夹…", "Add local folder…")}
          </Action>
        )}
        {local && (
          <small>
            {tr(
              "选择新目录时也会将它登记到本机项目列表。",
              "New folders are also registered in the host project list.",
            )}
          </small>
        )}
        <Field
          type="search"
          value={query}
          onChange={(e) => search(e.target.value)}
          placeholder={tr(
            "搜索主机上已打开的目录",
            "Find open folders on this host",
          )}
        />
        <div className="folder-list">
          {candidates.map((w) => (
            <Action
              key={w.id}
              className="root-row"
              disabled={busy}
              onClick={() => void change(w.id)}
              title={w.path}
            >
              <Folder size={16} />
              <span>
                <b>{folderName(w)}</b>
                <small>{w.path}</small>
              </span>
              <Plus size={15} />
            </Action>
          ))}
          {!candidates.length && (
            <p>{tr("没有其他匹配目录", "No other matching folders")}</p>
          )}
        </div>
        {error && <p role="alert">{error}</p>}
      </div>
    </Modal>
  );
}
