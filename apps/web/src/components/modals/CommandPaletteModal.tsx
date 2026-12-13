import { useMemo, useState } from "react";
import { GitBranch, MessageSquare, Plus, Search, Server, Terminal } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

export function CommandPaletteModal() {
  const t = useT();
  const open = useWorkbenchStore((s) => s.cmdKOpen);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const nodes = useWorkbenchStore((s) => s.nodes);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const threads = useWorkbenchStore((s) => s.threads);
  const selectNode = useWorkbenchStore((s) => s.selectNode);
  const selectWorktree = useWorkbenchStore((s) => s.selectWorktree);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const createPty = useWorkbenchStore((s) => s.createPty);

  const [query, setQuery] = useState("");

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list: Array<{ id: string; group: string; title: string; subtitle: string; icon: typeof Server; run: () => void }> = [];

    for (const th of threads) {
      list.push({
        id: `th-${th.id}`,
        group: "Thread",
        title: th.title,
        subtitle: `${th.provider} · ${th.model} · ${th.status}`,
        icon: MessageSquare,
        run: () => void selectThread(th.id),
      });
    }
    for (const wt of worktrees) {
      list.push({
        id: `wt-${wt.id}`,
        group: "Worktree",
        title: wt.branch,
        subtitle: wt.path,
        icon: GitBranch,
        run: () => void selectWorktree(wt.id),
      });
    }
    for (const n of nodes) {
      list.push({
        id: `n-${n.id}`,
        group: "Node",
        title: n.name,
        subtitle: `${n.host} · ${n.kind}${n.rttMs !== undefined ? ` · ${n.rttMs}ms` : ""}`,
        icon: Server,
        run: () => selectNode(n.id),
      });
    }
    list.push(
      {
        id: "act-wt",
        group: "Action",
        title: t("sidebar.newWorktree"),
        subtitle: "worktree.create",
        icon: Plus,
        run: () => setModal("newWorktreeOpen", true),
      },
      {
        id: "act-node",
        group: "Action",
        title: t("sidebar.addNode"),
        subtitle: "Tailscale / SSH Config",
        icon: Server,
        run: () => setModal("addNodeOpen", true),
      },
      {
        id: "act-pty",
        group: "Action",
        title: t("pty.newTab"),
        subtitle: "pty.create",
        icon: Terminal,
        run: () => void createPty(),
      },
    );

    if (!q) return list;
    return list.filter(
      (it) => it.title.toLowerCase().includes(q) || it.subtitle.toLowerCase().includes(q) || it.group.toLowerCase().includes(q),
    );
  }, [query, threads, worktrees, nodes, selectThread, selectWorktree, selectNode, setModal, createPty, t]);

  const close = () => {
    setQuery("");
    setModal("cmdKOpen", false);
  };

  return (
    <Modal open={open} onClose={close} title={t("modal.cmdk.title")}>
      <div className="mb-3 flex items-center gap-2 rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5">
        <Search className="h-3.5 w-3.5 text-zinc-500" />
        <input
          type="search"
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && items[0]) {
              close();
              items[0].run();
            }
          }}
          placeholder={t("top.searchPlaceholder")}
          className="w-full bg-transparent text-[12.5px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
        />
      </div>

      <div className="max-h-72 space-y-1 overflow-y-auto">
        {items.length === 0 ? (
          <div className="py-8 text-center text-[12px] text-zinc-500">{t("modal.cmdk.empty")}</div>
        ) : (
          items.map((it) => {
            const Icon = it.icon;
            return (
              <button
                key={it.id}
                type="button"
                onClick={() => {
                  close();
                  it.run();
                }}
                className="flex w-full items-center justify-between gap-2 rounded border border-transparent px-2.5 py-2 text-left hover:border-[#27272A] hover:bg-[#18181B]"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <Icon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                  <div className="min-w-0">
                    <div className="truncate text-[12px] font-medium text-zinc-100">{it.title}</div>
                    <div className="font-mono-num truncate text-[10.5px] text-zinc-500">{it.subtitle}</div>
                  </div>
                </div>
                <span className="font-mono-num shrink-0 rounded border border-[#27272A] bg-[#09090B] px-1.5 py-px text-[10px] text-zinc-400">
                  {it.group}
                </span>
              </button>
            );
          })
        )}
      </div>
    </Modal>
  );
}
