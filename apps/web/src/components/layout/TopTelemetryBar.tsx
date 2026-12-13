import {
  AlertTriangle,
  Columns2,
  Columns3,
  Globe,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Radio,
  Search,
  Server,
  Settings,
  ShieldCheck,
  Square,
} from "lucide-react";
import { PrismLogo } from "@/components/ui/PrismLogo";
import { NodeStatusDot } from "@/components/ui/Badges";
import { useT, useWorkbenchStore, type LayoutMode } from "@/store/useWorkbenchStore";

export function TopTelemetryBar() {
  const t = useT();
  const locale = useWorkbenchStore((s) => s.locale);
  const toggleLocale = useWorkbenchStore((s) => s.toggleLocale);
  const sidebarCollapsed = useWorkbenchStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useWorkbenchStore((s) => s.setSidebarCollapsed);
  const setMobileDrawerOpen = useWorkbenchStore((s) => s.setMobileDrawerOpen);
  const nodes = useWorkbenchStore((s) => s.nodes);
  const activeNodeId = useWorkbenchStore((s) => s.activeNodeId);
  const repos = useWorkbenchStore((s) => s.repos);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const permissions = useWorkbenchStore((s) => s.permissions);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const setMobileTab = useWorkbenchStore((s) => s.setMobileTab);
  const layoutMode = useWorkbenchStore((s) => s.layoutMode);
  const setLayoutMode = useWorkbenchStore((s) => s.setLayoutMode);
  const transportKind = useWorkbenchStore((s) => s.transportKind);
  const switchTransport = useWorkbenchStore((s) => s.switchTransport);
  const connectionState = useWorkbenchStore((s) => s.connectionState);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const openSettings = useWorkbenchStore((s) => s.openSettings);

  const activeNode = nodes.find((n) => n.id === activeNodeId) ?? nodes[0];
  const activeWt = worktrees.find((w) => w.id === activeWorktreeId);
  const activeRepo = repos.find((r) => r.id === activeWt?.repoId) ?? repos[0];
  const pendingPerms = permissions.filter((p) => p.status === "pending");

  const jumpFirstPending = () => {
    const first = pendingPerms[0];
    if (!first) return;
    void selectThread(first.threadId);
    setMobileTab("chat");
  };

  const routeLabel = activeNode
    ? activeNode.linkKind === "lan_direct"
      ? t("route.lan_direct")
      : activeNode.linkKind === "tailscale_direct"
        ? t("route.tailscale_direct")
        : activeNode.linkKind === "zerotier_direct"
          ? t("route.zerotier_direct")
          : activeNode.linkKind === "p2p_ipv6"
            ? t("route.p2p_ipv6")
            : activeNode.linkKind === "ssh_gateway"
              ? t("route.ssh_gateway")
              : activeNode.kind === "tailscale"
                ? t("route.tailscale_direct")
                : activeNode.kind === "ssh"
                  ? t("route.ssh_gateway")
                  : t("route.local")
    : "";

  const layouts: Array<{ id: LayoutMode; icon: typeof Columns3; title: string }> = [
    { id: "split", icon: Columns3, title: t("top.layout.split") },
    { id: "focus", icon: Square, title: t("top.layout.focus") },
    { id: "inspector", icon: Columns2, title: t("top.layout.inspector") },
  ];

  const connDot =
    connectionState.phase === "open"
      ? "bg-[#10B981]"
      : connectionState.phase === "connecting" || connectionState.phase === "reconnecting"
        ? "dot-working"
        : "bg-[#F43F5E]";

  return (
    <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[#27272A] bg-[#111114] px-2.5 select-none">
      {/* Left: Drawer/Sidebar toggle + Logo + Telemetry Pill + Breadcrumb */}
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={() => setMobileDrawerOpen(true)}
          aria-label={t("mobile.openDrawer")}
          className="prism-focus flex h-7 w-7 items-center justify-center rounded border border-transparent text-zinc-400 hover:border-[#27272A] hover:bg-[#18181B] hover:text-zinc-100 md:hidden"
        >
          <Menu className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
          title={t("top.toggleSidebar")}
          aria-label={t("top.toggleSidebar")}
          className="prism-focus hidden h-7 w-7 items-center justify-center rounded border border-transparent text-zinc-400 hover:border-[#27272A] hover:bg-[#18181B] hover:text-zinc-100 md:flex"
        >
          {sidebarCollapsed ? <PanelLeftOpen className="h-3.5 w-3.5" /> : <PanelLeftClose className="h-3.5 w-3.5" />}
        </button>

        <div className="flex items-center gap-1.5 pr-1">
          <PrismLogo size={18} />
          <span className="text-[13px] font-semibold tracking-tight text-zinc-100">PrismRover</span>
        </div>

        {/* Active Node Telemetry Pill (Zero-Relay Link Badge + Diagnostics Trigger) */}
        {activeNode && (
          <button
            type="button"
            onClick={() => setModal("diagnosticsOpen", true)}
            title={`${t("top.routeDiag")} · ${t("top.noRelay")}${activeNode.dtlsFingerprint ? ` · ${activeNode.dtlsFingerprint.slice(0, 26)}…` : ""}`}
            className="prism-focus hidden items-center gap-1.5 rounded border border-[#27272A] bg-[#09090B] px-2 py-1 text-[11px] text-zinc-300 hover:border-[#3F3F46] hover:text-zinc-100 lg:flex"
          >
            <NodeStatusDot status={activeNode.status} />
            <span className="font-mono-num max-w-[155px] truncate text-zinc-100">{activeNode.host}</span>
            <span className="text-zinc-600">·</span>
            <span className="text-sky-300">{routeLabel}</span>
            {activeNode.rttMs !== undefined && (
              <>
                <span className="text-zinc-600">·</span>
                <span className="font-mono-num text-[#10B981]">{activeNode.rttMs}ms</span>
              </>
            )}
            <span className="inline-flex items-center gap-0.5 rounded bg-[#10B981]/12 px-1 py-px text-[9.5px] font-medium text-[#10B981]">
              <ShieldCheck className="h-2.5 w-2.5" />
              <span className="hidden xl:inline">{t("top.noRelay")}</span>
            </span>
          </button>
        )}

        {/* Repo / Worktree Breadcrumb -> Cmd+K */}
        <button
          type="button"
          onClick={() => setModal("cmdKOpen", true)}
          className="prism-focus flex min-w-0 items-center gap-1.5 rounded border border-[#27272A] bg-[#18181B]/70 px-2 py-1 text-[11.5px] text-zinc-300 hover:border-[#3F3F46] hover:text-zinc-100"
        >
          <Search className="h-3 w-3 shrink-0 text-zinc-500" />
          <span className="font-mono-num truncate">
            {activeRepo ? activeRepo.name : "prover"}
            {activeWt ? ` / ${activeWt.branch}` : ""}
          </span>
          <kbd className="font-mono-num ml-1 hidden rounded border border-[#27272A] bg-[#09090B] px-1 py-px text-[10px] text-zinc-500 sm:inline">
            ⌘K
          </kbd>
        </button>
      </div>

      {/* Right: Pending badge + Layout switcher + Transport toggle + Locale + Node Manager */}
      <div className="flex shrink-0 items-center gap-1.5">
        {pendingPerms.length > 0 && (
          <button
            type="button"
            onClick={jumpFirstPending}
            className="prism-focus flex items-center gap-1.5 rounded border border-[#F59E0B]/40 bg-[#F59E0B]/12 px-2 py-1 text-[11px] font-medium text-[#F59E0B] hover:bg-[#F59E0B]/20"
          >
            <AlertTriangle className="h-3 w-3 shrink-0" />
            <span className="font-mono-num">{pendingPerms.length}</span>
            <span className="hidden sm:inline">{t("top.pendingApprovals")}</span>
          </button>
        )}

        {/* Layout split switcher (desktop only) */}
        <div className="hidden items-center rounded border border-[#27272A] bg-[#09090B] p-0.5 md:flex">
          {layouts.map((item) => {
            const Icon = item.icon;
            const active = layoutMode === item.id;
            return (
              <button
                key={item.id}
                type="button"
                title={item.title}
                onClick={() => setLayoutMode(item.id)}
                className={`flex h-6 w-6 items-center justify-center rounded-sm transition-colors ${
                  active ? "bg-[#18181B] text-zinc-100" : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
              </button>
            );
          })}
        </div>

        {/* Mock / Live Transport Toggle */}
        <div
          className="flex items-center rounded border border-[#27272A] bg-[#09090B] p-0.5 text-[11px]"
          title={t("top.switchTransport")}
        >
          <button
            type="button"
            onClick={() => {
              if (transportKind !== "mock") void switchTransport("mock");
            }}
            className={`rounded-sm px-1.5 py-0.5 font-medium transition-colors ${
              transportKind === "mock" ? "bg-[#18181B] text-zinc-100" : "text-zinc-500 hover:text-zinc-300"
            }`}
          >
            Mock
          </button>
          <button
            type="button"
            onClick={() => {
              if (transportKind !== "live") void switchTransport("live");
            }}
            className={`flex items-center gap-1 rounded-sm px-1.5 py-0.5 font-medium transition-colors ${
              transportKind === "live" ? "bg-[#18181B] text-zinc-100" : "text-zinc-500 hover:text-zinc-300"
            }`}
          >
            {transportKind === "live" && <span className={`inline-block h-1.5 w-1.5 rounded-full ${connDot}`} />}
            <Radio className="hidden h-3 w-3 sm:inline" />
            <span>Live</span>
          </button>
        </div>

        {/* 中 / EN i18n toggle */}
        <button
          type="button"
          onClick={toggleLocale}
          className="prism-focus flex h-7 items-center gap-1 rounded border border-[#27272A] bg-[#09090B] px-2 text-[11px] font-medium text-zinc-300 hover:border-[#3F3F46] hover:text-zinc-100"
          title="中 / EN"
        >
          <Globe className="hidden h-3 w-3 text-zinc-500 sm:inline" />
          <span className="font-mono-num">{locale === "zh" ? "中 / EN" : "EN / 中"}</span>
        </button>

        {/* Embedded Settings & Coord Admin Drawer button */}
        <button
          type="button"
          onClick={() => openSettings("coord")}
          title={t("top.settings")}
          aria-label={t("top.settings")}
          className="prism-focus flex h-7 items-center gap-1 rounded border border-[#27272A] bg-[#09090B] px-2 text-[11px] text-zinc-300 hover:border-[#3F3F46] hover:text-zinc-100"
        >
          <Settings className="h-3.5 w-3.5 text-zinc-400" />
          <span className="hidden xl:inline">{t("top.settings")}</span>
        </button>

        {/* Node Manager button */}
        <button
          type="button"
          onClick={() => setModal("nodeManagerOpen", true)}
          title={t("top.nodes")}
          aria-label={t("top.nodes")}
          className="prism-focus hidden h-7 items-center gap-1 rounded border border-[#27272A] bg-[#09090B] px-2 text-[11px] text-zinc-300 hover:border-[#3F3F46] hover:text-zinc-100 sm:flex"
        >
          <Server className="h-3.5 w-3.5 text-zinc-400" />
          <span className="hidden xl:inline">{t("top.nodes")}</span>
        </button>
      </div>
    </header>
  );
}
