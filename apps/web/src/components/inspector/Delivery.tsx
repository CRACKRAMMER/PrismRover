import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  CheckCircle2,
  GitBranch,
  RefreshCw,
  Scale,
  Undo2,
} from "lucide-react";
import { Checkbox } from "@crackrammer/prism-design-react";
import { Action, Choice, Field } from "@/components/ui/Controls";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";
import type {
  RacingComposition,
  RacingSelection,
  RacingHunk,
  RacingSession,
  RacingComparison,
  RacingRestorePreview,
  RacingSnapshot,
  Worktree,
} from "@prism-rover/protocol";
import {
  canApply,
  chooseHunks,
  currentScore,
  fullSelection,
  groupsByFile,
  recommendedFiles,
  rankingCurrent,
  recoveryReason,
  toggleIds,
} from "./delivery.logic";
import { useVerificationReview } from "./VerificationReview";
import { ModelReview } from "./ModelReview";
import "./delivery.css";

function CandidateChecks({
  candidate,
  zh,
}: {
  candidate: RacingSession["candidates"][number];
  zh: boolean;
}) {
  const checks = useVerificationReview(
    candidate.worktreeId,
    candidate.threadId,
  );
  return (
    <>
      <Action
        type="button"
        onClick={checks.toggle}
        aria-expanded={!!checks.sheet}
      >
        <CheckCircle2 size={14} />
        {zh ? "检查此方案…" : "Review checks…"}
      </Action>
      {checks.sheet}
    </>
  );
}

export function useSnapshot(worktree?: Worktree) {
  const transport = useStore((s) => s.transport);
  const [refresh, reset] = useState(0);
  const [snapshot, set] = useState<RacingSnapshot>();
  const [paths, include] = useState<string[]>([]);
  const [error, fail] = useState("");
  const wt = worktree?.id,
    repo = worktree?.repoId;
  useEffect(() => {
    set(undefined);
    fail("");
    include([]);
    if (!wt || !repo) return;
    let current = true;
    void transport
      .call("racing.snapshot", { repoId: repo, worktreeId: wt })
      .then((result) => {
        if (current) {
          set(result);
          include(recommendedFiles(result));
        }
      })
      .catch((e) => {
        if (current) fail(String(e.message ?? e));
      });
    return () => {
      current = false;
    };
  }, [transport, wt, repo, refresh]);
  return {
    snapshot,
    paths,
    error,
    include,
    reload: () => reset((r) => r + 1),
    ready:
      !!snapshot &&
      snapshot.sourceId === wt &&
      (!!snapshot.head || paths.length > 0),
  };
}

export function SnapshotFiles({
  draft,
  zh,
}: {
  draft: ReturnType<typeof useSnapshot>;
  zh: boolean;
}) {
  const { snapshot, paths, include, error, reload } = draft;
  const title = zh ? "更新起点" : "Refresh starting point";
  return (
    <div className="race-origin">
      <div className="race-line">
        <GitBranch size={15} />
        <b>
          {snapshot
            ? snapshot.branch || (zh ? "文件夹" : "Folder")
            : zh
              ? "起点"
              : "Starting point"}
        </b>
        <span>{snapshot?.head.slice(0, 8)}</span>
        <Action type="button" aria-label={title} title={title} onClick={reload}>
          <RefreshCw size={14} />
        </Action>
      </div>
      {error && <p role="alert">{error}</p>}
      {snapshot && (
        <>
          {snapshot.paths.length > 0 ? (
            <details>
              <summary>
                {zh ? "包含本地修改" : "Include local changes"} · {paths.length}
                /{snapshot.paths.length}
              </summary>
              <p>
                {zh
                  ? "默认带入已跟踪文件的当前内容。请核对新增文件，避免包含隐私。"
                  : "Tracked files use the current contents. Check new files for sensitive data."}
              </p>
              <div className="race-files">
                {snapshot.paths.map((p) => (
                  <label key={p.path}>
                    <Checkbox
                      wrapLabel={false}
                      checked={paths.includes(p.path)}
                      onChange={() => include((x) => toggleIds(x, [p.path]))}
                    />
                    <span>{p.path}</span>
                    <small>
                      {p.deleted
                        ? zh
                          ? "删除"
                          : "deleted"
                        : p.tracked
                          ? zh
                            ? "修改"
                            : "edited"
                          : zh
                            ? "新增"
                            : "new"}
                    </small>
                  </label>
                ))}
              </div>
            </details>
          ) : (
            <span>{zh ? "当前提交，无额外文件" : "Current commit only"}</span>
          )}
          {snapshot.skipped > 0 && (
            <p>
              {zh
                ? "已排除共享、受保护或不支持的文件"
                : "Shared, protected or unsupported files excluded"}{" "}
              · {snapshot.skipped}
            </p>
          )}
          {!snapshot.head && !paths.length && (
            <p>
              {zh ? "选择要复制的文件" : "Select files for the isolated copies"}
            </p>
          )}
        </>
      )}
    </div>
  );
}

function Hunk({
  item: h,
  zh,
  checked,
  toggle,
  initiallyOpen = false,
}: {
  initiallyOpen?: boolean;
  item: RacingHunk;
  zh: boolean;
  checked?: boolean;
  toggle?: () => void;
}) {
  const [open, show] = useState(initiallyOpen);
  return (
    <div className="race-hunk">
      <div className="race-line">
        {toggle && (
          <Checkbox
            aria-label={(zh ? "选择 " : "Select ") + h.path + " L" + h.line}
            checked={!!checked}
            onChange={toggle}
          />
        )}
        <Action type="button" aria-expanded={open} onClick={() => show(!open)}>
          {h.kind === "edit"
            ? "L" + h.line
            : zh
              ? { add: "新增", mode: "权限", delete: "删除" }[h.kind]
              : h.kind}
          <span className="race-plus">+{h.additions}</span>
          <span className="race-minus">−{h.deletions}</span>
          <span>{open ? (zh ? "收起" : "Hide") : zh ? "查看" : "View"}</span>
        </Action>
      </div>
      {open && (
        <div className="race-code" tabIndex={0}>
          {h.removed && <pre className="race-minus">− {h.removed}</pre>}
          {h.inserted && <pre className="race-plus">+ {h.inserted}</pre>}
        </div>
      )}
    </div>
  );
}
function HunkList({
  items,
  zh,
  selection,
  toggle,
  initiallyOpen = false,
}: {
  initiallyOpen?: boolean;
  items: RacingHunk[];
  zh: boolean;
  selection?: string[];
  toggle?: (ids: string[]) => void;
}) {
  return (
    <div className="race-files">
      {groupsByFile(items).map(([path, hunks]) => {
        const ids = hunks.map((h) => h.id);
        const checked = ids.filter((id) => selection?.includes(id)).length;
        return (
          <div key={path} className="race-file">
            <label>
              {toggle && (
                <Checkbox
                  wrapLabel={false}
                  checked={checked === ids.length}
                  indeterminate={checked > 0 && checked < ids.length}
                  onChange={() => toggle(ids)}
                />
              )}
              <code>{path}</code>
            </label>
            {hunks.map((h) => (
              <Hunk
                key={h.id}
                zh={zh}
                item={h}
                initiallyOpen={initiallyOpen}
                checked={selection?.includes(h.id)}
                toggle={toggle ? () => toggle([h.id]) : undefined}
              />
            ))}
          </div>
        );
      })}
    </div>
  );
}

type Preview = { request: RacingSelection; plan: RacingComposition };

export function Delivery({ session }: { session: RacingSession }) {
  const zh = useStore((s) => s.locale === "zh");
  const transport = useStore((s) => s.transport);
  const worktrees = useStore((s) => s.worktrees);
  const threads = useStore((s) => s.threads);
  const control = useStore((s) => s.access === "control");
  const local = useStore((s) => s.canManageAgents);
  const profileId = useV2Store((s) => s.policyRules?.judgeProfileId);
  const [hideRecommendation, hide] = useState(false);
  const [review, compared] = useState<RacingComparison>();
  const [selection, select] = useState<string[]>([]);
  const [target, targeting] = useState("");
  const [preview, previewed] = useState<Preview>();
  const [newBranch, branch] = useState("");
  const [busy, loading] = useState(false);
  const [issue, fail] = useState("");
  const [restore, askRestore] = useState<RacingRestorePreview>();
  const [tick, reload] = useState(0);
  const op = useRef(0);
  const sessionId = session.id;
  const states = session.candidates.map((c) =>
    threads.find((t) => t.id === c.threadId),
  );
  const reports = useV2Store((s) =>
    session.candidates
      .map((c) => s.verificationReports[c.threadId]?.id)
      .join("|"),
  );
  const checking = useV2Store((s) => !!s.loading.verification);
  const version =
    reports + ":" + states.map((t) => t?.status + "." + t?.turnCount).join("|");
  const hasChoice = selection.length > 0;

  const active = () =>
    useStore.getState().transport === transport &&
    useStore.getState().access === "control";
  useEffect(() => {
    if (!restore) return;
    if (!local) {
      askRestore(undefined);
      return;
    }
    const timeout = window.setTimeout(
      () => {
        askRestore(undefined);
        fail(
          zh
            ? "恢复预览已过期，请重新预览。"
            : "Restore preview expired. Preview again.",
        );
      },
      Math.max(0, restore.expiresAt * 1000 - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [local, restore, zh]);
  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
  // Never replace a selection or confirmation in response to an unrelated turn.
  const watch = hasChoice || restore ? "frozen" : version;
  useEffect(() => {
    const current = ++op.current;
    if (!control) {
      compared(undefined);
      askRestore(undefined);
      select([]);
      previewed(undefined);
      return;
    }
    if (watch === "frozen") return;
    loading(true);
    void transport
      .call("racing.compare", { sessionId }, { timeoutMs: 90000 })
      .then((data) => {
        if (op.current !== current) return;
        compared(data);
        targeting((t) => t || data.sourceId);
      })
      .catch((e) => {
        if (op.current === current) {
          compared(undefined);
          fail(message(e));
        }
      })
      .finally(() => {
        if (op.current === current) loading(false);
      });
    return () => {
      op.current++;
    };
  }, [transport, control, sessionId, tick, watch]);
  const refresh = () => {
    select([]);
    previewed(undefined);
    askRestore(undefined);
    fail("");
    reload((n) => n + 1);
  };
  async function run(fn: () => Promise<void>, write = false) {
    if (busy || !control || !active()) return;
    loading(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      fail(message(e));
      if (write) {
        // A dropped response is not permission to retry.
        previewed(undefined);
        select([]);
        askRestore(undefined);
        reload((n) => n + 1);
        if (active()) void useStore.getState().refreshAll();
      }
    } finally {
      loading(false);
    }
  }
  const edit = (ids: string[]) => {
    previewed(undefined);
    select(ids);
    fail("");
    askRestore(undefined);
  };
  const targetList = worktrees.filter(
    (w) =>
      w.repoId === session.repoId &&
      !session.candidates.some((c) => c.worktreeId === w.id),
  );
  const label = (id: string) => {
    const w = worktrees.find((t) => t.id === id);
    return w?.branch || w?.name || id;
  };
  const chosen =
    review && targetList.some((w) => w.id === target)
      ? chooseHunks(sessionId, target, review, selection)
      : null;
  const ranked =
    !hideRecommendation &&
    !checking &&
    states.every((t) => !t || t.status === "idle") &&
    rankingCurrent(session.candidates, review);
  const recovery = review?.last;
  const canWrite =
    !recovery || ["applied", "recovered"].includes(recovery.receipt.status);
  function onMutation(wid: string) {
    if (!active()) return;
    refresh();
    const s = useStore.getState();
    void s.refreshWorktreeGit(wid, { forceDiff: true });
    void s.refreshAll();
  }
  const chooseTarget = (value: string) => {
    targeting(value);
    previewed(undefined);
    fail("");
    askRestore(undefined);
  };
  return (
    <div className="race-review" aria-busy={busy}>
      <div className="race-line">
        <strong>{zh ? "比较方案" : "Compare changes"}</strong>
        {control && (
          <Action
            type="button"
            className="race-end"
            disabled={busy}
            onClick={refresh}
          >
            <RefreshCw size={14} />
            {zh ? "重新比较" : "Refresh comparison"}
          </Action>
        )}
      </div>
      <p className="race-task">{session.prompt}</p>
      {control && (
        <p>
          {zh
            ? "组合多个方案的修改。保留所有副本，不自动提交。"
            : "Combine changes across candidates. All copies stay intact. Nothing is committed."}
        </p>
      )}
      {issue && <p role="alert">{issue}</p>}
      {recovery && (
        <div className="race-receipt">
          <b role="status">
            {recovery.receipt.status === "recovered"
              ? zh
                ? "已恢复原稿"
                : "Restored originals"
              : recovery.receipt.status === "applied"
                ? zh
                  ? "已写入"
                  : "Applied"
                : zh
                  ? "写入中断，请检查"
                  : "Interrupted, check files"}{" "}
            · {label(recovery.receipt.targetId)}
          </b>
          <p>{recovery.receipt.files.join(", ")}</p>
          {recovery.conflicts.length > 0 && (
            <p role="alert">
              {zh ? "有后续修改，不能自动恢复" : "Later edits prevent recovery"}{" "}
              · {recovery.conflicts.join(", ")}
            </p>
          )}
          {recovery.blocked && (
            <p role="alert">{recoveryReason(recovery.blocked, zh)}</p>
          )}
          {local &&
            control &&
            !recovery.blocked &&
            recovery.receipt.status !== "recovered" &&
            !recovery.conflicts.length && (
              <>
                {restore && (
                  <div className="race-preview race-restore-preview">
                    <b>
                      {zh ? "恢复预览" : "Restore preview"} ·{" "}
                      {restore.targetBranch || label(restore.targetId)}{" "}
                      {restore.head.slice(0, 8)}
                    </b>
                    <p>
                      {zh
                        ? "仅恢复本次写入的文件，保留暂存区。"
                        : "Restore only files written by this delivery. Keep the Git index."}
                    </p>
                    {!!restore.unchanged.length && (
                      <p>
                        {zh ? "保持原样" : "Unchanged"} ·{" "}
                        {restore.unchanged.join(", ")}
                      </p>
                    )}
                    {!!restore.hunks.length && (
                      <HunkList
                        key={restore.previewId}
                        items={restore.hunks}
                        initiallyOpen={restore.hunks.length <= 6}
                        zh={zh}
                      />
                    )}
                  </div>
                )}
                <div className="race-line">
                  {restore && (
                    <Action
                      type="button"
                      disabled={busy}
                      onClick={() => askRestore(undefined)}
                    >
                      {zh ? "取消" : "Cancel"}
                    </Action>
                  )}
                  <Action
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      restore
                        ? void run(async () => {
                            const result = await transport.call(
                              "racing.restore",
                              {
                                sessionId,
                                receiptId: recovery.receipt.id,
                                previewId: restore.previewId,
                                revision: restore.revision,
                                confirmed: true,
                              },
                              { timeoutMs: 90000 },
                            );
                            onMutation(result.receipt.targetId);
                          }, true)
                        : void run(async () => {
                            const data = await transport.call(
                              "racing.previewRestore",
                              { sessionId, receiptId: recovery.receipt.id },
                              { timeoutMs: 90000 },
                            );
                            if (
                              !active() ||
                              !useStore.getState().canManageAgents
                            )
                              return;
                            if (
                              data.receiptId !== recovery.receipt.id ||
                              data.targetId !== recovery.receipt.targetId
                            ) {
                              throw new Error(
                                zh
                                  ? "回执已更新，请刷新。"
                                  : "The receipt changed. Refresh first.",
                              );
                            }
                            edit([]);
                            askRestore(data);
                          }, true)
                    }
                  >
                    <Undo2 size={14} />
                    {restore
                      ? zh
                        ? "确认恢复"
                        : "Confirm restore"
                      : zh
                        ? "恢复写入前的内容"
                        : "Restore originals"}
                  </Action>
                </div>
              </>
            )}
        </div>
      )}
      <fieldset disabled={busy || checking} className="race-options">
        {session.candidates.map((candidate, i) => {
          const result = review?.results.find(
            (x) => x.worktreeId === candidate.worktreeId,
          );
          const chosenIds = result ? fullSelection(result) : [];
          const count =
            result?.hunks.filter((h) => selection.includes(h.id)).length || 0;
          const score = currentScore(candidate, result);
          const selected = candidate.threadId === session.winnerThreadId;
          const recommended =
            ranked && selected && session.status === "judged" && score != null;
          const blocked =
            !result ||
            result.verification === false ||
            !!result.verificationStale;
          const state = states[i]?.status || candidate.status;
          const title =
            String.fromCharCode(65 + i) +
            " · " +
            candidate.provider +
            (candidate.model ? " / " + candidate.model : "");
          return (
            <section
              className={"race-candidate" + (count ? " chosen" : "")}
              key={candidate.worktreeId}
              aria-label={title}
            >
              <div className="race-line">
                <Action
                  type="button"
                  className="race-link"
                  onClick={() =>
                    void useStore.getState().selectThread(candidate.threadId)
                  }
                >
                  <strong>{title}</strong>
                  <ArrowUpRight size={14} />
                </Action>
                {result && (
                  <b className="race-end">
                    {count}/{result.hunks.length}
                  </b>
                )}
              </div>
              <div className="race-line">
                {recommended && <span>{zh ? "推荐" : "Recommended"}</span>}
                {selected && session.status === "adopted" && (
                  <span>{zh ? "已选定" : "Selected"}</span>
                )}
                <span>
                  {score == null
                    ? zh
                      ? "未评分"
                      : "Not scored"
                    : (zh ? "得分 " : "Score ") + score.toFixed(1)}
                </span>
                {candidate.estimatedCostUsd != null &&
                  candidate.estimatedCostUsd > 0 && (
                    <span>{"$" + candidate.estimatedCostUsd.toFixed(4)}</span>
                  )}
                {!result ? (
                  <span>
                    {state}
                    {control &&
                      !busy &&
                      (zh ? " · 暂无法比较" : " · Unavailable")}
                  </span>
                ) : (
                  <>
                    <span
                      className={
                        result.verification === false ? "race-minus" : ""
                      }
                    >
                      {result.verificationStale
                        ? zh
                          ? "候选内容已变更，请重新验证"
                          : "Recheck this revision"
                        : result.verification == null
                          ? zh
                            ? "未验证"
                            : "Not verified"
                          : result.verification
                            ? zh
                              ? "验证通过"
                              : "Verified"
                            : zh
                              ? "验证失败"
                              : "Checks failed"}
                    </span>
                    {!!result.skipped && (
                      <span>
                        {zh ? "已排除" : "Skipped"} {result.skipped}
                      </span>
                    )}
                    {!result.hunks.length && (
                      <span>
                        {zh ? "没有可用修改" : "No available changes"}
                      </span>
                    )}
                    {!!chosenIds.length && (
                      <Action
                        className="race-end"
                        type="button"
                        onClick={() => edit(chosenIds)}
                      >
                        {zh ? "仅选此方案" : "Use only this candidate"}
                      </Action>
                    )}
                  </>
                )}
              </div>
              {control &&
                result?.canVerify &&
                !hasChoice &&
                !restore &&
                !!result.hunks.length && (
                  <CandidateChecks candidate={candidate} zh={zh} />
                )}
              {candidate.judgeNotes && score != null && (
                <p>{candidate.judgeNotes}</p>
              )}
              {!!result?.hunks.length && (
                <HunkList
                  items={result.hunks}
                  zh={zh}
                  selection={selection}
                  toggle={
                    blocked
                      ? undefined
                      : (ids) => edit(toggleIds(selection, ids))
                  }
                />
              )}
            </section>
          );
        })}
        {control &&
          !["adopted", "cancelled", "preparing"].includes(session.status) &&
          !hasChoice &&
          !restore && (
            <div className="race-line">
              <Action
                type="button"
                onClick={() =>
                  void run(async () => {
                    hide(true);
                    const result = await useV2Store
                      .getState()
                      .judgeRacing(sessionId);
                    if (result && active()) {
                      hide(false);
                      refresh();
                    }
                  })
                }
              >
                <Scale size={14} />
                {zh ? "按验证结果评分" : "Score verified results"}
              </Action>
              {local && profileId && (
                <ModelReview
                  key={[sessionId, profileId, version, tick].join(":")}
                  sessionId={sessionId}
                  profileId={profileId}
                  run={run}
                  onSubmit={() => hide(true)}
                  onResult={(applied) => {
                    hide(!applied);
                    reload((n) => n + 1);
                  }}
                />
              )}
            </div>
          )}
      </fieldset>

      {control && review && canWrite && !restore && (
        <fieldset disabled={busy} className="race-destination">
          <strong>{zh ? "写入目标" : "Destination"}</strong>
          <Choice
            value={target}
            aria-label={zh ? "写入目标" : "Destination"}
            disabled={busy}
            onChange={(e) => chooseTarget(e.target.value)}
          >
            {targetList.map((w) => (
              <option key={w.id} value={w.id}>
                {w.id === review.sourceId
                  ? zh
                    ? "原工作区 · "
                    : "Original · "
                  : ""}
                {label(w.id)}
              </option>
            ))}
          </Choice>
          <details>
            <summary>
              {review.head
                ? zh
                  ? "从同一起点创建分支"
                  : "Create branch from starting point"
                : zh
                  ? "创建目标副本"
                  : "Create target copy"}
            </summary>
            <div className="race-line">
              <Field
                placeholder={
                  review.head
                    ? zh
                      ? "新分支名"
                      : "New branch name"
                    : zh
                      ? "名称"
                      : "Name"
                }
                value={newBranch}
                onChange={(e) => branch(e.target.value)}
              />
              <Action
                type="button"
                disabled={!newBranch.trim()}
                onClick={() =>
                  void run(async () => {
                    const { worktree } = await transport.call(
                      "racing.prepareTarget",
                      { sessionId, branch: newBranch.trim() },
                      { timeoutMs: 90000 },
                    );
                    if (!active()) return;
                    await useStore.getState().refreshAll();
                    chooseTarget(worktree.id);
                    branch("");
                  })
                }
              >
                {zh ? "创建并选择" : "Create & select"}
              </Action>
            </div>
          </details>
          {preview && (
            <div className="race-preview">
              <b>
                {zh ? "写入预览" : "Preview"} ·{" "}
                {preview.plan.targetBranch || label(target)}
              </b>
              {preview.plan.conflicts.length > 0 && (
                <p role="alert">
                  {zh ? "存在冲突，没有写入" : "Conflicts, no files written"} ·{" "}
                  {preview.plan.conflicts.join(", ")}
                </p>
              )}
              {!preview.plan.hunks.length && !preview.plan.conflicts.length && (
                <p>{zh ? "已包含所选修改" : "Already up to date"}</p>
              )}
              {preview.plan.hunks.length > 0 && (
                <>
                  <HunkList items={preview.plan.hunks} zh={zh} />
                  {preview.plan.conflicts.length === 0 && (
                    <div className="race-verification">
                      <p role="status">
                        {
                          {
                            structural: zh
                              ? "已核对来源、暂存区和文本。未配置项目测试。"
                              : "Checked source, index and text. No project tests configured.",
                            approval_required: zh
                              ? "核对项目命令后，在临时副本中运行一次。"
                              : "Review these project commands before running once on a temporary copy.",
                            denied: zh
                              ? "项目检查未通过安全策略。"
                              : "Project checks are blocked by policy.",
                            local_required: zh
                              ? "请在主机上预览和验证这组修改。"
                              : "Preview and verify this selection on the host.",
                            unavailable: zh
                              ? "无法安全运行所需的验证。"
                              : "Required checks cannot run safely.",
                            failed: zh
                              ? "检查失败，未写入。"
                              : "Checks failed. No files written.",
                            passed: zh
                              ? "所需检查已通过。"
                              : "Required checks passed.",
                          }[preview.plan.validation.status]
                        }
                      </p>
                      {preview.plan.validation.checks.map(
                        (c, i) =>
                          c.command && (
                            <div key={i}>
                              <span>
                                {c.name} ·{" "}
                                {c.required
                                  ? zh
                                    ? "必需"
                                    : "required"
                                  : zh
                                    ? "可选"
                                    : "optional"}
                              </span>
                              <code dir="ltr">{c.command}</code>
                              {c.durationMs != null && (
                                <span>
                                  {c.exitCode === null
                                    ? zh
                                      ? "不可用"
                                      : "unavailable"
                                    : "exit " + c.exitCode}{" "}
                                  · {c.durationMs} ms
                                </span>
                              )}
                            </div>
                          ),
                      )}
                      {preview.plan.validation.status ===
                        "approval_required" && (
                        <Action
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              const validation = await transport.call(
                                "racing.verify",
                                {
                                  ...preview.request,
                                  previewId: preview.plan.previewId,
                                  revision: preview.plan.revision,
                                  confirmed: true,
                                },
                                { timeoutMs: 180000 },
                              );
                              previewed({
                                request: preview.request,
                                plan: { ...preview.plan, validation },
                              });
                            })
                          }
                        >
                          {zh ? "允许并验证一次" : "Approve & verify once"}
                        </Action>
                      )}
                      <small>
                        {zh ? "此预览有效至 " : "Preview valid until "}
                        {new Date(
                          preview.plan.expiresAt * 1000,
                        ).toLocaleTimeString()}
                      </small>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
          <div className="race-line race-bottom">
            <span>
              {selection.length} {zh ? "个片段" : "selected"}
            </span>
            {selection.length > 0 && (
              <Action type="button" onClick={() => edit([])}>
                {zh ? "重置" : "Reset"}
              </Action>
            )}
            {preview && chosen && canApply(preview.plan, preview.request) ? (
              <Action
                type="button"
                className="race-apply race-end"
                onClick={() =>
                  void run(async () => {
                    const result = await transport.call(
                      "racing.deliver",
                      {
                        ...preview.request,
                        revision: preview.plan.revision,
                        previewId: preview.plan.previewId,
                        confirmed: true,
                      },
                      { timeoutMs: 90000 },
                    );
                    onMutation(result.targetId);
                  }, true)
                }
              >
                <CheckCircle2 size={14} />
                {zh ? "确认写入" : "Apply changes"}
              </Action>
            ) : (
              <Action
                type="button"
                className="race-apply race-end"
                disabled={!chosen}
                onClick={() => {
                  if (chosen)
                    void run(async () => {
                      const plan = await transport.call(
                        "racing.compose",
                        chosen,
                        { timeoutMs: 90000 },
                      );
                      previewed({ request: chosen, plan });
                    });
                }}
              >
                {zh ? "预览组合" : "Preview changes"}
              </Action>
            )}
          </div>
        </fieldset>
      )}
    </div>
  );
}
