import { PrismProvider } from "@crackrammer/prism-design-react";
import { useMemo, type CSSProperties, type ReactNode } from "react";
import { activeAppearance, configFor, useAppearance } from "./appearance";
import { useSyncLoop } from "./sync";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

export function AppearanceRoot({ children }: { children: ReactNode }) {
  const mode = useWorkbenchStore((s) => s.themePreference);
  const locale = useWorkbenchStore((s) => s.locale);
  const value = useAppearance(activeAppearance);
  const { local, shared } = value;
  const config = useMemo(() => configFor(value), [value]);
  const preset = shared.style !== "rover";
  const density = local.density && local.density !== "auto" ? local.density : preset ? "default" : "compact";
  const glass = shared.style === "glass";
  const metrics = {
    "--rover-opacity": (local.opacity ?? (glass ? 86 : 100)) + "%",
    "--rover-blur": (local.blur ?? (glass ? 18 : 0)) + "px",
    "--rover-font-delta": (config.variables?.fontSize ?? 14) - 14 + "px",
  } as CSSProperties;
  useSyncLoop();
  return (
    <PrismProvider
      config={config}
      mode={mode}
      density={density}
      motion={local.motion}
      locale={locale === "zh" ? "zh-CN" : "en-US"}
      className="rover-provider"
    >
      <div
        className="rover-root"
        data-theme-mode={mode}
        data-design={shared.style}
        data-palette={preset || undefined}
        data-tinted={!!shared.accent || undefined}
        data-font={local.font ?? "auto"}
        data-scale={config.variables?.fontSize ?? undefined}
        data-density={local.density ?? "auto"}
        data-radius={local.radius !== undefined || preset || undefined}
        data-editor={local.editor ?? "auto"}
        data-glass={glass || local.opacity !== undefined || local.blur !== undefined || undefined}
        style={metrics}
      >
        {children}
      </div>
    </PrismProvider>
  );
}
