import { Splitter } from "@crackrammer/prism-design-react";
import { useInterface } from "@/store/interfacePreferences";
import { borrowSidebar, panelWidth, widePanel, type Widths } from "./panelWidth.logic";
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
// The two splitters retain their own sizes. A wide editor only borrows the
// project rail for as long as it is actually on screen.
export const SingleWorkspace=createContext(false);
const BorrowRail=createContext<((active:boolean)=>void)|null>(null);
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
  const [{width,available}, measure] = useState({width:0,available:0});
  useLayoutEffect(() => {
    const el = box.current!;
    const frame=el.closest(".desktop-layout")??el;
    const resize=()=>{
      const next=Math.max(1,el.clientWidth-handle);
      const total=frame.clientWidth;
      measure(s=>s.width===next&&s.available===total?s:{width:next,available:total});
    };
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    observer.observe(frame);
    resize();
    return () => observer.disconnect();
  }, []);
  const tools = useWorkbenchStore((s) => s.inspectorOpen);
  const collapsed = useWorkbenchStore((s) => s.sidebarCollapsed);
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const key = sidebar ? "projects" : "tools";
  const [professional,setWide]=useState(false);
  const preference=useInterface(s=>s.editorLayout);
  const wide=widePanel(professional,preference);
  const [borrowed,borrow]=useState(false);
  const requestRail=useContext(BorrowRail);
  useLayoutEffect(()=>{
    if(sidebar||!tools||!wide||!requestRail)return;
    requestRail(true);
    return ()=>requestRail(false);
  },[sidebar,tools,wide,requestRail]);
  const [sizes, resize] = useState<Sizes>(() =>
    sidebar
      ? { projects: widths.get("projects")?.px }
      : {
          tools: widths.get("tools")?.px,
          editor: widths.get("editor")?.px,
          locked: widths.get("locked")?.px,
        },
  );
  const pane = panelWidth(width,wide,sizes,available);
  const sizeKey = sidebar ? "projects" : pane.key;
  const update = (k: keyof Sizes, px?: number) => {
    if (px === undefined) widths.delete(k);
    else widths.set(k, { px });
    resize((s) => ({ ...s, [k]: px }));
  };
  const temporary=sidebar&&borrowSidebar(available,tools,borrowed);
  const open=sidebar?!collapsed&&!temporary:tools&&!sheet;
  const sheetOpen = !sidebar && sheet && tools;
  const wasSheet=useRef(false);
  useLayoutEffect(()=>{
    const returning=wasSheet.current&&!sheetOpen&&!tools;
    wasSheet.current=sheetOpen;
    if(!returning)return;
    const el=box.current;
    const frame=requestAnimationFrame(()=>{
      if(!el||el.closest("[inert]")||document.activeElement!==document.body)return;
      el.querySelector<HTMLElement>(".overview-trigger, .workspace-heading button:not(:disabled)")?.focus({preventScroll:true});
    });
    return ()=>cancelAnimationFrame(frame);
  },[sheetOpen,tools]);
  // Preserve the requested size when a temporary window resize clamps either pane.
  const limit = sidebar
    ? Math.min(480, width - (tools ? 724 : 410))
    : width - 320;
  const min = sidebar ? 220 : Math.min(320, width * 0.43);
  const first = sidebar
    ? (sizes.projects ?? (width < 952 ? 220 : 256))
    : width - pane.actual;
  const ratio = (px: number) => (width ? (100 * px) / width : 50);
  return (
    <div className="min-w-0 flex-1 h-full relative" ref={box}>
      <BorrowRail.Provider value={sidebar ? borrow : null}>
      <SingleWorkspace.Provider value={sheetOpen}>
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
          data-temporary={temporary||undefined}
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
      </SingleWorkspace.Provider>
      </BorrowRail.Provider>
    </div>
  );
}
