import type { ThreadEvent } from "@prism-rover/protocol";
import {
  classifyToolCall,
  shouldRenderToolCallRow,
} from "./toolVisibility.logic";

type Call = ThreadEvent<"tool_call">;
type Result = ThreadEvent<"tool_result">;
type Step = ThreadEvent<"tool_call" | "reasoning">;
export interface ActivityRun {
  id: string;
  steps: Step[];
  tools: number;
  failed: boolean;
  firstInTurn: boolean;
}

function sourceOf(e: Call | Result) {
  const { toolName, source } = e.payload;
  // Older proverd recorded "native" plus arguments on the call and "mcp" on
  // its result. Only recognize the historical adapter's exact wire shape.
  if (
    e.kind === "tool_call" &&
    source === "native" &&
    "arguments" in e.payload &&
    (toolName?.startsWith("rover_") ||
      ["browser_read", "browser_use", "computer_use"].includes(toolName))
  ) {
    return "mcp";
  }
  return source;
}

/** Results belong to one event, including when an adapter reuses an id.
 * A concurrent collision is ambiguous. Never guess by picking the last item.
 * Event IDs are the deduplication key of the thread event store. */
export function indexToolResults(events: readonly ThreadEvent[]) {
  const pending = new Map<
    string,
    { first: string; count: number; conflict: boolean }
  >();
  const results = new Map<string, Result>();
  const uncertain = new Set<string>();
  const seen = new Set<string>();
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.kind !== "tool_call" && e.kind !== "tool_result") continue;
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    const { callId, toolName } = e.payload;
    if (!callId) {
      if (e.kind === "tool_call") uncertain.add(e.id);
      continue;
    }
    // Consecutive pairs dominate long transcripts. Avoid two key encodings
    // and a pending record, but never skip a duplicate or an earlier waiter.
    const next = events[i + 1];
    if (
      pending.size === 0 &&
      e.kind === "tool_call" &&
      next?.kind === "tool_result" &&
      !seen.has(next.id) &&
      next.threadId === e.threadId &&
      next.turn === e.turn &&
      next.payload.callId === callId &&
      next.payload.toolName === toolName &&
      sourceOf(next) === sourceOf(e)
    ) {
      seen.add(next.id);
      results.set(e.id, next);
      i++;
      continue;
    }
    const key = JSON.stringify([
      e.threadId,
      e.turn,
      sourceOf(e),
      toolName,
      callId,
    ]);
    const current = pending.get(key);
    if (e.kind === "tool_call") {
      if (!current)
        pending.set(key, { first: e.id, count: 1, conflict: false });
      else {
        current.conflict = true;
        current.count++;
        uncertain.add(current.first);
        uncertain.add(e.id);
      }
    } else if (current) {
      if (!current.conflict) results.set(current.first, e);
      if (--current.count === 0) pending.delete(key);
    }
  }
  return { results, uncertain };
}

export function visibleTool(call: Call, result: Result | undefined) {
  const { toolName, source, command } = call.payload;
  return shouldRenderToolCallRow(
    classifyToolCall(toolName, source, command),
    result,
  );
}

/** Group only adjacent steps. A late result fills its original row. Visible
 * content (assistant progress, decisions, media, plans) separates runs. */
export function activityRuns(events: readonly ThreadEvent[]) {
  const { results, uncertain } = indexToolResults(events);
  const runs = new Map<string, ActivityRun>();
  const targets = new Map<string, { runId: string; id: string }>();
  const started = new Set<string>();
  let run: ActivityRun | undefined;
  let previous: ThreadEvent | undefined;
  for (const e of events) {
    if (
      !previous ||
      previous.turn !== e.turn ||
      previous.threadId !== e.threadId
    )
      run = undefined;
    previous = e;
    if (e.kind === "tool_result") {
      const { media, output, source } = e.payload;
      // An extension or a native attachment can contribute a visible row.
      if (
        media?.length ||
        source === "mcp" ||
        (typeof output === "string" &&
          /"(_mcpContent|imageBase64)"/.test(output))
      )
        run = undefined;
      continue;
    }
    if (e.kind === "assistant_delta") continue;
    if (
      (e.kind !== "tool_call" && e.kind !== "reasoning") ||
      (e.kind === "reasoning" &&
        (e.payload.phase === "plan" || e.payload.phase === "agentMessage"))
    ) {
      run = undefined;
      continue;
    }
    const result = results.get(e.id);
    if (e.kind === "tool_call" && !visibleTool(e, result)) continue;
    if (targets.has(e.id)) continue;
    if (!run) {
      const key = JSON.stringify([e.threadId, e.turn]);
      run = {
        id: e.id,
        steps: [],
        tools: 0,
        failed: false,
        firstInTurn: !started.has(key),
      };
      runs.set(e.id, run);
      started.add(key);
    }
    const target = { runId: run.id, id: e.id };
    targets.set(e.id, target);
    if (result) targets.set(result.id, target);
    run.steps.push(e);
    if (e.kind === "tool_call") run.tools++;
    if (result?.payload.ok === false || uncertain.has(e.id)) run.failed = true;
  }
  return { runs, targets, results, uncertain };
}

export function runIsOpen(
  run: ActivityRun,
  live: boolean,
  expanded: ReadonlySet<string>,
  autoFold=true,
) {
  if (expanded.has("fold:" + run.id)) return false;
  return !autoFold || live || run.failed || expanded.has("run:" + run.id);
}
