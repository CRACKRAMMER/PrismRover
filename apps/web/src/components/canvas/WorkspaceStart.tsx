import { useInterface } from "@/store/interfacePreferences";
import { usageCommand } from "./usageCommand.logic";
import { isInterviewCommand, needsChartRole } from "./promptInput.logic";
import {ChartRoleNotice,RolePicker,roleFor} from "../ui/RolePicker";
import { product,brandName } from "@/platform/workspaces";
import {runCommand} from "@/platform/runtime";
import {Outlet} from "@/platform/Outlet";
import { allowed,activeGit,hasGit,features } from "@/platform/workspaces";
import { agentAvailable } from "@/store/agentAvailability";
import {PromptInput} from "./PromptInput";
import {useChatWindow, OtherWindowDrafts, DraftUnavailable} from "./ChatDraftWindow";
import {starterKey, starterDrafts as drafts, type StarterDraft as Draft} from "@/store/starterDrafts";
import {useKeyActions} from "@/shortcuts/actions";
import { useKeys } from "../modals/Shortcuts";
import { QuotaMeter } from "../ui/QuotaMeter";
import { ContextMeter } from "../ui/ContextMeter";
import { PromptMode } from "@/components/ui/PromptMode";
import { useState, useRef, useEffect, useLayoutEffect } from "react";
import { registerStarter } from "@/shortcuts/starter";
import {submissionFor,submissionId} from "@/store/submission.logic";
import {useSubmissionRecovery} from "@/store/useSubmissionRecovery";
import {sentExcerpts} from "@/store/referenceRelay";
import {
  ArrowUp,
  LoaderCircle,
  FileCode2,
  GitBranch,
  GitCompare,
  Globe,
  PanelLeftOpen,
  PanelRightOpen,
  Settings,
  Terminal,
} from "lucide-react";
import { PolicyPicker } from "../ui/PolicyPicker";
import type { PermissionPolicy, Worktree } from "@prism-rover/protocol";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";
import { Action, Choice } from "@/components/ui/Controls";
import { ModelPicker } from "@/components/ui/ModelPicker";
import { PrismBeam } from "@/components/ui/PrismLogo";

export function WorkspaceTools() {
  const git = useWorkbenchStore(activeGit);
  const inspect = useWorkbenchStore((s) => s.toggleInspectorTab);
  const t = useT();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  return (
    <div className="tool-links">
      {(
        [
          ["files", FileCode2, t("inspector.files")],
          ["diff", GitCompare, zh ? "查看更改" : "Changes"],
          ["pty", Terminal, zh ? "终端" : "Terminal"],
        ] as const
      ).filter(([id])=>allowed(id,git)).map(([key, Icon, label]) => (
        <Action
          key={key}
          type="button"
          onClick={() =>
            key === "pty"
              ? window.innerWidth < 768
                ? useWorkbenchStore.getState().setMobileTab("pty")
                : inspect("pty")
              : inspect(key)
          }
        >
          <Icon size={17} />
          {label}
        </Action>
      ))}
      <Action onClick={() => void runCommand("core.browser.open")}>
        <Globe size={17} />
        {zh ? "浏览器" : "Browser"}
      </Action>
    </div>
  );
}

export function ExpandSidebar() {
  const collapsed = useWorkbenchStore((s) => s.sidebarCollapsed);
  const pendingCount = useWorkbenchStore(
    (s) =>
      s.permissions.filter((p) => p.status === "pending").length +
      s.questions.filter((q) => q.status === "pending").length,
  );
  const alertCount = useV2Store(
    (s) =>
      s.needsYou.filter(
        (i) => i.kind === "quota_429" || i.kind === "verification_failed",
      ).length,
  );
  const needsCount = pendingCount + alertCount;
  const t = useT();
  return (
    <Action
      className={"expand-projects relative p-2 " + (collapsed ? "is-collapsed" : "")}
      title={t("top.toggleSidebar")}
      onClick={() => {
        const s = useWorkbenchStore.getState();
        if (document.querySelector(".workspace-split[data-temporary]"))
          s.setMobileDrawerOpen(true);
        else s.setSidebarCollapsed(false);
      }}
    >
      <PanelLeftOpen size={18} />
      {collapsed && needsCount > 0 && (
        <span
          aria-hidden="true"
          className="font-mono-num absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--accent-amber)] px-1 text-[9.5px] font-bold text-black"
        >
          {needsCount}
        </span>
      )}
    </Action>
  );
}

import { WorkspaceOverview } from "./WorkspaceOverview";

export function ResumePanel() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const open = useWorkbenchStore((s) => s.inspectorOpen);
  return open ? null : (
    <Action
      className="restore-panel hidden md:flex p-2"
      title={zh ? "展开工作面板" : "Open workspace panel"}
      onClick={() => useWorkbenchStore.getState().setInspectorOpen(true)}
    >
      <PanelRightOpen size={17} />
    </Action>
  );
}

import { getAssistantDefault } from "@/store/defaultAssistant";
import { preferred, preferenceKey } from "@/store/persistent";

export function WorkspaceStart({ tree }: {tree?:Worktree}) {
  const host=useWorkbenchStore(s=>s.activeNodeId);
  const version=useWorkbenchStore(s=>s.starterRevision??0);
  const key=starterKey(host,tree?.id);
  const draft=useChatWindow(key,drafts);
  if(draft.failed)return <DraftUnavailable/>;
  if(draft.ready===undefined)return null;
  return <WorkspaceEditor key={JSON.stringify([key,draft.ready,version])} tree={tree} changed={draft.changed}/>;
}
function WorkspaceEditor({tree,changed}:{tree?:Worktree;changed:()=>void}){
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const agents = useWorkbenchStore((s) => s.agents).filter((a) => agentAvailable(a, tree?.id));
  const scanning = useWorkbenchStore((s) => s.scanningAgents);
  const repo = useWorkbenchStore((s) =>
    s.repos.find((r) => r.id === tree?.repoId),
  );
  const t = useT();
  const trees = useWorkbenchStore((s) => s.worktrees).filter(
    (w) => w.repoId === tree?.repoId,
  );
  const key = starterKey(host,tree?.id);
  const [others,setOthers]=useState(()=>drafts.otherWindows(key));
  useEffect(()=>drafts.subscribe(()=>setOthers(drafts.otherWindows(key))),[key]);
  const [draft, setDraft] = useState<Draft>(
    () =>
      drafts.get(key) ?? {
        text: "",
        plan: false,
        ...(getAssistantDefault(host) ?? preferred.get(preferenceKey(host, tree?.repoId))),
      },
  );
  const update = (patch: Partial<Draft>) => {
    const next = { ...draft, ...patch, submission:undefined };
    drafts.set(key, next);
    setDraft(next);
  };
  const role=roleFor(draft.roleId);
  const legacy=roleFor(draft.agent);
  const available = agents.filter(a=>a.roleAccess!=="full");
  const agent = draft.agent
    ? agents.find((a) => a.id === (legacy?"api":draft.agent))
    : available.find(a=>product.defaultRole && a.id==="codex") ?? available[0] ?? agents[0];
  const selection =
    (legacy || agent?.id === draft.agent) && agent?.supportsModel
      ? (draft.selection ?? {})
      : {};
  const defaultPolicy = useInterface(s => s.defaultPolicy);
  const [override, setOverride] = useState<{key:string; mode:PermissionPolicy}>();
  const policy = override?.key === key ? override.mode : defaultPolicy;
  const setPolicy = (mode:PermissionPolicy) => setOverride({key, mode});
  const [sending, setSending] = useState(false);
  const store = useWorkbenchStore.getState;
  const starter = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => registerStarter(key, starter.current), [key, viewOnly, agent?.id]);
  const inFlight = useRef(false);
  const acknowledge=(id:string)=>{
    const saved=drafts.get(key);
    if(saved?.submission?.id!==id)return;
    sentExcerpts(saved.attachments);
    drafts.delete(key);
    setDraft(current=>current.submission?.id===id
      ? { text:"", plan:false, roleId:current.roleId, agent:current.agent, selection:current.selection }
      : current);
  };
  useSubmissionRecovery(tree?.id,undefined,sending,[draft.submission],(id)=>{
    if(inFlight.current)return;
    acknowledge(id);
    store().showToast(zh?"主机已收到首条消息":"First message delivered","success");
  });
  const keys=useKeys();
 const chartNeedsRole=needsChartRole(draft.attachments, role?.id);
 const unavailable=chartNeedsRole || (agent?.roleAccess==="full" && policy!=="turbo") || draft.attachments?.some(a=>a.type==="external"&&!a.snippet);
  const openUsage = (selected?: string) => {
    const action = usageCommand(draft, keys.workbench, selected);
    if (!action) return false;
    if (action === "consume" && !draft.plan) update({text:"", doc:undefined});
    store().openSettings("usage");
    return true;
  };
 const submit = async (background=false) => {
 if(unavailable)return;
 const grillMe=draft.grillMe || isInterviewCommand(draft.text, keys);
    if (!tree || !draft.text.trim() || !agent || viewOnly || sending || inFlight.current ||
        store().activeNodeId!==host || store().activeWorktreeId!==tree.id) return;
    if (openUsage()) return;
    const receiver=JSON.stringify([agent.id, selection, role?.id, policy]);
    const retry=!!submissionId(draft.submission);
    if(retry && draft.submission?.receiver!==receiver){
      store().showToast(zh?"请核对助手和权限后编辑草稿。":"Check the assistant and permissions, then edit the draft.","info");
      return;
    }
    const submission=retry && draft.submission ? draft.submission : submissionFor(receiver);
    const saved={...draft, agent:agent.id,selection,submission};
    drafts.set(key,saved);
    setDraft(saved);
    const release=drafts.retain(key);
    inFlight.current=true;
    setSending(true);
    try {
      if (
        await store().createThread(
          tree.id,
          agent.id,
          selection.model,
          selection.profileId,
          {
            background, submission, retry, roleId:role?.id, text: draft.text.trim(),
            grillMe, attachments:draft.attachments,doc:draft.doc,mode: grillMe||draft.plan ? "plan" : "execute",
            policy: agent.supportsPolicy && !agent.readOnly ? policy : "auto",
          },
          selection.reasoningEffort,
          selection.instanceId,
        )
      ) {
        acknowledge(submission.id);
      }
    } finally {
      release();
      inFlight.current=false;
      setSending(false);
    }
  };
  useKeyActions(({action})=>{
    if(action!=="send.background"||!tree||!agent||sending||viewOnly||!draft.text.trim()||unavailable)return false;
    void submit(true);return true;
  });
  return (
    <section className="workspace-start">
      <header className="workspace-heading">
        <ExpandSidebar />
        <div title={tree?.path} className="truncate">
          {repo?.name ?? brandName}
        </div>
        {tree && trees.length > 1 && (
          <label className="root-meta">
            <GitBranch size={14} />
            <Choice
              value={tree.id}
              aria-label={zh ? "切换工作树" : "Switch worktree"}
              onChange={(e) =>
                void store().selectWorktree(e.target.value, true)
              }
            >
              {trees.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.branch} · {w.path}
                </option>
              ))}
            </Choice>
          </label>
        )}
        {tree && <WorkspaceOverview key={tree.id} />}
        <ResumePanel />
      </header>
      <div className="wb-scroll">
        <Outlet at="home"/>
        <section className="wb-start">
          <PrismBeam />
          <h1>
            {viewOnly || !agent || !tree
              ? zh
                ? "项目工作区"
                : "Project workspace"
              : zh
                ? "想从哪里开始？"
                : "What would you like to work on?"}
          </h1>
          {tree && (
            <p className="wb-path truncate" title={tree.path}>
              {tree.path}
            </p>
          )}
          {!viewOnly && tree && agent && (
            <>
              {others.length>0 && <details className="starter-others">
                <summary>{zh?"其他窗口的草稿":"Drafts in other windows"} · {others.length}</summary>
                <OtherWindowDrafts scope={key} drafts={drafts} items={others} disabled={sending} changed={changed}
                  allowed={()=>store().activeWorktreeId===tree.id && !store().activeThreadId && !inFlight.current}/>
              </details>}
              <div ref={starter} className="prompt-box starter">
                {chartNeedsRole && <ChartRoleNotice/>}
                <PromptMode
                  plan={draft.plan}
                  disabled={sending}
                  onChange={(plan) => update({ plan })}
                />
<PromptInput openUsage={openUsage} value={{...draft,attachments:draft.attachments??[]}} onChange={m=>update({...m,agent:agent.id})} plan={draft.plan} toggle={()=>update({plan:!draft.plan})} submit={()=>void submit()} disabled={sending} worktree={tree.id} provider={agent.id} roleId={role?.id} draftSelection={selection}>
                  <div className="compose-tools">
                  {agent.supportsPolicy && !agent.readOnly && !role?.readOnly && (
                      <PolicyPicker localActions={role?.localActions}
                        disabled={sending}
                        value={policy}
                        onChange={next=>{setPolicy(next);update({})}}
                      />
                  )}
                  <RolePicker value={role?.id} disabled={sending || agent.roleAccess==="full"} onChange={roleId=>{if (policy === "turbo") setPolicy("auto");update({roleId})}}/>
                  </div>
                  <div className="compose-model">
                    <QuotaMeter provider={agent.id} selection={selection} />
                    <ContextMeter
                      model={selection.model}
                      profileId={selection.profileId}
                    />
                    <ModelPicker allowFull={policy==="turbo" && !role?.readOnly}
                      key={agent.id}
                      provider={agent.id}
                      value={selection}
                      disabled={sending}
                      apply={async (provider, value) => {
                        if (policy === "turbo" && provider !== agent.id && agents.find(a=>a.id===provider)?.roleAccess!=="full") setPolicy("auto");
                        update({ agent: provider, selection: value });
                        return true;
                      }}
                    />
                  </div>
                  <div className="compose-send">
                    <Action
                      type="button"
                      className="wb-send"
                      aria-busy={sending}
                      aria-label={sending ? (zh ? "正在发送" : "Sending") : t("composer.send")}
                      disabled={sending || unavailable || !draft.text.trim()}
                      onClick={() => void submit()}
                    >
                      {sending ? <LoaderCircle className="motion-safe:animate-spin" size={18} /> : <ArrowUp size={20} />}
                    </Action>
                  </div>
                </PromptInput>
              </div>
              {agent.readOnly ? (
                <p className="wb-note">
                  {zh
                    ? "只读模式 · 不允许写入或执行命令"
                    : "Read-only · writes and commands blocked"}
                </p>
              ) : (
                !agent.supportsPolicy && (
                  <p className="wb-note">
                    {zh
                      ? "此助手自行管理工具权限。"
                      : "Permissions managed by the agent."}
                  </p>
                )
              )}
            </>
          )}
          {!viewOnly && draft.agent && !agent && agents.length > 0 && (
            <Action
              className="wb-secondary"
              onClick={() => update({ agent: agents[0].id, selection: {} })}
            >
              {zh
                ? "原助手不可用，重新选择"
                : "Agent unavailable. Choose another"}
            </Action>
          )}
          {!viewOnly && tree && !agents.length && (
            <p className="wb-note">
              {scanning
                ? zh
                  ? "正在检测助手…"
                  : "Scanning for agents…"
                : zh
                  ? "未发现可用助手，仍可使用以下工具。"
                  : "No agents available. Workspace tools are ready."}
            </p>
          )}
          {tree ? (
            <WorkspaceTools />
          ) : features.terminal && (
            <Action
              className="wb-secondary"
              onClick={() =>
                window.innerWidth < 768
                  ? store().setMobileTab("pty")
                  : store().toggleInspectorTab("pty")
              }
            >
              <Terminal size={18} />
              {t("inspector.pty")}
            </Action>
          )}
          {!viewOnly && (
            <div className="wb-extras">
              <Action onClick={() => store().openSettings(features.codingAgents?"agents":"profiles")}>
                <Settings size={15} />
                {features.codingAgents?(zh ? "管理助手" : "Manage agents"):(zh?"配置 API":"Configure API")}
              </Action>
              {tree && allowed("worktree",hasGit(tree)) && (
                <Action
                  onClick={() => store().setModal("newWorktreeOpen", true)}
                >
                  <GitBranch size={15} />
                  {t("sidebar.newWorktree")}
                </Action>
              )}
            </div>
          )}
        </section>
      </div>
    </section>
  );
}
