import { useLayoutEffect, useRef, useState } from "react";
import { Bot, ChevronDown, GitBranch, Network, Plus, ShieldCheck, X } from "lucide-react";
import type { ApiProfile, SwarmSnapshot, Worktree } from "@prism-rover/protocol";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { agentAvailable } from "@/store/agentAvailability";
import { getAssistantDefault } from "@/store/defaultAssistant";
import { connectedHost } from "@/store/hostStatus.logic";
import { Action, Choice, Field } from "../ui/Controls";
import { ModelField } from "../ui/ModelPicker";
import { profileAvailable } from "../ui/modelCatalog.logic";
import { SnapshotFiles, useSnapshot } from "../inspector/SnapshotFiles";
import { DesignHeader, DraftSave, useDesignDraft } from "../automation/DesignDraft";
import { useCreateIntent } from "../automation/orchestration";
import "../automation/workflow.css";
import { formatSwarmProviderLabel } from "./swarmView.logic";
import {
  isTeamDraft,
  prepareSwarm,
  teamIssue,
  worker,
  type Person,
  type TeamDraft,
} from "./swarmEditor.logic";

type Provider = { id: string; label: string };
function candidates(s: ReturnType<typeof store.getState>, checkout: string) {
  const profiles = s.apiProfiles.filter((p) => profileAvailable(p.id, s.providerInstances));
  const providers: Provider[] = s.agents.filter(
    (a) =>
      !["agy", "api", "shell"].includes(a.id) &&
      agentAvailable(a, checkout) &&
      a.roleAccess !== "full" &&
      !s.providerInstances.some((i) => i.id === "inst_default_" + a.id && !i.enabled),
  );
  if (profiles.length) providers.push({ id: "api", label: "API" });
  return { providers, profiles };
}
function blank(): TeamDraft {
  const s = store.getState();
  const zh = s.locale === "zh";
  const tree = s.worktrees.find((w) => w.id === s.activeWorktreeId && w.status === "ready");
  const prior = s.threads.find(
    (t) => tree && t.id === s.activeThreadId && t.worktreeId === tree.id,
  );
  const pref = getAssistantDefault(s.activeNodeId);
  const { providers, profiles } = candidates(s, tree?.id ?? "");
  const provider =
    [prior?.provider, pref?.agent, providers[0]?.id].find((p) =>
      providers.some((a) => a.id === p),
    ) ?? "";
  const choice =
    prior?.provider === provider ? prior : pref?.agent === provider ? pref.selection : undefined;
  const profile =
    provider === "api"
      ? (profiles.find((p) => p.id === choice?.profileId) ?? profiles[0])
      : undefined;
  const coordinator: Person = {
    name: "lead",
    role: zh ? "协调者" : "Coordinator",
    provider,
    model:
      profile && profile.id !== choice?.profileId ? profile.model : choice?.model || profile?.model,
    profileId: profile?.id,
    profileRevision: profile?.updatedAt,
    policy: "request_review",
    workspaceMode: "inherit",
  };
  return {
    title: "",
    goal: "",
    baseWorktreeId: tree?.id ?? "",
    turns: "8",
    tokens: "250000",
    coordinator,
    members: [worker(coordinator, [], tree?.kind !== "folder", zh)],
  };
}

export function useTeamEditor() {
  const control = store((s) => s.access === "control");
  const online = !!store(connectedHost);
  const shelf = useDesignDraft(
    "swarm",
    control,
    isTeamDraft,
    (d) => d.title || d.goal.slice(0, 60),
  );
  const begin = () => {
    if (control && online) shelf.open(blank());
  };
  useCreateIntent("swarm", control && online, begin);
  return { ...shelf, begin };
}

function MemberFields({
  value: p,
  update,
  zh,
  git,
  providers,
  profiles,
  lead,
  disabled,
}: {
  value: Person;
  update: (patch: Partial<Person>) => void;
  zh: boolean;
  git: boolean;
  providers: Provider[];
  profiles: ApiProfile[];
  lead: boolean;
  disabled: boolean;
}) {
  const t = (a: string, b: string) => (zh ? a : b);
  return (
    <div className="member-fields">
      <div className="flow-fields">
        <label>
          {t("代号", "Handle")}
          <Field value={p.name} maxLength={24} onChange={(e) => update({ name: e.target.value })} />
        </label>
        <label>
          {t("职责", "Role")}
          <Field value={p.role} maxLength={96} onChange={(e) => update({ role: e.target.value })} />
        </label>
        <label>
          {t("助手", "Assistant")}
          <Choice
            value={p.provider}
            aria-label={t("助手", "Assistant")}
            disabled={disabled}
            onChange={(e) => {
              const next = e.target.value;
              const profile = next === "api" ? profiles[0] : undefined;
              update({
                provider: next,
                model: profile?.model,
                profileId: profile?.id,
                profileRevision: profile?.updatedAt,
                instanceId: undefined,
              });
            }}
          >
            {!providers.some((a) => a.id === p.provider) && (
              <option disabled value={p.provider}>
                {p.provider || t("未配置助手", "No assistant configured")}
              </option>
            )}
            {providers.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </Choice>
        </label>
        <label>
          {t("权限", "Access")}
          <Choice
            value={p.policy}
            disabled={disabled}
            onChange={(e) =>
              update({ policy: e.target.value === "auto" ? "auto" : "request_review" })
            }
          >
            <option value="request_review">{t("请求审批", "Request review")}</option>
            <option value="auto">{t("自动", "Auto")}</option>
          </Choice>
        </label>
        {p.provider === "api" && (
          <label>
            {t("模型配置", "API profile")}
            <Choice
              value={
                profiles.some((x) => x.id === p.profileId && x.updatedAt === p.profileRevision)
                  ? p.profileId
                  : ""
              }
              disabled={disabled}
              onChange={(e) => {
                const profile = profiles.find((x) => x.id === e.target.value);
                if (profile)
                  update({
                    profileId: profile.id,
                    model: profile.model,
                    instanceId: undefined,
                    profileRevision: profile.updatedAt,
                  });
              }}
            >
              <option value="" disabled>
                {t("选择配置", "Select profile")}
              </option>
              {profiles.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </Choice>
          </label>
        )}
        <div className="person-model">
          {t("模型", "Model")}
          <ModelField
            key={p.provider + "." + p.profileId}
            provider={p.provider}
            disabled={!p.provider || disabled}
            filterProfileId={p.profileId}
            value={p}
            compact
            hideEffort
            label=""
            onChange={(selection) => {
              const id = selection.profileId ?? p.profileId;
              update({
                profileId: id,
                profileRevision: profiles.find((x) => x.id === id)?.updatedAt,
                model: selection.model,
                instanceId: selection.instanceId,
              });
            }}
          />
        </div>
        {!lead && (
          <label>
            {t("文件范围", "Files")}
            <Choice
              disabled={disabled}
              value={p.workspaceMode}
              onChange={(e) =>
                update({ workspaceMode: e.target.value === "worktree" ? "worktree" : "inherit" })
              }
            >
              <option disabled={!git} value="worktree">
                {t("独立工作树", "Isolated worktree")}
              </option>
              <option value="inherit">{t("共享原工作区", "Shared checkout")}</option>
            </Choice>
          </label>
        )}
      </div>
      {!lead && (
        <textarea
          rows={2}
          aria-label={t("首次任务", "Initial assignment")}
          value={p.brief ?? ""}
          maxLength={16000}
          placeholder={t(
            "可选。填写后启动时直接分派，留空则等待协调者。",
            "Optional. Assign immediately on launch or leave blank to wait for the lead.",
          )}
          onChange={(e) => update({ brief: e.target.value })}
        />
      )}
    </div>
  );
}

function LaunchReview({
  d,
  tree,
  zh,
  busy,
  close,
  launch,
}: {
  d: TeamDraft;
  tree: Worktree;
  zh: boolean;
  busy: boolean;
  close: () => void;
  launch: (input: NonNullable<ReturnType<typeof prepareSwarm>>) => void;
}) {
  const t = (a: string, b: string) => (zh ? a : b);
  const files = useSnapshot(tree);
  const isolated = d.members.filter((m) => m.workspaceMode === "worktree");
  const input = files.snapshot && prepareSwarm(d, tree, files.snapshot, files.paths);
  const starters = [d.coordinator, ...d.members.filter((m) => m.brief?.trim())]
    .map((p) => "@" + p.name)
    .join(", ");
  return (
    <section className="team-review" data-testid="swarm-preflight">
      <h3>{t("确认启动范围", "Confirm launch")}</h3>
      <p>
        {t("首轮接收者", "First recipients")} · {starters}
      </p>
      <p>
        {t(
          "共同目标、首次任务和留言对全队可见。共享原工作区的助手可以读取本地修改，写入受各自的审批策略约束。",
          "Goals, assignments and board messages are shared with the team. Shared members see local changes. Each assistant follows its own access policy.",
        )}
      </p>
      {isolated.length > 0 ? (
        <>
          <strong>
            {t("隔离副本", "Isolated copies")} · {isolated.length}
          </strong>
          <SnapshotFiles draft={files} zh={zh} />
        </>
      ) : files.error ? (
        <p role="alert">{files.error}</p>
      ) : (
        <p>
          {tree.branch} {files.snapshot?.head.slice(0, 8)}
        </p>
      )}
      {!files.snapshot && !files.error && (
        <small role="status">{t("正在核对工作区…", "Checking workspace…")}</small>
      )}
      <div className="flow-actions">
        <small>
          {d.turns} {t("轮", "turns")} · {Number(d.tokens).toLocaleString()} tokens
        </small>
        <span className="flow-spacer" />
        <Action variant="text" disabled={busy} onClick={close}>
          {t("继续编辑", "Edit team")}
        </Action>
        <Action
          variant="solid"
          data-testid="swarm-launch"
          disabled={busy || !input}
          onClick={() => {
            if (input) launch(input);
          }}
        >
          {busy ? t("正在启动…", "Launching…") : t("确认启动", "Launch Swarm")}
        </Action>
      </div>
    </section>
  );
}

export function SwarmEditor({
  shelf,
  d,
  created,
}: {
  shelf: ReturnType<typeof useTeamEditor>;
  d: TeamDraft;
  created: (s: SwarmSnapshot) => void;
}) {
  const zh = store((s) => s.locale === "zh");
  const t = (a: string, b: string) => (zh ? a : b);
  const transport = store((s) => s.transport);
  const repos = store((s) => s.repos);
  const trees = store((s) => s.worktrees);
  const online = !!store(connectedHost);
  const [focus, select] = useState(-2);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const [review, show] = useState<TeamDraft>();
  const bottom = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    if (review === d) bottom.current?.scrollIntoView({ block: "nearest" });
  }, [review, d]);
  store((s) => s.apiProfiles);
  store((s) => s.agents);
  store((s) => s.providerInstances);
  const { providers, profiles } = candidates(store.getState(), d.baseWorktreeId);
  const tree = trees.find((w) => w.id === d.baseWorktreeId);
  const issue = teamIssue(
    d,
    tree,
    providers.map((x) => x.id),
    profiles,
    zh,
  );
  const checking = review === d && !issue && tree && online;
  const patch = (change: Partial<TeamDraft>) => {
    show(undefined);
    fail("");
    shelf.update({ ...d, ...change });
  };
  async function start(params: NonNullable<ReturnType<typeof prepareSwarm>>) {
    const s = store.getState();
    if (
      !checking ||
      busy ||
      s.transport !== transport ||
      s.access !== "control" ||
      !connectedHost(s)
    )
      return;
    fail("");
    wait(true);
    try {
      const { swarm } = await transport.call("swarm.create", params);
      if (store.getState().transport !== transport || !mounted.current) return;
      shelf.finish();
      created(swarm);
    } catch (e) {
      if (mounted.current) {
        fail(e instanceof Error ? e.message : String(e));
        show(undefined);
      }
    } finally {
      if (mounted.current) wait(false);
    }
  }
  return (
    <div className="orchestration-scroll">
      <div className="auto-column">
        <div className="workflow-studio">
          <div className="design-page team-designer" data-testid="swarm-create-form">
            <DesignHeader
              title={t("新建 Swarm", "New Swarm")}
              ui={shelf.ui}
              busy={busy}
              hint={t(
                "设置共同目标。协调者分派任务，成员在各自的会话里工作。",
                "Give the team a shared goal. The lead coordinates work across independent sessions.",
              )}
            />
            <fieldset disabled={busy || !!checking}>
              <div className="flow-fields">
                <label>
                  {t("团队名称", "Team name")}
                  <Field
                    value={d.title}
                    maxLength={100}
                    placeholder={t("例如，销售看板复核", "e.g. Sales dashboard review")}
                    onChange={(e) => patch({ title: e.target.value })}
                  />
                </label>
                <label>
                  {t("项目与工作区", "Project and checkout")}
                  <Choice
                    value={tree?.id ?? ""}
                    disabled={busy || !!checking}
                    onChange={(e) => patch({ baseWorktreeId: e.target.value })}
                  >
                    <option value="" disabled>
                      {t("选择工作区", "Choose checkout")}
                    </option>
                    {trees
                      .filter((x) => x.status === "ready")
                      .map((w) => (
                        <option key={w.id} value={w.id}>
                          {repos.find((r) => r.id === w.repoId)?.name ?? w.repoId} /{" "}
                          {w.branch || w.name}
                        </option>
                      ))}
                  </Choice>
                </label>
              </div>
              <label className="team-goal">
                {t("共同目标", "Shared goal")}
                <textarea
                  rows={2}
                  maxLength={32000}
                  placeholder={t(
                    "说明预期成果和验收条件",
                    "Describe the outcome and acceptance criteria",
                  )}
                  value={d.goal}
                  onChange={(e) => patch({ goal: e.target.value })}
                />
              </label>
              <div className="design-section">
                <h3>{t("团队分工", "Team roles")}</h3>
              </div>
              <div className="flow-steps">
                {[d.coordinator, ...d.members].map((p, i) => {
                  const lead = i === 0,
                    index = i - 1,
                    open = focus === index;
                  const Icon = lead ? Network : p.workspaceMode === "inherit" ? Bot : GitBranch;
                  const label =
                    providers.find((a) => a.id === p.provider)?.label ||
                    formatSwarmProviderLabel(p.provider) ||
                    t("待选择", "Choose assistant");
                  const update = (fields: Partial<Person>) =>
                    patch(
                      lead
                        ? { coordinator: { ...p, ...fields } }
                        : {
                            members: d.members.map((m, n) =>
                              n === index ? { ...p, ...fields } : m,
                            ),
                          },
                    );
                  return (
                    <div key={i} className="flow-node" data-open={open}>
                      <span className="flow-index">
                        <Icon size={16} />
                      </span>
                      <div className="flow-body">
                        <div className="flow-line">
                          <button
                            className="design-node"
                            type="button"
                            aria-expanded={open}
                            onClick={() => select(open ? -2 : index)}
                          >
                            <strong>
                              {p.role || t("成员", "Member")} · @{p.name}
                              <ChevronDown size={13} />
                            </strong>
                            <small>
                              {label}
                              {p.model ? " / " + p.model : ""} ·{" "}
                              {p.workspaceMode === "inherit"
                                ? t("共享原工作区", "Shared checkout")
                                : t("独立工作树", "Isolated worktree")}{" "}
                              ·{" "}
                              {p.policy === "auto"
                                ? t("自动", "Auto")
                                : t("请求审批", "Request review")}
                            </small>
                          </button>
                          {!lead && (
                            <Action
                              variant="text"
                              aria-label={t("移除成员", "Remove worker") + " " + p.name}
                              onClick={() => {
                                patch({ members: d.members.filter((_, n) => n !== index) });
                                select(-2);
                              }}
                            >
                              <X size={16} />
                            </Action>
                          )}
                        </div>
                        {open && (
                          <MemberFields
                            value={p}
                            update={update}
                            zh={zh}
                            lead={lead}
                            providers={providers}
                            profiles={profiles}
                            git={tree?.kind !== "folder"}
                            disabled={busy || !!checking}
                          />
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="flow-palette">
                <Action
                  variant="outlined"
                  onClick={() => {
                    select(d.members.length);
                    patch({
                      members: [
                        ...d.members,
                        worker(d.coordinator, d.members, tree?.kind !== "folder", zh),
                      ],
                    });
                  }}
                >
                  <Plus size={14} />
                  {t("添加成员", "Add member")}
                </Action>
              </div>
              <div className="flow-fields">
                <label>
                  {t("协作轮次上限", "Turn limit")}
                  <Field
                    type="number"
                    value={d.turns}
                    min={1}
                    max={500}
                    onChange={(e) => patch({ turns: e.target.value })}
                  />
                </label>
                <label>
                  {t("可计量 Token 上限", "Metered token limit")}
                  <Field
                    type="number"
                    value={d.tokens}
                    min={5000}
                    max={20000000}
                    onChange={(e) => patch({ tokens: e.target.value })}
                  />
                </label>
              </div>
              <small>
                {t(
                  "全队共用预算。达到任一上限后暂停新分派，已在运行的轮次可能超出上限。",
                  "The shared budget pauses new assignments at either limit. Work in progress may exceed the token limit.",
                )}
              </small>
            </fieldset>
            <div ref={bottom}>
              {error && (
                <p className="flow-error" role="alert">
                  {error}
                </p>
              )}
              {checking ? (
                <LaunchReview
                  d={d}
                  tree={tree}
                  zh={zh}
                  busy={busy}
                  close={() => show(undefined)}
                  launch={start}
                />
              ) : (
                <div className="flow-actions">
                  <ShieldCheck size={15} />
                  <small role="status">
                    {issue ??
                      (online
                        ? t("草稿保留在本设备，不会启动任务。", "Local drafts never start work.")
                        : t("主机离线", "Host offline"))}
                  </small>
                  <span className="flow-spacer" />
                  <DraftSave ui={shelf.ui} busy={busy} local={shelf.local} />
                  <Action
                    variant="solid"
                    disabled={busy || !!issue || !online}
                    data-testid="swarm-review"
                    onClick={() => show(d)}
                  >
                    {t("检查并启动", "Review launch")}
                  </Action>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
