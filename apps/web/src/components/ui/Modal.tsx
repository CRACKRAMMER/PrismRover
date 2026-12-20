import { Action } from "@/components/ui/Controls";
import type { ReactNode } from "react";
import { Dialog } from "@crackrammer/prism-design-react";
import { useT } from "@/store/useWorkbenchStore";
import { X } from "lucide-react";

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: ReactNode;
  maxWidthClass?: string;
}

export function Modal({ open, onClose, title, subtitle, children, maxWidthClass }: ModalProps) {
  const t = useT();
  if (!open) return null;
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Content aria-label={title} className={`prism-modal ${maxWidthClass ?? ""}`}>
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="min-w-0">
            <h1 className="text-[14px] font-semibold tracking-tight text-[var(--text-primary)]">{title}</h1>
            {subtitle && <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">{subtitle}</p>}
          </div>
          <Action
            type="button"
            onClick={onClose}
            aria-label={t("modal.close")}
            className="prism-focus flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </Action>
        </div>
        <div className="overflow-y-auto p-4">{children}</div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
