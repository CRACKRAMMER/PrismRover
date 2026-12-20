import { ListChecks, X } from "lucide-react";
import { useEffect } from "react";
import { Action } from "./Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

export function PromptMode({
  plan,
  disabled,
  onChange,
}: {
  plan: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const requested = useWorkbenchStore((s) => s.planRequest);
  useEffect(() => {
    if (!requested) return;
    const s = useWorkbenchStore.getState();
    useWorkbenchStore.setState({ planRequest: null });
    if (
      !disabled &&
      requested ===
        JSON.stringify([s.activeNodeId, s.activeWorktreeId, s.activeThreadId])
    ) {
      onChange(true);
      document
        .querySelector<HTMLTextAreaElement>(".prompt-box [role=textbox]")
        ?.focus();
    }
  }, [requested, disabled, onChange]);
  if (!plan) return null;
  return (
    <Action
      type="button"
      className="planning-badge"
      disabled={disabled}
      onClick={() => onChange(false)}
      title={zh ? "取消规划" : "Exit Plan mode"}
    >
      <ListChecks size={15} />
      {zh ? "规划" : "Plan"}
      <X size={13} />
    </Action>
  );
}
