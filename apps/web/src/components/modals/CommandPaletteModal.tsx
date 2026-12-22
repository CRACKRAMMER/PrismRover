import {host,runCommand} from "@/platform/runtime";
import {features,hasGit} from "@/platform/workspaces";
import { useMemo, useState } from "react";
import { CommandPalette } from "@crackrammer/prism-design-react";
import { Loader2, RefreshCw, Search } from "lucide-react";
import type { VaultSearchHit } from "@prism-rover/protocol";
import { Action, Field } from "@/components/ui/Controls";
import { Modal } from "@/components/ui/Modal";
import { WorktreeCleanupModal } from "./WorktreeCleanupModal";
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
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const showToast = useWorkbenchStore((s) => s.showToast);
  const [vaultOpen, setVaultOpen] = useState(false);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [vaultQuery, setVaultQuery] = useState("");
  const [vaultHits, setVaultHits] = useState<VaultSearchHit[]>([]);
  const [vaultBusy, setVaultBusy] = useState(false);

  const runVaultSearch = async (q: string) => {
    setVaultQuery(q);
    if (!q.trim()) {
      setVaultHits([]);
      return;
    }
    setVaultBusy(true);
    try {
      const res = await useWorkbenchStore
        .getState()
        .transport.call("vault.search", { query: q.trim(), limit: 25 });
      setVaultHits(res.hits ?? []);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setVaultBusy(false);
    }
  };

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
        id: "act-vault-search",
        group: "AI Vault",
        title: zh ? "跨 Agent 历史全文检索 (FTS5)" : "AI Vault Full-Text Search (FTS5)",
        subtitle: "vault.search · Threads / Memories / Codex / Claude",
        run: () => setVaultOpen(true),
      },
      {
        id: "act-wt-cleanup",
        group: "Action",
        title: zh ? "Worktree 磁盘空间分析与安全清理" : "Worktree Disk Space & Safe Cleanup",
        subtitle: "worktree.spaceAnalysis",
        run: () => setCleanupOpen(true),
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
    <>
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
      <Modal
        open={vaultOpen}
        onClose={() => setVaultOpen(false)}
        title={zh ? "AI Vault 跨 Agent 历史全文索引 (FTS5)" : "AI Vault Cross-Agent FTS5 Search"}
        subtitle={
          zh
            ? "毫秒级检索全部 PrismRover 线程、记忆与历史 Claude Code / Codex 会话"
            : "Instant SQLite FTS5 search across threads, memories, and external Claude/Codex logs"
        }
      >
        <div className="space-y-3 text-xs">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search size={13} className="pointer-events-none absolute top-2.5 left-2.5 text-[var(--text-muted)]" />
              <Field
                autoFocus
                value={vaultQuery}
                onChange={(e) => void runVaultSearch(e.target.value)}
                placeholder={zh ? "输入关键词，如 DTLS 指纹 / UnifiedPush / 报错信息…" : "Search threads, memories, external sessions…"}
                className="prism-focus w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] py-2 pr-3 pl-8 text-xs"
              />
            </div>
            <Action
              type="button"
              disabled={vaultBusy}
              onClick={async () => {
                setVaultBusy(true);
                try {
                  const res = await useWorkbenchStore
                    .getState()
                    .transport.call("vault.reindex", { deadlineMs: 5000, force: true });
                  showToast(
                    zh
                      ? `索引完成：更新 ${res.indexed} 条，共 ${res.stats.totalDocs} 条文档`
                      : `Indexed ${res.indexed} docs (${res.stats.totalDocs} total)`,
                    "success",
                  );
                  if (vaultQuery.trim()) await runVaultSearch(vaultQuery);
                } catch (err) {
                  showToast(err instanceof Error ? err.message : String(err), "error");
                } finally {
                  setVaultBusy(false);
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[11px]"
            >
              {vaultBusy ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
              <span>{zh ? "重建索引" : "Reindex"}</span>
            </Action>
          </div>
          <div className="max-h-[50vh] space-y-1.5 overflow-y-auto">
            {vaultHits.map((hit) => (
              <button
                key={hit.docId}
                type="button"
                onClick={() => {
                  if (hit.threadId) {
                    void selectThread(hit.threadId);
                    setVaultOpen(false);
                  } else {
                    void navigator.clipboard?.writeText(`${hit.title}\n${hit.snippet}`);
                    showToast(zh ? "已复制外部会话命中片段" : "Copied external hit snippet", "info");
                  }
                }}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-left hover:border-[var(--accent-sky)]/50"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-[var(--text-primary)]">{hit.title}</span>
                  <span className="font-mono-num rounded bg-[var(--bg-surface)] px-1.5 py-px text-[10px] text-[var(--text-muted)]">
                    {hit.sourceKind}
                  </span>
                </div>
                <p className="mt-1 line-clamp-2 font-mono-num text-[11px] text-[var(--text-secondary)]">
                  {hit.snippet}
                </p>
              </button>
            ))}
            {vaultQuery.trim() && !vaultBusy && vaultHits.length === 0 && (
              <p className="py-6 text-center text-[var(--text-muted)]">
                {zh ? "未找到匹配文档，可尝试点击右上角重建索引。" : "No matching documents found."}
              </p>
            )}
          </div>
        </div>
      </Modal>
      <WorktreeCleanupModal open={cleanupOpen} onClose={() => setCleanupOpen(false)} />
    </>
  );
}
