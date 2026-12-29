import "./drawer.css";
import { brandName } from "@/platform/workspaces";
import { Dialog } from "@crackrammer/prism-design-react";
import { PrismLogo } from "@/components/ui/PrismLogo";
import { SidebarContent } from "@/components/layout/Sidebar";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

export function MobileDrawer() {
  const open = useWorkbenchStore((s) => s.mobileDrawerOpen);
  const setOpen = useWorkbenchStore((s) => s.setMobileDrawerOpen);
  const t = useT();
  return open ? (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      placement="left"
      swipeToClose
      className="rover-drawer"
      closeLabel={t("modal.close")}
      title={
        <span className="flex items-center gap-2">
          <PrismLogo size={16} />
          {brandName}
        </span>
      }
    >
      <SidebarContent mobileDrawer onNavigate={() => setOpen(false)} />
    </Dialog>
  ) : null;
}
