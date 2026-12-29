import { dispatchViewAction } from "@/shortcuts/actions";
import { leaveSettings } from "@/store/settingsTransitions";
import { connectedHost } from "@/store/hostStatus.logic";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Action } from "../ui/Controls";
import { SettingsRow } from "./GeneralSettings";

export function ContinueSetting() {
  const zh = store((s) => s.locale === "zh");
  const host = store(connectedHost);
  const thread = store((s) => s.activeThreadId);
  const possible = store(
    (s) =>
      s.workspaceView === "chat" &&
      s.access === "control" &&
      s.threads.some((t) => t.id === thread),
  );
  const open = () =>
    leaveSettings(() => {
      const current = () => {
        const s = store.getState();
        return (
          !!host &&
          connectedHost(s) === host &&
          thread === s.activeThreadId &&
          s.workspaceView === "chat" &&
          s.access === "control"
        );
      };
      if (!current()) return;
      store.setState({ settingsOpen: false, settingsIndex: false, archiveReturn: undefined });
      requestAnimationFrame(() => {
        if (current() && !dispatchViewAction("continuity.open"))
          store
            .getState()
            .showToast(
              zh
                ? "请在对话输入框的添加菜单中打开接续"
                : "Open continuity from the composer’s Add menu.",
              "info",
            );
      });
    });
  return (
    <SettingsRow
      id="continuation"
      label={zh ? "草稿接续" : "Draft continuity"}
      detail={
        zh
          ? "在会话中按设备授权。未发送的草稿默认保存在此设备，接续会保留原稿。"
          : "Approve devices per conversation. Unsent drafts stay here by default. Continuing keeps the original."
      }
    >
      {possible && thread && host ? (
        <Action className="wb-secondary" onClick={open}>
          {zh ? "管理当前会话" : "Manage this chat"}
        </Action>
      ) : (
        <span className="wb-note">{zh ? "在对话中管理" : "Manage in chat"}</span>
      )}
    </SettingsRow>
  );
}
