import { it, expect } from "vitest";
import type { RoverTransport } from "@/transport";
import { workspaceNavigation } from "./workspaceNavigation";

it("pins selections and board replies to a live host and the submitted draft", () => {
  const host = {} as RoverTransport;
  const nav = workspaceNavigation(host);
  const { edit, claim, settle, selectSwarm } = nav.getState();
  const draft = (id: string) => nav.getState().boards.get(id)?.draft?.text;
  selectSwarm("A");
  const first = nav.getState().focus;
  edit("A", { text: "first", kind: "task" });
  const send = claim("A")!;
  expect(send.kind).toBe("task");
  expect(claim("A")).toBeUndefined();
  edit("A", { text: "second" });
  selectSwarm("B");
  expect(claim("A")).toBeUndefined();
  edit("A", { text: "stale" });
  edit("B", { text: "separate" });
  settle("A", send, true);
  expect(draft("B")).toBe("separate");
  selectSwarm("A");
  expect(nav.getState().focus).not.toBe(first);
  expect(draft("A")).toBe("second");
  const next = claim("A")!;
  settle("A", send, true);
  expect(claim("A")).toBeUndefined();
  settle("A", next, false);
  expect(draft("A")).toBe("second");
  settle("A", claim("A")!, true);
  expect(draft("A")).toBeUndefined();
  expect(workspaceNavigation(host)).toBe(nav);
  expect(workspaceNavigation({} as RoverTransport).getState().boards.size).toBe(
    0,
  );
});
