import { workspaceNavigation } from "@/store/workspaceNavigation";
import "./bots.css";
import { profileAvailable } from "@/components/ui/modelCatalog.logic";
import { agentAvailable } from "@/store/agentAvailability";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Clock,
  Edit3,
  FolderGit2,
  HelpCircle,
  Loader2,
  Play,
  Plus,
  Save,
  Shield,
  Sparkles,
  Trash2,
} from "lucide-react";
import { Checkbox, Tag } from "@crackrammer/prism-design-react";
import type { BotConfig, PermissionPolicy } from "@prism-rover/protocol";
import { Action, Choice, Field, TextField } from "@/components/ui/Controls";
import { ModelField } from "@/components/ui/ModelPicker";
import { ExpandSidebar, ResumePanel } from "@/components/canvas/WorkspaceStart";
import { BotHomeView } from "./BotHomeView";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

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
    descriptionEn: "Triages open issues, repo status, and blocked threads into a prioritized digest.",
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
    descriptionEn: "Reviews working diffs for logic bugs, security risks, edge cases, and missing tests.",
    icon: "review",
    policy: "request_review",
    systemPrompt:
      "You are Review Buddy, a strict staff-level code reviewer. Examine the active diff and recent commits, call out concrete bugs, security vulnerabilities, race conditions, and missing tests with exact file:line citations.",
    quickPromptZh: "请审阅当前工作区 Diff，按严重程度列出潜在 Bug、安全问题与改进建议。",
    quickPromptEn: "Review the current diff and report bugs, security risks, and test gaps by severity.",
  },
  {
    key: "ci-watch",
    name: "CI Watch",
    titleZh: "构建与测试守护",
    descriptionZh: "自动运行测试与静态检查，定位失败根因并给出最小化修复方案。",
    descriptionEn: "Runs tests/linters, isolates root causes of flaky or broken checks, and proposes minimal fixes.",
    icon: "ci",
    policy: "auto",
    systemPrompt:
      "You are CI Watch, a build & test reliability bot. Run the repository's test/lint commands, identify failing root causes cleanly, and propose minimal verified fixes without unrelated refactors.",
    quickPromptZh: "请检查当前仓库的构建与测试状态，如有失败请定位根因并提出修复方案。",
    quickPromptEn: "Check build and test health in this repo, isolate any failures, and propose fixes.",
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

export interface BotsWorkspaceProps {
  embedded?: boolean;
  onSwitchToTriggers?: () => void;
}

export function BotsWorkspace({
  embedded = false,
  onSwitchToTriggers,
}: BotsWorkspaceProps = {}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const owner=useWorkbenchStore(s=>s.access==="control"&&s.canManageAgents);
  const repos = useWorkbenchStore((s) => s.repos);
  const agents = useWorkbenchStore((s) => s.agents);
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const instances = useWorkbenchStore((s) => s.providerInstances);
  const savedProfiles = useWorkbenchStore((s) => s.apiProfiles);
  const apiProfiles = useMemo(()=>savedProfiles.filter(p=>profileAvailable(p.id,instances)),[savedProfiles,instances]);
  const activeTree = useWorkbenchStore(s=>s.worktrees.find(w=>w.id===s.activeWorktreeId));
  const trees=useWorkbenchStore(s=>s.worktrees);
  const definition=useRef<HTMLElement>(null);
  const [removing,remove]=useState<BotConfig>();
  const activeRepo=repos.find(r=>r.id===activeTree?.repoId)?.id||"";
  const [firstPrompt,setFirstPrompt]=useState("");
  const setWorkspaceView = useWorkbenchStore((s) => s.setWorkspaceView);

  const bots = useV2Store((s) => s.bots);
  const saving = useV2Store((s) => !!s.loading.bot);
  const running = useV2Store((s) => !!s.loading.botRun);
  const refreshBots = useV2Store((s) => s.refreshBots);
  const upsertBot = useV2Store((s) => s.upsertBot);
  const deleteBot = useV2Store((s) => s.deleteBot);
  const runBot = useV2Store((s) => s.runBot);

  const [guideOpen, setGuideOpen] = useState(true);
  const useNav = workspaceNavigation(useWorkbenchStore(s=>s.transport));
  const selectedBotId=useNav(s=>s.bot);
  const setSelectedBotId=useNav.getState().selectBot;
  const [editing, setEditing] = useState<Partial<BotConfig> | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [repoId, setRepoId] = useState("");
  const [provider, setProvider] = useState("codex");
  const [model, setModel] = useState("");
  const [profileId, setProfileId] = useState("");
  const [policy, setPolicy] = useState<PermissionPolicy>("auto");
  const [enabled, setEnabled] = useState(true);
  const [quickPrompts, setQuickPrompts] = useState<Record<string, string>>({});

  useEffect(() => {
    void refreshBots();
  }, [refreshBots]);

  useEffect(() => {
    if (bots.length > 0) setGuideOpen(false);
  }, [bots.length]);

  useEffect(()=>{
    if(editing)definition.current?.scrollIntoView({block:"start"});
  },[editing]);

  const projectTree=trees.find(w=>w.repoId===repoId && w.isMain && w.status==="ready" && (!w.targetId||w.targetId==="local"));
  const providerOptions = useMemo(() => {
    const list=agents.filter(a=>a.id!=="api" && agentAvailable(a,projectTree?.id||"")).map(a=>({
      id:a.id,label:a.label || a.id, available:true,
    }));
    if(apiProfiles.length>0)list.push({id:"api", label:zh?"API 端点":"API Profiles", available:true});
    return list;
  }, [agents,apiProfiles,projectTree,zh]);

  const defaultProviderId =
    providerOptions.find((p) => p.available)?.id ??
    providerOptions[0]?.id ??
    "codex";

  const openCreateForm = () => {
    setEditing({});
    setGuideOpen(false);
    remove(undefined);
    setFirstPrompt("");
    setName("");
    setDescription("");
    setSystemPrompt("");
    setRepoId(activeRepo);
    setProvider(defaultProviderId);
    setModel(defaultProviderId==="api" ? (apiProfiles[0]?.model??""):"");
    setProfileId(defaultProviderId === "api" ? (apiProfiles[0]?.id ?? "") : "");
    setPolicy("auto");
    setEnabled(true);
  };

  const openEditForm = (bot: BotConfig) => {
    setEditing(bot);
    setGuideOpen(false);
    remove(undefined);
    setFirstPrompt("");
    setName(bot.name);
    setDescription(bot.description);
    setSystemPrompt(bot.systemPrompt);
    setRepoId(bot.repoId ?? "");
    setProvider(bot.provider || defaultProviderId);
    setModel(bot.model ?? "");
    setProfileId(bot.profileId ?? "");
    setPolicy(bot.policy || "auto");
    setEnabled(bot.enabled);
  };

  const installTemplate = (tpl: BotTemplate) => {
    openCreateForm();
    setEditing({icon:tpl.icon});
    setName(tpl.name);
    setDescription(zh ? tpl.descriptionZh : tpl.descriptionEn);
    setSystemPrompt(tpl.systemPrompt);
    setPolicy(tpl.policy);
    setFirstPrompt(zh ? tpl.quickPromptZh : tpl.quickPromptEn);
  };

  const canSave=!!name.trim() && (!repoId||!!projectTree) &&
    (!enabled || (providerOptions.some(p=>p.id===provider) && (provider!=="api" || apiProfiles.some(p=>p.id===profileId))));
  const handleSave = async () => {
    if (!canSave || saving) return;
    const saved = await upsertBot({
      id: editing?.id,
      updatedAt:editing?.updatedAt,
      name: name.trim(),
      description: description.trim(),
      icon: editing?.icon || "bot",
      systemPrompt: systemPrompt.trim(),
      repoId,
      provider,
      model,
      profileId,
      policy,
      enabled,
    });
    if (saved) {
      if(firstPrompt)setQuickPrompts(prev=>({...prev,[saved.id]:firstPrompt}));
      setEditing(null);
    }
  };

  const start=async(bot:BotConfig,prompt:string)=>{
    if(running)return;
    if(!prompt.trim()){setSelectedBotId(bot.id);return;}
    if(await runBot(bot,prompt.trim())) {
      setQuickPrompts(prev=>prev[bot.id]===prompt?{...prev,[bot.id]:""}:prev);
      setSelectedBotId(bot.id);
    }
  };

  const repoNameOf = (id?: string) =>
    id
      ? (repos.find((r) => r.id === id)?.name ?? id)
      : zh
        ? "独立工作区"
        : "Dedicated workspace";

  const policyLabel = (p: string) =>
    p === "turbo"
      ? "Turbo"
      : p === "request_review"
        ? zh
          ? "逐步审批"
          : "Review"
        : "Auto";

  const activeBot = selectedBotId ? bots.find((b) => b.id === selectedBotId) ?? null : null;

  if (activeBot && !editing) {
    return (
      <BotHomeView key={JSON.stringify([host,activeBot.id])}
        bot={activeBot}
        embedded={embedded}
        onBack={() => setSelectedBotId(null)}
        onEdit={(b) => openEditForm(b)}
      />
    );
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Header */}
      <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-2">
          {!embedded && <ExpandSidebar />}
          <Bot className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          <h2 className="shrink-0 text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">
            Bots
          </h2>
          <span className="hidden min-w-0 truncate text-[11.5px] text-[var(--text-muted)] xl:inline">
            {zh
              ? "可复用的自动化工程助手与定时巡检角色"
              : "Reusable specialized engineering assistants"}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Action
            type="button"
            onClick={() => setGuideOpen((v) => !v)}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <HelpCircle className="h-3.5 w-3.5" />
            <span>{zh ? "如何使用" : "Guide"}</span>
          </Action>
          {owner && (
            <Action
              type="button"
              onClick={openCreateForm}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--btn-primary-fg)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{zh ? "新建 Bot" : "New Bot"}</span>
            </Action>
          )}
          {!embedded && <ResumePanel />}
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
        <div className="mx-auto max-w-4xl space-y-6">
          {/* Collapsible 3-Step Usage Guide */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
            <Action
              type="button"
              aria-expanded={guideOpen}
              onClick={() => setGuideOpen((v) => !v)}
              className="flex w-full items-center justify-between gap-2 text-left text-[12.5px] font-semibold text-[var(--text-primary)]"
            >
              <span className="flex items-center gap-2">
                {guideOpen ? (
                  <ChevronDown className="h-4 w-4 text-[var(--text-muted)]" />
                ) : (
                  <ChevronRight className="h-4 w-4 text-[var(--text-muted)]" />
                )}
                <Sparkles className="h-4 w-4 text-[var(--accent-sky)]" />
                <span>{zh ? "三步上手 PrismRover Bots" : "How to Use PrismRover Bots in 3 Steps"}</span>
              </span>
              <span className="text-[11px] font-normal text-[var(--text-muted)]">
                {guideOpen ? (zh ? "收起" : "Hide") : (zh ? "展开说明" : "Show guide")}
              </span>
            </Action>
            {guideOpen && (
              <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-3 text-[12px]">
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 space-y-1">
                  <div className="font-semibold text-[var(--text-primary)]">
                    1. {zh ? "定义角色与专属模型" : "Define Role & Engine"}
                  </div>
                  <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                    {zh
                      ? "直接启用下方预置模板，或自定义系统指令（System Prompt）、引擎（Codex / Claude Code / API）与具体模型。"
                      : "Start from a built-in template or configure custom instructions, engine (Codex / Claude / API), and model."}
                  </p>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 space-y-1">
                  <div className="font-semibold text-[var(--text-primary)]">
                    2. {zh ? "绑定项目或全局运行" : "Bind Repo or Run Globally"}
                  </div>
                  <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                    {zh
                      ? "绑定单个仓库时自动注入该仓库记忆与 Rover 全局记忆；选择「全局」则可作为跨项目顾问随时对话。"
                      : "Bind a repository to inherit .prover/memory/, or keep it Global for cross-project assistance."}
                  </p>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 space-y-1">
                  <div className="font-semibold text-[var(--text-primary)]">
                    3. {zh ? "一键触发或挂载定时" : "Run On-Demand or Scheduled"}
                  </div>
                  <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                    {zh
                      ? "点击「立即运行」直接开启该 Bot 的专属持久会话；也可前往「定时与自动化」绑定 Cron 规则，所有写操作均受权限护栏保护。"
                      : "Click Run to jump into its persistent thread, or attach Cron schedules in Automations with full approval guardrails."}
                  </p>
                </div>
              </div>
            )}
          </section>

          {/* Create / Edit Bot Form */}
          {owner && editing && (
            <section ref={definition} data-testid="bot-definition" className="bot-definition space-y-3 rounded-xl border border-[var(--accent-sky)]/45 bg-[var(--bg-surface)] p-4">
              <div className="flex items-center justify-between">
                <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                  {editing.id
                    ? zh
                      ? `编辑 Bot · ${editing.name}`
                      : `Edit Bot · ${editing.name}`
                    : zh
                      ? "新建自定义 Bot"
                      : "Create Custom Bot"}
                </h3>
                <Action
                  type="button"
                  onClick={() => setEditing(null)}
                  className="text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  {zh ? "关闭" : "Close"}
                </Action>
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                  <span>{zh ? "Bot 名称 *" : "Bot Name *"}</span>
                  <Field
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={zh ? "如：安全审计助手 / 晨间巡检" : "e.g., Security Auditor"}
                  />
                </label>
                <label className="space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                  <span>{zh ? "绑定项目" : "Bound Repository"}</span>
                  <Choice aria-label={zh?"绑定项目":"Bound Repository"} value={repoId} disabled={!!editing.threadId} onChange={(e) => setRepoId(e.target.value)}>
                    <option value="">
                      {zh ? "独立工作区" : "Dedicated workspace"}
                    </option>
                    {repos.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </Choice>
                </label>
              </div>

              <label className="block space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                <span>{zh ? "简介" : "Short Description"}</span>
                <Field
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={zh ? "一句话说明这个 Bot 的职责" : "What does this bot focus on?"}
                />
              </label>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <label className="space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                  <span>{zh ? "执行引擎" : "Engine"}</span>
                  <Choice
                    value={provider}
                    onChange={(e) => {
                      const next = e.target.value;
                      setProvider(next);
                      const firstProf = next === "api" ? apiProfiles[0] : undefined;
                      setProfileId(firstProf?.id ?? "");
                      setModel(firstProf?.model ?? "");
                    }}
                  >
                    {!providerOptions.some(p=>p.id===provider)&&<option disabled value={provider}>{zh?"选择可用助手":"Select an available assistant"}</option>}
                    {providerOptions.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </Choice>
                </label>

                <div className="space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                  <span className="block">{zh ? "模型 / API Profile" : "Model / Profile"}</span>
                  <ModelField
                    provider={provider}
                    value={{
                      model: model || undefined,
                      profileId: provider === "api" ? profileId || undefined : undefined,
                    }}
                    onChange={(sel) => {
                      setModel(sel.model ?? "");
                      setProfileId(provider === "api" ? sel.profileId ?? "" : "");
                    }}
                    allowManual
                    hideEffort
                    compact
                    label=""
                    placeholder={
                      provider === "api"
                        ? zh
                          ? "自动选用 Profile 模型"
                          : "Auto-pick profile model"
                        : zh
                          ? "引擎默认模型"
                          : "Engine default"
                    }
                  />
                </div>

                <label className="space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                  <span>{zh ? "操作权限" : "Permission Policy"}</span>
                  <Choice
                    value={policy}
                    onChange={(e) => setPolicy(e.target.value as PermissionPolicy)}
                  >
                    <option value="request_review">
                      {zh ? "Request Review（逐步审批）" : "Request Review"}
                    </option>
                    <option value="auto">
                      {zh ? "Auto（读写放行，高危审批）" : "Auto"}
                    </option>
                    <option value="turbo">
                      {zh ? "Turbo（全自动放行）" : "Turbo"}
                    </option>
                  </Choice>
                </label>
              </div>

              <label className="block space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                <span>{zh ? "角色系统指令 (System Prompt)" : "Role System Prompt"}</span>
                <TextField
                  rows={4}
                  value={systemPrompt}
                  onChange={(e) => setSystemPrompt(e.target.value)}
                  placeholder={
                    zh
                      ? "告诉 Bot 它的职责边界、检查清单与输出格式…"
                      : "Describe the bot's responsibilities, checklist, and output style…"
                  }
                />
              </label>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                  <Checkbox
                    wrapLabel={false}
                    checked={enabled}
                    onChange={(e) => setEnabled(e.target.checked)}
                  />
                  <span>{zh ? "启用此 Bot" : "Enabled"}</span>
                  {repoId&&!projectTree?<span role="status">{zh?"请选择可用的本机项目":"Choose a local project with a ready main checkout"}</span>:
                    !canSave&&!!name.trim()&&<span role="status">{zh?"请选择可用助手和模型":"Select an available assistant and model"}</span>}
                </label>
                <div className="flex items-center gap-1.5">
                  <Action type="button" onClick={() => setEditing(null)}>
                    {zh ? "取消" : "Cancel"}
                  </Action>
                  <Action
                    type="button"
                    disabled={saving || !canSave}
                    onClick={() => void handleSave()}
                    className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-40"
                  >
                    {saving ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Save className="h-3.5 w-3.5" />
                    )}
                    <span>{zh ? "保存 Bot" : "Save Bot"}</span>
                  </Action>
                </div>
              </div>
            </section>
          )}

          {/* Saved Bots List */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                {zh ? `我的 Bots (${bots.length})` : `My Bots (${bots.length})`}
              </h3>
              <Action
                type="button"
                onClick={() => {
                  if (onSwitchToTriggers) onSwitchToTriggers();
                  else setWorkspaceView("automations");
                }}
                className="inline-flex items-center gap-1 text-[11.5px] text-[var(--accent-sky)] hover:underline"
              >
                <Clock className="h-3.5 w-3.5" />
                <span>{zh ? "前往定时与自动化 →" : "Manage schedules →"}</span>
              </Action>
            </div>

            {bots.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-[12px] text-[var(--text-muted)]">
                {zh
                  ? "还没有已保存的 Bot。使用下方的模板，或点击右上角「新建 Bot」。"
                  : "No saved bots yet. Use a template below or create a custom bot."}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {bots.map((bot) => {
                  const quickPrompt = quickPrompts[bot.id] ?? "";
                  return (
                    <div
                      key={bot.id} data-testid="bot-card"
                      className="flex flex-col justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
                    >
                      <div className="space-y-2">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <button
                              type="button"
                              onClick={() => setSelectedBotId(bot.id)}
                              className="flex items-center gap-1.5 text-left hover:text-[var(--accent-sky)]"
                            >
                              <Bot className="h-4 w-4 shrink-0 text-[var(--accent-amber)]" />
                              <span className="truncate text-[13px] font-semibold text-[var(--text-primary)] hover:text-[var(--accent-sky)]">
                                {bot.name}
                              </span>
                            </button>
                            {bot.description && (
                              <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                                {bot.description}
                              </p>
                            )}
                          </div>
                          {owner && (
                            <div className="flex shrink-0 items-center gap-0.5">
                              <Action
                                type="button"
                                title={zh ? "编辑 Bot" : "Edit bot"}
                                onClick={() => openEditForm(bot)}
                                className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                              >
                                <Edit3 className="h-3.5 w-3.5" />
                              </Action>
                              <Action
                                type="button"
                                title={zh ? "删除 Bot" : "Delete bot"}
                                onClick={() => remove(bot)}
                                className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-rose)]"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Action>
                            </div>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          <Tag color="default">
                            <span className="inline-flex items-center gap-1">
                              <FolderGit2 className="h-3 w-3" />
                              {repoNameOf(bot.repoId)}
                            </span>
                          </Tag>
                          <Tag color="primary">
                            <span className="font-mono-num">
                              {bot.provider}
                              {bot.model ? ` / ${bot.model}` : ""}
                            </span>
                          </Tag>
                          <Tag color={bot.policy === "turbo" ? "warning" : "success"}>
                            <span className="inline-flex items-center gap-1">
                              <Shield className="h-3 w-3" />
                              {policyLabel(bot.policy)}
                            </span>
                          </Tag>
                        </div>
                      </div>

                      {!bot.enabled&&<span className="text-[var(--text-secondary)]">{zh?"已停用":"Disabled"}</span>}
                      {owner && removing?.id===bot.id && removing.updatedAt===bot.updatedAt && (
                        <div className="bot-remove" role="group" aria-label={zh?"删除 Bot":"Delete bot"}>
                          <p>{zh?"删除后保留对话记录，关联的触发器将暂停。":"Keep conversations and pause linked triggers when deleting this bot?"}</p>
                          <Action type="button" onClick={()=>remove(undefined)}>{zh?"取消":"Cancel"}</Action>
                          <Action type="button" onClick={()=>void deleteBot(removing).then(ok=>{if(ok)remove(undefined);})}>{zh?"确认删除":"Confirm deletion"}</Action>
                        </div>
                      )}
                      {!viewOnly && bot.enabled && (
                        <div className="bot-initial flex items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2.5">
                          <Field
                            value={quickPrompt}
                            onChange={(e) =>
                              setQuickPrompts((prev) => ({
                                ...prev,
                                [bot.id]: e.target.value,
                              }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                                e.preventDefault();
                                void start(bot,quickPrompt);
                              }
                            }}
                            placeholder={
                              zh
                                ? "可选：输入本次任务指令，留空则直接打开对话…"
                                : "Optional prompt, or leave blank to open chat…"
                            }
                            className="flex-1 text-[11.5px]"
                          />
                          <Action
                            type="button"
                            disabled={running}
                            onClick={() => void start(bot,quickPrompt)}
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1.5 text-[11.5px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-40"
                          >
                            <Play className="h-3.5 w-3.5" />
                            <span>
                              {quickPrompt.trim()
                                ? zh
                                  ? "运行"
                                  : "Run"
                                : zh
                                  ? "进入主页"
                                  : "Open Home"}
                            </span>
                          </Action>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* 4 One-Click Built-in Templates */}
          {owner && (
            <section className="space-y-2.5 pb-6">
              <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                {zh ? "推荐 Bot 模板" : "Recommended Bot Templates"}
              </h3>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {BOT_TEMPLATES.map((tpl) => {
                  const alreadyInstalled = bots.some(
                    (b) => b.name.toLowerCase() === tpl.name.toLowerCase(),
                  );
                  return (
                    <div
                      key={tpl.key}
                      className="flex items-start justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-col gap-0.5">
                          <span className="font-semibold text-[12.5px] text-[var(--text-primary)]">
                            {tpl.name}
                          </span>
                          <span className="text-[11px] text-[var(--text-muted)]">
                            {zh ? tpl.titleZh : tpl.key}
                          </span>
                        </div>
                        <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                          {zh ? tpl.descriptionZh : tpl.descriptionEn}
                        </p>
                      </div>
                      <Action
                        type="button"
                        disabled={saving}
                        onClick={() => void installTemplate(tpl)}
                        className="shrink-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        {alreadyInstalled
                          ? zh
                            ? "再建一份"
                            : "Add Copy"
                          : zh
                            ? "使用模板"
                            : "Add Bot"}
                      </Action>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </div>
    </main>
  );
}
