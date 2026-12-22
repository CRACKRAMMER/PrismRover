import { create } from "zustand";
import type {
  AgentProvider,
  AutomationTrigger,
  BotConfig,
  ContextCompactionRecord,
  ContextHubSnapshot,
  DagTree,
  DesignPickResult,
  DiscoveredPort,
  ExternalIssue,
  GlobalMemoryEntry,
  NeedsYouItem,
  OrchestratorTask,
  PolicyRules,
  RacingSession,
  RepoMemoryEntry,
  RoverOverview,
  Thread,
  UsageSummary,
  VerificationReport,
} from "@prism-rover/protocol";
import { useWorkbenchStore } from "./useWorkbenchStore";

const sending = new Set<string>();
export interface OfflineQueueItem {
  // Absent on legacy entries. Never infer their owner from the current tab.
  nodeId?: string;
  worktreeId?: string;
  mode?: "plan" | "execute";
  id: string;
  threadId: string;
  kind: "prompt" | "inline_comment";
  text: string;
  createdAt: string;
}

const OFFLINE_QUEUE_KEY = "prismrover.offlineQueue.v1";

function loadOfflineQueue(): OfflineQueueItem[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(OFFLINE_QUEUE_KEY);
    return raw ? (JSON.parse(raw) as OfflineQueueItem[]) : [];
  } catch {
    return [];
  }
}

function saveOfflineQueue(items: OfflineQueueItem[]) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(items));
  } catch {
    // ignore storage quota
  }
}

interface V2State {
  needsYou: NeedsYouItem[];
  orchestratorTasks: OrchestratorTask[];
  usageSummary: UsageSummary | null;
  policyRules: PolicyRules | null;
  verificationReports: Record<string, VerificationReport>;
  racingSessions: RacingSession[];
  activeRacingId: string | null;
  dagTree: DagTree | null;
  repoMemories: RepoMemoryEntry[];
  automationTriggers: AutomationTrigger[];
  bots: BotConfig[];
  roverOverview: RoverOverview | null;
  contextHub: ContextHubSnapshot | null;
  externalIssues: ExternalIssue[];
  discoveredPorts: DiscoveredPort[];
  lastDesignPick: DesignPickResult | null;
  beforeSnapshotBase64: string | null;
  afterSnapshotBase64: string | null;
  diffIgnoreWhitespace: boolean;
  offlineQueue: OfflineQueueItem[];
  loading: Record<string, boolean>;

  // Event-driven updates from transport push notifications
  applyNeedsYou: (items: NeedsYouItem[]) => void;
  applyVerificationReport: (report: VerificationReport) => void;
  applyRacingSession: (session: RacingSession) => void;
  applyDiscoveredPorts: (ports: DiscoveredPort[]) => void;

  // RPC actions
  refreshNeedsYou: () => Promise<void>;
  refreshOrchestratorTasks: (roleId?: string) => Promise<void>;
  upsertOrchestratorTask: (task: OrchestratorTask) => Promise<void>;
  compactThread: (threadId: string, reason?: string) => Promise<ContextCompactionRecord | null>;
  refreshUsageSummary: (repoId?: string) => Promise<void>;
  saveBudgetAndProfiles: (opts: {
    dailyBudgetUsd: number;
    compactionProfileId?: string;
    judgeProfileId?: string;
  }) => Promise<void>;
  refreshPolicyRules: () => Promise<void>;
  savePolicyRules: (rules: PolicyRules) => Promise<void>;
  runVerification: (worktreeId: string, threadId?: string) => Promise<VerificationReport | null>;
  refreshRacingSessions: () => Promise<void>;
  startRacing: (opts: {
    repoId: string;
    baseBranch: string;
    prompt: string;
    candidates: Array<{ provider: string; model?: string; profileId?: string }>;
  }) => Promise<RacingSession | null>;
  judgeRacing: (sessionId: string) => Promise<RacingSession | null>;
  adoptRacing: (sessionId: string, winnerThreadId: string, cleanupLosers?: boolean) => Promise<void>;
  setActiveRacingId: (id: string | null) => void;
  refreshDagTree: (repoId?: string) => Promise<void>;
  refreshRepoMemories: (repoId: string) => Promise<void>;
  upsertRepoMemory: (memory: RepoMemoryEntry) => Promise<void>;
  deleteRepoMemory: (repoId: string, id: string) => Promise<void>;
  refreshAutomationTriggers: (repoId?: string) => Promise<void>;
  upsertAutomationTrigger: (trigger: AutomationTrigger) => Promise<void>;
  deleteAutomationTrigger: (id: string) => Promise<void>;
  fetchExternalIssues: (provider: "github" | "gitlab" | "linear", repoId?: string) => Promise<void>;
  createPullRequest: (opts: {
    provider: "github" | "gitlab";
    worktreeId: string;
    title: string;
    body: string;
    base?: string;
    draft?: boolean;
  }) => Promise<string | null>;
  pullPrCommentsToAgent: (worktreeId: string, prNumber: string, threadId: string) => Promise<void>;
  discoverPorts: () => Promise<void>;
  wakeHost: (mac: string, broadcastAddr?: string, hostToProbe?: string, port?: number) => Promise<boolean>;
  setDiffIgnoreWhitespace: (ignore: boolean) => void;
  stageHunk: (worktreeId: string, patch: string) => Promise<void>;
  unstageHunk: (worktreeId: string, patch: string) => Promise<void>;
  discardHunk: (worktreeId: string, patch: string) => Promise<void>;
  exportAuditBundle: (threadId: string, worktreeId?: string) => Promise<{ markdown: string; fileName: string } | null>;
  setLastDesignPick: (pick: DesignPickResult | null) => void;
  setBeforeSnapshot: (img: string | null) => void;
  setAfterSnapshot: (img: string | null) => void;
  enqueueOffline: (item: Omit<OfflineQueueItem, "id" | "createdAt">) => string;
  removeOfflineItem: (id: string) => void;
  flushOfflineQueue: (onlyId?: string) => Promise<number>;

  // First-Class Bots & Rover Chief-of-Staff Unified Context Hub
  refreshBots: () => Promise<void>;
  upsertBot: (params: Partial<BotConfig> & { name: string }) => Promise<BotConfig | null>;
  deleteBot: (id: string) => Promise<void>;
  runBot: (id: string, prompt?: string) => Promise<Thread | null>;
  refreshRoverOverview: () => Promise<void>;
  refreshContextHub: () => Promise<void>;
  upsertGlobalMemory: (
    params: Partial<GlobalMemoryEntry> & { title: string; content: string },
  ) => Promise<GlobalMemoryEntry | null>;
  deleteGlobalMemory: (id: string) => Promise<void>;
  ensureRoverThread: (opts?: {
    provider?: AgentProvider;
    model?: string;
    profileId?: string;
  }) => Promise<Thread | null>;
}

const wb = () => useWorkbenchStore.getState();

export const useV2Store = create<V2State>((set, get) => ({
  needsYou: [],
  orchestratorTasks: [],
  usageSummary: null,
  policyRules: null,
  verificationReports: {},
  racingSessions: [],
  activeRacingId: null,
  dagTree: null,
  repoMemories: [],
  automationTriggers: [],
  bots: [],
  roverOverview: null,
  contextHub: null,
  externalIssues: [],
  discoveredPorts: [],
  lastDesignPick: null,
  beforeSnapshotBase64: null,
  afterSnapshotBase64: null,
  diffIgnoreWhitespace: false,
  offlineQueue: loadOfflineQueue(),
  loading: {},

  applyNeedsYou: (items) => set({ needsYou: items }),
  applyVerificationReport: (report) =>
    set((s) => ({
      verificationReports: {
        ...s.verificationReports,
        [report.threadId || report.worktreeId]: report,
      },
    })),
  applyRacingSession: (session) =>
    set((s) => ({
      racingSessions: [
        session,
        ...s.racingSessions.filter((r) => r.id !== session.id),
      ],
    })),
  applyDiscoveredPorts: (ports) => set({ discoveredPorts: ports }),

  refreshNeedsYou: async () => {
    try {
      const res = await wb().transport.call("needsYou.list", undefined);
      set({ needsYou: res.items ?? [] });
    } catch {
      // Older daemon or disconnected
    }
  },

  refreshOrchestratorTasks: async (roleId) => {
    try {
      const res = await wb().transport.call(
        "orchestrator.listTasks",
        roleId ? { roleId } : undefined,
      );
      set({ orchestratorTasks: res.tasks ?? [] });
    } catch {
      // ignore if disconnected
    }
  },

  upsertOrchestratorTask: async (task) => {
    try {
      const res = await wb().transport.call("orchestrator.upsertTask", { task });
      set((s) => ({
        orchestratorTasks: [
          res.task,
          ...s.orchestratorTasks.filter((t) => t.id !== res.task.id),
        ],
      }));
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  compactThread: async (threadId, reason = "manual") => {
    set((s) => ({ loading: { ...s.loading, compact: true } }));
    try {
      const { record } = await wb().transport.call("context.compact", {
        threadId,
        reason,
      });
      await wb().loadThread(threadId);
      const zh = wb().locale === "zh";
      wb().showToast(
        zh
          ? `上下文已压缩 (${record.beforeTokens} → ${record.afterTokens} tokens)`
          : `Context compacted (${record.beforeTokens} → ${record.afterTokens} tokens)`,
        "success",
      );
      return record;
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
      return null;
    } finally {
      set((s) => ({ loading: { ...s.loading, compact: false } }));
    }
  },

  refreshUsageSummary: async (repoId) => {
    try {
      const summary = await wb().transport.call(
        "usage.summary",
        repoId ? { repoId } : undefined,
      );
      set({ usageSummary: summary });
    } catch {
      // ignore
    }
  },

  saveBudgetAndProfiles: async (opts) => {
    try {
      await wb().transport.call("usage.setBudget", opts);
      await get().refreshUsageSummary();
      await get().refreshPolicyRules();
      wb().showToast(
        wb().locale === "zh" ? "预算与压缩配置已保存" : "Budget & profile settings saved",
        "success",
      );
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  refreshPolicyRules: async () => {
    try {
      const { rules } = await wb().transport.call("policy.getRules", undefined);
      set({ policyRules: rules });
    } catch {
      // ignore
    }
  },

  savePolicyRules: async (rules) => {
    try {
      const res = await wb().transport.call("policy.setRules", { rules });
      set({ policyRules: res.rules });
      wb().showToast(
        wb().locale === "zh" ? "安全护栏规则已保存" : "Policy rules saved",
        "success",
      );
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  runVerification: async (worktreeId, threadId) => {
    set((s) => ({ loading: { ...s.loading, verification: true } }));
    try {
      const { report } = await wb().transport.call("verification.run", {
        worktreeId,
        threadId,
      });
      get().applyVerificationReport(report);
      const zh = wb().locale === "zh";
      wb().showToast(
        report.passed
          ? zh
            ? `验证门禁全部通过 (${report.checks.length} 项)`
            : `All ${report.checks.length} verification gates passed`
          : zh
            ? "部分验证门禁未通过"
            : "Verification gates reported failures",
        report.passed ? "success" : "error",
      );
      return report;
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
      return null;
    } finally {
      set((s) => ({ loading: { ...s.loading, verification: false } }));
    }
  },

  refreshRacingSessions: async () => {
    try {
      const res = await wb().transport.call("racing.get", undefined);
      set({ racingSessions: res.sessions ?? [] });
    } catch {
      // ignore
    }
  },

  startRacing: async (opts) => {
    set((s) => ({ loading: { ...s.loading, racing: true } }));
    try {
      const { session } = await wb().transport.call("racing.start", opts);
      get().applyRacingSession(session);
      set({ activeRacingId: session.id });
      await wb().refreshAll();
      wb().showToast(
        wb().locale === "zh"
          ? `已启动 ${session.candidates.length} 路并行竞速`
          : `Started ${session.candidates.length}-way parallel race`,
        "success",
      );
      return session;
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
      return null;
    } finally {
      set((s) => ({ loading: { ...s.loading, racing: false } }));
    }
  },

  judgeRacing: async (sessionId) => {
    set((s) => ({ loading: { ...s.loading, judge: true } }));
    try {
      const { session } = await wb().transport.call("racing.judge", { sessionId });
      get().applyRacingSession(session);
      return session;
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
      return null;
    } finally {
      set((s) => ({ loading: { ...s.loading, judge: false } }));
    }
  },

  adoptRacing: async (sessionId, winnerThreadId, cleanupLosers = true) => {
    try {
      const { session } = await wb().transport.call("racing.adopt", {
        sessionId,
        winnerThreadId,
        cleanupLosers,
      });
      get().applyRacingSession(session);
      await wb().refreshAll();
      await wb().selectThread(winnerThreadId);
      wb().showToast(
        wb().locale === "zh" ? "已采纳胜出方案并清理其余工作树" : "Adopted winner & cleaned up other worktrees",
        "success",
      );
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  setActiveRacingId: (id) => set({ activeRacingId: id }),

  refreshDagTree: async (repoId) => {
    try {
      const dagTree = await wb().transport.call(
        "dag.tree",
        repoId ? { repoId } : undefined,
      );
      set({ dagTree });
    } catch {
      // ignore
    }
  },

  refreshRepoMemories: async (repoId) => {
    if (!repoId) return;
    try {
      const { memories } = await wb().transport.call("memory.list", { repoId });
      set({ repoMemories: memories ?? [] });
    } catch {
      // ignore
    }
  },

  upsertRepoMemory: async (memory) => {
    try {
      const res = await wb().transport.call("memory.upsert", { memory });
      set((s) => ({
        repoMemories: [
          res.memory,
          ...s.repoMemories.filter((m) => m.id !== res.memory.id),
        ],
      }));
      wb().showToast(
        wb().locale === "zh" ? "仓库记忆已写入 .prover/memory/" : "Repo memory saved to .prover/memory/",
        "success",
      );
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  deleteRepoMemory: async (repoId, id) => {
    try {
      await wb().transport.call("memory.delete", { repoId, id });
      set((s) => ({ repoMemories: s.repoMemories.filter((m) => m.id !== id) }));
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  refreshAutomationTriggers: async (repoId) => {
    try {
      const { triggers } = await wb().transport.call(
        "automation.listTriggers",
        repoId ? { repoId } : undefined,
      );
      set({ automationTriggers: triggers ?? [] });
    } catch {
      // ignore
    }
  },

  upsertAutomationTrigger: async (trigger) => {
    try {
      const res = await wb().transport.call("automation.upsertTrigger", { trigger });
      set((s) => ({
        automationTriggers: [
          res.trigger,
          ...s.automationTriggers.filter((t) => t.id !== res.trigger.id),
        ],
      }));
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  deleteAutomationTrigger: async (id) => {
    try {
      await wb().transport.call("automation.deleteTrigger", { id });
      set((s) => ({
        automationTriggers: s.automationTriggers.filter((t) => t.id !== id),
      }));
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  fetchExternalIssues: async (provider, repoId) => {
    set((s) => ({ loading: { ...s.loading, issues: true } }));
    try {
      const { issues } = await wb().transport.call("connectors.listIssues", {
        provider,
        repoId,
        limit: 25,
      });
      set({ externalIssues: issues ?? [] });
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      set((s) => ({ loading: { ...s.loading, issues: false } }));
    }
  },

  createPullRequest: async (opts) => {
    try {
      const { url } = await wb().transport.call("connectors.createPr", opts);
      wb().showToast(`PR created: ${url}`, "success");
      return url;
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
      return null;
    }
  },

  pullPrCommentsToAgent: async (worktreeId, prNumber, threadId) => {
    try {
      const { comments } = await wb().transport.call("connectors.pullPrComments", {
        worktreeId,
        prNumber,
      });
      if (!comments.length) {
        wb().showToast(
          wb().locale === "zh" ? "该 PR 暂无评审评论" : "No review comments on this PR",
          "info",
        );
        return;
      }
      const prompt = [
        `Please address these review comments from PR #${prNumber}:`,
        ...comments.map(
          (c) =>
            `- **${c.author}**${c.path ? ` (\`${c.path}${c.line ? `:${c.line}` : ""}\`)` : ""}: ${c.body}`,
        ),
      ].join("\n");
      await wb().selectThread(threadId);
      await wb().sendPrompt(prompt, "execute");
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  discoverPorts: async () => {
    try {
      const { ports } = await wb().transport.call("port.discover", undefined);
      set({ discoveredPorts: ports ?? [] });
    } catch {
      // ignore
    }
  },

  wakeHost: async (mac, broadcastAddr, hostToProbe, port) => {
    try {
      const res = await wb().transport.call("wol.wake", {
        mac,
        broadcastAddr,
        hostToProbe,
        port,
      });
      wb().showToast(
        res.reachable
          ? wb().locale === "zh"
            ? "唤醒包已发送，宿主机已上线"
            : "Magic packet sent — host is reachable"
          : wb().locale === "zh"
            ? "WOL 唤醒魔术包已广播"
            : "Wake-on-LAN magic packet broadcast",
        "success",
      );
      return res.sent;
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
      return false;
    }
  },

  setDiffIgnoreWhitespace: (ignore) => {
    set({ diffIgnoreWhitespace: ignore });
    const wt = wb().activeWorktreeId;
    if (wt) {
      const scope = wb().diffScope;
      void wb()
        .transport.call("git.diff", {
          worktreeId: wt,
          staged: scope === "staged",
          baseRef: scope === "base" ? "HEAD" : undefined,
          ignoreWhitespace: ignore,
        })
        .then((diff) => {
          useWorkbenchStore.setState((s) => ({
            gitDiff: { ...s.gitDiff, [wt]: diff },
          }));
        })
        .catch(() => {});
    }
  },

  stageHunk: async (worktreeId, patch) => {
    try {
      await wb().transport.call("git.stage", { worktreeId, patch });
      await wb().refreshWorktreeGit(worktreeId);
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  unstageHunk: async (worktreeId, patch) => {
    try {
      await wb().transport.call("git.unstage", { worktreeId, patch });
      await wb().refreshWorktreeGit(worktreeId);
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  discardHunk: async (worktreeId, patch) => {
    try {
      await wb().transport.call("git.discard", { worktreeId, patch });
      await wb().refreshWorktreeGit(worktreeId);
      wb().showToast(
        wb().locale === "zh" ? "已丢弃选中代码块" : "Discarded selected hunk",
        "info",
      );
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  exportAuditBundle: async (threadId, worktreeId) => {
    try {
      const res = await wb().transport.call("review.exportAuditBundle", {
        threadId,
        worktreeId,
      });
      return res;
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
      return null;
    }
  },

  setLastDesignPick: (pick) => set({ lastDesignPick: pick }),
  setBeforeSnapshot: (img) => set({ beforeSnapshotBase64: img }),
  setAfterSnapshot: (img) => set({ afterSnapshotBase64: img }),

  enqueueOffline: (item) => {
    const entry: OfflineQueueItem = {
      ...item,
      id: "oq_" + Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8,"0")).join(""),
      createdAt: new Date().toISOString(),
    };
    const next = [...get().offlineQueue, entry];
    saveOfflineQueue(next);
    set({ offlineQueue: next });
    return entry.id;
  },

  removeOfflineItem: (id) => {
    const next = get().offlineQueue.filter((i) => i.id !== id);
    saveOfflineQueue(next);
    set({ offlineQueue: next });
  },

  flushOfflineQueue: async (onlyId) => {
    let sent = 0;
    for (const item of get().offlineQueue) {
      const state = wb();
      if ((onlyId && item.id !== onlyId) || sending.has(item.id) ||
          !get().offlineQueue.includes(item) || item.kind !== "prompt" ||
          !item.nodeId || !item.worktreeId || !item.mode ||
          state.connectionState.phase !== "open" || state.access !== "control" ||
          state.activeNodeId !== item.nodeId || state.desk?.sessions[item.threadId]?.state ||
          !state.threads.some(t => t.id === item.threadId && t.worktreeId === item.worktreeId)) continue;
      sending.add(item.id);
      try {
        const result = await state.transport.call("thread.prompt", {
          requestId: item.id, expectedNodeId: item.nodeId, expectedWorktreeId: item.worktreeId,
          threadId: item.threadId, text: item.text, mode: item.mode,
        }, {nodeId: item.nodeId});
        if (result.accepted) {
          get().removeOfflineItem(item.id);
          sent++;
        }
      } catch {
        state.showToast(state.locale === "zh" ? "任务未确认，已保留在队列中" : "No confirmation. Task kept in queue.", "info");
      } finally {
        sending.delete(item.id);
      }
    }
    return sent;
  },

  refreshBots: async () => {
    try {
      const res = await wb().transport.call("bot.list", undefined);
      set({ bots: res.bots ?? [] });
    } catch {
      // daemon offline or older build
    }
  },

  upsertBot: async (params) => {
    set((s) => ({ loading: { ...s.loading, bot: true } }));
    try {
      await wb().ensureLocalConnection();
      const res = await wb().transport.call("bot.upsert", params);
      set((s) => ({
        bots: [res.bot, ...s.bots.filter((b) => b.id !== res.bot.id)],
      }));
      wb().showToast(
        wb().locale === "zh" ? `Bot「${res.bot.name}」已保存` : `Bot "${res.bot.name}" saved`,
        "success",
      );
      return res.bot;
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
      return null;
    } finally {
      set((s) => ({ loading: { ...s.loading, bot: false } }));
    }
  },

  deleteBot: async (id) => {
    try {
      await wb().transport.call("bot.delete", { id });
      set((s) => ({ bots: s.bots.filter((b) => b.id !== id) }));
      wb().showToast(
        wb().locale === "zh" ? "Bot 已删除" : "Bot deleted",
        "info",
      );
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  runBot: async (id, prompt) => {
    set((s) => ({ loading: { ...s.loading, botRun: true } }));
    try {
      await wb().ensureLocalConnection();
      const res = await wb().transport.call("bot.run", { id, prompt });
      set((s) => ({
        bots: [res.bot, ...s.bots.filter((b) => b.id !== res.bot.id)],
      }));
      useWorkbenchStore.setState((s) => ({
        threads: [
          res.thread,
          ...s.threads.filter((t) => t.id !== res.thread.id),
        ],
        activeThreadId: res.thread.id,
        activeWorktreeId: res.thread.worktreeId || s.activeWorktreeId,
        workspaceView: "chat",
        onboardingDismissed: true,
      }));
      await wb().loadThread(res.thread.id);
      return res.thread;
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
      return null;
    } finally {
      set((s) => ({ loading: { ...s.loading, botRun: false } }));
    }
  },

  refreshRoverOverview: async () => {
    try {
      const overview = await wb().transport.call("rover.overview", undefined);
      set({ roverOverview: overview });
    } catch {
      // ignore if disconnected
    }
  },

  refreshContextHub: async () => {
    set((s) => ({ loading: { ...s.loading, contextHub: true } }));
    try {
      const hub = await wb().transport.call("rover.contextHub", undefined);
      set({ contextHub: hub });
    } catch {
      // ignore if disconnected
    } finally {
      set((s) => ({ loading: { ...s.loading, contextHub: false } }));
    }
  },

  upsertGlobalMemory: async (params) => {
    try {
      await wb().ensureLocalConnection();
      const res = await wb().transport.call("rover.memory.upsert", params);
      set((s) => {
        const hub = s.contextHub;
        if (!hub) return s;
        return {
          contextHub: {
            ...hub,
            globalMemories: [
              res.memory,
              ...hub.globalMemories.filter((m) => m.id !== res.memory.id),
            ],
          },
        };
      });
      void get().refreshContextHub();
      void get().refreshRoverOverview();
      wb().showToast(
        wb().locale === "zh" ? "全局记忆已保存并同步至 Rover" : "Global memory saved to Rover",
        "success",
      );
      return res.memory;
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
      return null;
    }
  },

  deleteGlobalMemory: async (id) => {
    try {
      await wb().transport.call("rover.memory.delete", { id });
      set((s) => {
        const hub = s.contextHub;
        if (!hub) return s;
        return {
          contextHub: {
            ...hub,
            globalMemories: hub.globalMemories.filter((m) => m.id !== id),
          },
        };
      });
      void get().refreshRoverOverview();
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  ensureRoverThread: async (opts) => {
    try {
      await wb().ensureLocalConnection();
      const res = await wb().transport.call("rover.thread", opts);
      useWorkbenchStore.setState((s) => ({
        threads: [
          ...s.threads.filter((t) => t.id !== res.thread.id),
          res.thread,
        ],
        activeThreadId: res.thread.id,
      }));
      await wb().loadThread(res.thread.id);
      return res.thread;
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
      return null;
    }
  },
}));
