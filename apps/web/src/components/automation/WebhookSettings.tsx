import { useEffect, useState } from "react";
import { Copy, KeyRound } from "lucide-react";
import type { BotWebhookConfig } from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { platform } from "@/platform";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { webhookExample } from "./triggers.logic";

export function WebhookSettings({
  id,
  revision,
  zh,
}: {
  id: string;
  revision: string;
  zh: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="trigger-webhook"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        <KeyRound size={14} />
        {zh ? "本机 Webhook 与签名" : "Local webhook & signature"}
      </summary>
      {open && <LocalKey id={id} revision={revision} zh={zh} />}
    </details>
  );
}

function LocalKey({
  id,
  revision,
  zh,
}: {
  id: string;
  revision: string;
  zh: boolean;
}) {
  const host = store((s) => s.transport);
  const [config, set] = useState<BotWebhookConfig>();
  const [secret, reveal] = useState("");
  const [confirm, ask] = useState<"disable" | "rotate">();
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const live = () =>
    host === store.getState().transport && store.getState().canManageAgents;
  useEffect(() => {
    let active = true;
    void host
      .call("bot.webhookConfig", {
        triggerId: id,
        expectedRevision: revision,
        action: "get",
      })
      .then(
        ({ config }) => {
          if (active && live()) set({ ...config, secret: undefined });
        },
        (e) => {
          if (active && live()) fail(String(e));
        },
      );
    return () => {
      active = false;
    };
  }, [host, id, revision]);
  useEffect(() => {
    if (!secret) return;
    const timeout = setTimeout(() => reveal(""), 60000);
    const hide = () => {
      if (document.hidden) reveal("");
    };
    document.addEventListener("visibilitychange", hide);
    return () => {
      clearTimeout(timeout);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [secret]);
  const change = async (action: "disable" | "rotate") => {
    if (busy || !live()) return;
    if (config?.enabled && confirm !== action) {
      ask(action);
      return;
    }
    wait(true);
    fail("");
    reveal("");
    try {
      const { config: next } = await host.call("bot.webhookConfig", {
        triggerId: id,
        expectedRevision: revision,
        action,
      });
      if (!live()) return;
      set({ ...next, secret: undefined });
      if (next.secret && !document.hidden) reveal(next.secret);
      ask(undefined);
    } catch (e) {
      if (live()) fail(String(e));
    } finally {
      wait(false);
    }
  };
  const sample = config && webhookExample(config.url, config.headerName);
  return (
    <>
      {config && (
        <>
          <code>{config.url}</code>
          <small>
            {zh ? "只接受本机签名请求" : "Signed loopback requests only"} ·{" "}
            {config.enabled
              ? "#" + config.secretFingerprint
              : zh
                ? "未启用"
                : "Inactive"}
          </small>
          <small>
            {zh
              ? "每次请求请在正文加入唯一事件编号。5 分钟内相同正文只接收一次，每分钟最多 20 次。修改任务或目标后请重新生成密钥。"
              : "Include a unique event ID in each body. Duplicates are ignored for five minutes. Limit 20/min. Generate a new key after changing the instructions or destination."}
          </small>
          {confirm && (
            <p role="status">
              {zh
                ? "原密钥会立即失效，现有调用方将停止投递。"
                : "The previous key will stop working immediately."}
            </p>
          )}
          <div className="trigger-actions">
            {!confirm || confirm === "rotate" ? (
              <Action
                disabled={busy}
                type="button"
                onClick={() => void change("rotate")}
              >
                {config.enabled
                  ? confirm
                    ? zh
                      ? "确认轮换"
                      : "Confirm rotation"
                    : zh
                      ? "轮换密钥"
                      : "Rotate key"
                  : zh
                    ? "生成密钥"
                    : "Generate key"}
              </Action>
            ) : null}
            {config.enabled && (!confirm || confirm === "disable") && (
              <Action
                disabled={busy}
                type="button"
                onClick={() => void change("disable")}
              >
                {confirm
                  ? zh
                    ? "确认停用"
                    : "Confirm deactivation"
                  : zh
                    ? "停用密钥"
                    : "Disable key"}
              </Action>
            )}
            {confirm ? (
              <Action
                type="button"
                disabled={busy}
                onClick={() => ask(undefined)}
              >
                {zh ? "取消" : "Cancel"}
              </Action>
            ) : (
              sample && (
                <Action
                  type="button"
                  onClick={async () => {
                    try {
                      await platform.clipboard.writeText(sample);
                      if (live())
                        store
                          .getState()
                          .showToast(
                            zh
                              ? "已复制不含密钥的示例"
                              : "Copied example without the key",
                            "success",
                          );
                    } catch {
                      fail(zh ? "无法复制" : "Copy failed");
                    }
                  }}
                >
                  <Copy size={14} />
                  {zh ? "复制 curl 示例" : "Copy curl example"}
                </Action>
              )
            )}
          </div>
          {secret && (
            <div className="trigger-secret">
              <small>
                {zh
                  ? "仅本次可见，60 秒后隐藏。请保存到安全位置。"
                  : "Shown once for 60 seconds. Store this key securely."}
              </small>
              <code>{secret}</code>
              <Action type="button" onClick={() => reveal("")}>
                {zh ? "立即隐藏" : "Hide now"}
              </Action>
            </div>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
