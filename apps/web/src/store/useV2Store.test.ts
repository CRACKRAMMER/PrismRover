import { describe, expect, it, beforeEach, vi } from "vitest";
const state=vi.hoisted(()=>({
      nodes:[{id:"a",status:"online"},{id:"b",status:"online"}],
      locale: "en", activeNodeId:"a", access:"control", receiptScope:"phone",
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
      autoFixRound: 0,
      passed: true,
      checks: [
        {
          name: "cargo test",
          command: "cargo test",
          passed: true,
          exitCode: 0,
          durationMs: 420,
          outputTail: "ok",
        },
      ],
      createdAt: "2026-12-21T00:00:00Z",
    });
    expect(useV2Store.getState().verificationReports["th_1"]?.passed).toBe(true);

    useV2Store.getState().applyDiscoveredPorts([
      {
        port: 5173,
        host: "127.0.0.1",
        processName: "vite",
        url: "http://127.0.0.1:5173",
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
  state.activeNodeId="a";
  const base={text:"hello",kind:"prompt" as const,threadId:"t"};
  enqueueOffline(base);
  const id=enqueueOffline({...base,mode:"execute",worktreeId:"w",nodeId:"a"});
  state.activeNodeId="b";
  state.connectionState.phase="open";
  expect(await flushOfflineQueue()).toBe(0);
  state.activeNodeId="a";
  state.transport.call.mockRejectedValueOnce(new Error("lost ack")).mockResolvedValue({accepted:true,commandId:id,threadId:"t",turn:1});
  expect(await flushOfflineQueue()).toBe(0);
  expect(await Promise.all([flushOfflineQueue(),flushOfflineQueue()])).toEqual([1,0]);
  expect(state.transport.call).toHaveBeenCalledTimes(2);
  expect(state.transport.call).toHaveBeenLastCalledWith("thread.prompt",expect.objectContaining({
    expectedWorktreeId:"w",expectedNodeId:"a",threadId:"t",requestId:id,
  }),{nodeId:"a"});
  expect(useV2Store.getState().offlineQueue).toHaveLength(1);
});

it("keeps pending decisions on stale reads and ignores late snapshots after a push",async()=>{
  const v=useV2Store.getState();
  const alert={id:"a",kind:"permission" as const,threadId:"t",title:"Run?",detail:"Needs approval",createdAt:"",severity:"high" as const};
  v.applyNeedsYou([alert]);
  v.applyNeedsYou([],true);
  expect(useV2Store.getState()).toMatchObject({needsYouStale:true,needsYou:[alert]});
  state.transport.call.mockResolvedValueOnce({items:[alert]});
  const request=v.refreshNeedsYou();
  v.applyNeedsYou([]);
  await request;
  expect(useV2Store.getState()).toMatchObject({needsYouStale:false,needsYou:[]});
});
it("discards stale role or project replies",async()=>{
  const v=useV2Store.getState();
  state.transport.call.mockResolvedValueOnce({tasks:[{id:"one"}]}).mockResolvedValueOnce({tasks:[{id:"two"}]});
  await Promise.all([v.refreshOrchestratorTasks("role","a"),v.refreshOrchestratorTasks("role","b")]);
  expect(useV2Store.getState().orchestratorTasks).toEqual([{id:"two"}]);
});

it("keeps a late project graph or host reply from replacing the current view",async()=>{
  const v=useV2Store.getState();
  const current={nodes:[{id:"new"}],edges:[]};
  state.transport.call.mockResolvedValueOnce({nodes:[{id:"old"}],edges:[]}).mockResolvedValueOnce(current);
  await Promise.all([v.refreshDagTree("r1"),v.refreshDagTree("r2")]);
  expect(useV2Store.getState()).toMatchObject({dagScope:"r2",dagTree:current,dagFailed:false});
  const oldHost=state.transport;
  oldHost.call.mockRejectedValueOnce(new Error("old graph")).mockRejectedValueOnce(new Error("old context"));
  state.showToast.mockClear();
  const pending=[v.refreshDagTree("r2"),v.compactThread("t")];
  state.transport={call:vi.fn()};
  try {
    await Promise.all(pending);
    expect(useV2Store.getState()).toMatchObject({dagScope:"r2",dagTree:current,dagFailed:false});
    expect(state.transport.call).not.toHaveBeenCalled();
    expect(state.showToast).not.toHaveBeenCalled();
    state.transport.call.mockRejectedValueOnce(new Error("failed to refresh"));
    await v.refreshDagTree("r3");
    expect(useV2Store.getState()).toMatchObject({dagScope:"r3",dagTree:null,dagFailed:true});
  } finally { state.transport=oldHost; }
});

it("keeps a live race update over a stale in-flight list",async()=>{
  const v=useV2Store.getState();
  state.transport.call.mockResolvedValueOnce({sessions:[]});
  const list=v.refreshRacingSessions();
  const race={id:"race",repoId:"repo",prompt:"fix it",status:"judged" as const,createdAt:"",candidates:[]};
  v.applyRacingSession(race);
  await list;
  expect(useV2Store.getState().racingSessions).toEqual([race]);
});


it.each(["withdrawn","accepted","lost"] as const)("retains an in-flight phone submission until host withdrawal is final (%s)",async(outcome)=>{
  useV2Store.setState({offlineQueue:[]});
  const old=state.transport;
  try {
    state.transport={call:vi.fn()};
    state.access="control";
    state.connectionState.phase="open";
    state.activeNodeId="a";
    state.receiptScope="phone";
    const store=useV2Store.getState;
    const id=store().enqueueOffline({nodeId:"a",mode:"execute",threadId:"t",kind:"prompt",worktreeId:"w",text:"keep"});
    let release!:(value:object)=>void;
    state.transport.call.mockReturnValueOnce(new Promise(r=>{release=r;}));
    const flush=store().flushOfflineQueue();
    expect(store().offlineQueue[0]?.delivery).toBe("sending");
    store().removeOfflineItem(id);
    expect(store().offlineQueue[0]?.text).toBe("keep");
    const reply={commandId:id,nodeId:"a",worktreeId:"w",threadId:"t",status:outcome,turn:5};
    if(outcome==="lost")state.transport.call.mockRejectedValueOnce(new Error("lost ack"));
    else state.transport.call.mockResolvedValueOnce(reply);
    await store().withdrawOfflineItem(id);
    release({});
    expect(await flush).toBe(0);
    expect(state.transport.call).toHaveBeenLastCalledWith("thread.withdrawPrompt",expect.objectContaining({requestId:id,expectedReceiptScope:"phone"}),{nodeId:"a"});
    if(outcome==="withdrawn")expect(store().offlineQueue).toHaveLength(0);
    if(outcome==="accepted")expect(store().offlineQueue[0]).toMatchObject({delivery:"accepted",acceptedTurn:5});
    if(outcome==="lost"){
      store().removeOfflineItem(id);
      expect(store().offlineQueue[0]).toMatchObject({delivery:"verify",text:"keep"});
      expect(await store().flushOfflineQueue()).toBe(0);
      state.receiptScope="replacement";
      await store().withdrawOfflineItem(id);
      expect(state.transport.call).toHaveBeenCalledTimes(2);
      state.receiptScope="phone";
      state.transport.call.mockResolvedValueOnce({...reply,status:"withdrawn"});
      await store().withdrawOfflineItem(id);
      expect(store().offlineQueue).toHaveLength(0);
    }
  } finally {state.transport=old; state.receiptScope="phone";}
});
