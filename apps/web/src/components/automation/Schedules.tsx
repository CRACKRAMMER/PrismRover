import { useEffect, useState } from "react";
import type { Schedule } from "@prism-rover/protocol";
import { Action, Choice, Field, TextField } from "@/components/ui/Controls";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { connectedHost } from "@/store/hostStatus.logic";
import { editDesk } from "@/store/outbox";
import { DesignHeader, DraftLibrary, DraftSave, useDesignDraft } from "./DesignDraft";
import { useCreateIntent } from "./orchestration";
import {
  acceptsSchedule,
  destinationHost,
  lastScheduleTime,
  localScheduleTime,
  manualAction,
  matchesScheduleDestination,
  runLabel,
  validReceiver,
  scheduleProblem,
  scheduleSources,
  scheduleStatus,
  scheduleTarget,
  scheduleWrite,
} from "../modals/schedule.logic";
import "./triggers.css";

type Decision = { id: string; revision?: number; action: "delete" | "run" };

export function Schedules() {
  const node = store((s) => s.activeNodeId);
  return <ScheduleList key={node} />;
}

function ScheduleList() {
  const zh = store((s) => s.locale === "zh");
  const t = (cn: string, en: string) => (zh ? cn : en);
  const host = store((s) => s.transport);
  const providers = store((s) => s.providersRevision);
  const profiles = store((s) => s.apiProfiles);
  const instances = store((s) => s.providerInstances);
  const online = !!store(connectedHost);
  const desk = store((s) => s.desk);
  const threads = store((s) => s.threads);
  const trees = store((s) => s.worktrees);
  const active = store((s) => s.activeThreadId);
  const control = store((s) => s.access === "control");
  const owner = store((s) => s.canManageAgents) && control;
  const draft = useDesignDraft("schedule", owner, acceptsSchedule, (v) => v.name.trim());
  const v = draft.value;
  const [busy, wait] = useState(false);
  const [confirm, ask] = useState<Decision>();
  const [failed, fail] = useState(false);
  const sources = scheduleSources(threads, trees, desk);
  const find = (id?: string | null) => sources.find((th) => th.id === id);
  const treeFor = (id?: string | null) => trees.find((w) => w.id === find(id)?.worktreeId);
  const targetFor = (id?: string | null) => scheduleTarget(find(id), treeFor(id));
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const format = (seconds: number) =>
    new Date(seconds * 1000).toLocaleString(zh ? "zh-CN" : "en", {
      dateStyle: "medium",
      timeStyle: "short",
    });
  const modes = {
    session: t("独立会话", "New session"),
    reuse: t("复用会话", "Existing session"),
    tree: t("独立工作树", "New worktree"),
  };
  const repeat = {
    once: t("单次", "Once"),
    daily: t("每天", "Daily"),
    weekly: t("每周", "Weekly"),
  };
  const missed = (catchUp: boolean) =>
    catchUp ? t("只补跑最近一次", "Run latest") : t("跳过并记录", "Skip and record");

  function open(job?: Schedule) {
    if (!owner || busy) return;
    ask(undefined);
    fail(false);
    // Never substitute another project when the active source is ineligible.
    const threadId = job?.threadId ?? find(active)?.id ?? "";
    draft.open({
      id: job?.id ?? "job_" + crypto.randomUUID(),
      revision: job?.revision,
      threadId,
      name: job?.name ?? "",
      text: job?.text ?? "",
      mode: job?.mode ?? "session",
      every: job?.every ?? "once",
      next: job?.next ?? Math.floor(Date.now() / 60000) * 60 + 3600,
      catchUp: job?.catchUp ?? false,
      target: job?.targetStatus === "requiresBinding" ? "" : targetFor(threadId),
      receiverHash: job ? job.binding : "",
    });
  }
  useCreateIntent("triggers", owner && online, () => open(), "schedule");
  const source = find(v?.threadId);
  const tree = treeFor(v?.threadId);
  const profile = profiles.find((p) => p.id === source?.profileId);
  const instance = instances.find((i) => i.id === source?.instanceId);
  const [attempt, retry] = useState(0);
  const [preview, showPreview] = useState<{ connection: typeof host; key: string; hash: string }>();
  const threadId = source?.id;
  const mode = v?.mode;
  const target = targetFor(threadId);
  const key =
    online && owner && v && threadId
      ? JSON.stringify([
          v.id,
          target,
          mode,
          providers,
          profile?.updatedAt,
          instance?.updatedAt,
          attempt,
        ])
      : "";
  const review =
    key && preview?.key === key && preview.connection === host ? preview.hash : undefined;
  useEffect(() => {
    if (!key || !threadId || !mode) {
      showPreview(undefined);
      return;
    }
    let active = true;
    const finish = (hash?: string) => {
      if (active) showPreview({ connection: host, key, hash: validReceiver(hash) ? hash : "" });
    };
    void host.call("desk.edit", { action: "job.review", threadId, scheduleMode: mode }).then(
      (result) =>
        finish(
          matchesScheduleDestination(
            result.scheduleDestination,
            source,
            tree,
            profile?.updatedAt,
            instance?.updatedAt,
          )
            ? result.receiverHash
            : undefined,
        ),
      () => finish(),
    );
    return () => {
      active = false;
    };
  }, [key, host, threadId, mode]);
  // Only an explicit new selection gets its first preview automatically.
  // Never re-pin an older draft or an enabled job when settings change.
  const { annotate } = draft;
  useEffect(() => {
    if (v && v.receiverHash === "" && review && v.target === target)
      annotate(v, { receiverHash: review });
  }, [v, review, target, annotate]);
  const problem = v ? scheduleProblem(v, desk, source, tree, Date.now() / 1000, review) : undefined;
  const message =
    problem &&
    {
      stale: t(
        "主机上的任务已更新、执行中或已移除。请保留草稿并重新核对。",
        "The schedule changed, is running or was removed. Keep a draft and review the latest version.",
      ),
      source: t(
        "请选择独立、未归档的会话。定时任务不支持 agy 和完全访问。",
        "Choose an active, independent session without agy or full access.",
      ),
      checking: online ? t("正在核对执行目标…", "Checking the destination…") : "",
      unavailable: t(
        "主机无法验证执行目标。请检查配置，或切换来源会话。",
        "The host cannot verify this destination. Check the configuration or choose another session.",
      ),
      changed: t(
        "执行目标发生变化。请核对上方会话、助手、位置与权限。",
        "The destination changed. Check the session, assistant, location and access above.",
      ),
      tree: t(
        "独立工作树需要本地 Git 分支。",
        "Choose a local Git branch for an isolated worktree.",
      ),
      required: t("填写名称与执行内容后即可启用。", "Enter a name and instructions to enable."),
      time: t("请设置有效的未来时间。", "Choose a valid future time."),
      size: t(
        "名称或执行内容过长。请分别控制在 240 和 48,000 字节内。",
        "Limit the name to 240 bytes and instructions to 48,000 bytes.",
      ),
    }[problem];
  async function write(edit: Parameters<typeof editDesk>[0]) {
    const state = store.getState();
    if (
      busy ||
      state.transport !== host ||
      !connectedHost(state) ||
      state.access !== "control" ||
      (!state.canManageAgents && edit.action !== "job.pause")
    )
      return;
    wait(true);
    fail(false);
    try {
      const ok = await editDesk(edit);
      if (store.getState().transport !== host) return;
      if (ok) {
        if (edit.action === "job.save") draft.finish();
        ask(undefined);
      } else if (edit.action === "job.save") {
        fail(true);
        retry((n) => n + 1);
      }
    } finally {
      wait(false);
    }
  }
  if (v)
    return (
      <section className="trigger-panel">
        <form
          className="trigger-editor"
          data-testid="schedule-editor"
          onChange={() => fail(false)}
          onSubmit={(event) => {
            event.preventDefault();
            if (!source || scheduleProblem(v, desk, source, tree, Date.now() / 1000, review))
              return;
            void write(scheduleWrite(v, source));
          }}
        >
          <DesignHeader
            ui={draft.ui}
            busy={busy}
            title={
              v.revision === undefined
                ? t("新建会话定时任务", "New chat schedule")
                : t("编辑会话定时任务", "Edit chat schedule")
            }
            hint={t(
              "先保存草稿，或确认目标与时间后授权主机自动发送。",
              "Save a draft, or review the destination and time before authorizing automatic delivery.",
            )}
          />
          <fieldset disabled={busy}>
            <div className="trigger-pair">
              <label>
                <span>{t("名称", "Name")}</span>
                <Field
                  required
                  maxLength={120}
                  placeholder={t("任务名称", "Task name")}
                  value={v.name}
                  onChange={(e) => draft.patch({ name: e.target.value })}
                />
              </label>
              <label>
                <span>{t("来源会话", "Source session")}</span>
                <Choice
                  aria-label={t("来源会话", "Source session")}
                  value={v.threadId}
                  onChange={(e) =>
                    draft.patch({
                      threadId: e.target.value,
                      target: targetFor(e.target.value),
                      receiverHash: "",
                    })
                  }
                >
                  {!source && (
                    <option disabled value={v.threadId}>
                      {t("请选择可用会话", "Choose an available session")}
                    </option>
                  )}
                  {sources.map((th) => (
                    <option key={th.id} value={th.id}>
                      {th.title} · {th.provider}
                      {th.model && " / " + th.model}
                    </option>
                  ))}
                </Choice>
              </label>
            </div>
            {source && (
              <div className="trigger-destination">
                <strong>
                  {[tree?.name, tree?.branch, source.provider, source.model, source.reasoningEffort]
                    .filter(Boolean)
                    .join(" · ")}
                </strong>
                {(instance || profile) && (
                  <span>
                    {[
                      instance?.name,
                      profile?.name,
                      destinationHost(profile?.baseUrl),
                      !source.model && profile?.model,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                )}
                <span>
                  {source.policy === "auto" ? t("自动", "Auto") : t("请求审批", "Request approval")}
                  {t(
                    " · 模型、端点或权限变化后需重新确认。",
                    " · Changes to the model, endpoint or access require review.",
                  )}
                </span>
              </div>
            )}
            <label>
              <span>{t("执行内容", "Instructions")}</span>
              <TextField
                required
                rows={4}
                placeholder={t("执行内容", "Instructions")}
                value={v.text}
                onChange={(e) => draft.patch({ text: e.target.value })}
              />
            </label>
            <div className="trigger-pair">
              <label>
                <span>{t("运行方式", "Run in")}</span>
                <Choice
                  value={v.mode}
                  onChange={(e) => draft.patch({ mode: e.target.value as Schedule["mode"] })}
                >
                  {Object.entries(modes).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </Choice>
              </label>
              <label>
                <span>
                  {t("首次执行", "First run")} · {timezone}
                </span>
                <Field
                  type="datetime-local"
                  required
                  max={localScheduleTime(lastScheduleTime)}
                  value={localScheduleTime(v.next)}
                  onChange={(e) =>
                    draft.patch({ next: new Date(e.target.value).valueOf() / 1000 || 0 })
                  }
                />
              </label>
              <label>
                <span>{t("重复", "Repeat")}</span>
                <Choice
                  value={v.every}
                  onChange={(e) => draft.patch({ every: e.target.value as Schedule["every"] })}
                >
                  {Object.entries(repeat).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </Choice>
              </label>
              <label>
                <span>{t("主机离线或错过时", "When offline or missed")}</span>
                <Choice
                  value={v.catchUp ? "yes" : "no"}
                  onChange={(e) => draft.patch({ catchUp: e.target.value === "yes" })}
                >
                  <option value="no">{missed(false)}</option>
                  <option value="yes">{missed(true)}</option>
                </Choice>
              </label>
            </div>
            <small>
              {t(
                "重复周期固定为 24 小时或 7 天。同一次触发不会并发派发。",
                "Repeats use fixed 24-hour or 7-day intervals. A single occurrence cannot be dispatched concurrently.",
              )}
            </small>
            {!online && (
              <small role="status">
                {t("主机离线，仅可保留草稿。", "Offline. You can keep a draft.")}
              </small>
            )}
            {message && (
              <small
                role={
                  problem === "checking" ||
                  problem === "required" ||
                  (problem === "source" && !v.threadId)
                    ? "status"
                    : "alert"
                }
              >
                {message}
              </small>
            )}
            {problem === "unavailable" && (
              <Action
                type="button"
                onClick={() => {
                  const state = store.getState();
                  if (state.transport !== host || !state.canManageAgents || state.access !== "control") return;
                  // A stale view can include the branch or session as well as
                  // the provider. Refresh on explicit retry without saving.
                  void state.refreshAll();
                  retry((n) => n + 1);
                }}
              >
                {t("重试", "Retry")}
              </Action>
            )}
            {problem === "changed" && !!review && (
              <Action
                type="button"
                onClick={() => {
                  draft.patch({ target, receiverHash: review });
                  fail(false);
                }}
              >
                {t("确认当前目标", "Confirm destination")}
              </Action>
            )}
            {failed && (
              <small role="alert">
                {t(
                  "未能确认保存结果。草稿仍保留，请核对主机记录。",
                  "Save unconfirmed. Your draft is intact. Check the host records.",
                )}
              </small>
            )}
            <div className="trigger-actions">
              <DraftSave ui={draft.ui} local={draft.local} busy={busy} />
              <Action type="submit" disabled={!online || busy || !!problem}>
                {t("保存并启用", "Save and enable")}
              </Action>
            </div>
          </fieldset>
        </form>
      </section>
    );

  const disabled = busy || !online;
  return (
    <section className="auto-schedules" data-testid="chat-schedules">
      <h2>{t("会话定时任务", "Chat schedules")}</h2>
      <DraftLibrary items={draft.items} ui={draft.ui} disabled={busy} />
      {!desk ? (
        <p>{t("无法读取主机的会话定时任务。", "Chat schedules unavailable.")}</p>
      ) : !desk.jobs.length ? (
        <p>
          {t(
            "按指定会话的配置发送消息。默认每次新建独立会话。",
            "Schedule a message using a session’s settings. Each run opens a new session by default.",
          )}
        </p>
      ) : null}
      <div className="desk-pane">
        {desk?.jobs.map((j) => {
          const runAction = owner && manualAction(j, Date.now() / 1000);
          const canPause = j.running || j.enabled;
          const expired = !canPause && j.next <= Date.now() / 1000;
          const pending =
            owner && confirm?.id === j.id && confirm.revision === j.revision && !j.running
              ? confirm.action
              : undefined;
          const command = (action: string) =>
            void write({ action: "job." + action, id: j.id, expectedRevision: j.revision });
          const latest = j.history?.[0];
          return (
            <section key={j.id} data-job={j.id} className="schedule-row">
              <div>
                <strong>{j.name}</strong>
                <small className="schedule-status" data-active={!!canPause}>
                  {scheduleStatus(j, zh)}
                </small>
              </div>
              <p>
                {[
                  threads.find((th) => th.id === j.threadId)?.title,
                  modes[j.mode],
                  [j.provider, j.model, j.reasoningEffort].filter(Boolean).join(" / "),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              <p>
                {[repeat[j.every], missed(j.catchUp), timezone].join(" · ")}
                {j.enabled && " · " + t("下次执行 ", "Next ") + format(j.next)}
                {latest &&
                  " · " +
                    t("最近一次 ", "Last ") +
                    format(latest.at) +
                    " · " +
                    runLabel(latest.result, zh)}
              </p>
              {control && (
                <div className="schedule-actions">
                  {pending ? (
                    <>
                      <span>
                        {pending === "delete"
                          ? t(
                              "移除此安排？已创建的会话将保留。",
                              "Remove this schedule? Created sessions will be kept.",
                            )
                          : t(
                              "将立即发送一次任务。请先确认不会重复执行已有操作。",
                              "Send this task once now? Check for duplicate actions first.",
                            )}
                      </span>
                      <Action disabled={busy} onClick={() => ask(undefined)}>
                        {t("取消", "Cancel")}
                      </Action>
                      <Action
                        disabled={disabled || (pending === "run" && !runAction)}
                        onClick={() => command(pending)}
                      >
                        {pending === "delete"
                          ? t("确认移除", "Confirm removal")
                          : t("确认运行", "Confirm run")}
                      </Action>
                    </>
                  ) : (
                    <>
                      {runAction && (
                        <Action
                          disabled={disabled}
                          onClick={() => ask({ id: j.id, revision: j.revision, action: "run" })}
                        >
                          {runAction === "missed"
                            ? t("补跑", "Run missed")
                            : t("立即运行", "Run now")}
                        </Action>
                      )}
                      {owner && (
                        <Action disabled={disabled || j.running} onClick={() => open(j)}>
                          {expired ? t("重新安排", "Reschedule") : t("编辑", "Edit")}
                        </Action>
                      )}
                      {canPause ? (
                        <Action disabled={disabled} onClick={() => command("pause")}>
                          {t("暂停", "Pause")}
                        </Action>
                      ) : (
                        owner &&
                        !expired &&
                        j.targetStatus === "bound" && (
                          <Action disabled={disabled} onClick={() => command("resume")}>
                            {t("恢复", "Resume")}
                          </Action>
                        )
                      )}
                      {owner && (
                        <Action
                          className="danger"
                          disabled={disabled || j.running}
                          onClick={() => ask({ id: j.id, revision: j.revision, action: "delete" })}
                        >
                          {t("移除", "Remove")}
                        </Action>
                      )}
                    </>
                  )}
                </div>
              )}
              {!!j.history?.length && (
                <details>
                  <summary>
                    {t("执行记录", "Run history")} · {j.history.length}
                  </summary>
                  {j.history.map((h, i) => (
                    <div key={h.runId || i}>
                      <span>
                        {format(h.at)} · {h.manual && t("手动 · ", "Manual · ")}
                        {runLabel(h.result, zh)}
                      </span>
                      {h.threadId && threads.some((th) => th.id === h.threadId) && (
                        <Action onClick={() => void store.getState().selectThread(h.threadId!)}>
                          {t("查看", "Open")}
                        </Action>
                      )}
                    </div>
                  ))}
                </details>
              )}
            </section>
          );
        })}
      </div>
    </section>
  );
}
