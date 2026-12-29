import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  FileText,
  FolderGit2,
  Globe,
  KeyRound,
  Loader2,
  Lock,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Server,
  Sparkles,
  Terminal,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import type {
  ExternalSkillCandidate,
  ManagedMcpServer,
  ManagedSkill,
  McpRegistryTestResult,
} from "@prism-rover/protocol";
import { Action, Choice, Field, TextField } from "@/components/ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import {
  buildInstallSkillInput,
  buildUpsertMcpServerInput,
  filterSkills,
  formatArgsLine,
  formatKeyValueLines,
  slugifyId,
  summarizeSkillDigest,
  validateMcpServerDraft,
  validateSkillInstallDraft,
  type McpServerDraft,
  type SkillInstallDraft,
  type SkillScopeFilter,
} from "./skillsMcpHub.logic";

type HubTab = "skills" | "mcp";

function ConfirmRemoval({ message, zh, cancel, confirm }: {
  message: string;
  zh: boolean;
  cancel: () => void;
  confirm: () => void;
}) {
  return (
    <div
      role="group"
      aria-label={zh ? "确认移除" : "Confirm removal"}
      className="space-y-2 rounded-lg border border-[var(--accent-rose)]/30 bg-[var(--bg-canvas)] p-3"
      onKeyDown={event => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        }
      }}
    >
      <p className="break-words text-[var(--text-primary)]">{message}</p>
      <div className="flex justify-end gap-2">
        <Action autoFocus type="button" data-testid="hub-cancel-removal" onClick={cancel}>{zh ? "取消" : "Cancel"}</Action>
        <Action type="button" data-testid="hub-confirm-removal" onClick={confirm} className="text-[var(--accent-rose)]">
          {zh ? "确认移除" : "Confirm removal"}
        </Action>
      </div>
    </div>
  );
}

const DEFAULT_SKILL_DRAFT: SkillInstallDraft = {
  sourceKind: "inline",
  id: "",
  name: "",
  description: "",
  content: "",
  localPath: "",
  gitUrl: "",
  gitSubpath: "",
  scope: "global",
  repoId: "",
};

const DEFAULT_MCP_DRAFT: McpServerDraft = {
  id: "",
  name: "",
  description: "",
  transport: "stdio",
  command: "npx",
  argsLine: "",
  url: "",
  envText: "",
  secretEnvText: "",
  headersText: "",
  scope: "global",
  repoId: "",
};

const inputCls =
  "prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]";
const monoInputCls = `${inputCls} font-mono-num`;
const labelCls =
  "block text-[11px] font-medium text-[var(--text-secondary)] mb-1";

export function SkillsMcpHubPanel() {
  const uid = useId();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const readOnly = useWorkbenchStore((s) => s.access === "view");
  const isLocalHost = useWorkbenchStore((s) => s.canManageAgents);
  const canMutate = isLocalHost && !readOnly;

  const repos = useWorkbenchStore((s) => s.repos);
  const activeRepoId = useWorkbenchStore(
    (s) => s.worktrees.find((w) => w.id === s.activeWorktreeId)?.repoId,
  );
  const activeNodeId = useWorkbenchStore((s) => s.activeNodeId);
  const transport = useWorkbenchStore((s) => s.transport);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const [tab, setTab] = useState<HubTab>("skills");
  const [loadingSkills, setLoadingSkills] = useState(false);
  const [loadingMcp, setLoadingMcp] = useState(false);

  // Skills state
  const [skills, setSkills] = useState<ManagedSkill[]>([]);
  const [externalCandidates, setExternalCandidates] = useState<
    ExternalSkillCandidate[]
  >([]);
  const [skillQuery, setSkillQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<SkillScopeFilter>("all");
  const [installOpen, setInstallOpen] = useState(false);
  const [skillDraft, setSkillDraft] = useState<SkillInstallDraft>(() => ({
    ...DEFAULT_SKILL_DRAFT,
    repoId: activeRepoId ?? "",
  }));
  const [skillIdTouched, setSkillIdTouched] = useState(false);
  const [skillFormError, setSkillFormError] = useState("");
  const [installingSkill, setInstallingSkill] = useState(false);
  const [busySkillId, setBusySkillId] = useState<string | null>(null);
  const [importingPath, setImportingPath] = useState<string | null>(null);
  const [externalOpen, setExternalOpen] = useState(false);

  // Skill SKILL.md preview state
  const [previewSkillId, setPreviewSkillId] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<string>("SKILL.md");
  const [previewFiles, setPreviewFiles] = useState<string[]>([]);
  const [previewContent, setPreviewContent] = useState<string>("");
  const [previewLoading, setPreviewLoading] = useState(false);

  // MCP servers state
  const [servers, setServers] = useState<ManagedMcpServer[]>([]);
  const [mcpFormOpen, setMcpFormOpen] = useState(false);
  const [editingServer, setEditingServer] = useState<ManagedMcpServer | null>(null);
  const editingServerId = editingServer?.id;
  const [editingSecretKeys, setEditingSecretKeys] = useState<string[]>([]);
  const [removeSecretKeys, setRemoveSecretKeys] = useState<string[]>([]);
  const [mcpDraft, setMcpDraft] = useState<McpServerDraft>(() => ({
    ...DEFAULT_MCP_DRAFT,
    repoId: activeRepoId ?? "",
  }));
  const [mcpIdTouched, setMcpIdTouched] = useState(false);
  const [mcpFormError, setMcpFormError] = useState("");
  const [savingMcp, setSavingMcp] = useState(false);
  const [busyMcpId, setBusyMcpId] = useState<string | null>(null);
  const [testingMcpId, setTestingMcpId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, McpRegistryTestResult>
  >({});

  const skillRequest = useRef(0);
  const previewRequest = useRef(0);
  const mcpRequest = useRef(0);
  const [skillLoadError, setSkillLoadError] = useState("");
  const [mcpLoadError, setMcpLoadError] = useState("");
  const [previewError, setPreviewError] = useState("");
  const [removal, setRemoval] = useState<ManagedSkill | ManagedMcpServer | null>(null);

  const closePreview = useCallback(() => {
    ++previewRequest.current;
    setPreviewSkillId(null);
    setPreviewFile("SKILL.md");
    setPreviewFiles([]);
    setPreviewContent("");
    setPreviewLoading(false);
    setPreviewError("");
  }, []);

  // A reload can replace a project skill with a global one with the same id.
  // Retire pending previews and destructive confirmations with the old list.
  const refreshSkills = useCallback(async () => {
    const request = ++skillRequest.current;
    closePreview();
    setRemoval(prev => prev && "filesSha256" in prev ? null : prev);
    setLoadingSkills(true);
    try {
      const res = await transport.call("skill.list", {
        repoId: activeRepoId || undefined,
        includeExternal: canMutate,
      });
      if (request !== skillRequest.current) return;
      setSkillLoadError("");
      setSkills(res.skills ?? []);
      setExternalCandidates(canMutate ? res.externalCandidates ?? [] : []);
    } catch (err) {
      if (request !== skillRequest.current) return;
      setSkills([]);
      setExternalCandidates([]);
      setSkillLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === skillRequest.current) setLoadingSkills(false);
    }
  }, [activeRepoId, canMutate, closePreview, transport]);

  const refreshMcp = useCallback(async () => {
    const request = ++mcpRequest.current;
    setRemoval(prev => prev && "transport" in prev ? null : prev);
    setLoadingMcp(true);
    setTestResults({});
    try {
      const res = await transport.call("mcp.registryList", {
        repoId: activeRepoId || undefined,
      });
      if (request !== mcpRequest.current) return;
      setMcpLoadError("");
      setServers(res.servers ?? []);
    } catch (err) {
      if (request !== mcpRequest.current) return;
      setServers([]);
      setMcpLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === mcpRequest.current) setLoadingMcp(false);
    }
  }, [activeRepoId, transport]);

  useEffect(() => {
    void refreshSkills();
    void refreshMcp();
    return () => {
      ++skillRequest.current;
      ++previewRequest.current;
      ++mcpRequest.current;
    };
  }, [refreshSkills, refreshMcp, activeNodeId]);

  useEffect(() => { setRemoval(null); }, [tab, skillQuery, scopeFilter]);

  // Live push event sync
  useEffect(() => {
    const offSkills = transport.on("skills.updated", (_, meta) => {
      const curNode = useWorkbenchStore.getState().activeNodeId;
      if (!curNode || meta.nodeId === curNode) {
        void refreshSkills();
      }
    });
    const offMcp = transport.on("mcpRegistry.updated", (_, meta) => {
      const curNode = useWorkbenchStore.getState().activeNodeId;
      if (!curNode || meta.nodeId === curNode) {
        void refreshMcp();
      }
    });
    return () => {
      offSkills();
      offMcp();
    };
  }, [transport, refreshSkills, refreshMcp]);

  const filteredSkills = useMemo(
    () => filterSkills(skills, skillQuery, scopeFilter),
    [skills, skillQuery, scopeFilter],
  );

  const unmanagedExternalCount = useMemo(
    () => externalCandidates.filter((c) => !c.alreadyManaged).length,
    [externalCandidates],
  );

  const handleTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      setTab((prev) => (prev === "skills" ? "mcp" : "skills"));
    }
  };

  // --- Skill actions ---
  const openInstallForm = () => {
    if (!canMutate) return;
    setSkillFormError("");
    setSkillIdTouched(false);
    setSkillDraft({
      ...DEFAULT_SKILL_DRAFT,
      repoId: activeRepoId ?? "",
    });
    setInstallOpen((open) => !open);
  };

  const handleInstallSkill = async (e: FormEvent) => {
    e.preventDefault();
    if (!canMutate || installingSkill) return;

    const validation = validateSkillInstallDraft(skillDraft, zh);
    if (!validation.ok) {
      setSkillFormError(validation.error);
      return;
    }

    setSkillFormError("");
    setInstallingSkill(true);
    try {
      const payload = buildInstallSkillInput(skillDraft);
      const res = await useWorkbenchStore
        .getState()
        .transport.call("skill.install", { ...payload, createOnly: true });
      showToast(
        zh
          ? `已安装 Skill: ${res.skill.name || res.skill.id}`
          : `Installed skill: ${res.skill.name || res.skill.id}`,
        "success",
      );
      setInstallOpen(false);
      setSkillIdTouched(false);
      setSkillDraft({
        ...DEFAULT_SKILL_DRAFT,
        repoId: activeRepoId ?? "",
      });
      await refreshSkills();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSkillFormError(msg);
      showToast(msg, "error");
    } finally {
      setInstallingSkill(false);
    }
  };

  const handleToggleSkill = async (skill: ManagedSkill) => {
    if (!canMutate) return;
    setBusySkillId(skill.id);
    try {
      await useWorkbenchStore.getState().transport.call("skill.toggle", {
        id: skill.id,
        enabled: !skill.enabled,
        expectedUpdatedAt: skill.updatedAt,
        scope: skill.scope,
        repoId: skill.repoId,
      });
      await refreshSkills();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusySkillId(null);
    }
  };

  const handleRemoveSkill = async (skill: ManagedSkill) => {
    if (!canMutate) return;
    setBusySkillId(skill.id);
    try {
      await useWorkbenchStore.getState().transport.call("skill.remove", {
        id: skill.id,
        expectedUpdatedAt: skill.updatedAt,
        expectedFilesSha256: skill.filesSha256,
        scope: skill.scope,
        repoId: skill.repoId,
      });
      showToast(
        zh ? `已移除 Skill: ${skill.name || skill.id}` : `Removed skill: ${skill.name || skill.id}`,
        "info",
      );
      await refreshSkills();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusySkillId(null);
    }
  };

  const handlePreviewSkill = async (skill: ManagedSkill, file?: string) => {
    if (!file && previewSkillId === skill.id) {
      closePreview();
      return;
    }
    const request = ++previewRequest.current;
    if (skill.id !== previewSkillId) setPreviewFiles([]);
    setPreviewSkillId(skill.id);
    setPreviewLoading(true);
    setPreviewContent("");
    setPreviewError("");
    setPreviewFile(file ?? "SKILL.md");
    try {
      const res = await transport.call("skill.read", {
        id: skill.id,
        file: file || undefined,
        repoId: skill.repoId,
      });
      if (request !== previewRequest.current) return;
      if (res.skill.scope !== skill.scope || res.skill.updatedAt !== skill.updatedAt) {
        void refreshSkills();
        showToast(zh ? "技能已更改，请重新选择" : "Skill changed. Select it again.", "info");
        return;
      }
      setPreviewContent(res.content ?? "");
      setPreviewFiles(res.files ?? []);
    } catch (err) {
      if (request !== previewRequest.current) return;
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === previewRequest.current) setPreviewLoading(false);
    }
  };

  const handleImportExternal = async (candidate: ExternalSkillCandidate) => {
    if (!canMutate) return;
    setImportingPath(candidate.sourcePath);
    try {
      const res = await useWorkbenchStore
        .getState()
        .transport.call("skill.importExternal", {
          sourcePath: candidate.sourcePath,
          id: candidate.id || undefined,
          scope: "global",
        });
      showToast(
        zh
          ? `已导入 Skill: ${res.skill.name || res.skill.id}`
          : `Imported skill: ${res.skill.name || res.skill.id}`,
        "success",
      );
      await refreshSkills();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setImportingPath(null);
    }
  };

  // --- MCP actions ---
  const openAddMcpForm = () => {
    if (!canMutate) return;
    setMcpFormError("");
    if (mcpFormOpen && !editingServerId) {
      setMcpFormOpen(false);
      setMcpDraft(DEFAULT_MCP_DRAFT);
      return;
    }
    setEditingServer(null);
    setEditingSecretKeys([]);
    setRemoveSecretKeys([]);
    setMcpIdTouched(false);
    setMcpDraft({
      ...DEFAULT_MCP_DRAFT,
      repoId: activeRepoId ?? "",
    });
    setMcpFormOpen(true);
  };

  const openEditMcpForm = (srv: ManagedMcpServer) => {
    if (!canMutate) return;
    setMcpFormError("");
    setEditingServer(srv);
    setEditingSecretKeys(srv.secretKeys ?? []);
    setRemoveSecretKeys([]);
    setMcpIdTouched(true);
    setMcpDraft({
      id: srv.id,
      name: srv.name,
      description: srv.description ?? "",
      transport: srv.transport,
      command: srv.command ?? "",
      argsLine: formatArgsLine(srv.args),
      url: srv.url ?? "",
      envText: formatKeyValueLines(srv.env),
      secretEnvText: "",
      headersText: formatKeyValueLines(srv.headers),
      scope: srv.scope,
      repoId: srv.repoId ?? activeRepoId ?? "",
    });
    setMcpFormOpen(true);
  };

  const handleUpsertMcp = async (e: FormEvent) => {
    e.preventDefault();
    if (!canMutate || savingMcp || loadingMcp || mcpLoadError) return;

    const validation = validateMcpServerDraft(mcpDraft, zh);
    if (!validation.ok) {
      setMcpFormError(validation.error);
      return;
    }

    setMcpFormError("");
    setSavingMcp(true);
    try {
      if (editingServer && !servers.some(s => s.id === editingServer.id && s.updatedAt === editingServer.updatedAt)) {
        setMcpFormError(zh
          ? "服务已被修改或删除。草稿已保留，请对照最新配置后重新打开编辑。"
          : "The server changed or was removed. Your draft is still here. Compare with the current settings and reopen to edit.");
        return;
      }
      const payload = buildUpsertMcpServerInput(mcpDraft, {
        enabled: editingServer?.enabled ?? true,
        removeSecretKeys,
      });
      const res = await useWorkbenchStore
        .getState()
        .transport.call("mcp.registryUpsert", { server: payload, expectedUpdatedAt: editingServer?.updatedAt ?? null });
      showToast(
        zh
          ? `已保存 MCP 服务器: ${res.server.name}`
          : `Saved MCP server: ${res.server.name}`,
        "success",
      );
      setMcpFormOpen(false);
      setEditingServer(null);
      setEditingSecretKeys([]);
      setRemoveSecretKeys([]);
      setMcpIdTouched(false);
      setMcpDraft({
        ...DEFAULT_MCP_DRAFT,
        repoId: activeRepoId ?? "",
      });
      await refreshMcp();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMcpFormError(msg);
      showToast(msg, "error");
    } finally {
      setSavingMcp(false);
    }
  };

  const handleToggleMcp = async (srv: ManagedMcpServer) => {
    if (!canMutate) return;
    setBusyMcpId(srv.id);
    try {
      await useWorkbenchStore.getState().transport.call("mcp.registryUpsert", {
        expectedUpdatedAt: srv.updatedAt,
        server: {
          id: srv.id,
          name: srv.name,
          description: srv.description,
          transport: srv.transport,
          command: srv.command,
          args: srv.args,
          env: srv.env,
          url: srv.url,
          headers: srv.headers,
          enabled: !srv.enabled,
          scope: srv.scope,
          repoId: srv.repoId,
          installedBy: srv.installedBy,
        },
      });
      await refreshMcp();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusyMcpId(null);
    }
  };

  const handleDeleteMcp = async (srv: ManagedMcpServer) => {
    if (!canMutate) return;
    setBusyMcpId(srv.id);
    try {
      await useWorkbenchStore
        .getState()
        .transport.call("mcp.registryDelete", { id: srv.id, expectedUpdatedAt: srv.updatedAt });
      setTestResults((prev) => {
        const next = { ...prev };
        delete next[srv.id];
        return next;
      });
      showToast(
        zh ? `已删除 MCP 服务器: ${srv.name}` : `Deleted MCP server: ${srv.name}`,
        "info",
      );
      await refreshMcp();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusyMcpId(null);
    }
  };

  const handleTestMcp = async (srv: ManagedMcpServer) => {
    if (!canMutate) return;
    const version = mcpRequest.current;
    setTestingMcpId(srv.id);
    try {
      const res = await useWorkbenchStore
        .getState()
        .transport.call("mcp.registryTest", { id: srv.id, expectedUpdatedAt: srv.updatedAt });
      if (version !== mcpRequest.current) return;
      setTestResults((prev) => ({ ...prev, [srv.id]: res }));
      if (res.ok) {
        showToast(
          zh
            ? `${srv.name}: 发现 ${res.toolCount} 个工具 (${res.latencyMs}ms)`
            : `${srv.name}: ${res.toolCount} tools (${res.latencyMs}ms)`,
          "success",
        );
      } else {
        showToast(
          res.error || (zh ? "MCP 连接测试失败" : "MCP test failed"),
          "error",
        );
      }
    } catch (err) {
      if (version !== mcpRequest.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setTestResults((prev) => ({
        ...prev,
        [srv.id]: { ok: false, toolCount: 0, tools: [], latencyMs: 0, error: msg },
      }));
      showToast(msg, "error");
    } finally {
      setTestingMcpId(null);
    }
  };

  const skillsTabId = `${uid}-tab-skills`;
  const mcpTabId = `${uid}-tab-mcp`;
  const skillsPanelId = `${uid}-panel-skills`;
  const mcpPanelId = `${uid}-panel-mcp`;
  const installFormId = `${uid}-skill-install-form`;
  const mcpFormId = `${uid}-mcp-upsert-form`;
  const externalSectionId = `${uid}-external-skills`;

  return (
    <section
      data-testid="skills-mcp-hub"
      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-3 text-xs"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-1.5 font-semibold text-[var(--text-primary)]">
            <Sparkles
              size={14}
              aria-hidden="true"
              className="shrink-0 text-[var(--accent-sky)]"
            />
            <span>
              {zh
                ? "统一 Skills 与 MCP 中心 (Universal Hub)"
                : "Universal Skills & MCP Hub"}
            </span>
            {!canMutate && (
              <span
                data-testid="skills-mcp-readonly-badge"
                className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-amber)]/40 bg-[var(--accent-amber)]/10 px-2 py-0.5 text-[10px] font-medium text-[var(--accent-amber)]"
              >
                <Lock size={10} aria-hidden="true" />
                <span>
                  {!isLocalHost
                    ? zh
                      ? "配对设备只读 · 仅宿主机可变更"
                      : "Paired Read-Only · Local Host Only"
                    : zh
                      ? "只读权限"
                      : "View-Only"}
                </span>
              </span>
            )}
          </div>
          <p className="text-[11px] text-[var(--text-muted)]">
            {zh
              ? "在 PrismRover 中一次安装，跨 Codex / Claude Code / ACP / API 统一共享，零污染宿主机 ~/.claude 与 ~/.codex。"
              : "Installed once in PrismRover, shared across Codex / Claude Code / ACP / API with zero pollution of ~/.claude or ~/.codex."}
          </p>
        </div>

        {/* Sub-tabs */}
        <div
          role="tablist"
          aria-label={zh ? "Skills 与 MCP 切换" : "Skills and MCP Hub sections"}
          onKeyDown={handleTabKeyDown}
          className="inline-flex shrink-0 items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5"
        >
          <button
            id={skillsTabId}
            type="button"
            role="tab"
            data-testid="hub-tab-skills"
            aria-selected={tab === "skills"}
            aria-controls={skillsPanelId}
            onClick={() => setTab("skills")}
            className={`prism-focus inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
              tab === "skills"
                ? "bg-[var(--bg-canvas)] text-[var(--text-primary)] shadow-xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Sparkles size={12} aria-hidden="true" />
            <span>{zh ? "统一 Skills" : "Managed Skills"}</span>
            <span className="font-mono-num rounded bg-[var(--bg-hover)] px-1 text-[10px] text-[var(--text-secondary)]">
              {skills.length}
            </span>
          </button>
          <button
            id={mcpTabId}
            type="button"
            role="tab"
            data-testid="hub-tab-mcp"
            aria-selected={tab === "mcp"}
            aria-controls={mcpPanelId}
            onClick={() => setTab("mcp")}
            className={`prism-focus inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
              tab === "mcp"
                ? "bg-[var(--bg-canvas)] text-[var(--text-primary)] shadow-xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Server size={12} aria-hidden="true" />
            <span>{zh ? "统一 MCP 服务器" : "Managed MCP Servers"}</span>
            <span className="font-mono-num rounded bg-[var(--bg-hover)] px-1 text-[10px] text-[var(--text-secondary)]">
              {servers.length}
            </span>
          </button>
        </div>
      </div>

      {/* ================= SKILLS TAB ================= */}
      {tab === "skills" && (
        <div
          id={skillsPanelId}
          role="tabpanel"
          aria-labelledby={skillsTabId}
          data-testid="skills-tab-panel"
          className="space-y-3"
        >
          {/* Search + Scope Filter + Actions */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <search className="flex flex-1 flex-wrap items-center gap-2 min-w-[200px]">
              <div className="relative flex-1 min-w-[160px]">
                <label htmlFor={`${uid}-skill-search`} className="sr-only">
                  {zh ? "搜索 Skills" : "Search skills"}
                </label>
                <Search
                  size={12}
                  aria-hidden="true"
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
                />
                <Field
                  id={`${uid}-skill-search`}
                  type="search"
                  data-testid="skill-search-input"
                  value={skillQuery}
                  onChange={(e) => setSkillQuery(e.target.value)}
                  placeholder={zh ? "搜索名称、ID 或描述…" : "Filter by name, id, or source…"}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  className="prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1.5 pl-7 pr-2.5 text-[11.5px]"
                />
              </div>

              <div
                role="group"
                aria-label={zh ? "作用域筛选" : "Filter by scope"}
                className="inline-flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5"
              >
                {(
                  [
                    { id: "all", label: zh ? "全部" : "All" },
                    { id: "global", label: zh ? "全局" : "Global" },
                    { id: "repo", label: zh ? "仓库" : "Repo" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    data-testid={`skill-scope-filter-${opt.id}`}
                    aria-pressed={scopeFilter === opt.id}
                    onClick={() => setScopeFilter(opt.id)}
                    className={`prism-focus rounded px-2 py-0.5 text-[10.5px] transition-colors ${
                      scopeFilter === opt.id
                        ? "bg-[var(--bg-canvas)] font-medium text-[var(--text-primary)]"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </search>

            <div className="flex items-center gap-1.5">
              <Action
                type="button"
                data-testid="skills-refresh-btn"
                disabled={loadingSkills}
                onClick={() => void refreshSkills()}
                aria-label={zh ? "刷新 Skills 列表" : "Refresh skills"}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
              >
                {loadingSkills ? (
                  <Loader2 size={12} aria-hidden="true" className="animate-spin" />
                ) : (
                  <RefreshCw size={12} aria-hidden="true" />
                )}
                <span>{zh ? "刷新" : "Refresh"}</span>
              </Action>

              <Action
                type="button"
                data-testid="skill-install-toggle"
                disabled={!canMutate}
                aria-expanded={installOpen}
                aria-controls={installFormId}
                onClick={openInstallForm}
                className="inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--btn-primary-fg)] disabled:opacity-45"
              >
                <Plus size={12} aria-hidden="true" />
                <span>{zh ? "安装 Skill" : "Install Skill"}</span>
              </Action>
            </div>
          </div>

          {/* Inline Install Skill Form */}
          {installOpen && canMutate && (
            <form
              id={installFormId}
              data-testid="skill-install-form"
              onSubmit={(e) => void handleInstallSkill(e)}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 space-y-3"
              noValidate
            >
              <div className="flex items-center justify-between gap-2">
                <div className="font-medium text-[var(--text-primary)]">
                  {zh ? "安装托管 Skill" : "Install Managed Skill"}
                </div>
                <button
                  type="button"
                  aria-label={zh ? "关闭安装表单" : "Close install form"}
                  onClick={() => setInstallOpen(false)}
                  className="prism-focus rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>

              {/* Source Kind + Scope */}
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <fieldset className="space-y-1">
                  <legend className={labelCls}>
                    {zh ? "安装来源" : "Source"}
                  </legend>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        {
                          kind: "inline",
                          label: zh ? "内联 SKILL.md" : "Inline SKILL.md",
                        },
                        {
                          kind: "local",
                          label: zh ? "本地路径" : "Local Path",
                        },
                        {
                          kind: "git",
                          label: zh ? "Git URL" : "Git URL",
                        },
                      ] as const
                    ).map((opt) => (
                      <label
                        key={opt.kind}
                        data-testid={`skill-source-${opt.kind}`}
                        className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors ${
                          skillDraft.sourceKind === opt.kind
                            ? "border-[var(--accent-sky)]/60 bg-[var(--accent-sky)]/10 text-[var(--text-primary)]"
                            : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]"
                        }`}
                      >
                        <input
                          type="radio"
                          name={`${uid}-skill-source`}
                          value={opt.kind}
                          checked={skillDraft.sourceKind === opt.kind}
                          onChange={() => {
                            setSkillFormError("");
                            setSkillDraft((prev) => ({
                              ...prev,
                              sourceKind: opt.kind,
                            }));
                          }}
                          className="accent-[var(--accent-sky)]"
                        />
                        <span>{opt.label}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>

                <div className="space-y-1">
                  <fieldset className="space-y-1">
                    <legend className={labelCls}>
                      {zh ? "作用域" : "Scope"}
                    </legend>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(["global", "repo"] as const).map((sc) => {
                        const disabledScope = sc === "repo" && repos.length === 0;
                        return (
                          <label
                            key={sc}
                            className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] ${
                              disabledScope
                                ? "cursor-not-allowed opacity-50"
                                : "cursor-pointer"
                            } ${
                              skillDraft.scope === sc
                                ? "border-[var(--accent-sky)]/60 bg-[var(--accent-sky)]/10 text-[var(--text-primary)]"
                                : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]"
                            }`}
                          >
                            <input
                              type="radio"
                              name={`${uid}-skill-scope`}
                              value={sc}
                              disabled={disabledScope}
                              checked={skillDraft.scope === sc}
                              onChange={() => {
                                setSkillFormError("");
                                setSkillDraft((prev) => ({
                                  ...prev,
                                  scope: sc,
                                  repoId:
                                    sc === "repo"
                                      ? prev.repoId || activeRepoId || ""
                                      : prev.repoId,
                                }));
                              }}
                              className="accent-[var(--accent-sky)]"
                            />
                            <span>
                              {sc === "global"
                                ? zh
                                  ? "全局 (Global)"
                                  : "Global"
                                : zh
                                  ? "仓库 (Repo)"
                                  : "Repo"}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>
                  {skillDraft.scope === "repo" && repos.length > 0 && (
                    <div className="pt-1">
                      <label htmlFor={`${uid}-skill-repo`} className="sr-only">
                        {zh ? "选择目标仓库" : "Target repository"}
                      </label>
                      <Choice
                        aria-label={zh ? "目标仓库" : "Target repository"}
                        id={`${uid}-skill-repo`}
                        value={skillDraft.repoId ?? ""}
                        onChange={(e) => {
                          setSkillFormError("");
                          setSkillDraft((prev) => ({
                            ...prev,
                            repoId: e.target.value,
                          }));
                        }}
                        className="w-full"
                      >
                        <option value="" disabled>{zh ? "选择项目" : "Select project"}</option>
                        {repos.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </Choice>
                    </div>
                  )}
                </div>
              </div>

              {/* Common optional ID + Name */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <label htmlFor={`${uid}-skill-name`} className={labelCls}>
                    {zh ? "显示名称" : "Display Name"}
                    {skillDraft.sourceKind === "inline" && (
                      <span className="ml-1 text-[var(--text-muted)]">
                        ({zh ? "名称或 ID 必填其一" : "name or ID required"})
                      </span>
                    )}
                  </label>
                  <Field
                    id={`${uid}-skill-name`}
                    data-testid="skill-input-name"
                    value={skillDraft.name ?? ""}
                    onChange={(e) => {
                      const nextName = e.target.value;
                      setSkillFormError("");
                      setSkillDraft((prev) => ({
                        ...prev,
                        name: nextName,
                        id:
                          !skillIdTouched && prev.sourceKind === "inline"
                            ? slugifyId(nextName)
                            : prev.id,
                      }));
                    }}
                    placeholder={zh ? "例如：Rust 安全审计" : "e.g. Rust Security Audit"}
                    className={inputCls}
                  />
                </div>
                <div>
                  <label htmlFor={`${uid}-skill-id`} className={labelCls}>
                    {zh ? "Skill ID（可选覆盖）" : "Skill ID (optional override)"}
                  </label>
                  <Field
                    id={`${uid}-skill-id`}
                    data-testid="skill-input-id"
                    value={skillDraft.id ?? ""}
                    onChange={(e) => {
                      setSkillIdTouched(true);
                      setSkillFormError("");
                      setSkillDraft((prev) => ({ ...prev, id: e.target.value }));
                    }}
                    placeholder="rust-security-audit"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    className={monoInputCls}
                  />
                </div>
              </div>

              {skillDraft.sourceKind === "inline" && (
                <>
                  <div>
                    <label htmlFor={`${uid}-skill-desc`} className={labelCls}>
                      {zh ? "简介（可选）" : "Description (optional)"}
                    </label>
                    <Field
                      id={`${uid}-skill-desc`}
                      data-testid="skill-input-description"
                      value={skillDraft.description ?? ""}
                      onChange={(e) => {
                        setSkillFormError("");
                        setSkillDraft((prev) => ({
                          ...prev,
                          description: e.target.value,
                        }));
                      }}
                      placeholder={
                        zh
                          ? "一句话描述触发场景与能力"
                          : "Short summary of when agents should apply this skill"
                      }
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label htmlFor={`${uid}-skill-content`} className={labelCls}>
                      <span>SKILL.md</span>{" "}
                      <span aria-hidden="true" className="text-[var(--accent-rose)]">
                        *
                      </span>
                    </label>
                    <TextField
                      id={`${uid}-skill-content`}
                      data-testid="skill-input-content"
                      rows={5}
                      value={skillDraft.content ?? ""}
                      onChange={(e) => {
                        setSkillFormError("");
                        setSkillDraft((prev) => ({
                          ...prev,
                          content: e.target.value,
                        }));
                      }}
                      placeholder={
                        "---\nname: my-skill\ndescription: ...\n---\n\n# Guidelines\n- ..."
                      }
                      spellCheck={false}
                      className={`${monoInputCls} resize-y`}
                    />
                  </div>
                </>
              )}

              {skillDraft.sourceKind === "local" && (
                <div>
                  <label htmlFor={`${uid}-skill-local`} className={labelCls}>
                    <span>
                      {zh
                        ? "本地 Skill 目录或 SKILL.md 文件路径"
                        : "Local skill directory or SKILL.md path"}
                    </span>{" "}
                    <span aria-hidden="true" className="text-[var(--accent-rose)]">
                      *
                    </span>
                  </label>
                  <Field
                    id={`${uid}-skill-local`}
                    data-testid="skill-input-local-path"
                    value={skillDraft.localPath ?? ""}
                    onChange={(e) => {
                      setSkillFormError("");
                      setSkillDraft((prev) => ({
                        ...prev,
                        localPath: e.target.value,
                      }));
                    }}
                    placeholder="/path/to/my-skill"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    className={monoInputCls}
                  />
                </div>
              )}

              {skillDraft.sourceKind === "git" && (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <div className="sm:col-span-2">
                    <label htmlFor={`${uid}-skill-git-url`} className={labelCls}>
                      <span>{zh ? "Git 仓库 URL" : "Git Repository URL"}</span>{" "}
                      <span aria-hidden="true" className="text-[var(--accent-rose)]">
                        *
                      </span>
                    </label>
                    <Field
                      id={`${uid}-skill-git-url`}
                      data-testid="skill-input-git-url"
                      value={skillDraft.gitUrl ?? ""}
                      onChange={(e) => {
                        setSkillFormError("");
                        setSkillDraft((prev) => ({
                          ...prev,
                          gitUrl: e.target.value,
                        }));
                      }}
                      placeholder="https://github.com/org/skills.git"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className={monoInputCls}
                    />
                  </div>
                  <div>
                    <label htmlFor={`${uid}-skill-git-sub`} className={labelCls}>
                      {zh ? "子目录（可选）" : "Subpath (optional)"}
                    </label>
                    <Field
                      id={`${uid}-skill-git-sub`}
                      data-testid="skill-input-git-subpath"
                      value={skillDraft.gitSubpath ?? ""}
                      onChange={(e) => {
                        setSkillFormError("");
                        setSkillDraft((prev) => ({
                          ...prev,
                          gitSubpath: e.target.value,
                        }));
                      }}
                      placeholder="skills/code-review"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className={monoInputCls}
                    />
                  </div>
                </div>
              )}

              {skillFormError && (
                <div
                  role="alert"
                  data-testid="skill-install-error"
                  className="rounded-md border border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/8 px-2.5 py-1.5 text-[11px] text-[var(--accent-rose)]"
                >
                  {skillFormError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2">
                <Action
                  type="button"
                  onClick={() => setInstallOpen(false)}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  {zh ? "取消" : "Cancel"}
                </Action>
                <Action
                  type="submit"
                  data-testid="skill-install-submit"
                  disabled={installingSkill}
                  className="inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-3 py-1 text-[11px] font-medium text-[var(--btn-primary-fg)] disabled:opacity-50"
                >
                  {installingSkill && (
                    <Loader2 size={11.5} aria-hidden="true" className="animate-spin" />
                  )}
                  <span>{zh ? "安装" : "Install"}</span>
                </Action>
              </div>
            </form>
          )}

          {/* Managed Skills List */}
          {skillLoadError ? (
            <p role="alert" className="break-words rounded-lg border border-[var(--accent-rose)]/30 p-3 text-[var(--accent-rose)]">
              {zh ? "无法加载技能，请修复索引后刷新。" : "Could not load skills. Check the index and refresh."} {skillLoadError}
            </p>
          ) : filteredSkills.length > 0 ? (
            <ul data-testid="skills-list" className="space-y-2">
              {filteredSkills.map((skill) => {
                const digest = summarizeSkillDigest(skill.filesSha256);
                const isPreviewing = previewSkillId === skill.id;
                const isBusy = busySkillId === skill.id;
                return (
                  <li
                    key={`${skill.scope}:${skill.repoId ?? ""}:${skill.id}`}
                    data-testid={`skill-row-${skill.id}`}
                    className={`rounded-lg border p-2.5 space-y-2 transition-colors ${
                      skill.enabled
                        ? "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 opacity-75"
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-[var(--text-primary)]">
                            {skill.name || skill.id}
                          </span>
                          <span className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                            {skill.id}
                          </span>
                          <span
                            className={`rounded px-1.5 py-px text-[10px] font-medium ${
                              skill.scope === "repo"
                                ? "border border-[var(--accent-sky)]/35 bg-[var(--accent-sky)]/10 text-[var(--accent-sky)]"
                                : "border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]"
                            }`}
                          >
                            {skill.scope}
                          </span>
                          <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-px text-[10px] text-[var(--text-muted)]">
                            {skill.sourceKind}
                          </span>
                          {!skill.enabled && (
                            <span className="rounded bg-[var(--bg-hover)] px-1.5 py-px text-[10px] text-[var(--text-muted)]">
                              {zh ? "已停用" : "disabled"}
                            </span>
                          )}
                        </div>

                        {skill.description && (
                          <p className="text-[11px] text-[var(--text-secondary)]">
                            {skill.description}
                          </p>
                        )}

                        <div className="flex flex-wrap items-center gap-2 font-mono-num text-[10.5px] text-[var(--text-muted)]">
                          <span className="inline-flex items-center gap-1">
                            <FileText size={10.5} aria-hidden="true" />
                            <span>
                              {zh
                                ? `${digest.fileCount} 个文件`
                                : `${digest.fileCount} ${digest.fileCount === 1 ? "file" : "files"}`}
                            </span>
                          </span>
                          {digest.primaryHash && (
                            <span title="SHA-256">sha256:{digest.primaryHash}</span>
                          )}
                          {skill.sourceRef && (
                            <span className="truncate max-w-[260px]" title={skill.sourceRef}>
                              {skill.sourceRef}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          role="switch"
                          data-testid={`skill-toggle-${skill.id}`}
                          aria-checked={skill.enabled}
                          aria-label={
                            zh
                              ? `切换 ${skill.name || skill.id} 启用状态`
                              : `Toggle ${skill.name || skill.id}`
                          }
                          disabled={!canMutate || isBusy}
                          onClick={() => void handleToggleSkill(skill)}
                          className={`prism-focus relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-45 ${
                            skill.enabled
                              ? "border-[var(--accent-emerald)]/60 bg-[var(--accent-emerald)]/80"
                              : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
                          }`}
                        >
                          <span
                            className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                              skill.enabled ? "translate-x-4" : "translate-x-0.5"
                            }`}
                          />
                        </button>

                        <Action
                          type="button"
                          data-testid={`skill-preview-${skill.id}`}
                          disabled={loadingSkills}
                          aria-expanded={isPreviewing}
                          aria-label={
                            zh
                              ? `预览 ${skill.name || skill.id} 的 SKILL.md`
                              : `Preview SKILL.md for ${skill.name || skill.id}`
                          }
                          onClick={() => void handlePreviewSkill(skill)}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                        >
                          {isPreviewing ? (
                            <EyeOff size={11} aria-hidden="true" />
                          ) : (
                            <Eye size={11} aria-hidden="true" />
                          )}
                          <span>{zh ? "预览" : "SKILL.md"}</span>
                        </Action>

                        <Action
                          type="button"
                          data-testid={`skill-remove-${skill.id}`}
                          disabled={!canMutate || loadingSkills || isBusy}
                          aria-label={
                            zh
                              ? `移除 ${skill.name || skill.id}`
                              : `Remove ${skill.name || skill.id}`
                          }
                          aria-expanded={removal === skill}
                          onClick={() => setRemoval(removal === skill ? null : skill)}
                          className="rounded-md border border-[var(--accent-rose)]/35 p-1 text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/10 disabled:opacity-45"
                        >
                          <Trash2 size={11.5} aria-hidden="true" />
                        </Action>
                      </div>
                    </div>

                    {removal === skill && canMutate && !loadingSkills && (
                      <ConfirmRemoval
                        zh={zh}
                        message={zh
                          ? "将删除技能目录及其中所有文件，无法撤销。仅想暂停使用时，请关闭开关。目录为 " + skill.path
                          : "This permanently removes all files in " + skill.path + ". To keep them, disable the skill instead."}
                        cancel={() => setRemoval(null)}
                        confirm={() => { setRemoval(null); void handleRemoveSkill(skill); }}
                      />
                    )}

                    {/* SKILL.md Inline Preview */}
                    {isPreviewing && (
                      <div
                        data-testid={`skill-preview-pane-${skill.id}`}
                        className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 space-y-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1">
                            {(previewFiles.length > 0 ? previewFiles : ["SKILL.md"]).map(
                              (file) => (
                                <button
                                  key={file}
                                  type="button"
                                  onClick={() => void handlePreviewSkill(skill, file)}
                                  className={`prism-focus font-mono-num rounded px-1.5 py-0.5 text-[10.5px] ${
                                    previewFile === file
                                      ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] border border-[var(--border-subtle)]"
                                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                                  }`}
                                >
                                  {file}
                                </button>
                              ),
                            )}
                          </div>
                          <button
                            type="button"
                            aria-label={zh ? "关闭预览" : "Close preview"}
                            onClick={closePreview}
                            className="prism-focus rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                          >
                            <X size={12} aria-hidden="true" />
                          </button>
                        </div>

                        {previewError ? (
                          <p role="alert" className="break-words text-[var(--accent-rose)]">{previewError}</p>
                        ) : previewLoading ? (
                          <div className="flex items-center gap-1.5 py-3 text-[11px] text-[var(--text-muted)]">
                            <Loader2 size={12} aria-hidden="true" className="animate-spin" />
                            <span>{zh ? "读取中…" : "Loading…"}</span>
                          </div>
                        ) : (
                          <pre className="font-mono-num max-h-56 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 text-[10.5px] leading-relaxed text-[var(--text-secondary)]">
                            {previewContent || (zh ? "（空文件）" : "(empty file)")}
                          </pre>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)]/40 px-3 py-4 text-center text-[11px] text-[var(--text-muted)]">
              {skills.length === 0 && !canMutate
                ? zh ? "暂无托管技能。" : "No managed skills yet."
                : skills.length === 0
                ? zh
                  ? "暂无统一托管 Skills。点击「安装 Skill」或从宿主机目录导入。"
                  : "No managed skills yet. Install one above or import from host directories below."
                : zh
                  ? "没有匹配当前筛选条件的 Skill。"
                  : "No skills match your current search or scope filter."}
            </div>
          )}

          {/* Collapsible Host Import Section */}
          {canMutate && !skillLoadError && <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/60">
            <button
              type="button"
              data-testid="external-skills-toggle"
              aria-expanded={externalOpen}
              aria-controls={externalSectionId}
              onClick={() => setExternalOpen((o) => !o)}
              className="prism-focus flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <span className="inline-flex items-center gap-1.5 min-w-0">
                {externalOpen ? (
                  <ChevronDown size={13} aria-hidden="true" />
                ) : (
                  <ChevronRight size={13} aria-hidden="true" />
                )}
                <FolderGit2 size={12.5} aria-hidden="true" className="shrink-0 text-[var(--accent-sky)]" />
                <span className="truncate">
                  {zh
                    ? "从宿主机导入 (~/.claude, ~/.codex, ~/.agents)"
                    : "Import from host (~/.claude, ~/.codex, ~/.agents)"}
                </span>
              </span>
              <span className="font-mono-num shrink-0 rounded bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                {unmanagedExternalCount}/{externalCandidates.length}
              </span>
            </button>

            {externalOpen && (
              <div
                id={externalSectionId}
                data-testid="external-skills-list"
                className="border-t border-[var(--border-subtle)] p-2.5 space-y-1.5"
              >
                {externalCandidates.length > 0 ? (
                  <ul className="space-y-1.5">
                    {externalCandidates.map((cand) => {
                      const isImporting = importingPath === cand.sourcePath;
                      return (
                        <li
                          key={cand.sourcePath}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium text-[var(--text-primary)]">
                                {cand.name || cand.id}
                              </span>
                              <span className="font-mono-num rounded bg-[var(--bg-surface)] px-1.5 py-px text-[10px] text-[var(--text-muted)]">
                                {cand.sourceLabel}
                              </span>
                            </div>
                            {cand.description && (
                              <p className="text-[10.5px] text-[var(--text-secondary)]">
                                {cand.description}
                              </p>
                            )}
                            <div
                              className="font-mono-num truncate text-[10px] text-[var(--text-muted)]"
                              title={cand.sourcePath}
                            >
                              {cand.sourcePath}
                            </div>
                          </div>

                          {cand.alreadyManaged ? (
                            <span className="inline-flex items-center gap-1 rounded border border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 px-2 py-0.5 text-[10.5px] text-[var(--accent-emerald)]">
                              <CheckCircle2 size={11} aria-hidden="true" />
                              <span>{zh ? "已纳管" : "Managed"}</span>
                            </span>
                          ) : (
                            <Action
                              type="button"
                              data-testid={`skill-import-${cand.id}`}
                              disabled={!canMutate || isImporting}
                              onClick={() => void handleImportExternal(cand)}
                              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-45"
                            >
                              {isImporting ? (
                                <Loader2 size={11} aria-hidden="true" className="animate-spin" />
                              ) : (
                                <Download size={11} aria-hidden="true" />
                              )}
                              <span>{zh ? "一键导入" : "Import"}</span>
                            </Action>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="text-[11px] text-[var(--text-muted)]">
                    {zh
                      ? "未在宿主机 ~/.claude、~/.codex 或 ~/.agents 目录发现可导入的 Skill。"
                      : "No external skills discovered in ~/.claude, ~/.codex, or ~/.agents."}
                  </p>
                )}
              </div>
            )}
          </div>}
        </div>
      )}

      {/* ================= MCP SERVERS TAB ================= */}
      {tab === "mcp" && (
        <div
          id={mcpPanelId}
          role="tabpanel"
          aria-labelledby={mcpTabId}
          data-testid="mcp-tab-panel"
          className="space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] text-[var(--text-muted)]">
              {zh
                ? "所有密钥以 0600 仅宿主机本地落盘，永不回传前端或同步至协调节点。"
                : "Secrets stay host-local (0600), write-only, and never leave the host."}
            </p>
            <div className="flex items-center gap-1.5">
              <Action
                type="button"
                data-testid="mcp-refresh-btn"
                disabled={loadingMcp}
                onClick={() => void refreshMcp()}
                aria-label={zh ? "刷新 MCP 服务器列表" : "Refresh MCP servers"}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
              >
                {loadingMcp ? (
                  <Loader2 size={12} aria-hidden="true" className="animate-spin" />
                ) : (
                  <RefreshCw size={12} aria-hidden="true" />
                )}
                <span>{zh ? "刷新" : "Refresh"}</span>
              </Action>

              <Action
                type="button"
                data-testid="mcp-add-toggle"
                disabled={!canMutate}
                aria-expanded={mcpFormOpen}
                aria-controls={mcpFormId}
                onClick={openAddMcpForm}
                className="inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--btn-primary-fg)] disabled:opacity-45"
              >
                <Plus size={12} aria-hidden="true" />
                <span>{zh ? "添加 MCP 服务器" : "Add MCP Server"}</span>
              </Action>
            </div>
          </div>

          {/* Inline Add / Edit MCP Server Form */}
          {mcpFormOpen && canMutate && (
            <form
              id={mcpFormId}
              data-testid="mcp-upsert-form"
              onSubmit={(e) => void handleUpsertMcp(e)}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 space-y-3"
              noValidate
            >
              <div className="flex items-center justify-between gap-2">
                <div className="font-medium text-[var(--text-primary)]">
                  {editingServerId
                    ? zh
                      ? `编辑 MCP 服务器: ${editingServerId}`
                      : `Edit MCP Server: ${editingServerId}`
                    : zh
                      ? "新增统一 MCP 服务器"
                      : "Add Managed MCP Server"}
                </div>
                <button
                  type="button"
                  aria-label={zh ? "关闭 MCP 表单" : "Close MCP form"}
                  onClick={() => {
                    setMcpDraft(DEFAULT_MCP_DRAFT);
                    setMcpFormOpen(false);
                    setEditingServer(null);
                  }}
                  className="prism-focus rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>

              {/* Transport + Scope */}
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <fieldset className="space-y-1">
                  <legend className={labelCls}>
                    {zh ? "传输协议" : "Transport"}
                  </legend>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        { kind: "stdio", label: "stdio (npx / uvx / CLI)" },
                        { kind: "http", label: "HTTP / Streamable HTTP" },
                      ] as const
                    ).map((opt) => (
                      <label
                        key={opt.kind}
                        data-testid={`mcp-transport-${opt.kind}`}
                        className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] ${
                          mcpDraft.transport === opt.kind
                            ? "border-[var(--accent-sky)]/60 bg-[var(--accent-sky)]/10 text-[var(--text-primary)]"
                            : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]"
                        }`}
                      >
                        <input
                          type="radio"
                          name={`${uid}-mcp-transport`}
                          value={opt.kind}
                          checked={mcpDraft.transport === opt.kind}
                          onChange={() => {
                            setMcpFormError("");
                            setMcpDraft((prev) => ({
                              ...prev,
                              transport: opt.kind,
                            }));
                          }}
                          className="accent-[var(--accent-sky)]"
                        />
                        <span>{opt.label}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>

                <div className="space-y-1">
                  <fieldset className="space-y-1">
                    <legend className={labelCls}>
                      {zh ? "作用域" : "Scope"}
                    </legend>
                    <div className="flex flex-wrap gap-1.5">
                      {(["global", "repo"] as const).map((sc) => {
                        const disabledScope = sc === "repo" && repos.length === 0;
                        return (
                          <label
                            key={sc}
                            className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] ${
                              disabledScope
                                ? "cursor-not-allowed opacity-50"
                                : "cursor-pointer"
                            } ${
                              mcpDraft.scope === sc
                                ? "border-[var(--accent-sky)]/60 bg-[var(--accent-sky)]/10 text-[var(--text-primary)]"
                                : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]"
                            }`}
                          >
                            <input
                              type="radio"
                              name={`${uid}-mcp-scope`}
                              value={sc}
                              disabled={disabledScope}
                              checked={mcpDraft.scope === sc}
                              onChange={() => {
                                setMcpFormError("");
                                setMcpDraft((prev) => ({
                                  ...prev,
                                  scope: sc,
                                  repoId:
                                    sc === "repo"
                                      ? prev.repoId || activeRepoId || ""
                                      : prev.repoId,
                                }));
                              }}
                              className="accent-[var(--accent-sky)]"
                            />
                            <span>
                              {sc === "global"
                                ? zh
                                  ? "全局 (Global)"
                                  : "Global"
                                : zh
                                  ? "仓库 (Repo)"
                                  : "Repo"}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>
                  {mcpDraft.scope === "repo" && repos.length > 0 && (
                    <div className="pt-1">
                      <label htmlFor={`${uid}-mcp-repo`} className="sr-only">
                        {zh ? "选择目标仓库" : "Target repository"}
                      </label>
                      <Choice
                        aria-label={zh ? "目标仓库" : "Target repository"}
                        id={`${uid}-mcp-repo`}
                        value={mcpDraft.repoId ?? ""}
                        onChange={(e) => {
                          setMcpFormError("");
                          setMcpDraft((prev) => ({
                            ...prev,
                            repoId: e.target.value,
                          }));
                        }}
                        className="w-full"
                      >
                        <option value="" disabled>{zh ? "选择项目" : "Select project"}</option>
                        {repos.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </Choice>
                    </div>
                  )}
                </div>
              </div>

              {/* Name + ID + Description */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <label htmlFor={`${uid}-mcp-name`} className={labelCls}>
                    <span>{zh ? "服务器名称" : "Name"}</span>{" "}
                    <span aria-hidden="true" className="text-[var(--accent-rose)]">
                      *
                    </span>
                  </label>
                  <Field
                    id={`${uid}-mcp-name`}
                    data-testid="mcp-input-name"
                    value={mcpDraft.name}
                    onChange={(e) => {
                      const nextName = e.target.value;
                      setMcpFormError("");
                      setMcpDraft((prev) => ({
                        ...prev,
                        name: nextName,
                        id: !editingServerId && !mcpIdTouched ? slugifyId(nextName) : prev.id,
                      }));
                    }}
                    placeholder={zh ? "例如：GitHub MCP" : "e.g. GitHub MCP"}
                    className={inputCls}
                  />
                </div>
                <div>
                  <label htmlFor={`${uid}-mcp-id`} className={labelCls}>
                    <span>{zh ? "服务器 ID" : "Server ID"}</span>{" "}
                    <span aria-hidden="true" className="text-[var(--accent-rose)]">
                      *
                    </span>
                  </label>
                  <Field
                    id={`${uid}-mcp-id`}
                    data-testid="mcp-input-id"
                    disabled={Boolean(editingServerId)}
                    value={mcpDraft.id}
                    onChange={(e) => {
                      setMcpIdTouched(true);
                      setMcpFormError("");
                      setMcpDraft((prev) => ({ ...prev, id: e.target.value }));
                    }}
                    placeholder="github-mcp"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    className={`${monoInputCls} disabled:opacity-60`}
                  />
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor={`${uid}-mcp-desc`} className={labelCls}>
                    {zh ? "简介（可选）" : "Description (optional)"}
                  </label>
                  <Field
                    id={`${uid}-mcp-desc`}
                    data-testid="mcp-input-description"
                    value={mcpDraft.description ?? ""}
                    onChange={(e) => {
                      setMcpFormError("");
                      setMcpDraft((prev) => ({
                        ...prev,
                        description: e.target.value,
                      }));
                    }}
                    placeholder={
                      zh
                        ? "说明该 MCP 提供的工具用途"
                        : "What tools or data sources this MCP exposes"
                    }
                    className={inputCls}
                  />
                </div>
              </div>

              {/* Transport-specific fields */}
              {mcpDraft.transport === "stdio" ? (
                <div className="space-y-2">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label
                          htmlFor={`${uid}-mcp-cmd`}
                          className="text-[11px] font-medium text-[var(--text-secondary)]"
                        >
                          <span>{zh ? "命令" : "Command"}</span>{" "}
                          <span aria-hidden="true" className="text-[var(--accent-rose)]">
                            *
                          </span>
                        </label>
                        <div className="inline-flex gap-1">
                          {(["npx", "uvx"] as const).map((preset) => (
                            <button
                              key={preset}
                              type="button"
                              onClick={() => {
                                setMcpFormError("");
                                setMcpDraft((prev) => ({ ...prev, command: preset }));
                              }}
                              className="prism-focus font-mono-num rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-px text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                            >
                              {preset}
                            </button>
                          ))}
                        </div>
                      </div>
                      <Field
                        id={`${uid}-mcp-cmd`}
                        data-testid="mcp-input-command"
                        value={mcpDraft.command ?? ""}
                        onChange={(e) => {
                          setMcpFormError("");
                          setMcpDraft((prev) => ({ ...prev, command: e.target.value }));
                        }}
                        placeholder="npx"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        className={monoInputCls}
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label htmlFor={`${uid}-mcp-args`} className={labelCls}>
                        {zh ? "启动参数（支持引号）" : "Arguments (quotes supported)"}
                      </label>
                      <Field
                        id={`${uid}-mcp-args`}
                        data-testid="mcp-input-args"
                        value={mcpDraft.argsLine ?? ""}
                        onChange={(e) => {
                          setMcpFormError("");
                          setMcpDraft((prev) => ({
                            ...prev,
                            argsLine: e.target.value,
                          }));
                        }}
                        placeholder="-y @modelcontextprotocol/server-filesystem /path"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        className={monoInputCls}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div>
                      <label htmlFor={`${uid}-mcp-env`} className={labelCls}>
                        {zh ? "普通环境变量 (KEY=VALUE)" : "Environment (KEY=VALUE)"}
                      </label>
                      <TextField
                        id={`${uid}-mcp-env`}
                        data-testid="mcp-input-env"
                        rows={3}
                        value={mcpDraft.envText ?? ""}
                        onChange={(e) => {
                          setMcpFormError("");
                          setMcpDraft((prev) => ({ ...prev, envText: e.target.value }));
                        }}
                        placeholder={"# optional\nLOG_LEVEL=info"}
                        spellCheck={false}
                        className={`${monoInputCls} resize-y`}
                      />
                    </div>
                    <div>
                      <label htmlFor={`${uid}-mcp-secret-env`} className={labelCls}>
                        <span className="inline-flex items-center gap-1">
                          <KeyRound size={11} aria-hidden="true" className="text-[var(--accent-amber)]" />
                          <span>
                            {zh
                              ? "机密环境变量（仅写入 · 0600 落盘）"
                              : "Secret Env (write-only · 0600)"}
                          </span>
                        </span>
                      </label>
                      <TextField
                        id={`${uid}-mcp-secret-env`}
                        data-testid="mcp-input-secret-env"
                        rows={3}
                        value={mcpDraft.secretEnvText ?? ""}
                        onChange={(e) => {
                          setMcpFormError("");
                          setMcpDraft((prev) => ({
                            ...prev,
                            secretEnvText: e.target.value,
                          }));
                        }}
                        placeholder="GITHUB_PERSONAL_ACCESS_TOKEN=ghp_..."
                        spellCheck={false}
                        className={`${monoInputCls} resize-y`}
                      />
                    </div>
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <div>
                    <label htmlFor={`${uid}-mcp-url`} className={labelCls}>
                      <span>{zh ? "端点 URL" : "Endpoint URL"}</span>{" "}
                      <span aria-hidden="true" className="text-[var(--accent-rose)]">
                        *
                      </span>
                    </label>
                    <Field
                      id={`${uid}-mcp-url`}
                      data-testid="mcp-input-url"
                      value={mcpDraft.url ?? ""}
                      onChange={(e) => {
                        setMcpFormError("");
                        setMcpDraft((prev) => ({ ...prev, url: e.target.value }));
                      }}
                      placeholder="https://mcp.example.com/mcp"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className={monoInputCls}
                    />
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div>
                      <label htmlFor={`${uid}-mcp-headers`} className={labelCls}>
                        {zh ? "普通请求头 (Header=Value)" : "Headers (Header=Value)"}
                      </label>
                      <TextField
                        id={`${uid}-mcp-headers`}
                        data-testid="mcp-input-headers"
                        rows={3}
                        value={mcpDraft.headersText ?? ""}
                        onChange={(e) => {
                          setMcpFormError("");
                          setMcpDraft((prev) => ({
                            ...prev,
                            headersText: e.target.value,
                          }));
                        }}
                        placeholder="X-Workspace=default"
                        spellCheck={false}
                        className={`${monoInputCls} resize-y`}
                      />
                    </div>
                    <div>
                      <label htmlFor={`${uid}-mcp-secret-headers`} className={labelCls}>
                        <span className="inline-flex items-center gap-1">
                          <KeyRound size={11} aria-hidden="true" className="text-[var(--accent-amber)]" />
                          <span>
                            {zh
                              ? "机密请求头（仅写入 · 0600 落盘）"
                              : "Secret Headers (write-only · 0600)"}
                          </span>
                        </span>
                      </label>
                      <TextField
                        id={`${uid}-mcp-secret-headers`}
                        data-testid="mcp-input-secret-env"
                        rows={3}
                        value={mcpDraft.secretEnvText ?? ""}
                        onChange={(e) => {
                          setMcpFormError("");
                          setMcpDraft((prev) => ({
                            ...prev,
                            secretEnvText: e.target.value,
                          }));
                        }}
                        placeholder="Authorization=Bearer sk-..."
                        spellCheck={false}
                        className={`${monoInputCls} resize-y`}
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* Existing secret keys when editing */}
              {editingServerId && editingSecretKeys.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10.5px] text-[var(--text-muted)]">
                    {zh
                      ? "已保存的机密键（点击切换是否删除；重新填写同名键可覆盖）："
                      : "Stored secret keys (click to toggle removal; re-enter above to rotate):"}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {editingSecretKeys.map((key) => {
                      const marked = removeSecretKeys.includes(key);
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() =>
                            setRemoveSecretKeys((prev) =>
                              prev.includes(key)
                                ? prev.filter((k) => k !== key)
                                : [...prev, key],
                            )
                          }
                          className={`prism-focus font-mono-num inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] ${
                            marked
                              ? "border-[var(--accent-rose)]/50 bg-[var(--accent-rose)]/10 text-[var(--accent-rose)] line-through"
                              : "border-[var(--accent-amber)]/40 bg-[var(--accent-amber)]/10 text-[var(--accent-amber)]"
                          }`}
                        >
                          <KeyRound size={9.5} aria-hidden="true" />
                          <span>{key}</span>
                          <span>{marked ? "✕" : "••••"}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {mcpFormError && (
                <div
                  role="alert"
                  data-testid="mcp-upsert-error"
                  className="rounded-md border border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/8 px-2.5 py-1.5 text-[11px] text-[var(--accent-rose)]"
                >
                  {mcpFormError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2">
                <Action
                  type="button"
                  onClick={() => {
                    setMcpDraft(DEFAULT_MCP_DRAFT);
                    setMcpFormOpen(false);
                    setEditingServer(null);
                  }}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  {zh ? "取消" : "Cancel"}
                </Action>
                <Action
                  type="submit"
                  data-testid="mcp-upsert-submit"
                  disabled={savingMcp || loadingMcp || !!mcpLoadError}
                  className="inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-3 py-1 text-[11px] font-medium text-[var(--btn-primary-fg)] disabled:opacity-50"
                >
                  {savingMcp && (
                    <Loader2 size={11.5} aria-hidden="true" className="animate-spin" />
                  )}
                  <span>
                    {editingServerId
                      ? zh
                        ? "保存变更"
                        : "Save Changes"
                      : zh
                        ? "添加服务器"
                        : "Add Server"}
                  </span>
                </Action>
              </div>
            </form>
          )}

          {/* Managed MCP Servers List */}
          {mcpLoadError ? (
            <p role="alert" className="break-words rounded-lg border border-[var(--accent-rose)]/30 p-3 text-[var(--accent-rose)]">
              {zh ? "无法加载 MCP 配置，请刷新重试。" : "Could not load MCP settings. Refresh to retry."} {mcpLoadError}
            </p>
          ) : servers.length > 0 ? (
            <ul data-testid="mcp-servers-list" className="space-y-2">
              {servers.map((srv) => {
                const testRes = testResults[srv.id];
                const isTesting = testingMcpId === srv.id;
                const isBusy = busyMcpId === srv.id;
                const endpointDisplay =
                  srv.transport === "stdio"
                    ? [srv.command ?? "", ...(srv.args ?? [])]
                        .filter(Boolean)
                        .join(" ")
                    : srv.url ?? "";

                return (
                  <li
                    key={srv.id}
                    data-testid={`mcp-row-${srv.id}`}
                    className={`rounded-lg border p-2.5 space-y-2 transition-colors ${
                      srv.enabled
                        ? "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 opacity-75"
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-[var(--text-primary)]">
                            {srv.name}
                          </span>
                          <span className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                            {srv.id}
                          </span>
                          <span className="inline-flex items-center gap-1 rounded border border-[var(--accent-sky)]/35 bg-[var(--accent-sky)]/10 px-1.5 py-px font-mono-num text-[10px] text-[var(--accent-sky)]">
                            {srv.transport === "stdio" ? (
                              <Terminal size={9.5} aria-hidden="true" />
                            ) : (
                              <Globe size={9.5} aria-hidden="true" />
                            )}
                            <span>{srv.transport}</span>
                          </span>
                          <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-px text-[10px] text-[var(--text-muted)]">
                            {srv.scope}
                          </span>
                          {!srv.enabled && (
                            <span className="rounded bg-[var(--bg-hover)] px-1.5 py-px text-[10px] text-[var(--text-muted)]">
                              {zh ? "已停用" : "disabled"}
                            </span>
                          )}
                        </div>

                        {srv.description && (
                          <p className="text-[11px] text-[var(--text-secondary)]">
                            {srv.description}
                          </p>
                        )}

                        {endpointDisplay && (
                          <div
                            className="font-mono-num truncate text-[10.5px] text-[var(--text-muted)]"
                            title={endpointDisplay}
                          >
                            {endpointDisplay}
                          </div>
                        )}

                        {srv.secretKeys && srv.secretKeys.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1 pt-0.5">
                            {srv.secretKeys.map((key) => (
                              <span
                                key={key}
                                className="font-mono-num inline-flex items-center gap-1 rounded border border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/10 px-1.5 py-px text-[10px] text-[var(--accent-amber)]"
                              >
                                <KeyRound size={9} aria-hidden="true" />
                                <span>{key}</span>
                                <span aria-hidden="true">••••</span>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          role="switch"
                          data-testid={`mcp-toggle-${srv.id}`}
                          aria-checked={srv.enabled}
                          aria-label={
                            zh
                              ? `切换 ${srv.name} 启用状态`
                              : `Toggle ${srv.name}`
                          }
                          disabled={!canMutate || isBusy}
                          onClick={() => void handleToggleMcp(srv)}
                          className={`prism-focus relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-45 ${
                            srv.enabled
                              ? "border-[var(--accent-emerald)]/60 bg-[var(--accent-emerald)]/80"
                              : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
                          }`}
                        >
                          <span
                            className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                              srv.enabled ? "translate-x-4" : "translate-x-0.5"
                            }`}
                          />
                        </button>

                        <Action
                          type="button"
                          data-testid={`mcp-test-${srv.id}`}
                          disabled={!canMutate || loadingMcp || testingMcpId !== null}
                          onClick={() => void handleTestMcp(srv)}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[10.5px] text-[var(--accent-emerald)] hover:bg-[var(--bg-hover)] disabled:opacity-45"
                        >
                          {isTesting ? (
                            <Loader2 size={11} aria-hidden="true" className="animate-spin" />
                          ) : (
                            <Play size={11} aria-hidden="true" />
                          )}
                          <span>{zh ? "测试" : "Test"}</span>
                        </Action>

                        <Action
                          type="button"
                          data-testid={`mcp-edit-${srv.id}`}
                          disabled={!canMutate || loadingMcp || isBusy}
                          aria-label={
                            zh ? `编辑 ${srv.name}` : `Edit ${srv.name}`
                          }
                          onClick={() => openEditMcpForm(srv)}
                          className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-45"
                        >
                          <Pencil size={11.5} aria-hidden="true" />
                        </Action>

                        <Action
                          type="button"
                          data-testid={`mcp-delete-${srv.id}`}
                          disabled={!canMutate || loadingMcp || isBusy}
                          aria-label={
                            zh ? `删除 ${srv.name}` : `Delete ${srv.name}`
                          }
                          aria-expanded={removal === srv}
                          onClick={() => setRemoval(removal === srv ? null : srv)}
                          className="rounded-md border border-[var(--accent-rose)]/35 p-1 text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/10 disabled:opacity-45"
                        >
                          <Trash2 size={11.5} aria-hidden="true" />
                        </Action>
                      </div>
                    </div>

                    {removal === srv && canMutate && !loadingMcp && (
                      <ConfirmRemoval
                        zh={zh}
                        message={zh
                          ? "将移除 " + srv.name + " 的 MCP 配置及其保存的密钥。"
                          : "Remove the MCP configuration for " + srv.name + " and its saved secrets?"}
                        cancel={() => setRemoval(null)}
                        confirm={() => { setRemoval(null); void handleDeleteMcp(srv); }}
                      />
                    )}

                    {/* Inline Test Result */}
                    {testRes && (
                      <div
                        data-testid={`mcp-test-result-${srv.id}`}
                        role="status"
                        aria-live="polite"
                        className={`rounded-md border px-2.5 py-1.5 text-[10.5px] space-y-1 ${
                          testRes.ok
                            ? "border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/8 text-[var(--accent-emerald)]"
                            : "border-[var(--accent-rose)]/35 bg-[var(--accent-rose)]/8 text-[var(--accent-rose)]"
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 font-mono-num">
                          <span className="inline-flex items-center gap-1 font-medium">
                            {testRes.ok ? (
                              <CheckCircle2 size={11.5} aria-hidden="true" />
                            ) : (
                              <XCircle size={11.5} aria-hidden="true" />
                            )}
                            <span>
                              {testRes.ok
                                ? zh
                                  ? `连通正常 · ${testRes.toolCount} 个工具`
                                  : `Healthy · ${testRes.toolCount} ${testRes.toolCount === 1 ? "tool" : "tools"}`
                                : testRes.error ||
                                  (zh ? "连接失败" : "Connection failed")}
                            </span>
                          </span>
                          <span>{testRes.latencyMs}ms</span>
                        </div>
                        {testRes.ok && testRes.tools.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {testRes.tools.slice(0, 12).map((tool) => (
                              <span
                                key={tool}
                                className="font-mono-num rounded bg-[var(--bg-canvas)] px-1.5 py-px text-[10px] text-[var(--text-secondary)]"
                              >
                                {tool}
                              </span>
                            ))}
                            {testRes.tools.length > 12 && (
                              <span className="font-mono-num text-[10px] text-[var(--text-muted)]">
                                +{testRes.tools.length - 12}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)]/40 px-3 py-4 text-center text-[11px] text-[var(--text-muted)]">
              {zh
                ? "暂无统一托管 MCP 服务器。点击「添加 MCP 服务器」配置 stdio 或 HTTP 服务，所有 Agent 后端将自动共享。"
                : "No managed MCP servers yet. Add a stdio or HTTP server to share it cleanly across all agent backends."}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
