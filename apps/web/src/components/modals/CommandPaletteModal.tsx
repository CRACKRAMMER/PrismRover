import {host,runCommand} from "@/platform/runtime";
import {features,hasGit} from "@/platform/workspaces";
import { useMemo } from "react";
import { CommandPalette } from "@crackrammer/prism-design-react";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

export function CommandPaletteModal() {
  const t = useT();
  const open = useWorkbenchStore((s) => s.cmdKOpen);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const nodes = useWorkbenchStore((s) => s.nodes);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const threads = useWorkbenchStore((s) => s.threads);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const workbenchPrefix = useWorkbenchStore((s) => s.workbenchPrefix);
  const selectNode = useWorkbenchStore((s) => s.selectNode);
  const selectWorktree = useWorkbenchStore((s) => s.selectWorktree);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const createPty = useWorkbenchStore((s) => s.createPty);


  const readOnly = useWorkbenchStore((s) => s.access === "view");

  const items = useMemo(() => {
    const list: Array<{ id: string; group: string; title: string; subtitle: string; run: () => void }> = [];

    for (const th of threads) {
      list.push({
        id: `th-${th.id}`,
        group: "Thread",
        title: th.title,
        subtitle: `${th.provider} · ${th.model} · ${th.status}`,
        run: () => void selectThread(th.id),
      });
    }
    for (const wt of worktrees) {
      list.push({
        id: `wt-${wt.id}`,
        group: "Worktree",
        title: wt.branch || wt.name,
        subtitle: wt.path,
        run: () => void selectWorktree(wt.id),
      });
    }
    for (const n of nodes) {
      list.push({
        id: `n-${n.id}`,
        group: "Node",
        title: n.name,
        subtitle: `${n.host} · ${n.kind}${n.rttMs !== undefined ? ` · ${n.rttMs}ms` : ""}`,
        run: () => selectNode(n.id),
      });
    }
    if (activeThreadId) {
      list.push({
        id: "act-grill-me",
        group: "Command",
        title: `${workbenchPrefix}grill-me`,
        subtitle: t("dock.grillMe"),
        run: () => useWorkbenchStore.setState({grillDraft:{threadId:activeThreadId}}),
      });
    }
    list.push(
      {
        id: "act-wt",
        group: "Action",
        title: t("sidebar.newWorktree"),
        subtitle: "worktree.create",
        run: () => setModal("newWorktreeOpen", true),
      },
      {
        id: "act-node",
        group: "Action",
        title: t("sidebar.addNode"),
        subtitle: "Tailscale / SSH Config",
        run: () => setModal("addNodeOpen", true),
      },
      {
        id: "act-pty",
        group: "Action",
        title: t("pty.newTab"),
        subtitle: "pty.create",
        run: () => void createPty(),
      },
      {
        id: "act-settings",
        group: "Action",
        title: t("sidebar.settings"),
        subtitle: t("settings.tab.general"),
        run: () => openSettings("general"),
      },
    );

    for(const c of host.catalog())list.push({id:c.id,title:c.title,group:"Extension",subtitle:c.shortcut??c.id,run:()=>void runCommand(c.id)})
    return list.filter(i=>i.id==="act-pty"?features.terminal:i.id==="act-node"?features.remoteAccess:i.id==="act-wt"?features.worktree&&worktrees.some(hasGit):true);
  }, [
    threads,
    worktrees,
    nodes,
    activeThreadId,
    workbenchPrefix,
    selectThread,
    selectWorktree,
    selectNode,
    setModal,
    openSettings,
    createPty,
    t,
  ]);

  return (
    <CommandPalette
      open={open}
      title={t("modal.cmdk.title")}
      placeholder={t("top.searchPlaceholder")}
      onOpenChange={(value) => setModal("cmdKOpen", value)}
      items={items.map((item) => ({
        value: item.id,
        label: item.title + " · " + item.subtitle,
        keywords: [item.group, item.subtitle],
        shortcut: item.group,
        disabled: readOnly && ["act-grill-me", "act-wt", "act-pty"].includes(item.id),
      }))}
      onSelect={(value) => items.find((item) => item.id === value)?.run()}
    />
  );
}
