import type { Checkpoint, ThreadEvent } from "@prism-rover/protocol";
import { displayReply } from "./eventTimeline.logic";
import { classifyToolCall } from "./toolVisibility.logic";
import type { ActivityRun } from "./activityRuns.logic";
import type { TurnGroup } from "./transcriptWindow.logic";

export function checkpointFor(event: ThreadEvent) {
  if (event.kind !== "checkpoint") return;
  const cp = event.payload?.checkpoint ?? (event.payload as unknown as Checkpoint | undefined);
  if (cp && cp.filesChanged > 0 && cp.id) return cp;
}

// Keep a review with its completed answer. A split turn, an intervening prompt,
// or an incomplete/hidden reply must never absorb another event's review.
export function attachedReview(events: readonly ThreadEvent[]) {
  let candidate: ThreadEvent<"assistant_message"> | undefined;
  const matches = new Map<string, { id: string; checkpoint: Checkpoint }>();
  const attached = new Set<string>();
  for (const event of events) {
    if (event.kind === "status_changed" || event.kind === "assistant_delta") continue;
    if (event.kind === "assistant_message") {
      candidate = event;
      continue;
    }
    const checkpoint = checkpointFor(event);
    if (
      candidate &&
      checkpoint &&
      candidate.turn === event.turn &&
      candidate.threadId === event.threadId &&
      (!checkpoint.threadId || checkpoint.threadId === candidate.threadId) &&
      displayReply(candidate.payload.text)?.trim()
    ) {
      attached.add(event.id);
      matches.set(candidate.id, { id: event.id, checkpoint });
    }
    candidate = undefined;
  }
  return { matches, attached };
}

export function replySource(event: ThreadEvent<"assistant_message">) {
  return JSON.stringify([event.payload.provider ?? "", event.payload.model ?? ""]);
}

export function precedingSources(groups: TurnGroup<ThreadEvent>[]) {
  let source: string | undefined;
  return groups.map((group) => {
    const preceding = source;
    for (const e of group.events) if (e.kind === "assistant_message") source = replySource(e);
    return preceding;
  });
}

export function activityTitle(run: ActivityRun, zh: boolean) {
  const counts = { read: 0, edit: 0, search: 0, command: 0, other: 0 };
  for (const step of run.steps) {
    if (step.kind !== "tool_call") continue;
    const { toolName, source, command } = step.payload;
    const name = (toolName ?? "").toLowerCase();
    if (classifyToolCall(toolName, source, command) === "shell") counts.command++;
    else if (["read", "read_file", "readfile"].includes(name)) counts.read++;
    else if (
      ["edit", "write", "edit_file", "apply_patch", "write_file", "multiedit"].includes(name)
    )
      counts.edit++;
    else if (["grep", "glob", "search", "find", "list_dir", "search_files"].includes(name))
      counts.search++;
    else counts.other++;
  }
  const parts = (Object.keys(counts) as Array<keyof typeof counts>)
    .filter((key) => counts[key])
    .map((key) => {
      const n = counts[key];
      const kind = zh
        ? { read: "读取", edit: "编辑", search: "搜索", command: "执行命令", other: "调用工具" }[
            key
          ]
        : { read: "read", edit: "edit", search: "search", command: "command", other: "tool call" }[
            key
          ];
      return zh
        ? kind + " " + n + " 次"
        : n + " " + kind + (n === 1 ? "" : kind === "search" ? "es" : "s");
    });
  if (!parts.length) return zh ? "思考" : "Thinking";
  if (parts.length > 3) return zh ? run.tools + " 次工具调用" : run.tools + " tool calls";
  return parts.join(zh ? "、" : ", ");
}
