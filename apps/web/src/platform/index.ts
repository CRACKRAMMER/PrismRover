/**
 * Platform bridge: one API for Web PWA and Tauri v2 (desktop + Android) shells.
 *
 * Tauri is detected through `window.__TAURI_INTERNALS__` (injected by Tauri v2's
 * runtime) and driven with its raw `invoke` IPC, so the web bundle carries zero
 * Tauri JS dependencies. Each native call falls back to the Web implementation
 * when the corresponding plugin/command is not registered by the shell.
 */

type TauriInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

interface TauriInternals {
  invoke: TauriInvoke;
  metadata?: { currentWindow?: { label?: string } };
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

export type PlatformKind = "web" | "pwa" | "tauri";

export interface PlatformBridge {
  readonly kind: PlatformKind;
  readonly isMobileOS: boolean;
  clipboard: {
    writeText(text: string): Promise<void>;
    readText(): Promise<string>;
  };
  notify(title: string, body: string): Promise<boolean>;
  secureStore: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
  openExternal(url: string): Promise<void>;
}

const STORE_PREFIX = "prismrover.secure.";

function detectKind(): PlatformKind {
  if (typeof window === "undefined") return "web";
  if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === "function") return "tauri";
  if (window.matchMedia?.("(display-mode: standalone)").matches) return "pwa";
  return "web";
}

const webClipboard = {
  async writeText(text: string) {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
    throw new Error("Clipboard API unavailable (requires secure context)");
  },
  async readText() {
    if (navigator.clipboard?.readText) return navigator.clipboard.readText();
    throw new Error("Clipboard read unavailable (requires secure context)");
  },
};

async function webNotify(title: string, body: string): Promise<boolean> {
  if (!("Notification" in window)) return false;
  let perm = Notification.permission;
  if (perm === "default") perm = await Notification.requestPermission();
  if (perm !== "granted") return false;
  const reg = await navigator.serviceWorker?.getRegistration?.();
  if (reg) {
    await reg.showNotification(title, { body, icon: "/icon.svg", badge: "/icon.svg", tag: "prismrover" });
  } else {
    new Notification(title, { body, icon: "/icon.svg", tag: "prismrover" });
  }
  return true;
}

/**
 * Web secure storage: localStorage scoped by origin. Pairing tokens are bearer
 * secrets for the user's own daemon; the native shells replace this with the
 * OS keychain via Tauri commands.
 */
const webSecureStore = {
  async get(key: string) {
    try {
      return localStorage.getItem(STORE_PREFIX + key);
    } catch {
      return null;
    }
  },
  async set(key: string, value: string) {
    localStorage.setItem(STORE_PREFIX + key, value);
  },
  async delete(key: string) {
    localStorage.removeItem(STORE_PREFIX + key);
  },
};

async function webOpenExternal(url: string) {
  window.open(url, "_blank", "noopener,noreferrer");
}

function createTauriBridge(invoke: TauriInvoke): PlatformBridge {
  const tryInvoke = async <T,>(cmd: string, args: Record<string, unknown> | undefined, fallback: () => Promise<T>): Promise<T> => {
    try {
      return (await invoke(cmd, args)) as T;
    } catch (err) {
      console.warn(`[platform] tauri command ${cmd} unavailable, using web fallback`, err);
      return fallback();
    }
  };
  return {
    kind: "tauri",
    isMobileOS: /android|iphone|ipad/i.test(navigator.userAgent),
    clipboard: {
      writeText: (text) => tryInvoke("plugin:clipboard-manager|write_text", { text }, () => webClipboard.writeText(text)),
      readText: () =>
        tryInvoke<string>("plugin:clipboard-manager|read_text", undefined, () => webClipboard.readText()).then((v) =>
          typeof v === "string" ? v : String(v ?? ""),
        ),
    },
    notify: async (title, body) => {
      try {
        const granted = await invoke("plugin:notification|is_permission_granted");
        if (!granted) {
          const res = await invoke("plugin:notification|request_permission");
          if (res !== "granted") return false;
        }
        await invoke("plugin:notification|notify", { options: { title, body } });
        return true;
      } catch {
        return webNotify(title, body);
      }
    },
    secureStore: {
      get: (key) => tryInvoke<string | null>("prover_secure_get", { key }, () => webSecureStore.get(key)),
      set: (key, value) => tryInvoke<void>("prover_secure_set", { key, value }, () => webSecureStore.set(key, value)),
      delete: (key) => tryInvoke<void>("prover_secure_delete", { key }, () => webSecureStore.delete(key)),
    },
    openExternal: (url) => tryInvoke<void>("plugin:opener|open_url", { url }, () => webOpenExternal(url)),
  };
}

function createWebBridge(kind: PlatformKind): PlatformBridge {
  return {
    kind,
    isMobileOS: /android|iphone|ipad/i.test(navigator.userAgent),
    clipboard: webClipboard,
    notify: webNotify,
    secureStore: webSecureStore,
    openExternal: webOpenExternal,
  };
}

const kind = detectKind();
export const platform: PlatformBridge =
  kind === "tauri" && window.__TAURI_INTERNALS__ ? createTauriBridge(window.__TAURI_INTERNALS__.invoke) : createWebBridge(kind);

/** Register the PWA service worker (web/PWA only; Tauri serves assets natively). */
export function registerServiceWorker(): void {
  if (platform.kind === "tauri" || !("serviceWorker" in navigator) || !import.meta.env.PROD) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch((err) => {
      console.warn("[pwa] service worker registration failed", err);
    });
  });
}
