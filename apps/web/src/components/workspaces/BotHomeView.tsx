import { TriggerPanel } from "@/components/automation/TriggerPanel";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  Bot,
  CheckCircle2,
  Clock,
  Edit3,
  LayoutList,
  Loader2,
  Play,
  Plus,
  Shield,
} from "lucide-react";
import { Tag } from "@crackrammer/prism-design-react";
import type { BotConfig } from "@prism-rover/protocol";
import { EventTimeline } from "@/components/canvas/EventTimeline";
import { BottomInteractionDock } from "@/components/canvas/BottomInteractionDock";
import { Composer } from "@/components/canvas/Composer";
import { ExpandSidebar, ResumePanel } from "@/components/canvas/WorkspaceStart";
import { Action, Field } from "@/components/ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

interface BotHomeViewProps {
  bot: BotConfig;
  embedded?: boolean;
  onBack: () => void;
  onEdit: (bot: BotConfig) => void;
}

export function BotHomeView({ bot, embedded = false, onBack, onEdit }: BotHomeViewProps) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const threads = useWorkbenchStore((s) => s.threads);
  const desk = useWorkbenchStore((s) => s.desk);
  const owner=useWorkbenchStore(s=>s.access==="control"&&s.canManageAgents);
  const loadThread = useWorkbenchStore((s) => s.loadThread);

  const needsYou = useV2Store((s) => s.needsYou);
  const running = useV2Store((s) => !!s.loading.botRun);
  const runBot = useV2Store((s) => s.runBot);

  const botThreads = useMemo(
    () =>
      threads.filter(
        (t) =>
          (t.repoId||"")===(bot.repoId||"") && (t.roleId === bot.id ||
          t.roleId === `bot:${bot.id}` ||
          (bot.threadId && t.id === bot.threadId)),
      ),
    [threads, bot.id, bot.threadId, bot.repoId],
  );

  const botThreadIds = useMemo(
    () => new Set(botThreads.map((t) => t.id)),
    [botThreads],
  );

  const [selectedThreadId, setSelectedThreadId] = useState<string>(
    bot.threadId || botThreads[0]?.id || "",
  );
  const root=useRef<HTMLElement>(null);
  const [compact,setCompact]=useState(false);
  const [wideBoard,setWideBoard]=useState(true);
  const [fullBoard,setFullBoard]=useState(false);
  const boardOpen=compact?fullBoard:wideBoard;
  const setBoardOpen=compact?setFullBoard:setWideBoard;
  const navigation=useRef(0);
  const selectThread=(id:string)=>{
    navigation.current++;
    setSelectedThreadId(id);
    setFullBoard(false);
  };
  useEffect(()=>{
    const element=root.current;
    if(!element)return;
    const observer=new ResizeObserver(([info])=>setCompact(info.contentRect.width<780));
    observer.observe(element);
    return ()=>{observer.disconnect();navigation.current++;};
  },[]);
  const [emptyPrompt, setEmptyPrompt] = useState("");

  const activeBotThread = useMemo(() => {
    if (selectedThreadId) {
      const found = botThreads.find((t) => t.id === selectedThreadId);
      if (found) return found;
    }
    if (bot.threadId) {
      const home = botThreads.find((t) => t.id === bot.threadId);
      if (home) return home;
    }
    return botThreads[0] ?? null;
  }, [botThreads, bot.threadId, selectedThreadId]);

  useEffect(() => {
    if (!activeBotThread) return;
    useWorkbenchStore.setState({
      activeThreadId: activeBotThread.id,
      activeWorktreeId: activeBotThread.worktreeId || useWorkbenchStore.getState().activeWorktreeId,
    });
    void loadThread(activeBotThread.id);
  }, [activeBotThread?.id, loadThread]);

  const scopedNeedsYou = useMemo(
    () => needsYou.filter((item) => item.threadId && botThreadIds.has(item.threadId)),
    [needsYou, botThreadIds],
  );

  const inProgressThreads = useMemo(
    () =>
      botThreads.filter((t) => {
        const st = desk?.sessions[t.id]?.state;
        return !st && (t.status === "working" || t.status === "blocked");
      }),
    [botThreads, desk],
  );

  const plannedThreads = useMemo(
    () =>
      botThreads.filter((t) => {
        const st = desk?.sessions[t.id]?.state;
        const qLen = desk?.sessions[t.id]?.queue?.length ?? 0;
        return !st && (t.status === "idle" || t.status === "error" || qLen > 0) && t.status !== "working" && t.status !== "blocked";
      }),
    [botThreads, desk],
  );

  const closedThreads = useMemo(
    () =>
      botThreads.filter((t) => {
        const st = desk?.sessions[t.id]?.state;
        return st === "archived" || st === "archiving" || st === "trash";
      }),
    [botThreads, desk],
  );

  const handleStartHomeOrPrompt = async () => {
    const prompt = emptyPrompt.trim();
    if (running || !prompt || !bot.enabled) return;
    const nav = ++navigation.current;
    const th = await runBot(bot, prompt);
    if (th && nav===navigation.current) {
      setEmptyPrompt(text => text.trim()===prompt?"":text);
      selectThread(th.id);
    }
  };

  const handleNewSubtask = async () => {
    if(running || !bot.enabled || !bot.threadId)return;
    const nav = ++navigation.current;
    const th=await runBot(bot,"",true);
    if(th && navigation.current===nav)selectThread(th.id);
  };

  const title=(thread:typeof botThreads[number])=> thread.title.trim() ||
     (zh?"新对话 ":"New chat ")+thread.id.slice(-4);

  return (
    <section aria-label={zh ? "角色会话" : "Role conversation"}
      className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]"
      ref={root}
      data-compact={compact||undefined}
      data-testid="bot-home-view"
    >
      {/* Top Breadcrumb Bar */}
      <header className="bot-breadcrumb flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-2">
          {!embedded && <ExpandSidebar />}
          <Action
            type="button"
            onClick={onBack}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>{zh ? "全部 Bots" : "All Bots"}</span>
          </Action>
          <span className="text-[var(--text-muted)]">/</span>
          <Bot className="h-4 w-4 shrink-0 text-[var(--accent-amber)]" />
          <h2 className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
            {bot.name}
          </h2>
          {!compact&&<Tag color="primary">
            <span className="font-mono-num">
              {bot.provider}
              {bot.model ? ` / ${bot.model}` : ""}
            </span>
          </Tag>}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {owner && (
            <Action
              type="button"
              onClick={() => onEdit(bot)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Edit3 className="h-3.5 w-3.5" />
              <span>{zh ? "配置" : "Settings"}</span>
            </Action>
          )}
          <Action
            type="button"
            onClick={() => setBoardOpen((v) => !v)}
            aria-pressed={boardOpen} aria-controls="bot-board"
            title={zh ? "切换 Bot 看板" : "Toggle Bot Board"}
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11.5px] transition-colors ${
              boardOpen
                ? "border-[var(--accent-sky)]/50 bg-[var(--accent-sky)]/10 text-[var(--accent-sky)]"
                : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <LayoutList className="h-3.5 w-3.5" />
            <span>{zh ? "Bot 看板" : "Bot Board"}</span>
          </Action>
          {!embedded && <ResumePanel />}
        </div>
      </header>

      {/* Split Workspace: Left Bot Chat + Right Bot-Scoped Board */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Main Stage */}
        <div className={compact && boardOpen?"hidden":"flex min-w-0 flex-1 flex-col overflow-hidden"}>
          {/* Sub-thread pill strip */}
          <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5">
            {botThreads.map((th) => {
              const isHome = th.id === bot.threadId;
              const isActive = activeBotThread?.id === th.id;
              return (
                <button
                  key={th.id}
                  type="button"
                  onClick={() => selectThread(th.id)}
                  aria-pressed={isActive}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11.5px] transition-colors ${
                    isActive
                      ? "border-[var(--accent-sky)]/60 bg-[var(--accent-sky)]/12 font-medium text-[var(--text-primary)]"
                      : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      th.status === "blocked"
                        ? "bg-[var(--accent-amber)]"
                        : th.status === "working"
                          ? "bg-[var(--accent-sky)]"
                          : "bg-[var(--accent-emerald)]"
                    }`}
                  />
                  <span className="max-w-[160px] truncate">
                    {isHome ? (zh ? "主对话 (Home)" : "Home Chat") : title(th)}
                  </span>
                </button>
              );
            })}
            {!viewOnly && bot.enabled && !!bot.threadId && (
              <Action
                type="button"
                disabled={running}
                onClick={() => void handleNewSubtask()}
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-dashed border-[var(--border-subtle)] px-2.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:border-[var(--accent-sky)]/50 hover:text-[var(--text-primary)]"
              >
                <Plus className="h-3 w-3" />
                <span>{zh ? "新建子任务" : "New sub-task"}</span>
              </Action>
            )}
          </div>

          {activeBotThread ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <EventTimeline key={activeBotThread.id} thread={activeBotThread} />
              </div>
              <BottomInteractionDock key={activeBotThread.id} thread={activeBotThread} />
              <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
                {bot.enabled?<Composer key={activeBotThread.id + ":composer"} thread={activeBotThread} />:
                  <p className="p-3 text-center">{zh?"此 Bot 已停用，会话记录保留。":"Bot disabled. Conversation history is available."}</p>}
              </div>
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                <Bot className="h-6 w-6 text-[var(--accent-amber)]" />
              </div>
              <div className="max-w-md space-y-1">
                <h3 className="text-[14px] font-semibold text-[var(--text-primary)]">
                  {bot.name}
                </h3>
                <p className="text-[12px] text-[var(--text-secondary)]">
                  {bot.description ||
                    (zh
                      ? "输入指令启动该 Bot 的专属持久主对话。"
                      : "Send a prompt to start this bot's persistent Home Chat.")}
                </p>
              </div>
              {!bot.enabled&&<p role="status">{zh?"此 Bot 已停用。":"Bot disabled."}</p>}
              {!viewOnly && bot.enabled && (
                <div className="bot-initial flex w-full max-w-lg items-center gap-2">
                  <Field
                    value={emptyPrompt}
                    onChange={(e) => setEmptyPrompt(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void handleStartHomeOrPrompt();
                      }
                    }}
                    placeholder={
                      zh ? `向 ${bot.name} 下达首个任务…` : `Give ${bot.name} a task…`
                    }
                    className="flex-1"
                  />
                  <Action
                    type="button"
                    disabled={running||!emptyPrompt.trim()}
                    onClick={() => void handleStartHomeOrPrompt()}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[12px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-40"
                  >
                    {running ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Play className="h-3.5 w-3.5" />
                    )}
                    <span>{zh ? "启动" : "Start"}</span>
                  </Action>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right Bot-Scoped Board (Orca Scout style) */}
          <aside id="bot-board" aria-label={zh?"Bot 看板":"Bot Board"}
            className={!boardOpen?"hidden":(compact?"w-full":"w-[300px] border-l border-[var(--border-subtle)]")+
              " flex shrink-0 flex-col overflow-y-auto bg-[var(--bg-surface)] px-3 py-3 text-[12px] space-y-4"}>
            <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] pb-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
                <Bot className="h-4 w-4 text-[var(--accent-amber)]" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate font-semibold text-[var(--text-primary)]">{bot.name}</div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  {scopedNeedsYou.length} {zh ? "待你处理" : "needs you"} · {inProgressThreads.length}{" "}
                  {zh ? "运行中" : "working"}
                </div>
              </div>
            </div>

            {/* Needs You */}
            <section className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--accent-amber)]">
                <AlertTriangle className="h-3.5 w-3.5" />
                <span>{zh ? "需要你处理" : "Needs you"} ({scopedNeedsYou.length})</span>
              </div>
              {scopedNeedsYou.length === 0 ? (
                <div className="text-[11px] text-[var(--text-muted)]">
                  {zh ? "暂无待审批项" : "All clear"}
                </div>
              ) : (
                scopedNeedsYou.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      if (item.threadId) selectThread(item.threadId);
                    }}
                    className="w-full rounded-lg border border-[var(--accent-amber)]/40 bg-[var(--accent-amber)]/10 px-2.5 py-1.5 text-left text-[11px]"
                  >
                    <div className="truncate font-medium text-[var(--text-primary)]">{item.title}</div>
                    <div className="truncate text-[10.5px] text-[var(--text-secondary)]">
                      {item.detail}
                    </div>
                  </button>
                ))
              )}
            </section>

            {/* In Progress */}
            <section className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--accent-sky)]">
                <Shield className="h-3.5 w-3.5" />
                <span>{zh ? "In progress" : "In progress"} ({inProgressThreads.length})</span>
              </div>
              {inProgressThreads.length === 0 ? (
                <div className="text-[11px] text-[var(--text-muted)]">
                  {zh ? "暂无运行中任务" : "None active"}
                </div>
              ) : (
                inProgressThreads.map((th) => (
                  <button
                    key={th.id}
                    type="button"
                    onClick={() => selectThread(th.id)}
                    className="w-full truncate rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-left text-[11.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    {title(th)}
                  </button>
                ))
              )}
            </section>

            {/* Planned / Idle */}
            <section className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                <Clock className="h-3.5 w-3.5" />
                <span>{zh ? "Planned" : "Planned"} ({plannedThreads.length})</span>
              </div>
              {plannedThreads.length === 0 ? (
                <div className="text-[11px] text-[var(--text-muted)]">
                  {zh ? "暂无待执行会话" : "None queued"}
                </div>
              ) : (
                plannedThreads.map((th) => (
                  <button
                    key={th.id}
                    type="button"
                    onClick={() => selectThread(th.id)}
                    className="w-full truncate rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-left text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    {title(th)}
                  </button>
                ))
              )}
            </section>

            {/* Closed / Archived */}
            <section className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                {closedThreads.length > 0 ? (
                  <CheckCircle2 className="h-3.5 w-3.5 text-[var(--accent-emerald)]" />
                ) : (
                  <Archive className="h-3.5 w-3.5" />
                )}
                <span>{zh ? "已归档" : "Closed"} ({closedThreads.length})</span>
              </div>
              {closedThreads.length === 0 ? (
                <div className="text-[11px] text-[var(--text-muted)]">
                  {zh ? "暂无已归档会话" : "None archived"}
                </div>
              ) : (
                closedThreads.map((th) => (
                  <button
                    key={th.id}
                    type="button"
                    onClick={() => selectThread(th.id)}
                    className="w-full truncate rounded-lg px-2 py-1 text-left text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                  >
                    {title(th)}
                  </button>
                ))
              )}
            </section>

            <TriggerPanel botId={bot.id}/>
          </aside>
      </div>
    </section>
  );
}
