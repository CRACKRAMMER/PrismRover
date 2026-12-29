import { describe, expect, it, beforeEach, vi } from "vitest";

vi.hoisted(() => {
  if (typeof globalThis.window === "undefined") {
    (globalThis as unknown as Record<string, unknown>).window = {
      location: { origin: "http://localhost:5173", protocol: "http:", host: "localhost:5173" },
      matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
      dispatchEvent: () => true,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }
});

import {
  normalizeSearchFiles,
  useWorkbenchStore,
} from "./useWorkbenchStore";
import { useDocuments } from "./documents";

describe("normalizeSearchFiles", () => {
  it("normalizes object items, legacy string paths, and drops malformed values safely", () => {
    const out = normalizeSearchFiles([
      { path: "src/main.rs", size: 1024 },
      "README.md",
      { path: "" },
      null,
      undefined,
      42,
      { foo: "bar" },
      "  apps/web/src/App.tsx  ",
    ]);
    expect(out).toEqual([
      { path: "src/main.rs", size: 1024 },
      { path: "README.md" },
      { path: "apps/web/src/App.tsx" },
    ]);
    expect(normalizeSearchFiles(null)).toEqual([]);
  });
});

describe("explicit closable inspector tabs", () => {
  beforeEach(() => {
    useDocuments.setState({ tabs: [], active: null });
    useWorkbenchStore.setState({
      inspectorOpen: false,
      inspectorTab: "diff",
      openInspectorTabs: [],
      activeNodeId: "node_1",
      activeWorktreeId: "wt_1",
    });
  });

  it("starts with zero open tabs, opens explicitly, and auto-collapses when last tab closes", () => {
    const s = useWorkbenchStore.getState();
    expect(s.openInspectorTabs).toEqual([]);
    expect(s.inspectorOpen).toBe(false);

    s.openToolTab("diff");
    expect(useWorkbenchStore.getState().inspectorOpen).toBe(true);
    expect(useWorkbenchStore.getState().openInspectorTabs).toEqual(["diff"]);

    useWorkbenchStore.getState().openToolTab("racing");
    expect(useWorkbenchStore.getState().openInspectorTabs).toEqual([
      "diff",
      "racing",
    ]);
    expect(useWorkbenchStore.getState().inspectorTab).toBe("racing");

    useWorkbenchStore.getState().closeToolTab("racing");
    expect(useWorkbenchStore.getState().openInspectorTabs).toEqual(["diff"]);
    expect(useWorkbenchStore.getState().inspectorTab).toBe("diff");
    expect(useWorkbenchStore.getState().inspectorOpen).toBe(true);

    useWorkbenchStore.getState().closeToolTab("diff");
    expect(useWorkbenchStore.getState().openInspectorTabs).toEqual([]);
    expect(useWorkbenchStore.getState().inspectorOpen).toBe(false);
  });
});

import { useClosedTabsStore } from "./closedTabsStore";
import { scopeOf } from "./documents";
import type { Worktree } from "@prism-rover/protocol";

describe("workspace tab identity", () => {
  const state = useWorkbenchStore.getState;
  beforeEach(() => {
    useClosedTabsStore.setState({ byScope: {} });
    useDocuments.setState({ tabs: [], active: null });
    useWorkbenchStore.setState({
      activeNodeId:"scope_test",activeWorktreeId:"a",activeThreadId:null,
      worktrees:[{id:"a",repoId:"repo1"},{id:"b",repoId:"repo2"}] as Worktree[],
      openInspectorTabs:[],inspectorOpen:false,inspectorTab:"files",refreshWorktreeGit:vi.fn(),
    });
  });

  it("restores the last file and tools per worktree, even for identical paths",async()=>{
    state().openToolTab("files");
    state().openFileInEditor("main.ts",41);
    const first=useDocuments.getState().active;
    await state().selectWorktree("b",true);
    expect(state().openInspectorTabs).toEqual([]);
    expect(state().inspectorOpen).toBe(false);
    expect(useDocuments.getState().active).toBe(null);
    state().openToolTab("pty");
    state().openFileInEditor("main.ts",7);
    const second=useDocuments.getState().active;
    expect(second).not.toBe(first);
    await state().selectWorktree("a",true);
    expect(state().openInspectorTabs).toEqual(["files"]);
    expect(state().inspectorOpen).toBe(true);
    expect(useDocuments.getState().active).toBe(first);
    await state().selectWorktree("b",true);
    expect(state().openInspectorTabs).toEqual(["pty"]);
    expect(useDocuments.getState().active).toBe(second);
  });

  it("skips detached folder references and closed port previews when reopening",()=>{
    const s=scopeOf(state());
    const stack=useClosedTabsStore.getState();
    stack.pushClosed(s,{kind:"tool",tabId:"files",closedAt:10});
    stack.pushClosed(s,{kind:"doc",tab:{id:"port",kind:"port",portId:"dead",scope:s,path:"3000"},closedAt:11});
    stack.pushClosed(s,{kind:"doc",tab:{id:"doc",kind:"file",folderId:"unlinked",scope:s,path:"app.ts"},closedAt:12});
    expect(state().reopenLastClosedTab()).toBe(true);
    expect(useDocuments.getState().tabs).toEqual([]);
    expect(state().openInspectorTabs).toEqual(["files"]);
  });
});

describe("turn review belongs to the current selection",()=>{
  const state=useWorkbenchStore.getState;
  const cp={threadId:"t",worktreeId:"w",id:"cp",turn:1,summary:"one"} as import("@prism-rover/protocol").Checkpoint;
  const call=vi.fn(), toast=vi.fn();
  const transport=()=>({call} as unknown as ReturnType<typeof state>["transport"]);
  beforeEach(()=>{
    call.mockReset();toast.mockReset();
    useWorkbenchStore.setState({
      activeWorktreeId:"w",activeThreadId:"t",access:"control",transport:transport(),
      showToast:toast,refreshWorktreeGit:vi.fn(),checkpointDiffView:null,selectedDiffFile:null,
      inspectorTab:"files",inspectorOpen:true,openInspectorTabs:["files"],threads:[],
    });
  });
  it("ignores older turns and keeps a newly selected tool open",async()=>{
    call.mockResolvedValueOnce({files:[{path:"old"}]}).mockResolvedValueOnce({files:[{path:"new"}]});
    await Promise.all([state().viewCheckpointDiff(cp),state().viewCheckpointDiff({...cp,id:"cp2",turn:2})]);
    expect(state().checkpointDiffView?.turn).toBe(2);
    expect(state().selectedDiffFile).toBe("new");
    call.mockResolvedValueOnce({files:[]});
    const pending=state().viewCheckpointDiff(cp);
    state().clearCheckpointDiff();
    state().setInspectorTab("files");
    await pending;
    expect(state().checkpointDiffView).toBeNull();
    expect(state().inspectorTab).toBe("files");
  });
  it("discards old host errors and restored sessions after a host switch",async()=>{
    call.mockResolvedValueOnce({restoredThread:{id:"old",worktreeId:"w"}})
      .mockRejectedValueOnce(new Error("old host"));
    const reads=[state().rollbackCheckpoint("t","cp","stamp"),state().viewCheckpointDiff(cp)];
    useWorkbenchStore.setState({transport:transport()});
    await Promise.all(reads);
    expect(state().threads).toEqual([]);
    expect(call).toHaveBeenCalledTimes(2);
    expect(toast).not.toHaveBeenCalled();
  });
});
