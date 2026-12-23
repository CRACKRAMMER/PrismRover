import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Bot,
  Bug,
  Crosshair,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  PanelRightOpen,
  RefreshCw,
  Send,
  SquareArrowOutUpRight,
  X,
} from "lucide-react";
import type {
  AutomationSnapshot,
  DesignPickResult,
  RpcParams,
} from "@prism-rover/protocol";
import { Action, Field } from "../ui/Controls";
import { platform } from "@/platform";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { useDocuments, type DocumentTab } from "@/store/documents";
import { address } from "./formats";

type RunReq = RpcParams<"automation.run">;

function isLoopbackUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (
      u.hostname === "127.0.0.1" ||
      u.hostname === "localhost" ||
      u.hostname === "::1" ||
      u.hostname === "[::1]" ||
      u.hostname.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

function isEngineUnavailableError(msg: string): boolean {
  const low = msg.toLowerCase();
  return (
    low.includes("engine offline") ||
    low.includes("engine disconnected") ||
    low.includes("method not found") ||
    low.includes("not supported") ||
    low.includes("unavailable") ||
    low.includes("not attached") ||
    low.includes("failed to launch") ||
    low.includes("chromium") ||
    low.includes("chrome")
  );
}

export function Browser({ tab }: { tab: DocumentTab }) {
  const zh = useStore((s) => s.locale === "zh");
  const transport = useStore((s) => s.transport);
  const canControl = useStore(
    (s) => s.canManageAgents || s.access === "control",
  );
  const activeThreadId = useStore((s) => s.activeThreadId);
  const forwards = useStore((s) => s.portForwards);
  const worktree = useStore((s) => s.activeWorktreeId);
  const openInspector = useStore((s) => s.toggleInspectorTab);
  const showToast = useStore((s) => s.showToast);

  const ports = forwards.filter(
    (p) =>
      p.status !== "closed" && (!p.worktreeId || p.worktreeId === worktree),
  );
  const t = (a: string, b: string) => (zh ? a : b);

  const [history, setHistory] = useState<string[]>([]);
  const [index, pick] = useState(-1);
  const [epoch, reload] = useState(0);
  const [input, setInput] = useState(tab.url || "");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  // Unified real Chromium engine state
  const [engineLive, setEngineLive] = useState(false);
  const [engineFallbackReason, setEngineFallbackReason] = useState("");
  const [snap, setSnap] = useState<AutomationSnapshot>({});
  const [agentControl, setAgentControl] = useState(false);
  const [paused, setPaused] = useState(false);
  const [designPickMode, setDesignPickMode] = useState(false);
  const [lastPick, setLastPick] = useState<DesignPickResult | null>(null);
  const [pickNote, setPickNote] = useState("");
  const [busyAction, setBusyAction] = useState(false);

  const url = history[index];
  const field = useRef<HTMLInputElement>(null);
  const canvasBox = useRef<HTMLDivElement>(null);
  const engineActiveRef = useRef(false);
  const lastRevRef = useRef<number | undefined>(undefined);
  const wheelTimerRef = useRef<number | null>(null);
  const pendingDeltaY = useRef(0);
  const navSeqRef = useRef(0);

  const callEngine = useCallback(
    (req: RunReq, timeoutMs = 25000) =>
      transport.call("automation.run", req, { timeoutMs }),
    [transport],
  );

  const measureViewport = () => {
    const el = canvasBox.current;
    if (!el) return { width: 1280, height: 800 };
    const r = el.getBoundingClientRect();
    return {
      width: Math.max(480, Math.min(1920, Math.round(r.width) || 1280)),
      height: Math.max(360, Math.min(1200, Math.round(r.height) || 800)),
    };
  };

  const openInEngine = useCallback(
    async (targetUrl: string) => {
      const seq = ++navSeqRef.current;
      if (!canControl) {
        setEngineLive(false);
        setEngineFallbackReason("view-only");
        return;
      }
      setLoading(true);
      setError("");
      setEngineFallbackReason("");
      const mode: "dev" | "standalone" = isLoopbackUrl(targetUrl)
        ? "dev"
        : "standalone";
      const vp = measureViewport();
      try {
        const res = engineActiveRef.current
          ? await callEngine({ op: "navigate", url: targetUrl })
          : await callEngine({
              op: "start",
              kind: "browser",
              mode,
              url: targetUrl,
              profile: "ephemeral",
              allowSessionClicks: agentControl,
              threadId: activeThreadId || undefined,
              width: vp.width,
              height: vp.height,
            });
        if (seq !== navSeqRef.current) return;
        engineActiveRef.current = true;
        setEngineLive(true);
        setPaused(!!res.sensitive);
        setSnap(res);
        if (res.url) {
          setInput(res.url);
          try {
            useDocuments
              .getState()
              .patch(tab.id, { path: new URL(res.url).host, url: res.url });
          } catch {
            /* ignore */
          }
        }
        // Start live CDP screencast stream for smooth interaction.
        try {
          const streamRes = await callEngine(
            { op: "stream_start", quality: 75 },
            8000,
          );
          if (seq === navSeqRef.current) {
            setSnap((prev) => ({
              ...prev,
              streaming: !!streamRes.streaming,
              tabs: streamRes.tabs ?? prev.tabs,
              activeTabId: streamRes.activeTabId ?? prev.activeTabId,
            }));
          }
        } catch {
          /* single-frame inspect still works */
        }
      } catch (err) {
        if (seq !== navSeqRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        engineActiveRef.current = false;
        setEngineLive(false);
        if (isEngineUnavailableError(msg)) {
          setEngineFallbackReason(msg);
        } else {
          setEngineFallbackReason(msg);
          setError(msg);
        }
      } finally {
        if (seq === navSeqRef.current) setLoading(false);
      }
    },
    [activeThreadId, agentControl, callEngine, canControl, tab.id],
  );

  function go(raw: string) {
    try {
      const next = address(raw);
      if (next !== url) {
        setHistory((prev) => [...prev.slice(0, index + 1), next].slice(-64));
        pick(Math.min(index + 1, 63));
      }
      reload((n) => n + 1);
      setInput(next);
      setError("");
    } catch {
      setError(
        t(
          "请输入 HTTPS 网址或本机 HTTP 地址。",
          "Enter an HTTPS or local HTTP address.",
        ),
      );
    }
  }

  // Initial mount: open tab.url if provided, or attach to an already-active browser session.
  useEffect(() => {
    if (tab.url) {
      go(tab.url);
      return;
    }
    if (!canControl) {
      field.current?.focus();
      return;
    }
    let alive = true;
    void callEngine({ op: "status" }, 4000)
      .then(async (st) => {
        if (!alive) return;
        if (st.active && st.kind === "browser") {
          engineActiveRef.current = true;
          setEngineLive(true);
          setPaused(!!st.paused);
          setAgentControl(!!(st.allowAgentControl ?? st.allowSessionClicks));
          const info = await callEngine({ op: "inspect" }, 8000);
          if (!alive) return;
          setSnap(info);
          if (info.url) {
            setHistory([info.url]);
            pick(0);
            setInput(info.url);
            try {
              useDocuments.getState().patch(tab.id, {
                path: new URL(info.url).host,
                url: info.url,
              });
            } catch {
              /* ignore */
            }
          }
          void callEngine({ op: "stream_start", quality: 75 }, 8000).catch(
            () => {},
          );
        } else {
          field.current?.focus();
        }
      })
      .catch(() => {
        if (alive) field.current?.focus();
      });
    return () => {
      alive = false;
    };
  }, []);

  // Trigger real engine navigation whenever `url` or `epoch` changes.
  useEffect(() => {
    setInput(url || "");
    setError("");
    if (!url) return;
    try {
      useDocuments.getState().patch(tab.id, { path: new URL(url).host, url });
    } catch {
      /* ignore */
    }
    void openInEngine(url);
  }, [index, epoch, url]);

  // Subscribe to live CDP frames (`automation.frame`).
  useEffect(() => {
    if (!engineLive) return;
    return transport.on("automation.frame", (frame) => {
      if (frame?.image) {
        setSnap((prev) => ({
          ...prev,
          image: frame.image,
          imageFormat: frame.format ?? "jpeg",
        }));
      }
    });
  }, [engineLive, transport]);

  // Lightweight status poll to keep URL, sensitive pause, and Agent updates in sync.
  useEffect(() => {
    if (!engineLive) return;
    let ended = false;
    let inFlight = false;
    const timer = setInterval(async () => {
      if (inFlight || busyAction) return;
      inFlight = true;
      try {
        const st = await callEngine({ op: "status" }, 5000);
        if (ended) return;
        if (!st.active || st.kind !== "browser") {
          engineActiveRef.current = false;
          setEngineLive(false);
          return;
        }
        setPaused(!!st.paused);
        setAgentControl(!!(st.allowAgentControl ?? st.allowSessionClicks));
        if (st.sensitive) {
          setSnap((prev) => ({ ...prev, sensitive: true }));
        } else if (
          st.revision !== undefined &&
          st.revision !== lastRevRef.current
        ) {
          lastRevRef.current = st.revision;
          const next = await callEngine({ op: "inspect" }, 8000);
          if (ended) return;
          setSnap(next);
          if (next.url && next.url !== input) {
            setInput(next.url);
            try {
              useDocuments.getState().patch(tab.id, {
                path: new URL(next.url).host,
                url: next.url,
              });
            } catch {
              /* ignore */
            }
          }
        }
      } catch {
        /* ignore transient poll failures */
      } finally {
        inFlight = false;
      }
    }, 1200);
    return () => {
      ended = true;
      clearInterval(timer);
    };
  }, [engineLive, busyAction, callEngine, input, tab.id]);

  // Cleanly stop engine session when the last browser tab unmounts.
  useEffect(() => {
    return () => {
      if (wheelTimerRef.current) clearTimeout(wheelTimerRef.current);
      if (engineActiveRef.current) {
        const remainingBrowsers = useDocuments
          .getState()
          .tabs.filter((d) => d.kind === "browser" && d.id !== tab.id);
        if (remainingBrowsers.length === 0) {
          void transport.call("automation.run", { op: "stop" }).catch(() => {});
        }
      }
    };
  }, [tab.id, transport]);

  const toggleAgentControl = async () => {
    const next = !agentControl;
    setAgentControl(next);
    if (!engineLive) return;
    try {
      await callEngine({
        op: "set_agent_control",
        enabled: next,
        threadId: activeThreadId || undefined,
      });
    } catch (e) {
      setAgentControl(!next);
      showToast(e instanceof Error ? e.message : String(e), "error");
    }
  };

  const togglePrivacyPause = async () => {
    if (!engineLive) return;
    setBusyAction(true);
    try {
      const nextPaused = !paused;
      const res = await callEngine({ op: nextPaused ? "pause" : "resume" });
      setPaused(nextPaused || !!res.sensitive);
      if (!nextPaused) {
        setSnap(res);
        void callEngine({ op: "stream_start", quality: 75 }, 8000).catch(
          () => {},
        );
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setBusyAction(false);
    }
  };

  const handleEngineNav = async (op: "back" | "forward" | "reload") => {
    if (!engineLive) {
      if (op === "back" && index > 0) pick(index - 1);
      else if (op === "forward" && index < history.length - 1) pick(index + 1);
      else if (op === "reload") reload((n) => n + 1);
      return;
    }
    setLoading(true);
    try {
      const res = await callEngine({ op });
      setSnap(res);
      if (res.url) {
        setInput(res.url);
        try {
          useDocuments
            .getState()
            .patch(tab.id, { path: new URL(res.url).host, url: res.url });
        } catch {
          /* ignore */
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  const handleCanvasClick = async (e: React.MouseEvent<HTMLImageElement>) => {
    if (!engineLive || busyAction || paused) return;
    canvasBox.current?.focus();
    const rect = e.currentTarget.getBoundingClientRect();
    const rx = (e.clientX - rect.left) / Math.max(1, rect.width);
    const ry = (e.clientY - rect.top) / Math.max(1, rect.height);
    setBusyAction(true);
    try {
      if (designPickMode) {
        const res = (await callEngine(
          { op: "design_pick", x: rx, y: ry } as RunReq,
          15000,
        )) as unknown as DesignPickResult;
        if (res?.selector) setLastPick(res);
        setDesignPickMode(false);
      } else {
        const res = await callEngine({
          op: "click",
          x: rx,
          y: ry,
          button: "left",
          clickCount: e.detail >= 2 ? 2 : 1,
        });
        setSnap((prev) => ({ ...prev, ...res }));
        if (res.url) setInput(res.url);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleCanvasWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!engineLive || paused) return;
    pendingDeltaY.current += e.deltaY;
    const rect = e.currentTarget.getBoundingClientRect();
    const rx = (e.clientX - rect.left) / Math.max(1, rect.width);
    const ry = (e.clientY - rect.top) / Math.max(1, rect.height);
    if (wheelTimerRef.current) return;
    wheelTimerRef.current = window.setTimeout(() => {
      const dy = pendingDeltaY.current;
      pendingDeltaY.current = 0;
      wheelTimerRef.current = null;
      void callEngine({ op: "scroll", x: rx, y: ry, deltaY: dy }, 5000).catch(
        () => {},
      );
    }, 100);
  };

  const handleCanvasKeyDown = async (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!engineLive || paused) return;
    if (e.metaKey || (e.ctrlKey && ["k", "b", "j", "`", ","].includes(e.key.toLowerCase()))) {
      return;
    }
    const key = e.key;
    if (
      key.length === 1 ||
      [
        "Enter",
        "Backspace",
        "Tab",
        "Escape",
        "Delete",
        "ArrowUp",
        "ArrowDown",
        "ArrowLeft",
        "ArrowRight",
        "PageUp",
        "PageDown",
        "Home",
        "End",
      ].includes(key)
    ) {
      e.preventDefault();
      try {
        await callEngine({ op: "press_key", key }, 5000);
      } catch {
        /* ignore */
      }
    }
  };

  const sendConsoleErrorsToAgent = async () => {
    if (!engineLive || !activeThreadId) return;
    setBusyAction(true);
    try {
      const res = (await callEngine({ op: "console_logs" }, 10000)) as unknown as {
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
        showToast(
          t("当前页面无控制台或网络报错", "No console or network errors captured"),
          "info",
        );
        return;
      }
      const prompt = [
        `[Browser Console & Network Errors · ${snap.url || url || ""}]`,
        logs.length ? `Console:\n${logs.map((l) => `- ${l}`).join("\n")}` : "",
        netErrs.length
          ? `Network:\n${netErrs.map((n) => `- [${n.status ?? n.kind}] ${n.url ?? n.errorText ?? ""}`).join("\n")}`
          : "",
        "Please diagnose and fix the root cause in this workspace.",
      ]
        .filter(Boolean)
        .join("\n\n");
      await useStore.getState().sendPrompt(prompt, "execute");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusyAction(false);
    }
  };

  const sendPickToAgent = async () => {
    if (!lastPick || !activeThreadId) return;
    const prompt = [
      `[Browser Design Pick]`,
      `URL: ${lastPick.url}`,
      `Selector: \`${lastPick.selector}\` (<${lastPick.tagName}>)`,
      `Computed CSS:\n\`\`\`json\n${JSON.stringify(lastPick.computedCss, null, 2)}\n\`\`\``,
      `Outer HTML:\n\`\`\`html\n${lastPick.outerHtml}\n\`\`\``,
      pickNote.trim()
        ? `Requested change: ${pickNote.trim()}`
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
    setPickNote("");
  };

  const native = platform.kind === "tauri" && !platform.isMobileOS;
  const imgMime = snap.imageFormat === "png" ? "image/png" : "image/jpeg";
  const imgSrc = snap.image
    ? `data:${imgMime};base64,${snap.image}`
    : snap.imageBase64
      ? `data:${imgMime};base64,${snap.imageBase64}`
      : "";
  const loopbackFallback = !!url && !engineLive && !!engineFallbackReason && isLoopbackUrl(url);
  const externalBlocked = !!url && !engineLive && !!engineFallbackReason && !isLoopbackUrl(url);

  return (
    <section className="doc-body web-page">
      {/* Unified t3code-style Browser Chrome Row */}
      <form
        className="doc-bar browser-address"
        onSubmit={(e) => {
          e.preventDefault();
          go(input);
        }}
      >
        <Action
          type="button"
          title={t("上一个地址", "Previous address")}
          disabled={!engineLive && index <= 0}
          onClick={() => void handleEngineNav("back")}
        >
          <ArrowLeft size={16} />
        </Action>
        <Action
          type="button"
          title={t("下一个地址", "Next address")}
          disabled={!engineLive && index >= history.length - 1}
          onClick={() => void handleEngineNav("forward")}
        >
          <ArrowRight size={16} />
        </Action>
        <Action
          type="button"
          title={t("刷新", "Reload")}
          disabled={!url}
          onClick={() => void handleEngineNav("reload")}
        >
          <RefreshCw size={15} className={loading ? "animate-spin" : ""} />
        </Action>
        <label>
          <Globe size={14} />
          <Field
            ref={field}
            value={input}
            aria-label={t("浏览器地址", "Browser address")}
            autoComplete="off"
            spellCheck={false}
            placeholder={t(
              "输入任意网址（github.com / google.com / localhost:3000）",
              "Enter any URL (github.com / google.com / localhost:3000)",
            )}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setInput(e.target.value)}
          />
          <Action type="submit" title={t("前往", "Go")}>
            <ArrowRight size={15} />
          </Action>
        </label>

        {canControl && (
          <>
            <Action
              type="button"
              aria-pressed={agentControl}
              onClick={() => void toggleAgentControl()}
              title={t(
                agentControl
                  ? "Agent 已获准操控此页面（点击、输入、导航）；点击切回仅只读"
                  : "Agent 默认可读取页面内容；点击开启交互操控（点击、填表、导航）",
                agentControl
                  ? "Agent can interact with this page; click to switch back to read-only"
                  : "Agent can read this page by default; click to allow interactive control",
              )}
              className={
                agentControl
                  ? "bg-[var(--accent-emerald)]/15 text-[var(--accent-emerald)]"
                  : ""
              }
            >
              <Bot size={15} />
              <span className="hidden sm:inline">
                {agentControl
                  ? t("允许操控", "Agent Control")
                  : t("Agent 可读", "Agent Read")}
              </span>
            </Action>
            {engineLive && (
              <>
                <Action
                  type="button"
                  aria-pressed={paused}
                  onClick={() => void togglePrivacyPause()}
                  title={t(
                    paused ? "已暂停隐私保护，点击恢复" : "对 Agent 隐藏当前敏感页面",
                    paused ? "Paused for privacy; click to resume" : "Hide page from Agent",
                  )}
                  className={
                    paused
                      ? "bg-[var(--accent-amber)]/15 text-[var(--accent-amber)]"
                      : ""
                  }
                >
                  {paused ? <EyeOff size={15} /> : <Eye size={15} />}
                </Action>
                <Action
                  type="button"
                  aria-pressed={designPickMode}
                  onClick={() => setDesignPickMode((v) => !v)}
                  title={t("拾取页面元素发给 Agent", "Pick DOM element for Agent")}
                  className={
                    designPickMode
                      ? "bg-[var(--accent-sky)]/15 text-[var(--accent-sky)]"
                      : ""
                  }
                >
                  <Crosshair size={15} />
                </Action>
                <Action
                  type="button"
                  disabled={!activeThreadId || busyAction}
                  onClick={() => void sendConsoleErrorsToAgent()}
                  title={t("发送控制台/网络报错给 Agent", "Send console errors to Agent")}
                >
                  <Bug size={15} />
                </Action>
              </>
            )}
          </>
        )}

        {url && (
          <Action
            type="button"
            title={t("在系统浏览器打开", "Open in system browser")}
            onClick={() => void platform.openExternal(snap.url || url)}
          >
            <ExternalLink size={15} />
          </Action>
        )}
      </form>

      {error && (
        <p role="alert" className="doc-warning">
          {error}
        </p>
      )}

      {/* Main Viewport */}
      {url ? (
        engineLive ? (
          <div
            ref={canvasBox}
            tabIndex={0}
            onWheel={handleCanvasWheel}
            onKeyDown={(e) => void handleCanvasKeyDown(e)}
            className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[var(--bg-sidebar)] outline-none"
          >
            {paused ? (
              <div className="doc-empty">
                <EyeOff size={28} strokeWidth={1.6} />
                <h3>
                  {snap.sensitive
                    ? t("检测到登录或敏感输入，已自动暂停", "Sensitive input detected — paused")
                    : t("隐私暂停中（对 Agent 不可见）", "Paused for privacy")}
                </h3>
                <Action
                  type="button"
                  className="doc-accent"
                  onClick={() => void togglePrivacyPause()}
                >
                  {t("恢复画面", "Resume")}
                </Action>
              </div>
            ) : imgSrc ? (
              <div className="relative flex h-full w-full items-center justify-center overflow-hidden">
                <img
                  src={imgSrc}
                  alt={snap.title || url}
                  draggable={false}
                  onClick={(e) => void handleCanvasClick(e)}
                  className={`block max-h-full max-w-full object-contain select-none ${
                    designPickMode ? "cursor-crosshair" : "cursor-pointer"
                  }`}
                />
                {snap.cursor && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-[var(--accent-sky)] shadow"
                    style={{
                      left: `${snap.cursor.x * 100}%`,
                      top: `${snap.cursor.y * 100}%`,
                    }}
                  />
                )}
              </div>
            ) : (
              <div className="doc-empty">
                <Loader2 size={24} className="animate-spin text-[var(--accent-sky)]" />
                <p>{t("正在渲染页面…", "Rendering page…")}</p>
              </div>
            )}
          </div>
        ) : loopbackFallback ? (
          <iframe
            key={epoch + ":" + index}
            title={t("内置浏览器", "Browser preview")}
            sandbox="allow-forms allow-scripts"
            referrerPolicy="no-referrer"
            src={url}
            onLoad={() => setLoading(false)}
          />
        ) : externalBlocked ? (
          <div className="doc-empty">
            <Globe size={30} strokeWidth={1.6} />
            <h3>{t("需要内置 Chromium 引擎以加载此站点", "Built-in Chromium engine required")}</h3>
            <p>
              {t(
                "GitHub、Google、Bing 等站点禁止普通 iframe 嵌入。当前宿主机浏览器引擎未就绪，因此无法直接内嵌渲染并共享给 Agent。",
                "Sites like GitHub, Google, and Bing block plain iframes. The built-in Chromium engine is currently offline.",
              )}
            </p>
            <code className="max-w-full truncate rounded bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--text-muted)]">
              {engineFallbackReason}
            </code>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Action
                type="button"
                className="doc-accent"
                onClick={() => void openInEngine(url)}
              >
                <RefreshCw size={14} />
                {t("重试启动内置浏览器", "Retry built-in browser")}
              </Action>
              {native && (
                <Action
                  type="button"
                  className="doc-outline"
                  onClick={() =>
                    void platform.native
                      .browseWindow?.(url)
                      .catch((e) => setError(String(e)))
                  }
                >
                  <SquareArrowOutUpRight size={14} />
                  {t("独立窗口打开", "Open window")}
                </Action>
              )}
              <Action
                type="button"
                className="doc-outline"
                onClick={() => void platform.openExternal(url)}
              >
                <ExternalLink size={14} />
                {t("系统浏览器打开", "External browser")}
              </Action>
            </div>
          </div>
        ) : (
          <div className="doc-empty">
            <Loader2 size={24} className="animate-spin text-[var(--accent-sky)]" />
            <p>{t("正在打开页面…", "Opening page…")}</p>
          </div>
        )
      ) : (
        <div className="doc-empty">
          <Globe size={32} strokeWidth={1.6} />
          <h3>{t("内置浏览器", "Built-in Browser")}</h3>
          <p>
            {t(
              "支持任意外网站点（GitHub / Google / Bing）与本机开发服务；打开后当前 Agent 自动可见页面内容。",
              "Open any website (GitHub, Google, Bing) or local dev server. Your Agent can inspect the live page automatically.",
            )}
          </p>
          {ports.slice(0, 8).map((port) => (
            <Action key={port.id} onClick={() => go(port.proxyUrl)}>
              {port.label} · :{port.localPort}
              <ArrowUpRight size={15} />
            </Action>
          ))}
          <Action className="doc-outline" onClick={() => openInspector("ports")}>
            <PanelRightOpen size={15} />
            {t("管理转发端口", "Manage ports")}
          </Action>
        </div>
      )}

      {/* Design Pick Follow-up Bar */}
      {lastPick && (
        <div className="doc-bar bg-[var(--bg-surface)]">
          <code className="max-w-[180px] truncate rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[11px] text-[var(--accent-sky)]">
            {lastPick.selector}
          </code>
          <Field
            value={pickNote}
            onChange={(e) => setPickNote(e.target.value)}
            placeholder={t("描述想让 Agent 修改什么…", "Describe the UI tweak…")}
            className="flex-1"
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void sendPickToAgent();
              }
            }}
          />
          <Action
            type="button"
            className="doc-accent"
            disabled={!activeThreadId}
            onClick={() => void sendPickToAgent()}
          >
            <Send size={14} />
            {t("发给 Agent", "Send")}
          </Action>
          <Action type="button" onClick={() => setLastPick(null)}>
            <X size={14} />
          </Action>
        </div>
      )}

      {/* Compact Footer Status */}
      {url && (
        <footer className="doc-bar browser-footer">
          <span>
            {engineLive
              ? agentControl
                ? t(
                    "真实 Chromium 已就绪 · Agent 可读且已允许操控",
                    "Live Chromium active · Agent read & control enabled",
                  )
                : t(
                    "真实 Chromium 已就绪 · Agent 默认可读（写操作需审批）",
                    "Live Chromium active · Agent read-only (writes ask approval)",
                  )
              : loopbackFallback
                ? t(
                    "本地 iframe 降级预览（启动引擎后支持外网与 Agent 操控）",
                    "Local iframe preview (start engine for external sites & Agent inspection)",
                  )
                : t("正在连接浏览器引擎…", "Connecting to browser engine…")}
          </span>
          {native && (
            <Action
              onClick={() =>
                void platform.native
                  .browseWindow?.(snap.url || url)
                  .catch((e) => setError(String(e)))
              }
            >
              <SquareArrowOutUpRight size={14} />
              {t("独立窗口", "Window")}
            </Action>
          )}
        </footer>
      )}
    </section>
  );
}
