export interface InterfacePreferences {
  quota: string;
  autoFold: boolean;
  defaultPolicy: "auto" | "request_review";
  chatSize: 14 | 15 | 16 | 18;
  sendKey: "enter" | "modEnter";
  closeWindow: "smart" | "tray" | "ask";
  editorLayout: "auto" | "keep" | "wide";
}

export function interfacePreferences(raw: unknown, legacyQuota = ""): InterfacePreferences {
  const data = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const quota = data.quota ?? legacyQuota;
  return {
    quota: typeof quota === "string" && /^[\w-]{0,60}$/.test(quota) ? quota : "",
    autoFold: data.autoFold !== false,
    // Full access is an explicit, per-session decision, never a migrated default.
    defaultPolicy: data.defaultPolicy === "request_review" ? "request_review" : "auto",
    chatSize:
      data.chatSize === 14 || data.chatSize === 15 || data.chatSize === 18 ? data.chatSize : 16,
    sendKey: data.sendKey === "modEnter" ? "modEnter" : "enter",
    closeWindow:
      data.closeWindow === "tray" || data.closeWindow === "ask" ? data.closeWindow : "smart",
    editorLayout:
      data.editorLayout === "keep" || data.editorLayout === "wide" ? data.editorLayout : "auto",
  };
}
