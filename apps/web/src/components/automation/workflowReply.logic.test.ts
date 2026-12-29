import { expect, it } from "vitest";
import type { ThreadEvent } from "@prism-rover/protocol";
import { replyAnchor, exactReply } from "./workflowReply.logic";

const data = {
  threadId: "t1",
  turn: 3,
  completed: true,
  outputTurn: 4,
  outputEventId: 891,
};
const step = {
  stepKind: "agent_prompt",
  status: "completed",
  outputJson: JSON.stringify(data),
};
const anchor = { threadId: "t1", turn: 4, eventId: 891 };
it("binds the final auto-fix turn, rejecting skipped steps, incomplete and older journals", () => {
  expect(replyAnchor(step)).toEqual(anchor);
  expect(replyAnchor({ ...step, stepKind: "human_signal" })).toBeUndefined();
  expect(replyAnchor({ ...step, status: "failed" })).toBeUndefined();
  for (const broken of [
    { outputTurn: 2 },
    { outputTurn: undefined },
    { completed: false },
    { outputEventId: 0 },
    { outputEventId: 3.1 },
    { outputEventId: Number.MAX_SAFE_INTEGER + 1 },
    { threadId: " " },
  ]) {
    expect(
      replyAnchor({
        ...step,
        outputJson: JSON.stringify({ ...data, ...broken }),
      }),
    ).toBeUndefined();
  }
  expect(replyAnchor({ ...step, outputJson: "legacy" })).toBeUndefined();
});
it("never displays a neighboring event after session compaction, edits or loss of access", () => {
  const event: ThreadEvent<"assistant_message"> = {
    ...anchor,
    kind: "assistant_message",
    id: "m",
    timestamp: "",
    payload: { text: "Original" },
  };
  expect(exactReply(anchor, event)).toBe("Original");
  expect(exactReply(anchor, undefined)).toBeUndefined();
  expect(
    exactReply(anchor, { ...event, kind: "user_message" }),
  ).toBeUndefined();
  for (const bad of [
    { threadId: "other" },
    { eventId: 892 },
    { turn: 3 },
    { payload: { text: " " } },
  ]) {
    expect(exactReply(anchor, { ...event, ...bad })).toBeUndefined();
  }
});
