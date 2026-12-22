import { describe, expect, it, beforeEach, vi } from "vitest";
const state=vi.hoisted(()=>({
      locale: "en", activeNodeId:"a", access:"control",
      threads:[{id:"t",worktreeId:"w"}],
      connectionState:{phase:"closed"},
      transport:{call:vi.fn()},
      showToast:vi.fn(),
}));
vi.mock("./useWorkbenchStore", () => ({useWorkbenchStore:{getState:()=>state}}));
import { useV2Store } from "./useV2Store";

describe("useV2Store", () => {
  beforeEach(() => {
    useV2Store.setState({
      needsYou: [],
      verificationReports: {},
      racingSessions: [],
      discoveredPorts: [],
      offlineQueue: [],
    });
  });

  it("tracks needsYou, verification reports, racing sessions, and discovered ports", () => {
    useV2Store.getState().applyNeedsYou([
      {
        id: "ny_1",
        kind: "permission",
        threadId: "th_1",
        title: "Run cargo test",
        detail: "cargo test --workspace",
        severity: "high",
        createdAt: "2026-12-21T00:00:00Z",
      },
    ]);
    expect(useV2Store.getState().needsYou).toHaveLength(1);

    useV2Store.getState().applyVerificationReport({
      id: "ver_1",
      worktreeId: "wt_1",
      threadId: "th_1",
      turn: 1,
      attempt: 0,
      passed: true,
      checks: [
        {
          name: "cargo test",
          command: "cargo test",
          passed: true,
          exitCode: 0,
          durationMs: 420,
          output: "ok",
        },
      ],
      createdAt: "2026-12-21T00:00:00Z",
    });
    expect(useV2Store.getState().verificationReports["th_1"]?.passed).toBe(true);

    useV2Store.getState().applyDiscoveredPorts([
      {
        port: 5173,
        protocol: "http",
        process: "vite",
        url: "http://127.0.0.1:5173",
        source: "proc",
      },
    ]);
    expect(useV2Store.getState().discoveredPorts[0]?.port).toBe(5173);
  });

  it("enqueues and removes offline mobile prompts", () => {
    useV2Store.getState().enqueueOffline({
      threadId: "th_1",
      kind: "prompt",
      text: "Fix Safari click handler",
    });
    const list = useV2Store.getState().offlineQueue;
    expect(list).toHaveLength(1);
    expect(list[0].text).toBe("Fix Safari click handler");
    useV2Store.getState().removeOfflineItem(list[0].id);
    expect(useV2Store.getState().offlineQueue).toHaveLength(0);
  });
});

it("sends offline prompts once to the original host without selecting the active tab", async()=>{
  useV2Store.setState({offlineQueue:[]});
  const {enqueueOffline,flushOfflineQueue}=useV2Store.getState();
  const base={text:"hello",kind:"prompt" as const,threadId:"t"};
  enqueueOffline(base);
  const id=enqueueOffline({...base,mode:"execute",worktreeId:"w",nodeId:"a"});
  state.activeNodeId="b";
  state.connectionState.phase="open";
  expect(await flushOfflineQueue()).toBe(0);
  state.activeNodeId="a";
  state.transport.call.mockRejectedValueOnce(new Error("lost ack")).mockResolvedValue({accepted:true});
  expect(await flushOfflineQueue()).toBe(0);
  expect(await Promise.all([flushOfflineQueue(),flushOfflineQueue()])).toEqual([1,0]);
  expect(state.transport.call).toHaveBeenCalledTimes(2);
  expect(state.transport.call).toHaveBeenLastCalledWith("thread.prompt",expect.objectContaining({
    expectedWorktreeId:"w",expectedNodeId:"a",threadId:"t",requestId:id,
  }),{nodeId:"a"});
  expect(useV2Store.getState().offlineQueue).toHaveLength(1);
});
