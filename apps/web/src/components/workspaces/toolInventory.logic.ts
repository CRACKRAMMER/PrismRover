import type {
  ContextHubSnapshot,
  ToolCatalogEntry,
} from "@prism-rover/protocol";

export type InventoryGroup =
  | "all"
  | "readonly"
  | "host"
  | "skills"
  | "api"
  | "mcp";
export type InventoryItem = {
  key: string;
  name: string;
  description: string;
  detail?: string;
  scope: string;
  channel: string;
  channels?: ToolCatalogEntry["channels"];
  mode: "skill" | "read" | "action" | "host" | "unknown";
  info: string;
  search: string;
};

// Display text only. Visibility, channels and permission hints always come from the host.
const descriptions: Record<string, string> = {
  read_file: "读取工作区文本文件或指定行",
  edit_file: "新建文件、替换文本或写入内容",
  list_dir: "列出工作区目录",
  grep_search: "在工作区内搜索文本",
  run_shell: "运行终端命令",
  read_conversation_selection: "按需读取你在这轮消息中选择的会话片段",
  ask_user_question: "在当前会话中提问并等待回答",
  spawn_worktree_worker: "为子任务创建隔离工作树和并行会话",
  open_preview: "在当前工作区登记本机预览",
  read_diff_comments: "读取当前会话最近提交的审查意见",
  create_checkpoint: "为当前工作树创建隐藏快照",
  read_repo_memory: "读取项目记忆",
  request_approval: "向用户发起一次操作审批",
  browser_read: "检查当前会话已获授权的浏览器页面",
  browser_use: "通过授权的浏览器操作页面",
  computer_use: "操作获授权的桌面或窗口",
  rover_workbench_overview: "查看项目和会话状态",
  rover_list_context: "查看已启用的项目记忆或 Rover 上下文",
  rover_search_threads: "按标题或状态搜索可见会话",
  rover_save_memory: "按明确要求保存全局记忆",
  rover_create_schedule: "在目标工作树中创建定时任务",
  rover_upsert_bot: "创建或更新可复用助手",
  rover_dispatch_worker: "向指定项目派发任务",
  rover_skill_list: "列出启用的托管技能",
  rover_skill_read: "读取托管技能说明或附属文件",
  rover_skill_install: "将技能安装到当前项目",
  rover_skill_remove: "移除项目中的技能",
  rover_mcp_list: "查看已配置的 MCP 服务",
  rover_mcp_install: "提交 MCP 服务配置，等待主机启用",
  rover_mcp_remove: "移除项目的 MCP 服务配置",
  rover_mcp_call: "调用已启用的 MCP 服务工具",
  agent_list_available: "查看可委派的助手",
  agent_invoke: "新建委派会话",
  agent_send_message: "向已委派的助手发送消息",
  agent_wait: "等待子 Agent 返回结果",
  agent_status: "查看子 Agent 的状态和进度",
  agent_cancel: "取消委派及下级任务",
  swarm_board_read: "查看协作看板",
  swarm_board_post: "向协作看板发布消息",
  swarm_task_list: "列出协作任务",
  swarm_task_claim: "领取协作任务",
  swarm_task_update: "更新协作任务",
  swarm_spawn_member: "添加协作成员",
  swarm_request_merge: "提交合并申请，等待人工确认",
};
const scopes: Record<ToolCatalogEntry["scope"], [string, string]> = {
  project: ["需要项目", "Project required"],
  rover: ["仅 Rover", "Rover only"],
  swarm: ["协作中", "Active swarm"],
  selection: ["需选中会话片段", "Selected messages"],
  session: ["会话内", "Session"],
};
function toolItem(tool: ToolCatalogEntry, zh: boolean): InventoryItem {
  const description =
    zh && Object.hasOwn(descriptions, tool.name)
      ? descriptions[tool.name]
      : tool.description;
  const scope = scopes[tool.scope]?.[zh ? 0 : 1] ?? "";
  const mode = tool.requiresHostApproval
    ? "host"
    : tool.allowedInReadOnly
      ? "read"
      : "action";
  const info =
    mode === "host"
      ? zh
        ? "主机审批"
        : "Host approval"
      : mode === "read"
        ? zh
          ? "只读模式可用"
          : "Read-only mode"
        : zh
          ? "仅执行模式"
          : "Execution only";
  const channel = tool.channels
    .map((c) => (c === "api" ? "API" : "MCP"))
    .join(" · ");
  return {
    key: "t:" + tool.name,
    name: tool.name,
    description,
    mode,
    info,
    scope,
    channel,
    channels: tool.channels,
    detail: description === tool.description ? undefined : tool.description,
    search: [tool.name, description, tool.description, scope, channel, info]
      .join(" ")
      .toLowerCase(),
  };
}

export function toolInventory(
  hub: ContextHubSnapshot | null,
  zh: boolean,
): InventoryItem[] {
  if (!hub) return [];
  const tools: InventoryItem[] =
    hub.toolCatalog?.map((t) => toolItem(t, zh)) ??
    hub.mcpTools.map((name) => ({
      key: "t:" + name,
      name,
      description: zh
        ? "更新主机可查看调用条件"
        : "Update this host for access details",
      mode: "unknown",
      info: zh ? "未知" : "Unknown",
      scope: "",
      channel: "MCP",
      channels: ["mcp"],
      search: (name + " mcp").toLowerCase(),
    }));
  const seen = new Set<string>();
  for (const s of hub.skills) {
    if (s.category !== "skill") continue;
    const name = s.name.replace(/^[/$]/, "");
    const key = JSON.stringify([s.repoId || "", name.toLowerCase()]);
    if (seen.has(key)) continue;
    seen.add(key);
    const channel =
      s.provider === "prismrover"
        ? "PrismRover"
        : s.provider === "*"
          ? "Agents"
          : s.provider;
    const scope =
      s.repoName ??
      (hub.toolCatalog
        ? zh
          ? "全局"
          : "Global"
        : zh
          ? "来源未知"
          : "Unknown scope");
    tools.push({
      key,
      name,
      description: s.description,
      mode: "skill",
      info: zh ? "技能" : "Skill",
      channel,
      scope,
      search: [
        s.name,
        name,
        s.description,
        scope,
        channel,
        s.provider,
        "skill 技能",
      ]
        .join(" ")
        .toLowerCase(),
    });
  }
  return tools;
}

export function filterInventory(
  items: InventoryItem[],
  query: string,
  group: InventoryGroup,
) {
  const terms = query.trim().toLowerCase().split(/\s+/);
  return items.filter((row) => {
    if (group === "readonly" && row.mode !== "read") return false;
    if (group === "host" && row.mode !== "host") return false;
    if (group === "skills" && row.mode !== "skill") return false;
    if ((group === "mcp" || group === "api") && !row.channels?.includes(group))
      return false;
    return terms.every((term) => row.search.includes(term));
  });
}
