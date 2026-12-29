import {
  JsonRpcErrorCode,
  isJsonRpcNotification,
  isJsonRpcResponse,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type NodeInfo,
  type NodeTelemetry,
  type PushEventName,
  type RpcMethodName,
  type RpcParams,
  type RpcResult,
} from "@prism-rover/protocol";
import { accessEpoch, finishRecovery, prepareReplay, SyncRejected, validPush, verifyIdentity } from "./syncRecovery.logic";
import { platform } from "@/platform";
import {
  Emitter,
  RpcCallError,
  type AddNodeRequest,
  type AddNodeResult,
  type CallOptions,
  type ConnectionState,
  type PushHandler,
  type RoverTransport,
  type TargetNode,
} from "./types";

const CLIENT_NAME = "prismrover-web";
const CLIENT_VERSION = "0.2.0";
const NODES_KEY = "prismrover.live.nodes";
const PRIMARY_KEY = "primary";
const MAX_BACKOFF_MS = 15_000;
const HEARTBEAT_MS = 15_000;
export function isTauriRuntime(): boolean {
  if (platform?.kind === "tauri") return true;
  if (typeof window === "undefined") return false;
  const internals = (window as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__;
  return Boolean(internals && typeof internals.invoke === "function");
}

export function isLoopbackUrl(raw: string): boolean {
  try {
    const base = typeof window !== "undefined" && window.location?.href ? window.location.href : "http://localhost";
    const u = new URL(raw, base);
    const h = u.hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
  } catch {
    return false;
  }
}

export function hasUrlCredentialsOrToken(raw: string): boolean {
  try {
    const base = typeof window !== "undefined" && window.location?.href ? window.location.href : "http://localhost";
    const u = new URL(raw, base);
    return Boolean(u.username || u.password || [...u.searchParams.keys()].some(key=>key.toLowerCase()==="token"));
  } catch {
    return /[?&]token=/i.test(raw);
  }
}

// Browser preview only. Even if native IPC is unavailable in an installed
// build, the app's custom origin cannot become a dev browser connection.
export function requirePreviewEndpoint(raw: string) {
  if (
    isTauriRuntime() ||
    typeof window === "undefined" ||
    window.location.protocol !== "http:" ||
    !isLoopbackUrl(window.location.href) ||
    !isLoopbackUrl(raw) ||
    hasUrlCredentialsOrToken(raw) ||
    !["ws:", "wss:", "http:", "https:"].includes(new URL(raw, window.location.href).protocol)
  ) {
    throw new Error("Preview requires a loopback origin and a clean loopback endpoint");
  }
}

const previewProtocol = "prismrover.local.v1";
function previewOffer(token: string): string[] {
  const bytes = new TextEncoder().encode(token);
  if (bytes.length > 3072 || /[\x00-\x1f\x7f]/.test(token)) throw new Error("Invalid preview credentials");
  // Browser WebSocket has no Authorization header option. This is a
  // credential, not encryption. The host only echoes the fixed protocol.
  const encoded = btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return [previewProtocol, "rover-auth." + encoded];
}

// Dev only. Keep the destination and its credential in one storage write.
// Two preview windows can change the selected host between any two awaits.
async function savePreviewCredential(key: string, url: string, token: string) {
  requirePreviewEndpoint(url);
  if (!token) return platform.secureStore.delete("token." + key);
  previewOffer(token);
  try {
    await platform.secureStore.set("token." + key, JSON.stringify({ url: toWsUrl(url), token }));
  } catch (error) {
    throw scrubError(error, [token]);
  }
}

async function previewCredential(key: string, url: string): Promise<string | null> {
  const value = await platform.secureStore.get("token." + key);
  requirePreviewEndpoint(url);
  if (value === null || value === undefined) return null;
  const saved = JSON.parse(value);
  if (typeof saved?.url !== "string" || typeof saved.token !== "string" || !saved.token) {
    throw new Error("Malformed preview credential");
  }
  requirePreviewEndpoint(saved.url);
  if (toWsUrl(saved.url) !== toWsUrl(url)) throw new Error("Preview host changed");
  return saved.token;
}

export function scrubSecrets(text: string, secrets: Array<string | null | undefined> = []): string {
  let out = text.replace(/rover-auth\.[\w-]+/g,"[REDACTED]");
  for (const secret of secrets) {
    if (!secret) continue;
    const trimmed = secret.trim();
    if (!trimmed) continue;
    out = out.split(trimmed).join("[REDACTED]");
    let encoded: string;
    try { encoded=encodeURIComponent(trimmed); } catch { continue; }
    if (encoded && encoded !== trimmed) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }
  out = out.replace(/([?&]token=)[^&\s#)"']+/gi, "$1[REDACTED]");
  out = out.replace(/(Bearer\s+)[^\s,;"')]+/gi, "$1[REDACTED]");
  return out;
}

export function scrubError(err: unknown, secrets: Array<string | null | undefined> = []): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const clean = scrubSecrets(raw, secrets);
  if (err instanceof RpcCallError) {
    return new RpcCallError(err.code, clean, err.data);
  }
  return new Error(clean);
}

interface PersistedNode {
  key: string;
  url: string;
  name: string;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  sentAt: number;
}

export function toWsUrl(base: string): string {
  const u = new URL(base, window.location.href);
  u.protocol = u.protocol === "https:" || u.protocol === "wss:" ? "wss:" : "ws:";
  if (!u.pathname.endsWith("/ws")) u.pathname = u.pathname.replace(/\/$/, "") + "/ws";
  u.username = "";
  u.password = "";
  u.search = "";
  u.hash = "";
  return u.toString();
}

function telemetryMeaningfullyChanged(
  prev: NodeTelemetry | undefined,
  next: NodeTelemetry | undefined,
): boolean {
  if (!prev || !next) return prev !== next;
  const prevMem = Math.round(
    (prev.memoryUsedBytes / Math.max(1, prev.memoryTotalBytes)) * 100,
  );
  const nextMem = Math.round(
    (next.memoryUsedBytes / Math.max(1, next.memoryTotalBytes)) * 100,
  );
  return (
    prev.activeThreads !== next.activeThreads ||
    prev.blockedThreads !== next.blockedThreads ||
    prev.pendingPermissions !== next.pendingPermissions ||
    prev.activePtys !== next.activePtys ||
    prev.worktreeCount !== next.worktreeCount ||
    Math.abs(prev.cpuPercent - next.cpuPercent) >= 1 ||
    prevMem !== nextMem
  );
}

/** One WebSocket JSON-RPC 2.0 session to a single proverd, with lossless resume. */
class WsConnection {
  readonly key: string;
  readonly baseUrl: string;
  name: string;
  node?: NodeInfo;
  telemetry?: NodeTelemetry;
  state: ConnectionState = { phase: "idle" };
  rttMs?: number;

  private ws?: WebSocket;
  private probe?: AbortController;
  private opened = false;
  private queued?: JsonRpcNotification[];
  private seq = 0;
  private pending = new Map<string | number, Pending>();
  private waiters: Array<(err?: Error) => void> = [];
  private attempt = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private stopped = false;
  private authEpoch?: number;
  private connectionEpoch = 0;
  private lastAuthToken: string | null = null;
  private readonly events: Emitter;
  private readonly onChange: (metadataOnly?: boolean) => void;

  constructor(key: string, baseUrl: string, name: string, events: Emitter, onChange: (metadataOnly?: boolean) => void) {
    this.key = key;
    this.baseUrl = baseUrl;
    this.name = name;
    this.events = events;
    this.onChange = onChange;
  }

  get nodeId(): string {
    return this.node?.id ?? this.key;
  }

  private cursor?: number;
  private get lastEventStorageKey() {
    return `prismrover.lastEventId.${this.key}`;
  }

  get lastEventId(): number {
    if (this.cursor === undefined) {
      try {
        const v = Number(localStorage.getItem(this.lastEventStorageKey));
        this.cursor = Number.isSafeInteger(v) && v > 0 ? v : 0;
      } catch { this.cursor = 0; }
    }
    return this.cursor;
  }

  set lastEventId(v: number) {
    if (v > this.lastEventId) this.saveCursor(v);
  }

  private saveCursor(v:number) {
    this.cursor = v;
    // Full draft storage must not interrupt live event dispatch or replay.
    try { localStorage.setItem(this.lastEventStorageKey, String(v)); } catch { /* in-memory cursor */ }
  }

  private setState(s: ConnectionState) {
    this.state = s;
    if (s.phase === "unauthorized" || s.phase === "closed") {
      const message = s.phase === "unauthorized" ? s.message : s.lastError;
      for (const done of this.waiters.splice(0)) done(new Error(message || "Connection closed"));
    }
    this.onChange();
  }

  async start(): Promise<void> {
    if (this.state.phase === "open" || this.state.phase === "connecting") return;
    clearTimeout(this.reconnectTimer);
    this.stopped = false;
    await this.open();
  }

  stop(lastError?: string): void {
    this.connectionEpoch += 1;
    this.probe?.abort();
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.heartbeat);
    this.ws?.close(1000, "client closing");
    this.ws = undefined;
    this.rejectAll(new Error("connection closed"));
    this.lastAuthToken = null;
    this.queued = undefined;
    this.setState({ phase: "closed", lastError });
  }

  /** Wake an idle reconnect loop immediately (network back online / tab visible). */
  nudge(): void {
    if (this.stopped || this.state.phase === "open" || this.state.phase === "connecting") return;
    if (this.state.phase === "unauthorized") return;
    clearTimeout(this.reconnectTimer);
    void this.open();
  }

  private async open(): Promise<void> {
    if (this.stopped) return;
    if (isTauriRuntime()) {
      this.stopped = true;
      this.setState({
        phase: "closed",
        lastError: "Browser URL-token WebSocket fallback is disabled in native Tauri runtime",
      });
      return;
    }
    this.probe?.abort();
    this.probe = undefined;
    this.attempt += 1;
    const epoch = ++this.connectionEpoch;
    const opening = { phase: "connecting", attempt: this.attempt } as const;
    this.setState(opening);
    this.opened = false;
    let ws: WebSocket;
    let authToken: string | null = null;
    try {
      authToken = await previewCredential(this.key, this.baseUrl);
      if (this.stopped || this.state !== opening || epoch !== this.connectionEpoch) return;
      const url = toWsUrl(this.baseUrl);
      ws = authToken ? new WebSocket(url, previewOffer(authToken)) : new WebSocket(url);
      this.lastAuthToken = authToken;
    } catch {
      // Parsing errors may contain a slice of the secret. A failed local
      // credential check cannot recover by retrying a network connection.
      if (this.state === opening && epoch === this.connectionEpoch) {
        this.lastAuthToken = null;
        this.setState({ phase: "unauthorized", message: "Check the local preview host and credentials" });
      }
      return;
    }
    this.ws = ws;

    const deadline = setTimeout(() => {
      if (this.ws === ws && epoch === this.connectionEpoch && !this.opened) {
        ws.close(4000, "connection timed out");
      }
    }, 12000);
    ws.onopen = () => {
      clearTimeout(deadline);
      if (this.ws !== ws || epoch !== this.connectionEpoch) return;
      this.opened = true;
      void this.handshake(ws, epoch);
    };
    ws.onmessage = (ev) => {
      if (this.ws === ws && epoch === this.connectionEpoch) this.handleRaw(ev.data, epoch);
    };
    ws.onerror = () => {
      /* onclose follows with details */
    };
    ws.onclose = (ev) => {
      clearTimeout(deadline);
      if (this.ws !== ws || epoch !== this.connectionEpoch) return;
      const wasOpened = this.opened;
      this.opened = false;
      clearInterval(this.heartbeat);
      this.ws = undefined;
      this.rejectAll(new Error(`socket closed (${ev.code})`));
      const safeReason = scrubSecrets(ev.reason || "", [authToken]);
      if (ev.code === 4001 || ev.code === 1008 || /unauthori[sz]ed|token/i.test(safeReason)) {
        this.setState({
          phase: "unauthorized",
          message: safeReason || "配对令牌无效或已过期 / invalid pairing token",
        });
        return;
      }
      if (!wasOpened && !this.stopped && ev.code === 1006) {
        void this.probeAuthThenReconnect(authToken, safeReason || `code ${ev.code}`, epoch);
        return;
      }
      if (!this.stopped) this.scheduleReconnect(safeReason || `code ${ev.code}`);
    };
  }

  private async probeAuthThenReconnect(token: string | null, lastError: string, epoch: number): Promise<void> {
    const safeErr = scrubSecrets(lastError, [token]);
    if (isTauriRuntime() || !isLoopbackUrl(this.baseUrl)) {
      if (epoch === this.connectionEpoch && !this.stopped && !this.ws) {
        this.scheduleReconnect(safeErr);
      }
      return;
    }
    const probe = (this.probe = new AbortController());
    const timer = setTimeout(() => probe.abort(), 4000);
    try {
      const checkUrl = new URL(this.baseUrl, window.location.href);
      checkUrl.protocol =
        checkUrl.protocol === "wss:" ? "https:" : checkUrl.protocol === "ws:" ? "http:" : checkUrl.protocol;
      checkUrl.pathname = checkUrl.pathname.replace(/\/ws$/, "").replace(/\/$/, "") + "/api/auth/check";
      checkUrl.username = "";
      checkUrl.password = "";
      checkUrl.search = "";
      checkUrl.hash = "";
      requirePreviewEndpoint(this.baseUrl);
      const res = await fetch(checkUrl.toString(), {
        method: "GET",
        headers: token ? {Authorization: "Bearer " + token} : {},
        credentials: "omit",
        referrerPolicy:"no-referrer",
        signal: probe.signal,
        cache: "no-store",
        redirect: "error",
      });
      if (this.stopped || this.ws || this.probe !== probe || epoch !== this.connectionEpoch) return;
      if (res.status === 401 || res.status === 403) {
        this.setState({ phase: "unauthorized", message: "Unauthorized: invalid or expired pairing token" });
        return;
      }
    } catch {
      // Daemon unreachable or restarting — fall back to standard reconnect loop.
    } finally {
      clearTimeout(timer);
    }
    if (this.probe === probe && epoch === this.connectionEpoch && !this.stopped && !this.ws) {
      this.scheduleReconnect(safeErr);
    }
  }

  private async handshake(ws: WebSocket, epoch: number) {
    this.queued = [];
    try {
      const started = performance.now();
      const previous = this.lastEventId;
      const previousAuthEpoch = this.authEpoch;
      const hello = await this.rawCall("sync.hello", {
        clientName: CLIENT_NAME,
        clientVersion: CLIENT_VERSION,
        lastEventId: previous || undefined,
      });
      if (this.ws !== ws || epoch !== this.connectionEpoch) return;
      this.rttMs = Math.round(performance.now() - started);
      verifyIdentity(hello?.node, this.node?.id);
      const result = await prepareReplay(hello, previous, previousAuthEpoch, async (lastEventId, limit) => {
        if (this.ws !== ws || epoch !== this.connectionEpoch) throw new Error("Connection changed");
        return this.rawCall("sync.replay", { lastEventId, limit });
      });
      if (this.ws !== ws || epoch !== this.connectionEpoch) return;
      this.node = hello.node;
      const commit = finishRecovery(result, this.queued, previousAuthEpoch, this.authEpoch);
      this.authEpoch = commit.authEpoch;
      for (const ev of commit.events) {
        this.dispatch(
          { jsonrpc: "2.0", method: ev.method, params: ev.payload as never,
            eventId: ev.eventId, timestamp: ev.createdAt },
          epoch,
        );
      }
      if (this.ws !== ws || epoch !== this.connectionEpoch) return;
      this.saveCursor(commit.through);
      this.queued = undefined;
      for (const msg of commit.queued) this.dispatch(msg, epoch);
      if (this.ws !== ws || epoch !== this.connectionEpoch) return;
      this.attempt = 0;
      this.setState({
        phase: "open",
        latencyMs: this.rttMs,
        recovery: previous > 0 || commit.snapshot ? {
          host: this.nodeId,
          count: commit.events.length,
          gap: commit.snapshot,
          snapshotRequired: commit.snapshot,
          authEpoch: commit.authEpoch,
          scannedThrough: commit.through,
        } : undefined,
      });
      if (this.ws !== ws || epoch !== this.connectionEpoch) return;
      for (const w of this.waiters.splice(0)) w();
      if (commit.snapshot) {
        this.events.emit("__resync", this.nodeId);
      }
      void this.refreshMeta(epoch);
      clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => void this.refreshMeta(epoch), HEARTBEAT_MS);
    } catch (err) {
      if (this.ws !== ws || epoch !== this.connectionEpoch) return;
      if (err instanceof SyncRejected) {
        this.stop(err.message);
        return;
      }
      const msg = scrubSecrets(err instanceof Error ? err.message : String(err), [this.lastAuthToken]);
      if (err instanceof RpcCallError && err.code === JsonRpcErrorCode.Unauthorized) {
        this.setState({ phase: "unauthorized", message: msg });
        this.ws?.close(4001, "unauthorized");
        return;
      }
      // Close reasons are limited to 123 UTF-8 bytes. Never echo remote errors.
      this.ws?.close(4000, "synchronization failed");
    }
  }

  /** Telemetry + RTT heartbeat (also keeps NAT / Tailscale paths warm). */
  async refreshMeta(expectedEpoch = this.connectionEpoch) {
    if (this.state.phase !== "open" || expectedEpoch !== this.connectionEpoch) return;
    try {
      const t0 = performance.now();
      const ws = this.ws;
      const telemetry = await this.rawCall("node.telemetry", undefined);
      if (this.ws !== ws || expectedEpoch !== this.connectionEpoch) return;
      const prevTelemetry = this.telemetry;
      const prevRtt = this.rttMs;
      const nextRtt = Math.round(performance.now() - t0);
      this.telemetry = telemetry;
      this.rttMs = nextRtt;
      this.state = { phase: "open", latencyMs: this.rttMs };
      const telemetryChanged = telemetryMeaningfullyChanged(prevTelemetry, telemetry);
      const rttChanged = prevRtt === undefined || Math.abs(prevRtt - nextRtt) >= 15;
      if (telemetryChanged || rttChanged) {
        this.onChange(true);
      }
    } catch (err) {
      console.warn(
        `[ws] heartbeat failed for ${this.key}`,
        scrubSecrets(err instanceof Error ? err.message : String(err), [this.lastAuthToken]),
      );
    }
  }

  private scheduleReconnect(lastError?: string) {
    if (this.stopped) return;
    const base = Math.min(MAX_BACKOFF_MS, 500 * 2 ** Math.min(this.attempt, 6));
    const retryInMs = Math.round(base * (0.8 + Math.random() * 0.4));
    this.setState({
      phase: "reconnecting",
      attempt: this.attempt,
      retryInMs,
      lastError: lastError ? scrubSecrets(lastError, [this.lastAuthToken]) : undefined,
    });
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => void this.open(), retryInMs);
  }

  private rejectAll(err: Error) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  private handleRaw(data: unknown, epoch: number) {
    if (epoch !== this.connectionEpoch) return;
    if (typeof data !== "string") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      console.warn("[ws] non-JSON frame ignored");
      return;
    }
    const batch = Array.isArray(parsed) ? parsed : [parsed];
    for (const msg of batch) {
      if (epoch !== this.connectionEpoch) return;
      if (isJsonRpcResponse(msg)) {
        if (msg.id === null) continue;
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if ("error" in msg) {
          p.reject(
            new RpcCallError(
              msg.error.code,
              scrubSecrets(msg.error.message, [this.lastAuthToken]),
              msg.error.data,
            ),
          );
        } else {
          p.resolve(msg.result);
        }
      } else if (isJsonRpcNotification(msg) && validPush(msg.method, msg.eventId)) {
        if (this.queued && this.queued.length >= 4096) {
          this.ws?.close(4000, "resync");
          return;
        }
        if (this.queued) this.queued.push(msg);
        else this.dispatch(msg, epoch);
      }
    }
  }

  private dispatch(msg: JsonRpcNotification, epoch: number) {
    if (epoch !== this.connectionEpoch) return;
    if (msg.eventId && msg.eventId <= this.lastEventId) return;
    if (msg.method === "device.accessChanged") {
      const nextEpoch = accessEpoch(msg.params);
      if (nextEpoch !== undefined && this.authEpoch !== undefined && nextEpoch < this.authEpoch) return;
      if (nextEpoch !== undefined && nextEpoch !== this.authEpoch) {
        this.authEpoch = nextEpoch;
        this.events.emit("__resync", this.nodeId);
      } else if (nextEpoch === undefined) {
        this.events.emit("__resync", this.nodeId);
      }
    }
    if (msg.method === "node.telemetry") {
      const nextTelemetry = (msg.params as { telemetry?: NodeTelemetry } | undefined)?.telemetry;
      if (!nextTelemetry || typeof nextTelemetry !== "object") return;
      const changed = telemetryMeaningfullyChanged(this.telemetry, nextTelemetry);
      this.telemetry = nextTelemetry;
      if (changed) this.onChange(true);
    }
    this.events.emit(
      msg.method,
      msg.params,
      { nodeId: this.nodeId, eventId: msg.eventId, timestamp: msg.timestamp },
      this.key,
    );
    // Advance persisted cursor only after visible event delivery completes.
    // Non-contiguous eventIds (> lastEventId) are expected when the server filters private events.
    if (msg.eventId && epoch === this.connectionEpoch) {
      this.lastEventId = msg.eventId;
    }
  }

  private waitOpen(timeoutMs: number): Promise<void> {
    if (this.state.phase === "open") return Promise.resolve();
    if (this.stopped || this.state.phase === "unauthorized")
      return Promise.reject(new Error("Connection closed"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== done);
        reject(new Error(`proverd ${this.name} 未连接 / not connected`));
      }, timeoutMs);
      const done = (err?: Error) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      this.waiters.push(done);
    });
  }

  private rawCall<M extends RpcMethodName>(method: M, params: RpcParams<M>, timeoutMs = 20_000): Promise<RpcResult<M>> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("socket not open"));
    const id = `${this.key}-${++this.seq}`;
    const req: JsonRpcRequest<M> = { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
    return new Promise<RpcResult<M>>((resolve, reject) => {
      const wire = JSON.stringify(req);
      const limit = 2 * 1024 * 1024;
      if (wire.length > limit / 3 && new TextEncoder().encode(wire).length > limit) {
        reject(new RpcCallError(JsonRpcErrorCode.InvalidParams,
          "请求过大，请拆分附件 / Request exceeds 2 MiB. Send fewer attachments."));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcCallError(JsonRpcErrorCode.InternalError, `${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, sentAt: performance.now() });
      try {
        ws.send(wire);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async call<M extends RpcMethodName>(method: M, params: RpcParams<M>, timeoutMs = 20_000): Promise<RpcResult<M>> {
    await this.waitOpen(timeoutMs);
    return this.rawCall(method, params, timeoutMs);
  }
}

const ROUTE_KEYS = ["sessionId", "threadId", "worktreeId", "permissionId", "checkpointId", "repoId", "targetId", "id"] as const;

/**
 * Live transport: a pool of WebSocket JSON-RPC 2.0 sessions to one or more
 * proverd daemons. A terminal-only SSH target has no RPC endpoint.
 */
export class WsRoverTransport implements RoverTransport {
  readonly kind = "live" as const;
  readonly label = "Live proverd";
  private readonly events = new Emitter();
  private readonly conns = new Map<string, WsConnection>();
  private readonly routes = new Map<string, string>();
  private readonly onOnline = () => this.conns.forEach((c) => c.nudge());
  private startup = 0;
  private readonly onVisible = () => {
    if (document.visibilityState === "visible") this.conns.forEach((c) => c.nudge());
  };

  constructor(primaryUrl: string = window.location.origin) {
    this.addConnection(PRIMARY_KEY, primaryUrl, "proverd");
    for (const n of this.loadPersisted()) this.addConnection(n.key, n.url, n.name);
    // Learn routing from server pushes, too.
    const remember = (id: unknown, key: string) => {
      if (typeof id === "string" && id.trim() !== "") this.routes.set(id, key);
    };
    this.events.on("thread.event", ((p: { event?: { threadId?: string } }, _m: unknown, key: string) => {
      remember(p?.event?.threadId, key);
    }) as never);
    this.events.on("permission.requested", ((p: { permission?: { id?: string; threadId?: string } }, _m: unknown, key: string) => {
      remember(p?.permission?.id, key);
      remember(p?.permission?.threadId, key);
    }) as never);
  }

  private loadPersisted(): PersistedNode[] {
    try {
      const list: unknown = JSON.parse(localStorage.getItem(NODES_KEY) ?? "[]");
      if(!Array.isArray(list)) return [];
      return list.filter(n=>{
        if (!n || typeof n.url!=="string" || typeof n.name!=="string" ||
            typeof n.key!=="string" || !n.key || n.key===PRIMARY_KEY) return false;
        try { requirePreviewEndpoint(n.url); return true; } catch {return false;}
      });
    } catch {
      return [];
    }
  }

  private persist() {
    const list: PersistedNode[] = [...this.conns.values()]
      .filter((c) => c.key !== PRIMARY_KEY)
      .map((c) => ({ key: c.key, url: c.baseUrl, name: c.name }));
    localStorage.setItem(NODES_KEY, JSON.stringify(list));
  }

  private addConnection(key: string, url: string, name: string): WsConnection {
    const conn = new WsConnection(key, url, name, this.events, (metadataOnly) => this.changed(metadataOnly));
    this.conns.set(key, conn);
    return conn;
  }

  private changed(metadataOnly = false) {
    // A heartbeat updates node statistics. It is not a reconnection.
    if (!metadataOnly) this.events.emit("__state", this.getState());
    this.events.emit("__nodes", this.listNodes());
  }

  async connect(opts?: { url?: string; token?: string }): Promise<void> {
    if (isTauriRuntime()) {
      throw new Error("Browser URL-token WebSocket fallback is disabled in native Tauri runtime");
    }
    const ticket = ++this.startup;
    const existing = this.conns.get(PRIMARY_KEY);
    const url = opts?.url || (await platform.secureStore.get("live_primary_url")) || existing?.baseUrl || window.location.origin;
    if (ticket !== this.startup) return;
    requirePreviewEndpoint(url);
    if (opts?.token !== undefined) {
      await savePreviewCredential(PRIMARY_KEY, url, opts.token);
      if (ticket !== this.startup) return;
    }
    if (opts?.url) {
      await platform.secureStore.set("live_primary_url", url);
      if (ticket !== this.startup) return;
      await platform.secureStore.delete("live_primary_token");
      if (ticket !== this.startup) return;
    }
    if (!existing || existing.baseUrl !== url || opts?.token !== undefined) {
      existing?.stop();
      this.addConnection(PRIMARY_KEY, url, "proverd");
    }
    window.addEventListener("online", this.onOnline);
    document.addEventListener("visibilitychange", this.onVisible);
    await Promise.all([...this.conns.values()].map((c) => c.start()));
  }

  disconnect(): void {
    ++this.startup;
    window.removeEventListener("online", this.onOnline);
    document.removeEventListener("visibilitychange", this.onVisible);
    this.conns.forEach((c) => c.stop());
    this.events.clear();
  }

  getState(): ConnectionState {
    const all = [...this.conns.values()];
    const open = all.filter((c) => c.state.phase === "open");
    if (open.length > 0) {
      const primary = this.conns.get(PRIMARY_KEY);
      return (primary?.state.phase === "open" ? primary : open[0]).state;
    }
    return this.conns.get(PRIMARY_KEY)?.state ?? { phase: "idle" };
  }

  onState(handler: (state: ConnectionState) => void): () => void {
    return this.events.on("__state", handler as never);
  }

  /** Called by the store after `sync.hello` reports truncated history. */
  onResync(handler: (nodeId: string) => void): () => void {
    return this.events.on("__resync", handler as never);
  }

  private findConn(nodeId: string): WsConnection | undefined {
    for (const c of this.conns.values()) if (c.nodeId === nodeId || c.key === nodeId) return c;
    return undefined;
  }

  private pick(params: unknown, opts?: CallOptions): WsConnection {
    if (opts?.nodeId) {
      const c = this.findConn(opts.nodeId);
      if (c) return c;
      throw new RpcCallError(-32004, "Selected host is unavailable");
    }
    if (params && typeof params === "object") {
      const rec = params as Record<string, unknown>;
      for (const k of ROUTE_KEYS) {
        const v = rec[k];
        if (typeof v === "string") {
          const key = this.routes.get(v);
          if (key) {
            const owner = this.conns.get(key);
            if (!owner) throw new RpcCallError(-32004, "Selected host is unavailable");
            return owner;
          }
        }
      }
    }
    // Never substitute a different host for an offline primary.
    return this.conns.get(PRIMARY_KEY)!;
  }

  private learn(method: RpcMethodName, result: unknown, key: string) {
    if (!result || typeof result !== "object") return;
    const r = result as Record<string, unknown>;
    const mark = (items: unknown, extra?: (it: Record<string, unknown>) => void) => {
      if (!Array.isArray(items)) return;
      for (const it of items as Array<Record<string, unknown>>) {
        if (!it || typeof it !== "object") continue;
        if (typeof it.id === "string") this.routes.set(it.id, key);
        extra?.(it);
      }
    };
    switch (method) {
      case "repo.list":
        mark(r.repositories);
        break;
      case "repo.add":
        mark([r.repository]);
        break;
      case "worktree.list":
        mark(r.worktrees);
        break;
      case "worktree.create":
        mark([r.worktree]);
        break;
      case "thread.list":
        mark(r.threads);
        break;
      case "thread.create":
      case "thread.fork":
      case "thread.setPolicy":
      case "thread.handoff":
        mark([r.thread]);
        break;
      case "thread.handoffToTerminal":
        mark([r.session]);
        break;
      case "thread.get":
        mark([r.thread]);
        mark(r.checkpoints);
        mark(r.pendingPermissions);
        break;
      case "checkpoint.list":
        mark(r.checkpoints);
        break;
      case "permission.list":
        mark(r.permissions);
        break;
      case "pty.list":
        mark(r.sessions);
        break;
      case "ssh.openPty":
      case "pty.create":
        mark([r.session]);
        break;
      case "port.list":
        mark(r.forwards);
        break;
      case "port.forward":
        mark([r.forward]);
        break;
      default:
        break;
    }
  }

  async call<M extends RpcMethodName>(method: M, params: RpcParams<M>, opts?: CallOptions): Promise<RpcResult<M>> {
    const conn = this.pick(params, opts);
    const result = await conn.call(method, params, opts?.timeoutMs);
    this.learn(method, result, conn.key);
    return result;
  }

  async callAll<M extends RpcMethodName>(method: M, params: RpcParams<M>) {
    const conns = [...this.conns.values()].filter((c) => c.state.phase === "open");
    return Promise.all(
      conns.map(async (c) => {
        try {
          const result = await c.call(method, params);
          this.learn(method, result, c.key);
          return { nodeId: c.nodeId, result };
        } catch (err) {
          return { nodeId: c.nodeId, error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
  }

  on<E extends PushEventName>(event: E, handler: PushHandler<E>): () => void {
    return this.events.on(event, handler as never);
  }

  listNodes(): TargetNode[] {
    const out: TargetNode[] = [];
    for (const c of this.conns.values()) {
      const n = c.node;
      const t = c.telemetry;
      const hostUrl = new URL(c.baseUrl, location.href);
      const isLoopback = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(hostUrl.hostname.toLowerCase());
      const host = n?.tsnetUrl ? new URL(n.tsnetUrl).host : n ? `${n.hostname}` : hostUrl.host;
      out.push({
        id: c.nodeId,
        preferredOnStartup: c.key === PRIMARY_KEY,
        name: n?.name ?? c.name,
        kind: n?.mode ?? "local",
        linkKind: isLoopback ? "local" : undefined,
        host,
        status:
          c.state.phase === "open"
            ? "online"
            : c.state.phase === "connecting" || c.state.phase === "reconnecting"
              ? "connecting"
              : c.state.phase === "unauthorized"
                ? "error"
                : "offline",
        rttMs: c.rttMs,
        os: n?.os,
        arch: n?.arch,
        version: n?.version,
        activeAgents: t?.activeThreads ?? 0,
        pendingPermissions: t?.pendingPermissions ?? 0,
        cpuPercent: t?.cpuPercent,
        memoryPercent: t ? Math.round((t.memoryUsedBytes / Math.max(1, t.memoryTotalBytes)) * 100) : undefined,
        url: c.baseUrl,
        viaNodeId: c.nodeId,
      });
    }
    return out;
  }

  onNodes(handler: (nodes: TargetNode[]) => void): () => void {
    return this.events.on("__nodes", handler as never);
  }

  async addNode(req: AddNodeRequest): Promise<AddNodeResult> {
    if (isTauriRuntime()) {
      throw new Error("Browser URL-token WebSocket fallback is disabled in native Tauri runtime");
    }
    if (req.kind === "ssh") throw new Error("Use the SSH terminal action on the host");
    const url = req.url?.trim();
    if (!url) throw new Error("URL required");
    requirePreviewEndpoint(url);
    const key = "node-" + crypto.randomUUID();
    const ticket = this.startup;
    if (req.token) await savePreviewCredential(key, url, req.token);
    if (ticket !== this.startup) {
      await platform.secureStore.delete("token." + key);
      throw new Error("Connection closed");
    }
    const conn = this.addConnection(key, url, req.name || new URL(url, window.location.href).host);
    try {
      this.persist();
    } catch (err) {
      this.conns.delete(key);
      await platform.secureStore.delete("token." + key);
      throw err;
    }
    await conn.start();
    await new Promise<void>((resolve) => {
      const started = Date.now();
      const tick = () => {
        if (["open", "unauthorized", "closed"].includes(conn.state.phase) || Date.now() - started > 8000) resolve();
        else setTimeout(tick, 150);
      };
      tick();
    });
    this.changed();
    const node = this.listNodes().find((n) => n.id === conn.nodeId);
    if (!node || conn.state.phase === "closed" || this.conns.get(key) !== conn) throw new Error("Connection closed");
    return { node, logs: [`ws ${toWsUrl(url)} → ${conn.state.phase}`] };
  }

  async removeNode(nodeId: string): Promise<void> {
    const conn = [...this.conns.values()].find((c) => c.nodeId === nodeId || c.key === nodeId);
    if (conn && conn.key !== PRIMARY_KEY) {
      conn.stop();
      this.conns.delete(conn.key);
      await platform.secureStore.delete(`token.${conn.key}`);
      this.persist();
      this.changed();
      return;
    }
  }
}

/**
 * Capture `?token=` from the pairing URL in isolated local loopback dev/E2E mode ONLY,
 * persist it to secure storage, and scrub it immediately from browser history.
 */
export async function capturePairingToken(): Promise<boolean> {
  const url = new URL(window.location.href);
  const supplied = [...url.searchParams.entries()].filter(([key]) => key.toLowerCase() === "token");
  if (!supplied.length) return false;
  for (const [key] of supplied) url.searchParams.delete(key);
  window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  if (isTauriRuntime()) {
    return false;
  }
  if (url.protocol !== "http:" || !isLoopbackUrl(url.toString())) {
    throw new Error("URL pairing tokens are only accepted on local loopback in dev/E2E mode");
  }
  if (supplied.length !== 1) throw new Error("Ambiguous preview credentials");
  const token = supplied[0][1];
  if (!token) return false;
  const endpoint = (await platform.secureStore.get("live_primary_url")) || url.origin;
  await savePreviewCredential(PRIMARY_KEY, endpoint, token);
  return true;
}
