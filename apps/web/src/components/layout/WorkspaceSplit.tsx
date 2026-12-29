import { Splitter } from "@crackrammer/prism-design-react";
import { panelWidth, type Widths } from "./panelWidth.logic";
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { LocalDrafts } from "@/store/persistent";

const widths = new LocalDrafts<{ px: number }>("layout", (v) =>
  Number.isFinite(v.px),
);
const handle = 8;
type Sizes = Widths & { projects?: number };
const PanelLayout = createContext<{
  setWide: (value: boolean) => void;
  locked: boolean;
  toggle: () => void;
} | null>(null);

export function useEditorWidth(wide: boolean) {
  const panel = useContext(PanelLayout);
  const set = panel?.setWide;
  useLayoutEffect(() => {
    if (!wide || !set) return;
    set(true);
    return () => set(false);
  }, [wide, set]);
  return panel && (wide || panel.locked) ? panel : null;
}

export function WorkspaceSplit({
  children,
  sidebar = false,
  sheet = false,
}: {
  children: [ReactNode, ReactNode];
  sidebar?: boolean;
  sheet?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, measure] = useState(0);
  useLayoutEffect(() => {
    const el = box.current!;
    const resize = () => measure(Math.max(1, el.clientWidth - handle));
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    resize();
    return () => observer.disconnect();
  }, []);
  const tools = useWorkbenchStore((s) => s.inspectorOpen);
  const setInspectorOpen = useWorkbenchStore((s) => s.setInspectorOpen);
  const collapsed = useWorkbenchStore((s) => s.sidebarCollapsed);
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const key = sidebar ? "projects" : "tools";
  const [wide, setWide] = useState(false);
  const [sizes, resize] = useState<Sizes>(() =>
    sidebar
      ? { projects: widths.get("projects")?.px }
      : {
          tools: widths.get("tools")?.px,
          editor: widths.get("editor")?.px,
          locked: widths.get("locked")?.px,
        },
  );
  const pane = panelWidth(width, wide, sizes);
  const sizeKey = sidebar ? "projects" : pane.key;
  const update = (k: keyof Sizes, px?: number) => {
    if (px === undefined) widths.delete(k);
    else widths.set(k, { px });
    resize((s) => ({ ...s, [k]: px }));
  };
  const viewportWidth =
    typeof window !== "undefined" ? window.innerWidth : width + handle;
  const open = sidebar
    ? !collapsed && !(tools && viewportWidth < 1050)
    : tools && !sheet;
  const sheetOpen = !sidebar && sheet && tools;
  // Preserve the requested size when a temporary window resize clamps either pane.
  const limit = sidebar
    ? Math.min(480, width - (tools ? 724 : 410))
    : width - 320;
  const min = sidebar ? 208 : Math.min(360, width * 0.43);
  const first = sidebar
    ? (sizes.projects ?? (width < 952 ? 212 : 248))
    : width - pane.actual;
  const ratio = (px: number) => (width ? (100 * px) / width : 50);
  return (
    <div className="min-w-0 flex-1 h-full relative" ref={box}>
      {sheetOpen && (
        <div
          aria-hidden="true"
          className="inspector-sheet-backdrop"
          onClick={() => setInspectorOpen(false)}
        />
      )}
      <PanelLayout.Provider
        value={
          sidebar || sheet
            ? null
            : {
                setWide,
                locked: sizes.locked !== undefined,
                toggle: () =>
                  update(
                    "locked",
                    sizes.locked !== undefined ? undefined : pane.actual,
                  ),
              }
        }
      >
        <Splitter
          className="workspace-split"
          data-side={key}
          data-collapsed={!open || undefined}
          data-sheet={sheetOpen ? "" : undefined}
          label={
            sidebar
              ? zh
                ? "调整项目侧栏宽度"
                : "Resize project sidebar"
              : zh
                ? "调整工作面板宽度"
                : "Resize workspace panel"
          }
          disabled={!open}
          min={ratio(min)}
          max={ratio(limit)}
          value={ratio(first)}
          step={ratio(16)}
          onDoubleClick={(event) => {
            if (
              (event.target as HTMLElement).closest("[role=separator]")
                ?.parentElement !== event.currentTarget
            )
              return;
            update(sizeKey);
          }}
          onChange={(v) => {
            const px = Math.round((width * (sidebar ? v : 100 - v)) / 100);
            update(sizeKey, px);
          }}
        >
          {children}
        </Splitter>
      </PanelLayout.Provider>
    </div>
  );
}
