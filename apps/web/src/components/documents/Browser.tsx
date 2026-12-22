import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  ExternalLink,
  Globe,
  PanelRightOpen,
  RefreshCw,
  ScanLine,
  SquareArrowOutUpRight,
} from "lucide-react";
import { openBrowserUse } from "../Automation";
import { features } from "@/platform/workspaces";
import { Action, Field } from "../ui/Controls";
import { platform } from "@/platform";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { useDocuments, type DocumentTab } from "@/store/documents";
import { address } from "./formats";

export function Browser({ tab }: { tab: DocumentTab }) {
  const zh = useStore((s) => s.locale === "zh"),
    forwards = useStore((s) => s.portForwards),
    worktree = useStore((s) => s.activeWorktreeId),
    ports = forwards.filter(
      (p) =>
        p.status !== "closed" && (!p.worktreeId || p.worktreeId === worktree),
    ),
    open = useStore((s) => s.toggleInspectorTab);
  const [history, setHistory] = useState<string[]>([]);
  const [index, pick] = useState(-1),
    [epoch, reload] = useState(0),
    [input, type] = useState(tab.url || ""),
    [error, fail] = useState(""),
    [loading, load] = useState(false);
  const url = history[index];
  const field = useRef<HTMLInputElement>(null);
  const t = (a: string, b: string) => (zh ? a : b);
  function go(raw: string) {
    try {
      const next = address(raw);
      if (next !== url) {
        setHistory([...history.slice(0, index + 1), next].slice(-64));
        pick(Math.min(index + 1, 63));
      }
      reload((n) => n + 1);
      type(next);
      fail("");
    } catch {
      fail(
        t(
          "请输入 HTTPS 网址或本机 HTTP 地址。",
          "Enter an HTTPS or local HTTP address.",
        ),
      );
    }
  }
  useEffect(() => {
    if (tab.url) go(tab.url);
    else field.current?.focus();
  }, []);
  useEffect(() => {
    type(url || "");
    fail("");
    if (!url) return;
    load(true);
    useDocuments.getState().patch(tab.id, { path: new URL(url).host, url });
    const timer = setTimeout(() => load(false), 10000);
    return () => clearTimeout(timer);
  }, [index, epoch, url]);
  const native = platform.kind === "tauri" && !platform.isMobileOS;
  return (
    <section className="doc-body web-page">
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
          disabled={index <= 0}
          onClick={() => pick(index - 1)}
        >
          <ArrowLeft size={16} />
        </Action>
        <Action
          type="button"
          title={t("下一个地址", "Next address")}
          disabled={index >= history.length - 1}
          onClick={() => pick(index + 1)}
        >
          <ArrowRight size={16} />
        </Action>
        <Action
          type="button"
          title={t("刷新", "Reload")}
          disabled={!url}
          onClick={() => reload(epoch + 1)}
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
              "输入网址或 localhost:3000",
              "Enter URL or localhost:3000",
            )}
            onFocus={(e) => e.target.select()}
            onChange={(e) => type(e.target.value)}
          />
          <Action type="submit" title={t("前往", "Go")}>
            <ArrowRight size={15} />
          </Action>
        </label>
        {features.automation && (
          <Action
            type="button"
            title={t(
              "在内置 Browser Use 中打开（突破 X-Frame-Options 嵌入限制并支持独立虚拟光标与 Agent 操控）",
              "Open in built-in Browser Use tab (bypasses X-Frame-Options with virtual cursor & Agent control)",
            )}
            onClick={() => openBrowserUse({ url: url || input.trim() || undefined })}
          >
            <ScanLine size={15} />
            <span>Browser Use</span>
          </Action>
        )}
      </form>
      {error && (
        <p role="alert" className="doc-warning">
          {error}
        </p>
      )}
      {url ? (
        <iframe
          key={epoch + ":" + index}
          title={t("内置浏览器", "Browser preview")}
          sandbox="allow-forms allow-scripts"
          referrerPolicy="no-referrer"
          src={url}
          onLoad={() => load(false)}
        />
      ) : (
        <div className="doc-empty">
          <Globe size={32} strokeWidth={1.6} />
          <h3>{t("浏览器", "Browser")}</h3>
          <p>
            {t(
              "打开 HTTPS 网站或本机开发服务。",
              "Open an HTTPS site or local development server.",
            )}
          </p>
          {ports.slice(0, 8).map((port) => (
            <Action key={port.id} onClick={() => go(port.proxyUrl)}>
              {port.label} · :{port.localPort}
              <ArrowUpRight size={15} />
            </Action>
          ))}
          <Action className="doc-outline" onClick={() => open("ports")}>
            <PanelRightOpen size={15} />
            {t("管理端口", "Manage ports")}
          </Action>
        </div>
      )}
      {url && (
        <footer className="doc-bar browser-footer">
          <span>
            {t(
              "若页面被禁止嵌入，可一键切换至内置 Browser Use（隔离 Chromium）",
              "If a site blocks iframes, switch to built-in Browser Use",
            )}
          </span>
          {features.automation && (
            <Action onClick={() => openBrowserUse({ url })}>
              <ScanLine size={14} />
              {t("用 Browser Use 打开", "Open in Browser Use")}
            </Action>
          )}
          {native && (
            <Action
              onClick={() =>
                void platform.native
                  .browseWindow?.(url)
                  .catch((e) => fail(String(e)))
              }
            >
              <SquareArrowOutUpRight size={14} />
              {t("独立窗口", "Separate window")}
            </Action>
          )}
          <Action
            onClick={() =>
              void platform.openExternal(url).catch((e) => fail(String(e)))
            }
          >
            <ExternalLink size={14} />
            {t("外部打开", "External")}
          </Action>
        </footer>
      )}
    </section>
  );
}
