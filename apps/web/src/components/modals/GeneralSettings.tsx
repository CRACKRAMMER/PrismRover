import type { ReactNode } from "react";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { useAttention } from "@/store/attention";
import { modeFor } from "@/store/attention.logic";
import { chooseDelivery, useOutbox } from "@/store/outbox";
import { useInterface, saveInterface } from "@/store/interfacePreferences";
import { platform } from "@/platform";
import { Action, Choice } from "../ui/Controls";
import { Power } from "./SessionSettings";

export function SettingsRow({
  id,
  label,
  detail,
  children,
}: {
  id?: string;
  label: string;
  detail?: string;
  children: ReactNode;
}) {
  return (
    <div className="settings-row" id={id ? "settings-" + id : undefined}>
      <div>
        <strong>{label}</strong>
        {detail && <p>{detail}</p>}
      </div>
      <div className="settings-value">{children}</div>
    </div>
  );
}

export function Segments<T extends string | number>({
  label,
  items,
  selected,
  onSelect,
}: {
  label: string;
  items: readonly (readonly [T, string])[];
  selected: T;
  onSelect: (value: T) => void;
}) {
  return (
    <div role="group" className="settings-segments" aria-label={label}>
      {items.map(([id, name]) => (
        <Action key={id} type="button" aria-pressed={selected === id} onClick={() => onSelect(id)}>
          {name}
        </Action>
      ))}
    </div>
  );
}

export function GeneralSettings() {
  const locale = store((s) => s.locale);
  const setLocale = store((s) => s.setLocale);
  const zh = locale === "zh";
  const t = (a: string, b: string) => (zh ? a : b);
  const notices = useAttention((s) => s.mode);
  const delivery = useOutbox((s) => s.delivery);
  const power = store((s) => s.canManageAgents && s.access === "control" && !!s.desk);
  const { quota, autoFold, closeWindow } = useInterface();
  const language = t("界面语言", "Language");
  const notifications = t("待处理提醒", "Notifications");
  const onClose = t("关闭窗口时", "Closing the window");
  const quotaTitle = t("输入框额度", "Composer quota");
  const fold = t("自动折叠执行过程", "Fold completed activity");
  return (
    <>
      <section>
        <h2>{t("工作台", "Workspace")}</h2>
        <SettingsRow id="language" label={language}>
          <Segments
            label={language}
            selected={locale}
            items={[
              ["zh", "简体中文"],
              ["en", "English"],
            ]}
            onSelect={setLocale}
          />
        </SettingsRow>
        <SettingsRow
          id="notices"
          label={notifications}
          detail={t(
            "有提问或审批时通知我，隐藏具体内容。",
            "Notify me about questions and approvals without showing their content.",
          )}
        >
          <Choice
            aria-label={notifications}
            value={notices}
            onChange={(e) => {
              const mode = modeFor(e.target.value);
              useAttention.getState().configure(mode);
              if (
                mode !== "off" &&
                "Notification" in window &&
                Notification.permission === "default" &&
                platform.kind === "dev"
              )
                void Notification.requestPermission().catch(() => {});
            }}
          >
            <option value="background">{t("仅在后台", "In background")}</option>
            <option value="always">{t("始终提醒", "Always")}</option>
            <option value="off">{t("静音", "Muted")}</option>
          </Choice>
        </SettingsRow>
        {platform.kind === "tauri" && !platform.isMobileOS && (
          <SettingsRow
            id="close"
            label={onClose}
            detail={
              closeWindow === "smart"
                ? t(
                    "有任务或未保存的工作时留在后台，空闲时退出。",
                    "Stay in the background while busy or with unsaved work. Quit when idle.",
                  )
                : closeWindow === "tray"
                  ? t(
                      "隐藏窗口。没有托盘时先询问。",
                      "Hide the window. Ask when no tray is available.",
                    )
                  : t(
                      "退出前检查运行中的任务和未保存的工作。",
                      "Review active tasks and unsaved work before quitting.",
                    )
            }
          >
            <Choice
              aria-label={onClose}
              value={closeWindow}
              onChange={(e) =>
                saveInterface({
                  closeWindow:
                    e.target.value === "tray" ? "tray" : e.target.value === "ask" ? "ask" : "smart",
                })
              }
            >
              <option value="smart">{t("智能后台", "Smart")}</option>
              <option value="tray">{t("留在托盘", "Keep in tray")}</option>
              <option value="ask">{t("每次询问", "Always ask")}</option>
            </Choice>
          </SettingsRow>
        )}
      </section>
      <section>
        <h2>{t("对话", "Conversation")}</h2>
        <SettingsRow
          id="delivery"
          label={t("任务运行时发送消息", "Sending during a task")}
          detail={
            delivery === "queue"
              ? t("当前轮次结束后，按顺序发送。", "Send in order after the current turn.")
              : t("优先使用原生引导，不支持时自动排队。", "Steer when supported, otherwise queue.")
          }
        >
          <Choice
            aria-label={t("消息发送方式", "Message delivery")}
            value={delivery}
            onChange={(e) => chooseDelivery(e.target.value === "steer" ? "steer" : "queue")}
          >
            <option value="queue">{t("排队", "Queue")}</option>
            <option value="steer">{t("引导", "Steer")}</option>
          </Choice>
        </SettingsRow>
        <SettingsRow
          id="quota"
          label={quotaTitle}
          detail={
            quota === "hidden"
              ? t(
                  "隐藏余量，仍可在总用量中查看记录。",
                  "Hide the indicator. Records remain available in Total usage.",
                )
              : quota
                ? t(
                    "在输入框的额度菜单中固定窗口。窗口不可用时显示最低余量。",
                    "Pin a window from the composer. Shows the lowest remaining limit when unavailable.",
                  )
                : t(
                    "显示当前助手可用额度最低的时间窗口。",
                    "Show the lowest remaining limit for this assistant.",
                  )
          }
        >
          <Choice
            aria-label={quotaTitle}
            value={quota}
            onChange={(e) => saveInterface({ quota: e.target.value })}
          >
            <option value="">{t("最低余量", "Lowest remaining")}</option>
            {quota && quota !== "hidden" ? (
              <option value={quota}>{t("已固定窗口", "Pinned window")}</option>
            ) : null}
            <option value="hidden">{t("隐藏", "Hide")}</option>
          </Choice>
        </SettingsRow>
        <SettingsRow
          id="fold"
          label={fold}
          detail={t(
            "成功后收起工具记录，保留错误和待办。",
            "Collapse successful tool activity. Keep errors and requests visible.",
          )}
        >
          <Action
            type="button"
            className="settings-toggle"
            role="switch"
            aria-checked={autoFold}
            aria-label={fold}
            onClick={() => saveInterface({ autoFold: !autoFold })}
          />
        </SettingsRow>
      </section>
      {power && (
        <section id="settings-power">
          <h2>{t("电源 · 主机", "Power · Host")}</h2>
          <Power />
        </section>
      )}
    </>
  );
}

export function SendKeySetting() {
  const zh = store((s) => s.locale === "zh");
  const selected = useInterface((s) => s.sendKey);
  const label = zh ? "发送键" : "Send key";
  const mod = /mac/i.test(navigator.platform) ? "⌘ Enter" : "Ctrl + Enter";
  return (
    <SettingsRow
      id="send"
      label={label}
      detail={
        selected === "enter"
          ? zh
            ? "用 Shift + Enter 换行。"
            : "Use Shift + Enter for a new line."
          : zh
            ? "用 Enter 换行。此设置优先于相同的发送快捷键。"
            : "Enter adds a line. Overrides matching send shortcuts."
      }
    >
      <Segments
        label={label}
        selected={selected}
        items={[
          ["enter", "Enter"],
          ["modEnter", mod],
        ]}
        onSelect={(sendKey) => saveInterface({ sendKey })}
      />
    </SettingsRow>
  );
}
