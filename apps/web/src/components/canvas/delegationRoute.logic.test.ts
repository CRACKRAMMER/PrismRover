import { describe, expect, it } from "vitest";
import type { Thread } from "@prism-rover/protocol";
import {
  relayIntent,
  relayTargets,
  forwardLabel,
  canForwardFiles,
} from "./delegationRoute.logic";
import {
  delegationActivity,
  childActivity,
  delegationSummary,
  parseDelegationPayload,
} from "./delegationCard.logic";

const root = {
  id: "root",
  repoId: "repo",
  worktreeId: "checkout",
  model: "alpha",
  provider: "api",
  policy: "auto",
  turnCount: 1,
} as Thread;
const child = {
  ...root,
  id: "child",
  roleId: "delegate:root:review",
  parentThreadId: root.id,
};
const nested = {
  ...child,
  id: "nested",
  roleId: "consult:child:test",
  parentThreadId: child.id,
};
const roster = [root, child, nested];
const { route } = relayTargets(roster, root.id)[0];
const atom = {
  type: "roverRef",
  attrs: { kind: "delegate", refId: "address", relay: route },
};
const doc = { type: "doc", content: [{ type: "paragraph", content: [atom] }] };
const text = "check [[to:address]]the total";

describe("host delegation", () => {
  it("keeps file order and prevents grants, foreign roots and unsupported media from following a relay", () => {
    const note = {
      refId: "one",
      type: "external" as const,
      label: "a.md",
      snippet: "notes",
    };
    const file = {
      refId: "two",
      type: "file" as const,
      label: "src/b",
      path: "src/b",
    };
    const body = "Compare [[ref:one]] to [[ref:two]]";
    expect(canForwardFiles("api", body, [note, file])).toBe(true);
    expect(forwardLabel(body, [note, file])).toBe("Compare @a.md to @src/b");
    expect(canForwardFiles("api", body, [file, note])).toBe(false);
    expect(
      canForwardFiles("api", body, [note, { ...file, path: "../other" }]),
    ).toBe(false);
    expect(
      canForwardFiles("api", body, [note, { ...file, sourceId: "foreign" }]),
    ).toBe(false);
    expect(
      canForwardFiles("api", body, [{ ...note, type: "browser" }, file]),
    ).toBe(false);
    expect(
      canForwardFiles("api", body, [{ ...note, sourceThread: "A" }, file]),
    ).toBe(false);
    expect(
      canForwardFiles("pi", body, [
        {
          ...note,
          type: "image",
          snippet: "",
          content: "x",
          mime: "image/png",
        },
        file,
      ]),
    ).toBe(false);
    expect(
      relayIntent(doc, text, root.id, [
        root,
        { ...child, reasoningEffort: "high" },
      ]),
    ).toEqual({ valid: false });
  });
  it("limits routing to confirmed descendants of the issuing conversation", () => {
    const extra = [
      { ...child, id: "copy", roleId: "" },
      { ...child, id: "old", lifecycle: "archived" },
      { ...child, id: "other", repoId: "other" },
      { ...child, id: "new", turnCount: 0 },
    ] as Thread[];
    expect(relayTargets(roster, child.id)).toEqual([]);
    expect(
      relayTargets([...roster, ...extra], root.id).map((t) => t.name),
    ).toEqual(["review", "test"]);
    expect(relayIntent(doc, text, root.id, roster)).toEqual({
      valid: true,
      text: "check the total",
      name: "review",
      route,
    });
  });
  it("requires a single editor recipient and preserves normal @ text", () => {
    expect(
      relayIntent(undefined, "@review check", root.id, roster),
    ).toBeUndefined();
    for (const contents of [
      undefined,
      { content: [] },
      { content: [atom, atom] },
    ]) {
      expect(relayIntent(contents, text, root.id, roster)).toEqual({
        valid: false,
      });
    }
    expect(relayIntent(doc, text + text, root.id, roster)).toEqual({
      valid: false,
    });
    expect(relayIntent(doc, text, child.id, roster)).toEqual({ valid: false });
  });
  it("detects changes to actor or worktree while composing", () => {
    for (const changes of [
      { turnCount: 2 },
      { model: "beta" },
      { worktreeId: "new" },
      { provider: "acp" },
      { profileId: "b" },
      { instanceId: "b" },
      { policy: "turbo" as const },
    ]) {
      expect(
        relayIntent(doc, text, root.id, [root, { ...child, ...changes }]),
      ).toEqual({ valid: false });
    }
  });
  it("retains all returned slots without counting timeouts or unknown states as complete", () => {
    expect(
      delegationSummary(
        [
          "idle",
          "blocked",
          "timed_out",
          "unavailable",
          "v9",
          "cancelled",
          "working",
          "queued",
          "detached",
        ].map((status) => ({ status })),
      ),
    ).toEqual({
      total: 9,
      done: 1,
      waiting: 1,
      timedOut: 1,
      unavailable: 1,
      unknown: 1,
      failed: 1,
      running: 1,
      queued: 1,
      disconnected: 1,
    });
  });
  it("requires evidence for the current child turn in the detail pane", () => {
    const live = { turnCount: 2, status: "idle" };
    const events = [{ turn: 1, kind: "assistant_message" }];
    expect(childActivity(live, events, undefined, false)).toBe("unknown");
    events.push({ turn: 2, kind: "assistant_message" });
    expect(childActivity(live, events, undefined, false)).toBe("idle");
    events.push({ turn: 2, kind: "error" });
    expect(childActivity(live, events, undefined, false)).toBe("failed");
    const card = parseDelegationPayload({
      threadId: "c",
      provider: "api",
      childTurn: 2,
      status: "cancelled",
    })!;
    expect(childActivity(live, events, card, false)).toBe("cancelled");
    expect(childActivity(live, events, card, true)).toBe("blocked");
    expect(
      delegationActivity({ ...card, status: "working" }, live, false, false),
    ).toBe("unknown");
  });
  it("only overrides a matching child turn when a decision is pending", () => {
    const snapshot = parseDelegationPayload({
      provider: "api",
      threadId: "c",
      childTurn: 1,
      status: "idle",
    })!;
    const latest = { turnCount: 1, status: "idle" };
    expect(delegationActivity(snapshot, latest, true, true)).toBe("blocked");
    expect(delegationActivity(snapshot, latest, false, true)).toBe("queued");
    expect(
      delegationActivity(snapshot, { ...latest, turnCount: 2 }, true, false),
    ).toBe("idle");
  });
});
