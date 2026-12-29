import { runLabel } from "../modals/schedule.logic";
import { useCreateIntent } from "./orchestration";
import { connectedHost } from "@/store/hostStatus.logic";
import { useState } from "react";
import {
  CalendarClock,
  FileText,
  GitCommitHorizontal,
  GitPullRequest,
  Pause,
  Pencil,
  Play,
  Plus,
  Trash2,
  Webhook,
  Zap,
} from "lucide-react";
import type { AutomationTrigger as Trigger } from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { useV2Store as v2 } from "@/store/useV2Store";
import {
  displayTriggerTime,
  isBotRule,
  modes,
  sourceLabels,
} from "./triggers.logic";
import { DraftLibrary } from "./DesignDraft";
import { TriggerEditor, useTriggerDesign, type TriggerScope } from "./TriggerEditor";
import { WebhookSettings } from "./WebhookSettings";
import "./triggers.css";

const icons = {
  cron: CalendarClock,
  file_watch: FileText,
  git_hook: GitCommitHorizontal,
  webhook: Webhook,
  pr_review: GitPullRequest,
  ci_failure: GitPullRequest,
  linear_issue: Zap,
};

export function TriggerPanel(scope: TriggerScope) {
  const node = store((s) => s.activeNodeId);
  return (
    <ScopedTriggers
      key={JSON.stringify([node, scope.treeId, scope.botId])}
      scope={scope}
    />
  );
}

function ScopedTriggers({ scope }: { scope: TriggerScope }) {
  const locale = store((s) => s.locale);
  const zh = locale === "zh";
  const online=!!store(connectedHost);
  const owner = store((s) => s.access === "control" && s.canManageAgents);
  const control = store((s) => s.access === "control");
  const trees = store((s) => s.worktrees);
  const repos = store((s) => s.repos);
  const sessions = store((s) => s.threads);
  const profiles = store((s) => s.apiProfiles);
  const bots = v2((s) => s.bots);
  const triggers = v2((s) => s.automationTriggers).filter((t) =>
    scope.botId
      ? isBotRule(t, scope.botId)
      : scope.treeId
        ? t.worktreeId === scope.treeId
        : true,
  );
  const remove = v2((s) => s.deleteAutomationTrigger);
  const pause = v2((s) => s.pauseAutomationTrigger);
  const save = v2((s) => s.upsertAutomationTrigger);
  const standalone=!scope.botId&&!scope.treeId;
  const draft=useTriggerDesign(scope,owner);
  const editing=draft.value;
  const [confirm, ask] = useState<Trigger>();
  const [busy, wait] = useState(false);
  useCreateIntent("triggers",owner&&standalone&&online&&!busy,()=>{if(!editing)draft.create()});
  const change = async (run: () => Promise<boolean>) => {
    if (busy||!connectedHost(store.getState())||store.getState().access!=="control") return;
    wait(true);
    try {
      if (await run()) ask(undefined);
    } finally {
      wait(false);
    }
  };
  const label = zh ? 0 : 1;
  if (editing && owner) return <section className="trigger-panel" data-testid="trigger-panel">
    <TriggerEditor scope={scope} draft={draft} value={editing} zh={zh}/>
  </section>;
  return (
    <section className="trigger-panel" data-testid="trigger-panel">
      <header>
        <h3>
          <Zap size={16} />
          {zh ? "事件与定时触发器" : "Triggers"}{" "}
          <small>{triggers.length}</small>
        </h3>
        {owner && !standalone && (
          <Action
            size="small"
            variant="outlined"
            onClick={() => {
              ask(undefined);
              draft.create();
            }}
          >
            <Plus size={14} />
            {zh ? "新建触发器" : "New Trigger"}
          </Action>
        )}
      </header>
      {owner && <DraftLibrary items={draft.items} ui={draft.ui} disabled={busy}/>}
      {!triggers.length && !editing && (
        <p className="trigger-empty">
          {owner
            ? zh
              ? "选择时间、文件变化或 Webhook，自动发起一次任务。"
              : "Start a task on a schedule, file change or webhook."
            : zh
              ? "在主机上创建触发器后，可在此查看。"
              : "Triggers created on the host will appear here."}
        </p>
      )}
      {triggers.map((t) => {
        const Icon = icons[t.kind] || Zap;
        const bot = bots.find((b) => isBotRule(t, b.id));
        const repo = repos.find((r) => r.id === t.repoId);
        const tree = trees.find((w) => w.id === t.worktreeId);
        const session = sessions.find((s) => s.id === t.threadId);
        const profile = profiles.find((p) => p.id === t.profileId);
        const review =
          t.targetStatus === "requiresBinding" || t.maxBudgetUsd != null;
        const status = review
          ? zh
            ? "需重新确认"
            : "Review target"
          : t.enabled
            ? zh
              ? "已启用"
              : "Active"
            : zh
              ? "已暂停"
              : "Paused";
        const destination = bot
          ? ["Bot", bot.name]
          : [
              repo?.name,
              tree?.branch || tree?.name,
              modes[t.mode || "session"]?.[label],
              session?.title,
            ];
        const target = [
          ...destination,
          profile?.name || t.provider,
          t.model,
          t.reasoningEffort,
        ]
          .filter(Boolean)
          .join(" · ");
        const deleting =
          confirm?.id === t.id && confirm?.revision === t.revision;
        return (
          <article
            key={t.id}
            className="trigger-row" data-trigger={t.id}
            data-state={review ? "review" : t.enabled ? "active" : "paused"}
          >
            <div className="trigger-title">
              <Icon size={15} />
              <strong>{t.name}</strong>
              <small>{status}</small>
            </div>
            <p>
              {[
                sourceLabels[t.kind]?.[label] || t.kind,
                t.kind !== "webhook" && t.spec,
                t.enabled && !review && t.nextDue
                  ? displayTriggerTime(t.nextDue, locale)
                  : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            {target && <p>{target}</p>}
            {t.maxBudgetUsd != null && (
              <p>
                {zh
                  ? "无法保证旧的美元上限，已暂停。请在主机上复核。"
                  : "Paused. Review the unsupported USD limit on the host."}
              </p>
            )}
            <details>
              <summary>
                {zh ? "执行内容与记录" : "Instructions and status"}
              </summary>
              <p className="trigger-prompt">{t.prompt}</p>
              {t.lastStatus && (
                <small>
                  {t.lastRunAt && !review && t.lastStatus !== "skipped_missed" && (
                    <>{new Date(t.lastRunAt).toLocaleString()} · </>
                  )}
                  {runLabel(t.lastStatus, zh)}
                </small>
              )}
            </details>
            {t.kind === "webhook" && owner && !review && t.revision && (
              <WebhookSettings
                key={t.revision}
                id={t.id}
                revision={t.revision}
                zh={zh}
              />
            )}
            {deleting && (
              <small role="status">
                {zh
                  ? "移除触发器后不会再执行，已生成的会话保留。"
                  : "Remove this trigger? Existing sessions will be kept."}
              </small>
            )}
            {control && (
              <div className="trigger-actions">
                {deleting && owner ? (
                  <>
                    <Action
                      size="small"
                      disabled={busy}
                      onClick={() => ask(undefined)}
                    >
                      {zh ? "取消" : "Cancel"}
                    </Action>
                    <Action
                      size="small"
                      disabled={!online||busy}
                      onClick={() => void change(() => remove(t))}
                    >
                      {zh ? "确认移除" : "Confirm removal"}
                    </Action>
                  </>
                ) : (
                  <>
                    {t.enabled && (
                      <Action
                        disabled={!online || busy || !t.revision}
                        size="small"
                        onClick={() => void change(() => pause(t))}
                      >
                        <Pause size={14} />
                        {zh ? "暂停" : "Pause"}
                      </Action>
                    )}
                    {owner && (
                      <>
                        {!t.enabled && !review && (
                          <Action
                            size="small"
                            disabled={!online || busy || !t.revision}
                            onClick={() =>
                              void change(() => save({ ...t, enabled: true }))
                            }
                          >
                            <Play size={14} />
                            {zh ? "恢复" : "Resume"}
                          </Action>
                        )}
                        <Action
                          disabled={!online || busy || !!editing}
                          size="small"
                          onClick={() => {
                            ask(undefined);
                            draft.create(t);
                          }}
                        >
                          <Pencil size={14} />
                          {review
                            ? zh
                              ? "重新绑定"
                              : "Rebind"
                            : zh
                              ? "编辑"
                              : "Edit"}
                        </Action>
                        <Action
                          disabled={!online || busy || !t.revision || !!editing}
                          size="small"
                          aria-label={(zh ? "移除 " : "Remove ") + t.name}
                          onClick={() => ask(t)}
                        >
                          <Trash2 size={14} />
                        </Action>
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          </article>
        );
      })}
    </section>
  );
}
