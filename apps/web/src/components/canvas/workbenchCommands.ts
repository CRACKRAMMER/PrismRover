interface WorkbenchCmd {
  id: string;
  name: string;
  descZh: string;
  descEn: string;
}

export const WORKBENCH_COMMANDS: WorkbenchCmd[] = [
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
    id: "raw",
    name: "raw",
    descZh: "切换到 Raw CLI 原生 PTY 终端视图",
    descEn: "Switch to Raw CLI PTY terminal view",
  },
  {
    id: "chat",
    name: "chat",
    descZh: "切换回结构化 Chat 视图",
    descEn: "Switch back to structured Chat view",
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
    descZh: "打开右侧持久化 PTY 终端",
    descEn: "Open persistent PTY terminal drawer",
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
    id: "settings",
    name: "settings",
    descZh: "打开左下角设置与控制面",
    descEn: "Open Settings & Appearance modal",
  },
];
