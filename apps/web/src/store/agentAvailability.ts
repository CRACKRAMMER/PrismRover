import type { AgentInfo } from "@prism-rover/protocol";

// The host verifies the current path again at launch. Never infer a workspace
// grant from PATH detection, including when connected to an older host.
export function agentAvailable(agent: AgentInfo, worktree?: string | null) {
  if (!agent.available || agent.blockedReason || agent.roleAccess==="unsupported") return false;
  if (agent.id === "agy" && (!agent.readOnly || !agent.allowedWorktrees)) return false;
  return !agent.allowedWorktrees || (!!worktree && agent.allowedWorktrees.includes(worktree));
}

export function agentNotice(agent: AgentInfo, worktree: string | null, zh: boolean) {
  if (agent.roleAccess === "unsupported") return zh ? "此助手不支持当前工作区的工具隔离" : "Business tool isolation unavailable";
  if (agent.roleAccess === "full") return zh ? "仅限分析师完全访问模式，原生工具由助手管理" : "Requires full access. Native tools are agent-managed.";
  if (agent.id !== "agy") return "";
  if (agent.blockedReason === "configuration")
    return zh ? "主机安全配置或程序路径无效。请在主机运行 prover audit-agy。" :
      "Check the host safety policy and executable with prover audit-agy.";
  if (agent.blockedReason === "allowlist")
    return zh ? "主机尚未授权任何工作区。请在主机配置 agy.safety.workdir_allowlist。" :
      "No workspaces authorized. Configure agy.safety.workdir_allowlist on the host.";
  if (agent.available && (!agent.readOnly || !agent.allowedWorktrees))
    return zh ? "请升级主机引擎以验证只读权限。" : "Update the host to verify read-only access.";
  if (agent.blockedReason === "worktree" || (agent.available && worktree && !agentAvailable(agent, worktree)))
    return zh ? "此工作区未获授权或尚未就绪。请在主机核对工作区白名单。" :
      "This workspace is not authorized or ready. Check the host allowlist.";
  return "";
}
