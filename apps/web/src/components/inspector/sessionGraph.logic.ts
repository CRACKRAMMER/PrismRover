import type { DagTree, DagNode, DagEdge } from "@prism-rover/protocol";

export interface SessionRow {
  node: DagNode;
  depth: number;
  via?: DagEdge;
  turns: DagNode[];
}

/** Read legacy graphs too. Show every session once, including orphans or
 * cycles, and avoid growing the JS call stack with long fork histories. */
export function sessionRows(graph?: DagTree | null): SessionRow[] {
  if (!graph) return [];
  const byId = new Map<string, DagNode>();
  const turns = new Map<string, DagNode[]>();
  for (const node of graph.nodes) {
    if (node.kind === "thread") byId.set(node.threadId, node);
    else if (node.kind === "checkpoint") {
      const rows = turns.get(node.threadId) ?? [];
      rows.push(node);
      turns.set(node.threadId, rows);
    }
  }
  const children = new Map<string, DagEdge[]>();
  const hasParent = new Set<string>();
  for (const edge of graph.edges) {
    const { childThreadId: child, parentThreadId: parent } = edge;
    if (
      edge.relation === "checkpoint" ||
      parent === child ||
      !byId.has(child) ||
      !byId.has(parent)
    )
      continue;
    const edges = children.get(parent) ?? [];
    edges.push(edge);
    children.set(parent, edges);
    hasParent.add(child);
  }
  const result: SessionRow[] = [];
  const visible = new Set<string>();
  const visit = (id: string) => {
    if (visible.has(id)) return;
    const stack: { id: string; depth: number; via?: DagEdge }[] = [
      { id, depth: 0 },
    ];
    while (stack.length) {
      const item = stack.pop()!;
      const node = byId.get(item.id);
      if (!node || visible.has(item.id)) continue;
      visible.add(item.id);
      result.push({
        node,
        depth: item.depth,
        via: item.via,
        turns: turns.get(item.id) ?? [],
      });
      const edges = children.get(item.id) ?? [];
      for (let i = edges.length - 1; i >= 0; i--) {
        const via = edges[i]!;
        stack.push({ id: via.childThreadId, depth: item.depth + 1, via });
      }
    }
  };
  for (const id of byId.keys()) if (!hasParent.has(id)) visit(id);
  for (const id of byId.keys()) visit(id);
  return result;
}
