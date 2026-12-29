import {
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { X, ChevronUp, ChevronDown } from "lucide-react";
import { Action } from "../ui/Controls";
import {
  moveRailTab,
  nearestRailTab,
  reconcileRailOrder,
} from "./railOrder.logic";
export interface RailTab {
  id: string;
  label: string;
  name: string;
  icon: ReactNode;
  active: boolean;
  dirty?: boolean;
  saving?: boolean;
  live?: boolean;
  badge?: number;
  activate: () => void;
  close: () => void;
}

const orders = new Map<string, readonly string[]>();
export function useRailOrder(scope: string, items: RailTab[]) {
  const [stored, set] = useState(() => ({
    scope,
    order: orders.get(scope) ?? [],
  }));
  const order = reconcileRailOrder(
    stored.scope === scope ? stored.order : (orders.get(scope) ?? []),
    items.map((i) => i.id),
  );
  const byId = new Map(items.map((item) => [item.id, item]));
  const sorted = order.map((id) => byId.get(id)!);
  const signature = JSON.stringify(order);
  useLayoutEffect(() => {
    orders.delete(scope);
    orders.set(scope, order);
    const oldest = orders.keys().next().value;
    if (oldest !== undefined && orders.size > 64) orders.delete(oldest);
    if (stored.scope !== scope || signature !== JSON.stringify(stored.order))
      set({ scope, order });
  }, [scope, signature]);
  const move = (id: string, to: string) =>
    set({ scope, order: moveRailTab(order, id, to) });
  const close = (item: RailTab) => {
    if (item.saving) return;
    const next = nearestRailTab(order, item.id);
    item.close();
    if (item.active && !item.dirty && next) byId.get(next)?.activate();
  };
  return { sorted, move, close, signature };
}
type Model = ReturnType<typeof useRailOrder>;

export function DocumentRail({
  model,
  zh,
  bar,
}: {
  model: Model;
  zh: boolean;
  bar: RefObject<HTMLDivElement | null>;
}) {
  const { sorted, move, close } = model;
  const dragging = useRef<string | null>(null);
  const [hover, mark] = useState<string | null>(null);
  const reset = () => {
    dragging.current = null;
    mark(null);
  };
  function focusAt(i: number) {
    const el = bar.current?.children[i]?.querySelector("button");
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  return (
    <div
      ref={bar}
      className="document-tabs"
      data-pd-no-swipe=""
      role="group"
      aria-label={zh ? "工作区标签" : "Workspace tabs"}
    >
      {sorted.map((item, i) => (
        <div
          key={item.id}
          aria-current={item.active}
          draggable
          data-drop={hover === item.id ? "" : undefined}
          onDragStart={(e) => {
            dragging.current = item.id;
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("application/x-prismrover-tab", "1");
          }}
          onDragEnd={reset}
          onDragOver={(e) => {
            if (!dragging.current) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            mark(dragging.current !== item.id ? item.id : null);
            const list = bar.current;
            if (list) {
              const rect = list.getBoundingClientRect();
              if (e.clientX < rect.left + 18) list.scrollLeft -= 14;
              else if (e.clientX > rect.right - 18) list.scrollLeft += 14;
            }
          }}
          onDrop={(e) => {
            if (!dragging.current) return;
            e.preventDefault();
            e.stopPropagation();
            move(dragging.current, item.id);
            reset();
          }}
          onMouseDown={(e) => {
            if (e.button === 1) e.preventDefault();
          }}
          onAuxClick={(e) => {
            if (e.button === 1) {
              e.preventDefault();
              close(item);
            }
          }}
          onKeyDown={(e) => {
            if (
              e.defaultPrevented ||
              e.nativeEvent.isComposing ||
              e.ctrlKey ||
              e.metaKey
            )
              return;
            if (e.key === "Delete" && !e.altKey && !e.shiftKey) {
              e.preventDefault();
              e.stopPropagation();
              close(item);
              if (!item.dirty && !item.saving)
                requestAnimationFrame(() =>
                  focusAt(Math.min(i, sorted.length - 2)),
                );
              return;
            }
            const direction =
              e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
            if (e.altKey && e.shiftKey && direction) {
              e.preventDefault();
              e.stopPropagation();
              const adjacent = sorted[i + direction];
              if (adjacent) {
                move(item.id, adjacent.id);
                requestAnimationFrame(() => focusAt(i + direction));
              }
              return;
            }
            if (
              e.altKey ||
              e.shiftKey ||
              (!direction && e.key !== "Home" && e.key !== "End")
            )
              return;
            e.preventDefault();
            e.stopPropagation();
            const target = direction
              ? (i + direction + sorted.length) % sorted.length
              : e.key === "Home"
                ? 0
                : sorted.length - 1;
            sorted[target]?.activate();
            focusAt(target);
          }}
        >
          <Action
            title={item.name}
            aria-pressed={item.active}
            aria-description={
              zh
                ? "左右键切换，Alt + Shift + 左右键移动，Delete 关闭"
                : "Use arrow keys to switch, Alt + Shift + arrows to move, Delete to close"
            }
            onClick={item.activate}
          >
            {item.icon}
            {item.live && (
              <i
                className="command-live"
                aria-label={zh ? "命令执行中" : "Running command"}
              />
            )}
            <span>{item.label}</span>
            {item.dirty && <b aria-label={zh ? "未保存" : "Unsaved"}>●</b>}
            {!!item.badge && (
              <small className="tool-tab-badge">{item.badge}</small>
            )}
          </Action>
          <Action
            aria-label={(zh ? "关闭 " : "Close ") + item.label}
            disabled={item.saving}
            onClick={() => close(item)}
          >
            <X size={13} />
          </Action>
        </div>
      ))}
    </div>
  );
}

export function RailPicker({
  model,
  zh,
  dismiss,
}: {
  model: Model;
  zh: boolean;
  dismiss: () => void;
}) {
  const { sorted, move, close } = model;
  return (
    <div className="tab-picker">
      {sorted.map((item, i) => (
        <div key={item.id} aria-current={item.active}>
          <Action
            onClick={() => {
              dismiss();
              item.activate();
            }}
          >
            {item.icon}
            <span>{item.name}</span>
            {item.dirty && <b>{zh ? "未保存" : "Unsaved"}</b>}
            {!!item.badge && <b>{item.badge}</b>}
          </Action>
          {sorted.length > 1 && (
            <>
              <Action
                aria-label={(zh ? "上移 " : "Move up ") + item.label}
                disabled={!i}
                onClick={() => move(item.id, sorted[i - 1].id)}
              >
                <ChevronUp size={15} />
              </Action>
              <Action
                aria-label={(zh ? "下移 " : "Move down ") + item.label}
                disabled={i === sorted.length - 1}
                onClick={() => move(item.id, sorted[i + 1].id)}
              >
                <ChevronDown size={15} />
              </Action>
            </>
          )}
          <Action
            aria-label={(zh ? "关闭 " : "Close ") + item.label}
            disabled={item.saving}
            onClick={() => {
              dismiss();
              close(item);
            }}
          >
            <X size={16} />
          </Action>
        </div>
      ))}
    </div>
  );
}
