import { labels, settingsPages, type SettingsPage } from "@/store/navigation.logic";

export type SearchItem = { page: SettingsPage; row?: string; label: readonly [string, string] };
type Entry = [SettingsPage, string, string, string, string, ("owner" | "desktop" | "hostPower")?];

// This is the entire index. Searching never reads the DOM or any user-entered
// value, including names of hosts, custom assistants and API endpoints.
const rows: Entry[] = [
  ["general", "language", "界面语言", "Language", "中文 English"],
  ["general", "notices", "待处理提醒", "Notifications", "通知 提问 审批 静音 background alerts"],
  [
    "general",
    "close",
    "关闭窗口时",
    "Closing the window",
    "后台 退出 托盘 tray quit hide",
    "desktop",
  ],
  ["general", "delivery", "任务运行时发送消息", "Message delivery", "排队 引导 queue steer"],
  ["general", "quota", "输入框额度", "Composer quota", "最低余量 窗口 remaining limits"],
  ["general", "fold", "自动折叠执行过程", "Collapse completed activity", "工具 展开 timeline"],
  [
    "general",
    "power",
    "防止自动休眠",
    "Prevent automatic sleep",
    "电源 唤醒 keep awake",
    "hostPower",
  ],
  ["appearance", "appearance", "主题", "Theme", "浅色 深色 系统 dark light system"],
  [
    "appearance",
    "style",
    "设计语言与强调色",
    "Design language & accent",
    "PrismDesign 工坊 样式 glass paper material",
  ],
  [
    "appearance",
    "read",
    "阅读与布局",
    "Reading & layout",
    "字体 聊天字号 专业 编辑 密度 font size editor density",
  ],
  ["appearance", "import", "导入与导出", "Import & export", "备份 backup json"],
  [
    "shortcuts",
    "shortcuts",
    "快捷键与前缀",
    "Keyboard shortcuts & prefixes",
    "触发符 改键 热键 绑定 hotkey",
  ],
  ["sessions", "send", "发送键", "Send key", "输入 enter 换行"],
  ["sessions", "continuation", "草稿接续", "Draft continuity", "跨设备 同步 sync drafts"],
  [
    "sessions",
    "archive",
    "归档与回收站",
    "Archive & trash",
    "历史 保留 清理 删除 restore retention",
  ],
  ["sessions", "speech", "语音听写", "Dictation", "识别 voice speech 麦克风 microphone", "owner"],
  [
    "agents",
    "cli-agents",
    "助手管理",
    "Assistant management",
    "默认 可执行文件 检测 登录 扩展 agent CLI codex claude",
  ],
  [
    "agents",
    "instances",
    "CLI 实例",
    "CLI instances",
    "配置目录 独立环境 账号 home variables environment",
    "owner",
  ],
  ["models", "models", "模型目录", "Model catalog", "自定义 模型ID custom price"],
  [
    "usage",
    "usage",
    "用量与预估费用",
    "Usage & estimated cost",
    "费用 token 消费 请求 明细 缓存 导出 统计 支出 趋势 cost spend export requests",
  ],
  [
    "models",
    "api-profiles",
    "API 配置",
    "API profiles",
    "端点 Key 密钥 地址 网关 endpoint URL token key",
    "owner",
  ],
  [
    "models",
    "utility",
    "辅助模型",
    "Utility models",
    "标题 输入建议 补全 预测 title predictions suggestions",
    "owner",
  ],
  ["skills", "skills", "技能与工具服务", "Skills & tool servers", "MCP 工具 作用域 全局 项目 变量"],
  [
    "plugins",
    "plugins",
    "插件管理",
    "Manage plugins",
    "安装 更新 卸载 权限 授权 BI Harness extensions",
  ],
  [
    "policy",
    "policy",
    "预算与权限",
    "Budget & permissions",
    "风险 规则 遥测 授权 安全 限额 telemetry approval limits",
  ],
  ["host", "coord", "协调服务与直连检测", "Coordinator & direct connectivity", "连接 STUN WebRTC"],
  [
    "host",
    "identity",
    "设备身份与证书",
    "Device identity & certificate",
    "指纹 轮换 DTLS fingerprint",
  ],
  [
    "host",
    "sharing",
    "设备与访问",
    "Devices & access",
    "配对 撤销 权限 pairing remote revoke",
    "owner",
  ],
  ["host", "ssh-targets", "SSH 主机", "SSH hosts", "远程 目标", "owner"],
  ["host", "wol", "远程唤醒", "Wake-on-LAN", "wol", "owner"],
  [
    "doctor",
    "doctor",
    "环境体检",
    "Environment checks",
    "引擎 版本 重试 健康 运行时 doctor runtime health",
  ],
];
export function searchSettings(
  value: string,
  caps: { owner: boolean; desktop: boolean; hostPower: boolean },
): SearchItem[] {
  const q = value.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!q.length) return [];
  const hits: Array<SearchItem & { score: number }> = [];
  const rank = (label: readonly string[], extra = "") => {
    const texts = label.map((s) => s.toLowerCase());
    const all = texts.join(" ") + " " + extra.toLowerCase();
    if (!q.every((word) => all.includes(word))) return 0;
    if (texts.includes(q.join(" "))) return 4;
    if (texts.some((s) => s.includes(q.join(" ")))) return 3;
    return extra.toLowerCase().split(" ").includes(q.join(" ")) ? 2 : 1;
  };
  for (const page of settingsPages) {
    const score = rank(labels[page]);
    if (score) hits.push({ page, label: labels[page], score });
  }
  for (const [page, row, zh, en, extra, cap] of rows) {
    if (cap && !caps[cap]) continue;
    const score = rank([zh, en], extra);
    if (score) hits.push({ page, row, label: [zh, en], score });
  }
  return hits.sort((a, b) => b.score - a.score);
}
export const legacyAnchors = new Map([
  ["profiles", "api-profiles"],
  ["archive", "archive"],
  ["coord", "coord"],
  ["ssh", "ssh-targets"],
  ["budget", "policy"],
  ["guardrails", "policy"],
]);
