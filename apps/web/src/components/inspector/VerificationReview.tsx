import { useEffect, useRef, useState } from "react";
import { ListChecks, Play, RefreshCw } from "lucide-react";
import type { RpcResult } from "@prism-rover/protocol";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";
import { Action } from "@/components/ui/Controls";

export function useVerificationReview(
  worktreeId?: string | null,
  threadId?: string | null,
) {
  const transport = useWorkbenchStore((s) => s.transport);
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const access = useWorkbenchStore((s) => s.access);
  const [open, setOpen] = useState(false);
  useEffect(
    () => setOpen(false),
    [worktreeId, threadId, host, access, transport],
  );
  return {
    toggle: () => setOpen((current) => !current),
    sheet:
      open && worktreeId && access === "control" ? (
        <VerificationReview
          key={JSON.stringify([host, worktreeId, threadId])}
          worktreeId={worktreeId}
          threadId={threadId ?? undefined}
          close={() => setOpen(false)}
        />
      ) : null,
  };
}

// A ticket is issued only for this specific preview and discarded on close.
// Do not save it in the workbench, activity log, draft, or local storage.
function VerificationReview({
  worktreeId,
  threadId,
  close,
}: {
  worktreeId: string;
  threadId?: string;
  close: () => void;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const transport = useWorkbenchStore((s) => s.transport);
  const workspace = useWorkbenchStore((s) =>
    s.worktrees.find((w) => w.id === worktreeId),
  );
  const busy = useV2Store((s) => !!s.loading.verification);
  const run = useV2Store((s) => s.runVerification);
  const [preview, setPreview] = useState<RpcResult<"verification.preview">>();
  const [message, error] = useState("");
  const [retry, setRetry] = useState(0);
  const used = useRef(false);
  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    setPreview(undefined);
    error("");
    void transport.call("verification.preview", { worktreeId, threadId }).then(
      (result) => {
        if (!live) return;
        setPreview(result);
        timer = window.setTimeout(() => {
          setPreview(undefined);
          error(
            zh
              ? "确认已过期，请重新检查命令。"
              : "Preview expired. Review the commands again.",
          );
        }, 115000);
      },
      (err) => {
        if (live) error(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [transport, worktreeId, threadId, retry, zh]);
  return (
    <section
      className="mx-2 my-1 max-h-[45vh] shrink-0 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 pt-3 text-xs text-[var(--text-primary)]"
      aria-label={zh ? "检查验证命令" : "Review verification commands"}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          close();
        }
      }}
    >
      <div className="flex items-center gap-2 font-semibold">
        <ListChecks size={15} />
        {zh ? "检查将要执行的命令" : "Review commands before running"}
      </div>
      <p className="my-1 break-words text-[var(--text-secondary)]">
        {zh
          ? "以下命令来自项目 prover.yaml，将在主机工作树中运行，可能修改文件或访问网络。"
          : "Commands from prover.yaml will run on the host. They may edit files or access the network."}
      </p>
      <p className="mb-2 break-all font-mono text-[11px]">
        {workspace?.path ?? worktreeId}
      </p>
      {preview?.checks.map((c, i) => (
        <div
          key={i}
          className="mt-2 border-t border-[var(--border-subtle)] pt-2"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-1">
            <span className="break-all font-medium">
              {c.name || "#" + (i + 1)}
            </span>
            <span className="text-[var(--text-secondary)]">
              {c.required
                ? zh
                  ? "必需"
                  : "Required"
                : zh
                  ? "可选"
                  : "Optional"}{" "}
              · {c.timeoutSec}s
            </span>
          </div>
          <pre
            dir="ltr"
            className="my-1.5 whitespace-pre-wrap break-all rounded-lg bg-[var(--bg-canvas)] p-2 font-mono text-[12px] select-text"
          >
            {c.command}
          </pre>
        </div>
      ))}
      {message ? (
        <p className="py-2 text-[var(--accent-amber)]" role="alert">
          {message}
        </p>
      ) : !preview ? (
        <p role="status">{zh ? "读取命令中…" : "Reading commands…"}</p>
      ) : null}
      <footer className="sticky bottom-0 mt-1 flex flex-wrap justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] py-2">
        <Action
          type="button"
          className="rounded-lg px-3 py-1.5 hover:bg-[var(--bg-hover)]"
          onClick={close}
        >
          {zh ? "取消" : "Cancel"}
        </Action>
        {message ? (
          <Action
            type="button"
            className="inline-flex items-center gap-2 rounded-lg border px-3 py-1.5"
            onClick={() => setRetry((v) => v + 1)}
          >
            <RefreshCw size={13} />
            {zh ? "重新检查" : "Review again"}
          </Action>
        ) : (
          <Action
            type="button"
            disabled={busy || !preview?.checks.length}
            onClick={() => {
              if (
                !preview ||
                used.current ||
                useWorkbenchStore.getState().transport !== transport
              )
                return;
              used.current = true;
              close();
              void run(worktreeId, threadId, preview.ticket);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 font-semibold text-[var(--btn-primary-fg)] disabled:opacity-50"
          >
            <Play size={13} />
            {zh ? "仅运行本次" : "Run once"}
          </Action>
        )}
      </footer>
    </section>
  );
}
