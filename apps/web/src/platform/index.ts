/**
 * Platform bridge: unified API for Tauri v2 four-platform native shells
 * (Windows, macOS, Linux, Android) with safe local-dev fallback during `vite dev`.
 *
 * Uses Tauri v2's `window.__TAURI_INTERNALS__` raw IPC so `apps/web` stays lean
 * and compiles cleanly with zero external native JS dependencies.
 */

import type { AndroidPushPort, PendingWake } from "./androidPush.logic";

type TauriInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

interface TauriInternals {
  invoke: TauriInvoke;
  transformCallback?: (callback: (event: unknown) => void, once?: boolean) => number;
  unregisterCallback?: (id:number) => void;
  metadata?: { currentWindow?: { label?: string } };
}

export interface AndroidPushBridge {
  refreshState(): void;
  isReady(): boolean;
  isRegistered(): boolean;
  getEndpoint(): string;
  getDistributor(): string;
  registerUnifiedPush(distributorPkg: string): boolean;
  unregisterUnifiedPush(): void;
  pendingWakeups(): PendingWake[];
  acknowledgeWakeup(deviceId: string, id: string): void;
  isKeepAliveEnabled(): boolean;
  setKeepAlive(enabled: boolean): void;
  hasNotificationPermission?(): boolean;
  requestNotificationPermission?(): void;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
    PrismPush?: AndroidPushPort;
    AndroidPush?: AndroidPushBridge;
  }
}

export type PlatformKind = "dev" | "tauri";

export interface DeviceIdentitySummary {
  ed25519Pubkey: string;
  dtlsFingerprint: string;
  dtlsExpiresAt: string;
  needsRotation: boolean;
}

export interface StunProbeResult {
  reachable: boolean;
  stunAddr: string;
  mappedIp?: string;
  mappedPort?: number;
  rttMs: number;
  error?: string;
}

export interface NetworkDiagnosis {
  turnEnabled: boolean;
  ipv6Available: boolean;
  stun?: StunProbeResult;
  summary: string;
  recommendations: string[];
}

export interface ParsedSshHost {
  alias: string;
  hostname: string;
  user?: string;
  port: number;
  identityFile?: string;
  proxyJump?: string;
}

export interface SshProbeResult {
  reachable: boolean;
  address: string;
  banner?: string;
  rttMs: number;
  error?: string;
}

export interface SshBootstrapRequest {
  hostname: string;
  port?: number;
  user: string;
  privateKeyPem?: string;
  identityFile?: string;
  passphrase?: string;
  password?: string;
  expectedHostKeySha256?: string;
  remotePort?: number;
}

export interface SshBootstrapResult {
  ok: boolean;
  hostKeyFingerprint: string;
  remoteOs: string;
  remoteArch: string;
  proverdPath: string;
  proverdVersion: string;
  started: boolean;
  gatewayId: string;
  deviceId: string;
  expectedHost: string;
  access: "pending" | "view" | "control";
  dtlsFingerprint: string;
  logs: string[];
}

export interface NativeConnectParams {
  rtc?: {coordUrl:string; hostId:string; clientId:string; stun:string[]};
  nodeId: string;
  wsUrl: string;
  sshGateway?: string;
  authToken?: string;
  pinnedFingerprint?: string;
  expectedHost?: string;
  previousFingerprint?: string;
  linkKind?: string;
}

export interface ToolProbe {
  installed: boolean;
  path?: string;
  version?: string;
  configured: boolean;
  authHint?: string;
  installCmd?: string;
}

export interface LocalRepoCandidate {
  name: string;
  path: string;
  branch?: string;
}

export interface LocalDaemonStatus {
  binaryFound: boolean;
  managedInstance?: string;
  binaryPath?: string;
  running: boolean;
  remoteEnabled: boolean;
  mode: "off" | "local_loopback" | "remote";
  localUrl?: string;
  authToken?: string;
  listenAddr?: string;
}

export interface LocalEnvReport {
  platform: string;
  supportsLocal: boolean;
  hasLocalState?: boolean;
  homeDir?: string;
  git: ToolProbe;
  codex: ToolProbe;
  claude: ToolProbe;
  additionalAgents?: string[];
  daemon: LocalDaemonStatus;
  detectedRepos: LocalRepoCandidate[];
  recommendationCodes: string[];
}

export interface NativeRpcEventEnvelope {
  nodeId: string;
  method: string;
  params: unknown;
  eventId?: number;
  timestamp?: string;
}

export interface PlatformBridge {
  readonly kind: PlatformKind;
  readonly isMobileOS: boolean;
  clipboard: {
    writeText(text: string): Promise<void>;
    readText(): Promise<string>;
  };
  notify(question: boolean, zh: boolean, route: string): Promise<boolean>;
  updateTray(status: {count:number;running:number;zh:boolean;online:boolean}): Promise<void>;
  secureStore: {
    status?():Promise<NativeStatus>;
    allowFile?():Promise<void>;
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
  openExternal(url: string): Promise<void>;
  native: {
    setWindowShortcut?(binding:string):Promise<void>;
    listenWindowShortcutLoss?(handler:()=>void):Promise<()=>void>;
    saveDownload?(name:string,content:string):Promise<boolean>;
    browseWindow?(url:string):Promise<void>;
    probeLocalEnv(): Promise<LocalEnvReport>;
    stageEngineUpgrade?(nodeId:string):Promise<void>;
    localEngineStatus(): Promise<LocalDaemonStatus>;
    localEngineStart(remoteEnabled: boolean, coordUrl?: string): Promise<LocalDaemonStatus>;
    forceStopLocalEngine?(instance:string): Promise<void>;
    pickLocalFolder(): Promise<string | null>;
    getDeviceIdentity(): Promise<DeviceIdentitySummary | null>;
    rotateDtlsCert(): Promise<DeviceIdentitySummary | null>;
    pinHostFingerprint(hostId: string, fingerprint: string, expectedHost?: string, previousFingerprint?: string): Promise<string | null>;
    listPinnedHosts(): Promise<Record<string, string>>;
    connectNode(params: NativeConnectParams): Promise<void>;
    disconnectNode(nodeId: string): Promise<void>;
    rpcCall<T = unknown>(nodeId: string, method: string, params: unknown, timeoutMs?: number): Promise<T>;
    coordRequest<T = unknown>(opts: {
      coordUrl: string;
      method: string;
      path: string;
      body?: unknown;
      bearerToken?: string;
      deviceId?: string;
    }): Promise<T>;
    probeStun(stunAddr: string): Promise<StunProbeResult>;
    diagnoseNetwork(stunAddr?: string): Promise<NetworkDiagnosis>;
    sshParseConfig(): Promise<ParsedSshHost[]>;
    sshProbeHost(hostname: string, port: number): Promise<SshProbeResult>;
    sshBootstrapHost(request: SshBootstrapRequest): Promise<SshBootstrapResult>;
    closeSshGateway(gatewayId: string): Promise<void>;
    listenNotice?(handler:(route:string)=>void):Promise<()=>void>;
    listenTray?(handler: (action:string)=>void): Promise<() => void>;
    hideToTray?(): Promise<boolean>;
    listenQuit?(handler: (fromWindow:boolean) => void): Promise<() => void>;
    exit?(): Promise<void>;
    listenDisconnect?(handler: (nodeId: string) => void): Promise<() => void>;
    listenRpcEvents(handler: (ev: NativeRpcEventEnvelope) => void): Promise<() => void>;
  };
}

const STORE_PREFIX = "prismrover.secure.";

function detectKind(): PlatformKind {
  if (typeof window === "undefined") return "dev";
  if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === "function") return "tauri";
  return "dev";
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

async function webNotify(question:boolean,zh:boolean,route:string):Promise<boolean>{
  if (!("Notification" in window)||Notification.permission!=="granted"||!/^[a-f0-9]{32}$/.test(route)) return false;
  const body=question?(zh?"有一个问题等待回答":"A question needs your input"):(zh?"有一项操作等待审批":"An action needs approval");
  try{
    const notification=new Notification("PrismRover",{body,icon:"/icon.svg",tag:route});
    notification.onclick=()=>{
      window.focus();
      window.dispatchEvent(new CustomEvent("prismrover-notice-tap",{detail:route}));
      notification.close();
    };
    return true;
  } catch{return false;}
}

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

function createDevNativeFallback(): PlatformBridge["native"] {
  const devPinsKey = "prismrover.dev.pinned_hosts";
  const devIdentity: DeviceIdentitySummary = {
    ed25519Pubkey: "v6N7qP0mW8xK2yR5jL9tB4cF1hD3sA6eG0uZ8nV5wQ2",
    dtlsFingerprint:
      "sha-256 4E:A9:1C:77:8B:03:D1:5F:92:10:6A:B4:E8:3C:55:21:90:FA:7D:12:44:6C:88:3E:A1:2F:9B:07:6E:11:C4:D8",
    dtlsExpiresAt: new Date(Date.now() + 340 * 86_400_000).toISOString(),
    needsRotation: false,
  };
  return {
    probeLocalEnv: async () => ({
      platform: /android|iphone|ipad/i.test(navigator.userAgent) ? "android" : "web",
      supportsLocal: !/android|iphone|ipad/i.test(navigator.userAgent),
      git: { installed: false, configured: false, installCmd: "https://git-scm.com/downloads" },
      codex: { installed: false, configured: false, authHint: "codex login", installCmd: "npm i -g @openai/codex" },
      claude: { installed: false, configured: false, authHint: "claude login", installCmd: "npm i -g @anthropic-ai/claude-code" },
      daemon: { binaryFound: false, running: false, remoteEnabled: false, mode: "off" },
      detectedRepos: [],
      recommendationCodes: [/android|iphone|ipad/i.test(navigator.userAgent) ? "mobile_connect_remote" : "install_proverd"],
    }),
    localEngineStatus: async () => ({ binaryFound: false, running: false, remoteEnabled: false, mode: "off" }),
    localEngineStart: async () => {
      throw new Error("Local engine control requires the Tauri v2 desktop runtime");
    },
    pickLocalFolder: async () => null,
    getDeviceIdentity: async () => devIdentity,
    rotateDtlsCert: async () => ({
      ...devIdentity,
      dtlsFingerprint:
        "sha-256 9F:12:BB:41:08:7C:E3:6D:19:54:AA:20:F1:89:3B:77:C6:04:E2:5D:33:9A:71:4F:82:1B:60:DE:45:99:2A:0C",
      dtlsExpiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString(),
    }),
    pinHostFingerprint: async (hostId, fingerprint) => {
      try {
        const cur = JSON.parse(localStorage.getItem(devPinsKey) || "{}") as Record<string, string>;
        cur[hostId] = fingerprint;
        localStorage.setItem(devPinsKey, JSON.stringify(cur));
      } catch {
        // ignore storage quota in dev
      }
      return fingerprint;
    },
    listPinnedHosts: async () => {
      try {
        return JSON.parse(localStorage.getItem(devPinsKey) || "{}") as Record<string, string>;
      } catch {
        return {};
      }
    },
    connectNode: async () => {},
    disconnectNode: async () => {},
    rpcCall: async () => {
      throw new Error("Native Rust RPC transport requires the Tauri v2 runtime");
    },
    coordRequest: async <T,>(opts: {
      coordUrl: string;
      method: string;
      path: string;
      body?: unknown;
      bearerToken?: string;
    }) => {
      const url = `${opts.coordUrl.replace(/\/+$/, "")}${opts.path.startsWith("/") ? opts.path : `/${opts.path}`}`;
      const headers: Record<string, string> = {};
      if (opts.body !== undefined) headers["Content-Type"] = "application/json";
      if (opts.bearerToken) headers["Authorization"] = `Bearer ${opts.bearerToken}`;
      const resp = await fetch(url, {
        method: opts.method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      if (!resp.ok) throw new Error(`coord HTTP ${resp.status}: ${await resp.text()}`);
      return (await resp.json()) as T;
    },
    probeStun: async (stunAddr) => ({
      reachable: true,
      stunAddr,
      mappedIp: "203.0.113.42",
      mappedPort: 51842,
      rttMs: 24,
    }),
    diagnoseNetwork: async (stunAddr) => ({
      turnEnabled: false,
      ipv6Available: true,
      stun: stunAddr
        ? { reachable: true, stunAddr, mappedIp: "203.0.113.42", mappedPort: 51842, rttMs: 24 }
        : undefined,
      summary:
        "Dev preview mode · Zero-Relay Fail-Closed (No-TURN) active. Launch Tauri v2 native app for live UDP STUN & TLS certificate pinning.",
      recommendations: [
        "Same LAN / Tailscale (100.x) / ZeroTier hosts connect directly with SHA-256 TLS certificate pinning.",
        "Cross-Internet connections use direct IPv6 or STUN-assisted WebRTC DataChannel (TURN relay strictly disabled).",
      ],
    }),
    sshParseConfig: async () => [],
    sshProbeHost: async (hostname, port) => ({
      reachable: false,
      address: `${hostname}:${port || 22}`,
      rttMs: 0,
      error: "Direct TCP SSH probe runs inside the Tauri v2 native shell",
    }),
    closeSshGateway: async () => {},
    sshBootstrapHost: async () => {
      throw new Error("Bare-metal russh SSH bootstrap runs inside the Tauri v2 native shell");
    },
    listenRpcEvents: async () => () => {},
  };
}

function createTauriBridge(internals: TauriInternals): PlatformBridge {
  const { invoke } = internals;
  const tryInvoke = async <T,>(cmd: string, args: Record<string, unknown> | undefined, fallback: () => Promise<T>): Promise<T> => {
    try {
      return (await invoke(cmd, args)) as T;
    } catch {
      return fallback();
    }
  };
  const devFallback = createDevNativeFallback();
  // Raw Tauri IPC has two registrations. Removing the native event alone
  // keeps the JS callback (and the old transport) reachable after reconnect.
  const listen = async (event:string, handler:(payload:unknown)=>void) => {
    if (!internals.transformCallback) return () => {};
    let live = true;
    const callback = internals.transformCallback((raw) => {
      if (live) handler((raw as {payload?:unknown})?.payload);
    });
    const release = () => {
      live = false;
      internals.unregisterCallback?.(callback);
    };
    try {
      const eventId = await invoke("plugin:event|listen", {event, target:{kind:"Any"}, handler:callback});
      return () => {
        if (!live) return;
        release();
        void invoke("plugin:event|unlisten", {event,eventId}).catch(() => {});
      };
    } catch (error) {
      release();
      throw error;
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
    notify: async (question, zh, route) => {
      try {
        await invoke("prover_send_approval_notification", { question, zh, route });
        return true;
      } catch {
        return webNotify(question, zh, route);
      }
    },
    updateTray: async (status) => {
      try {
        await invoke("prover_update_tray_pending", status);
      } catch {
        // Android or tray-less desktop environments
      }
    },
    secureStore: {
      status: () => invoke("prover_native_status") as Promise<NativeStatus>,
      allowFile: () => invoke("prover_allow_file_storage") as Promise<void>,
      get: (key) => invoke("prover_secure_get", { key }) as Promise<string | null>,
      set: async (key,value) => {await invoke("prover_secure_set",{key,value});},
      delete: async (key) => {await invoke("prover_secure_delete",{key});},
    },
    openExternal: (url) => tryInvoke<void>("plugin:opener|open_url", { url }, () => webOpenExternal(url)),
    native: {
      setWindowShortcut:(binding)=>invoke("prover_set_window_shortcut",{binding}) as Promise<void>,
      saveDownload:(name,content)=>invoke("save_download",{name,content}) as Promise<boolean>,
      browseWindow:(url)=>invoke("browse_window",{url}) as Promise<void>,
      probeLocalEnv: () =>
        tryInvoke<LocalEnvReport>("prover_probe_local_env", undefined, () => devFallback.probeLocalEnv()),
      stageEngineUpgrade: (nodeId) => invoke("prover_stage_engine_upgrade",{nodeId}) as Promise<void>,
      localEngineStatus: () =>
        tryInvoke<LocalDaemonStatus>("prover_local_engine_status", undefined, () => devFallback.localEngineStatus()),
      localEngineStart: (remoteEnabled, coordUrl) =>
        invoke("prover_local_engine_start", {
          remoteEnabled,
          coordUrl: coordUrl ?? null,
        }) as Promise<LocalDaemonStatus>,
      forceStopLocalEngine: async (instance) => {
        await invoke("prover_local_engine_force_stop", { instance });
      },
      pickLocalFolder: () =>
        tryInvoke<string | null>("prover_pick_local_folder", undefined, () => devFallback.pickLocalFolder()),
      // Never substitute mock keys or browser storage when the OS refuses a vault operation.
      getDeviceIdentity: () => invoke("prover_device_identity") as Promise<DeviceIdentitySummary>,
      rotateDtlsCert: () => invoke("prover_rotate_dtls_cert") as Promise<DeviceIdentitySummary>,
      pinHostFingerprint: (hostId, fingerprint, expectedHost, previousFingerprint) =>
        invoke("prover_pin_host_fingerprint", { hostId, fingerprint, expectedHost, previousFingerprint }) as Promise<string>,
      listPinnedHosts: () => invoke("prover_list_pinned_hosts") as Promise<Record<string, string>>,
      connectNode: async (params) => {
        await invoke("prover_connect_node", { params });
      },
      disconnectNode: async (nodeId) => {
        await invoke("prover_disconnect_node", { nodeId });
      },
      rpcCall: <T,>(nodeId: string, method: string, params: unknown, timeoutMs?: number) =>
        invoke("prover_rpc_call", { nodeId, method, params, timeoutMs }) as Promise<T>,
      coordRequest: <T,>(opts: {
        coordUrl: string;
        method: string;
        path: string;
        body?: unknown;
        bearerToken?: string;
        deviceId?: string;
      }) =>
        invoke("prover_coord_request", {
          coordUrl: opts.coordUrl,
          method: opts.method,
          path: opts.path,
          body: opts.body ?? null,
          bearerToken: opts.bearerToken ?? null,
          deviceId: opts.deviceId ?? null,
        }) as Promise<T>,
      probeStun: (stunAddr) => invoke("prover_probe_stun", { stunAddr }) as Promise<StunProbeResult>,
      diagnoseNetwork: (stunAddr) =>
        invoke("prover_diagnose_network", { stunAddr: stunAddr ?? null }) as Promise<NetworkDiagnosis>,
      sshParseConfig: () => invoke("prover_ssh_parse_config") as Promise<ParsedSshHost[]>,
      sshProbeHost: (hostname, port) => invoke("prover_ssh_probe_host", { hostname, port }) as Promise<SshProbeResult>,
      closeSshGateway: (gatewayId) => invoke("prover_ssh_close_gateway",{gatewayId}) as Promise<void>,
      sshBootstrapHost: (request) =>
        invoke("prover_ssh_bootstrap_host", { request }) as Promise<SshBootstrapResult>,
      exit: async () => { await invoke("prover_exit"); },
      listenWindowShortcutLoss: (handler) => listen("prover://window-shortcut-lost", handler),
      listenNotice: (handler) => listen("prover://notice-tap", (key) => {
        if (typeof key === "string" && key) handler(key);
      }),
      listenTray: (handler) => listen("prover://tray-action", (action) => {
        if (typeof action === "string") handler(action);
      }),
      hideToTray: () => invoke("prover_hide_to_tray") as Promise<boolean>,
      listenQuit: (handler) => listen("prover://request-quit", origin=>handler(origin==="window")),
      listenDisconnect: (handler) => listen("prover://node-disconnected", (payload) => {
        const id = (payload as {nodeId?:string})?.nodeId;
        if (id) handler(id);
      }),
      listenRpcEvents: (handler) => listen("prover://rpc-event", (payload) => {
        if (payload) handler(payload as NativeRpcEventEnvelope);
      }),
    },
  };
}

function createDevBridge(kind: PlatformKind): PlatformBridge {
  return {
    kind,
    isMobileOS: /android|iphone|ipad/i.test(navigator.userAgent),
    clipboard: webClipboard,
    notify: webNotify,
    updateTray: async () => {},
    secureStore: webSecureStore,
    openExternal: webOpenExternal,
    native: createDevNativeFallback(),
  };
}

const kind = detectKind();
export const platform: PlatformBridge =
  kind === "tauri" && window.__TAURI_INTERNALS__ ? createTauriBridge(window.__TAURI_INTERNALS__) : createDevBridge(kind);

export type NativeStatus = {storage:string; integrations?:{tray:boolean;shortcut:boolean}};
