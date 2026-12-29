import { describe, expect, it } from "vitest";
import type { DagEdge, DagNode } from "@prism-rover/protocol";
import { sessionRows } from "./sessionGraph.logic";

function node(id: string): DagNode {
  return { kind: "thread", id, threadId: id, label: id, createdAt: "" };
}
function edge(from: string, to: string): DagEdge {
  return {
    parentThreadId: from,
    childThreadId: to,
    id: from + "-" + to,
    relation: "fork",
    createdAt: "",
  };
}

describe("session graph", () => {
  it("retains orphans and cyclic components and renders multiple parents just once", () => {
    const rows = sessionRows({
      nodes: [
        ...["root", "a", "b", "c", "cycle1", "cycle2", "orphan"].map(node),
        { ...node("cp"), threadId: "c", kind: "checkpoint", turn: 3 },
      ],
      edges: [
        edge("root", "a"),
        edge("root", "b"),
        edge("a", "c"),
        edge("b", "c"),
        edge("cycle1", "cycle2"),
        edge("cycle2", "cycle1"),
        edge("unknown", "orphan"),
        edge("a", "a"),
        edge("a", "gone"),
      ],
    });
    expect(rows.map((row) => [row.node.id, row.depth])).toEqual([
      ["root", 0],
      ["a", 1],
      ["c", 2],
      ["b", 1],
      ["orphan", 0],
      ["cycle1", 0],
      ["cycle2", 1],
    ]);
    expect(rows[2]).toMatchObject({
      via: { parentThreadId: "a" },
      turns: [{ id: "cp", turn: 3 }],
    });
  });

  it("walks long fork chains iteratively", () => {
    const nodes = Array.from({ length: 12000 }, (_, i) => node(String(i)));
    const rows = sessionRows({
      nodes,
      edges: nodes.slice(1).map((n, i) => edge(String(i), n.id)),
    });
    expect(rows.at(-1)?.depth).toBe(nodes.length - 1);
  });
});
