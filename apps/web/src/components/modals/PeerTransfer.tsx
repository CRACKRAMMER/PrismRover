import { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  ClipboardPaste,
  Copy,
  Download,
  FileUp,
  LockKeyhole,
  MessagesSquare,
  Unlock,
} from "lucide-react";
import type {
  Thread,
  ThreadHandoffStatus,
  PeerThreadHandoffBundle as Bundle,
} from "@prism-rover/protocol";
import { Checkbox } from "@crackrammer/prism-design-react";
import { platform } from "@/platform";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { Action } from "../ui/Controls";
import { base64 } from "../documents/formats";
import { inspectTransfer, handoffLimit } from "./peerTransfer.logic";
import "./peerTransfer.css";

const current = useStore.getState;

async function save(bundle: Bundle) {
  const filename = "prismrover-" + bundle.checksumSha256.slice(0, 12) + ".json";
  const bytes = new TextEncoder().encode(JSON.stringify(bundle));
  if (platform.native.saveDownload)
    return platform.native.saveDownload(filename, base64(bytes));
  const url = URL.createObjectURL(
    new Blob([bytes], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.download = filename;
  a.href = url;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return true;
}

function GitPreview({
  git,
  zh,
}: {
  git: NonNullable<Bundle["gitBundle"]>;
  zh: boolean;
}) {
  const patches = [git.stagedPatch, git.unstagedPatch];
  const names = git.untrackedFiles.slice(0, 50).map((f) => f.relPath);
  return (
    <div className="transfer-preview transfer-changes">
      <strong>
        {zh ? "基准提交" : "Base commit"}{" "}
        <code>{git.headSha.slice(0, 12)}</code>
      </strong>
      <p>
        {[
          git.stagedPatch && (zh ? "已暂存" : "Staged"),
          git.unstagedPatch && (zh ? "未暂存" : "Unstaged"),
          String(git.untrackedFiles.length) + (zh ? " 个新文件" : " new files"),
          git.skippedFiles.length > 0 &&
            (zh ? "已跳过 " : "Omitted ") + git.skippedFiles.length,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {patches.map(
        (patch, i) =>
          patch && (
            <details key={i}>
              <summary>
                {i === 0
                  ? zh
                    ? "查看已暂存补丁"
                    : "View staged patch"
                  : zh
                    ? "查看未暂存补丁"
                    : "View working patch"}
              </summary>
              <pre dir="ltr">
                {patch.slice(0, 24576)}
                {patch.length > 24576
                  ? zh
                    ? "\n…仅预览前 24 K 字符"
                    : "\n…preview limited to 24K characters"
                  : ""}
              </pre>
            </details>
          ),
      )}
      {!!names.length && (
        <details>
          <summary>{zh ? "查看新文件名" : "View new filenames"}</summary>
          <pre dir="ltr">
            {names.join("\n")}
            {names.length < git.untrackedFiles.length ? "\n…" : ""}
          </pre>
        </details>
      )}
    </div>
  );
}

export function PeerTransfer({
  thread,
  busy,
  setBusy,
}: {
  thread: Thread;
  busy: boolean;
  setBusy: (value: boolean) => void;
}) {
  const host = useStore((s) => s.transport);
  const hostId = useStore((s) => s.activeNodeId);
  const zh = useStore((s) => s.locale === "zh");
  const readOnly = useStore((s) => s.access === "view");
  const target = useStore((s) =>
    s.worktrees.find((w) => w.id === thread.worktreeId),
  );
  const repo = useStore((s) => s.repos.find((r) => r.id === target?.repoId));
  const [status, show] = useState<ThreadHandoffStatus>();
  const owner = useStore((s) => s.canManageAgents);
  const [files, includeFiles] = useState(false);
  const canTransferFiles = owner && repo?.kind === "git";
  const lease = useStore((s) => s.handoffs[thread.id]);
  const [output, prepared] = useState<Bundle>();
  const [input, inspect] = useState<Bundle>();
  const [error, fail] = useState("");
  const [reading, setReading] = useState(false);
  const [retry, check] = useState(0);
  const [importing, switchMode] = useState(false);
  const mounted = useRef(true);
  const pick = useRef<HTMLInputElement>(null);
  const running = useRef(false);
  const t = (cn: string, en: string) => (zh ? cn : en);
  const threadId = thread.id;
  const active = () =>
    mounted.current &&
    current().handoffOpen &&
    current().activeNodeId === hostId &&
    current().activeThreadId === threadId &&
    current().transport === host &&
    current().access !== "view";
  const invalid = t(
    "请选择有效的 PrismRover 迁移包，最大 8 MiB。",
    "Choose a valid PrismRover transfer file up to 8 MiB.",
  );
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let live = true;
    show(undefined);
    prepared(undefined);
    inspect(undefined);
    fail("");
    if (!readOnly)
      void host.call("thread.handoffStatus", { threadId }).then(
        (s) => {
          if (live) show(s);
        },
        (e) => {
          if (live) fail(String(e));
        },
      );
    return () => {
      live = false;
    };
  }, [host, threadId, readOnly, retry]);
  useEffect(() => {
    // A resume clears lockedAt and a replacement gets a new stamp. A delayed
    // snapshot must not undo our own freshly acknowledged export, so use the
    // push as invalidation and re-check the authoritative lease when needed.
    if (
      busy ||
      readOnly ||
      !status ||
      !lease ||
      (lease.lockedAt === status.lockedAt && lease.state === status.state)
    )
      return;
    let live = true;
    void host.call("thread.handoffStatus", { threadId }).then(
      (fresh) => {
        if (!live || running.current || fresh.threadId !== threadId) return;
        if (
          fresh.state !== status.state ||
          fresh.lockedAt !== status.lockedAt
        ) {
          show(fresh);
          prepared(undefined);
        }
      },
      () => {
        if (live && !running.current) {
          show(undefined);
          prepared(undefined);
          fail(zh ? "无法确认源会话的状态，请重试。" : "Could not verify the source session. Retry to refresh.");
        }
      },
    );
    return () => {
      live = false;
    };
  }, [lease, status, busy, host, threadId, readOnly, zh]);
  const run = async (fn: () => Promise<void>) => {
    if (!active() || running.current) return;
    running.current = true;
    setBusy(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      if (active()) {
        fail(e instanceof Error ? e.message : String(e));
        try {
          const s = await host.call("thread.handoffStatus", { threadId });
          if (active()) {
            show(s);
            if (
              s.state !== "locked_read_only" ||
              s.lockedAt !== status?.lockedAt
            )
              prepared(undefined);
          }
        } catch {
          if (active()) {
            prepared(undefined);
            show(undefined);
          }
        }
      }
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  const load = async (read: () => Promise<string>) => {
    if (!active() || busy) return;
    setReading(true);
    inspect(undefined);
    await run(async () => {
      const result = inspectTransfer(await read());
      if (!result) throw Error(invalid);
      if (active()) inspect(result);
    });
    if (active()) setReading(false);
  };
  const settle = (markTransferred: boolean) =>
    run(async () => {
      if (!status) return;
      const next = await host.call("thread.handoffAbort", {
        threadId,
        lockedAt: status.lockedAt,
        markTransferred,
      });
      if (active()) {
        prepared(undefined);
        show(next);
      }
    });
  const make = () =>
    run(async () => {
      const { bundle } = await host.call("thread.handoffExport", {
        threadId,
        includeGitChanges: canTransferFiles && files,
      });
      const lease = await host.call("thread.handoffStatus", { threadId });
      if (!active()) return;
      show(lease);
      if (
        lease.threadId !== threadId ||
        lease.state !== "locked_read_only" ||
        lease.lockedAt !== bundle.exportedAt
      )
        throw Error(
          t(
            "源会话状态已改变，请刷新。",
            "The source session changed. Refresh and retry.",
          ),
        );
      prepared(bundle);
    });
  const verifyOutput = async (bundle: Bundle) => {
    const live = await host.call("thread.handoffStatus", { threadId });
    if (
      !active() ||
      live.threadId !== threadId ||
      live.state !== "locked_read_only" ||
      live.lockedAt !== bundle.exportedAt ||
      (bundle.gitBundle && !current().canManageAgents)
    ) {
      prepared(undefined);
      throw Error(
        t(
          "源会话已恢复或迁移状态已变化，请重新准备。",
          "The transfer changed. Prepare a fresh file.",
        ),
      );
    }
  };
  const accept = () =>
    run(async () => {
      if (!input || !target || !repo || (input.gitBundle && !canTransferFiles))
        return;
      const result = await host.call("thread.handoffImport", {
        repoId: repo.id,
        worktreeId: target.id,
        bundle: input,
        ...(input.gitBundle ? { confirmGit: input.checksumSha256 } : {}),
      });
      if (!active()) return;
      inspect(undefined);
      await current().refreshAll();
      if (!active()) return;
      current().setModal("handoffOpen", false);
      await current().selectThread(result.thread.id);
      if (
        current().transport !== host ||
        current().activeThreadId !== result.thread.id
      )
        return;
      if (input.gitBundle) current().openToolTab("diff");
      current().showToast(
        result.replayed
          ? t(
              "已打开此前导入的会话。",
              "Opened the previously imported session.",
            )
          : input.gitBundle
            ? t(
                "已在独立工作树中打开，请审查变更。",
                "Review the changes in the new checkout.",
              )
            : t(
                "已导入为独立会话，请确认助手与权限。",
                "Imported a new session. Review its assistant and access.",
              ),
        "success",
      );
    });
  if (readOnly)
    return (
      <p className="text-xs">
        {t(
          "只读设备可查看会话，无法进行迁移。",
          "View-only devices cannot transfer sessions.",
        )}
      </p>
    );
  const locked =
    status?.state === "locked_read_only" || status?.state === "transferred";
  const draining = status?.state === "draining_turn";
  const source = importing ? input : output;
  return (
    <section
      data-testid="peer-transfer"
      className="peer-transfer"
      onPaste={(e) => {
        if (importing && !busy) {
          e.preventDefault();
          const raw = e.clipboardData.getData("text/plain");
          void load(async () => raw);
        }
      }}
    >
      <div className="transfer-modes">
        {[false, true].map((value) => (
          <Action
            type="button"
            key={String(value)}
            disabled={busy}
            aria-pressed={importing === value}
            onClick={() => {
              switchMode(value);
              fail("");
            }}
          >
            {value
              ? t("导入到此处", "Import here")
              : t("从此处导出", "Export from here")}
          </Action>
        ))}
      </div>
      {importing ? (
        <div className="transfer-body">
          <p>
            {t(
              "从可信来源选择文件或粘贴迁移包。将创建独立会话，保留原稿。",
              "Select or paste a trusted transfer. Your existing session stays intact.",
            )}
          </p>
          <div className="transfer-row">
            <input
              hidden
              ref={pick}
              type="file"
              accept=".json,application/json"
              aria-label={t("迁移包文件", "Transfer file")}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file)
                  void load(async () => {
                    if (file.size > handoffLimit) throw Error(invalid);
                    return file.text();
                  });
              }}
            />
            <Action
              type="button"
              disabled={busy}
              onClick={() => pick.current?.click()}
            >
              <FileUp size={15} />
              {t("选择文件", "Choose file")}
            </Action>
            <Action
              type="button"
              disabled={busy}
              onClick={() => void load(() => platform.clipboard.readText())}
            >
              <ClipboardPaste size={15} />
              {t("粘贴迁移包", "Paste transfer")}
            </Action>
          </div>
          {input && (
            <div className="transfer-preview">
              <strong>{input.thread.title}</strong>
              <p>
                {input.sourceNode} <ArrowRight size={14} /> {repo?.name} /{" "}
                {target?.name}
              </p>
              <p>
                {input.events.length} {t("条记录", "entries")} ·{" "}
                {input.gitBundle
                  ? t("包含文件改动", "Includes files")
                  : t("仅对话", "Conversation only")}{" "}
                · {t("请求审核", "Request review")}
              </p>
            </div>
          )}
          {input?.gitBundle && (
            <>
              <GitPreview git={input.gitBundle} zh={zh} />
              <p>
                {canTransferFiles
                  ? t(
                      "仅在基准提交一致时创建独立工作树，导入后打开变更审查。原工作区保持不变。",
                      "A matching base commit is required. Review changes in a new worktree. The original stays untouched.",
                    )
                  : t(
                      "请在目标主机的 Git 项目中确认文件迁移。",
                      "Confirm this transfer in a Git project on the destination host.",
                    )}
              </p>
            </>
          )}
          <div className="transfer-row end">
            <Action
              type="button"
              className="transfer-primary"
              disabled={
                busy ||
                !input ||
                !target ||
                !repo ||
                (!!input.gitBundle && !canTransferFiles)
              }
              onClick={() => void accept()}
            >
              {input?.gitBundle
                ? t("创建工作树并审查", "Create worktree and review")
                : t("导入新会话", "Import session")}
            </Action>
          </div>
        </div>
      ) : (
        <div className="transfer-body">
          <div className="transfer-preview">
            <strong>
              <MessagesSquare size={16} />
              {thread.title}
            </strong>
            <p>
              {t(
                "导出最近的对话与摘要。仅向可信设备传递，发送前请检查敏感信息。",
                "Exports recent conversation text and its summary. Check for sensitive information before sharing.",
              )}
            </p>
          </div>
          {locked || draining ? (
            <>
              <strong role="status">
                <LockKeyhole size={14} />
                {draining
                  ? t(
                      "等待助手完成，请在结束后重试",
                      "Waiting for the assistant. Retry after it finishes.",
                    )
                  : status?.state === "transferred"
                    ? t(
                        "已完成迁移，本机保持只读",
                        "Transferred. The source remains read-only.",
                      )
                    : t("本机会话已锁定", "Source session locked")}
              </strong>
              <p>
                {t(
                  "在本机继续会解除源会话的锁，两份对话将独立更新。",
                  "Resume here to unlock the source. The two conversations will evolve independently.",
                )}
              </p>
              {output?.gitBundle && (
                <GitPreview git={output.gitBundle} zh={zh} />
              )}
              {output && (
                <div className="transfer-row">
                  <Action
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await verifyOutput(output);
                        await save(output);
                      })
                    }
                  >
                    <Download size={14} />
                    {t("保存文件", "Save file")}
                  </Action>
                  <Action
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await verifyOutput(output);
                        await platform.clipboard.writeText(
                          JSON.stringify(output),
                        );
                        if (active())
                          current().showToast(
                            t("已复制迁移包", "Transfer copied"),
                            "success",
                          );
                      })
                    }
                  >
                    <Copy size={14} />
                    {t("复制迁移包", "Copy transfer")}
                  </Action>
                </div>
              )}
              <div className="transfer-row end">
                <Action
                  type="button"
                  disabled={busy}
                  onClick={() => void settle(false)}
                >
                  <Unlock size={14} />
                  {t("在本机继续", "Resume here")}
                </Action>
                {status?.state === "locked_read_only" && (
                  <Action
                    type="button"
                    disabled={busy}
                    onClick={() => void settle(true)}
                  >
                    <Check size={14} />
                    {t("标记已迁移", "Mark transferred")}
                  </Action>
                )}
              </div>
            </>
          ) : (
            <p>
              {t(
                "导出后本机会话只读，随时可在这里恢复。",
                "The source becomes read-only. You can resume here anytime.",
              )}
            </p>
          )}
          {!locked && canTransferFiles && (
            <div className="transfer-file-option">
              <label>
                <Checkbox
                  wrapLabel={false}
                  checked={files}
                  disabled={busy}
                  onChange={(e) => includeFiles(e.target.checked)}
                />
                {t("包含未提交的 Git 改动", "Include uncommitted Git changes")}
              </label>
              {files && (
                <p>
                  {t(
                    "包含暂存、工作区和符合条件的新文件，排除共享目录和受保护路径。请检查内容。",
                    "Includes eligible staged, working and new files. Shared and protected paths are excluded. Check the contents before sharing.",
                  )}
                </p>
              )}
            </div>
          )}
          {!locked && (
            <div className="transfer-row end">
              <Action
                type="button"
                disabled={!status || busy || thread.status === "working"}
                className="transfer-primary"
                onClick={() => void make()}
              >
                {t("准备迁移包", "Prepare transfer")}
              </Action>
            </div>
          )}
        </div>
      )}
      {source && (
        <small>
          {t("文件摘要", "Checksum")} · {source.checksumSha256.slice(0, 16)}…
        </small>
      )}
      {reading && <p role="status">{t("正在读取…", "Reading…")}</p>}
      {error && (
        <div role="alert">
          {error}
          {!status && (
            <Action
              type="button"
              disabled={busy}
              onClick={() => check((n) => n + 1)}
            >
              {t("重试", "Retry")}
            </Action>
          )}
        </div>
      )}
    </section>
  );
}
