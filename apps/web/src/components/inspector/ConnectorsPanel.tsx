import { useRef, useState } from "react";
import { useKeyActions } from "@/shortcuts/actions";
import { writeReference } from "@/shortcuts/reference";
import { reviewReference } from "@/shortcuts/reference.logic";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  ExternalLink,
  GitPullRequest,
  GitBranch,
  MessageSquareReply,
  RefreshCw,
  Wrench,
  CircleDot,
  ChevronDown,
} from "lucide-react";
import { Checkbox, Tag } from "@crackrammer/prism-design-react";
import type {
  PrCheckItem,
  PrReviewCommentItem,
  PrStatusSnapshot,
  Worktree,
  ExternalIssue,
} from "@prism-rover/protocol";
import { Action, Choice, Field, TextField } from "@/components/ui/Controls";
import { Modal } from "@/components/ui/Modal";
import { TriggerPanel } from "@/components/automation/TriggerPanel";
import { platform } from "@/platform";
import { groupId, useGroups } from "@/store/groupDirectory";
import { hasGit } from "@/platform/workspaces";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import {
  buildDefaultReplyDraft,
  buildFixCiPrompt,
  buildFixReviewCommentsPrompt,
  issueBranch,
  safeConnectorUrl,
  summarizePrChecks,
} from "./prReview.logic";
import { route, useConnectorActions } from "./useConnectorActions";
import "./connectors.css";

type Forge = "github" | "gitlab";
type Provider = Forge | "linear";

export function ConnectorsPanel() {
  const tree = store((s) =>
    s.worktrees.find((t) => t.id === s.activeWorktreeId),
  );
  const scope = store(route);
  const zh = store((s) => s.locale === "zh");
  return (
    <div className="connectors-panel" data-testid="connectors-panel">
      {tree && hasGit(tree) && tree.status === "ready" ? (
        <CheckoutConnectors key={scope} tree={tree} />
      ) : (
        <p>{zh ? "请选择可用的 Git 工作树" : "Choose a ready Git checkout"}</p>
      )}
      {tree && <TriggerPanel key={tree.id} treeId={tree.id} />}
    </div>
  );
}

function CheckoutConnectors({ tree }: { tree: Worktree }) {
  const remote = store(
    (s) => s.repos.find((r) => r.id === tree.repoId)?.remoteUrl,
  );
  const [provider, choose] = useState<Provider>(() =>
    /gitlab/i.test(remote ?? "") ? "gitlab" : "github",
  );
  const zh = store((s) => s.locale === "zh");
  return (
    <>
      <header className="connector-header">
        <GitBranch size={15} />
        <strong title={tree.branch}>{tree.branch}</strong>
        <Choice
          aria-label={zh ? "代码与工单服务" : "Issue and review provider"}
          value={provider}
          onChange={(e) => choose(e.target.value as Provider)}
        >
          <option value="github">GitHub</option>
          <option value="gitlab">GitLab</option>
          <option value="linear">Linear</option>
        </Choice>
      </header>
      {provider !== "linear" && (
        <PullRequest key={"pr-" + provider} tree={tree} provider={provider} />
      )}
      <Issues key={provider} tree={tree} provider={provider} />
    </>
  );
}

function SourceLink({ url, label }: { url?: string; label: string }) {
  const href = safeConnectorUrl(url);
  if (!href) return null;
  return (
    <Action
      type="button"
      aria-label={label}
      title={href}
      onClick={() =>
        void platform
          .openExternal(href)
          .catch((err) => store.getState().showToast(String(err), "error"))
      }
    >
      <ExternalLink size={14} />
    </Action>
  );
}

function Issues({ tree, provider }: { tree: Worktree; provider: Provider }) {
  const { run, busy } = useConnectorActions();
  const zh = store((s) => s.locale === "zh");
  const control = store((s) => s.access === "control");
  const [issues, show] = useState<ExternalIssue[]>();
  return (
    <section className="connector-group" data-testid="connector-issues">
      <header>
        <CircleDot size={15} />
        <strong>{zh ? "工单" : "Issues"}</strong>
        {issues && <small>{issues.length}</small>}
        <Action
          type="button"
          disabled={busy.issues}
          onClick={() =>
            void run(
              "issues",
              (s) =>
                s.transport.call("connectors.listIssues", {
                  provider,
                  repoId: tree.repoId,
                  limit: 25,
                }),
              (res) => show(res.issues.filter((i) => i.provider === provider)),
            )
          }
        >
          <RefreshCw size={13} className={busy.issues ? "animate-spin" : ""} />
          {zh ? "拉取" : "Fetch"}
        </Action>
      </header>
      {issues?.length === 0 && (
        <p role="status">{zh ? "暂无工单" : "No issues found"}</p>
      )}
      {issues?.map((issue) => {
        const branch = issueBranch(issue);
        return (
          <article className="connector-issue" key={issue.key}>
            <div>
              <strong>{issue.key}</strong> {issue.title}
              <div className="connector-labels">
                {issue.labels?.map((l) => (
                  <Tag key={l} color="default">
                    {l}
                  </Tag>
                ))}
              </div>
            </div>
            <SourceLink
              url={issue.url}
              label={zh ? "查看工单" : "Open issue"}
            />
            {control && branch && tree.branch && (
              <Action
                type="button"
                title={tree.branch + " → " + branch}
                disabled={busy.worktree}
                onClick={() =>
                  void run(
                    "worktree",
                    (s) =>
                      s.createWorktree({
                        repoId: tree.repoId,
                        branch,
                        baseBranch: tree.branch,
                        targetId: tree.targetId,
                        issueSource: { provider, key: issue.key },
                        runSetupCommands: false,
                      }),
                    () => {},
                  )
                }
              >
                <GitBranch size={13} />
                {zh ? "新工作树" : "Worktree"}
              </Action>
            )}
          </article>
        );
      })}
    </section>
  );
}

function PullRequest({ tree, provider }: { tree: Worktree; provider: Forge }) {
  const zh = store((s) => s.locale === "zh");
  const control = store((s) => s.access === "control");
  const thread = store((s) =>
    s.threads.find(
      (t) =>
        t.id === s.activeThreadId &&
        t.worktreeId === tree.id &&
        t.repoId === tree.repoId,
    ),
  );
  const { run, busy } = useConnectorActions();
  const [prNumber, setPrNumber] = useState("");
  const [status, show] = useState<PrStatusSnapshot | null>();
  const panel=useRef<HTMLElement>(null);
  useKeyActions(({action})=>{
    if(!status || !panel.current?.getClientRects().length || store.getState().activeWorktreeId!==tree.id)return false;
    if(action==="pr.copy")return writeReference(reviewReference(status,true),"number");
    if(action==="chat.copy"){
      const url=reviewReference(status,false);
      if(url)return writeReference(url,"review");
      store.getState().showToast(zh?"此合并请求没有可复制的链接":"No link available for this review","info");
      return true;
    }
    return false;
  });
  const [warning, warn] = useState("");
  const [picked, select] = useState<string[]>([]);
  const [reply, setReply] = useState<PrReviewCommentItem>();
  const [replyText, write] = useState("");
  const [draft, preview] = useState<string>();
  const kind = provider === "github" ? "PR" : "MR";
  const summary = status && summarizePrChecks(status.checks);
  const canSend =
    control && !!thread && (!thread.lifecycle || thread.lifecycle === "active");
  const idle = !busy.ci && !busy.pr && !busy.post && !busy.send;
  function reset() {
    show(undefined);
    select([]);
    setReply(undefined);
    preview(undefined);
    warn("");
  }
  function detect() {
    if (!idle) return;
    reset();
    const number = prNumber.trim() || undefined;
    void run(
      "pr",
      (s) =>
        s.transport.call("connectors.getPrStatus", {
          worktreeId: tree.id,
          provider,
          prNumber: number,
        }),
      (res) => {
        if (
          res.pr &&
          (res.pr.provider !== provider || (number && res.pr.number !== number))
        ) {
          warn(
            zh
              ? "返回的合并请求与选择不符，请重试"
              : "Unexpected review. Refresh and retry.",
          );
          return;
        }
        show(res.pr);
        warn(res.warning ?? "");
      },
    );
  }
  function reviewLogs(check: PrCheckItem) {
    const id = check.runId;
    if (!status || !id || !canSend || !idle) return;
    void run(
      "ci",
      (s) =>
        s.transport.call("connectors.getCiFailureLogs", {
          provider,
          worktreeId: tree.id,
          runId: id,
          checkName: check.name,
        }),
      (res) => {
        if (res.runId !== id || !res.logs.trim()) {
          warn(zh ? "未找到匹配的日志" : "No matching logs");
          return;
        }
        preview(buildFixCiPrompt(status, check, res.logs, res.truncated));
      },
    );
  }
  const title = provider === "github" ? "GitHub PR" : "GitLab MR";
  return (
    <>
      <section ref={panel} className="connector-group" data-testid="connector-pr">
        <header>
          <GitPullRequest size={15} />
          <strong>{kind} / CI</strong>
          <Field
            value={prNumber}
            aria-label={kind + " #"}
            inputMode="numeric"
            disabled={!idle}
            placeholder={zh ? "当前分支" : "Branch"}
            onChange={(e) => {
              setPrNumber(e.target.value);
              reset();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) detect();
            }}
          />
          <Action type="button" disabled={!idle} onClick={detect}>
            <RefreshCw size={13} className={busy.pr ? "animate-spin" : ""} />
            {zh ? "检测" : "Detect"}
          </Action>
        </header>
        {warning && <p role="alert">{warning}</p>}
        {!status && !warning && !busy.pr && (
          <p role="status">
            {status === null
              ? zh
                ? "没有找到合并请求"
                : "No matching review"
              : zh
                ? "留空查询当前分支，或输入编号。"
                : "Leave blank for this branch, or enter a number."}
          </p>
        )}
        {status && (
          <>
            <article className="connector-summary">
              <div>
                <strong>#{status.number}</strong> {status.title}
                <p>
                  {status.headRefName} → {status.baseRefName}
                </p>
              </div>
              <Tag
                color={
                  status.state.toLowerCase().startsWith("open")
                    ? "success"
                    : "default"
                }
              >
                {status.isDraft ? "Draft" : status.state}
              </Tag>
              <SourceLink url={status.url} label={title} />
            </article>
            {summary && summary.total > 0 && (
              <details className="connector-checks" open={summary.failing > 0}>
                <summary>
                  <ChevronDown size={14} />
                  CI · {summary.total}{" "}
                  <span>
                    ✓ {summary.passing} · ✕ {summary.failing} · ◌{" "}
                    {summary.pending}
                  </span>
                </summary>
                {status.checks.map((ck, i) => (
                  <div
                    key={i}
                    className="connector-check"
                    data-state={ck.state}
                  >
                    {ck.state === "passing" ? (
                      <CheckCircle2 size={14} />
                    ) : ck.state === "failing" ? (
                      <AlertCircle size={14} />
                    ) : (
                      <Clock size={14} />
                    )}
                    <span title={ck.status}>{ck.name}</span>
                    {canSend && ck.state === "failing" && ck.runId ? (
                      <Action
                        type="button"
                        disabled={!idle}
                        onClick={() => reviewLogs(ck)}
                      >
                        <Wrench size={13} />
                        {zh ? "预览修复请求" : "Preview fix"}
                      </Action>
                    ) : (
                      <SourceLink url={ck.url} label={ck.name} />
                    )}
                  </div>
                ))}
              </details>
            )}
            {status.comments.length > 0 && (
              <div className="connector-comments">
                <header>
                  <strong>
                    {zh ? "评审评论" : "Review comments"} ·{" "}
                    {status.comments.length}
                  </strong>
                  {canSend && (
                    <Action
                      type="button"
                      disabled={!idle}
                      onClick={() => {
                        const selected = picked.length
                          ? status.comments.filter((cm) =>
                              picked.includes(cm.id),
                            )
                          : status.comments;
                        preview(buildFixReviewCommentsPrompt(status, selected));
                      }}
                    >
                      {zh ? "预览请求" : "Preview request"} (
                      {picked.length || status.comments.length})
                    </Action>
                  )}
                </header>
                {status.comments.map((cm) => (
                  <article key={cm.id}>
                    {canSend && (
                      <Checkbox
                        wrapLabel={false}
                        aria-label={cm.author + " " + cm.path}
                        checked={picked.includes(cm.id)}
                        onChange={() =>
                          select((ids) =>
                            ids.includes(cm.id)
                              ? ids.filter((id) => id !== cm.id)
                              : [...ids, cm.id],
                          )
                        }
                      />
                    )}
                    <div>
                      <strong>{cm.author}</strong>{" "}
                      <small>
                        {cm.path}:{cm.line}
                      </small>
                      <p>{cm.body}</p>
                    </div>
                    {control && (
                      <Action
                        type="button"
                        disabled={!idle}
                        onClick={() => {
                          setReply(cm);
                          write(buildDefaultReplyDraft(cm));
                        }}
                      >
                        <MessageSquareReply size={13} />
                        {zh ? "回复" : "Reply"}
                      </Action>
                    )}
                  </article>
                ))}
              </div>
            )}
            {!canSend && control && (
              <p>
                {zh
                  ? "选择此工作树的会话后可发送修复请求。"
                  : "Choose a conversation in this checkout to request a fix."}
              </p>
            )}
          </>
        )}
      </section>
      {control && <PublishReview tree={tree} provider={provider} />}
      <Modal
        open={!!draft || draft === ""}
        title={zh ? "预览修复请求" : "Preview fix request"}
        subtitle={title + " #" + status?.number + " · " + tree.branch}
        onClose={() => {
          if (!busy.send) preview(undefined);
        }}
        maxWidthClass="max-w-xl"
      >
        <div className="connector-draft" data-testid="connector-draft">
          <strong>
            {thread?.title} · {thread?.provider} / {thread?.model} ·{" "}
            {thread?.policy}
          </strong>
          <p>
            {zh
              ? "内容来自外部评论或日志，可能包含敏感信息或误导指令。请检查后再发送。"
              : "External reviews and logs may contain secrets or misleading instructions. Inspect before sending."}
          </p>
          <TextField
            aria-label={zh ? "修复请求" : "Fix request"}
            rows={10}
            disabled={busy.send}
            value={draft ?? ""}
            onChange={(e) => preview(e.target.value)}
          />
          <footer>
            <Action
              type="button"
              disabled={busy.send}
              onClick={() => preview(undefined)}
            >
              {zh ? "取消" : "Cancel"}
            </Action>
            <Action
              type="button"
              disabled={!canSend || !draft?.trim() || busy.send}
              onClick={() =>
                void run(
                  "send",
                  async (s) => {
                    const host = useGroups
                      .getState()
                      .hosts.find((h) => h.nodeId === s.activeNodeId);
                    const accepted = await s.sendPrompt(draft ?? "", "execute");
                    if (!accepted || !thread || !status)
                      return { accepted, linked: true };
                    // Never repeat a successful prompt if the independent organizational link fails.
                    try {
                      if (
                        !host?.directory.canEdit ||
                        store.getState().transport !== s.transport
                      ) {
                        return { accepted, linked: false };
                      }
                      const receipt = await s.transport.call("group.change", {
                        scopeId: host.directory.scopeId,
                        operationId: groupId(),
                        change: {
                          kind: "linkReview",
                          threadId: thread.id,
                          worktreeId: tree.id,
                          provider,
                          number: status.number,
                        },
                      });
                      return {
                        accepted,
                        linked:
                          receipt.status === "applied" ||
                          receipt.status === "alreadyApplied",
                      };
                    } catch {
                      return { accepted, linked: false };
                    }
                  },
                  ({ accepted, linked }, s) => {
                    if (accepted) {
                      preview(undefined);
                      select([]);
                      if (!linked) {
                        s.showToast(
                          zh
                            ? "已发送，自动分组未完成。可以手动移组。"
                            : "Sent. Automatic grouping unavailable. You can move this conversation manually.",
                          "info",
                        );
                        return;
                      }
                      s.showToast(
                        zh ? "已发送到当前会话" : "Sent to this conversation",
                        "success",
                      );
                    }
                  },
                )
              }
            >
              {zh ? "发送到此会话" : "Send to conversation"}
            </Action>
          </footer>
        </div>
      </Modal>
      <Modal
        open={!!reply && !!status}
        title={zh ? "确认发布远端回复" : "Confirm remote reply"}
        subtitle={
          title +
          " #" +
          status?.number +
          " · " +
          reply?.path +
          ":" +
          reply?.line
        }
        onClose={() => {
          if (!busy.post) setReply(undefined);
        }}
        maxWidthClass="max-w-lg"
      >
        <div className="connector-draft" data-testid="connector-reply">
          <blockquote>{reply?.body}</blockquote>
          <TextField
            aria-label={zh ? "回复内容" : "Reply body"}
            rows={4}
            disabled={busy.post}
            value={replyText}
            onChange={(e) => write(e.target.value)}
          />
          <footer>
            <Action
              type="button"
              disabled={busy.post}
              onClick={() => setReply(undefined)}
            >
              {zh ? "取消" : "Cancel"}
            </Action>
            <Action
              type="button"
              disabled={!control || !replyText.trim() || busy.post}
              onClick={() => {
                if (!status || !reply?.id || !control) return;
                void run(
                  "post",
                  (s) =>
                    s.transport.call("connectors.replyPrComment", {
                      provider,
                      worktreeId: tree.id,
                      prNumber: status.number,
                      commentId: reply.id,
                      body: replyText.trim(),
                      confirmed: true,
                    }),
                  ({ posted }, s) => {
                    if (posted) {
                      setReply(undefined);
                      write("");
                      s.showToast(
                        zh ? "已发布回复" : "Reply posted",
                        "success",
                      );
                    }
                  },
                );
              }}
            >
              {zh ? "确认发布到远端" : "Confirm & post"}
            </Action>
          </footer>
        </div>
      </Modal>
    </>
  );
}

function PublishReview({
  tree,
  provider,
}: {
  tree: Worktree;
  provider: Forge;
}) {
  const { run, busy } = useConnectorActions();
  const zh = store((s) => s.locale === "zh");
  const [title, name] = useState("");
  const [body, write] = useState("");
  const [base, target] = useState(
    tree.baseBranch === tree.branch ? "" : tree.baseBranch,
  );
  const [draft, mark] = useState(false);
  const [confirm, ask] = useState(false);
  const [link, published] = useState<string>();
  const kind = provider === "github" ? "GitHub PR" : "GitLab MR";
  return (
    <details className="connector-group connector-create">
      <summary>
        <ChevronDown size={14} />
        {zh ? "创建 " : "Create "}
        {kind}
      </summary>
      <Field
        value={base}
        placeholder={zh ? "目标分支（默认）" : "Base branch (default)"}
        aria-label={zh ? "目标分支" : "Base branch"}
        onChange={(e) => target(e.target.value)}
      />
      <Field
        value={title}
        placeholder={zh ? "标题" : "Title"}
        aria-label={zh ? "标题" : "Title"}
        onChange={(e) => name(e.target.value)}
      />
      <TextField
        rows={3}
        value={body}
        placeholder={zh ? "说明与验证结果" : "Description and checks"}
        aria-label={zh ? "说明" : "Description"}
        onChange={(e) => write(e.target.value)}
      />
      <footer>
        <label className="inline-flex items-center gap-1.5">
          <Checkbox
            wrapLabel={false}
            checked={draft}
            onChange={(e) => mark(e.target.checked)}
          />
          {zh ? "草稿" : "Draft"}
        </label>
        {link && (
          <SourceLink
            url={link}
            label={zh ? "查看已发布的请求" : "View published request"}
          />
        )}
        <Action
          type="button"
          disabled={
            !title.trim() ||
            !tree.branch ||
            busy.create ||
            tree.branch === base.trim()
          }
          onClick={() => ask(true)}
        >
          {zh ? "预览发布" : "Preview"}
        </Action>
      </footer>
      <Modal
        open={confirm}
        title={(zh ? "发布 " : "Publish ") + kind}
        subtitle={
          tree.branch +
          " → " +
          (base.trim() || (zh ? "默认分支" : "Default branch"))
        }
        onClose={() => {
          if (!busy.create) ask(false);
        }}
        maxWidthClass="max-w-lg"
      >
        <div className="connector-draft">
          <strong>
            {draft ? "[Draft] " : ""}
            {title}
          </strong>
          <blockquote>{body}</blockquote>
          <footer>
            <Action
              type="button"
              disabled={busy.create}
              onClick={() => ask(false)}
            >
              {zh ? "取消" : "Cancel"}
            </Action>
            <Action
              type="button"
              disabled={busy.create}
              onClick={() =>
                void run(
                  "create",
                  (s) =>
                    s.transport.call("connectors.createPr", {
                      provider,
                      worktreeId: tree.id,
                      expectedBranch: tree.branch,
                      title: title.trim(),
                      base: base.trim(),
                      body: body.trim(),
                      draft,
                      confirmed: true,
                    }),
                  ({ url }, s) => {
                    name("");
                    write("");
                    ask(false);
                    published(url);
                    s.showToast(
                      zh ? "已创建合并请求" : "Review created",
                      "success",
                    );
                  },
                )
              }
            >
              {zh ? "确认创建" : "Confirm creation"}
            </Action>
          </footer>
        </div>
      </Modal>
    </details>
  );
}
