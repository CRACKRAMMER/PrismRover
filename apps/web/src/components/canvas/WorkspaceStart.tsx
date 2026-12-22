import {RolePicker,roleFor} from "../ui/RolePicker";
import { product,brandName } from "@/platform/workspaces";
import {runCommand} from "@/platform/runtime";
import {Outlet} from "@/platform/Outlet";
import { allowed,activeGit,hasGit,features } from "@/platform/workspaces";
import { agentAvailable } from "@/store/agentAvailability";
import {PromptInput} from "./PromptInput";
import type {Message} from "./PromptExtras";
import {useKeys} from "../modals/Shortcuts";
import { ContextMeter } from "../ui/ContextMeter";
import { AutomationButton } from "../Automation";
import { PromptMode } from "@/components/ui/PromptMode";
import { useState } from "react";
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
import { useTerminalDrawer } from "@/store/terminalDrawer";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { Action, Choice } from "@/components/ui/Controls";
import { ModelPicker, type Selection } from "@/components/ui/ModelPicker";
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
                : useTerminalDrawer.getState().toggle()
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
      {features.automation && <AutomationButton />}
    </div>
  );
}

export function ExpandSidebar() {
  const collapsed = useWorkbenchStore((s) => s.sidebarCollapsed);
  const t = useT();
  return (
    <Action
      className={"expand-projects p-2 " + (collapsed ? "is-collapsed" : "")}
      title={t("top.toggleSidebar")}
      onClick={() => {
        const s = useWorkbenchStore.getState();
        if (s.inspectorOpen && window.innerWidth < 1050)
          s.setMobileDrawerOpen(true);
        else s.setSidebarCollapsed(false);
      }}
    >
      <PanelLeftOpen size={18} />
    </Action>
  );
}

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

type Draft = Partial<Message> & {
  text: string;
  plan: boolean;
  roleId?: string;
  agent?: string;
  selection?: Selection;
};
import { LocalDrafts, preferred, preferenceKey } from "@/store/persistent";
const drafts = new LocalDrafts<Draft>(
  "workspace",
  (v) => typeof v.text === "string" && typeof v.plan === "boolean",
);

export function WorkspaceStart({ tree }: { tree?: Worktree }) {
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
  const key = JSON.stringify([host, tree?.id]);
  const [draft, setDraft] = useState<Draft>(
    () =>
      drafts.get(key) ?? {
        text: "",
        plan: false,
        ...preferred.get(preferenceKey(host, tree?.repoId)),
      },
  );
  const update = (patch: Partial<Draft>) => {
    const next = { ...draft, ...patch };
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
  const [policy, setPolicy] = useState<PermissionPolicy>("auto");
  const [sending, setSending] = useState(false);
  const store = useWorkbenchStore.getState;
  const keys=useKeys();
 const unavailable=(agent?.roleAccess==="full" && policy!=="turbo") || draft.attachments?.some(a=>a.type==="external"&&!a.snippet);
 const submit = async () => {
 if(unavailable)return;
 const grillMe=draft.grillMe||draft.text.trim().split(/\s+/)[0]===keys.workbench+"grill-me";
    if (!tree || !draft.text.trim() || !agent || viewOnly || sending) return;
    setSending(true);
    try {
      if (
        await store().createThread(
          tree.id,
          agent.id,
          selection.model,
          selection.profileId,
          {
            roleId:role?.id, text: draft.text.trim(),
            grillMe, attachments:draft.attachments,doc:draft.doc,mode: grillMe||draft.plan ? "plan" : "execute",
            policy: agent.supportsPolicy && !agent.readOnly ? policy : "auto",
          },
          selection.reasoningEffort,
          selection.instanceId,
        )
      ) {
        drafts.delete(key);
        setDraft({ text: "", plan: false, roleId:role?.id, agent: agent.id, selection });
      }
    } finally {
      setSending(false);
    }
  };
  return (
    <main className="workspace-start">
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
              <div className="prompt-box starter">
                <PromptMode
                  plan={draft.plan}
                  disabled={sending}
                  onChange={(plan) => update({ plan })}
                />
<PromptInput value={{...draft,attachments:draft.attachments??[]}} onChange={m=>update({...m,agent:agent.id})} plan={draft.plan} toggle={()=>update({plan:!draft.plan})} submit={()=>void submit()} disabled={sending} worktree={tree.id} provider={agent.id} roleId={role?.id}>
                  <div className="compose-tools">
                  {agent.supportsPolicy && !agent.readOnly && !role?.readOnly && (
                      <PolicyPicker localActions={role?.localActions}
                        disabled={sending}
                        value={policy}
                        onChange={setPolicy}
                      />
                  )}
                  <RolePicker value={role?.id} disabled={sending || agent.roleAccess==="full"} onChange={roleId=>{setPolicy("auto");update({roleId})}}/>
                  </div>
                  <div className="compose-model">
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
                        if (provider !== agent.id && agents.find(a=>a.id===provider)?.roleAccess!=="full") setPolicy("auto");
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
                  : useTerminalDrawer.getState().toggle()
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
    </main>
  );
}
