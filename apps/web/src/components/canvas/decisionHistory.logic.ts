import type { PermissionRequest, QuestionRequest } from "@prism-rover/protocol";

// These rows are deliberately read-only. Even for old events, never render
// approval commands, arbitrary titles, or the user's free-form answer.
const categories = new Map<string, readonly [string, string]>([
  ["shell", ["命令执行", "Command"]],
  ["file_write", ["文件修改", "File edit"]],
  ["file_delete", ["文件删除", "File deletion"]],
  ["mcp_tool", ["MCP 工具", "MCP tool"]],
  ["git_push", ["推送更改", "Git push"]],
  ["host_automation", ["主机自动化", "Host automation"]],
  ["verification", ["验证命令", "Verification"]],
  ["plugin_tool", ["插件操作", "Plugin action"]],
  ["plugin_read", ["插件读取", "Plugin read"]],
  ["browser_use", ["浏览器操作", "Browser action"]],
  ["computer_use", ["桌面操作", "Desktop action"]],
]);

export function approvalSummary(
  p: Pick<PermissionRequest, "status" | "decision" | "actionKind">,
  zh: boolean,
) {
  if (p.status === "pending") return null;
  const category =
    categories.get(p.actionKind)?.[zh ? 0 : 1] ??
    (zh ? "操作审批" : "Approval");
  if (p.decision === "deny" || p.status === "denied")
    return { category, kind: "denied" } as const;
  if (
    (p.status === "approved" ||
      p.status === "allowed" ||
      p.status === "resolved") &&
    (p.decision === "allow_once" || p.decision === "allow_always")
  ) {
    return {
      category,
      kind: p.decision === "allow_once" ? "approvedOnce" : "approvedAlways",
    } as const;
  }
  return { category, kind: "handled" } as const;
}

export function questionSummary(
  q: Pick<QuestionRequest, "source" | "status" | "totalSteps">,
  skipped: boolean,
  zh: boolean,
) {
  if (q.status === "pending") return null;
  const n = q.totalSteps;
  const label = q.source === "grill_me" ? "Grill-Me" : zh ? "提问" : "Question";
  const category =
    n && Number.isSafeInteger(n) && n > 1 ? label + " × " + n : label;
  const result =
    q.status === "answered"
      ? zh
        ? "已回答"
        : "Answered"
      : q.status === "timed_out"
        ? zh
          ? "已超时"
          : "Timed out"
        : q.status === "cancelled"
          ? skipped
            ? zh
              ? "已跳过"
              : "Skipped"
            : zh
              ? "已取消"
              : "Cancelled"
          : zh
            ? "已处理"
            : "Handled";
  return { category, result };
}
