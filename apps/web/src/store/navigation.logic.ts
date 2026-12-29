/** Routes keep the selected host, thread and inspector independent of the page. */
export const settingsSections = [
  { label: ["偏好设置", "Preferences"], pages: ["general", "appearance", "shortcuts", "sessions"] },
  {
    label: ["助手与扩展", "Assistants & extensions"],
    pages: ["agents", "models", "skills", "plugins"],
  },
  { label: ["使用与管理", "Usage & administration"], pages: ["usage", "policy", "host", "doctor"] },
] as const;
export type SettingsPage = (typeof settingsSections)[number]["pages"][number];
export const settingsPages: SettingsPage[] = settingsSections.flatMap((s) => [...s.pages]);
export type AutomationsTab = "runs" | "bots" | "triggers" | "workflows" | "swarm";
export type WorkspaceView = "chat" | "automations";
export type WorkspaceViewInput = WorkspaceView | "usage" | "rover" | "bots" | "swarm";
export const labels: Record<SettingsPage, [string, string]> = {
  general: ["通用", "General"],
  appearance: ["外观", "Appearance"],
  shortcuts: ["快捷键", "Shortcuts"],
  sessions: ["会话与输入", "Sessions & input"],
  agents: ["Agent", "Agents"],
  models: ["模型与 API", "Models & API"],
  skills: ["Skills 与 MCP", "Skills & MCP"],
  plugins: ["插件", "Plugins"],
  usage: ["总用量", "Total usage"],
  policy: ["权限与预算", "Permissions & budget"],
  host: ["主机与设备", "Host & devices"],
  doctor: ["诊断", "Diagnostics"],
};
const aliases = new Map<string, SettingsPage>([
  ["archive", "sessions"],
  ["profiles", "models"],
  ["extensions", "skills"],
  ["guardrails", "policy"],
  ["budget", "policy"],
  ["coord", "host"],
  ["ssh", "host"],
  ["local", "host"],
  ["cost", "usage"],
]);
export function settingsPage(tab = "general"): SettingsPage {
  return settingsPages.find((id) => id === tab) ?? aliases.get(tab) ?? "general";
}
export function navigationTarget(view: WorkspaceViewInput, current: AutomationsTab) {
  if (view === "usage")
    return { settingsOpen: true, settingsTab: "usage", settingsIndex: false } as const;
  if (view === "rover") return { workspaceView: "chat", roverOpen: true } as const;
  return {
    workspaceView: view === "chat" ? "chat" : "automations",
    automationsTab: view === "swarm" || view === "bots" ? view : current,
    roverOpen: false,
  } as const;
}
export function usageActive(s: {
  settingsOpen: boolean;
  settingsTab: string;
  settingsIndex?: boolean;
}) {
  return s.settingsOpen && !s.settingsIndex && settingsPage(s.settingsTab) === "usage";
}
export function canUseSettingsKey(action: string, usage: boolean) {
  return action === "usage" || (usage && action.startsWith("usage."));
}
