import { useEffect, useState } from "react";
import { DesignHeader, DraftSave, useDesignDraft } from "./DesignDraft";
import { connectedHost } from "@/store/hostStatus.logic";
import { acceptsTrigger, triggerDraftName, type TriggerDraft } from "./triggers.logic";
import type {
  AutomationTrigger as Trigger,
  Worktree,
} from "@prism-rover/protocol";
import { Check, Clock3 } from "lucide-react";
import { Action, Choice, Field, TextField } from "@/components/ui/Controls";
import { ModelField } from "@/components/ui/ModelPicker";
import {
  profileAvailable,
  namedInstance,
} from "@/components/ui/modelCatalog.logic";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { useV2Store as v2 } from "@/store/useV2Store";
import { agentAvailable } from "@/store/agentAvailability";
import {
  choicesFor,
  defaultSpec,
  isBotRule,
  modes,
  sourceLabels,
  targetFields,
  type Execution,
  type Receiver,
  type SourceKind,
} from "./triggers.logic";

export type TriggerScope = { treeId?: string; botId?: string };
const presets = [
  ["工作日 09:00", "Weekdays 09:00", "0 9 * * 1-5"],
  ["每小时", "Hourly", "0 * * * *"],
  ["每天 18:00", "Daily 18:00", "0 18 * * *"],
  ["每周一 10:00", "Mondays 10:00", "0 10 * * 1"],
] as const;
const treeLabel = (t: Worktree) => t.branch || t.name || t.path;

export function useTriggerDesign(scope:TriggerScope,owner:boolean){
  const context=scope.botId||scope.treeId?JSON.stringify([scope.botId,scope.treeId]):undefined;
  const draft=useDesignDraft("trigger",owner,acceptsTrigger,triggerDraftName,context);
  const open=(initial?:Trigger)=>{
    if (!owner||draft.value)return;
    const state=store.getState();
    const {providerInstances,threads}=state;
    const bot=initial?v2.getState().bots.find(b=>isBotRule(initial,b.id)):undefined;
    const treeId=scope.treeId || initial?.worktreeId || (!initial ? state.activeWorktreeId : "") || "";
    const tree=state.worktrees.find(w=>w.id===treeId);
    const repoId=(scope.treeId?tree?.repoId:initial?.repoId) || tree?.repoId || "";
    const threadId=initial?.threadId||(!initial?state.activeThreadId:"")||"";
    const current=choicesFor({repoId,worktreeId:treeId},threads).find(t=>t.id===threadId);
    const profiles=state.apiProfiles.filter(p=>profileAvailable(p.id,providerInstances));
    const providers=state.agents.filter(a=>a.id!=="agy"&&a.id!=="api"&&agentAvailable(a,treeId)).map(a=>a.id);
    if(profiles.length)providers.push("api");
    const previous=initial&&!bot&&initial.provider?initial:current&&providers.includes(current.provider)?current:undefined;
    const provider=providers[0]??"";
    const runtime:Receiver=previous?{
      provider:previous.provider,profileId:previous.profileId,instanceId:previous.instanceId,
      model:previous.model,reasoningEffort:previous.reasoningEffort,
    }:provider==="api"?{provider,profileId:profiles[0]?.id,model:profiles[0]?.model}:{provider};
    const kind=initial?.kind??"cron";
    draft.open({
      initial:initial?{id:initial.id,revision:initial.revision,createdAt:initial.createdAt,maxBudgetUsd:initial.maxBudgetUsd}:undefined,
      mode:scope.botId||bot||initial?.ownerId?.startsWith("bot:")?"bot":initial?.mode??"session",
      treeId,repoId,threadId,botId:scope.botId||bot?.id||"",runtime,kind,
      spec:initial?.spec??defaultSpec(kind),missed:initial?.missedPolicy??"skip",
      name:initial?.name??"",prompt:initial?.prompt??"",
    });
  };
  return {...draft,create:open};
}

export function TriggerEditor({scope,draft,value,zh}:{
  scope:TriggerScope; draft:ReturnType<typeof useTriggerDesign>; value:TriggerDraft; zh:boolean;
}) {
  const host = store(s=>s.transport);
  const online=!!store(connectedHost);
  const repos=store(s=>s.repos);
  const trees=store(s=>s.worktrees).filter(t=>t.status==="ready"&&(!t.targetId||t.targetId==="local"));
  const sessions=store(s=>s.threads);
  const bots=v2(s=>s.bots);
  const save=v2(s=>s.upsertAutomationTrigger);
  const {mode,treeId,repoId,threadId,botId,runtime,kind,spec,missed,name,prompt,initial}=value;
  const existing=v2(s=>s.automationTriggers.find(t=>t.id===initial?.id));
  const stale=!!initial&&(!existing||!initial.revision||existing.revision!==initial.revision);
  const bot=bots.find(b=>b.id===botId);
  const tree=trees.find(t=>t.id===treeId&&t.repoId===repoId);
  const repo=mode==="bot"?bot?.repoId:repoId;
  const eligible=choicesFor({repoId,worktreeId:treeId},sessions);
  const current=eligible.find(t=>t.id===threadId);
  const {patch}=draft;
  const select=(runtime:Receiver)=>patch({runtime});
  const condition=(spec:string)=>patch({spec});
  const rename=(name:string)=>patch({name});
  const write=(prompt:string)=>patch({prompt});
  const miss=(missed:TriggerDraft["missed"])=>patch({missed});
  const runIn=(mode:Execution)=>patch({mode});
  const chooseBot=(botId:string)=>patch({botId});
  const chooseThread=(threadId:string)=>patch({threadId});
  const agents = store((s) => s.agents).filter(
    (a) => a.id !== "agy" && a.id !== "api" && agentAvailable(a, treeId),
  );
  const instances = store((s) => s.providerInstances);
  const profiles = store((s) => s.apiProfiles).filter((p) =>
    profileAvailable(p.id, instances),
  );
  const providers = [
    ...agents.map((a) => ({ id: a.id, label: a.label || a.id })),
    ...(profiles.length
      ? [{ id: "api", label: zh ? "API 端点" : "API profile" }]
      : []),
  ];
  const instanceChoices = instances.filter(
    (i) => i.enabled && i.driver === runtime.provider && namedInstance(i.id),
  );
  const available =
    providers.some((p) => p.id === runtime.provider) &&
    (!runtime.instanceId ||
      instances.some(
        (i) =>
          i.id === runtime.instanceId &&
          i.enabled &&
          i.driver === runtime.provider,
      )) &&
    (!runtime.profileId || profiles.some((p) => p.id === runtime.profileId));
  const [busy, wait] = useState(false);
  const hadBudget = initial?.maxBudgetUsd != null || existing?.maxBudgetUsd!=null;
  const [removeBudget, acknowledgeBudget] = useState(false);
  const [failed, fail] = useState("");
  // An acknowledgement is for this exact rule, never another draft or an
  // undo/redo jump that changes the recipient or the triggering event.
  useEffect(()=>{acknowledgeBudget(false);fail("")},[value]);
  const target = targetFields(mode, runtime, tree, current, bot);
  const fresh = mode === "session" || mode === "tree";
  const needsRepo = kind !== "cron" && kind !== "webhook";
  const valid =
    online && !stale &&
    (!scope.botId || (mode==="bot" && botId===scope.botId)) &&
    (!scope.treeId || (mode!=="bot" && treeId===scope.treeId)) &&
    (!hadBudget || removeBudget) &&
    !!target &&
    !!name.trim() &&
    !!prompt.trim() &&
    (!fresh || available) &&
    (!needsRepo || !!repo) &&
    (kind !== "file_watch" || !!spec.trim()) &&
    (kind !== "cron" || spec.trim().split(/\s+/).length === 5);
  const receiver =
    mode === "bot" ? bot : mode === "reuse" ? current : undefined;
  const label = zh ? 0 : 1;
  const saveRule = async () => {
    if (busy || !valid || !target || host !== store.getState().transport)
      return;
    wait(true);
    fail("");
    try {
      const ok = await save(
        {
          id: initial?.id || "",
          revision: initial?.revision,
          createdAt: initial?.createdAt || "",
          name: name.trim(),
          kind,
          spec: spec.trim(),
          prompt: prompt.trim(),
          provider: "",
          enabled: true,
          missedPolicy: kind === "cron" ? missed : "skip",
          ...target,
        },
        (reason) => fail(reason),
        true,
        hadBudget && removeBudget,
      );
      if (host !== store.getState().transport) return;
      if (ok) draft.finish();
    } finally {
      wait(false);
    }
  };
  return (
    <form
      className="trigger-editor"
      data-testid="trigger-editor"
      onChange={() => fail("")}
      onSubmit={(e) => {
        e.preventDefault();
        void saveRule();
      }}
    >
      <DesignHeader ui={draft.ui} busy={busy}
        title={initial?(zh?"编辑触发器":"Review trigger"):(zh?"新建触发器":"New trigger")}
        hint={zh?"保存草稿不会授权运行。核对执行位置、助手和错过触发时的处理方式，再启用。":"Drafts do not authorize runs. Check the destination, assistant and missed runs before enabling."}/>
      <fieldset disabled={busy}>
        {stale&&<small role="alert">{zh?"主机规则已更改或被移除。请保留草稿并重新核对。":"The host rule changed or was removed. Keep your draft and review the current rule."}</small>}
        {!online&&<small role="status">{zh?"主机离线，仅可保留草稿。":"Offline. You can keep a draft."}</small>}
        <div className="trigger-pair">
          <label>
            <span>{zh ? "名称" : "Name"}</span>
            <Field
              required
              aria-label={zh ? "触发器名称" : "Trigger name"}
              placeholder={zh ? "例如，每周检查变更" : "Weekly change summary"}
              value={name}
              maxLength={70}
              onChange={(e) => rename(e.target.value)}
            />
          </label>
          <label>
            <span>{zh ? "触发条件" : "Trigger"}</span>
            <Choice
              aria-label={zh ? "触发条件" : "Trigger source"}
              value={kind}
              onChange={(e) => {
                const next = e.target.value as SourceKind;
                patch({kind:next,spec:defaultSpec(next)});
              }}
            >
              {Object.entries(sourceLabels).map(([k, labels]) => (
                <option key={k} value={k}>
                  {labels[label]}
                </option>
              ))}
            </Choice>
          </label>
        </div>
        {kind === "cron" && (
          <>
            <div className="trigger-pair">
              <label>
                <span>{zh ? "Cron 表达式" : "Cron expression"} · UTC</span>
                <Field
                  required
                  aria-label="Cron UTC"
                  spellCheck={false}
                  maxLength={100}
                  value={spec}
                  onChange={(e) => condition(e.target.value)}
                />
              </label>
              <label>
                <span>{zh ? "主机离线时错过" : "If missed while offline"}</span>
                <Choice
                  value={missed}
                  onChange={(e) =>
                    miss(e.target.value === "skip" ? "skip" : "catchup_latest")
                  }
                >
                  <option value="skip">
                    {zh ? "跳过并记录" : "Skip and record"}
                  </option>
                  <option value="catchup_latest">
                    {zh ? "只补跑最近一次" : "Run latest once"}
                  </option>
                </Choice>
              </label>
            </div>
            <div className="trigger-presets">
              <Clock3 size={14} />
              {presets.map((item) => (
                <button
                  type="button"
                  key={item[2]}
                  aria-pressed={spec === item[2]}
                  onClick={() => condition(item[2])}
                >
                  {item[label]}
                </button>
              ))}
            </div>
          </>
        )}
        {kind === "file_watch" && (
          <label>
            <span>{zh ? "根目录文件名" : "File in project root"}</span>
            <Field
              required
              placeholder="report.csv"
              value={spec}
              spellCheck={false}
              onChange={(e) => condition(e.target.value)}
            />
            <small>
              {zh
                ? "只记录内容指纹，最大 8 MiB"
                : "Only a content fingerprint is recorded, up to 8 MiB"}{" "}
              · CSV, XLSX, BIHX, TXT, MD, JSON
            </small>
          </label>
        )}
        {(kind === "pr_review" || kind === "ci_failure") && (
          <label>
            <span>{zh ? "PR 编号" : "Pull request number"}</span>
            <Field
              inputMode="numeric"
              pattern="[0-9]*"
              placeholder={zh ? "留空使用当前分支" : "Current branch if empty"}
              value={spec}
              onChange={(e) => condition(e.target.value)}
            />
          </label>
        )}
        {kind === "webhook" && (
          <small>
            {zh
              ? "保存后生成本机签名密钥，未配置前不会接收请求。"
              : "Configure a local signing key after saving to accept requests."}
          </small>
        )}
        {kind === "git_hook" && (
          <small>
            {zh
              ? "检测当前分支的提交变化，不安装 Git 钩子。"
              : "Watches the selected branch’s HEAD. No hooks are installed."}
          </small>
        )}
        {!scope.botId && (
          <div className="trigger-pair">
            <label>
              <span>{zh ? "运行方式" : "Run in"}</span>
              <Choice
                aria-label={zh ? "运行方式" : "Run in"}
                value={mode}
                disabled={!!scope.botId}
                onChange={(e) => runIn(e.target.value as Execution)}
              >
                {Object.entries(modes)
                  .filter(([id]) => id !== "bot" || !scope.treeId)
                  .map(([id, labels]) => (
                    <option key={id} value={id}>
                      {labels[label]}
                    </option>
                  ))}
              </Choice>
            </label>
            {mode === "bot" ? (
              <label>
                <span>Bot</span>
                <Choice
                  value={botId}
                  disabled={!!scope.botId}
                  aria-label="Bot"
                  onChange={(e) => chooseBot(e.target.value)}
                >
                  {!bot && (
                    <option value={botId} disabled>
                      {zh ? "选择 Bot" : "Select bot"}
                    </option>
                  )}
                  {bots.map((b) => (
                    <option key={b.id} value={b.id} disabled={!b.enabled}>
                      {b.name}
                    </option>
                  ))}
                </Choice>
              </label>
            ) : (
              <label>
                <span>{zh ? "项目" : "Project"}</span>
                <Choice
                  aria-label={zh ? "项目" : "Project"}
                  value={repoId}
                  disabled={!!scope.treeId}
                  onChange={(e) => {
                    const id = e.target.value;
                    patch({repoId:id,treeId:trees.find(t=>t.repoId===id&&t.isMain)?.id||"",threadId:""});
                  }}
                >
                  {!repos.some((r) => r.id === repoId) && (
                    <option disabled value={repoId}>
                      {zh ? "选择项目" : "Select project"}
                    </option>
                  )}
                  {repos.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </Choice>
              </label>
            )}
          </div>
        )}
        {mode !== "bot" && (
          <div className="trigger-pair">
            <label>
              <span>{zh ? "来源工作树" : "Source checkout"}</span>
              <Choice
                aria-label={zh ? "来源工作树" : "Source checkout"}
                value={treeId}
                disabled={!!scope.treeId}
                onChange={(e) => {
                  patch({treeId:e.target.value,threadId:""});
                }}
              >
                {!tree && (
                  <option value={treeId} disabled>
                    {zh ? "选择工作树" : "Select checkout"}
                  </option>
                )}
                {trees
                  .filter((t) => t.repoId === repoId)
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {treeLabel(t)}
                    </option>
                  ))}
              </Choice>
            </label>
            {fresh ? (
              <label>
                <span>{zh ? "助手" : "Assistant"}</span>
                <Choice
                  aria-label={zh ? "执行助手" : "Trigger provider"}
                  value={runtime.provider}
                  onChange={(e) => {
                    const provider = e.target.value;
                    select(
                      provider === "api"
                        ? {
                            provider,
                            profileId: profiles[0]?.id,
                            model: profiles[0]?.model,
                          }
                        : { provider },
                    );
                  }}
                >
                  {!providers.some((a) => a.id === runtime.provider) && (
                    <option disabled value={runtime.provider}>
                      {zh ? "选择可用助手" : "Select an available assistant"}
                    </option>
                  )}
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </Choice>
              </label>
            ) : (
              <label>
                <span>{zh ? "会话" : "Session"}</span>
                <Choice
                  aria-label={zh ? "目标会话" : "Target session"}
                  value={threadId}
                  onChange={(e) => chooseThread(e.target.value)}
                >
                  {!current && (
                    <option disabled value={threadId}>
                      {zh ? "选择会话" : "Select session"}
                    </option>
                  )}
                  {eligible.map((s) => (
                    <option value={s.id} key={s.id}>
                      {s.title} · {s.provider}
                    </option>
                  ))}
                </Choice>
              </label>
            )}
          </div>
        )}
        {fresh && (
          <>
            {!!instanceChoices.length && (
              <label>
                <span>{zh ? "配置实例" : "Instance"}</span>
                <Choice
                  aria-label={zh ? "配置实例" : "Instance"}
                  value={namedInstance(runtime.instanceId)}
                  onChange={(e) => {
                    const inst = instanceChoices.find(
                      (i) => i.id === e.target.value,
                    );
                    const profileId =
                      inst?.apiProfileId ||
                      (runtime.provider === "api"
                        ? profiles[0]?.id
                        : undefined);
                    select({
                      provider: runtime.provider,
                      instanceId: inst?.id,
                      profileId,
                      model:
                        inst?.defaultModel ||
                        profiles.find((p) => p.id === profileId)?.model,
                    });
                  }}
                >
                  <option value="">{zh ? "助手默认" : "Default"}</option>
                  {instanceChoices.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.name}
                    </option>
                  ))}
                </Choice>
              </label>
            )}
            <ModelField
              key={runtime.provider + ":" + runtime.instanceId}
              compact
              provider={runtime.provider}
              value={runtime}
              placeholder={zh ? "选择模型" : "Select model"}
              filterProfileId={
                instanceChoices.find((i) => i.id === runtime.instanceId)
                  ?.apiProfileId
              }
              onChange={(v) =>
                select({
                  provider: runtime.provider,
                  ...v,
                  instanceId: runtime.instanceId,
                })
              }
            />
          </>
        )}
        {!!receiver && (
          <p className="trigger-destination">
            <strong>
              {"name" in receiver ? receiver.name : receiver.title}
            </strong>
            {[
              "name" in receiver ? (zh ? "Bot 主对话" : "Bot home") : null,
              repos.find((r) => r.id === receiver.repoId)?.name,
              profiles.find((p) => p.id === receiver.profileId)?.name ||
                receiver.provider,
              receiver.model ||
                profiles.find((p) => p.id === receiver.profileId)?.model,
              receiver.policy,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        )}
        <label>
          <span>{zh ? "执行内容" : "Instructions"}</span>
          <TextField
            required
            rows={3}
            placeholder={
              zh ? "触发后交给助手的任务" : "What should the assistant do?"
            }
            value={prompt}
            onChange={(e) => write(e.target.value)}
          />
        </label>
        {!target && (
          <small role="status">
            {zh
              ? "请选择可用项目、会话和助手。"
              : "Choose an available destination and assistant."}
          </small>
        )}
        {needsRepo && !repo && (
          <small role="status">
            {zh
              ? "这个触发条件需要绑定项目。"
              : "This trigger requires a project."}
          </small>
        )}
        {hadBudget && (
          <div className="trigger-budget">
            <p role="status">
              {zh
                ? "旧触发器设置了 " +
                  (existing?.maxBudgetUsd??initial?.maxBudgetUsd) +
                  " 美元上限。此助手无法保证按金额停止，当前已暂停。"
                : "This rule is paused. Its previous " +
                  (existing?.maxBudgetUsd??initial?.maxBudgetUsd) +
                  " USD limit cannot be enforced by the assistant."}
            </p>
            <label>
              <input
                type="checkbox"
                checked={removeBudget}
                onChange={(e) => acknowledgeBudget(e.currentTarget.checked)}
              />
              {zh
                ? "移除旧的美元上限，允许按当前规则执行"
                : "Remove the old USD limit and allow this rule to run"}
            </label>
          </div>
        )}
        {failed && (
          <small role="alert">
            {failed.includes("5-field UTC")
              ? zh
                ? "请检查 UTC 时间，按分、时、日、月、星期依次填写。"
                : "Check the UTC schedule. Use minute, hour, day, month, weekday."
              : zh
                ? "未保存，已保留输入。" + failed
                : "Not saved. " + failed}
          </small>
        )}
        <div className="trigger-actions">
          <DraftSave ui={draft.ui} local={draft.local} busy={busy}/>
          <Action type="submit" variant="filled" disabled={busy || !valid}>
            <Check size={14} />
            {zh ? "保存并启用" : "Save and enable"}
          </Action>
        </div>
      </fieldset>
    </form>
  );
}
