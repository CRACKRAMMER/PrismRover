import { SwarmEditor, useTeamEditor } from "./SwarmEditor";
import { DraftLibrary } from "../automation/DesignDraft";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  ArrowUpRight,
  AtSign,
  ChevronDown,
  ChevronRight,
  Eye,
  GitBranch,
  GitMerge,
  ListTodo,
  Loader2,
  MessageSquare,
  Network,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Square,
  Users,
} from "lucide-react";
import type {
  AddSwarmMemberParams,
  SwarmBoardPostKind,
  SwarmMember,
  SwarmMemberState,
  SwarmMergeMemberResult,
  SwarmStatus,
  SwarmTask,
  SwarmTaskStatus,
} from "@prism-rover/protocol";
import { Action, Choice } from "@/components/ui/Controls";
import { useSwarmNavigation } from "./useSwarmNavigation";
import { emptyBoard } from "@/store/workspaceNavigation";
import "./swarm.css";
import SwarmMergePreview from "./SwarmMergePreview";
import { ModelField } from "@/components/ui/ModelPicker";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import {
  appendOrMergeBoardPost,
  canConfirmMerge,
  computeSwarmBudget,
  extractBoardMentions,
  formatCompactTokens,
  formatSwarmProviderLabel,
  formatSwarmTimestamp,
  insertMentionToken,
  isValidSwarmMemberName,
  partitionMergeQueue,
  segmentBoardTextWithMentions,
  summarizeMemberStates,
} from "./swarmView.logic";
import { useSwarmBoardFollow } from "./useSwarmBoardFollow";

const BASE_PROVIDERS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "codex", label: "Codex" },
  { id: "claude_code", label: "Claude Code" },
  { id: "api", label: "API" },
  { id: "opencode", label: "OpenCode" },
];

const TASK_STATUS_ORDER: Record<SwarmTaskStatus, number> = {
  in_progress: 0,
  review: 1,
  blocked: 2,
  claimed: 3,
  pending: 4,
  done: 5,
};

const INPUT_CLASS =
  "prism-focus w-full min-w-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)]";

const SELECT_CLASS = "w-full";

function statusTone(status: SwarmStatus): string {
  switch (status) {
    case "active":
      return "border-[var(--accent-sky)]/35 bg-[var(--accent-sky)]/10 text-[var(--accent-sky)]";
    case "paused":
      return "border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/10 text-[var(--accent-amber)]";
    case "completed":
      return "border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 text-[var(--accent-emerald)]";
    case "aborted":
      return "border-[var(--accent-rose)]/35 bg-[var(--accent-rose)]/10 text-[var(--accent-rose)]";
  }
}

function statusText(status: SwarmStatus, zh: boolean): string {
  switch (status) {
    case "active":
      return zh ? "运行中" : "Active";
    case "paused":
      return zh ? "已暂停" : "Paused";
    case "completed":
      return zh ? "已完成" : "Completed";
    case "aborted":
      return zh ? "已终止" : "Aborted";
  }
}

function memberStateMeta(
  state: SwarmMemberState,
  zh: boolean,
): { dotClass: string; label: string; badgeClass: string } {
  switch (state) {
    case "working":
      return {
        dotClass: "dot-working",
        label: zh ? "执行中" : "Working",
        badgeClass: "text-[var(--accent-sky)]",
      };
    case "waiting":
      return {
        dotClass: "bg-[var(--text-muted)]/60",
        label: zh ? "休眠 · 0 消耗" : "Waiting · 0-tok",
        badgeClass: "text-[var(--text-muted)]",
      };
    case "blocked":
      return {
        dotClass: "bg-[var(--accent-amber)]",
        label: zh ? "阻塞" : "Blocked",
        badgeClass: "text-[var(--accent-amber)]",
      };
    case "done":
      return {
        dotClass: "bg-[var(--accent-emerald)]",
        label: zh ? "完成" : "Done",
        badgeClass: "text-[var(--accent-emerald)]",
      };
    case "killed":
      return {
        dotClass: "bg-[var(--accent-rose)]",
        label: zh ? "已终止" : "Killed",
        badgeClass: "text-[var(--accent-rose)]",
      };
  }
}

function boardKindMeta(
  kind: SwarmBoardPostKind,
  zh: boolean,
): { label: string; cls: string } {
  switch (kind) {
    case "brief":
      return {
        label: zh ? "任务简报" : "brief",
        cls: "border-[var(--accent-violet)]/35 bg-[var(--accent-violet)]/10 text-[var(--accent-violet)]",
      };
    case "task":
      return {
        label: zh ? "任务" : "task",
        cls: "border-[var(--accent-sky)]/35 bg-[var(--accent-sky)]/10 text-[var(--accent-sky)]",
      };
    case "review":
      return {
        label: zh ? "评审" : "review",
        cls: "border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/10 text-[var(--accent-amber)]",
      };
    case "merge_request":
      return {
        label: zh ? "合并请求" : "merge_request",
        cls: "border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 text-[var(--accent-emerald)]",
      };
    case "system":
      return {
        label: zh ? "系统" : "system",
        cls: "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]",
      };
    case "post":
    default:
      return {
        label: zh ? "留言" : "post",
        cls: "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]",
      };
  }
}

function taskStatusMeta(
  status: SwarmTaskStatus,
  zh: boolean,
): { label: string; cls: string } {
  switch (status) {
    case "pending":
      return {
        label: zh ? "待认领" : "pending",
        cls: "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]",
      };
    case "claimed":
      return {
        label: zh ? "已认领" : "claimed",
        cls: "border-[var(--accent-violet)]/35 bg-[var(--accent-violet)]/10 text-[var(--accent-violet)]",
      };
    case "in_progress":
      return {
        label: zh ? "进行中" : "in_progress",
        cls: "border-[var(--accent-sky)]/35 bg-[var(--accent-sky)]/10 text-[var(--accent-sky)]",
      };
    case "review":
      return {
        label: zh ? "待评审" : "review",
        cls: "border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/10 text-[var(--accent-amber)]",
      };
    case "done":
      return {
        label: zh ? "已完成" : "done",
        cls: "border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 text-[var(--accent-emerald)]",
      };
    case "blocked":
      return {
        label: zh ? "已阻塞" : "blocked",
        cls: "border-[var(--accent-rose)]/35 bg-[var(--accent-rose)]/10 text-[var(--accent-rose)]",
      };
  }
}

function mergeStatusMeta(
  status: SwarmMember["mergeStatus"],
  zh: boolean,
): { label: string; cls: string } {
  switch (status) {
    case "merged":
      return {
        label: zh ? "已合并" : "merged",
        cls: "border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 text-[var(--accent-emerald)]",
      };
    case "ready":
      return {
        label: zh ? "就绪" : "ready",
        cls: "border-[var(--accent-sky)]/35 bg-[var(--accent-sky)]/10 text-[var(--accent-sky)]",
      };
    case "abort_failed":
    case "conflict":
      return {
        label: status === "abort_failed" ? (zh ? "需人工检查" : "inspect Git") : (zh ? "冲突" : "conflict"),
        cls: "border-[var(--accent-rose)]/35 bg-[var(--accent-rose)]/10 text-[var(--accent-rose)]",
      };
    default:
      return {
        label: zh ? "开发中" : "worktree",
        cls: "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]",
      };
  }
}

export function SwarmView() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const readOnly = useWorkbenchStore((s) => s.access === "view");
  const transport = useWorkbenchStore((s) => s.transport);
  const agents = useWorkbenchStore((s) => s.agents);
  const apiProfiles = useWorkbenchStore((s) => s.apiProfiles);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const formUid = useId();
  const boardInputRef = useRef<HTMLTextAreaElement>(null);
  const {
    useNav, focus, swarms, setSwarms, loadingList, loadingSnapshot, loadFailed,
    snapshot, setSnapshot, loadSnapshot, refreshSwarms, selectSwarm, isCurrent,
  } = useSwarmNavigation();
  const activeSwarmId = focus.id;
  const [pane, setPane] = useState<"members" | "board" | "merge">("board");
  const [stopping, setStopping] = useState("");
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [openingThreadId, setOpeningThreadId] = useState<string | null>(null);

  const editor = useTeamEditor();

  // Add Member inline form state
  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [addingMember, setAddingMember] = useState(false);
  const [newMemberName, setNewMemberName] = useState("");
  const [newMemberRole, setNewMemberRole] = useState("Specialist");
  const [newMemberProvider, setNewMemberProvider] = useState("codex");
  const [newMemberModel, setNewMemberModel] = useState("");
  const [newMemberProfileId, setNewMemberProfileId] = useState("");
  const [newMemberWorkspaceMode, setNewMemberWorkspaceMode] = useState<"worktree" | "inherit">(
    "worktree",
  );
  const [newMemberBrief, setNewMemberBrief] = useState("");
  const [addMemberError, setAddMemberError] = useState("");

  // Board composer state
  const boardState = useNav(s => s.boards.get(activeSwarmId));
  const { text: boardDraft, kind: boardKind } = boardState?.draft ?? emptyBoard;
  const postingBoard = !!boardState?.sending;
  const { edit: editBoard, claim: claimPost, settle: settlePost } = useNav.getState();

  // Task ledger state
  const [tasksExpanded, setTasksExpanded] = useState(false);
  const [addTaskOpen, setAddTaskOpen] = useState(false);
  const [savingTask, setSavingTask] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [newTaskDescription, setNewTaskDescription] = useState("");
  const [newTaskOwner, setNewTaskOwner] = useState("");
  const [newTaskStatus, setNewTaskStatus] = useState<SwarmTaskStatus>("pending");
  const [updatingTaskId, setUpdatingTaskId] = useState<string | null>(null);

  // Merge readiness queue state
  const [mergeBusy, setMergeBusy] = useState<Record<string, "preview" | "confirm">>({});
  const [mergeErrors, setMergeErrors] = useState<Record<string, string>>({});
  const [mergeResults, setMergeResults] = useState<Record<string, SwarmMergeMemberResult>>({});

  useEffect(() => {
    setMergeResults({});
    setMergeErrors({});
    setPane("board");
    setStopping("");
    setAddMemberOpen(false);
    setNewMemberName("");
    setNewMemberBrief("");
    setAddMemberError("");
    setAddTaskOpen(false);
    setNewTaskTitle("");
    setNewTaskDescription("");
    setNewTaskOwner("");
    setNewTaskStatus("pending");
  }, [focus]);

  const providerOptions = useMemo(() => {
    const out: Array<{ id: string; label: string }> = [...BASE_PROVIDERS];
    const seen = new Set(out.map((p) => p.id));
    for (const a of agents) {
      if (!seen.has(a.id)) {
        seen.add(a.id);
        out.push({ id: a.id, label: a.label || formatSwarmProviderLabel(a.id) });
      }
    }
    return out;
  }, [agents]);

  const handleOpenMemberThread = async (member: SwarmMember) => {
    if (!member.threadId || openingThreadId) return;
    setOpeningThreadId(member.threadId);
    try {
      const state = useWorkbenchStore.getState();
      const existing = state.threads.find((t) => t.id === member.threadId);
      if (existing) {
        await state.selectThread(member.threadId);
        return;
      }
      try {
        const res = await state.transport.call("thread.get", {
          threadId: member.threadId,
        });
        if (res?.thread) {
          useWorkbenchStore.setState((s) => ({
            threads: s.threads.some((t) => t.id === res.thread.id)
              ? s.threads
              : [...s.threads, res.thread],
            workspaceView: "chat",
            activeThreadId: res.thread.id,
            activeWorktreeId: res.thread.worktreeId || s.activeWorktreeId,
            checkpointDiffView: null,
            mobileDrawerOpen: false,
            mobileTab: "chat",
          }));
          await useWorkbenchStore.getState().loadThread(res.thread.id);
          return;
        }
      } catch {
        // Fallback below if thread.get fails.
      }
      useWorkbenchStore.setState({
        workspaceView: "chat",
        activeThreadId: member.threadId,
        activeWorktreeId: member.worktreeId || state.activeWorktreeId,
        checkpointDiffView: null,
        mobileDrawerOpen: false,
        mobileTab: "chat",
      });
      await useWorkbenchStore.getState().loadThread(member.threadId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setOpeningThreadId(null);
    }
  };

  const handleLifecycleAction = async (action: "pause" | "resume" | "abort") => {
    if (!snapshot || !isCurrent() || readOnly || lifecycleBusy) return;
    setLifecycleBusy(true);
    const swarmId = snapshot.session.id;
    try {
      if (action === "pause") {
        const res = await transport.call("swarm.pause", { swarmId });
        setSnapshot((prev) =>
          prev && prev.session.id === swarmId ? { ...prev, session: res.swarm } : prev,
        );
        setSwarms((prev) =>
          prev.map((s) => (s.id === swarmId ? res.swarm : s)),
        );
        showToast(zh ? "协同已暂停" : "Swarm paused", "info");
      } else if (action === "resume") {
        const res = await transport.call("swarm.resume", { swarmId });
        setSnapshot((prev) =>
          prev && prev.session.id === swarmId ? { ...prev, session: res.swarm } : prev,
        );
        setSwarms((prev) =>
          prev.map((s) => (s.id === swarmId ? res.swarm : s)),
        );
        showToast(zh ? "协同已恢复" : "Swarm resumed", "success");
      } else {
        const res = await transport.call("swarm.abort", { swarmId });
        setSnapshot((prev) =>
          prev && prev.session.id === swarmId ? { ...prev, session: res.swarm } : prev,
        );
        setSwarms((prev) =>
          prev.map((s) => (s.id === swarmId ? res.swarm : s)),
        );
        const count = res.cancelledThreadIds?.length ?? 0;
        showToast(
          zh
            ? `已终止协作组（请求停止 ${count} 个活跃线程）`
            : `Swarm aborted (${count} active thread${count === 1 ? "" : "s"} cancelled)`,
          "info",
        );
        await loadSnapshot(swarmId);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLifecycleBusy(false);
    }
  };

  const handleAddMember = async (e: FormEvent) => {
    e.preventDefault();
    if (!snapshot || !isCurrent() || readOnly || addingMember) return;
    const cleanName = newMemberName.trim();
    if (!isValidSwarmMemberName(cleanName)) {
      setAddMemberError(
        zh
          ? "代号须为 1–24 位小写字母、数字、- 或 _（不能为 all）"
          : "Name must match [a-z0-9][a-z0-9_-]{0,23} and cannot be 'all'.",
      );
      return;
    }
    if (snapshot.members.some((m) => m.name.toLowerCase() === cleanName)) {
      setAddMemberError(
        zh ? `成员 @${cleanName} 已存在` : `Member @${cleanName} already exists.`,
      );
      return;
    }
    if (!newMemberProvider.trim()) {
      setAddMemberError(zh ? "请选择执行引擎" : "Provider is required.");
      return;
    }

    setAddMemberError("");
    setAddingMember(true);
    try {
      const params: AddSwarmMemberParams = {
        swarmId: snapshot.session.id,
        name: cleanName,
        role: newMemberRole.trim() || "Worker",
        provider: newMemberProvider.trim(),
        model: newMemberModel.trim() || undefined,
        profileId:
          newMemberProvider === "api" && newMemberProfileId.trim()
            ? newMemberProfileId.trim()
            : undefined,
        workspaceMode: newMemberWorkspaceMode,
        brief: newMemberBrief.trim() || undefined,
      };
      const res = await transport.call("swarm.addMember", params);
      if (!isCurrent()) return;
      setSnapshot(res.swarm);
      setAddMemberOpen(false);
      setNewMemberName("");
      setNewMemberBrief("");
      showToast(
        zh ? `已加入成员 @${res.member.name}` : `Added member @${res.member.name}`,
        "success",
      );
    } catch (err) {
      if (!isCurrent()) return;
      setAddMemberError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddingMember(false);
    }
  };

  const submitBoardPost = async () => {
    if (!snapshot || readOnly || !isCurrent()) return;
    const sent = claimPost(activeSwarmId);
    if (!sent) return;
    try {
      const res = await transport.call("swarm.post", {
        swarmId: snapshot.session.id,
        fromMember: "user",
        kind: sent.kind,
        text: sent.text.trim(),
      });
      setSnapshot((prev) =>
        prev && prev.session.id === snapshot.session.id
          ? { ...prev, board: appendOrMergeBoardPost(prev.board, res.post) }
          : prev,
      );
      settlePost(activeSwarmId, sent, true);
      if (!isCurrent()) return;
      requestAnimationFrame(() => {
        if (!isCurrent()) return;
        boardFollow.follow();
      });
      if (res.wokenMembers?.length) {
        const mentionsList = res.wokenMembers.map((m) => `@${m}`).join(", ");
        showToast(
          zh ? `已唤醒 ${mentionsList}` : `Woke ${mentionsList}`,
          "info",
        );
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
      settlePost(activeSwarmId, sent, false);
    }
  };

  const handleBoardFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitBoardPost();
  };

  // IME-safe Enter-to-submit (guards native isComposing and WebKit keyCode === 229)
  const handleBoardKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      void submitBoardPost();
    }
  };

  const handleMentionPillClick = (handle: string) => {
    editBoard(activeSwarmId, {text: insertMentionToken(boardDraft, handle)});
    setPane("board");
    requestAnimationFrame(() => {
      boardInputRef.current?.focus();
    });
  };

  const handleAddTask = async (e: FormEvent) => {
    e.preventDefault();
    if (!snapshot || !isCurrent() || readOnly || savingTask) return;
    if (!newTaskTitle.trim()) return;

    setSavingTask(true);
    try {
      const res = await transport.call("swarm.upsertTask", {
        swarmId: snapshot.session.id,
        title: newTaskTitle.trim(),
        description: newTaskDescription.trim() || undefined,
        status: newTaskStatus,
        ownerMember: newTaskOwner || undefined,
      });
      setSnapshot((prev) => {
        if (!prev || prev.session.id !== snapshot.session.id) return prev;
        const exists = prev.tasks.some((t) => t.id === res.task.id);
        return {
          ...prev,
          tasks: exists
            ? prev.tasks.map((t) => (t.id === res.task.id ? res.task : t))
            : [...prev.tasks, res.task],
        };
      });
      if (!isCurrent()) return;
      setNewTaskTitle("");
      setNewTaskDescription("");
      setNewTaskOwner("");
      setNewTaskStatus("pending");
      setAddTaskOpen(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSavingTask(false);
    }
  };

  const handleTaskStatusChange = async (
    task: SwarmTask,
    nextStatus: SwarmTaskStatus,
  ) => {
    if (!snapshot || !isCurrent() || readOnly || updatingTaskId) return;
    setUpdatingTaskId(task.id);
    try {
      const res = await transport.call("swarm.upsertTask", {
        swarmId: snapshot.session.id,
        id: task.id,
        title: task.title,
        description: task.description,
        status: nextStatus,
        ownerMember: task.ownerMember,
        dependsOn: task.dependsOn,
        resultSummary: task.resultSummary,
      });
      setSnapshot((prev) =>
        prev && prev.session.id === snapshot.session.id
          ? {
              ...prev,
              tasks: prev.tasks.map((t) => (t.id === res.task.id ? res.task : t)),
            }
          : prev,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setUpdatingTaskId(null);
    }
  };

  const handleMergeMember = async (
    member: SwarmMember,
    confirmed: boolean,
  ) => {
    if (!snapshot || readOnly || mergeBusy[member.id] || !isCurrent()) return;
    const preview = mergeResults[member.id];
    if (confirmed && !canConfirmMerge(preview)) return;
    setMergeErrors((prev) => ({ ...prev, [member.id]: "" }));
    setMergeBusy((prev) => ({
      ...prev,
      [member.id]: confirmed ? "confirm" : "preview",
    }));
    try {
      const res = await transport.call("swarm.mergeMember", {
        swarmId: snapshot.session.id,
        memberId: member.id,
        confirmed,
        previewRevision: confirmed ? preview.previewRevision : undefined,
      });
      if (!isCurrent()) return;
      setMergeResults((prev) => ({ ...prev, [member.id]: res }));
      if (confirmed) {
        if (res.merged) {
          const shaText = res.commitSha ? ` (${res.commitSha.slice(0, 8)})` : "";
          showToast(
            zh
              ? `已合并 @${member.name} 到 ${res.targetBranch}${shaText}`
              : `Merged @${member.name} into ${res.targetBranch}${shaText}`,
            "success",
          );
        } else {
          showToast(
            res.message ||
              (zh
                ? `合并 @${member.name} 未完成，请检查工作区`
                : `Merge for @${member.name} did not complete. Check the worktree.`),
            "error",
          );
        }
        await loadSnapshot(snapshot.session.id);
      }
    } catch (err) {
      if (!isCurrent()) return;
      setMergeResults((prev) => {
        const next = { ...prev };
        delete next[member.id];
        return next;
      });
      const reason = err instanceof Error ? err.message : String(err);
      const text = reason.includes("Merge preview expired")
        ? zh ? "预览已过期，请重新预览两个分支。" : "Preview expired. Review both branches again."
        : confirmed
          ? (zh ? "请先核对 Git 状态，再重新预览。" : "Check Git status before previewing again. ") + reason
          : reason;
      setMergeErrors((prev) => ({ ...prev, [member.id]: text }));
    } finally {
      setMergeBusy((prev) => {
        const next = { ...prev };
        delete next[member.id];
        return next;
      });
    }
  };

  const session = snapshot?.session ?? null;
  const closed = session?.status === "completed" || session?.status === "aborted";
  const members = useMemo(() => snapshot?.members ?? [], [snapshot]);
  const board = useMemo(() => snapshot?.board ?? [], [snapshot]);
  const boardFollow = useSwarmBoardFollow(session?.id, board.at(-1)?.seq, pane);
  const tasks = useMemo(() => {
    const raw = snapshot?.tasks ?? [];
    return [...raw].sort(
      (a, b) =>
        (TASK_STATUS_ORDER[a.status] ?? 99) - (TASK_STATUS_ORDER[b.status] ?? 99),
    );
  }, [snapshot]);

  const budget = useMemo(
    () => (session ? computeSwarmBudget(session) : null),
    [session],
  );
  const memberCounts = useMemo(() => summarizeMemberStates(members), [members]);
  const mergeQueue = useMemo(() => partitionMergeQueue(members), [members]);
  const pendingDraftMentions = useMemo(
    () => extractBoardMentions(boardDraft),
    [boardDraft],
  );

  const renderMergeCard = (member: SwarmMember) => {
    const preview = mergeResults[member.id];
    const busyMode = mergeBusy[member.id];
    const mMeta = mergeStatusMeta(member.mergeStatus, zh);
    const isMerged = member.mergeStatus === "merged" || Boolean(preview?.merged);
    const stMeta = memberStateMeta(member.state, zh);

    return (
      <li
        key={member.id}
        className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                aria-hidden="true"
                className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${stMeta.dotClass}`}
              />
              <span className="font-mono-num truncate text-[12px] font-semibold text-[var(--text-primary)]">
                @{member.name}
              </span>
              <span className="font-mono-num rounded bg-[var(--bg-elevated)] px-1.5 py-px text-[10px] text-[var(--text-secondary)]">
                {formatSwarmProviderLabel(member.provider)}
              </span>
            </div>
            <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
              {member.role}
            </div>
          </div>
          <span
            className={`shrink-0 rounded-md border px-1.5 py-px font-mono-num text-[10px] font-medium ${mMeta.cls}`}
          >
            {mMeta.label}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Action
            type="button"
            disabled={readOnly || Boolean(busyMode)}
            title={readOnly ? (zh ? "预览需要控制权限" : "Control permission required") : undefined}
            onClick={() => void handleMergeMember(member, false)}
            data-testid={`swarm-merge-preview-${member.name}`}
            className="prism-focus inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[10.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            {busyMode === "preview" ? (
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            ) : (
              <Eye className="h-3 w-3" aria-hidden="true" />
            )}
            <span>{zh ? "预览 Diff" : "Preview Diff"}</span>
          </Action>

          {!isMerged && !readOnly && canConfirmMerge(preview) && (
            <Action
              type="button"
              disabled={Boolean(busyMode)}
              onClick={() => void handleMergeMember(member, true)}
              data-testid={`swarm-merge-confirm-${member.name}`}
              className="prism-focus inline-flex h-6 items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-2 text-[10.5px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90 disabled:opacity-50"
            >
              {busyMode === "confirm" ? (
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              ) : (
                <GitMerge className="h-3 w-3" aria-hidden="true" />
              )}
              <span>{zh ? "确认合并" : "Confirm Merge"}</span>
            </Action>
          )}
        </div>

        {mergeErrors[member.id] && (
          <p role="alert" className="text-xs break-words text-[var(--accent-amber)]">
            {mergeErrors[member.id]}
          </p>
        )}
        {preview && <SwarmMergePreview preview={preview} zh={zh} />}
      </li>
    );
  };

  if(editor.value) return <SwarmEditor shelf={editor} d={editor.value} created={({session})=>{
    selectSwarm(session.id);
    setSwarms(prev=>[session,...prev.filter(s=>s.id!==session.id)]);
    void useWorkbenchStore.getState().refreshDesk();
  }}/>;
  return (
    <section
      data-testid="swarm-workspace"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]"
    >
      {editor.items.length>0&&<div className="team-shelf auto-column"><DraftLibrary ui={editor.ui} items={editor.items}/></div>}
      {swarms.length>0&&<>
      <header className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 sm:px-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Network
            className="h-3.5 w-3.5 shrink-0 text-[var(--accent-sky)]"
            aria-hidden="true"
          />
          <h1 className="shrink-0 text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">
            {zh ? "多框架协同" : "Swarm"}
          </h1>

          {swarms.length > 0 && (
            <div className="min-w-0 max-w-[240px]">
              <label htmlFor={`${formUid}-swarm-select`} className="sr-only">
                {zh ? "选择协同会话" : "Select Swarm session"}
              </label>
              <Choice
                aria-label={zh ? "选择协同会话" : "Select Swarm session"}
                id={`${formUid}-swarm-select`}
                data-testid="swarm-selector"
                value={activeSwarmId}
                onChange={(e) => selectSwarm(e.target.value)}
                className="min-w-0"
              >
                {swarms.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title} ({statusText(s.status, zh)})
                  </option>
                ))}
              </Choice>
            </div>
          )}

          {session && (
            <span
              className={`inline-flex items-center rounded-md border px-1.5 py-px text-[10px] font-semibold ${statusTone(session.status)}`}
            >
              {statusText(session.status, zh)}
            </span>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Action
            type="button"
            title={zh ? "刷新协同状态" : "Refresh swarms"}
            aria-label={zh ? "刷新协同状态" : "Refresh swarms"}
            onClick={() => void refreshSwarms()}
            className="prism-focus flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loadingList || loadingSnapshot ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
          </Action>

          {session && !readOnly && (
            <>
              {session.status === "paused" ? (
                <Action
                  type="button"
                  disabled={lifecycleBusy || budget?.budgetExhausted}
                  onClick={() => void handleLifecycleAction("resume")}
                  data-testid="swarm-resume-btn"
                  className="prism-focus inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--accent-emerald)]/40 bg-[var(--bg-surface)] px-2 text-[11.5px] font-medium text-[var(--accent-emerald)] hover:bg-[var(--bg-hover)] disabled:opacity-45"
                >
                  <Play className="h-3 w-3" aria-hidden="true" />
                  <span>{zh ? "恢复" : "Resume"}</span>
                </Action>
              ) : (
                <Action
                  type="button"
                  disabled={
                    lifecycleBusy ||
                    session.status === "aborted" ||
                    session.status === "completed"
                  }
                  onClick={() => void handleLifecycleAction("pause")}
                  data-testid="swarm-pause-btn"
                  className="prism-focus inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45"
                >
                  <Pause className="h-3 w-3" aria-hidden="true" />
                  <span>{zh ? "暂停" : "Pause"}</span>
                </Action>
              )}

              <Action
                type="button"
                disabled={
                  lifecycleBusy ||
                  session.status === "aborted" ||
                  session.status === "completed"
                }
                aria-expanded={stopping===activeSwarmId}
                onClick={() => setStopping(stopping ? "" : activeSwarmId)}
                data-testid="swarm-abort-btn"
                className="prism-focus inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--accent-rose)]/45 bg-[var(--bg-surface)] px-2 text-[11.5px] font-medium text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/10 disabled:opacity-45"
              >
                <Square className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
                <span>{zh ? "终止协作" : "Abort All"}</span>
              </Action>
            </>
          )}

        </div>
      </header>

      {session && !readOnly && !closed && stopping === session.id && (
        <section data-testid="swarm-confirm-stop" aria-label={zh ? "终止协作" : "Stop swarm"}
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-xs"
          onKeyDown={e => {if (e.key === "Escape") setStopping("");}}>
          <p role="alert" className="break-all">
            <strong><bdi>{session.title}</bdi></strong>
            {zh ? " 的成员将停止执行。会话和文件保留，无法恢复协作。" : " will stop running. Chats and files are kept. This swarm cannot resume."}
          </p>
          <div className="flex items-center gap-2">
            <Action type="button" disabled={lifecycleBusy} className="prism-focus rounded px-2 py-2"
              onClick={() => setStopping("")}>{zh ? "取消" : "Cancel"}</Action>
            <Action type="button" disabled={lifecycleBusy} className="prism-focus rounded-md border border-[var(--accent-rose)] px-2 py-2 text-[var(--accent-rose)]"
              onClick={() => {setStopping("");void handleLifecycleAction("abort");}}>{zh ? "终止此协作组" : "Stop this swarm"}</Action>
          </div>
        </section>
      )}
      {/* Goal & Global Budget Sub-bar */}
      {session && budget && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 px-3 py-1.5 sm:px-4">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <span className="font-mono-num inline-flex shrink-0 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-code)] px-1.5 py-px text-[10.5px] text-[var(--text-secondary)]">
              <GitBranch className="h-3 w-3 text-[var(--text-muted)]" aria-hidden="true" />
              <span>{session.targetBranch}</span>
            </span>
            <p className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--text-secondary)]">
              {session.goal}
            </p>
          </div>

          <div
            data-testid="swarm-budget-meter"
            className="flex shrink-0 flex-wrap items-center gap-3 text-[11px]"
          >
            <div className="flex items-center gap-1.5">
              <span className="text-[var(--text-muted)]">
                {zh ? "轮次" : "Turns"}
              </span>
              <div className="h-1.5 w-16 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                <div
                  className={`h-full rounded-full transition-[width] ${
                    budget.turnsPct >= 95
                      ? "bg-[var(--accent-rose)]"
                      : budget.turnsPct >= 75
                        ? "bg-[var(--accent-amber)]"
                        : "bg-[var(--accent-sky)]"
                  }`}
                  style={{ width: `${budget.turnsPct}%` }}
                />
              </div>
              <span className="font-mono-num font-medium text-[var(--text-primary)]">
                {budget.turnsLabel}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <span className="text-[var(--text-muted)]">Tokens</span>
              <div className="h-1.5 w-16 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                <div
                  className={`h-full rounded-full transition-[width] ${
                    budget.tokensPct >= 95
                      ? "bg-[var(--accent-rose)]"
                      : budget.tokensPct >= 75
                        ? "bg-[var(--accent-amber)]"
                        : "bg-[var(--accent-violet)]"
                  }`}
                  style={{ width: `${budget.tokensPct}%` }}
                />
              </div>
              <span className="font-mono-num font-medium text-[var(--text-primary)]">
                {budget.tokensLabel}
              </span>
            </div>

            {budget.budgetExhausted && (
              <span className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/10 px-1.5 py-px text-[10px] font-semibold text-[var(--accent-rose)]">
                <ShieldAlert className="h-3 w-3" aria-hidden="true" />
                <span>{zh ? "预算已耗尽" : "Budget Exhausted"}</span>
              </span>
            )}
          </div>
        </div>
      )}

      </>}
      {/* Main Content: Empty State or 3-Pane Collaborative Workspace */}
      {!snapshot && (loadingList || loadingSnapshot || activeSwarmId || loadFailed) ? (
        <div className="flex flex-1 items-center justify-center" role="status">
          {!loadingList && !loadingSnapshot && loadFailed
            ? <Action onClick={() => void refreshSwarms()}>{zh ? "无法加载协作组，重试" : "Unable to load swarm. Retry"}</Action>
            : <Loader2 className="animate-spin" aria-label={zh ? "正在加载" : "Loading"} />}
        </div>
      ) : !snapshot ? (
        <div className="orchestration-scroll">
          <div className="activity-empty auto-column">
            <Network size={23}/>
            <strong>{zh?"开始第一次团队协作":"Start a Swarm"}</strong>
            <p>{zh?"让不同助手围绕同一目标分工，按成员查看进度并审查成果。":"Share a goal, track assignments and review each member’s results."}</p>
            {!readOnly && (
              <div className="pt-1">
                <Action
                  type="button"
                  onClick={editor.begin}
                  className="prism-focus inline-flex items-center gap-1.5 rounded-lg bg-[var(--btn-primary-bg)] px-3.5 py-1.5 text-[12px] font-semibold text-[var(--btn-primary-fg)]"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{zh ? "创建第一个 Swarm" : "Create First Swarm"}</span>
                </Action>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="swarm-panes" data-pane={pane}>
          <nav aria-label={zh ? "协作视图" : "Swarm sections"}>
            {(["members","board","merge"] as const).map((name, index) => (
              <Action key={name} type="button" aria-pressed={pane === name} onClick={()=>setPane(name)}>
                {(zh ? ["成员","留言板","合并"] : ["Members","Board","Merge"])[index]}
                <span>{[members.length, board.length, mergeQueue.readyToMerge.length][index]}</span>
              </Action>
            ))}
          </nav>
          {/* LEFT PANE — Member Roster */}
          <aside
            data-panel="members"
            aria-label={zh ? "协同成员列表" : "Swarm member roster"}
            className="flex min-h-0 min-w-0 flex-col border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/45 lg:border-r lg:border-b-0"
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <Users
                  className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                  aria-hidden="true"
                />
                <h2 className="truncate text-[12px] font-semibold text-[var(--text-primary)]">
                  {zh ? "成员列表" : "Roster"}
                </h2>
                <span className="font-mono-num rounded bg-[var(--bg-elevated)] px-1.5 py-px text-[10px] text-[var(--text-secondary)]">
                  {members.length}
                </span>
              </div>

              {!readOnly && !closed && (
                <Action
                  type="button"
                  aria-expanded={addMemberOpen}
                  onClick={() => setAddMemberOpen((v) => !v)}
                  data-testid="swarm-add-member-toggle"
                  className="prism-focus inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Plus className="h-3 w-3" aria-hidden="true" />
                  <span>{zh ? "添加成员" : "Add Member"}</span>
                </Action>
              )}
            </div>

            {/* State summary bar */}
            <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] px-3 py-1.5 font-mono-num text-[10px] text-[var(--text-muted)]">
              <span className="text-[var(--accent-sky)]">
                {memberCounts.working} {zh ? "运行" : "work"}
              </span>
              <span>·</span>
              <span>
                {memberCounts.waiting} {zh ? "休眠" : "wait"}
              </span>
              {memberCounts.blocked > 0 && (
                <>
                  <span>·</span>
                  <span className="text-[var(--accent-amber)]">
                    {memberCounts.blocked} {zh ? "阻塞" : "blk"}
                  </span>
                </>
              )}
              <span>·</span>
              <span className="text-[var(--accent-emerald)]">
                {memberCounts.done} {zh ? "完成" : "done"}
              </span>
              {memberCounts.killed > 0 && (
                <>
                  <span>·</span>
                  <span className="text-[var(--accent-rose)]">
                    {memberCounts.killed} {zh ? "终止" : "kill"}
                  </span>
                </>
              )}
            </div>

            {/* Inline Add Member Form */}
            {addMemberOpen && !readOnly && !closed && (
              <form
                onSubmit={handleAddMember}
                className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
              >
                <div className="text-[11px] font-semibold text-[var(--text-primary)]">
                  {zh ? "动态加入成员" : "Add Member to Swarm"}
                </div>
                {addMemberError && (
                  <div
                    role="alert"
                    className="rounded-md border border-[var(--accent-rose)]/35 bg-[var(--accent-rose)]/8 px-2 py-1 text-[10.5px] text-[var(--accent-rose)]"
                  >
                    {addMemberError}
                  </div>
                )}
                <div className="grid grid-cols-2 gap-1.5">
                  <div className="space-y-0.5">
                    <label
                      htmlFor={`${formUid}-am-name`}
                      className="block text-[10.5px] text-[var(--text-secondary)]"
                    >
                      {zh ? "代号 *" : "Handle *"}
                    </label>
                    <input
                      id={`${formUid}-am-name`}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={newMemberName}
                      onChange={(e) => {
                        setNewMemberName(e.target.value);
                        setAddMemberError("");
                      }}
                      placeholder="qa-tester"
                      className={`${INPUT_CLASS} font-mono-num`}
                    />
                  </div>
                  <div className="space-y-0.5">
                    <label
                      htmlFor={`${formUid}-am-role`}
                      className="block text-[10.5px] text-[var(--text-secondary)]"
                    >
                      {zh ? "职责" : "Role"}
                    </label>
                    <input
                      id={`${formUid}-am-role`}
                      value={newMemberRole}
                      onChange={(e) => setNewMemberRole(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <div className="space-y-0.5">
                    <label
                      htmlFor={`${formUid}-am-provider`}
                      className="block text-[10.5px] text-[var(--text-secondary)]"
                    >
                      {zh ? "框架" : "Framework"}
                    </label>
                    <Choice
                      aria-label={zh ? "新增成员框架" : "New member framework"}
                      id={`${formUid}-am-provider`}
                      value={newMemberProvider}
                      onChange={(e) => {
                        const next = e.target.value;
                        setNewMemberProvider(next);
                        if (next === "api") {
                          const firstProf =
                            apiProfiles.find((p) => p.id === newMemberProfileId) ??
                            apiProfiles[0];
                          setNewMemberProfileId(firstProf?.id ?? "");
                          setNewMemberModel(firstProf?.model ?? "");
                        } else {
                          setNewMemberProfileId("");
                          setNewMemberModel("");
                        }
                      }}
                      className={SELECT_CLASS}
                    >
                      {providerOptions.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </Choice>
                  </div>
                  <div className="space-y-0.5">
                    <label
                      htmlFor={`${formUid}-am-mode`}
                      className="block text-[10.5px] text-[var(--text-secondary)]"
                    >
                      {zh ? "工作区" : "Workspace"}
                    </label>
                    <Choice
                      aria-label={zh ? "新增成员工作区" : "New member workspace"}
                      id={`${formUid}-am-mode`}
                      value={newMemberWorkspaceMode}
                      onChange={(e) =>
                        setNewMemberWorkspaceMode(
                          e.target.value as "worktree" | "inherit",
                        )
                      }
                      className={SELECT_CLASS}
                    >
                      <option value="worktree">worktree</option>
                      <option value="inherit">inherit</option>
                    </Choice>
                  </div>
                </div>
                {newMemberProvider === "api" && apiProfiles.length > 0 && (
                  <div className="space-y-0.5">
                    <label
                      htmlFor={`${formUid}-am-profile`}
                      className="block text-[10.5px] text-[var(--text-secondary)]"
                    >
                      API Profile
                    </label>
                    <Choice
                      aria-label={zh ? "新增成员 API 配置" : "New member API profile"}
                      id={`${formUid}-am-profile`}
                      value={newMemberProfileId}
                      onChange={(e) => {
                        const pid = e.target.value;
                        setNewMemberProfileId(pid);
                        const prof = apiProfiles.find((p) => p.id === pid);
                        setNewMemberModel(prof?.model ?? "");
                      }}
                      className={SELECT_CLASS}
                    >
                      <option value="">{zh ? "全部配置" : "Any profile"}</option>
                      {apiProfiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                          {p.model ? ` · ${p.model}` : ""}
                        </option>
                      ))}
                    </Choice>
                  </div>
                )}
                <div className="space-y-0.5">
                  <span className="block text-[10.5px] text-[var(--text-secondary)]">
                    {zh ? "模型（可选）" : "Model (optional)"}
                  </span>
                  <ModelField
                    provider={newMemberProvider}
                    filterProfileId={
                      newMemberProvider === "api"
                        ? newMemberProfileId || undefined
                        : undefined
                    }
                    value={{
                      model: newMemberModel || undefined,
                      profileId:
                        newMemberProvider === "api"
                          ? newMemberProfileId || undefined
                          : undefined,
                    }}
                    onChange={(sel) => {
                      setNewMemberModel(sel.model ?? "");
                      if (newMemberProvider === "api" && sel.profileId) {
                        setNewMemberProfileId(sel.profileId);
                      }
                    }}
                    hideEffort
                    compact
                    label=""
                    placeholder={zh ? "默认模型" : "Default model"}
                  />
                </div>
                <div className="space-y-0.5">
                  <label
                    htmlFor={`${formUid}-am-brief`}
                    className="block text-[10.5px] text-[var(--text-secondary)]"
                  >
                    {zh ? "简报（可选）" : "Brief (optional)"}
                  </label>
                  <input
                    id={`${formUid}-am-brief`}
                    value={newMemberBrief}
                    onChange={(e) => setNewMemberBrief(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
                <div className="flex justify-end gap-1.5 pt-1">
                  <Action
                    type="button"
                    onClick={() => setAddMemberOpen(false)}
                    className="prism-focus rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  >
                    {zh ? "取消" : "Cancel"}
                  </Action>
                  <Action
                    type="submit"
                    disabled={addingMember}
                    className="prism-focus inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-50"
                  >
                    {addingMember && (
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                    )}
                    <span>{zh ? "加入" : "Add"}</span>
                  </Action>
                </div>
              </form>
            )}

            {/* Member List */}
            <ul
              role="list"
              className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-2.5"
            >
              {members.map((m) => {
                const st = memberStateMeta(m.state, zh);
                const isCoord = m.id === snapshot.session.coordinatorMemberId;
                return (
                  <li
                    key={m.id}
                    data-testid={`swarm-member-${m.name}`}
                    className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            aria-hidden="true"
                            className={`inline-block h-2 w-2 shrink-0 rounded-full ${st.dotClass}`}
                          />
                          <span className="font-mono-num truncate text-[12px] font-semibold text-[var(--text-primary)]">
                            @{m.name}
                          </span>
                          {isCoord && (
                            <span className="rounded border border-[var(--accent-violet)]/35 bg-[var(--accent-violet)]/10 px-1 py-px text-[9.5px] font-medium text-[var(--accent-violet)]">
                              {zh ? "协调" : "Lead"}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                          {m.role}
                        </div>
                      </div>
                      <span className={`shrink-0 text-[10px] font-medium ${st.badgeClass}`}>
                        {st.label}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                      <span className="font-mono-num rounded bg-[var(--bg-elevated)] px-1.5 py-px font-medium text-[var(--text-primary)]">
                        {formatSwarmProviderLabel(m.provider)}
                      </span>
                      {m.model && (
                        <span className="font-mono-num max-w-[130px] truncate text-[var(--text-muted)]">
                          {m.model}
                        </span>
                      )}
                      {m.workspaceMode === "worktree" ? (
                        <span className="inline-flex items-center gap-0.5 rounded border border-[var(--accent-sky)]/30 bg-[var(--accent-sky)]/8 px-1.5 py-px font-mono-num text-[var(--accent-sky)]">
                          <GitBranch className="h-2.5 w-2.5" aria-hidden="true" />
                          <span>worktree</span>
                        </span>
                      ) : (
                        <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-px font-mono-num text-[var(--text-muted)]">
                          inherit
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-[var(--border-subtle)] pt-1.5">
                      <span className="font-mono-num text-[10px] text-[var(--text-muted)]">
                        {m.turnCount} {zh ? "轮" : "turns"} ·{" "}
                        {formatCompactTokens(m.tokenCount)} tok
                      </span>
                      <div className="flex items-center gap-1">
                        {!readOnly && !closed && m.state !== "killed" && (
                          <Action
                            type="button"
                            title={zh ? `在留言板中 @${m.name}` : `Mention @${m.name}`}
                            aria-label={
                              zh ? `在留言板中提及 @${m.name}` : `Mention @${m.name}`
                            }
                            onClick={() => handleMentionPillClick(m.name)}
                            className="prism-focus flex h-6 w-6 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <AtSign className="h-3 w-3" aria-hidden="true" />
                          </Action>
                        )}
                        <Action
                          type="button"
                          disabled={openingThreadId === m.threadId}
                          onClick={() => void handleOpenMemberThread(m)}
                          aria-label={
                            zh
                              ? `打开 @${m.name} 的会话线程`
                              : `Open thread for @${m.name}`
                          }
                          className="prism-focus inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-2 text-[10.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                        >
                          <span>{zh ? "会话" : "Open"}</span>
                          <ArrowUpRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                        </Action>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </aside>

          {/* CENTER PANE — Live Message Board + Compact Task Ledger */}
          <section
            data-panel="board"
            aria-label={zh ? "共享留言板与任务账本" : "Live message board and task ledger"}
            className="flex min-h-[420px] min-w-0 flex-col border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] lg:min-h-0 lg:border-r lg:border-b-0"
          >
            {/* Live Board Header */}
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2">
              <div className="flex items-center gap-1.5">
                <MessageSquare
                  className="h-3.5 w-3.5 text-[var(--text-muted)]"
                  aria-hidden="true"
                />
                <h2 className="text-[12px] font-semibold text-[var(--text-primary)]">
                  {zh ? "实时共享留言板" : "Live Message Board"}
                </h2>
                <span className="font-mono-num rounded bg-[var(--bg-elevated)] px-1.5 py-px text-[10px] text-[var(--text-secondary)]">
                  {board.length}
                </span>
              </div>
              {boardFollow.behind ? (
                <Action type="button" className="prism-focus text-xs text-[var(--text-primary)]"
                  onClick={boardFollow.follow}>{zh ? "查看新消息" : "Latest posts"}</Action>
              ) : (
                <span className="swarm-hint text-[10.5px] text-[var(--text-muted)]">
                  {zh ? "使用 @成员名 或 @all 唤醒休眠 Agent" : "Use @member or @all to wake idle agents"}
                </span>
              )}
            </div>

            {/* Scrollable Message Board Feed */}
            <div ref={boardFollow.feed} onScroll={boardFollow.onScroll} data-testid="swarm-feed"
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 py-3">
              {board.length === 0 ? (
                <div className="flex h-full min-h-[140px] items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] p-4 text-center text-[12px] text-[var(--text-muted)]">
                  {zh
                    ? "留言板尚无消息。发送 @all 或 @成员名 指令即可唤醒对应成员开始协作。"
                    : "No board posts yet. Send a message mentioning @all or @member to wake idle agents."}
                </div>
              ) : (
                <ol
                  role="log"
                  aria-live="polite"
                  aria-label={zh ? "留言板消息流" : "Swarm board messages"}
                  className="space-y-2.5"
                >
                  {board.map((post) => {
                    const kindMeta = boardKindMeta(post.kind, zh);
                    const isUser = post.fromMember === "user";
                    const segments = segmentBoardTextWithMentions(post.text);
                    return (
                      <li
                        key={post.seq}
                        className={`rounded-xl border px-3 py-2 text-[12px] ${
                          isUser
                            ? "border-[var(--accent-sky)]/30 bg-[var(--accent-sky)]/5"
                            : "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono-num text-[10px] text-[var(--text-muted)]">
                              #{post.seq}
                            </span>
                            <span
                              className={`font-mono-num font-semibold ${
                                isUser
                                  ? "text-[var(--accent-sky)]"
                                  : "text-[var(--text-primary)]"
                              }`}
                            >
                              @{post.fromMember}
                            </span>
                            <span
                              className={`rounded border px-1.5 py-px font-mono-num text-[9.5px] font-medium ${kindMeta.cls}`}
                            >
                              {kindMeta.label}
                            </span>
                          </div>
                          <time
                            dateTime={post.createdAt}
                            className="font-mono-num text-[10px] text-[var(--text-muted)]"
                          >
                            {formatSwarmTimestamp(post.createdAt)}
                          </time>
                        </div>

                        <p className="mt-1.5 whitespace-pre-wrap break-words leading-relaxed text-[var(--text-primary)]">
                          {segments.map((seg, i) =>
                            seg.type === "mention" ? (
                              <span
                                key={i}
                                className="mx-0.5 inline-block rounded bg-[var(--accent-sky)]/12 px-1 py-px font-mono-num text-[11px] font-semibold text-[var(--accent-sky)]"
                              >
                                {seg.value}
                              </span>
                            ) : (
                              <span key={i}>{seg.value}</span>
                            ),
                          )}
                        </p>

                        {post.attachments && post.attachments.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {post.attachments.map((att, i) => (
                              <span
                                key={i}
                                className="font-mono-num rounded border border-[var(--border-subtle)] bg-[var(--bg-code)] px-1.5 py-px text-[10px] text-[var(--text-secondary)]"
                              >
                                {att}
                              </span>
                            ))}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>

            {/* Board Composer */}
            {!readOnly && !closed && (
              <form
                onSubmit={handleBoardFormSubmit}
                className="shrink-0 space-y-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3.5 py-2.5"
              >
                {/* Quick @mention pills */}
                <div className="flex flex-wrap items-center gap-1">
                  <span className="mr-1 text-[10.5px] text-[var(--text-muted)]">
                    {zh ? "快捷唤醒:" : "Wake:"}
                  </span>
                  <Action
                    type="button"
                    onClick={() => handleMentionPillClick("all")}
                    className="prism-focus rounded-md border border-[var(--accent-sky)]/30 bg-[var(--accent-sky)]/8 px-1.5 py-0.5 font-mono-num text-[10.5px] font-medium text-[var(--accent-sky)] hover:bg-[var(--accent-sky)]/15"
                  >
                    @all
                  </Action>
                  {members
                    .filter((m) => m.state !== "killed")
                    .map((m) => (
                      <Action
                        key={m.id}
                        type="button"
                        onClick={() => handleMentionPillClick(m.name)}
                        className="prism-focus rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono-num text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                      >
                        @{m.name}
                      </Action>
                    ))}
                </div>

                <div className="flex items-end gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor={`${formUid}-board-input`}
                        className="text-[10.5px] font-medium text-[var(--text-muted)]"
                      >
                        {zh ? "留言" : "Message"} <span className="swarm-hint">· {zh ? "Shift+Enter 换行" : "Shift+Enter for newline"}</span>
                      </label>
                      <Choice
                        aria-label={zh ? "消息类型" : "Post kind"}
                        value={boardKind}
                        onChange={(e) =>
                          editBoard(activeSwarmId, {kind:e.target.value as SwarmBoardPostKind})
                        }
                        className="w-28 shrink-0"
                      >
                        <option value="post">{zh ? "消息" : "Post"}</option>
                        <option value="brief">{zh ? "简报" : "Brief"}</option>
                        <option value="review">{zh ? "评审" : "Review"}</option>
                        <option value="task">{zh ? "任务" : "Task"}</option>
                      </Choice>
                    </div>
                    <textarea
                      ref={boardInputRef}
                      id={`${formUid}-board-input`}
                      data-testid="swarm-board-input"
                      rows={2}
                      value={boardDraft}
                      onChange={(e) => editBoard(activeSwarmId, {text: e.target.value})}
                      onKeyDown={handleBoardKeyDown}
                      placeholder={
                        zh
                          ? "例如：@coder 请先完成核心逻辑并提交到 worktree，再通知 @architect 审阅"
                          : "e.g., @coder implement the fix in your worktree, then notify @architect for review"
                      }
                      className={`${INPUT_CLASS} resize-y`}
                    />
                  </div>
                  <Action
                    type="submit"
                    disabled={postingBoard || !boardDraft.trim()}
                    data-testid="swarm-board-send"
                    className="prism-focus inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--btn-primary-bg)] px-3 text-[12px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90 disabled:opacity-45"
                  >
                    {postingBoard ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Send className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>{zh ? "发送" : "Send"}</span>
                  </Action>
                </div>

                {pendingDraftMentions.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
                    <span>{zh ? "将唤醒:" : "Will notify:"}</span>
                    {pendingDraftMentions.map((h) => (
                      <span
                        key={h}
                        className="font-mono-num rounded bg-[var(--accent-sky)]/10 px-1 py-px text-[var(--accent-sky)]"
                      >
                        @{h}
                      </span>
                    ))}
                  </div>
                )}
              </form>
            )}

            {/* Compact Task Ledger */}
            <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/60">
              <div className="flex items-center justify-between gap-2 px-3.5 py-1.5">
                <Action
                  type="button"
                  aria-expanded={tasksExpanded}
                  onClick={() => setTasksExpanded((v) => !v)}
                  className="prism-focus flex items-center gap-1.5 rounded py-0.5 text-[11.5px] font-semibold text-[var(--text-primary)]"
                >
                  {tasksExpanded ? (
                    <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" aria-hidden="true" />
                  )}
                  <ListTodo className="h-3.5 w-3.5 text-[var(--text-muted)]" aria-hidden="true" />
                  <span>{zh ? "任务账本" : "Task Ledger"}</span>
                  <span className="font-mono-num rounded bg-[var(--bg-elevated)] px-1.5 py-px text-[10px] text-[var(--text-secondary)]">
                    {tasks.length}
                  </span>
                </Action>

                {!readOnly && !closed && (
                  <Action
                    type="button"
                    aria-expanded={addTaskOpen}
                    onClick={() => {
                      setTasksExpanded(true);
                      setAddTaskOpen((v) => !v);
                    }}
                    data-testid="swarm-add-task-toggle"
                    className="prism-focus inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <Plus className="h-3 w-3" aria-hidden="true" />
                    <span>{zh ? "添加任务" : "Add Task"}</span>
                  </Action>
                )}
              </div>

              {tasksExpanded && (
                <div className="max-h-52 space-y-2 overflow-y-auto overscroll-contain border-t border-[var(--border-subtle)] px-3.5 py-2">
                  {addTaskOpen && !readOnly && !closed && (
                    <form
                      onSubmit={handleAddTask}
                      className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"
                    >
                      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                        <div className="sm:col-span-2">
                          <label htmlFor={`${formUid}-task-title`} className="sr-only">
                            {zh ? "任务标题" : "Task title"}
                          </label>
                          <input
                            id={`${formUid}-task-title`}
                            required
                            value={newTaskTitle}
                            onChange={(e) => setNewTaskTitle(e.target.value)}
                            placeholder={zh ? "任务标题 *" : "Task title *"}
                            className={INPUT_CLASS}
                          />
                        </div>
                        <div>
                          <label htmlFor={`${formUid}-task-owner`} className="sr-only">
                            {zh ? "负责人" : "Owner"}
                          </label>
                          <Choice
                            aria-label={zh ? "负责人" : "Owner"}
                            id={`${formUid}-task-owner`}
                            value={newTaskOwner}
                            onChange={(e) => setNewTaskOwner(e.target.value)}
                            className={SELECT_CLASS}
                          >
                            <option value="">{zh ? "未指派" : "Unassigned"}</option>
                            {members.map((m) => (
                              <option key={m.id} value={m.name}>
                                @{m.name}
                              </option>
                            ))}
                          </Choice>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <input
                          aria-label={zh ? "任务说明（可选）" : "Task description"}
                          value={newTaskDescription}
                          onChange={(e) => setNewTaskDescription(e.target.value)}
                          placeholder={zh ? "补充说明（可选）" : "Description (optional)"}
                          className={INPUT_CLASS}
                        />
                        <Choice
                          aria-label={zh ? "初始状态" : "Initial status"}
                          value={newTaskStatus}
                          onChange={(e) =>
                            setNewTaskStatus(e.target.value as SwarmTaskStatus)
                          }
                          className="min-w-0"
                        >
                          <option value="pending">pending</option>
                          <option value="claimed">claimed</option>
                          <option value="in_progress">in_progress</option>
                          <option value="review">review</option>
                          <option value="done">done</option>
                          <option value="blocked">blocked</option>
                        </Choice>
                        <Action
                          type="submit"
                          disabled={savingTask || !newTaskTitle.trim()}
                          className="prism-focus shrink-0 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-45"
                        >
                          {zh ? "保存" : "Save"}
                        </Action>
                      </div>
                    </form>
                  )}

                  {tasks.length === 0 ? (
                    <p className="py-1 text-[11.5px] text-[var(--text-muted)]">
                      {zh
                        ? "尚无任务记录，成员认领任务或手动添加后会实时同步在此。"
                        : "No tasks yet. Tasks claimed by agents or created here appear live."}
                    </p>
                  ) : (
                    <ul role="list" className="space-y-1.5">
                      {tasks.map((task) => {
                        const tMeta = taskStatusMeta(task.status, zh);
                        return (
                          <li
                            key={task.id}
                            className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px]"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span
                                  className={`shrink-0 rounded border px-1.5 py-px font-mono-num text-[9.5px] font-medium ${tMeta.cls}`}
                                >
                                  {tMeta.label}
                                </span>
                                <span className="truncate font-medium text-[var(--text-primary)]">
                                  {task.title}
                                </span>
                                {task.ownerMember && (
                                  <span className="font-mono-num rounded bg-[var(--bg-elevated)] px-1.5 py-px text-[10px] text-[var(--text-secondary)]">
                                    @{task.ownerMember}
                                  </span>
                                )}
                              </div>
                              {(task.resultSummary || task.description) && (
                                <p className="mt-0.5 truncate text-[10.5px] text-[var(--text-muted)]">
                                  {task.resultSummary || task.description}
                                </p>
                              )}
                            </div>

                            {!readOnly && !closed && (
                              <Choice
                                aria-label={
                                  zh
                                    ? `更新任务「${task.title}」状态`
                                    : `Change status for ${task.title}`
                                }
                                disabled={updatingTaskId === task.id}
                                value={task.status}
                                onChange={(e) =>
                                  void handleTaskStatusChange(
                                    task,
                                    e.target.value as SwarmTaskStatus,
                                  )
                                }
                                className="min-w-0"
                              >
                                <option value="pending">pending</option>
                                <option value="claimed">claimed</option>
                                <option value="in_progress">in_progress</option>
                                <option value="review">review</option>
                                <option value="done">done</option>
                                <option value="blocked">blocked</option>
                              </Choice>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* RIGHT PANE — Merge Readiness Queue */}
          <aside
            data-panel="merge"
            data-testid="swarm-merge-queue"
            aria-label={zh ? "合并就绪队列" : "Merge readiness queue"}
            className="flex min-h-0 min-w-0 flex-col bg-[var(--bg-surface)]/45"
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <GitMerge
                  className="h-3.5 w-3.5 shrink-0 text-[var(--accent-emerald)]"
                  aria-hidden="true"
                />
                <h2 className="truncate text-[12px] font-semibold text-[var(--text-primary)]">
                  {zh ? "合并就绪队列" : "Merge Queue"}
                </h2>
              </div>
              <span className="font-mono-num shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-px text-[10px] text-[var(--text-secondary)]">
                {mergeQueue.readyToMerge.length} {zh ? "待合" : "ready"} ·{" "}
                {mergeQueue.merged.length} {zh ? "已合" : "merged"}
              </span>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-2.5">
              <p className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
                {zh
                  ? `编码成员在独立 Git Worktree 提交改动；请先点击「预览 Diff」核查变更与冲突，再显式确认合并至 ${snapshot.session.targetBranch}。`
                  : `Coding workers commit in isolated Git worktrees. Preview diff & conflicts before explicitly confirming merges into ${snapshot.session.targetBranch}.`}
              </p>

              {mergeQueue.readyToMerge.length === 0 &&
              mergeQueue.activeWorktrees.length === 0 &&
              mergeQueue.merged.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-4 text-center text-[11.5px] text-[var(--text-muted)]">
                  {zh
                    ? "当前协同暂无独立 Worktree 编码成员。"
                    : "No isolated worktree workers in this swarm."}
                </div>
              ) : (
                <>
                  {mergeQueue.readyToMerge.length > 0 && (
                    <div className="space-y-1.5">
                      <h3 className="px-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        {zh
                          ? `待审核合并 (${mergeQueue.readyToMerge.length})`
                          : `Ready / Conflict (${mergeQueue.readyToMerge.length})`}
                      </h3>
                      <ul role="list" className="space-y-2">
                        {mergeQueue.readyToMerge.map(renderMergeCard)}
                      </ul>
                    </div>
                  )}

                  {mergeQueue.activeWorktrees.length > 0 && (
                    <div className="space-y-1.5">
                      <h3 className="px-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        {zh
                          ? `进行中工作树 (${mergeQueue.activeWorktrees.length})`
                          : `Active Worktrees (${mergeQueue.activeWorktrees.length})`}
                      </h3>
                      <ul role="list" className="space-y-2">
                        {mergeQueue.activeWorktrees.map(renderMergeCard)}
                      </ul>
                    </div>
                  )}

                  {mergeQueue.merged.length > 0 && (
                    <div className="space-y-1.5">
                      <h3 className="px-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        {zh
                          ? `已合并 (${mergeQueue.merged.length})`
                          : `Merged (${mergeQueue.merged.length})`}
                      </h3>
                      <ul role="list" className="space-y-2">
                        {mergeQueue.merged.map(renderMergeCard)}
                      </ul>
                    </div>
                  )}
                </>
              )}
            </div>
          </aside>
        </div>
      )}
    </section>
  );
}
