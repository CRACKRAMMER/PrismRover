import { describe, expect, it } from "vitest";
import type { ThreadEvent } from "@prism-rover/protocol";
import {
  activityTitle,
  attachedReview,
  precedingSources,
  replySource,
} from "./replyPresentation.logic";
import { groupEventsByTurn } from "./transcriptWindow.logic";
import type { ActivityRun } from "./activityRuns.logic";

const event = (kind: string, id: string, payload: object = {}, turn = 1) =>
  ({ id, kind, payload, turn, threadId: "t" }) as ThreadEvent;
const a = event("assistant_message", "a", {
  provider: "api",
  model: "first",
  text: "done",
}) as ThreadEvent<"assistant_message">;
const cp = event("checkpoint", "c", {
  checkpoint: { id: "review", threadId: "t", filesChanged: 2 },
});

describe("chronological reply presentation", () => {
  it("attaches the review exactly once, keeping the real checkpoint id and event id", () => {
    const result = attachedReview([
      a,
      event("status_changed", "s"),
      cp,
      event("checkpoint", "c2", cp.payload),
    ]);
    expect([...result.matches]).toEqual([
      ["a", { id: "c", checkpoint: expect.objectContaining({ id: "review" }) }],
    ]);
    expect([...result.attached]).toEqual(["c"]);
  });
  it("keeps orphan reviews standalone and never attaches changes to a hidden answer or another turn", () => {
    for (const rows of [
      [cp, a],
      [a, event("user_message", "b"), cp],
      [a, { ...cp, threadId: "other" }],
      [a, { ...cp, turn: 2 }],
      [event("assistant_message", "empty", { text: "" }), cp],
      [a, event("checkpoint", "c", { checkpoint: { id: "r", filesChanged: 0 } })],
    ])
      expect(attachedReview(rows).attached.size).toBe(0);
  });
  it("retains the preceding origin across a virtualized page boundary and empty turns", () => {
    const b = event(
      "assistant_message",
      "b",
      { provider: "api", model: "second", text: "answer" },
      3,
    );
    const groups = groupEventsByTurn([a, cp, event("user_message", "q", {}, 2), b]);
    expect(precedingSources(groups)).toEqual([undefined, replySource(a), replySource(a)]);
  });
  it("describes activity without exposing tool inputs or claiming successful edits", () => {
    const run = {
      steps: ["read_file", "read_file", "edit_file", "run_shell"].map((toolName) =>
        event("tool_call", "step", { toolName, filePath: "private", input: "hidden" }),
      ),
      tools: 4,
      failed: true,
    } as ActivityRun;
    expect(activityTitle(run, true)).toBe("读取 2 次、编辑 1 次、执行命令 1 次");
    expect(activityTitle(run, false)).toBe("2 reads, 1 edit, 1 command");
  });
});
