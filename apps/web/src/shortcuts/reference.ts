import { platform } from "@/platform";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

export function writeReference(
  value: string | undefined,
  key: "number" | "review" | "chat",
) {
  if (!value || window.getSelection()?.toString()) return false;
  const { transport, locale, showToast } = useWorkbenchStore.getState();
  const zh = locale === "zh";
  const success = {
    number: zh ? "已复制合并请求编号" : "Review number copied",
    review: zh ? "已复制合并请求链接" : "Review link copied",
    chat: zh
      ? "已复制会话引用，可粘贴到命令面板"
      : "Conversation reference copied. Paste in the command palette.",
  };
  void platform.clipboard.writeText(value).then(
    () => {
      if (useWorkbenchStore.getState().transport === transport)
        showToast(success[key], "success");
    },
    () => {
      if (useWorkbenchStore.getState().transport === transport)
        showToast(
          zh
            ? "复制失败，请检查剪贴板权限"
            : "Could not copy. Check clipboard access.",
          "error",
        );
    },
  );
  return true;
}
