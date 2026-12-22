import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import {
  ArrowLeft,
  ArrowRight,
  Bug,
  Camera,
  Crosshair,
  ExternalLink,
  Globe,
  Laptop,
  Minus,
  Monitor,
  MousePointerClick,
  PanelRight,
  Pause,
  PictureInPicture2,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCw,
  ScanLine,
  Send,
  Smartphone,
  Square,
  Tablet,
  Terminal,
  X,
} from "lucide-react";
import { useV2Store } from "@/store/useV2Store";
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
const usePanel = create<{
  open: boolean;
  docked: boolean;
  port?: number;
  initialUrl?: string;
  mini: boolean;
}>(() => ({ open: false, docked: true, mini: false }));

/** Opens Browser Use / Computer Use directly inside PrismRover's built-in right-panel tab (desktop) or floating sheet (mobile). */
export function openBrowserUse(opts?: {
  url?: string;
  port?: number;
  docked?: boolean;
}) {
  const desktop =
    typeof window !== "undefined" &&
    window.matchMedia("(min-width: 768px)").matches;
  const dock = opts?.docked ?? desktop;
  usePanel.setState({
    open: true,
    docked: dock,
    mini: false,
    port: opts?.port,
    initialUrl: opts?.url,
  });
  if (dock) {
    useStore.getState().setInspectorTab("automation");
  }
}

export function AutomationButton({
  port,
  url,
  compact,
}: {
  port?: number;
  url?: string;
  compact?: boolean;
}) {
  const zh = useStore((s) => s.locale === "zh"),
    canControl = useStore((s) => s.canManageAgents || s.access === "control");
  const label = zh ? "Browser Use / 自动化" : "Browser Use";
  return canControl ? (
    <Action
      className="wb-automation-trigger"
      title={label}
      aria-label={label}
      type="button"
      onClick={() => openBrowserUse({ port, url })}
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
    canControl = useStore((s) => s.canManageAgents || s.access === "control"),
    open = usePanel((s) => s.open),
    docked = usePanel((s) => s.docked);
  // Render floating panel only when explicitly popped out or on narrow screens.
  return open && !docked && canControl ? <Session key={host} docked={false} /> : null;
}

export function AutomationDockView() {
  const host = useStore((s) => s.activeNodeId),
    canControl = useStore((s) => s.canManageAgents || s.access === "control");
  if (!canControl) return null;
  return <Session key={`dock:${host}`} docked />;
}

function Session({ docked = false }: { docked?: boolean }) {
  const { port, initialUrl, mini } = usePanel();
  const zh = useStore((s) => s.locale === "zh"),
    localHost = useStore((s) => s.canManageAgents),
    transport = useStore((s) => s.transport);
  const activeWorktree = useStore((s) =>
    s.worktrees.find((w) => w.id === s.activeWorktreeId),
  );
  const thread = useStore((s) =>
    s.threads.find((t) => t.id === s.activeThreadId),
  );
  const t = (cn: string, en: string) => (zh ? cn : en);

  const [kind, choose] = useState<"browser" | "computer">("browser");
  const [browserMode, setBrowserMode] = useState<"dev" | "standalone">("dev");
  const [profile, setProfile] = useState("ephemeral");
  const [url, setUrl] = useState("http://127.0.0.1:" + (port || 3000));
  const [navUrl, setNavUrl] = useState("");

  const [desktopMode, setDesktopMode] = useState<"isolated" | "background">(
    "isolated",
  );
  const [appCommand, setAppCommand] = useState("");
  const [appArgs, setAppArgs] = useState("");
  const [resolution, setResolution] = useState("1280x800");
  const [windows, setWindows] = useState<Snap["items"]>([]),
    [windowId, pick] = useState("");

  const [share, grant] = useState("");
  const [allowSessionClicks, setAllowSessionClicks] = useState(false);
  const [seconds, setSeconds] = useState<number>();
  const [caps, setCaps] = useState<Snap>();
  const previousUpdate = useRef<number | undefined>(undefined);
  const [expanded, expand] = useState(false);
  const [pointerMode, setPointerMode] = useState<"cursor" | "controls" | "design">(
    "cursor",
  );
  const sharedTitle = useStore(
    (s) => s.threads.find((t) => t.id === share)?.title,
  );

  const browser = kind === "browser";
  const isolatedSupported = !!caps?.desktop?.isolatedVirtualDisplay;
  const a11ySupported = localHost && !!caps?.desktop?.backgroundA11y;
  const available = browser
    ? caps?.browser
    : desktopMode === "isolated"
      ? isolatedSupported
      : a11ySupported;

  const [live, setLive] = useState(false),
    [paused, pause] = useState(false),
    [busy, wait] = useState(false);
  const [snap, show] = useState<Snap>({}),
    [pending, ask] = useState<Snap["pending"]>();
  const [target, select] = useState(""),
    [text, input] = useState(""),
    [error, fail] = useState("");
  const lastPick = useV2Store((s) => s.lastDesignPick);
  const setLastPick = useV2Store((s) => s.setLastDesignPick);
  const beforeSnap = useV2Store((s) => s.beforeSnapshotBase64);
  const afterSnap = useV2Store((s) => s.afterSnapshotBase64);
  const setBeforeSnap = useV2Store((s) => s.setBeforeSnapshot);
  const setAfterSnap = useV2Store((s) => s.setAfterSnapshot);

  const active = useRef(false);
  const call = (req: Request) =>
    transport.call("automation.run", req, { timeoutMs: 30000 });

  useEffect(() => {
    let stale = false;
    void call({ op: "capabilities" })
      .then((r) => {
        if (!stale) {
          setCaps(r);
          if (!r.desktop?.isolatedVirtualDisplay && r.desktop?.backgroundA11y && localHost) {
            setDesktopMode("background");
          }
        }
      })
      .catch((e) => {
        if (!stale) fail(String(e));
      });
    return () => {
      stale = true;
    };
  }, [transport, localHost]);

  useEffect(() => {
    if (!active.current && initialUrl) {
      const trimmed = initialUrl.trim();
      if (trimmed) {
        const isLocal =
          /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(trimmed);
        choose("browser");
        setBrowserMode(isLocal ? "dev" : "standalone");
        setUrl(trimmed);
      }
    } else if (!active.current && port && browserMode === "dev") {
      setUrl("http://127.0.0.1:" + port);
    }
  }, [initialUrl, port, browserMode]);

  useEffect(() => {
    if (!live && !active.current && share !== thread?.id) grant("");
  }, [thread?.id, live]);

  useEffect(() => {
    if (docked) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (expanded) expand(false);
      else if (!mini && live) usePanel.setState({ mini: true });
      else if (!live && !busy) usePanel.setState({ open: false });
    };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [docked, expanded, mini, live, busy]);

  useEffect(
    () => () => {
      if (active.current)
        void transport.call("automation.run", { op: "stop" }).catch(() => {});
    },
    [transport],
  );

  useEffect(() => {
    if (!live || !browser) return;
    return transport.on("automation.frame", (frame) => {
      if (frame?.image) {
        show((prev) => ({
          ...prev,
          image: frame.image,
          imageFormat: frame.format ?? "jpeg",
        }));
      }
    });
  }, [live, browser, transport]);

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
          show((prev) => ({ ...prev, sensitive: true }));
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
          if (next.url) setNavUrl(next.url);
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
          await new Promise((res) => setTimeout(res, 300));
          if (rev !== revision.current) return;
          const next = await call({ op: "inspect" });
          if (rev === revision.current) show(next);
        }
        return;
      }
      if (op === "pause") {
        pause(true);
        ask(undefined);
        show((prev) => ({ ...prev, streaming: false }));
        return;
      }
      if (op === "stream_start" || op === "stream_stop") {
        show((prev) => ({
          ...prev,
          streaming: !!r.streaming,
          tabs: r.tabs ?? prev.tabs,
          activeTabId: r.activeTabId ?? prev.activeTabId,
        }));
        return;
      }
      if (op === "start") {
        setLive(true);
        setSeconds(extra.threadId ? 900 : undefined);
      }
      if (op === "start" || op === "resume" || r.sensitive)
        pause(!!r.sensitive);
      show(r);
      if (r.url) setNavUrl(r.url);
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

  const handleImageClick = async (e: React.MouseEvent<HTMLImageElement>) => {
    if (busy) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const rx = (e.clientX - rect.left) / Math.max(1, rect.width);
    const ry = (e.clientY - rect.top) / Math.max(1, rect.height);
    if (pointerMode === "design" && browser) {
      wait(true);
      fail("");
      try {
        const res = (await transport.call(
          "automation.run",
          { op: "design_pick", x: rx, y: ry } as unknown as Request,
          { timeoutMs: 30000 },
        )) as unknown as import("@prism-rover/protocol").DesignPickResult;
        if (res && res.selector) setLastPick(res);
      } catch (err) {
        fail(String(err));
      } finally {
        wait(false);
      }
      return;
    }
    if (pointerMode === "cursor" && !pending) {
      await run("click", { x: rx, y: ry, button: "left", clickCount: 1 });
    }
  };

  const captureVisualSnapshot = async (slot: "before" | "after") => {
    wait(true);
    fail("");
    try {
      const res = await call({ op: "visual_snapshot" });
      const b64 = res?.imageBase64 ?? res?.image;
      if (b64) {
        if (slot === "before") setBeforeSnap(b64);
        else setAfterSnap(b64);
      }
    } catch (err) {
      fail(String(err));
    } finally {
      wait(false);
    }
  };

  const sendDesignPickToAgent = async () => {
    if (!lastPick || !thread) return;
    const prompt = [
      `[Browser Design Mode Element Pick]`,
      `URL: ${lastPick.url}`,
      `Selector: \`${lastPick.selector}\` (<${lastPick.tagName}>)`,
      `Computed CSS: \`\`\`json\n${JSON.stringify(lastPick.computedCss, null, 2)}\n\`\`\``,
      `Outer HTML:\n\`\`\`html\n${lastPick.outerHtml}\n\`\`\``,
      text.trim()
        ? `Requested UI change: ${text.trim()}`
        : "Please inspect and refine this UI element.",
    ].join("\n\n");
    await useStore.getState().sendPrompt(
      prompt,
      "execute",
      lastPick.screenshotBase64
        ? [
            {
              type: "image",
              label: lastPick.selector,
              mime: "image/png",
              content: lastPick.screenshotBase64,
            },
          ]
        : [],
    );
    setLastPick(null);
    input("");
  };

  const sendConsoleErrorsToAgent = async () => {
    if (!thread) return;
    wait(true);
    try {
      const res = (await call({ op: "console_logs" })) as unknown as {
        consoleLogs?: string[];
        networkErrors?: Array<{
          kind?: string;
          status?: number;
          url?: string;
          errorText?: string;
        }>;
      };
      const logs = res.consoleLogs ?? snap.logs ?? [];
      const netErrs = res.networkErrors ?? [];
      if (!logs.length && !netErrs.length) {
        useStore
          .getState()
          .showToast(
            t("当前页面无控制台或网络报错", "No console or network errors captured"),
            "info",
          );
        return;
      }
      const prompt = [
        `[Browser Console & Network Error Report · ${navUrl || url}]`,
        logs.length
          ? `Console Errors:\n${logs.map((l) => `- ${l}`).join("\n")}`
          : "",
        netErrs.length
          ? `Network Errors:\n${netErrs.map((n) => `- [${n.status ?? n.kind}] ${n.url ?? n.errorText ?? ""}`).join("\n")}`
          : "",
        "Please diagnose and fix the root cause in this worktree.",
      ]
        .filter(Boolean)
        .join("\n\n");
      await useStore.getState().sendPrompt(prompt, "execute");
    } catch (err) {
      fail(String(err));
    } finally {
      wait(false);
    }
  };

  const item = snap.items?.find((i) => i.id === target);
  const pendingItem = snap.items?.find((i) => i.id === pending?.action.target);
  const close = () => {
    usePanel.setState({ open: false, mini: false });
    if (docked) {
      useStore.getState().closeToolTab("automation");
    }
  };
  const toggleDock = () => {
    if (docked) {
      usePanel.setState({ open: true, docked: false, mini: false });
      useStore.getState().closeToolTab("automation");
    } else {
      usePanel.setState({ open: true, docked: true, mini: false });
      useStore.getState().setInspectorTab("automation");
    }
  };
  const imgMime = snap.imageFormat === "png" ? "image/png" : "image/jpeg";
  const [resW, resH] = resolution.split("x").map((n) => parseInt(n, 10) || 1280);
  const profileChoices = caps?.browserProfiles?.length
    ? caps.browserProfiles
    : ["ephemeral", "default"];

  return (
    <aside
      className={
        "auto-panel" +
        (docked
          ? " docked"
          : mini
            ? " minimized"
            : expanded
              ? " expanded"
              : "")
      }
      aria-label={t("自动化", "Automation")}
    >
      <header>
        <Action
          onClick={() => {
            if (!docked) usePanel.setState({ mini: !mini });
          }}
        >
          <ScanLine size={17} />
          {live
            ? browser
              ? `Browser Use (${snap.mode || browserMode})`
              : snap.isolated
                ? t("独立虚拟屏", "Isolated Screen")
                : "Computer Use"
            : t("Browser Use / 自动化", "Browser Use / Automation")}
          {!docked && !mini && <Minus size={14} />}
        </Action>
        {live && browser && (navUrl || url) && (
          <Action
            title={t("在内置浏览器标签打开", "Open in built-in Browser tab")}
            onClick={() => {
              try {
                useStore.getState().openBrowser(navUrl || url);
              } catch {
                /* ignore invalid url */
              }
            }}
          >
            <ExternalLink size={13} />
            {t("内置预览", "Iframe")}
          </Action>
        )}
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
        <Action
          title={
            docked
              ? t("弹出为浮动窗口", "Pop out floating panel")
              : t("停靠到内置标签页", "Dock in built-in tab")
          }
          onClick={toggleDock}
        >
          {docked ? <PictureInPicture2 size={14} /> : <PanelRight size={14} />}
        </Action>
        {!live && !docked && (
          <Action aria-label={t("关闭", "Close")} onClick={close}>
            <X size={15} />
          </Action>
        )}
      </header>
      {(docked || !mini) && (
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

              {browser ? (
                <>
                  <div className="auto-row auto-modes">
                    <Action
                      disabled={busy}
                      aria-pressed={browserMode === "dev"}
                      onClick={() => {
                        setBrowserMode("dev");
                        if (!url.startsWith("http://127.0.0.1") && !url.startsWith("http://localhost")) {
                          setUrl("http://127.0.0.1:" + (port || 3000));
                        }
                      }}
                    >
                      {t("本地开发 (Dev)", "Local Dev")}
                    </Action>
                    <Action
                      disabled={busy}
                      aria-pressed={browserMode === "standalone"}
                      onClick={() => {
                        setBrowserMode("standalone");
                        if (url.includes("127.0.0.1") || url.includes("localhost")) {
                          setUrl("https://");
                        }
                      }}
                    >
                      {t("独立网页 (Standalone)", "Standalone Web")}
                    </Action>
                  </div>
                  <p>
                    {browserMode === "dev"
                      ? t(
                          "全本地端口互通 + 独立虚拟光标（绝不干扰物理鼠标）。",
                          "All localhost ports allowed + independent virtual cursor (zero host mouse interference).",
                        )
                      : t(
                          "独立隔离 Chromium 会话，可访问公网 HTTPS 站点并拦截内网 SSRF。",
                          "Isolated Chromium session for public HTTPS sites with strict SSRF protection.",
                        )}
                  </p>
                  {available === false && (
                    <p role="alert">
                      {t(
                        "主机未检测到 Chromium 或 Chrome",
                        "Install Chromium or Chrome on the host",
                      )}
                    </p>
                  )}
                  <Field
                    aria-label="URL"
                    value={url}
                    placeholder={
                      browserMode === "dev"
                        ? "http://127.0.0.1:5173"
                        : "https://example.com"
                    }
                    onChange={(e) => setUrl(e.target.value)}
                  />
                  <div className="auto-row">
                    <Choice
                      aria-label={t("浏览器配置档", "Browser Profile")}
                      value={profile}
                      onChange={(e) => setProfile(e.target.value)}
                    >
                      {profileChoices.map((p) => (
                        <option key={p} value={p}>
                          {p === "ephemeral"
                            ? t("临时配置 (ephemeral)", "Ephemeral profile")
                            : `${t("持久化", "Persistent")}: ${p}`}
                        </option>
                      ))}
                    </Choice>
                  </div>
                </>
              ) : (
                <>
                  <div className="auto-row auto-modes">
                    <Action
                      disabled={busy || !isolatedSupported}
                      aria-pressed={desktopMode === "isolated"}
                      onClick={() => {
                        setDesktopMode("isolated");
                        fail("");
                      }}
                    >
                      <Terminal size={14} />
                      {t("独立虚拟屏（零干扰）", "Isolated Virtual Screen")}
                    </Action>
                    {localHost && (
                      <Action
                        disabled={busy || !a11ySupported}
                        aria-pressed={desktopMode === "background"}
                        onClick={() => {
                          setDesktopMode("background");
                          fail("");
                        }}
                      >
                        <Monitor size={14} />
                        {t("宿主机后台窗口", "Host Window (A11y)")}
                      </Action>
                    )}
                  </div>

                  {desktopMode === "isolated" ? (
                    <>
                      <p>
                        {isolatedSupported
                          ? t(
                              `仅在独立虚拟显示 (${caps?.desktop?.virtualDisplayBackend}) 中启动待调试应用，自带独立虚拟光标与截图，完全不占用你的物理鼠标和焦点。`,
                              `Launches only the debug app inside an isolated virtual display (${caps?.desktop?.virtualDisplayBackend}) with an independent virtual cursor — zero interference with your physical mouse.`,
                            )
                          : t(
                              "主机未检测到 Xvfb 或 kwin_wayland + Xwayland 虚拟显示后端。",
                              "Requires Xvfb or kwin_wayland + Xwayland on the host.",
                            )}
                      </p>
                      <Field
                        aria-label={t("启动命令", "App Command")}
                        value={appCommand}
                        placeholder={t(
                          "可执行命令（如 ./target/debug/my-app 或 gtk3-demo）",
                          "Executable (e.g. ./target/debug/my-app or gtk3-demo)",
                        )}
                        onChange={(e) => setAppCommand(e.target.value)}
                      />
                      <div className="auto-row">
                        <Field
                          aria-label={t("命令参数", "Arguments")}
                          value={appArgs}
                          placeholder={t("参数（空格分隔，可选）", "Args (space-separated, optional)")}
                          onChange={(e) => setAppArgs(e.target.value)}
                        />
                        <Choice
                          aria-label={t("分辨率", "Resolution")}
                          value={resolution}
                          onChange={(e) => setResolution(e.target.value)}
                        >
                          <option value="1280x800">1280×800</option>
                          <option value="1024x768">1024×768</option>
                          <option value="1440x900">1440×900</option>
                        </Choice>
                      </div>
                    </>
                  ) : (
                    <>
                      <p>
                        {t(
                          "通过系统官方无障碍接口（Linux AT-SPI / macOS AXUIElement / Windows UIA）后台操作选定窗口，自动屏蔽密码管理器与高危快捷键。",
                          "Background A11y controls via official OS APIs (Linux AT-SPI / macOS AXUIElement / Windows UIA) with password-manager & shortcut guards.",
                        )}
                      </p>
                      <Action
                        disabled={busy || !a11ySupported}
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
                </>
              )}

              {thread ? (
                <div className="auto-grant space-y-2">
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      checked={share === thread.id}
                      onChange={(e) => grant(e.target.checked ? thread.id : "")}
                    />
                    <span>
                      {t(
                        "限时 15 分钟，授权当前会话（支持 Claude Code / Codex / ACP / API）通过 MCP/工具读写此画面",
                        "Grant this thread (Claude Code / Codex / ACP / API) 15-min access via MCP/tools",
                      )}{" "}
                      · <strong>{thread.title}</strong>
                    </span>
                  </label>
                  {share === thread.id && (browserMode === "dev" || desktopMode === "isolated") && (
                    <label className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        checked={allowSessionClicks}
                        onChange={(e) => setAllowSessionClicks(e.target.checked)}
                      />
                      <span>
                        {t(
                          "隔离沙箱内自动放行点击/滚动（文本填写与敏感控件仍需审批）",
                          "Auto-allow clicks/scrolls inside isolated sandbox (fills & sensitive fields still gate)",
                        )}
                      </span>
                    </label>
                  )}
                </div>
              ) : (
                <p>
                  {t(
                    "手动控制模式。打开任意会话后可一键授权 Agent 操控。",
                    "Manual control mode. Open any thread to grant Agent access.",
                  )}
                </p>
              )}

              <Action
                className="primary"
                disabled={
                  busy ||
                  available === false ||
                  (browser
                    ? !url.trim()
                    : desktopMode === "isolated"
                      ? !appCommand.trim()
                      : !windowId)
                }
                onClick={() =>
                  run("start", {
                    kind,
                    mode: browser ? browserMode : desktopMode,
                    desktopMode: browser ? undefined : desktopMode,
                    profile: browser ? profile : undefined,
                    url: browser ? url.trim() : undefined,
                    command: !browser && desktopMode === "isolated" ? appCommand.trim() : undefined,
                    args:
                      !browser && desktopMode === "isolated" && appArgs.trim()
                        ? appArgs.trim().split(/\s+/)
                        : undefined,
                    cwd:
                      !browser && desktopMode === "isolated"
                        ? activeWorktree?.path
                        : undefined,
                    width: resW,
                    height: resH,
                    target: !browser && desktopMode === "background" ? windowId : undefined,
                    threadId: share && share === thread?.id ? share : undefined,
                    allowSessionClicks:
                      share && share === thread?.id ? allowSessionClicks : false,
                  })
                }
              >
                {busy
                  ? t("正在启动…", "Starting…")
                  : browser
                    ? t("启动独立浏览器", "Start isolated browser")
                    : desktopMode === "isolated"
                      ? t("启动独立虚拟屏应用", "Launch isolated app")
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
                    : t("手动控制", "Manual control")}{" "}
                ·{" "}
                {snap.title ||
                  (browser
                    ? navUrl || url
                    : snap.display ||
                      windows?.find((w) => w.id === windowId)?.label)}
              </p>

              {browser && (
                <>
                  {!!snap.tabs?.length && (
                    <div className="auto-row overflow-x-auto pb-0.5">
                      {snap.tabs.map((tb, idx) => (
                        <div
                          key={tb.id}
                          className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] ${
                            tb.active
                              ? "border-[var(--accent-sky)] bg-[var(--accent-sky)]/10 text-[var(--text-primary)]"
                              : "border-[var(--border-subtle)] text-[var(--text-muted)]"
                          }`}
                        >
                          <button
                            type="button"
                            disabled={busy}
                            className="max-w-[120px] truncate text-left"
                            title={tb.url || tb.title || `Tab ${idx + 1}`}
                            onClick={() => void run("switch_tab", { tabId: tb.id })}
                          >
                            {tb.title || tb.url || `Tab ${idx + 1}`}
                          </button>
                          {snap.tabs && snap.tabs.length > 1 && (
                            <button
                              type="button"
                              disabled={busy}
                              aria-label={t("关闭标签页", "Close tab")}
                              onClick={() => void run("close_tab", { tabId: tb.id })}
                              className="opacity-70 hover:opacity-100"
                            >
                              <X size={11} />
                            </button>
                          )}
                        </div>
                      ))}
                      <Action
                        disabled={busy || paused}
                        aria-label={t("新建标签页", "New tab")}
                        title={t("新建标签页", "New tab")}
                        onClick={() => void run("new_tab")}
                      >
                        <Plus size={12} />
                      </Action>
                      <Action
                        disabled={busy || paused}
                        aria-pressed={!!snap.streaming}
                        title={
                          snap.streaming
                            ? t("停止实时画面流", "Stop live stream")
                            : t("开启实时画面流 (Screencast)", "Start live stream (Screencast)")
                        }
                        onClick={() =>
                          void run(snap.streaming ? "stream_stop" : "stream_start")
                        }
                      >
                        <Radio
                          size={12}
                          className={snap.streaming ? "text-[var(--accent-emerald)]" : ""}
                        />
                        {snap.streaming ? t("实时中", "Live") : t("实时流", "Stream")}
                      </Action>
                    </div>
                  )}
                  <div className="auto-row">
                    <Action
                      disabled={busy}
                      aria-label={t("后退", "Back")}
                      onClick={() => run("back")}
                    >
                      <ArrowLeft size={13} />
                    </Action>
                    <Action
                      disabled={busy}
                      aria-label={t("前进", "Forward")}
                      onClick={() => run("forward")}
                    >
                      <ArrowRight size={13} />
                    </Action>
                    <Action
                      disabled={busy}
                      aria-label={t("刷新", "Reload")}
                      onClick={() => run("reload")}
                    >
                      <RotateCw size={13} />
                    </Action>
                    <Field
                      aria-label={t("地址栏", "Address")}
                      value={navUrl}
                      onChange={(e) => setNavUrl(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && navUrl.trim()) {
                          void run("navigate", { url: navUrl.trim() });
                        }
                      }}
                    />
                    <Action
                      disabled={busy || !navUrl.trim()}
                      onClick={() => run("navigate", { url: navUrl.trim() })}
                    >
                      Go
                    </Action>
                  </div>
                </>
              )}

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
                    {pendingItem?.label ||
                      pending.action.target ||
                      pending.action.url ||
                      pending.action.key ||
                      ""}{" "}
                    {pending.action.text || ""}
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

              {snap.sensitive && (
                <p role="alert">
                  {t(
                    "检测到密码/支付/验证码输入框：已自动暂停 Agent 自主写入，你可以手动点击输入或恢复。",
                    "Password/payment/OTP input detected: autonomous agent writes paused. Click manually or resume when ready.",
                  )}
                </p>
              )}

              {snap.image ? (
                <>
                  <div className="auto-shot">
                    <img
                      alt={t("独立隔离画面", "Isolated live frame")}
                      src={`data:${imgMime};base64,${snap.image}`}
                      onClick={(e) => void handleImageClick(e)}
                      style={{
                        cursor:
                          pointerMode === "design"
                            ? "crosshair"
                            : pointerMode === "cursor"
                              ? "pointer"
                              : "default",
                      }}
                    />
                    {pointerMode === "controls" &&
                      snap.items?.map((i) => {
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
                      {pointerMode === "design"
                        ? t("设计模式：点元素提取 DOM/CSS", "Design Mode: pick DOM/CSS")
                        : pointerMode === "cursor"
                          ? t(
                              `虚拟光标模式：点击画面直接透传 (${Math.round(snap.cursor?.x ?? 0)}, ${Math.round(snap.cursor?.y ?? 0)})`,
                              `Virtual Cursor: click frame directly (${Math.round(snap.cursor?.x ?? 0)}, ${Math.round(snap.cursor?.y ?? 0)})`,
                            )
                          : t("控件高亮模式：点选后确认", "Control boxes: select & act")}
                    </span>
                    <div className="flex items-center gap-1">
                      <Action
                        type="button"
                        aria-pressed={pointerMode === "cursor"}
                        onClick={() =>
                          setPointerMode((m) => (m === "cursor" ? "controls" : "cursor"))
                        }
                        title={t("切换虚拟光标直点 / 控件框选", "Toggle Virtual Cursor / Control Boxes")}
                      >
                        <MousePointerClick size={13} />
                      </Action>
                      {browser && (
                        <>
                          <Action
                            type="button"
                            aria-pressed={pointerMode === "design"}
                            onClick={() =>
                              setPointerMode((m) => (m === "design" ? "cursor" : "design"))
                            }
                            title={t("设计模式吸管", "Design Mode element picker")}
                          >
                            <Crosshair size={13} />
                          </Action>
                          <Action
                            type="button"
                            disabled={busy || !thread}
                            onClick={() => void sendConsoleErrorsToAgent()}
                            title={t("抓取 Console/Network 报错并发送给 Agent", "Send console & network errors to Agent")}
                          >
                            <Bug size={13} />
                          </Action>
                          <Action
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void captureVisualSnapshot(beforeSnap ? "after" : "before")
                            }
                            title={t("截取视觉对比快照", "Capture Before/After snapshot")}
                          >
                            <Camera size={13} />
                          </Action>
                          <Action
                            type="button"
                            disabled={busy}
                            title="Desktop 1280×800"
                            onClick={() => run("set_viewport", { width: 1280, height: 800 })}
                          >
                            <Laptop size={13} />
                          </Action>
                          <Action
                            type="button"
                            disabled={busy}
                            title="Tablet 820×1024"
                            onClick={() => run("set_viewport", { width: 820, height: 1024 })}
                          >
                            <Tablet size={13} />
                          </Action>
                          <Action
                            type="button"
                            disabled={busy}
                            title="Mobile 390×844"
                            onClick={() => run("set_viewport", { width: 390, height: 844 })}
                          >
                            <Smartphone size={13} />
                          </Action>
                        </>
                      )}
                      <Action onClick={() => expand(!expanded)}>
                        {expanded ? t("收起", "Collapse") : t("放大", "Expand")}
                      </Action>
                    </div>
                  </div>
                  {lastPick && (
                    <div className="mt-1.5 space-y-1.5 rounded-lg border border-[var(--accent-sky)]/40 bg-[var(--bg-surface)] p-2 text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <code className="font-mono-num truncate text-[var(--accent-sky)]">
                          {lastPick.selector}
                        </code>
                        <div className="flex items-center gap-1">
                          {thread && (
                            <Action
                              type="button"
                              className="primary"
                              onClick={() => void sendDesignPickToAgent()}
                            >
                              <Send size={12} />
                              {t("发给 Agent 精修", "Send to Agent")}
                            </Action>
                          )}
                          <Action type="button" onClick={() => setLastPick(null)}>
                            <X size={12} />
                          </Action>
                        </div>
                      </div>
                      {lastPick.screenshotBase64 && (
                        <img
                          alt={lastPick.selector}
                          className="max-h-24 rounded border border-[var(--border-subtle)] object-contain"
                          src={"data:image/png;base64," + lastPick.screenshotBase64}
                        />
                      )}
                    </div>
                  )}
                  {(beforeSnap || afterSnap) && (
                    <div className="mt-1.5 grid grid-cols-2 gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 text-[10.5px]">
                      {beforeSnap && (
                        <div>
                          <div className="mb-0.5 text-[var(--text-muted)]">Before</div>
                          <img
                            alt="Before"
                            className="max-h-24 w-full rounded object-contain"
                            src={"data:image/png;base64," + beforeSnap}
                          />
                        </div>
                      )}
                      {afterSnap && (
                        <div>
                          <div className="mb-0.5 text-[var(--accent-emerald)]">After</div>
                          <img
                            alt="After"
                            className="max-h-24 w-full rounded object-contain"
                            src={"data:image/png;base64," + afterSnap}
                          />
                        </div>
                      )}
                    </div>
                  )}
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
                  <option value="">{t("选择控件", "Select control")}</option>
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
                  "输入文本（填写 / 虚拟键盘输入 / 验证文字）",
                  "Text to type, fill, or assert",
                )}
              />
              <div className="auto-row">
                <Action
                  disabled={
                    busy ||
                    !!pending ||
                    (snap.isolated ? !text : !item || (item.fill && !text))
                  }
                  onClick={() =>
                    snap.isolated
                      ? run("fill", { text })
                      : run(item?.fill ? "fill" : "click", {
                          target,
                          text: item?.fill ? text : undefined,
                        })
                  }
                >
                  {snap.isolated
                    ? t("键入文本", "Type")
                    : item?.fill
                      ? t("填写", "Fill")
                      : t("点击", "Click")}
                </Action>
                <Action
                  disabled={busy || !text}
                  onClick={() => run("assert", { text })}
                >
                  {t("验证文字", "Assert")}
                </Action>
                {(browser || snap.isolated) && (
                  <>
                    <Action
                      disabled={busy || !!pending}
                      onClick={() => run("press_key", { key: "Enter" })}
                    >
                      Enter
                    </Action>
                    <Action
                      disabled={busy || !!pending}
                      onClick={() => run("press_key", { key: "Escape" })}
                    >
                      Esc
                    </Action>
                    {["up", "down"].map((d) => (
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
                  </>
                )}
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
