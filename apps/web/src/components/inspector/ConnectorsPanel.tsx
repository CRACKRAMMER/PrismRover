import { useEffect, useState } from "react";
import {
  ExternalLink,
  GitPullRequest,
  MessageSquareCode,
  Play,
  Plug,
  Plus,
  Power,
  RefreshCw,
  Trash2,
  Zap,
} from "lucide-react";
import { Checkbox, Tag } from "@crackrammer/prism-design-react";
import type { AutomationTrigger } from "@prism-rover/protocol";
import { Action, Choice, Field, TextField } from "@/components/ui/Controls";
import { platform } from "@/platform";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

export function ConnectorsPanel() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const activeWorktree = useWorkbenchStore((s) =>
    s.worktrees.find((w) => w.id === s.activeWorktreeId),
  );
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const activeNodeId = useWorkbenchStore((s) => s.activeNodeId);
  const createWorktree = useWorkbenchStore((s) => s.createWorktree);
  const viewOnly = useWorkbenchStore((s) => s.access === "view");

  const issues = useV2Store((s) => s.externalIssues);
  const loadingIssues = useV2Store((s) => !!s.loading.issues);
  const triggers = useV2Store((s) => s.automationTriggers);
  const fetchIssues = useV2Store((s) => s.fetchExternalIssues);
  const createPr = useV2Store((s) => s.createPullRequest);
  const pullPrComments = useV2Store((s) => s.pullPrCommentsToAgent);
  const refreshTriggers = useV2Store((s) => s.refreshAutomationTriggers);
  const upsertTrigger = useV2Store((s) => s.upsertAutomationTrigger);
  const deleteTrigger = useV2Store((s) => s.deleteAutomationTrigger);
  const wakeHost = useV2Store((s) => s.wakeHost);

  const [provider, setProvider] = useState<"github" | "gitlab" | "linear">("github");
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [prDraft, setPrDraft] = useState(false);
  const [prNumber, setPrNumber] = useState("");

  // Automation trigger form
  const [trName, setTrName] = useState("");
  const [trKind, setTrKind] = useState<AutomationTrigger["kind"]>("cron");
  const [trSpec, setTrSpec] = useState("0 9 * * 1-5");
  const [trPrompt, setTrPrompt] = useState("");

  // Wake-on-LAN form
  const [wolMac, setWolMac] = useState("");
  const [wolBroadcast, setWolBroadcast] = useState("255.255.255.255:9");
  const [wolProbeHost, setWolProbeHost] = useState("");

  useEffect(() => {
    void refreshTriggers(activeWorktree?.repoId);
  }, [activeWorktree?.repoId, refreshTriggers]);

  const handleSaveTrigger = async () => {
    if (!trName.trim() || !trPrompt.trim()) return;
    await upsertTrigger({
      id: "trg_" + Math.random().toString(36).slice(2, 10),
      repoId: activeWorktree?.repoId,
      worktreeId: activeWorktree?.id,
      name: trName.trim(),
      kind: trKind,
      spec: trSpec.trim(),
      prompt: trPrompt.trim(),
      provider: "claude_code",
      enabled: true,
      createdAt: new Date().toISOString(),
    });
    setTrName("");
    setTrPrompt("");
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto px-3 py-2.5 text-[12px] space-y-3.5">
      <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
        <Plug className="h-4 w-4 text-[var(--accent-sky)]" />
        <span>{zh ? "Issue / PR 闭环 · 自动化触发 · WOL 唤醒" : "Issues · PRs · Automations · Wake-on-LAN"}</span>
      </div>

      {/* 1. Issues Browser -> Spawn Worktree */}
      <section className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold text-[var(--text-primary)]">
            {zh ? "本地 CLI 工单列表（零服务端中转）" : "Local Issue Connectors (Zero Server Proxy)"}
          </span>
          <div className="flex items-center gap-1.5">
            <Choice
              value={provider}
              onChange={(e) => setProvider(e.target.value as "github" | "gitlab" | "linear")}
            >
              <option value="github">GitHub (gh)</option>
              <option value="gitlab">GitLab (glab)</option>
              <option value="linear">Linear (API)</option>
            </Choice>
            <Action
              type="button"
              disabled={loadingIssues}
              onClick={() => void fetchIssues(provider, activeWorktree?.repoId)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11px]"
            >
              <RefreshCw className={`h-3 w-3 ${loadingIssues ? "animate-spin" : ""}`} />
              <span>{zh ? "拉取" : "Fetch"}</span>
            </Action>
          </div>
        </div>
        <div className="space-y-1.5 max-h-44 overflow-y-auto">
          {issues.map((issue) => (
            <div
              key={issue.id}
              className="flex items-start justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="font-mono-num text-[11px] font-semibold text-[var(--accent-sky)]">
                    #{issue.number}
                  </span>
                  <span className="truncate font-medium text-[var(--text-primary)]">
                    {issue.title}
                  </span>
                </div>
                <div className="mt-0.5 flex flex-wrap gap-1">
                  {issue.labels.map((l) => (
                    <Tag key={l} color="default">
                      {l}
                    </Tag>
                  ))}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {issue.url && (
                  <Action
                    type="button"
                    title={issue.url}
                    onClick={() => void platform.openExternal(issue.url)}
                    className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                  </Action>
                )}
                {!viewOnly && activeWorktree?.repoId && (
                  <Action
                    type="button"
                    onClick={() =>
                      void createWorktree({
                        repoId: activeWorktree.repoId,
                        branch: `issue/${issue.number.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`,
                        baseBranch: activeWorktree.branch || "main",
                        targetId: activeNodeId || "local",
                        runSetupCommands: true,
                      })
                    }
                    className="rounded-md bg-[var(--btn-primary-bg)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--btn-primary-fg)]"
                  >
                    {zh ? "建 Worktree" : "Worktree"}
                  </Action>
                )}
              </div>
            </div>
          ))}
          {issues.length === 0 && (
            <div className="py-2 text-center text-[11px] text-[var(--text-muted)]">
              {zh ? "点击「拉取」通过本机 gh / glab / Linear 获取工单。" : "Click Fetch to load issues via local gh / glab / Linear."}
            </div>
          )}
        </div>
      </section>

      {/* 2. Create PR & Pull Review Comments */}
      {!viewOnly && activeWorktree && (
        <section className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
            <GitPullRequest className="h-3.5 w-3.5 text-[var(--accent-emerald)]" />
            <span>{zh ? "发起 PR 与拉取 Review 评论" : "Create PR & Pull Review Comments"}</span>
          </div>
          <Field
            value={prTitle}
            onChange={(e) => setPrTitle(e.target.value)}
            placeholder={zh ? "PR 标题…" : "Pull request title…"}
          />
          <TextField
            rows={2}
            value={prBody}
            onChange={(e) => setPrBody(e.target.value)}
            placeholder={zh ? "PR 描述（可附验证门禁摘要）…" : "PR description…"}
          />
          <div className="flex items-center justify-between gap-2">
            <label className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
              <Checkbox
                wrapLabel={false}
                checked={prDraft}
                onChange={(e) => setPrDraft(e.target.checked)}
              />
              <span>Draft PR</span>
            </label>
            <Action
              type="button"
              disabled={!prTitle.trim()}
              onClick={async () => {
                const url = await createPr({
                  provider: provider === "gitlab" ? "gitlab" : "github",
                  worktreeId: activeWorktree.id,
                  title: prTitle.trim(),
                  body: prBody.trim(),
                  draft: prDraft,
                });
                if (url) {
                  setPrTitle("");
                  setPrBody("");
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-40"
            >
              <GitPullRequest className="h-3.5 w-3.5" />
              <span>{zh ? "创建 PR" : "Create PR"}</span>
            </Action>
          </div>
          {activeThreadId && (
            <div className="flex items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2">
              <Field
                value={prNumber}
                onChange={(e) => setPrNumber(e.target.value)}
                placeholder={zh ? "PR 编号（如 42）" : "PR number (e.g. 42)"}
                className="font-mono-num w-36 text-[11.5px]"
              />
              <Action
                type="button"
                disabled={!prNumber.trim()}
                onClick={() =>
                  void pullPrComments(activeWorktree.id, prNumber.trim(), activeThreadId)
                }
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
              >
                <MessageSquareCode className="h-3.5 w-3.5 text-[var(--accent-sky)]" />
                <span>{zh ? "拉取 PR 评论回传 Agent" : "Pull PR Comments → Agent"}</span>
              </Action>
            </div>
          )}
        </section>
      )}

      {/* 3. Event-Driven Automations */}
      <section className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
          <Zap className="h-3.5 w-3.5 text-[var(--accent-amber)]" />
          <span>{zh ? "事件驱动自动化触发器" : "Event-Driven Automation Triggers"}</span>
        </div>
        {!viewOnly && (
          <div className="space-y-1.5">
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
              <Field
                value={trName}
                onChange={(e) => setTrName(e.target.value)}
                placeholder={zh ? "触发器名称" : "Trigger name"}
              />
              <Choice
                value={trKind}
                onChange={(e) => setTrKind(e.target.value as AutomationTrigger["kind"])}
              >
                <option value="cron">Cron</option>
                <option value="git_hook">Git Hook</option>
                <option value="file_watch">File Watch</option>
                <option value="webhook">Webhook</option>
                <option value="ci_failure">CI Failure</option>
              </Choice>
              <Field
                value={trSpec}
                onChange={(e) => setTrSpec(e.target.value)}
                placeholder="0 9 * * 1-5"
                className="font-mono-num"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <Field
                value={trPrompt}
                onChange={(e) => setTrPrompt(e.target.value)}
                placeholder={zh ? "触发时自动派发给 Agent 的任务指令…" : "Prompt dispatched when triggered…"}
                className="min-w-0 flex-1"
              />
              <Action
                type="button"
                disabled={!trName.trim() || !trPrompt.trim()}
                onClick={() => void handleSaveTrigger()}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{zh ? "添加" : "Add"}</span>
              </Action>
            </div>
          </div>
        )}
        <div className="space-y-1">
          {triggers.map((tr) => (
            <div
              key={tr.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11.5px]"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="font-medium text-[var(--text-primary)]">{tr.name}</span>
                  <Tag color="primary">{tr.kind}</Tag>
                  <code className="font-mono-num text-[10.5px] text-[var(--text-muted)]">{tr.spec}</code>
                </div>
                <div className="truncate text-[11px] text-[var(--text-secondary)]">{tr.prompt}</div>
              </div>
              {!viewOnly && (
                <Action
                  type="button"
                  onClick={() => void deleteTrigger(tr.id)}
                  className="text-[var(--text-muted)] hover:text-[var(--accent-rose)]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Action>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* 4. Wake-on-LAN (WOL) */}
      <section className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
          <Power className="h-3.5 w-3.5 text-[var(--accent-emerald)]" />
          <span>{zh ? "局域网远程唤醒 (Wake-on-LAN)" : "Wake-on-LAN (Sleeping Host Wakeup)"}</span>
        </div>
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
          <Field
            value={wolMac}
            onChange={(e) => setWolMac(e.target.value)}
            placeholder="AA:BB:CC:DD:EE:FF"
            className="font-mono-num"
          />
          <Field
            value={wolBroadcast}
            onChange={(e) => setWolBroadcast(e.target.value)}
            placeholder="255.255.255.255:9"
            className="font-mono-num"
          />
          <Field
            value={wolProbeHost}
            onChange={(e) => setWolProbeHost(e.target.value)}
            placeholder={zh ? "可选探测 IP（如 192.168.1.20）" : "Optional probe IP"}
            className="font-mono-num"
          />
        </div>
        <Action
          type="button"
          disabled={!wolMac.trim()}
          onClick={() =>
            void wakeHost(wolMac.trim(), wolBroadcast.trim(), wolProbeHost.trim() || undefined, 7420)
          }
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-emerald)]/40 bg-[var(--accent-emerald)]/10 px-3 py-1 text-[11.5px] font-medium text-[var(--accent-emerald)] hover:bg-[var(--accent-emerald)]/18 disabled:opacity-40"
        >
          <Play className="h-3.5 w-3.5" />
          <span>{zh ? "发送 WOL 魔术包唤醒宿主机" : "Send WOL Magic Packet"}</span>
        </Action>
      </section>
    </div>
  );
}
