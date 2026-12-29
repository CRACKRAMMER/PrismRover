import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  BookOpen,
  Copy,
  FileClock,
  Loader2,
  MessageSquare,
  RefreshCw,
  Search,
} from "lucide-react";
import type { RpcParams, VaultSearchHit } from "@prism-rover/protocol";
import { Modal } from "@/components/ui/Modal";
import { Field } from "@/components/ui/Controls";
import { platform } from "@/platform";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { useBtwQuickAsk } from "@/store/btwQuickAsk";
import {
  decisionOwner,
  isDelegatedThread,
} from "@/components/canvas/needsYou.logic";
import { snippetParts, excerptText } from "./vaultSearch.logic";
import "./vaultSearch.css";

type Scope = NonNullable<RpcParams<"vault.search">["sourceKind"]> | "all";
type Page = { key: string; hits: VaultSearchHit[]; error?: string };

export async function openHistoryThread(id: string) {
  const state = store.getState();
  const target = state.threads.find((t) => t.id === id);
  if (
    !target ||
    target.lifecycle === "trashed" ||
    target.lifecycle === "removing"
  )
    return false;
  const owner = decisionOwner(id, state.threads);
  if ((target.sideChatParentId || isDelegatedThread(target)) && owner === id)
    return false;
  await state.selectThread(id);
  const now = store.getState();
  if (state.transport !== now.transport) return false;
  if (id === "rover_main") return true;
  if (now.activeThreadId !== owner) return false;
  if (target.sideChatParentId) {
    if (target.sideChatParentId !== owner) return false;
    useBtwQuickAsk.getState().selectPinned(id);
    now.setInspectorTab("sidechat");
  } else if (isDelegatedThread(target)) {
    now.openDelegation(id, target.title);
  }
  return true;
}

export function VaultSearchModal({
  initial,
  onClose,
}: {
  initial: string;
  onClose: () => void;
}) {
  const zh = store((s) => s.locale === "zh");
  const transport = store((s) => s.transport);
  const canReindex = store((s) => s.canManageAgents && s.access === "control");
  const [text, setText] = useState(initial);
  const [selectedScope, setScope] = useState<Scope>("all");
  const scope = !canReindex && selectedScope === "external_session" ? "all" : selectedScope;
  const [page, setPage] = useState<Page | null>(null);
  const [version, update] = useState(0);
  const [indexing, setIndexing] = useState(false);
  const [notice, setNotice] = useState("");
  const [failed, setFailed] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const active = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const query = text.trim();
  const key = JSON.stringify([query, scope, version, canReindex]);
  const result = page?.key === key ? page : null;
  const loading = !!query && !result;
  const t = (cn: string, en: string) => (zh ? cn : en);
  const labels: Record<Scope, string> = {
    all: t("全部", "All"),
    thread: t("会话", "Sessions"),
    memory: t("记忆", "Memory"),
    external_session: t("外部记录", "External"),
  };
  useEffect(() => {
    active.current = true;
    input.current?.focus();
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    let current = true;
    setFailed("");
    setPage(null);
    if (!query) return;
    const timer = window.setTimeout(() => {
      void transport
        .call("vault.search", {
          query,
          limit: 25,
          sourceKind: scope === "all" ? undefined : scope,
        })
        .then(
          (value) => {
            if (current) setPage({ key, hits: canReindex ? value.hits : value.hits.filter(
              hit => hit.sourceKind==="memory" || hit.sourceKind==="thread",
            ) });
          },
          (err) => {
            if (current)
              setPage({
                key,
                hits: [],
                error: err instanceof Error ? err.message : String(err),
              });
          },
        );
    }, 200);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [transport, key, scope, query, canReindex]);
  function here() {
    return active.current && store.getState().transport === transport;
  }
  async function reindex() {
    if (!canReindex || indexing) return;
    setIndexing(true);
    setNotice("");
    setFailed("");
    try {
      const response = await transport.call("vault.reindex", {
        deadlineMs: 5000,
        force: true,
      });
      if (!here()) return;
      setNotice(
        response.complete
          ? t(
              "索引已更新，共 " + response.stats.totalDocs + " 条",
              "Index updated · " + response.stats.totalDocs + " records",
            )
          : t(
              "已达到索引时间上限，部分内容尚未更新",
              "Indexing stopped at the time limit. Some results may be missing.",
            ),
      );
      update((n) => n + 1);
    } catch (err) {
      if (here()) setFailed(err instanceof Error ? err.message : String(err));
    } finally {
      if (here()) setIndexing(false);
    }
  }
  async function choose(hit: VaultSearchHit) {
    setFailed("");
    setNotice("");
    if (hit.threadId) {
      const ok = await openHistoryThread(hit.threadId).catch(() => false);
      if (!here()) return;
      if (ok) onClose();
      else
        setFailed(
          t(
            "会话暂不可用，请刷新后重试",
            "Session unavailable. Refresh and try again.",
          ),
        );
      return;
    }
    try {
      await platform.clipboard.writeText(excerptText(hit.title, hit.snippet));
      if (here())
        setNotice(
          hit.sourceKind === "memory"
            ? t("已复制记忆片段", "Copied memory excerpt")
            : t("已复制外部会话片段", "Copied external excerpt"),
        );
    } catch {
      if (here())
        setFailed(
          t(
            "无法复制，请检查剪贴板权限",
            "Could not copy. Check clipboard access.",
          ),
        );
    }
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={t("搜索历史与记忆", "Search history and memory")}
    >
      <div className="history-search">
        <div className="history-field">
          <Search size={16} aria-hidden />
          <Field
            ref={input}
            autoFocus
            value={text}
            maxLength={512}
            aria-label={t("搜索历史", "Search history")}
            placeholder={canReindex ? t(
              "搜索会话、记忆和外部记录…",
              "Search threads, memories, external sessions…",
            ) : t("搜索已导入的会话与记忆…","Search threads, memories…")}
            onChange={(e) => {
              setText(e.target.value);
              setNotice("");
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "ArrowDown" || e.key === "Enter") {
                const first = list.current?.querySelector("button");
                if (first) {
                  e.preventDefault();
                  if (e.key === "ArrowDown") first.focus();
                  else first.click();
                }
              }
            }}
          />
        </div>
        <div className="history-scopes">
          <div role="group" aria-label={t("搜索范围", "Search in")}>
            {(Object.keys(labels) as Scope[]).filter((k)=>canReindex || k!=="external_session").map((kind) => (
              <button
                type="button"
                key={kind}
                aria-pressed={scope === kind}
                onClick={() => {
                  setScope(kind);
                  setNotice("");
                  input.current?.focus();
                }}
              >
                {labels[kind]}
              </button>
            ))}
          </div>
          {canReindex && (
            <button
              type="button"
              className="history-refresh"
              disabled={indexing}
              onClick={() => void reindex()}
              aria-label={t("重建索引", "Reindex")}
              title={t("重建索引", "Reindex")}
            >
              <RefreshCw size={14} className={indexing ? "animate-spin" : ""} />
              <span>{t("重建索引", "Reindex")}</span>
            </button>
          )}
        </div>
        {notice && <p role="status">{notice}</p>}
        {(failed || result?.error) && (
          <div role="alert">
            {failed || result?.error}
            {result?.error && (
              <button type="button" onClick={() => update((v) => v + 1)}>
                {t("重试搜索", "Retry search")}
              </button>
            )}
          </div>
        )}
        <div
          ref={list}
          className="history-hits"
          aria-busy={loading}
          onKeyDown={(e) => {
            if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
            const buttons = Array.from(
              e.currentTarget.querySelectorAll("button"),
            );
            const current = buttons.indexOf(e.target as HTMLButtonElement);
            if (current < 0) return;
            e.preventDefault();
            const next = current + (e.key === "ArrowDown" ? 1 : -1);
            if (next < 0) input.current?.focus();
            else buttons[next]?.focus();
          }}
        >
          {loading && (
            <p role="status">
              <Loader2 size={14} className="animate-spin" />
              {t("正在搜索…", "Searching…")}
            </p>
          )}
          {result && !result.error && !result.hits.length && (
            <p role="status">{t("没有匹配的结果", "No matching results")}</p>
          )}
          {result?.hits.map((hit) => {
            const Icon = hit.threadId
              ? MessageSquare
              : hit.sourceKind === "memory"
                ? BookOpen
                : FileClock;
            const ActionIcon = hit.threadId ? ArrowUpRight : Copy;
            return (
              <button
                type="button"
                key={hit.docId}
                onClick={() => void choose(hit)}
                title={
                  hit.threadId
                    ? t("打开会话", "Open session")
                    : t("复制片段", "Copy excerpt")
                }
              >
                <Icon size={16} aria-hidden />
                <span className="history-hit">
                  <b>{hit.title}</b>
                  <span>
                    {snippetParts(hit.snippet).map(({ text, matched }, i) =>
                      matched ? <mark key={i}>{text}</mark> : text,
                    )}
                  </span>
                </span>
                <ActionIcon size={15} aria-hidden />
              </button>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}
