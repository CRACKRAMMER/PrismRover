import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Info,
  SlidersHorizontal,
} from "lucide-react";
import { Action } from "@/components/ui/Controls";
import { useAnchoredMenu } from "@/components/ui/useAnchoredMenu";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useSidebarPrefs } from "@/store/sidebarPrefs";
import {
  countActiveSidebarFilters,
  type SidebarGroupBy,
  type SidebarSortBy,
  type SidebarStatusFilter,
  type SidebarSubtitleMode,
} from "./sidebarFilter.logic";

type SubmenuId =
  | null
  | "groupBy"
  | "sortBy"
  | "filters"
  | "subtitle"
  | "decorations";

function ToggleSwitch({
  checked,
  label,
  onToggle,
}: {
  checked: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      className={`side-switch ${checked ? "is-on" : ""}`}
    >
      <span className="side-switch-thumb" />
    </button>
  );
}

/**
 * Orca-style sidebar grouping, sorting, archiving, and filtering popover menu.
 * Follows Modern Web Guidance menu & viewport-aware flyout placement patterns
 * (keyboard Escape/Arrow navigation, semantic radio/checkbox roles, and
 * auto-flipping side flyouts that never clip off narrow viewports).
 */
export function SidebarFilterMenu() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const activeNodeId = useWorkbenchStore((s) => s.activeNodeId);
  const threads = useWorkbenchStore((s) => s.threads);
  const agents = useWorkbenchStore((s) => s.agents);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const groupBy = useSidebarPrefs((s) => s.groupBy);
  const sortBy = useSidebarPrefs((s) => s.sortBy);
  const archivedOnly = useSidebarPrefs((s) => s.archivedOnly);
  const statusFilter = useSidebarPrefs((s) => s.statusFilter);
  const providerFilter = useSidebarPrefs((s) => s.providerFilter);
  const unreadOnly = useSidebarPrefs((s) => s.unreadOnly);
  const subtitle = useSidebarPrefs((s) => s.subtitle);
  const showDiffStats = useSidebarPrefs((s) => s.showDiffStats);
  const showProviderBadge = useSidebarPrefs((s) => s.showProviderBadge);
  const showUnreadDot = useSidebarPrefs((s) => s.showUnreadDot);
  const autoPin = useSidebarPrefs((s) => s.autoPin);

  const setGroupBy = useSidebarPrefs((s) => s.setGroupBy);
  const setSortBy = useSidebarPrefs((s) => s.setSortBy);
  const setArchivedOnly = useSidebarPrefs((s) => s.setArchivedOnly);
  const setStatusFilter = useSidebarPrefs((s) => s.setStatusFilter);
  const setProviderFilter = useSidebarPrefs((s) => s.setProviderFilter);
  const setUnreadOnly = useSidebarPrefs((s) => s.setUnreadOnly);
  const resetFilters = useSidebarPrefs((s) => s.resetFilters);
  const setSubtitle = useSidebarPrefs((s) => s.setSubtitle);
  const toggleDecoration = useSidebarPrefs((s) => s.toggleDecoration);
  const setAutoPin = useSidebarPrefs((s) => s.setAutoPin);
  const markAllRead = useSidebarPrefs((s) => s.markAllRead);

  const [menu, setMenu] = useState<{
    anchor: HTMLElement;
    page: string;
  } | null>(null);
  const [submenu, setSubmenu] = useState<SubmenuId>(null);
  const [submenuTop, setSubmenuTop] = useState(0);
  const [submenuFlipLeft, setSubmenuFlipLeft] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(true);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useAnchoredMenu(
    menu,
    () => {
      setSubmenu(null);
      setMenu(null);
    },
    () => setSubmenu(null),
  );

  useEffect(() => {
    if (!menu) setSubmenu(null);
  }, [menu]);

  const activeFiltersCount = countActiveSidebarFilters({
    statusFilter,
    providerFilter,
    unreadOnly,
    archivedOnly,
  });
  const isModified =
    activeFiltersCount > 0 ||
    groupBy !== "project" ||
    sortBy !== "manual" ||
    autoPin;

  const groupLabels: Record<SidebarGroupBy, string> = zh
    ? {
        project: "项目",
        repo: "仓库",
        environment: "运行环境",
        status: "状态",
        none: "不分组",
      }
    : {
        project: "Project",
        repo: "Repo",
        environment: "Environment",
        status: "Status",
        none: "None",
      };

  const sortLabels: Record<SidebarSortBy, string> = zh
    ? {
        manual: "手动顺序",
        recent: "最近活动",
        created: "创建时间",
        name: "名称",
        needs_you: "待处理优先",
      }
    : {
        manual: "Manual Order",
        recent: "Recent Activity",
        created: "Created",
        name: "Name",
        needs_you: "Needs You First",
      };

  const statusLabels: Record<SidebarStatusFilter, string> = zh
    ? {
        all: "全部状态",
        needs_you: "需要你处理",
        working: "运行中",
        idle: "空闲",
        done: "已标记完成",
        error: "异常",
      }
    : {
        all: "All statuses",
        needs_you: "Needs you",
        working: "Working",
        idle: "Idle",
        done: "Marked done",
        error: "Error",
      };

  const subtitleLabels: Record<SidebarSubtitleMode, string> = zh
    ? {
        none: "无",
        branch: "分支",
        model: "模型",
        path: "路径",
      }
    : {
        none: "None",
        branch: "Branch",
        model: "Model",
        path: "Path",
      };

  const openSubmenu = (id: SubmenuId, rowEl?: HTMLElement | null) => {
    setSubmenu(id);
    const parent = popupRef.current;
    if (!parent || !rowEl) return;
    const parentRect = parent.getBoundingClientRect();
    const rowRect = rowEl.getBoundingClientRect();
    setSubmenuTop(Math.max(0, rowRect.top - parentRect.top - 4));
    setSubmenuFlipLeft(parentRect.right + 210 > window.innerWidth - 8);
  };

  // Distinct providers present in current threads + detected agents
  const providerChoices = Array.from(
    new Set([
      ...threads
        .map((t) => t.provider)
        .filter((p): p is string => Boolean(p && p.trim())),
      ...agents.filter((a) => a.available).map((a) => a.id),
    ]),
  );

  return (
    <>
      <Action
        ref={triggerRef}
        type="button"
        aria-label={zh ? "分组与筛选" : "Group and filter"}
        aria-expanded={!!menu}
        title={zh ? "分组、排序与筛选" : "Group, sort & filter"}
        onClick={(e) => {
          if (menu) {
            setMenu(null);
            setSubmenu(null);
          } else {
            setMenu({ anchor: e.currentTarget, page: "filter" });
          }
        }}
        className={`relative ${isModified ? "text-[var(--accent-sky)]" : ""}`}
      >
        <SlidersHorizontal size={13.5} />
        {isModified && (
          <span
            aria-hidden="true"
            className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-[var(--accent-sky)]"
          />
        )}
      </Action>

      {menu &&
        createPortal(
          <div
            ref={popupRef}
            role="menu"
            aria-label={zh ? "侧栏分组与筛选菜单" : "Sidebar display options"}
            className="runtime-menu side-filter-menu"
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" && submenu) {
                e.preventDefault();
                e.stopPropagation();
                setSubmenu(null);
              }
            }}
          >
            {/* Group By */}
            <button
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={submenu === "groupBy"}
              className={`model-row side-filter-row ${submenu === "groupBy" ? "is-open" : ""}`}
              onMouseEnter={(e) => openSubmenu("groupBy", e.currentTarget)}
              onClick={(e) =>
                openSubmenu(
                  submenu === "groupBy" ? null : "groupBy",
                  e.currentTarget,
                )
              }
            >
              <span className="flex-1 text-left">
                {zh ? "分组方式" : "Group By"}
              </span>
              <span className="side-filter-val">{groupLabels[groupBy]}</span>
              <ChevronRight size={13} className="shrink-0 opacity-60" />
            </button>

            {/* Sort By */}
            <button
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={submenu === "sortBy"}
              className={`model-row side-filter-row ${submenu === "sortBy" ? "is-open" : ""}`}
              onMouseEnter={(e) => openSubmenu("sortBy", e.currentTarget)}
              onClick={(e) =>
                openSubmenu(
                  submenu === "sortBy" ? null : "sortBy",
                  e.currentTarget,
                )
              }
            >
              <span className="flex-1 text-left">
                {zh ? "排序方式" : "Sort By"}
              </span>
              <span className="side-filter-val">{sortLabels[sortBy]}</span>
              <ChevronRight size={13} className="shrink-0 opacity-60" />
            </button>

            {/* Archived Only */}
            <div
              className="side-filter-toggle-row"
              onMouseEnter={() => setSubmenu(null)}
              onClick={() => setArchivedOnly(!archivedOnly)}
            >
              <span className="flex-1 text-left">
                {zh ? "仅看已归档" : "Archived Only"}
              </span>
              <ToggleSwitch
                checked={archivedOnly}
                label={zh ? "仅看已归档" : "Archived Only"}
                onToggle={() => setArchivedOnly(!archivedOnly)}
              />
            </div>

            <hr aria-hidden="true" className="side-filter-sep" />

            {/* Advanced Collapsible Header */}
            <button
              type="button"
              aria-expanded={advancedOpen}
              className="model-row side-filter-adv"
              onMouseEnter={() => setSubmenu(null)}
              onClick={() => setAdvancedOpen((v) => !v)}
            >
              <span className="flex-1 text-left">
                {zh ? "高级选项" : "Advanced"}
              </span>
              {advancedOpen ? (
                <ChevronUp size={13} className="opacity-60" />
              ) : (
                <ChevronDown size={13} className="opacity-60" />
              )}
            </button>

            {advancedOpen && (
              <>
                <hr aria-hidden="true" className="side-filter-sep" />

                {/* Filters */}
                <button
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={submenu === "filters"}
                  className={`model-row side-filter-row ${submenu === "filters" ? "is-open" : ""}`}
                  onMouseEnter={(e) => openSubmenu("filters", e.currentTarget)}
                  onClick={(e) =>
                    openSubmenu(
                      submenu === "filters" ? null : "filters",
                      e.currentTarget,
                    )
                  }
                >
                  <span className="flex-1 text-left">
                    {zh ? "筛选条件" : "Filters"}
                  </span>
                  {activeFiltersCount > 0 && (
                    <span className="font-mono-num rounded-full bg-[var(--accent-sky)]/15 px-1.5 py-px text-[10px] font-semibold text-[var(--accent-sky)]">
                      {activeFiltersCount}
                    </span>
                  )}
                  <ChevronRight size={13} className="shrink-0 opacity-60" />
                </button>

                {/* Subtitle */}
                <button
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={submenu === "subtitle"}
                  className={`model-row side-filter-row ${submenu === "subtitle" ? "is-open" : ""}`}
                  onMouseEnter={(e) => openSubmenu("subtitle", e.currentTarget)}
                  onClick={(e) =>
                    openSubmenu(
                      submenu === "subtitle" ? null : "subtitle",
                      e.currentTarget,
                    )
                  }
                >
                  <span className="flex-1 text-left">
                    {zh ? "副标题" : "Subtitle"}
                  </span>
                  <span className="side-filter-val">
                    {subtitleLabels[subtitle]}
                  </span>
                  <ChevronRight size={13} className="shrink-0 opacity-60" />
                </button>

                {/* Decorations */}
                <button
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={submenu === "decorations"}
                  className={`model-row side-filter-row ${submenu === "decorations" ? "is-open" : ""}`}
                  onMouseEnter={(e) =>
                    openSubmenu("decorations", e.currentTarget)
                  }
                  onClick={(e) =>
                    openSubmenu(
                      submenu === "decorations" ? null : "decorations",
                      e.currentTarget,
                    )
                  }
                >
                  <span className="flex-1 text-left">
                    {zh ? "显示装饰" : "Decorations"}
                  </span>
                  <ChevronRight size={13} className="shrink-0 opacity-60" />
                </button>

                {/* Auto Pin */}
                <div
                  className="side-filter-toggle-row"
                  onMouseEnter={() => setSubmenu(null)}
                  onClick={() => setAutoPin(!autoPin)}
                >
                  <span className="flex flex-1 items-center gap-1.5 text-left">
                    <span>{zh ? "自动置顶" : "Auto Pin"}</span>
                    <span
                      title={
                        zh
                          ? "自动将运行中与待处理的会话置顶到顶部「已置顶」区"
                          : "Automatically pin active working and Needs You threads to the Pinned section"
                      }
                      className="inline-flex text-[var(--text-muted)]"
                    >
                      <Info size={12} />
                    </span>
                  </span>
                  <ToggleSwitch
                    checked={autoPin}
                    label={zh ? "自动置顶" : "Auto Pin"}
                    onToggle={() => setAutoPin(!autoPin)}
                  />
                </div>

                {/* Mark All as Read */}
                <button
                  type="button"
                  role="menuitem"
                  className="model-row side-filter-row"
                  onMouseEnter={() => setSubmenu(null)}
                  onClick={() => {
                    markAllRead(activeNodeId, threads);
                    showToast(
                      zh ? "已将全部会话标为已读" : "Marked all threads as read",
                      "success",
                    );
                    setMenu(null);
                  }}
                >
                  <span className="flex-1 text-left">
                    {zh ? "全部标为已读" : "Mark All as Read"}
                  </span>
                </button>
              </>
            )}

            {/* Flyout Submenu */}
            {submenu && (
              <div
                role="menu"
                className={`side-submenu ${submenuFlipLeft ? "is-left" : "is-right"}`}
                style={{ top: `${submenuTop}px` }}
              >
                {submenu === "groupBy" &&
                  (
                    ["project", "repo", "environment", "status", "none"] as SidebarGroupBy[]
                  ).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      role="menuitemradio"
                      aria-checked={groupBy === mode}
                      className="model-row side-filter-row"
                      onClick={() => {
                        setGroupBy(mode);
                        setSubmenu(null);
                      }}
                    >
                      <span className="flex-1 text-left">
                        {groupLabels[mode]}
                      </span>
                      {groupBy === mode && (
                        <Check size={13.5} className="shrink-0 text-[var(--accent-sky)]" />
                      )}
                    </button>
                  ))}

                {submenu === "sortBy" &&
                  (
                    ["manual", "recent", "created", "name", "needs_you"] as SidebarSortBy[]
                  ).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      role="menuitemradio"
                      aria-checked={sortBy === mode}
                      className="model-row side-filter-row"
                      onClick={() => {
                        setSortBy(mode);
                        setSubmenu(null);
                      }}
                    >
                      <span className="flex-1 text-left">
                        {sortLabels[mode]}
                      </span>
                      {sortBy === mode && (
                        <Check size={13.5} className="shrink-0 text-[var(--accent-sky)]" />
                      )}
                    </button>
                  ))}

                {submenu === "filters" && (
                  <>
                    <div className="side-submenu-title">
                      {zh ? "按状态" : "Status"}
                    </div>
                    {(
                      ["all", "needs_you", "working", "idle", "error", "done"] as SidebarStatusFilter[]
                    ).map((st) => (
                      <button
                        key={st}
                        type="button"
                        role="menuitemradio"
                        aria-checked={statusFilter === st}
                        className="model-row side-filter-row"
                        onClick={() => setStatusFilter(st)}
                      >
                        <span className="flex-1 text-left">
                          {statusLabels[st]}
                        </span>
                        {statusFilter === st && (
                          <Check size={13.5} className="shrink-0 text-[var(--accent-sky)]" />
                        )}
                      </button>
                    ))}

                    <hr aria-hidden="true" className="side-filter-sep" />
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={unreadOnly}
                      className="model-row side-filter-row"
                      onClick={() => setUnreadOnly(!unreadOnly)}
                    >
                      <span className="flex-1 text-left">
                        {zh ? "仅看未读" : "Unread only"}
                      </span>
                      {unreadOnly && (
                        <Check size={13.5} className="shrink-0 text-[var(--accent-sky)]" />
                      )}
                    </button>

                    {providerChoices.length > 0 && (
                      <>
                        <hr aria-hidden="true" className="side-filter-sep" />
                        <div className="side-submenu-title">
                          {zh ? "按助手" : "Provider"}
                        </div>
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={providerFilter === "all"}
                          className="model-row side-filter-row"
                          onClick={() => setProviderFilter("all")}
                        >
                          <span className="flex-1 text-left">
                            {zh ? "全部助手" : "All providers"}
                          </span>
                          {providerFilter === "all" && (
                            <Check size={13.5} className="shrink-0 text-[var(--accent-sky)]" />
                          )}
                        </button>
                        {providerChoices.map((pid) => {
                          const label =
                            agents.find((a) => a.id === pid)?.label ?? pid;
                          return (
                            <button
                              key={pid}
                              type="button"
                              role="menuitemradio"
                              aria-checked={providerFilter === pid}
                              className="model-row side-filter-row"
                              onClick={() => setProviderFilter(pid)}
                            >
                              <span className="flex-1 truncate text-left">
                                {label}
                              </span>
                              {providerFilter === pid && (
                                <Check
                                  size={13.5}
                                  className="shrink-0 text-[var(--accent-sky)]"
                                />
                              )}
                            </button>
                          );
                        })}
                      </>
                    )}

                    {activeFiltersCount > 0 && (
                      <>
                        <hr aria-hidden="true" className="side-filter-sep" />
                        <button
                          type="button"
                          role="menuitem"
                          className="model-row side-filter-row text-[var(--accent-rose)]"
                          onClick={() => {
                            resetFilters();
                            setSubmenu(null);
                          }}
                        >
                          <span className="flex-1 text-left">
                            {zh ? "重置全部筛选" : "Reset filters"}
                          </span>
                        </button>
                      </>
                    )}
                  </>
                )}

                {submenu === "subtitle" &&
                  (
                    ["none", "branch", "model", "path"] as SidebarSubtitleMode[]
                  ).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      role="menuitemradio"
                      aria-checked={subtitle === mode}
                      className="model-row side-filter-row"
                      onClick={() => {
                        setSubtitle(mode);
                        setSubmenu(null);
                      }}
                    >
                      <span className="flex-1 text-left">
                        {subtitleLabels[mode]}
                      </span>
                      {subtitle === mode && (
                        <Check size={13.5} className="shrink-0 text-[var(--accent-sky)]" />
                      )}
                    </button>
                  ))}

                {submenu === "decorations" && (
                  <>
                    {(
                      [
                        [
                          "showDiffStats",
                          zh ? "代码变更行数 (+N -M)" : "Diff stats (+N -M)",
                          showDiffStats,
                        ],
                        [
                          "showProviderBadge",
                          zh ? "助手徽章" : "Provider badge",
                          showProviderBadge,
                        ],
                        [
                          "showUnreadDot",
                          zh ? "未读红/蓝点" : "Unread indicator",
                          showUnreadDot,
                        ],
                      ] as const
                    ).map(([key, label, on]) => (
                      <button
                        key={key}
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={on}
                        className="model-row side-filter-row"
                        onClick={() => toggleDecoration(key)}
                      >
                        <span className="flex-1 text-left">{label}</span>
                        {on && (
                          <Check size={13.5} className="shrink-0 text-[var(--accent-sky)]" />
                        )}
                      </button>
                    ))}
                  </>
                )}
              </div>
            )}
          </div>,
          menu.anchor.closest("dialog,.rover-root") ?? document.body,
        )}
    </>
  );
}
