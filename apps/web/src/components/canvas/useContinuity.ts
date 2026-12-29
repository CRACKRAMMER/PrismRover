import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import type {
  ContinuationHead,
  ContinuationSnapshot,
  ContinuationStatus,
  ContinuationAccess,
} from "@prism-rover/protocol";
import type { Draft } from "@/store/promptStash.logic";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { draftSnapshot, sameAccess } from "./continuity.logic";

type Preview = { head: ContinuationHead; snapshot: ContinuationSnapshot };
type Parents = { access: ContinuationAccess; chat?: number; reading?: number };
type Device = { id: string; name: string };

export function useContinuity(
  threadId: string,
  open: boolean,
  draft: Draft,
  paused: boolean,
) {
  const transport = store((s) => s.transport);
  const zh = store((s) => s.locale === "zh");
  const online = store((s) =>
    s.nodes.some(
      (node) => node.id === s.activeNodeId && node.status === "online",
    ),
  );
  const [status, setStatus] = useState<ContinuationStatus>();
  const [devices, setDevices] = useState<Device[]>([]);
  const [preview, setPreview] = useState<Preview>();
  const [auto, setAuto] = useState<ContinuationAccess>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const saving = useRef(false);
  const parents = useRef<Parents | undefined>(undefined);
  const last = useRef("");
  const watch = open || !!auto;
  const active = useCallback(() => {
    const s = store.getState();
    return (
      s.transport === transport &&
      s.activeThreadId === threadId &&
      s.access === "control"
    );
  }, [transport, threadId]);
  const invalidate = useCallback(() => {
    generation.current++;
    setStatus(undefined);
    setPreview(undefined);
    setDevices([]);
    setAuto(undefined);
  }, []);
  const refresh = useCallback(async () => {
    if (!online || !active()) return;
    const request = ++generation.current;
    try {
      const next = await transport.call("continuity.status", { threadId });
      const allowed =
        next.local && open
          ? (await transport.call("device.list", undefined)).devices.filter(
              (d) => d.access === "control",
            )
          : [];
      if (request !== generation.current || !active()) return;
      setStatus(next);
      setDevices(allowed);
      setAuto((prior) =>
        next.enabled && sameAccess(next.access, prior) ? prior : undefined,
      );
      setPreview((p) =>
        p && next.heads.some((h) => h.revision === p.head.revision)
          ? p
          : undefined,
      );
      setError("");
    } catch {
      if (request !== generation.current) return;
      invalidate();
      setError(
        zh
          ? "接续不可用。请在主机为本会话授权，或检查主机版本。"
          : "Unavailable. Check this chat’s permission and host version.",
      );
    }
  }, [transport, threadId, open, zh, online, active, invalidate]);
  useEffect(() => {
    if (!watch || !online) {
      invalidate();
      return;
    }
    void refresh();
    const unsub = transport.on("continuity.changed", () => {
      setPreview(undefined);
      void refresh();
    });
    const role = transport.on("device.accessChanged", invalidate);
    return () => {
      ++generation.current;
      unsub();
      role();
    };
  }, [watch, online, refresh, invalidate, transport]);
  useEffect(() => {
    if (!open) setPreview(undefined);
  }, [open]);

  const run = useCallback(
    async (work: () => Promise<void>) => {
      if (saving.current || !active() || !online) return;
      saving.current = true;
      setBusy(true);
      setError("");
      try {
        await work();
      } catch (e) {
        setPreview(undefined);
        setAuto(undefined);
        await refresh();
        if (!active()) return;
        const full = String(e).includes("free space");
        const reason = full
          ? zh
            ? "接续空间已满，请先撤回旧版本。"
            : "Withdraw an older version to free space."
          : zh
            ? "接续未完成，请刷新并检查权限。原稿已保留。"
            : "Refresh and check access. The original was kept.";
        setError(reason);
        store.getState().showToast(reason, "error");
      } finally {
        saving.current = false;
        setBusy(false);
      }
    },
    [refresh, active, online, zh],
  );
  const access = status?.access;
  const publish = useCallback(
    async (snapshot: ContinuationSnapshot, silent = false) => {
      if (!status?.enabled || !access || paused) return;
      const serialized = JSON.stringify(snapshot);
      if (new TextEncoder().encode(serialized).length > 256 * 1024) {
        setAuto(undefined);
        const message = zh
          ? "单个版本上限为 256 KiB。已保留本地原稿。"
          : "Max 256 KiB per version. Local draft kept.";
        setError(message);
        store.getState().showToast(message, "error");
        return;
      }
      await run(async () => {
        // Only advance an exact acknowledged parent in THIS editor. A previous
        // device, another tab, or a stale window gets a distinct branch.
        const p = parents.current;
        const parent =
          (snapshot.kind === "chat" || snapshot.kind === "reading") &&
          p &&
          sameAccess(p.access, access)
            ? (p[snapshot.kind] ?? 0)
            : 0;
        const receipt = await transport.call("continuity.publish", {
          snapshot,
          access,
          parent,
          operationId: crypto.randomUUID(),
        });
        if (!active()) return;
        if (snapshot.kind === "chat" || snapshot.kind === "reading")
          parents.current = {
            ...(p && sameAccess(p.access, access) ? p : {}),
            access,
            [snapshot.kind]: receipt.revision,
          };
        if (snapshot.kind === "chat") last.current = serialized;
        if (!silent)
          store
            .getState()
            .showToast(
              receipt.concurrent
                ? zh
                  ? "已分别保留各版本"
                  : "Both versions kept"
                : zh
                  ? "已发布接续版本"
                  : "Version shared",
              "success",
            );
        await refresh();
      });
    },
    [paused, run, access, status?.enabled, active, transport, zh, refresh],
  );
  const chat = useMemo(
    () => (watch ? draftSnapshot(draft) : undefined),
    [watch, draft.text, draft.attachments, draft.mode],
  );
  const json = chat ? JSON.stringify(chat) : "";
  useEffect(() => {
    if (
      paused ||
      busy ||
      !chat ||
      !auto ||
      !sameAccess(auto, access) ||
      json === last.current
    )
      return;
    const timer = setTimeout(() => void publish(chat, true), 1050);
    return () => clearTimeout(timer);
  }, [paused, busy, auto, access, chat, json, publish]);
  const toggle = () => {
    if (auto) setAuto(undefined);
    else if (access && status.enabled) {
      last.current = json;
      setAuto(access);
    }
  };
  function share(deviceId: string, enabled: boolean) {
    if (!access || !status.local) return;
    setAuto(undefined);
    void run(async () => {
      await transport.call("continuity.share", { access, deviceId, enabled });
      await refresh();
    });
  }
  function view(head: ContinuationHead) {
    if (!access) return;
    const id = generation.current;
    void run(async () => {
      const snapshot = await transport.call("continuity.fetch", {
        access,
        revision: head.revision,
      });
      if (id === generation.current && active()) setPreview({ head, snapshot });
    });
  }
  function withdraw(revision: number) {
    if (!access) return;
    void run(async () => {
      await transport.call("continuity.dismiss", { access, revision });
      setPreview(undefined);
      await refresh();
    });
  }
  return {
    status,
    auto: !!auto,
    online,
    devices,
    busy,
    chat,
    preview,
    error,
    refresh,
    publish,
    share,
    view,
    withdraw,
    toggle,
    stop: () => setAuto(undefined),
    back: () => setPreview(undefined),
    generation,
  };
}
