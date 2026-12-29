import { indexToolResults, visibleTool } from "./activityRuns.logic";
import { displayReply } from "./eventTimeline.logic";
import type { ThreadEvent } from "@prism-rover/protocol";

export type MinimapTickKind = "user" | "tool" | "error" | "approval" | "assistant";

export interface MinimapTick {
  id: string;
  eventId: string;
  turn: number;
  kind: MinimapTickKind;
  summary: string;
}

export interface TimelineSearchMatch {
  eventId: string;
  turn: number;
  kind: ThreadEvent["kind"];
  snippet: string;
}

function oneLine(raw: string, maxLen = 72): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen) + "…";
}

/**
 * Projects a thread's event timeline into compact milestone ticks for the
 * right-gutter minimap (one tick per user turn, first tool group per turn,
 * approvals, errors, and final assistant replies).
 */
export function buildMinimapTicks(events: ThreadEvent[]): MinimapTick[] {
  const ticks: MinimapTick[] = [];
  const seenToolTurn = new Set<number>();
  for (const ev of events) {
    switch (ev.kind) {
      case "user_message": {
        const text = (ev.payload as { text?: string })?.text ?? "";
        ticks.push({
          id: `mm_${ev.id}`,
          eventId: ev.id,
          turn: ev.turn,
          kind: "user",
          summary: oneLine(text || `Turn ${ev.turn}`),
        });
        break;
      }
      case "tool_call": {
        if (!seenToolTurn.has(ev.turn)) {
          seenToolTurn.add(ev.turn);
          const p = ev.payload as { toolName?: string; summary?: string };
          ticks.push({
            id: `mm_${ev.id}`,
            eventId: ev.id,
            turn: ev.turn,
            kind: "tool",
            summary: oneLine(`${p.toolName ?? "tool"} ${p.summary ?? ""}`),
          });
        }
        break;
      }
      case "permission_requested":
      case "question_requested": {
        const title =
          (ev.payload as { permission?: { title?: string }; question?: { title?: string } })
            ?.permission?.title ??
          (ev.payload as { question?: { title?: string } })?.question?.title ??
          "Approval";
        ticks.push({
          id: `mm_${ev.id}`,
          eventId: ev.id,
          turn: ev.turn,
          kind: "approval",
          summary: oneLine(title),
        });
        break;
      }
      case "error":
      case "verification_failed": {
        const msg =
          (ev.payload as { message?: string })?.message ?? "Error / Verification failed";
        ticks.push({
          id: `mm_${ev.id}`,
          eventId: ev.id,
          turn: ev.turn,
          kind: "error",
          summary: oneLine(msg),
        });
        break;
      }
      case "assistant_message": {
        const text = (ev.payload as { text?: string })?.text ?? "";
        if (text.trim()) {
          ticks.push({
            id: `mm_${ev.id}`,
            eventId: ev.id,
            turn: ev.turn,
            kind: "assistant",
            summary: oneLine(text),
          });
        }
        break;
      }
      default:
        break;
    }
  }
  return ticks;
}

/**
 * Searches user messages, assistant responses, tool calls/summaries, and errors
 * for case-insensitive substring matches.
 */
export function findTimelineMatches(
  events: ThreadEvent[],
  query: string,
  indexedResults?: ReturnType<typeof indexToolResults>["results"],
): TimelineSearchMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: TimelineSearchMatch[] = [];
  const results = indexedResults ?? indexToolResults(events).results;
  for (const ev of events) {
    let haystack = "";
    switch (ev.kind) {
      case "user_message":
        haystack = ev.payload.text ?? "";
        break;
      case "assistant_message":
        haystack = displayReply(ev.payload.text ?? "") ?? "";
        break;
      case "reasoning":
        if (ev.payload.phase !== "agentMessage") continue;
        haystack = ev.payload.content || ev.payload.summary || "";
        break;
      case "tool_call": {
        const p = ev.payload as {
          toolName?: string;
          summary?: string;
          command?: string;
          filePath?: string;
        };
        const result = results.get(ev.id);
        if (!visibleTool(ev, result)) continue;
        haystack = [p.toolName, p.summary, p.command, p.filePath, result?.payload.output]
          .filter(Boolean)
          .join(" ");
        break;
      }
      case "error":
        haystack = (ev.payload as { message?: string })?.message ?? "";
        break;
      case "handoff":
        haystack = (ev.payload as { summary?: string })?.summary ?? "";
        break;
      default:
        continue;
    }
    const lower = haystack.toLowerCase();
    const pos = lower.indexOf(needle);
    if (pos >= 0) {
      const start = Math.max(0, pos - 24);
      const end = Math.min(haystack.length, pos + needle.length + 48);
      const prefix = start > 0 ? "…" : "";
      const suffix = end < haystack.length ? "…" : "";
      matches.push({
        eventId: ev.id,
        turn: ev.turn,
        kind: ev.kind,
        snippet: prefix + oneLine(haystack.slice(start, end), 80) + suffix,
      });
    }
  }
  return matches;
}

export function cycleMatchIndex(
  current: number,
  total: number,
  delta: 1 | -1,
): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) return delta > 0 ? 0 : total - 1;
  return (current + delta + total) % total;
}
