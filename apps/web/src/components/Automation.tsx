import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import {
  Globe,
  Monitor,
  Pause,
  Play,
  RefreshCw,
  ScanLine,
  Square,
  X,
  Minus,
} from "lucide-react";
import type {
  AutomationSnapshot as Snap,
  RpcParams,
  RpcResult,
} from "@prism-rover/protocol";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { platform } from "@/platform";
import { Action, Choice, Field } from "./ui/Controls";
import "./automation.css";

type Request = RpcParams<"automation.run">;
const usePanel = create<{ open: boolean; port?: number; mini: boolean }>(
  () => ({ open: false, mini: false }),
);
export function AutomationButton({
  port,
  compact,
}: {
  port?: number;
  compact?: boolean;
}) {
  const zh = useStore((s) => s.locale === "zh"),
    local = useStore((s) => s.canManageAgents);
  const label = zh ? "自动化" : "Automation";
  return local ? (
    <Action
      className="wb-automation-trigger"
      title={label}
      aria-label={label}
      type="button"
      onClick={() => usePanel.setState({ open: true, mini: false, port })}
    >
      <ScanLine size={16} />
      {!compact && label}
    </Action>
  ) : null;
}

export function EngineCard() {
  const zh = useStore((s) => s.locale === "zh"),
    host = useStore((s) => s.activeNodeId),
    transport = useStore((s) => s.transport),
    local = useStore((s) => s.canManageAgents);
  const [status, set] = useState<RpcResult<"engine.status">>();
  const [error, fail] = useState("");
  const [retry, mark] = useState(false);
  useEffect(() => {
    if (!local) return;
    let alive = true;
    const refresh = () =>
      transport
        .call("engine.status", undefined)
        .then((r) => {
          if (alive) set(r);
        })
        .catch((e) => {
          if (alive) fail(String(e));
        });
    void refresh();
    const timer = setInterval(refresh, 2500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [transport, local]);
  if (!local || !host) return null;
  const c = status?.core;
  const info = c?.waiting
    ? (zh ? "自动化结束后切换到 " : "Waiting for automation to finish · ") +
      c.waiting
    : status?.busy
      ? zh
        ? "会话服务正在保护任务，可独立更新 Rust 引擎"
        : "Session service is protecting live work. Rust can update independently."
      : status?.remote
        ? zh
          ? "远程访问开启，会话服务保持运行"
          : "Remote access keeps sessions online"
        : c?.build
          ? zh
            ? "运行正常"
            : "Ready"
          : zh
            ? "等待引擎连接"
            : "Waiting for engine";
  return (
    <section className="engine-card">
      <div className="flex items-center justify-between gap-2">
        <strong>Rust · {c?.build || "—"}</strong>
        {platform.native.stageEngineUpgrade && (
          <Action
            className="wb-secondary"
            disabled={retry}
            onClick={async () => {
              mark(true);
              fail("");
              try {
                await platform.native.stageEngineUpgrade?.(host);
              } catch (e) {
                fail(String(e));
              } finally {
                setTimeout(() => mark(false), 2500);
              }
            }}
          >
            <RefreshCw size={13} />
            {retry
              ? zh
                ? "检查中"
                : "Checking"
              : zh
                ? "重试升级"
                : "Retry upgrade"}
          </Action>
        )}
      </div>
      <p>
        {zh ? "会话服务" : "Session service"} · {status?.build || "—"}{" "}
        {c?.standby
          ? " / " + (zh ? "备用" : "Standby") + " · " + c.standby
          : ""}
      </p>
      <p>{info}</p>
      {(error || c?.error) && <p role="alert">{error || c?.error}</p>}
    </section>
  );
}

export function AutomationPanel() {
  const host = useStore((s) => s.activeNodeId),
    local = useStore((s) => s.canManageAgents),
    open = usePanel((s) => s.open);
  return open && local ? <Session key={host} /> : null;
}

function Session() {
  const { port, mini } = usePanel();
  const zh = useStore((s) => s.locale === "zh"),
    transport = useStore((s) => s.transport);
  const thread = useStore((s) =>
    s.threads.find((t) => t.id === s.activeThreadId),
  );
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [kind, choose] = useState<"browser" | "computer">("browser");
  const [url, setUrl] = useState("http://127.0.0.1:" + (port || 3000));
  const [windows, setWindows] = useState<Snap["items"]>([]),
    [windowId, pick] = useState("");
  const windowsHost = useStore(
    (s) => s.nodes.find((n) => n.id === s.activeNodeId)?.os === "windows",
  );
  const [share, grant] = useState("");
  const [seconds, setSeconds] = useState<number>();
  const [caps, setCaps] = useState<Snap>();
  const previousUpdate = useRef<number | undefined>(undefined);
  const [expanded, expand] = useState(false);
  const sharedTitle = useStore(
    (s) => s.threads.find((t) => t.id === share)?.title,
  );
  const available = kind === "browser" ? caps?.browser : caps?.computer;
  const [live, setLive] = useState(false),
    [paused, pause] = useState(false),
    [busy, wait] = useState(false);
  const [snap, show] = useState<Snap>({}),
    [pending, ask] = useState<Snap["pending"]>();
  const [target, select] = useState(""),
    [text, input] = useState(""),
    [error, fail] = useState("");
  const active = useRef(false);
  const call = (req: Request) =>
    transport.call("automation.run", req, { timeoutMs: 30000 });
  const browser = kind === "browser";
  useEffect(() => {
    let stale = false;
    void call({ op: "capabilities" })
      .then((r) => {
        if (!stale) setCaps(r);
      })
      .catch((e) => {
        if (!stale) fail(String(e));
      });
    return () => {
      stale = true;
    };
  }, [transport]);
  useEffect(() => {
    if (!active.current && port) setUrl("http://127.0.0.1:" + port);
  }, [port]);
  useEffect(() => {
    if (!live && !active.current && share !== thread?.id) grant("");
  }, [thread?.id, live]);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (expanded) expand(false);
      else if (!mini && live) usePanel.setState({ mini: true });
      else if (!live && !busy) usePanel.setState({ open: false });
    };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [expanded, mini, live, busy]);
  useEffect(
    () => () => {
      if (active.current)
        void transport.call("automation.run", { op: "stop" }).catch(() => {});
    },
    [transport],
  );
  useEffect(() => {
    if (!live) return;
    let ended = false,
      inFlight = false;
    const timer = setInterval(async () => {
      if (inFlight || busy) return;
      inFlight = true;
      try {
        const state = await call({ op: "status" });
        if (ended) return;
        ask(state.pending);
        if (state.pending) {
          usePanel.setState({ mini: false });
          expand(false);
        }
        pause(!!state.paused);
        setSeconds(state.remainingSec);
        if (state.authorized === false) grant("");
        if (state.sensitive) {
          show({ sensitive: true });
          select("");
          input("");
          expand(false);
          usePanel.setState({ mini: false });
        } else if (
          state.revision !== undefined &&
          previousUpdate.current !== state.revision
        ) {
          const next = await call({ op: "inspect" });
          if (ended) return;
          show(next);
          previousUpdate.current = state.revision;
        }
      } catch (e) {
        if (!ended) {
          fail(String(e));
          ask(undefined);
          pause(true);
          if (String(e).includes("no active session")) {
            active.current = false;
            setLive(false);
            grant("");
            show({});
          }
        }
      } finally {
        inFlight = false;
      }
    }, 850);
    return () => {
      clearInterval(timer);
      ended = true;
    };
  }, [live, busy, transport]);
  const revision = useRef(0);
  const run = async (op: string, extra: Partial<Request> = {}) => {
    const rev = ++revision.current;
    wait(true);
    fail("");
    try {
      if (op === "start") {
        active.current = true;
        previousUpdate.current = undefined;
        grant(extra.threadId ?? "");
        setSeconds(undefined);
      }
      const r = await call({ op, ...extra });
      if (rev !== revision.current) return;
      if (op === "windows") {
        setWindows(r.items);
        pick("");
        if (!r.items?.length)
          fail(t("没有可用的无障碍窗口", "No accessible windows found"));
        return;
      }
      if (op === "revoke") {
        grant("");
        ask(undefined);
        return;
      }
      if (op === "stop") {
        expand(false);
        active.current = false;
        setLive(false);
        ask(undefined);
        grant("");
        show({ audit: r.audit });
        input("");
        select("");
        return;
      }
      if (op === "approve" || op === "deny") {
        ask(undefined);
        if (op === "approve" && previousUpdate.current === undefined) {
          await new Promise((r) => setTimeout(r, 300));
          if (rev !== revision.current) return;
          const next = await call({ op: "inspect" });
          if (rev === revision.current) show(next);
        }
        return;
      }
      if (op === "pause") {
        pause(true);
        ask(undefined);
        return;
      }
      if (op === "start") {
        setLive(true);
        setSeconds(extra.threadId ? 900 : undefined);
      }
      if (op === "start" || op === "resume" || r.sensitive)
        pause(!!r.sensitive);
      show(r);
      if (!r.items?.some((i) => i.id === target)) select("");
      if (op === "fill") input("");
    } catch (e) {
      if (rev !== revision.current) return;
      if (op === "start") active.current = false;
      fail(String(e));
    } finally {
      if (rev === revision.current) wait(false);
    }
  };
  const item = snap.items?.find((i) => i.id === target);
  const pendingItem = snap.items?.find((i) => i.id === pending?.action.target);
  const close = () => {
    usePanel.setState({ open: false, mini: false });
  };
  return (
    <aside
      className={
        "auto-panel" + (mini ? " minimized" : expanded ? " expanded" : "")
      }
      aria-label={t("自动化", "Automation")}
    >
      <header>
        <Action onClick={() => usePanel.setState({ mini: !mini })}>
          <ScanLine size={17} />
          {live
            ? browser
              ? "Browser Use"
              : "Computer Use"
            : t("自动化", "Automation")}
          {!mini && <Minus size={14} />}
        </Action>
        {live && (
          <>
            <Action
              disabled={busy}
              onClick={() => run(paused ? "resume" : "pause")}
            >
              {paused ? <Play size={14} /> : <Pause size={14} />}
              {paused ? t("恢复", "Resume") : t("暂停并接管", "Take over")}
            </Action>
            <Action className="stop" onClick={() => run("stop")}>
              <Square size={13} />
              {t("停止", "Stop")}
            </Action>
          </>
        )}
        {!live && (
          <Action aria-label={t("关闭", "Close")} onClick={close}>
            <X size={15} />
          </Action>
        )}
      </header>
      {!mini && (
        <div className="auto-body">
          {!live ? (
            <>
              <div className="auto-row auto-modes">
                {(["browser", "computer"] as const).map((k) => (
                  <Action
                    key={k}
                    disabled={busy}
                    aria-pressed={kind === k}
                    onClick={() => {
                      choose(k);
                      fail("");
                      grant("");
                      pick("");
                    }}
                  >
                    {k === "browser" ? (
                      <Globe size={15} />
                    ) : (
                      <Monitor size={15} />
                    )}
                    {k === "browser" ? "Browser Use" : "Computer Use"}
                  </Action>
                ))}
              </div>
              {available === false && (
                <p role="alert">
                  {browser
                    ? t(
                        "主机未检测到 Chromium 或 Chrome",
                        "Install Chromium or Chrome on the host",
                      )
                    : t(
                        "此主机不支持窗口控制，当前仅支持 Linux AT-SPI",
                        "Window control requires Linux AT-SPI",
                      )}
                </p>
              )}
              {browser ? (
                <>
                  <p>
                    {t(
                      "使用本机 Chromium 的临时环境，仅打开本地 HTTP 项目。",
                      "Open a local HTTP project in a temporary Chromium profile.",
                    )}
                  </p>
                  <Field
                    aria-label="URL"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                  />
                </>
              ) : (
                <>
                  <p>
                    {t(
                      "仅限 Linux 上选定窗口的可见无障碍控件。请勿选择含隐私信息的窗口。",
                      "Visible accessibility controls in one Linux window. Avoid private content.",
                    )}
                  </p>
                  <Action
                    disabled={busy || available === false}
                    onClick={() => run("windows")}
                  >
                    <RefreshCw size={14} />
                    {t("查找可见窗口", "Find visible windows")}
                  </Action>
                  <Choice
                    aria-label="Window"
                    value={windowId}
                    onChange={(e) => pick(e.target.value)}
                  >
                    <option value="">
                      {t("请选择窗口", "Choose a window")}
                    </option>
                    {windows?.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.label}
                      </option>
                    ))}
                  </Choice>
                </>
              )}
              {thread &&
              (thread.provider === "api" ||
                (!windowsHost && thread.provider === "codex")) ? (
                <label className="auto-grant flex items-start gap-2">
                  <input
                    type="checkbox"
                    checked={share === thread.id}
                    onChange={(e) => grant(e.target.checked ? thread.id : "")}
                  />
                  {t(
                    "限时 15 分钟，允许此会话读取文字和控件。操作需逐次批准",
                    "Share text and controls with this chat for 15 minutes. Approve each action.",
                  )}{" "}
                  · {thread.title}
                  {thread.provider === "codex" &&
                    t(
                      "（需支持动态工具的新 Codex 会话）",
                      " (requires a new Codex chat with dynamic tools)",
                    )}
                </label>
              ) : (
                <p>
                  {t(
                    "手动操作模式。打开 Codex 或 API 对话后可单独授权。",
                    "Manual mode. Open a Codex or API chat to grant access.",
                  )}
                </p>
              )}
              <Action
                className="primary"
                disabled={
                  busy ||
                  available === false ||
                  (browser ? !url.trim() : !windowId)
                }
                onClick={() =>
                  run("start", {
                    kind,
                    url: browser ? url : undefined,
                    target: browser ? undefined : windowId,
                    threadId: share && share === thread?.id ? share : undefined,
                  })
                }
              >
                {busy
                  ? t("正在连接…", "Connecting…")
                  : browser
                    ? t("启动隔离预览", "Start isolated preview")
                    : t("授权此窗口", "Authorize this window")}
              </Action>
            </>
          ) : (
            <>
              <p>
                {paused
                  ? t("助手已暂停 · 手动接管", "Agent paused · Manual control")
                  : share
                    ? t("会话已授权", "Authorized")
                    : t("手动操作", "Manual control")}{" "}
                ·{" "}
                {snap.title ||
                  (browser
                    ? url
                    : windows?.find((w) => w.id === windowId)?.label)}
              </p>
              {share && (
                <div className="auto-grant auto-owner">
                  <span>
                    {sharedTitle || t("已授权会话", "Authorized chat")}{" "}
                    {seconds !== undefined &&
                      " · " + Math.ceil(seconds / 60) + t(" 分钟", " min")}
                  </span>
                  <Action disabled={busy} onClick={() => run("revoke")}>
                    {t("撤销授权", "Revoke")}
                  </Action>
                </div>
              )}
              {pending && (
                <section className="approval">
                  <strong>
                    {t("助手请求", "Agent request")} · {pending.action.op}
                  </strong>
                  <p>
                    {pendingItem?.label || pending.action.target}{" "}
                    {pending.action.text}
                  </p>
                  <div className="auto-row">
                    <Action onClick={() => run("deny", { id: pending.id })}>
                      {t("拒绝", "Deny")}
                    </Action>
                    <Action
                      className="primary"
                      disabled={
                        busy ||
                        paused ||
                        (!!pending.action.target && !pendingItem)
                      }
                      onClick={() => run("approve", { id: pending.id })}
                    >
                      {t("仅允许这一次", "Allow once")}
                    </Action>
                  </div>
                </section>
              )}
              {snap.sensitive ? (
                <p role="alert">
                  {t(
                    "检测到敏感控件或嵌入内容，已暂停并隐藏预览。",
                    "Sensitive or embedded content detected. Preview hidden.",
                  )}
                </p>
              ) : (
                <>
                  {snap.image ? (
                    <>
                      <div className="auto-shot">
                        <img
                          alt={t("当前页面", "Current page")}
                          src={"data:image/jpeg;base64," + snap.image}
                        />
                        {snap.items?.map((i) => {
                          if (!i.rect) return null;
                          const [x, y, w, h] = i.rect;
                          return (
                            <button
                              key={i.id}
                              type="button"
                              title={i.label}
                              aria-label={t("选择 ", "Select ") + i.label}
                              aria-pressed={target === i.id}
                              data-request={pending?.action.target === i.id}
                              onClick={() => select(i.id)}
                              style={{
                                left: x * 100 + "%",
                                top: y * 100 + "%",
                                width: w * 100 + "%",
                                height: h * 100 + "%",
                              }}
                            />
                          );
                        })}
                      </div>
                      <div className="auto-caption">
                        <span>
                          {t(
                            "点选区域后确认操作",
                            "Select a control, then confirm",
                          )}
                        </span>
                        <Action onClick={() => expand(!expanded)}>
                          {expanded
                            ? t("收起", "Collapse")
                            : t("放大", "Expand")}
                        </Action>
                      </div>
                    </>
                  ) : (
                    <pre>{snap.text}</pre>
                  )}
                  {snap.items?.length ? (
                    <Choice
                      value={target}
                      aria-label="Control"
                      onChange={(e) => select(e.target.value)}
                    >
                      <option value="">
                        {t("选择控件", "Select control")}
                      </option>
                      {snap.items.map((i, n) => (
                        <option key={i.id} value={i.id}>
                          {n + 1} · {i.label}
                        </option>
                      ))}
                    </Choice>
                  ) : null}
                  <Field
                    value={text}
                    onChange={(e) => input(e.target.value)}
                    placeholder={t(
                      "输入普通文字或验证页面内容",
                      "Non-sensitive text or expected content",
                    )}
                  />
                  <div className="auto-row">
                    <Action
                      disabled={
                        busy || !!pending || !item || (item.fill && !text)
                      }
                      onClick={() =>
                        run(item?.fill ? "fill" : "click", {
                          target,
                          text: item?.fill ? text : undefined,
                        })
                      }
                    >
                      {item?.fill ? t("填写", "Fill") : t("点击", "Click")}
                    </Action>
                    <Action
                      disabled={busy || !text}
                      onClick={() => run("assert", { text })}
                    >
                      {t("验证文字", "Assert text")}
                    </Action>
                    {browser &&
                      ["up", "down"].map((d) => (
                        <Action
                          key={d}
                          disabled={busy || !!pending}
                          aria-label={
                            d === "up"
                              ? t("向上滚动", "Scroll up")
                              : t("向下滚动", "Scroll down")
                          }
                          onClick={() => run("scroll", { text: d })}
                        >
                          {d === "up" ? "↑" : "↓"}
                        </Action>
                      ))}
                  </div>
                  {snap.passed !== undefined && (
                    <strong>
                      {snap.passed
                        ? t("✓ 验证通过", "✓ Passed")
                        : t("未找到指定文字", "Text not found")}
                    </strong>
                  )}
                  {!!snap.logs?.length && (
                    <pre role="alert">{snap.logs.join("\n")}</pre>
                  )}
                </>
              )}
              <Action disabled={busy} onClick={() => run("inspect")}>
                <RefreshCw size={14} />
                {t("刷新快照", "Refresh snapshot")}
              </Action>
            </>
          )}
          {error && <p role="alert">{error}</p>}
          {!!snap.audit?.length && (
            <details>
              <summary>
                {t("操作记录", "Activity log")} · {snap.audit.length}
              </summary>
              {snap.audit
                .slice()
                .reverse()
                .map((a, i) => (
                  <p key={i}>
                    {new Date(a.time * 1000).toLocaleTimeString()} · {a.kind} ·{" "}
                    {a.op} {a.ok ? "✓" : "×"}
                  </p>
                ))}
            </details>
          )}
        </div>
      )}
    </aside>
  );
}
