import { describe, expect, it } from "vitest";
import { CommandIntentTracker } from "./commandIntents";

describe("CommandIntentTracker (T01 / P1-47)", () => {
  it("reuses the exact same requestId across transient disconnect retries and mints a fresh ID after ack", () => {
    let seq = 0;
    const tracker = new CommandIntentTracker((prefix) => `${prefix}_${++seq}`);
    const scope = JSON.stringify(["host-a", "thread-1"]);
    const payload = { threadId: "thread-1", text: "deploy check", mode: "execute" };

    // First send click mints cmd_1; disconnect leaves ack unknown.
    const firstId = tracker.begin(scope, "send", payload);
    expect(firstId).toBe("send_1");
    tracker.fail(scope, firstId, new Error("WebSocket closed before response"));

    // Retry after reconnect with identical payload MUST reuse send_1!
    const retryId = tracker.begin(scope, "send", { mode: "execute", text: "deploy check", threadId: "thread-1" });
    expect(retryId).toBe("send_1");

    // Once host accepts, clear intent so a deliberate second send with identical text mints send_2.
    tracker.acknowledge(scope, retryId);
    const deliberateSecondId = tracker.begin(scope, "send", payload);
    expect(deliberateSecondId).toBe("send_2");
  });

  it("mints a new requestId if payload changes or after a terminal conflict error", () => {
    let seq = 0;
    const tracker = new CommandIntentTracker((prefix) => `${prefix}_${++seq}`);
    const scope = JSON.stringify(["host-a", "thread-1"]);

    const id1 = tracker.begin(scope, "send", { text: "alpha" });
    tracker.fail(scope, id1, new Error("network timeout"));

    // Modified content gets a fresh requestId so host never returns command_conflict.
    const id2 = tracker.begin(scope, "send", { text: "beta" });
    expect(id2).toBe("send_2");

    // Deterministic command_conflict clears intent so re-submitting starts fresh.
    tracker.fail(scope, id2, new Error("command_conflict: payload differs"));
    const id3 = tracker.begin(scope, "send", { text: "beta" });
    expect(id3).toBe("send_3");
  });
});
