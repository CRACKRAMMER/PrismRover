import {
  JsonRpcErrorCode,
  PROTOCOL_VERSION,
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
  type SshTargetConfig,
} from "@prism-rover/protocol";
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
  u.search = "";
  u.hash = "";
  return u.toString();
}

/** One WebSocket JSON-RPC 2.0 session to a single proverd, with lossless resume. */
class WsConnection {
  readonly key: string;
  readonly baseUrl: string;
  name: string;
  node?: NodeInfo;
  telemetry?: NodeTelemetry;
  sshTargets: SshTargetConfig[] = [];
  state: ConnectionState = { phase: "idle" };
  rttMs?: number;

  private ws?: WebSocket;
  private probe?: AbortController;
  private opened = false;
  private queued?: JsonRpcNotification[];
  private seq = 0;
  private pending = new Map<string | number, Pending>();
  private waiters: Array<() => void> = [];
  private attempt = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private stopped = false;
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
    this.onChange();
  }

  async start(): Promise<void> {
    if (this.state.phase === "open" || this.state.phase === "connecting") return;
    clearTimeout(this.reconnectTimer);
    this.stopped = false;
    await this.open();
  }

  stop(): void {
    this.probe?.abort();
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.heartbeat);
    this.ws?.close(1000, "client closing");
    this.ws = undefined;
    this.rejectAll(new Error("connection closed"));
    this.setState({ phase: "closed" });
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
    this.probe?.abort();
    this.probe=undefined;
    this.attempt += 1;
    const opening = { phase: "connecting", attempt: this.attempt } as const;
    this.setState(opening);
    this.opened = false;
    let ws: WebSocket;
    let authToken: string | null = null;
    try {
      authToken = await platform.secureStore.get(`token.${this.key}`);
      if (this.stopped || this.state !== opening) return;
      const url = new URL(toWsUrl(this.baseUrl));
      if (authToken) url.searchParams.set("token", authToken);
      ws = new WebSocket(url.toString());
    } catch (err) {
      if (this.state === opening) this.scheduleReconnect(String(err));
      return;
    }
    this.ws = ws;

    const deadline = setTimeout(() => {
      if (this.ws === ws && !this.opened) ws.close(4000, "connection timed out");
    }, 12000);
    ws.onopen = () => {
      clearTimeout(deadline);
      if (this.ws !== ws) return;
      this.opened = true;
      if (this.ws === ws) void this.handshake(ws);
    };
    ws.onmessage = (ev) => { if (this.ws === ws) this.handleRaw(ev.data); };
    ws.onerror = () => {
      /* onclose follows with details */
    };
    ws.onclose = (ev) => {
      clearTimeout(deadline);
      if (this.ws !== ws) return;
      const wasOpened = this.opened;
      this.opened = false;
      clearInterval(this.heartbeat);
      this.ws = undefined;
      this.rejectAll(new Error(`socket closed (${ev.code})`));
      if (ev.code === 4001 || ev.code === 1008 || /unauthori[sz]ed|token/i.test(ev.reason)) {
        this.setState({ phase: "unauthorized", message: ev.reason || "配对令牌无效或已过期 / invalid pairing token" });
        return;
      }
      if (!wasOpened && !this.stopped && ev.code === 1006) {
        void this.probeAuthThenReconnect(authToken, ev.reason || `code ${ev.code}`);
        return;
      }
      if (!this.stopped) this.scheduleReconnect(ev.reason || `code ${ev.code}`);
    };
  }

  private async probeAuthThenReconnect(token: string | null, lastError: string): Promise<void> {
    const probe = this.probe = new AbortController();
    const timer = setTimeout(() => probe.abort(), 4000);
    try {
      const checkUrl = new URL(this.baseUrl, window.location.href);
      checkUrl.protocol = checkUrl.protocol === "wss:" ? "https:" : checkUrl.protocol === "ws:" ? "http:" : checkUrl.protocol;
      checkUrl.pathname = checkUrl.pathname.replace(/\/ws$/, "").replace(/\/$/, "") + "/api/auth/check";
      checkUrl.search = "";
      if (token) checkUrl.searchParams.set("token", token);
      const res = await fetch(checkUrl.toString(), { method: "GET", signal: probe.signal, cache: "no-store", redirect: "error" });
      if (this.stopped || this.ws || this.probe !== probe) return;
      if (res.status === 401 || res.status === 403) {
        this.setState({ phase: "unauthorized", message: "Unauthorized: invalid or expired pairing token" });
        return;
      }
    } catch {
      // Daemon unreachable or restarting — fall back to standard reconnect loop.
    } finally { clearTimeout(timer); }
    if (this.probe === probe && !this.stopped && !this.ws) this.scheduleReconnect(lastError);
  }

  private async handshake(ws: WebSocket) {
    this.queued = [];
    try {
      const started = performance.now();
      const hello = await this.rawCall("sync.hello", {
        clientName: CLIENT_NAME,
        clientVersion: CLIENT_VERSION,
        lastEventId: this.lastEventId || undefined,
      });
      if (this.ws !== ws) return;
      // A replacement host or a restored database can have a smaller log.
      // Do not drop new events until they catch up to an old high-water mark.
      if (hello.latestEventId < this.lastEventId) this.saveCursor(hello.latestEventId);
      this.rttMs = Math.round(performance.now() - started);
      this.node = hello.node;
      if (hello.node.protocolVersion !== PROTOCOL_VERSION) {
        console.warn(`[ws] protocol mismatch: daemon ${hello.node.protocolVersion} vs client ${PROTOCOL_VERSION}`);
      }
      // Replay everything we missed while disconnected, in eventId order.
      for (const ev of hello.missedEvents) {
        this.dispatch({ jsonrpc: "2.0", method: ev.method, params: ev.payload as never, eventId: ev.eventId, timestamp: ev.createdAt });
      }
      while (hello.truncated && this.lastEventId < hello.latestEventId) {
        const before = this.lastEventId;
        const page = await this.rawCall("sync.replay", {lastEventId:before, limit:500});
        if (this.ws !== ws) return;
        for (const ev of page.events) {
          this.dispatch({jsonrpc:"2.0",method:ev.method,params:ev.payload as never,eventId:ev.eventId,timestamp:ev.createdAt});
        }
        if (!page.hasMore || this.lastEventId===before) break;
      }
      this.lastEventId = Math.max(hello.latestEventId,this.lastEventId);
      for (const msg of this.queued) this.dispatch(msg);
      this.queued = undefined;
      this.attempt = 0;
      this.setState({ phase: "open", latencyMs: this.rttMs });
      for (const w of this.waiters.splice(0)) w();
      if (hello.truncated) this.events.emit("__resync", this.nodeId);
      void this.refreshMeta();
      clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => void this.refreshMeta(), HEARTBEAT_MS);
    } catch (err) {
      if (this.ws !== ws) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof RpcCallError && err.code === JsonRpcErrorCode.Unauthorized) {
        this.setState({ phase: "unauthorized", message: msg });
        this.ws?.close(4001, "unauthorized");
        return;
      }
      this.ws?.close(4000, msg);
    }
  }

  /** Telemetry + RTT heartbeat (also keeps NAT / Tailscale paths warm). */
  async refreshMeta() {
    if (this.state.phase !== "open") return;
    try {
      const t0 = performance.now();
      const ws = this.ws;
      const telemetry = await this.rawCall("node.telemetry", undefined);
      if (this.ws !== ws) return;
      this.telemetry = telemetry;
      this.rttMs = Math.round(performance.now() - t0);
      if (this.node?.capabilities.ssh) {
        const res = await this.rawCall("ssh.listTargets", { includeConfig: true });
        if (this.ws !== ws) return;
        this.sshTargets = res.targets;
      }
      this.state = { phase: "open", latencyMs: this.rttMs };
      this.onChange(true);
    } catch (err) {
      console.warn(`[ws] heartbeat failed for ${this.key}`, err);
    }
  }

  private scheduleReconnect(lastError?: string) {
    if (this.stopped) return;
    const base = Math.min(MAX_BACKOFF_MS, 500 * 2 ** Math.min(this.attempt, 6));
    const retryInMs = Math.round(base * (0.8 + Math.random() * 0.4));
    this.setState({ phase: "reconnecting", attempt: this.attempt, retryInMs, lastError });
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

  private handleRaw(data: unknown) {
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
      if (isJsonRpcResponse(msg)) {
        if (msg.id === null) continue;
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if ("error" in msg) p.reject(new RpcCallError(msg.error.code, msg.error.message, msg.error.data));
        else p.resolve(msg.result);
      } else if (isJsonRpcNotification(msg)) {
        if (this.queued && this.queued.length >= 4096) {this.ws?.close(4000,"resync"); return;}
        if (this.queued) this.queued.push(msg);
        else this.dispatch(msg);
      }
    }
  }

  private dispatch(msg: JsonRpcNotification) {
    if (msg.eventId && msg.eventId <= this.lastEventId) return;
    if (msg.eventId && this.lastEventId && msg.eventId > this.lastEventId + 1 && !this.queued) {
      this.ws?.close(4000,"resync");
      return;
    }
    if (msg.eventId) this.lastEventId = msg.eventId;
    if (msg.method === "node.telemetry") {
      this.telemetry = (msg.params as { telemetry: NodeTelemetry }).telemetry;
      this.onChange(true);
    }
    this.events.emit(msg.method, msg.params, { nodeId: this.nodeId, eventId: msg.eventId, timestamp: msg.timestamp }, this.key);
  }

  private waitOpen(timeoutMs: number): Promise<void> {
    if (this.state.phase === "open") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== done);
        reject(new Error(`proverd ${this.name} 未连接 / not connected`));
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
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
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcCallError(JsonRpcErrorCode.InternalError, `${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, sentAt: performance.now() });
      ws.send(JSON.stringify(req));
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
 * proverd daemons (local + Tailscale peers). SSH hosts are reached through the
 * daemon that owns them (`ssh.*` RPCs) and appear as virtual nodes.
 */
export class WsRoverTransport implements RoverTransport {
  readonly kind = "live" as const;
  readonly label = "Live proverd";
  private readonly events = new Emitter();
  private readonly conns = new Map<string, WsConnection>();
  private readonly routes = new Map<string, string>();
  private readonly onOnline = () => this.conns.forEach((c) => c.nudge());
  private readonly onVisible = () => {
    if (document.visibilityState === "visible") this.conns.forEach((c) => c.nudge());
  };

  constructor(primaryUrl: string = window.location.origin) {
    this.addConnection(PRIMARY_KEY, primaryUrl, "proverd");
    for (const n of this.loadPersisted()) this.addConnection(n.key, n.url, n.name);
    // Learn routing from server pushes, too.
    this.events.on("thread.event", ((p: { event: { threadId: string } }, _m: unknown, key: string) => {
      this.routes.set(p.event.threadId, key);
    }) as never);
    this.events.on("permission.requested", ((p: { permission: { id: string; threadId: string } }, _m: unknown, key: string) => {
      this.routes.set(p.permission.id, key);
      this.routes.set(p.permission.threadId, key);
    }) as never);
  }

  private loadPersisted(): PersistedNode[] {
    try {
      return JSON.parse(localStorage.getItem(NODES_KEY) ?? "[]") as PersistedNode[];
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
    const savedUrl = opts?.url || (await platform.secureStore.get("live_primary_url")) || undefined;
    if (savedUrl) {
      const existing = this.conns.get(PRIMARY_KEY);
      if (!existing || existing.baseUrl !== savedUrl) {
        existing?.stop();
        this.addConnection(PRIMARY_KEY, savedUrl, "proverd");
      }
    }
    if (opts?.token !== undefined) {
      if (opts.token) await platform.secureStore.set(`token.${PRIMARY_KEY}`, opts.token);
      else await platform.secureStore.delete(`token.${PRIMARY_KEY}`);
    }
    window.addEventListener("online", this.onOnline);
    document.addEventListener("visibilitychange", this.onVisible);
    await Promise.all([...this.conns.values()].map((c) => c.start()));
  }

  disconnect(): void {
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
      return { phase: "open", latencyMs: (primary?.state.phase === "open" ? primary : open[0]).rttMs };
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
    // SSH virtual nodes route via their owning daemon.
    for (const c of this.conns.values()) if (c.sshTargets.some((t) => t.id === nodeId)) return c;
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
          if (key && this.conns.has(key)) return this.conns.get(key)!;
        }
      }
    }
    const primary = this.conns.get(PRIMARY_KEY)!;
    if (primary.state.phase === "open") return primary;
    return [...this.conns.values()].find((c) => c.state.phase === "open") ?? primary;
  }

  private learn(method: RpcMethodName, result: unknown, key: string) {
    const r = result as Record<string, unknown>;
    const mark = (items: unknown, extra?: (it: Record<string, unknown>) => void) => {
      if (!Array.isArray(items)) return;
      for (const it of items as Array<Record<string, unknown>>) {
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
      for (const s of c.sshTargets) {
        out.push({
          id: s.id,
          name: s.name,
          kind: "ssh",
          host: `${s.user}@${s.hostname}${s.port && s.port !== 22 ? ":" + s.port : ""}`,
          status: s.status,
          rttMs: s.rttMs,
          os: s.remoteOs,
          arch: s.remoteArch,
          version: s.remoteVersion,
          activeAgents: 0,
          pendingPermissions: 0,
          sshTargetId: s.id,
          viaNodeId: c.nodeId,
        });
      }
    }
    return out;
  }

  onNodes(handler: (nodes: TargetNode[]) => void): () => void {
    return this.events.on("__nodes", handler as never);
  }

  async addNode(req: AddNodeRequest): Promise<AddNodeResult> {
    if (req.kind === "ssh") {
      const primary = this.pick(undefined);
      const logs: string[] = [];
      const { target } = await primary.call("ssh.upsertTarget", {
        name: req.name,
        host: req.host ?? req.name,
        hostname: req.hostname ?? req.host ?? req.name,
        user: req.user ?? "root",
        port: req.port ?? 22,
        identityFile: req.identityFile || undefined,
        proxyJump: req.proxyJump || undefined,
        controlMaster: true,
        autoBootstrap: req.autoBootstrap ?? true,
      });
      logs.push(`ssh.upsertTarget → ${target.id}`);
      const conn = await primary.call("ssh.connect", { targetId: target.id, autoBootstrap: req.autoBootstrap }, 60_000);
      logs.push(`ssh.connect → ${conn.connected ? "connected" : "failed"} · ${conn.rttMs}ms`);
      if (req.autoBootstrap) {
        const boot = await primary.call("ssh.bootstrap", { targetId: target.id }, 120_000);
        logs.push(...boot.logs, `proverd ${boot.version} @ ${boot.remoteOs}/${boot.remoteArch} → ${boot.remoteBinPath}`);
      }
      await primary.refreshMeta();
      const node = this.listNodes().find((n) => n.id === target.id);
      if (!node) throw new Error("SSH target registered but not reported by daemon");
      return { node, logs };
    }
    const url = req.url?.trim();
    if (!url) throw new Error("URL required");
    const key = `node-${Date.now().toString(36)}`;
    if (req.token) await platform.secureStore.set(`token.${key}`, req.token);
    const conn = this.addConnection(key, url, req.name || new URL(url).host);
    this.persist();
    await conn.start();
    await new Promise<void>((resolve) => {
      const started = Date.now();
      const tick = () => {
        if (conn.state.phase === "open" || conn.state.phase === "unauthorized" || Date.now() - started > 8000) resolve();
        else setTimeout(tick, 150);
      };
      tick();
    });
    this.changed();
    const node = this.listNodes().find((n) => n.id === conn.nodeId)!;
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
    const owner = this.findConn(nodeId);
    if (owner && owner.sshTargets.some((t) => t.id === nodeId)) {
      await owner.call("ssh.deleteTarget", { id: nodeId });
      await owner.refreshMeta();
    }
  }
}

/** Capture `?token=` from the pairing URL (QR from `prover up`), persist it, and scrub it from history. */
export async function capturePairingToken(): Promise<boolean> {
  const url = new URL(window.location.href);
  const token = url.searchParams.get("token");
  if (!token) return false;
  url.searchParams.delete("token");
  window.history.replaceState(null, "", url.pathname + (url.search ? url.search : "") + url.hash);
  await platform.secureStore.set(`token.${PRIMARY_KEY}`, token);
  return true;
}
