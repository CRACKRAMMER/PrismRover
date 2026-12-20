import { useId, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import type { PermissionPolicy } from "@prism-rover/protocol";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { Action } from "./Controls";
import { useAnchoredMenu } from "./useAnchoredMenu";

export function PolicyPicker({
  value,
  disabled,
  onChange,
  onOpen,
}: {
  value: PermissionPolicy;
  disabled?: boolean;
  onChange: (policy: PermissionPolicy) => void;
  onOpen?: () => void;
}) {
  const t = useT();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const [menu, show] = useState<{ anchor: HTMLElement; page: string } | null>(
    null,
  );
  const popup = useAnchoredMenu(menu, () => show(null));
  const id = useId();
  const title = zh ? "访问模式" : "Access mode";
  const modes = ["request_review", "auto", "turbo"] as const;
  return (
    <>
      <Action
        type="button"
        className="policy-trigger"
        data-policy={value}
        title={t(`thread.policy.${value}Hint`)}
        aria-expanded={!!menu}
        aria-controls={menu ? id : undefined}
        disabled={disabled}
        onClick={(e) => {
          onOpen?.();
          show(menu ? null : { anchor: e.currentTarget, page: "policy" });
        }}
      >
        <span className="truncate">{t(`thread.policy.${value}`)}</span>
        <ChevronDown size={13} />
      </Action>
      {menu &&
        createPortal(
          <div
            className="runtime-menu policy-menu"
            id={id}
            ref={popup}
            role="group"
            aria-label={title}
            tabIndex={-1}
          >
            <header>{title}</header>
            {modes.map((mode) => (
              <Action
                key={mode}
                type="button"
                className="model-row"
                aria-pressed={value === mode}
                disabled={disabled}
                onClick={() => {
                  show(null);
                  menu.anchor.focus({ preventScroll: true });
                  if (mode !== value) onChange(mode);
                }}
              >
                <span className="model-name">
                  <span>{t(`thread.policy.${mode}`)}</span>
                  <small>{t(`thread.policy.${mode}Hint`)}</small>
                </span>
                {value === mode && <Check size={15} />}
              </Action>
            ))}
          </div>,
          menu.anchor.closest(".rover-root") ?? document.body,
        )}
    </>
  );
}
