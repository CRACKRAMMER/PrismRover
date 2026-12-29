import type {
  WorkflowAction,
  WorkflowLinks,
  WorkflowPreviewEntry,
} from "@prism-rover/protocol";
import type { Step } from "./workflow.logic";

type Read = Extract<WorkflowAction, { type: "biRead" }>;
export function emptyRead(zh: boolean): Read {
  return {
    type: "biRead",
    path: "",
    revision: "",
    documentId: "",
    widgetId: "",
    baselineLabel: "",
    currentLabel: "",
    dimension: "",
    metric: "",
    unit: zh ? "万元" : "USD",
    channel: zh ? "全部" : "All",
  };
}
export function isSource(s: Step) {
  return (
    s.flow?.action?.type === "measure" || s.flow?.action?.type === "biRead"
  );
}
export const link = (from: string | undefined) => ({
  needs: from ? [from] : [],
});
export function withSource(f: WorkflowLinks, source: string): WorkflowLinks {
  const a = f.action;
  if (!a || !("source" in a)) return f;
  const needs = f.needs.filter((k) => k !== a.source);
  return {
    ...f,
    needs: source && !needs.includes(source) ? [...needs, source] : needs,
    action: { ...a, source },
  };
}
export function branch(
  f: WorkflowLinks,
  step: string,
  outcome: NonNullable<WorkflowLinks["when"]>["outcome"],
): WorkflowLinks {
  const needs = f.needs.filter((k) => k !== f.when?.step);
  return {
    ...f,
    needs: step && !needs.includes(step) ? [...needs, step] : needs,
    when: step ? { step, outcome } : undefined,
  };
}
export function actionFor(
  steps: Step[],
  kind: Step["kind"],
  zh: boolean,
): WorkflowAction | undefined {
  const source = steps.findLast(isSource)?.id ?? "";
  switch (kind) {
    case "local_artifact":
      return {
        type: "measure",
        baseline: null,
        current: null,
        baselineUnit: zh ? "万元" : "USD",
        unit: zh ? "万元" : "USD",
        channel: zh ? "全部" : "All",
      };
    case "condition":
      return {
        type: "test",
        source,
        field: "dropPercent",
        op: "gt",
        value: 10,
      };
    case "join":
      return { type: "join", mode: "selected" };
    case "plugin_tool":
      return emptyRead(zh);
  }
}

export function weekly(
  zh: boolean,
  profile?: { id: string; model: string },
): Step[] {
  const l = (cn: string, en: string) => (zh ? cn : en);
  const when = { step: "down", outcome: "true" } as const;
  const rows: Step[] = [
    {
      id: "sales",
      kind: "local_artifact",
      title: l("汇总销售额", "Summarize sales"),
      flow: {
        needs: [],
        action: {
          type: "measure",
          baseline: 100,
          current: 97,
          channel: l("全部渠道", "All channels"),
          unit: l("万元", "USD"),
          baselineUnit: l("万元", "USD"),
        },
      },
    },
    {
      id: "down",
      kind: "condition",
      title: l("降幅超过 10%", "Drop above 10%"),
      flow: {
        needs: ["sales"],
        action: {
          type: "test",
          source: "sales",
          field: "dropPercent",
          op: "gt",
          value: 10,
        },
      },
    },
    {
      id: "ok",
      kind: "human_signal",
      title: l("确认发送范围", "Review the data"),
      signalTimeoutHours: 24,
      prompt: l(
        "向指定模型发送指令、渠道和本期合计？",
        "Send the instructions, channel and current total to this model?",
      ),
      flow: { needs: ["sales", "down"], when },
    },
    {
      id: "analysis",
      kind: "agent_prompt",
      title: l("分析异常", "Analyze exception"),
      provider: "api",
      profileId: profile?.id,
      model: profile?.model,
      prompt: l(
        "只根据所给的汇总值，列出下一步需要核对的两项事实，不推测原因。",
        "Use only the aggregate provided. Suggest two checks without speculating about causes.",
      ),
      flow: {
        needs: ["sales", "down", "ok"],
        when,
        action: { type: "analyze", source: "sales" },
      },
    },
    {
      id: "done",
      kind: "join",
      title: l("保留本地周报", "Keep local report"),
      flow: {
        needs: ["sales", "analysis"],
        action: { type: "join", mode: "selected" },
      },
    },
  ];
  if (!profile) {
    rows.splice(2, 2);
    rows[2].flow = {
      needs: ["sales", "down"],
      action: { type: "join", mode: "selected" },
    };
  }
  return rows;
}
const utf8 = new TextEncoder();
export function validLabel(value: string, bytes: number) {
  return (
    !!value &&
    value.trim() === value &&
    utf8.encode(value).length <= bytes &&
    !/\p{Cc}/u.test(value)
  );
}
export function validAmount(value: number | null) {
  return (
    value === null || (Number.isSafeInteger(value) && Math.abs(value) <= 1e12)
  );
}
function validTest(a: Extract<WorkflowAction, { type: "test" }>) {
  if (a.op === "isMissing") return a.value === null;
  if (a.field === "comparable" || a.field === "unit" || a.field === "channel") {
    if (a.op !== "eq" && a.op !== "ne") return false;
    return a.field === "comparable"
      ? typeof a.value === "boolean"
      : typeof a.value === "string" && validLabel(a.value, 96);
  }
  return (
    typeof a.value === "number" &&
    Number.isFinite(a.value) &&
    Math.abs(a.value) <= 1e12
  );
}
export function graphError(steps: Step[], zh: boolean) {
  const msg = (cn: string, en: string) => (zh ? cn : en);
  if (!steps.some((s) => s.flow)) return;
  if (steps.length > 32) return msg("最多 32 步", "At most 32 steps");
  if (steps.filter((s) => s.kind === "agent_prompt").length > 12)
    return msg("最多 12 个模型步骤", "At most 12 model steps");
  const earlier = new Map<string, Step>();
  const depth = new Map<string, number>();
  for (const [i, s] of steps.entries()) {
    const issue = (cn: string, en: string) =>
      String(i + 1) + " · " + msg(cn, en);
    const f = s.flow;
    if (
      !f ||
      f.needs.some((k) => !earlier.has(k)) ||
      new Set(f.needs).size !== f.needs.length
    )
      return issue(
        "依赖已移除或顺序有误",
        "Missing or out-of-order dependency",
      );
    if (f.needs.length > 12)
      return issue("每个步骤最多连接 12 个输入", "At most 12 inputs per step");
    const level = 1 + Math.max(0, ...f.needs.map((k) => depth.get(k) ?? 0));
    if (level > 24)
      return issue("依赖路径最多 24 步", "At most 24 steps on one path");
    depth.set(s.id, level);
    if (
      f.when &&
      (!f.needs.includes(f.when.step) ||
        earlier.get(f.when.step)?.kind !== "condition")
    )
      return issue("请重新选择分支", "Choose a valid branch");
    const a = f.action;
    if (
      a &&
      "source" in a &&
      (!f.needs.includes(a.source) ||
        !earlier.has(a.source) ||
        !isSource(earlier.get(a.source)!))
    )
      return issue("请选择已连接的数据", "Choose a connected data source");
    if (
      a?.type === "analyze" &&
      (!s.profileId || s.provider !== "api" || !s.model?.trim() || s.instanceId)
    )
      return issue(
        "授权发送需要选择 API 配置和模型",
        "Choose an API profile and model for this review",
      );
    if (
      a?.type === "analyze" ||
      a?.type === "biExport" ||
      s.kind === "git_commit"
    ) {
      const gate = steps[i - 1];
      if (
        !gate?.flow ||
        gate.kind !== "human_signal" ||
        !f.needs.includes(gate.id) ||
        f.when?.step !== gate.flow.when?.step ||
        f.when?.outcome !== gate.flow.when?.outcome ||
        f.needs.some((k) => k !== gate.id && !gate.flow?.needs.includes(k))
      )
        return issue(
          "请在前一步添加同一分支的人工确认",
          "Connect a review on the same branch immediately before this step",
        );
    }
    if (
      a?.type === "test" &&
      a.op !== "isMissing" &&
      (a.value === null || a.value === "")
    )
      return issue("填写判断值", "Enter the comparison value");
    if (a?.type === "test" && !validTest(a))
      return issue(
        "判断值的类型或范围与字段不符",
        "Use a valid value for this field and comparison",
      );
    if (
      a?.type === "measure" &&
      (!validAmount(a.baseline) || !validAmount(a.current))
    )
      return issue(
        "金额须为绝对值不超过 10¹² 的整数，可留空",
        "Use whole amounts within ±10¹² or leave blank",
      );
    if (
      a?.type === "analyze" &&
      (s.provider !== "api" ||
        s.instanceId ||
        !validLabel(s.model ?? "", 192) ||
        !validLabel(s.profileId ?? "", 192))
    )
      return issue(
        "选择 API 配置并填写模型",
        "Select an API profile and model",
      );
    if (a?.type === "analyze" && !validLabel(s.prompt ?? "", 2048))
      return issue(
        "请填写单行分析指令，最多 2048 字节，两端不留空格",
        "Enter one analysis line up to 2048 bytes without surrounding spaces",
      );
    if (a?.type === "join" && !f.needs.length)
      return issue("请选择要汇合的步骤", "Connect incoming paths");
    if (
      a?.type === "biRead" &&
      (!a.path ||
        !a.widgetId ||
        !a.revision ||
        !a.documentId ||
        !a.metric ||
        !a.dimension ||
        !a.baselineLabel ||
        !a.currentLabel ||
        a.baselineLabel === a.currentLabel)
    )
      return issue(
        "请选择看板、图表和两期数据",
        "Choose a chart and two periods",
      );
    if (
      a?.type === "biExport" &&
      (!/^[^./\\:][^/\\:]*\.html$/.test(a.filename) ||
        earlier.get(a.source)?.flow?.action?.type !== "biRead")
    )
      return issue(
        "请选择看板和新的 HTML 文件名",
        "Choose a board and a new HTML filename",
      );
    if (
      (a?.type === "measure" || a?.type === "biRead") &&
      (!validLabel(a.unit, 32) ||
        !validLabel(a.channel, 96) ||
        (a.type === "measure" && !validLabel(a.baselineUnit, 32)))
    )
      return issue(
        "检查单位和渠道，最多分别为 32 和 96 字节，两端不留空格",
        "Check unit (32 bytes) and channel (96 bytes) for length or extra spaces",
      );
    const attempts = f.maxAttempts ?? 1;
    if (
      !Number.isInteger(attempts) ||
      attempts < 1 ||
      attempts > (a?.type === "biRead" ? 3 : 1)
    )
      return issue(
        "仅读取看板可重试，最多 3 次",
        "Only board reads allow more than one attempt (up to 3)",
      );
    if (
      !Number.isInteger(f.timeoutSec ?? 120) ||
      (f.timeoutSec ?? 120) < 1 ||
      (f.timeoutSec ?? 120) > 600
    )
      return issue(
        "步骤限时为 1 到 600 秒",
        "Set a limit between 1 and 600 seconds",
      );
    earlier.set(s.id, s);
  }
}
export function describe(value: Record<string, unknown>, zh: boolean) {
  const n = (cn: string, en: string) => (zh ? cn : en);
  if (value.skipped) return n("已跳过", "Skipped");
  if (value.comparable !== undefined) {
    const pair = [value.baseline, value.current]
      .map((v) => (typeof v === "number" ? v.toLocaleString() : "—"))
      .join(" → ");
    return (
      pair +
      " " +
      value.unit +
      " · " +
      (typeof value.dropPercent === "number"
        ? value.dropPercent === 0
          ? n("持平", "No change")
          : (value.dropPercent > 0 ? "↓ " : "↑ ") +
            Number(Math.abs(value.dropPercent).toFixed(3)) +
            "%"
        : n("无可比基线", "No comparable baseline"))
    );
  }
  if (value.outcome)
    return value.outcome === "true"
      ? n("满足条件", "Matched")
      : value.outcome === "false"
        ? n("不满足条件", "Not matched")
        : n("缺少数据", "Missing data");
  if (Array.isArray(value.received))
    return (
      n("已汇合 ", "Joined ") + value.received.length + n(" 条路径", " paths")
    );
  if (typeof value.text === "string") return value.text;
  if (typeof value.filename === "string") return value.filename;
  if (value.model) return String(value.model);
  return "";
}
export function intent(
  step: Step | undefined,
  entry: WorkflowPreviewEntry,
  zh: boolean,
) {
  const x = describe(entry.result, zh);
  if (entry.status === "model" && step?.flow?.action?.type === "analyze") {
    const fields = entry.result.fields as { channel?: string; sales?: number };
    return (
      x +
      " · " +
      (zh ? "数据字段为渠道和本期合计" : "Data fields · Channel and current total") +
      " · " +
      fields.channel +
      " / " +
      fields.sales
    );
  }
  if (entry.status === "command") return step?.command;
  return x;
}

// Stable ranks are derived from the same ordered dependencies used by the
// host. Positions are presentation only and never enter a published graph.
export function chartLayout(steps: Step[]) {
  const levels: number[][] = [];
  const rank = new Map<string, number>();
  steps.forEach((s, i) => {
    const incoming = s.flow?.needs ?? (i ? [steps[i - 1].id] : []);
    const r = 1 + Math.max(-1, ...incoming.map((k) => rank.get(k) ?? -1));
    rank.set(s.id, r);
    (levels[r] ??= []).push(i);
  });
  const width = Math.max(272, ...levels.map((row) => row.length * 184 + 36));
  const positions = steps.map((s, i) => {
    const r = rank.get(s.id) ?? 0;
    const row = levels[r];
    const x = width / 2 + (row.indexOf(i) - (row.length - 1) / 2) * 184;
    return { id: s.id, x, y: r * 88 + 14 };
  });
  const ancestors = new Map<string, Set<string>>();
  for (const s of steps) {
    const parents = s.flow?.needs ?? [];
    ancestors.set(
      s.id,
      new Set(parents.flatMap((p) => [p, ...(ancestors.get(p) ?? [])])),
    );
  }
  const edges = steps.flatMap((s, i) =>
    (s.flow?.needs ?? (i ? [steps[i - 1].id] : [])).flatMap((k, n) => {
      // Keep the bypass on a selected join, otherwise do not redraw
      // already-visible transitive inputs over the direct connection.
      if (
        s.kind !== "join" &&
        s.flow?.needs.some((p) => ancestors.get(p)?.has(k))
      )
        return [];
      const p = positions.find((q) => q.id === k);
      const q = positions[i];
      if (!p || p.y >= q.y) return [];
      const start = p.y + 60;
      const end = q.y;
      if (end - start <= 30)
        return [
          {
            start: k,
            end: s.id,
            path:
              "M" +
              p.x +
              " " +
              start +
              " C" +
              p.x +
              " " +
              (start + 14) +
              " " +
              q.x +
              " " +
              (end - 14) +
              " " +
              q.x +
              " " +
              end,
          },
        ];
      const route = n % 2 ? width - 16 : 16;
      return [
        {
          start: k,
          end: s.id,
          path:
            "M" +
            p.x +
            " " +
            start +
            " Q" +
            p.x +
            " " +
            (start + 9) +
            " " +
            (p.x + (route < p.x ? -10 : 10)) +
            " " +
            (start + 9) +
            " H" +
            route +
            " V" +
            (end - 10) +
            " H" +
            q.x +
            " V" +
            end,
        },
      ];
    }),
  );
  return { width, height: levels.length * 88, positions, edges };
}
export const previewLabels = {
  local: ["Local", "本地计算"],
  sample: ["Sample", "样例"],
  review: ["Review", "需确认"],
  write: ["Write", "写入"],
  command: ["Isolated check", "隔离验证"],
  model: ["Model", "发送至模型"],
  skipped: ["Skipped", "跳过"],
};
