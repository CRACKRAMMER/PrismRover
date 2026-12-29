import { useEffect } from "react";
import { create } from "zustand";
import { platform } from "@/platform";
import { isMac, useKeybindings } from "./bindings";
import { windowShortcutAllowed } from "./keymap.logic";

type Status = "disabled" | "applying" | "active" | "failed" | "conflict";
export const useWindowShortcut = create(() => ({
  status: "disabled" as Status,
  retry: 0,
}));
export const canToggleWindow = Boolean(
  !platform.isMobileOS && platform.native.setWindowShortcut,
);

export function useWindowShortcutSetup(upload: string) {
  useEffect(() => {
    if (!canToggleWindow) return;
    const off = platform.native.listenWindowShortcutLoss?.(() => {
      // A compositor may revoke a shortcut without an explicit settings edit.
      if (useWindowShortcut.getState().status === "active")
        useWindowShortcut.setState({ status: "failed" });
    }).catch(() => undefined);
    return () => { void off?.then(dispose => dispose?.()); };
  }, []);
  const bindings = useKeybindings();
  const key = bindings.window ?? "";
  const conflict =
    !!key && !windowShortcutAllowed(key, bindings, isMac, upload);
  const retry = useWindowShortcut((s) => s.retry);
  useEffect(() => {
    const apply = platform.native.setWindowShortcut;
    if (!canToggleWindow || !apply) return;
    let live = true;
    const status = (status: Status) => {
      if (live) useWindowShortcut.setState({ status });
    };
    status("applying");
    // Skip superseded renders. The native lock serializes changes and an
    // explicit disable can cancel a pending compositor consent request.
    queueMicrotask(async () => {
      if (!live) return;
      try {
        await apply(conflict ? "" : key);
        status(conflict ? "conflict" : key ? "active" : "disabled");
      } catch {
        status("failed");
      }
    });
    return () => {
      live = false;
    };
  }, [key, conflict, retry]);
}
