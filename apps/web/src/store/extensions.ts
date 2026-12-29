import {commandsFor} from "./commandCatalog.logic";
import {product} from "@/platform/workspaces";
import { host as extensions } from "@/platform/runtime";
import { useSyncExternalStore } from "react";
import { create } from "zustand";
import { useMemo, useEffect, useState } from "react";
import type { AgentCommandItem } from "@prism-rover/protocol";
import { LocalDrafts } from "./persistent";
import { useWorkbenchStore as store } from "./useWorkbenchStore";

const prompts = new WeakMap<AgentCommandItem, string>();
export const promptDraft = (item: AgentCommandItem) => prompts.get(item);
const prefs = new LocalDrafts<{ hidden: string[]; pinned: string[] }>(
  "commands",
  (x) => Array.isArray(x.pinned) && Array.isArray(x.hidden),
);
const changed = create(() => ({ version: 0 }));
export const commandId = (c: AgentCommandItem) => c.category + ":" + c.name;
export function useCommands(
  provider: string,
  worktreeId: string,
  threadId?: string,
  fetch = false,
  draftRole?: string,
) {
  const role = store(s=>s.threads.find(t=>t.id===threadId)?.roleId) ?? draftRole ?? product.defaultRole;
  const transport = store((s) => s.transport);
  const host = store((s) => s.activeNodeId);
  const skillsRevision = store((s) => s.skillsRevision);
  const live = store((s) => commandsFor(s,threadId));
  const [data, set] = useState<{
    key: string;
    commands: AgentCommandItem[];
    failed?: boolean;
  }>();
  const version = changed((s) => s.version);
  const key = JSON.stringify([host, worktreeId, provider]);
  const requestKey = JSON.stringify([key,threadId,role,skillsRevision]);
  const reload = () => changed.setState((x) => ({ version: x.version + 1 }));
  useEffect(() => {
    if (!fetch || !worktreeId || !provider) return;
    let current = true;
    set(undefined);
    void transport
      .call("agent.listCommands", { worktreeId, provider, threadId })
      .then((r) => {
        if (current) set({ key:requestKey, commands: r.commands ?? [] });
      })
      .catch(() => {
        if (current) set({ key:requestKey, commands: [], failed: true });
      });
    return () => {
      current = false;
    };
  }, [fetch, requestKey, provider, threadId, transport, worktreeId, version]);
  const { hidden, pinned } = useMemo(
    () => prefs.get(key) ?? { hidden: [], pinned: [] },
    [key, version],
  );
  const revision = useSyncExternalStore(
    extensions.subscribe,
    extensions.snapshot,
  );
  const commands = useMemo(() => {
    const items = (
      fetch ? (data?.key === requestKey ? data.commands : []) : live
    ).filter(
      (c) =>
        c.provider === provider ||
        (c.provider === "prismrover" && c.category === "skill") ||
        c.provider === "*" ||
        c.provider === "all",
    );
    for (const p of extensions.prompts(role || provider)) {
      const name = "/" + p.name;
      if (items.some((c) => c.name === name)) continue;
      const item: AgentCommandItem = {
        provider,
        name,
        description: p.description,
        category: "skill",
      };
      prompts.set(item, p.text);
      items.push(item);
    }
    return items.sort(
      (a, b) =>
        Number(pinned.includes(commandId(b))) -
        Number(pinned.includes(commandId(a))),
    );
  }, [fetch, data, requestKey, live, provider, role, pinned, revision]);
  const visible = useMemo(
    () => commands.filter((c) => !hidden.includes(commandId(c))),
    [commands, hidden],
  );
  function toggle(c: AgentCommandItem, field: "hidden" | "pinned") {
    const id = commandId(c),
      list = field === "hidden" ? hidden : pinned;
    prefs.set(key, {
      hidden,
      pinned,
      [field]: list.includes(id) ? list.filter((k) => k !== id) : [...list, id],
    });
    reload();
  }
  return {
    commands,
    visible,
    pinned,
    hidden,
    toggle,
    loading: fetch && !data,
    failed: data?.failed,
    reload,
  };
}
