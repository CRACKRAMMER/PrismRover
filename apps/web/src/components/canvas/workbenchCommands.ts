interface WorkbenchCmd {
  id: string;
  name: string;
  descZh: string;
  descEn: string;
}

export const WORKBENCH_COMMANDS: WorkbenchCmd[] = [
  {
    id: "btw",
    name: "btw",
    descZh: "发起不污染主上下文的 /btw 浮层快问",
    descEn: "Ask a quick /btw side question without polluting main context",
  },
  {
    id: "grill-me",
    name: "grill-me",
    descZh: "发起底部弹出式 Grill-Me 架构访谈",
    descEn: "Start interactive Grill-Me bottom-sheet interview",
  },
  {
    id: "handoff",
    name: "handoff",
    descZh: "跨 Agent / 模型无损交接当前 Worktree",
    descEn: "Hand off this worktree to another Agent or model",
  },
  {
    id: "diff",
    name: "diff",
    descZh: "展开或收起右侧 Diff 审阅抽屉",
    descEn: "Toggle right Diff review drawer",
  },
  {
    id: "files",
    name: "files",
    descZh: "打开右侧工作区文件浏览器",
    descEn: "Open workspace file browser drawer",
  },
  {
    id: "terminal",
    name: "terminal",
    descZh: "展开或收起右侧分栏工作区终端",
    descEn: "Toggle right-pane workspace terminal",
  },
  {
    id: "ports",
    name: "ports",
    descZh: "打开端口转发与预览面板",
    descEn: "Open forwarded ports preview drawer",
  },
  {
    id: "worktree",
    name: "worktree",
    descZh: "新建并行 Git Worktree",
    descEn: "Create a new parallel Git worktree",
  },
  {
    id: "theme",
    name: "theme",
    descZh: "切换浅色 / 深色 / 跟随系统主题",
    descEn: "Cycle Light / Dark / System theme",
  },
  {
    id: "remote",
    name: "remote",
    descZh: "开启或关闭远程控制 (proverd)",
    descEn: "Toggle Remote Control (proverd)",
  },
  {
    id: "cost",
    name: "cost",
    descZh: "打开 Token 用量与费用分析面板",
    descEn: "Open Token Usage & Cost analytics workspace",
  },
  {
    id: "usage",
    name: "usage",
    descZh: "打开 Token 用量与费用分析面板 (/cost 别名)",
    descEn: "Open Token Usage & Cost analytics workspace (alias for /cost)",
  },
  {
    id: "settings",
    name: "settings",
    descZh: "打开左下角设置与控制面",
    descEn: "Open Settings & Appearance modal",
  },
  {
    id: "doctor",
    name: "doctor",
    descZh: "打开环境医生诊断 PATH、CLI 登录态与 Git 健康度",
    descEn: "Open Environment Doctor for PATH, CLI auth, and Git health",
  },
];

/**
 * Matches `/cost`, `/usage`, or `<workbenchPrefix>cost` / `<workbenchPrefix>usage`.
 */
export function isUsageCommand(raw: string, workbenchPrefix = "!"): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const escaped = workbenchPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^(?:/|${escaped})(?:cost|usage)$`, "i").test(trimmed);
}
