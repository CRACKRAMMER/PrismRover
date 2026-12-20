import { useId, useState } from "react";
import { createPortal } from "react-dom";
import type { Thread } from "@prism-rover/protocol";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { Action } from "./Controls";
import { useAnchoredMenu } from "./useAnchoredMenu";

export function ContextMeter({
  thread,
  profileId,
  model,
}: {
  thread?: Thread;
  profileId?: string;
  model?: string;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const events = useWorkbenchStore((s) => thread && s.threadEvents[thread.id]);
  const profile = useWorkbenchStore((s) =>
    s.apiProfiles.find(
      (p) => p.id === profileId && (!model || model === p.model),
    ),
  );
  const [menu, show] = useState<{ anchor: HTMLElement; page: string } | null>(
    null,
  );
  const popup = useAnchoredMenu(menu, () => show(null));
  const id = useId();
  const t = (a: string, b: string) => (zh ? a : b);
  const last = events?.findLast(
    (e) => e.kind === "assistant_message" || e.kind === "handoff",
  );
  const reply = last?.kind === "assistant_message" ? last.payload : undefined;
  const used = reply?.contextTokens;
  const limit = reply?.contextWindow || profile?.contextWindow;
  const percent = limit && used != null ? (100 * used) / limit : undefined;
  const label = t("上下文窗口", "Context window");
  const format = (n?: number) => (n == null ? "—" : n.toLocaleString());
  const brief =
    percent == null ? label : label + " · " + Math.round(percent) + "%";
  return (
    <>
      <Action
        type="button"
        title={brief}
        aria-label={brief}
        aria-expanded={!!menu}
        aria-controls={menu ? id : undefined}
        className="context-meter"
        onClick={(e) =>
          show(menu ? null : { anchor: e.currentTarget, page: "usage" })
        }
      >
        <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
          <circle
            cx="10"
            cy="10"
            r="7.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.8"
            opacity=".25"
          />
          <circle
            cx="10"
            cy="10"
            r="7.5"
            fill="none"
            stroke={
              percent != null && percent >= 90
                ? "var(--accent-amber)"
                : "currentColor"
            }
            strokeWidth="2.8"
            strokeLinecap="round"
            pathLength="100"
            strokeDasharray={
              percent == null ? "0 100" : Math.min(percent, 100) + " 100"
            }
            transform="rotate(-90 10 10)"
          />
        </svg>
      </Action>
      {menu &&
        createPortal(
          <div
            id={id}
            tabIndex={-1}
            ref={popup}
            className="runtime-menu context-popover"
            role="group"
            aria-label={label}
          >
            <header>{brief}</header>
            <p>
              {format(used)} / {format(limit)} tokens
            </p>
            {percent != null && <progress max={100} value={percent} />}
            <small>
              {used != null
                ? t("最近一次模型请求的用量", "Last model request")
                : thread
                  ? t("助手尚未上报上下文用量", "No context usage reported yet")
                  : t("发送任务后查看用量", "Usage appears after a request")}
            </small>
            {limit && profile && (
              <small>
                {t("容量来自 API 配置", "Capacity from API profile")}
              </small>
            )}
            {thread && (
              <dl>
                <dt>{t("本轮输入 / 输出", "Last turn in / out")}</dt>
                <dd>
                  {format(reply?.inputTokens)} / {format(reply?.outputTokens)}
                </dd>
                <dt>{t("累计输入 / 输出", "Session in / out")}</dt>
                <dd>
                  {format(thread.inputTokens)} / {format(thread.outputTokens)}
                </dd>
              </dl>
            )}
          </div>,
          menu.anchor.closest(".rover-root") ?? document.body,
        )}
    </>
  );
}
