import { brandName } from "@/platform/workspaces";
import type { PushEventName, RpcMethodName, RpcParams, RpcResult } from "@prism-rover/protocol";
import { platform, type NativeRpcEventEnvelope } from "@/platform";
import {
  Emitter,
  RpcCallError,
  type AddNodeRequest,
  type AddNodeResult,
  type CallOptions,
  type ConnectionState,
  type LinkKind,
  type PushHandler,
  type RoverTransport,
  type TargetNode,
} from "./types";
import { WsRoverTransport, toWsUrl } from "./ws";

/**
 * LiveRoverTransport: unified live data-plane transport.
 *
 * - Inside the Tauri v2 four-platform native shell (Windows / macOS / Linux / Android),
 *   direct TLS/WSS connections with SHA-256 certificate pinning run in Rust (`transport.rs`),
 *   bypassing browser CA restrictions and working even when `prover-coord` is offline.
 * - During `vite dev` (without Tauri runtime), delegates transparently to `WsRoverTransport`.
 */
export class LiveRoverTransport implements RoverTransport {
  readonly kind = "live" as const;
  readonly label: string;
  private readonly fallbackWs: WsRoverTransport;
  private readonly ev = new Emitter();
  private readonly useNative: boolean;
  private nativeNodes = new Map<string, TargetNode>();
  private cursors = new Map<string, number>();
  private handshakes = new Map<string, NativeRpcEventEnvelope[]>();
  private handles = new Map<string, string>();
  private routes = new Map<string, AddNodeRequest>();
  private listening?: Promise<void>;
  private unlistenNative?: () => void;
  localId?: string;

  canSync(id: string) {
    const route = this.routes.get(id);
    return this.nativeNodes.get(id)?.status === "online" &&
      (id === this.localId || (route?.expectedHost === id && !!route.pinnedFingerprint));
  }

  private listen() {
    return (this.listening ??= this.registerListeners().catch((err) => {
      this.listening = undefined;
      throw err;
    }));
  }

  private deliver(event: NativeRpcEventEnvelope) {
    const nodeId = this.handles.get(event.nodeId);
    if (!nodeId) {
      const queue = this.handshakes.get(event.nodeId);
      if (queue && queue.length >= 4096) {
        this.handshakes.delete(event.nodeId);
        void platform.native.disconnectNode(event.nodeId);
      } else queue?.push(event);
      return;
    }
    if (event.eventId) {
      if (event.eventId <= (this.cursors.get(nodeId) ?? 0)) return;
      const cursor = this.cursors.get(nodeId);
      if (cursor !== undefined && event.eventId !== cursor + 1) {
        const route = this.routes.get(nodeId);
        this.handles.delete(event.nodeId);
        const node = this.nativeNodes.get(nodeId);
        if (node) node.status = "offline";
        this.emitNodes();
        void platform.native.disconnectNode(event.nodeId);
        if (route) void this.retry(nodeId, route);
        return;
      }
      this.cursors.set(nodeId, event.eventId);
    }
    this.ev.emit(event.method, event.params, { nodeId, eventId: event.eventId, timestamp: event.timestamp });
  }

  private async registerListeners() {
    const off = await platform.native.listenRpcEvents((event) => this.deliver(event));
    const offDisconnect = await platform.native
      .listenDisconnect?.((handle) => {
        this.handshakes.delete(handle);
        const id = this.handles.get(handle);
        if (!id) return;
        this.handles.delete(handle);
        const node = this.nativeNodes.get(id);
        if (node) node.status = "offline";
        this.emitNodes();
        if (!this.handles.size) this.setState({ phase: "closed" });
        void platform.native.disconnectNode(handle);
        const route = this.routes.get(id);
        if (route) void this.retry(id, route);
      })
      .catch((err) => {
        off();
        throw err;
      });
    this.unlistenNative = () => {
      off();
      offDisconnect?.();
    };
  }

  restore(route: AddNodeRequest) {
    const id = route.expectedHost;
    if (!id || !route.url || !route.pinnedFingerprint || this.routes.has(id)) return;
    this.routes.set(id, route);
    this.nativeNodes.set(id, {
      id,
      kind: route.kind,
      name: route.name || id,
      host: route.url,
      status: "offline",
      activeAgents: 0,
      pendingPermissions: 0,
    });
    this.emitNodes();
    void this.retry(id, route);
  }

  private async retry(id: string, route: AddNodeRequest) {
    for (let delay = 500; this.routes.get(id) === route; delay = Math.min(30000, delay * 2)) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      // A managed engine gets a fresh loopback port and token on every
      // launch. Rediscover both together, never replay a previous mutation.
      if (id === this.localId && route.kind === "local" && !platform.isMobileOS) {
        try {
          const daemon = await platform.native.localEngineStatus();
          if (this.routes.get(id) !== route) return;
          if (daemon.running && daemon.localUrl && inferLinkKind(daemon.localUrl)==="local") {
            await this.addNode({ ...route, url:daemon.localUrl,token:daemon.authToken,expectedHost:id },route);
            return;
          }
        } catch { /* The old engine may still hold the data directory. */ }
        continue;
      }
      for (const url of new Set([...(route.endpoints ?? []), route.url, ...(route.rtc ? ["rtc"] : [])])) {
        if (this.routes.get(id) !== route) return;
        try {
          await this.addNode({ ...route, url, expectedHost: id }, route);
          return;
        } catch {
          /* Only re-establish the link. Never replay pending mutations. */
        }
      }
    }
  }

  private handleFor(id: string) {
    return [...this.handles].find(([, nodeId]) => nodeId === id)?.[0];
  }
  private state: ConnectionState = { phase: "idle" };

  constructor() {
    this.useNative = platform.kind === "tauri";
    this.label = this.useNative ? "Native Direct / P2P" : "Live proverd";
    this.fallbackWs = new WsRoverTransport();
  }

  onResync(handler: () => void): () => void {
    return this.fallbackWs.onResync(handler);
  }

  async connect(opts?: { url?: string; token?: string }): Promise<void> {
    if (!this.useNative) {
      if (opts?.url) {
        await platform.secureStore.set("live_primary_url", opts.url);
        if (opts.token !== undefined) {
          if (opts.token) await platform.secureStore.set("live_primary_token", opts.token);
          else await platform.secureStore.delete("live_primary_token");
        }
      }
      return this.fallbackWs.connect(opts);
    }
    this.setState({ phase: "connecting", attempt: 1 });
    try {
      const url = opts?.url || (await platform.secureStore.get("live_primary_url"));
      if (!url) throw new Error("Host URL required");
      const token = opts?.url ? opts.token : ((await platform.secureStore.get("live_primary_token")) ?? undefined);
      await this.addNode({ url, token, kind: "local", name: "" });
    } catch (error) {
      if (!this.handles.size) this.setState({ phase: "closed", lastError: String(error) });
      else this.setState({ phase: "open" });
      throw error;
    }
  }

  disconnect(): void {
    if (!this.useNative) {
      this.fallbackWs.disconnect();
      return;
    }
    this.unlistenNative?.();
    this.unlistenNative = undefined;
    this.listening = undefined;
    for (const id of this.handles.keys()) {
      void platform.native.disconnectNode(id);
    }
    this.handles.clear();
    this.handshakes.clear();
    this.routes.clear();
    this.nativeNodes.clear();
    this.localId = undefined;
    this.setState({ phase: "closed" });
    this.ev.clear();
  }

  getState(): ConnectionState {
    return this.useNative ? this.state : this.fallbackWs.getState();
  }

  onState(handler: (state: ConnectionState) => void): () => void {
    if (!this.useNative) return this.fallbackWs.onState(handler);
    return this.ev.on("__state", handler as never);
  }

  async call<M extends RpcMethodName>(method: M, params: RpcParams<M>, opts?: CallOptions): Promise<RpcResult<M>> {
    if (!this.useNative) return this.fallbackWs.call(method, params, opts);
    const id = opts?.nodeId ?? (this.nativeNodes.size === 1 ? this.nativeNodes.keys().next().value : undefined);
    const nodeId = id && this.handleFor(id);
    if (!nodeId) throw new RpcCallError(-32004, "Select a connected host");
    try {
      return await platform.native.rpcCall<RpcResult<M>>(nodeId, method, params ?? {}, opts?.timeoutMs);
    } catch (err) {
      throw new RpcCallError(-32000, err instanceof Error ? err.message : String(err));
    }
  }

  async callAll<M extends RpcMethodName>(
    method: M,
    params: RpcParams<M>,
  ): Promise<Array<{ nodeId: string; result?: RpcResult<M>; error?: string }>> {
    if (!this.useNative) return this.fallbackWs.callAll(method, params);
    const ids = [...this.nativeNodes.keys()];
    return Promise.all(
      ids.map(async (nodeId) => {
        try {
          const result = await this.call(method, params, { nodeId });
          return { nodeId, result };
        } catch (err) {
          return { nodeId, error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
  }

  on<E extends PushEventName>(event: E, handler: PushHandler<E>): () => void {
    if (!this.useNative) return this.fallbackWs.on(event, handler);
    return this.ev.on(event, handler as never);
  }

  listNodes(): TargetNode[] {
    if (!this.useNative) return this.fallbackWs.listNodes();
    return [...this.nativeNodes.values()];
  }

  onNodes(handler: (nodes: TargetNode[]) => void): () => void {
    if (!this.useNative) return this.fallbackWs.onNodes(handler);
    return this.ev.on("__nodes", handler as never);
  }

  async addNode(req: AddNodeRequest, retry?: AddNodeRequest): Promise<AddNodeResult> {
    if (!this.useNative) return this.fallbackWs.addNode(req);
    if (req.kind === "ssh") {
      throw new Error("SSH requires an explicit desktop gateway");
    }
    const url = req.url?.trim();
    if (!url) throw new Error("Host URL required");
    await this.listen();
    const handle = crypto.randomUUID();
    const rtc = url === "rtc" ? req.rtc : undefined;
    const inferred = rtc ? "webrtc" : inferLinkKind(url);
    const start = performance.now();
    const managed = inferred === "local" && req.kind === "local" && !platform.isMobileOS;
    // Forwarded ports are direct peers. Only the managed engine gets local UI and permissions.
    const linkKind = inferred === "local" && !managed ? "lan_direct" : inferred;
    const plainLocal = managed && /^(?:http|ws):/i.test(url);
    const pinnedFingerprint = plainLocal ? undefined :
      req.pinnedFingerprint ?? (await platform.native.listPinnedHosts())[url];
    if (!plainLocal && !pinnedFingerprint) throw new Error("Confirm the host fingerprint before connecting");
    const queued: NativeRpcEventEnvelope[] = [];
    this.handshakes.set(handle, queued);
    try {
      await platform.native.connectNode({
        nodeId: handle,
        wsUrl: rtc ? "rtc" : toWsUrl(url),
        rtc,
        authToken: rtc ? undefined : req.token,
        pinnedFingerprint,
        linkKind,
      });
      const info = await platform.native.rpcCall<RpcResult<"node.info">>(handle, "node.info", {});
      if (!info.id) throw new Error("Host identity missing");
      if (req.expectedHost && req.expectedHost !== info.id) throw new Error("Unexpected host identity");
      if (retry && this.routes.get(info.id) !== retry) throw new Error("Connection removed");
      if (info.id === this.localId && !managed) throw new Error("Local host already connected");
      let recovery:{host:string;count:number;gap:boolean}|undefined;
      if (req.expectedHost || linkKind === "local") {
        let cursor = this.cursors.get(info.id) ?? 0;
        const previous=cursor;
        const hello = await platform.native.rpcCall<RpcResult<"sync.hello">>(handle, "sync.hello", {
          clientName: brandName,
          clientVersion: "0.2.0",
          lastEventId: cursor,
        });
        const replay = [...hello.missedEvents];
        if (hello.truncated) {
          cursor = replay.at(-1)?.eventId ?? cursor;
          while (cursor < hello.latestEventId && replay.length<5000) {
            const page = await platform.native.rpcCall<RpcResult<"sync.replay">>(handle, "sync.replay", {
              lastEventId: cursor,
              limit: 500,
            });
            const end = page.events.at(-1)?.eventId ?? cursor;
            if (end <= cursor) break;
            replay.push(...page.events);
            cursor = end;
            if (!page.hasMore) break;
          }
        }
        if (retry && this.routes.get(info.id) !== retry) throw new Error("Connection removed");
        if(previous>0||retry){
          const gap=previous>hello.latestEventId||(previous>0&&((replay.at(-1)?.eventId??previous)<hello.latestEventId||
            replay.some((ev,i)=>ev.eventId!==(replay[i-1]?.eventId??previous)+1)));
          recovery={host:info.id,count:replay.length,gap};
          // RefreshAll will load an authoritative snapshot on a gap.
          if(gap)replay.length=0;
        }
        for (const event of replay)
          if (event.eventId > (this.cursors.get(info.id) ?? 0)) {
            this.ev.emit(event.method, event.payload, {
              nodeId: info.id,
              eventId: event.eventId,
              timestamp: event.createdAt,
            });
          }
        this.cursors.set(info.id, Math.max(hello.latestEventId, replay.at(-1)?.eventId??0));
      }
      const prior = this.handleFor(info.id);
      const fp = pinnedFingerprint ?? info.dtlsFingerprint;
      if (fp && !rtc && !managed) await platform.native.pinHostFingerprint(url, fp);
      const node: TargetNode = {
        id: info.id,
        name: req.name || info.name || info.hostname,
        kind: req.kind === "local" && !managed ? "tailscale" : req.kind,
        linkKind,
        host: info.hostname || url,
        status: "online",
        rttMs: Math.round(performance.now() - start),
        os: info.os,
        arch: info.arch,
        version: info.version,
        activeAgents: 0,
        pendingPermissions: 0,
        url,
        dtlsFingerprint: fp,
        pinned: !!pinnedFingerprint,
      };
      if (!this.handshakes.has(handle) || (retry && this.routes.get(info.id) !== retry))
        throw new Error("Connection closed during synchronization");
      if (prior) {
        this.handles.delete(prior);
        void platform.native.disconnectNode(prior);
      }
      this.routes.set(info.id, { ...req, url, pinnedFingerprint: fp });
      this.handles.set(handle, info.id);
      this.nativeNodes.set(info.id, node);
      if (managed) this.localId = node.id;
      this.emitNodes();
      for (const event of queued) this.deliver(event);
      this.setState({ phase: "open", latencyMs: node.rttMs,recovery });
      if (managed) {
        void platform.native.stageEngineUpgrade?.(node.id).catch(() => {
          // A staging failure must never disconnect the active host.
          console.warn("Could not stage the desktop engine upgrade");
        });
      }
      return { node, logs: [node.name + " · " + linkKind] };
    } catch (error) {
      await platform.native.disconnectNode(handle);
      throw error;
    } finally {
      this.handshakes.delete(handle);
    }
  }

  async removeNode(nodeId: string): Promise<void> {
    if (!this.useNative) return this.fallbackWs.removeNode(nodeId);
    const handle = this.handleFor(nodeId);
    if (handle) {
      this.handles.delete(handle);
      await platform.native.disconnectNode(handle);
    }
    this.cursors.delete(nodeId);
    this.routes.delete(nodeId);
    if (nodeId === this.localId) this.localId = undefined;
    this.nativeNodes.delete(nodeId);
    this.emitNodes();
    if (!this.handles.size) this.setState({ phase: "closed" });
  }

  private setState(next: ConnectionState) {
    this.state = next;
    this.ev.emit("__state", next);
  }

  private emitNodes() {
    this.ev.emit("__nodes", this.listNodes());
  }
}

export function inferLinkKind(rawUrl: string): LinkKind {
  try {
    const u = new URL(rawUrl.startsWith("http") || rawUrl.startsWith("ws") ? rawUrl : `http://${rawUrl}`);
    const h = u.hostname.toLowerCase();
    if (h === "127.0.0.1" || h === "localhost" || h === "[::1]") return "local";
    if (h.endsWith(".ts.net") || /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(h)) return "tailscale_direct";
    if (h.startsWith("10.147.") || h.startsWith("172.25.")) return "zerotier_direct";
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return "lan_direct";
    if (h.includes(":")) return "p2p_ipv6";
    return "lan_direct";
  } catch {
    throw new Error("Invalid host URL");
  }
}
