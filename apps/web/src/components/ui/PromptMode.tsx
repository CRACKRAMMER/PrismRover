import { ListChecks, X } from "lucide-react";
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
