import { useMemo, useRef, useState } from "react";
import {
  BookOpen,
  ChevronRight,
  Search,
  ShieldCheck,
  Wrench,
} from "lucide-react";
import { Action, Field } from "../ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import {
  filterInventory,
  type InventoryGroup,
  type InventoryItem,
} from "./toolInventory.logic";

const groups: [InventoryGroup, string, string][] = [
  ["all", "全部", "All"],
  ["skills", "技能", "Skills"],
  ["readonly", "只读模式", "Read-only mode"],
  ["host", "主机审批", "Host approval"],
  ["api", "API", "API"],
  ["mcp", "MCP", "MCP"],
];
const pageSize = 12;

export function ToolInventory({
  items,
  partial,
  legacy,
  zh,
}: {
  items: InventoryItem[];
  partial?: boolean;
  legacy: boolean;
  zh: boolean;
}) {
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<InventoryGroup>("all");
  const [limit, setLimit] = useState(pageSize);
  const results = useMemo(
    () => filterInventory(items, query, filter),
    [items, query, filter],
  );
  const input = useRef<HTMLInputElement>(null);
  const title = zh ? "技能与工具目录" : "Skills & tool catalog";
  const search = zh
    ? "搜索名称、用途或项目"
    : "Search by name, purpose or project";
  const clear = () => {
    setQuery("");
    setFilter("all");
    setLimit(pageSize);
    input.current?.focus();
  };
  return (
    <section className="hub-inventory" id="rover-tools" aria-label={title}>
      <div className="hub-inventory-heading">
        <h3>
          <Wrench size={16} aria-hidden />
          {title}
        </h3>
        <Action
          className="wb-secondary"
          type="button"
          aria-label={zh ? "管理 Skills 与 MCP" : "Manage Skills & MCP"}
          onClick={() => openSettings("skills")}
        >
          {zh ? "管理" : "Manage"}
          <ChevronRight size={14} aria-hidden />
        </Action>
      </div>
      <p>
        {zh
          ? "这里列出主机发现的技能和内置工具。实际可用项取决于会话、助手接入方式和授权。外部 MCP 服务与插件按需加载。"
          : "Skills found on this host and built-in tool definitions. Availability depends on the session, adapter and permissions. External MCP and plugin tools load separately."}
      </p>
      {legacy && (
        <p role="status">
          {zh
            ? "当前主机只提供 MCP 工具名称，升级后可查看调用条件。"
            : "This host reports MCP names only. Update it for access details."}
        </p>
      )}
      {partial && (
        <p role="status">
          {zh
            ? "部分技能未能列出，请检查项目技能配置。"
            : "Some skills could not be listed. Check the project skill configuration."}
        </p>
      )}
      <div className="hub-catalog-search">
        <Search size={15} aria-hidden />
        <Field
          type="search"
          ref={input}
          value={query}
          placeholder={search}
          aria-label={search}
          onChange={(e) => {
            setQuery(e.target.value);
            setLimit(pageSize);
          }}
        />
      </div>
      <div
        className="hub-inventory-filters"
        role="group"
        aria-label={zh ? "筛选工具" : "Filter tools"}
      >
        {groups.map(([id, cn, en]) =>
          legacy && id !== "all" && id !== "skills" && id !== "mcp" ? null : (
            <Action
              key={id}
              type="button"
              aria-pressed={filter === id}
              onClick={() => {
                setFilter(id);
                setLimit(pageSize);
              }}
            >
              {zh ? cn : en}
            </Action>
          ),
        )}
        <span role="status">
          {zh
            ? results.length + " 项"
            : results.length + (results.length === 1 ? " result" : " results")}
        </span>
      </div>
      {results.length > 0 ? (
        <ul className="hub-inventory-list">
          {results.slice(0, limit).map((row) => (
            <li key={row.key} data-mode={row.mode}>
              {row.mode === "skill" ? (
                <BookOpen size={15} aria-hidden />
              ) : row.mode === "host" ? (
                <ShieldCheck size={15} aria-hidden />
              ) : (
                <Wrench size={15} aria-hidden />
              )}
              <div className="hub-inventory-item">
                <code dir="auto">{row.name}</code>
                {row.description && <p dir="auto">{row.description}</p>}
                {row.detail && (
                  <details>
                    <summary>工具原文</summary>
                    <p lang="en">{row.detail}</p>
                  </details>
                )}
              </div>
              <div className="hub-inventory-condition">
                <span>{row.info}</span>
                <small>
                  {row.channel}
                  {row.scope && <> · {row.scope}</>}
                </small>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <div className="hub-inventory-empty">
          {zh ? "没有匹配的技能或工具" : "No matching skills or tools"}
          {(query || filter !== "all") && (
            <Action type="button" onClick={clear}>
              {zh ? "清除筛选" : "Clear filters"}
            </Action>
          )}
        </div>
      )}
      {results.length > limit && (
        <Action type="button" onClick={() => setLimit((n) => n + pageSize)}>
          {zh ? "显示更多" : "Show more"} ({results.length - limit})
        </Action>
      )}
    </section>
  );
}
