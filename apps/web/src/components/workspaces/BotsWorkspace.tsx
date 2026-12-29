import { useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  Bot,
  CalendarClock,
  Edit3,
  Loader2,
  Play,
  RefreshCw,
  Save,
  Trash2,
} from "lucide-react";
import { Checkbox } from "@crackrammer/prism-design-react";
import type { BotConfig, PermissionPolicy } from "@prism-rover/protocol";
import { useCreateIntent } from "../automation/orchestration";
import { DraftLibrary, DraftSave, DesignHeader, useDesignDraft } from "../automation/DesignDraft";
import {
  acceptsRole,
  roleCopy,
  roleDefinition,
  roleDraftName,
  type RoleDraft,
} from "../automation/roleDraft.logic";
import { workspaceNavigation } from "@/store/workspaceNavigation";
import { connectedHost } from "@/store/hostStatus.logic";
import { profileAvailable } from "@/components/ui/modelCatalog.logic";
import { agentAvailable } from "@/store/agentAvailability";
import { Action, Choice, Field, TextField } from "@/components/ui/Controls";
import { ModelField } from "@/components/ui/ModelPicker";
import { BotHomeView } from "./BotHomeView";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";
import "./bots.css";

interface BotTemplate {
  key: string;
  name: string;
  titleZh: string;
  descriptionZh: string;
  descriptionEn: string;
  icon: string;
  policy: PermissionPolicy;
  systemPrompt: string;
  quickPromptZh: string;
  quickPromptEn: string;
}

const BOT_TEMPLATES: BotTemplate[] = [
  {
    key: "scout",
    name: "Scout",
    titleZh: "问题分诊与跨仓巡检",
    descriptionZh: "巡检仓库变更、未决工单与阻塞线程，生成优先级清晰的行动摘要。",
    descriptionEn:
      "Triages open issues, repo status, and blocked threads into a prioritized digest.",
    icon: "scout",
    policy: "auto",
    systemPrompt:
      "You are Scout, an engineering triage bot. Inspect git status, open issues/blockers, and produce a concise prioritized summary with concrete next actions. Never make destructive edits without approval.",
    quickPromptZh: "请巡检当前项目状态与近期改动，梳理需要优先处理的事项。",
    quickPromptEn: "Inspect current project status and recent changes, and list top priorities.",
  },
  {
    key: "review-buddy",
    name: "Review Buddy",
    titleZh: "PR 与 Diff 严格审阅",
    descriptionZh: "聚焦边界条件、安全隐患、并发缺陷与缺失单测，给出行级修复建议。",
    descriptionEn:
      "Reviews working diffs for logic bugs, security risks, edge cases, and missing tests.",
    icon: "review",
    policy: "request_review",
    systemPrompt:
      "You are Review Buddy, a strict staff-level code reviewer. Examine the active diff and recent commits, call out concrete bugs, security vulnerabilities, race conditions, and missing tests with exact file:line citations.",
    quickPromptZh: "请审阅当前工作区 Diff，按严重程度列出潜在 Bug、安全问题与改进建议。",
    quickPromptEn:
      "Review the current diff and report bugs, security risks, and test gaps by severity.",
  },
  {
    key: "ci-watch",
    name: "CI Watch",
    titleZh: "构建与测试守护",
    descriptionZh: "自动运行测试与静态检查，定位失败根因并给出最小化修复方案。",
    descriptionEn:
      "Runs tests/linters, isolates root causes of flaky or broken checks, and proposes minimal fixes.",
    icon: "ci",
    policy: "auto",
    systemPrompt:
      "You are CI Watch, a build & test reliability bot. Run the repository's test/lint commands, identify failing root causes cleanly, and propose minimal verified fixes without unrelated refactors.",
    quickPromptZh: "请检查当前仓库的构建与测试状态，如有失败请定位根因并提出修复方案。",
    quickPromptEn:
      "Check build and test health in this repo, isolate any failures, and propose fixes.",
  },
  {
    key: "release-notes",
    name: "Release Notes",
    titleZh: "版本日志与变更汇总",
    descriptionZh: "基于近期提交与 Diff 生成面向用户的结构化 Changelog 与升级提示。",
    descriptionEn: "Compiles recent commits and diffs into structured user-facing release notes.",
    icon: "release",
    policy: "request_review",
    systemPrompt:
      "You are Release Notes bot. Read recent git history and summarize user-facing features, bug fixes, breaking changes, and upgrade instructions in crisp Markdown.",
    quickPromptZh: "请根据近期提交记录整理一份清晰的版本更新日志（Markdown）。",
    quickPromptEn: "Draft clear user-facing release notes from recent git history in Markdown.",
  },
];

export function BotsWorkspace({ onSwitchToTriggers }: { onSwitchToTriggers: () => void }) {
  const zh = store((s) => s.locale === "zh");
  const t = (cn: string, en: string) => (zh ? cn : en);
  const viewOnly = store((s) => s.access === "view");
  const owner = store((s) => s.access === "control" && s.canManageAgents);
  const online = !!store(connectedHost);
  const repos = store((s) => s.repos);
  const agents = store((s) => s.agents);
  const host = store((s) => s.activeNodeId);
  const instances = store((s) => s.providerInstances);
  const savedProfiles = store((s) => s.apiProfiles);
  const apiProfiles = useMemo(
    () => savedProfiles.filter((p) => profileAvailable(p.id, instances)),
    [savedProfiles, instances],
  );
  const activeTree = store((s) => s.worktrees.find((w) => w.id === s.activeWorktreeId));
  const trees = store((s) => s.worktrees);
  const [removing, remove] = useState<BotConfig>();
  const activeRepo = repos.find((r) => r.id === activeTree?.repoId)?.id || "";
  const bots = useV2Store((s) => s.bots);
  const saving = useV2Store((s) => !!s.loading.bot);
  const running = useV2Store((s) => !!s.loading.botRun);
  const refresh = useV2Store((s) => s.refreshBots);
  const upsert = useV2Store((s) => s.upsertBot);
  const deleteBot = useV2Store((s) => s.deleteBot);
  const runBot = useV2Store((s) => s.runBot);
  const transport = store((s) => s.transport);
  const useNav = workspaceNavigation(transport);
  const selected = useNav((s) => s.bot);
  const select = useNav.getState().selectBot;
  const [quick, setQuick] = useState<Record<string, string>>({});
  const draft = useDesignDraft("role", owner, acceptsRole, roleDraftName);
  const v = draft.value;
  const change = (patch: Partial<RoleDraft>) => {
    if (v && !saving) draft.update({ ...v, ...patch });
  };
  const findTree = (repo: string) =>
    trees.find(
      (w) =>
        w.repoId === repo &&
        w.isMain &&
        w.status === "ready" &&
        (!w.targetId || w.targetId === "local"),
    );
  const tree = findTree(v?.repoId ?? activeRepo);
  const options = agents
    .filter((a) => a.id !== "api" && agentAvailable(a, tree?.id ?? ""))
    .map((a) => ({ id: a.id, label: a.label || a.id }));
  if (apiProfiles.length) options.push({ id: "api", label: t("API 端点", "API Profiles") });
  const engine = (provider: string) => {
    const profile = provider === "api" ? apiProfiles[0] : undefined;
    return { provider, model: profile?.model ?? "", profileId: profile?.id ?? "" };
  };
  useEffect(() => {
    if (online) void refresh();
  }, [online, refresh, transport]);
  const create = (template?: BotTemplate) => {
    if (!owner || v) return;
    select(null);
    remove(undefined);
    draft.open({
      name: template?.name ?? "",
      description: template ? t(template.descriptionZh, template.descriptionEn) : "",
      firstPrompt: template ? t(template.quickPromptZh, template.quickPromptEn) : "",
      icon: template?.icon ?? "bot",
      systemPrompt: template?.systemPrompt ?? "",
      repoId: activeRepo,
      policy: template?.policy ?? "auto",
      enabled: true,
      ...engine(options[0]?.id ?? ""),
    });
  };
  useCreateIntent("bots", owner && online, () => create());
  const edit = (bot: BotConfig) => {
    if (!owner || v) return;
    remove(undefined);
    draft.open({
      ...bot,
      repoId: bot.repoId ?? "",
      model: bot.model ?? "",
      profileId: bot.profileId ?? "",
      firstPrompt: "",
    });
  };
  const original = bots.find((b) => b.id === v?.id);
  const stale = !!v?.id && (!original || original.updatedAt !== v.updatedAt);
  const ready =
    !!v &&
    !!v.name.trim() &&
    (!v.repoId || !!tree) &&
    !stale &&
    online &&
    (!v.enabled ||
      (options.some((p) => p.id === v.provider) &&
        (v.provider !== "api" || apiProfiles.some((p) => p.id === v.profileId))));
  const save = async () => {
    if (!owner || !ready || saving || !v || transport !== store.getState().transport) return;
    const saved = await upsert(roleDefinition(v));
    if (saved) {
      if (v.firstPrompt) setQuick((prev) => ({ ...prev, [saved.id]: v.firstPrompt }));
      draft.finish();
    } else if (transport === store.getState().transport && connectedHost(store.getState()))
      void refresh();
  };
  const start = async (bot: BotConfig, prompt: string) => {
    if (running || viewOnly || !online || !bot.enabled) return;
    if (!prompt.trim()) {
      select(bot.id);
      return;
    }
    if (await runBot(bot, prompt.trim())) {
      setQuick((prev) => (prev[bot.id] === prompt ? { ...prev, [bot.id]: "" } : prev));
      select(bot.id);
    }
  };
  const active = bots.find((b) => b.id === selected);
  if (active && !v)
    return (
      <BotHomeView
        key={JSON.stringify([host, active.id])}
        bot={active}
        embedded
        onBack={() => select(null)}
        onEdit={edit}
      />
    );
  const policy = (p: PermissionPolicy) =>
    p === "request_review"
      ? t("逐步审批", "Request review")
      : p === "turbo"
        ? t("完全访问", "Full access")
        : t("自动", "Auto");
  const repo = (id?: string) =>
    id
      ? (repos.find((r) => r.id === id)?.name ?? t("项目不可用", "Project unavailable"))
      : t("独立工作区", "Dedicated workspace");

  return (
    <div className="orchestration-scroll">
      <div className="auto-column role-center">
        {v ? (
          <section data-testid="bot-definition" className="bot-definition role-definition">
            <DesignHeader
              busy={saving}
              ui={draft.ui}
              title={v.id ? t("编辑角色", "Edit role") : t("新建角色", "New role")}
              hint={t(
                "角色定义职责、工作区和权限。保存后，只有在你发出任务或授权触发器时才会运行。",
                "Define responsibilities, workspace and access. Saving does not start a task.",
              )}
            />
            <fieldset disabled={saving}>
              <div className="role-fields">
                <label>
                  {t("角色名称", "Role name")}
                  <Field
                    value={v.name}
                    required
                    maxLength={120}
                    onChange={(e) => change({ name: e.target.value })}
                    placeholder={t("例如，安全审计助手", "e.g., Security Auditor")}
                  />
                </label>
                <label>
                  {t("绑定项目", "Bound Repository")}
                  <Choice
                    aria-label={t("绑定项目", "Bound Repository")}
                    value={v.repoId}
                    disabled={!!v.threadId}
                    onChange={(e) => change({ repoId: e.target.value })}
                  >
                    <option value="">{repo()}</option>
                    {v.repoId && !repos.some((r) => r.id === v.repoId) && (
                      <option disabled value={v.repoId}>
                        {repo(v.repoId)}
                      </option>
                    )}
                    {repos.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </Choice>
                </label>
              </div>
              <label>
                {t("简介", "Description")}
                <Field
                  value={v.description}
                  onChange={(e) => change({ description: e.target.value })}
                  placeholder={t("一句话说明角色的职责", "What does this role focus on?")}
                />
              </label>
              <label>
                {t("角色指令", "Role System Prompt")}
                <TextField
                  rows={6}
                  value={v.systemPrompt}
                  onChange={(e) => change({ systemPrompt: e.target.value })}
                  placeholder={t(
                    "说明职责、检查步骤与输出格式",
                    "Describe responsibilities, checks and preferred output.",
                  )}
                />
              </label>
              <div className="role-fields">
                <label>
                  {t("助手", "Assistant")}
                  <Choice value={v.provider} onChange={(e) => change(engine(e.target.value))}>
                    {!options.some((p) => p.id === v.provider) && (
                      <option disabled value={v.provider}>
                        {t("选择可用助手", "Select an available assistant")}
                      </option>
                    )}
                    {options.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </Choice>
                </label>
                <div className="role-model">
                  {t("模型", "Model")}
                  <ModelField
                    provider={v.provider}
                    value={{
                      model: v.model || undefined,
                      profileId: v.provider === "api" ? v.profileId || undefined : undefined,
                    }}
                    onChange={(sel) =>
                      change({
                        model: sel.model ?? "",
                        profileId: v.provider === "api" ? (sel.profileId ?? "") : "",
                      })
                    }
                    hideEffort
                    compact
                    label=""
                    placeholder={t("助手默认模型", "Assistant default")}
                  />
                </div>
              </div>
              <div className="role-fields">
                <label>
                  {t("操作权限", "Permission policy")}
                  <Choice
                    value={v.policy}
                    onChange={(e) => change({ policy: e.target.value as PermissionPolicy })}
                  >
                    {(["request_review", "auto", "turbo"] as const).map((p) => (
                      <option key={p} value={p}>
                        {policy(p)}
                      </option>
                    ))}
                  </Choice>
                </label>
                <label className="role-enable">
                  <Checkbox
                    wrapLabel={false}
                    checked={v.enabled}
                    onChange={(e) => change({ enabled: e.target.checked })}
                  />
                  <span>{t("启用角色", "Enabled")}</span>
                </label>
              </div>
              {v.policy === "turbo" && (
                <p className="role-warning">
                  {t(
                    "完全访问允许助手直接执行写入操作，请核对绑定项目。",
                    "Full access allows writes without individual approvals. Check the bound project.",
                  )}
                </p>
              )}
            </fieldset>
            {stale ? (
              <div role="alert" className="role-warning">
                {t(
                  "主机版本已更改或已移除。可保留草稿或另存为停用的副本。",
                  "The host definition changed or was removed. Keep this draft or create a disabled copy.",
                )}
                <Action
                  disabled={saving}
                  onClick={() => {
                    select(null);
                    draft.update(roleCopy(v));
                  }}
                >
                  {t("另存为副本", "Create a copy")}
                </Action>
              </div>
            ) : !online ? (
              <p role="status">
                {t("主机离线，可先保存草稿。", "Host offline. You can still keep a draft.")}
              </p>
            ) : !ready && v.name.trim() ? (
              <p role="status">
                {t(
                  "请选择可用的本机项目、助手和模型。",
                  "Choose an available local project, assistant and model.",
                )}
              </p>
            ) : null}
            <footer>
              <DraftSave busy={saving} ui={draft.ui} local={draft.local} />
              <Action
                className="wb-primary"
                disabled={!ready || saving}
                onClick={() => void save()}
              >
                {saving ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />}
                {t("保存角色", "Save role")}
              </Action>
            </footer>
          </section>
        ) : (
          <>
            <div className="activity-intro">
              <Bot size={16} />
              <p>
                {owner
                  ? t(
                      "为重复性任务保留专用助手，可开始对话或绑定触发器。",
                      "Give recurring work a dedicated assistant. Chat directly or add a trigger.",
                    )
                  : t("由主机管理角色和授权。", "Roles and access are managed on the host.")}
              </p>
              <Action
                className="auto-back"
                disabled={!online}
                aria-label={t("刷新角色", "Refresh roles")}
                onClick={() => void refresh()}
              >
                <RefreshCw size={15} />
              </Action>
            </div>
            {owner && <DraftLibrary ui={draft.ui} items={draft.items} disabled={saving} />}
            <header className="roles-heading">
              <h2>
                {t("已保存的角色", "Saved roles")} <small>{bots.length}</small>
              </h2>
              <Action className="auto-back" onClick={onSwitchToTriggers}>
                <CalendarClock size={15} />
                {t("触发器", "Triggers")}
                <ArrowRight size={14} />
              </Action>
            </header>
            {!bots.length && (
              <p className="role-empty">
                {owner
                  ? t(
                      "从模板开始，或在「新建」中选择角色。",
                      "Start with a template or select Role in the New menu.",
                    )
                  : t("主机尚未添加角色。", "No roles on this host yet.")}
              </p>
            )}
            {bots.map((bot) => {
              const prompt = quick[bot.id] ?? "";
              return (
                <article key={bot.id} className="saved-role" data-testid="bot-card">
                  <header>
                    <Bot size={16} />
                    <button type="button" onClick={() => select(bot.id)}>
                      {bot.name}
                    </button>
                    {!bot.enabled && <small>{t("已停用", "Disabled")}</small>}
                    {owner && (
                      <>
                        <Action
                          variant="text"
                          title={t("编辑角色", "Edit role")}
                          onClick={() => edit(bot)}
                        >
                          <Edit3 size={15} />
                        </Action>
                        <Action
                          variant="text"
                          title={t("删除角色", "Delete role")}
                          disabled={saving || !online}
                          onClick={() => remove(bot)}
                        >
                          <Trash2 size={15} />
                        </Action>
                      </>
                    )}
                  </header>
                  {bot.description && <p>{bot.description}</p>}
                  <small>
                    {repo(bot.repoId)} · {[bot.provider, bot.model].filter(Boolean).join(" / ")} ·{" "}
                    {policy(bot.policy)}
                  </small>
                  {owner && removing?.id === bot.id && removing.updatedAt === bot.updatedAt && (
                    <div
                      className="bot-remove"
                      role="group"
                      aria-label={t("删除角色", "Delete role")}
                    >
                      <p>
                        {t(
                          "删除后保留对话记录，关联的触发器将暂停。",
                          "Keep conversations and pause linked triggers when deleting this role?",
                        )}
                      </p>
                      <Action onClick={() => remove(undefined)}>{t("取消", "Cancel")}</Action>
                      <Action
                        disabled={saving || !online}
                        onClick={() =>
                          void deleteBot(removing).then((ok) => {
                            if (ok) remove(undefined);
                          })
                        }
                      >
                        {t("确认删除", "Confirm deletion")}
                      </Action>
                    </div>
                  )}
                  {!viewOnly && bot.enabled && (
                    <div className="bot-initial">
                      <Field
                        value={prompt}
                        aria-label={t("快捷任务", "Quick task")}
                        placeholder={t(
                          "输入任务，或打开角色主页",
                          "Enter a task or open the role home",
                        )}
                        onChange={(e) =>
                          setQuick((prev) => ({ ...prev, [bot.id]: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (
                            e.key === "Enter" &&
                            !e.nativeEvent.isComposing &&
                            e.keyCode !== 229
                          ) {
                            e.preventDefault();
                            void start(bot, prompt);
                          }
                        }}
                      />
                      <Action
                        className="wb-secondary"
                        disabled={running || !online}
                        onClick={() => void start(bot, prompt)}
                      >
                        {prompt.trim() ? <Play size={14} /> : null}
                        {prompt.trim() ? t("运行", "Run") : t("进入主页", "Open Home")}
                      </Action>
                    </div>
                  )}
                </article>
              );
            })}
            {owner && (
              <>
                <header className="roles-heading">
                  <h2>{t("从模板开始", "Start from a template")}</h2>
                </header>
                <div className="role-templates">
                  {BOT_TEMPLATES.map((tpl) => (
                    <button key={tpl.key} type="button" onClick={() => create(tpl)}>
                      <span>
                        {zh ? tpl.titleZh : tpl.name}
                        <ArrowRight size={15} />
                      </span>
                      <small>{t(tpl.descriptionZh, tpl.descriptionEn)}</small>
                    </button>
                  ))}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
