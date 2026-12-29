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
import {
  WsRoverTransport,
  hasUrlCredentialsOrToken,
  isTauriRuntime,
  scrubError,
  scrubSecrets,
  toWsUrl,
} from "./ws";

import { fingerprint, trustedHost, hostKey } from "./hostTrust.logic";
import { accessEpoch, finishRecovery, prepareReplay, SyncRejected, validPush, verifyIdentity } from "./syncRecovery.logic";

interface ActiveHandleMeta {
  nodeId: string;
  epoch: number;
}

interface PendingHandshake {
  queued: NativeRpcEventEnvelope[];
  nodeId?: string;
  ticket: number;
}

/**
 * LiveRoverTransport: unified live data-plane transport.
 *
 * - Inside the Tauri v2 four-platform native shell (Windows / macOS / Linux / Android),
 *   direct TLS/WSS connections with SHA-256 certificate pinning run strictly in Rust
 *   (`transport.rs`), never falling back to browser URL-token WebSocket mode.
 * - During isolated loopback browser dev / Playwright E2E (non-Tauri loopback ONLY),
 *   delegates to `WsRoverTransport`.
 */
export class LiveRoverTransport implements RoverTransport {
  readonly kind = "live" as const;
  readonly label: string;
  private readonly fallbackWs?: WsRoverTransport;
  private readonly ev = new Emitter();
  private readonly useNative: boolean;
  private nativeNodes = new Map<string, TargetNode>();
  private cursors = new Map<string, number>();
  private authEpochs = new Map<string, number>();
  private connectionEpochs = new Map<string, number>();
  // Candidate order is independent of the currently active connection.
  // A failed dial or pin write must not invalidate a good connection.
  private candidates = new Map<string, number>();
  private sequence = 0;
  private lifetime = 0;
  private handshakes = new Map<string, PendingHandshake>();
  private handleMeta = new Map<string, ActiveHandleMeta>();
  private routes = new Map<string, AddNodeRequest>();
  private listening?: Promise<void>;
  private unlistenNative?: () => void;
  localId?: string;

  private wsFallback(): WsRoverTransport {
    if (!this.fallbackWs) {
      throw new Error("Browser URL-token WebSocket fallback is disabled in native Tauri runtime");
    }
    return this.fallbackWs;
  }

  canSync(id: string) {
    const route = this.routes.get(id);
    return (
      this.nativeNodes.get(id)?.status === "online" &&
      (id === this.localId || (route?.expectedHost === id && !!route.pinnedFingerprint))
    );
  }

  private listen() {
    const lifetime = this.lifetime;
    return (this.listening ??= this.registerListeners(lifetime).catch((err) => {
      if (lifetime === this.lifetime) this.listening = undefined;
      throw err;
    }));
  }

  private deliver(event: NativeRpcEventEnvelope) {
    // Older native shells send null for ephemeral events. They must reach
    // the subscriber without acknowledging a durable position in the log.
    if (event?.eventId === null) event = { ...event, eventId: undefined };
    if (!event || !validPush(event.method, event.eventId)) return;
    const meta = this.handleMeta.get(event.nodeId);
    if (!meta) {
      const hs = this.handshakes.get(event.nodeId);
      if (!hs) return;
      if (hs.nodeId && hs.ticket < (this.candidates.get(hs.nodeId) ?? 0)) {
        this.handshakes.delete(event.nodeId);
        return;
      }
      if (hs.queued.length >= 4096) {
        this.handshakes.delete(event.nodeId);
        void platform.native.disconnectNode(event.nodeId);
      } else {
        hs.queued.push(event);
      }
      return;
    }
    const { nodeId, epoch } = meta;
    if (this.connectionEpochs.get(nodeId) !== epoch) {
      // Drop stale event belonging to an older connectionEpoch.
      this.handleMeta.delete(event.nodeId);
      return;
    }
    const currentCursor = this.cursors.get(nodeId) ?? 0;
    if (event.eventId && event.eventId <= currentCursor) return;
    if (event.method === "device.accessChanged") {
      const nextEpoch = accessEpoch(event.params);
      const prevEpoch = this.authEpochs.get(nodeId);
      if (nextEpoch !== undefined && prevEpoch !== undefined && nextEpoch < prevEpoch) return;
      if (nextEpoch !== undefined && nextEpoch !== prevEpoch) {
        this.authEpochs.set(nodeId, nextEpoch);
        this.ev.emit("__resync", nodeId);
      } else if (nextEpoch === undefined) {
        this.ev.emit("__resync", nodeId);
      }
    }
    if (event.eventId !== undefined && event.eventId > 0) {
      // Deliver visible event BEFORE advancing persisted cursor.
      // Non-contiguous eventIds (> currentCursor) are valid when the server filters
      // unauthorized/private events; genuine server lag closes the connection cleanly.
      this.ev.emit(event.method, event.params, {
        nodeId,
        eventId: event.eventId,
        timestamp: event.timestamp,
      });
      if (this.connectionEpochs.get(nodeId) === epoch) {
        this.cursors.set(nodeId, event.eventId);
      }
      return;
    }
    this.ev.emit(event.method, event.params, {
      nodeId,
      eventId: event.eventId,
      timestamp: event.timestamp,
    });
  }

  private async registerListeners(lifetime: number) {
    const off = await platform.native.listenRpcEvents((event) => this.deliver(event));
    const offDisconnect = await platform.native
      .listenDisconnect?.((handle) => {
        this.handshakes.delete(handle);
        const meta = this.handleMeta.get(handle);
        if (!meta) return;
        this.handleMeta.delete(handle);
        const { nodeId: id, epoch } = meta;
        if (this.connectionEpochs.get(id) !== epoch) {
          void platform.native.disconnectNode(handle);
          return;
        }
        this.connectionEpochs.set(id, epoch + 1);
        const node = this.nativeNodes.get(id);
        if (node) node.status = "offline";
        this.emitNodes();
        if (!this.handleMeta.size) this.setState({ phase: "closed" });
        void platform.native.disconnectNode(handle);
        const route = this.routes.get(id);
        if (route) void this.retry(id, route);
      })
      .catch((err) => {
        off();
        throw err;
      });
    if (lifetime !== this.lifetime) {
      off();
      offDisconnect?.();
      throw new Error("Connection closed during initialization");
    }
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
      if (this.routes.get(id) !== route) return;
      if ([...this.handshakes.values()].some(h => h.nodeId === id)) continue;
      // A managed engine gets a fresh loopback port and token on every
      // launch. Rediscover both together, never replay a previous mutation.
      if (id === this.localId && route.kind === "local" && !platform.isMobileOS) {
        try {
          const daemon = await platform.native.localEngineStatus();
          if (this.routes.get(id) !== route) return;
          if (daemon.running && daemon.localUrl && inferLinkKind(daemon.localUrl) === "local") {
            await this.addNode(
              { ...route, url: daemon.localUrl, token: daemon.authToken, expectedHost: id },
              route,
            );
            return;
          }
        } catch (err) {
          if (err instanceof SyncRejected) return;
          /* The old engine may still hold the data directory. */
        }
        continue;
      }
      for (const url of new Set([...(route.endpoints ?? []), route.url, ...(route.rtc ? ["rtc"] : [])])) {
        if (this.routes.get(id) !== route) return;
        try {
          await this.addNode({ ...route, url, expectedHost: id }, route);
          return;
        } catch (err) {
          if (err instanceof SyncRejected || (route.sshGateway && String(err).includes("SSH session ended"))) return;
          /* Only re-establish the link. Never replay pending mutations. */
        }
      }
    }
  }

  private activeHandleFor(id: string): { handle: string; epoch: number } | undefined {
    const currentEpoch = this.connectionEpochs.get(id);
    for (const [handle, meta] of this.handleMeta) {
      if (meta.nodeId === id && (currentEpoch === undefined || meta.epoch === currentEpoch)) {
        return { handle, epoch: meta.epoch };
      }
    }
    return undefined;
  }

  private state: ConnectionState = { phase: "idle" };

  constructor() {
    this.useNative = isTauriRuntime();
    this.label = this.useNative ? "Native Direct / P2P" : "Live proverd";
    if (!this.useNative) {
      this.fallbackWs = new WsRoverTransport();
    }
  }

  onResync(handler: (nodeId: string) => void): () => void {
    if (!this.useNative) return this.wsFallback().onResync(handler);
    return this.ev.on("__resync", handler as never);
  }

  async connect(opts?: { url?: string; token?: string }): Promise<void> {
    if (!this.useNative) return this.wsFallback().connect(opts);
    const lifetime = this.lifetime;
    this.setState({ phase: "connecting", attempt: 1 });
    let token: string | undefined;
    try {
      const url = opts?.url || (await platform.secureStore.get("live_primary_url"));
      if (!url) throw new Error("Host URL required");
      if (hasUrlCredentialsOrToken(url)) {
        throw new Error("Auth tokens in URL query parameters are forbidden in native runtime");
      }
      token = opts?.url ? opts.token : ((await platform.secureStore.get("live_primary_token")) ?? undefined);
      if (this.lifetime !== lifetime) throw new Error("Connection closed");
      await this.addNode({ url, token, kind: "local", name: "" });
    } catch (error) {
      const safeErr = scrubError(error, [opts?.token, token]);
      if (this.lifetime !== lifetime) throw safeErr;
      if (!this.handleMeta.size) this.setState({ phase: "closed", lastError: safeErr.message });
      else this.setState({ phase: "open" });
      throw safeErr;
    }
  }

  disconnect(): void {
    if (!this.useNative) {
      this.wsFallback().disconnect();
      return;
    }
    this.lifetime++;
    this.candidates.clear();
    this.unlistenNative?.();
    this.unlistenNative = undefined;
    this.listening = undefined;
    for (const id of this.connectionEpochs.keys()) {
      this.connectionEpochs.set(id, (this.connectionEpochs.get(id) ?? 0) + 1);
    }
    for (const handle of new Set([...this.handleMeta.keys(), ...this.handshakes.keys()])) {
      void platform.native.disconnectNode(handle);
    }
    this.handleMeta.clear();
    this.handshakes.clear();
    for (const route of this.routes.values()) this.releaseSsh(route);
    this.routes.clear();
    this.nativeNodes.clear();
    this.cursors.clear();
    this.authEpochs.clear();
    this.localId = undefined;
    this.setState({ phase: "closed" });
    this.ev.clear();
  }

  getState(): ConnectionState {
    return this.useNative ? this.state : this.wsFallback().getState();
  }

  onState(handler: (state: ConnectionState) => void): () => void {
    if (!this.useNative) return this.wsFallback().onState(handler);
    return this.ev.on("__state", handler as never);
  }

  async call<M extends RpcMethodName>(method: M, params: RpcParams<M>, opts?: CallOptions): Promise<RpcResult<M>> {
    if (!this.useNative) return this.wsFallback().call(method, params, opts);
    const id = opts?.nodeId ?? (this.nativeNodes.size === 1 ? this.nativeNodes.keys().next().value : undefined);
    const active = id ? this.activeHandleFor(id) : undefined;
    if (!id || !active) throw new RpcCallError(-32004, "Select a connected host");
    try {
      const res = await platform.native.rpcCall<RpcResult<M>>(active.handle, method, params ?? {}, opts?.timeoutMs);
      if (
        this.connectionEpochs.get(id) !== active.epoch ||
        this.handleMeta.get(active.handle)?.epoch !== active.epoch
      ) {
        throw new RpcCallError(-32009, "Connection epoch changed");
      }
      return res;
    } catch (err) {
      if (err instanceof RpcCallError) throw err;
      throw new RpcCallError(-32000, scrubSecrets(err instanceof Error ? err.message : String(err)));
    }
  }

  async callAll<M extends RpcMethodName>(
    method: M,
    params: RpcParams<M>,
  ): Promise<Array<{ nodeId: string; result?: RpcResult<M>; error?: string }>> {
    if (!this.useNative) return this.wsFallback().callAll(method, params);
    const ids = [...this.nativeNodes.keys()];
    return Promise.all(
      ids.map(async (nodeId) => {
        try {
          const result = await this.call(method, params, { nodeId });
          return { nodeId, result };
        } catch (err) {
          return {
            nodeId,
            error: scrubSecrets(err instanceof Error ? err.message : String(err)),
          };
        }
      }),
    );
  }

  on<E extends PushEventName>(event: E, handler: PushHandler<E>): () => void {
    if (!this.useNative) return this.wsFallback().on(event, handler);
    return this.ev.on(event, handler as never);
  }

  listNodes(): TargetNode[] {
    if (!this.useNative) return this.wsFallback().listNodes();
    return [...this.nativeNodes.values()];
  }

  onNodes(handler: (nodes: TargetNode[]) => void): () => void {
    if (!this.useNative) return this.wsFallback().onNodes(handler);
    return this.ev.on("__nodes", handler as never);
  }

  private releaseSsh(route?: AddNodeRequest) {
    if (route?.sshGateway) void platform.native.closeSshGateway(route.sshGateway).catch(()=>{});
  }

  async addNode(req: AddNodeRequest, retry?: AddNodeRequest): Promise<AddNodeResult> {
    if (!this.useNative) return this.wsFallback().addNode(req);
    if (req.kind === "ssh") {
      throw new Error("SSH requires an explicit desktop gateway");
    }
    const url = req.url?.trim();
    if (!url) throw new Error("Host URL required");
    if (url !== "rtc" && hasUrlCredentialsOrToken(url)) {
      throw new Error("Auth tokens in URL query parameters are forbidden in native runtime");
    }
    const lifetime = this.lifetime;
    const ticket = ++this.sequence;
    const stillValid = (nodeId?:string) => lifetime === this.lifetime &&
      (!nodeId || (ticket >= (this.candidates.get(nodeId) ?? 0) && (!retry || this.routes.get(nodeId) === retry)));
    await this.listen();
    const handle = crypto.randomUUID();
    const rtc = url === "rtc" ? req.rtc : undefined;
    const sshGateway = req.sshGateway;
    if ((url === "ssh") !== !!sshGateway || (sshGateway && (!req.expectedHost || req.token || req.previousFingerprint || req.rtc))) {
      throw new Error("Missing or inconsistent SSH gateway");
    }
    const inferred = sshGateway ? "ssh_gateway" : rtc ? "webrtc" : inferLinkKind(url);
    const start = performance.now();
    const managed = inferred === "local" && req.kind === "local" && !platform.isMobileOS;
    // Forwarded ports are direct peers. Only the managed engine gets local UI and permissions.
    const linkKind = inferred === "local" && !managed ? "lan_direct" : inferred;
    const plainLocal = managed && /^(?:http|ws):/i.test(url);
    const endpoint = plainLocal ? toWsUrl(url) : hostKey(url);
    if (url === "rtc" && (!rtc || !req.expectedHost)) throw new Error("Missing pinned RTC host");
    const pins = plainLocal ? undefined : await platform.native.listPinnedHosts();
    const previousFingerprint = !retry ? req.previousFingerprint : undefined;
    const pinnedFingerprint = pins ? trustedHost(pins, endpoint, req.expectedHost, req.pinnedFingerprint, previousFingerprint) : undefined;
    if (!stillValid(req.expectedHost)) throw new Error("Connection closed or superseded");
    const handshake: PendingHandshake = { queued: [], ticket, nodeId:req.expectedHost };
    this.handshakes.set(handle, handshake);
    try {
      await platform.native.connectNode({
        nodeId: handle,
        wsUrl: endpoint,
        expectedHost: req.expectedHost,
        previousFingerprint,
        rtc,
        sshGateway,
        authToken: rtc || sshGateway ? undefined : req.token,
        pinnedFingerprint,
        linkKind,
      });
      if (!stillValid(req.expectedHost) || !this.handshakes.has(handle)) throw new Error("Connection closed or removed");
      const info = await platform.native.rpcCall<RpcResult<"node.info">>(handle, "node.info", {});
      if (!stillValid(req.expectedHost) || !this.handshakes.has(handle)) throw new Error("Connection closed or removed");
      verifyIdentity(info, req.expectedHost);
      if (pins && pinnedFingerprint) {
        trustedHost(pins,endpoint,info.id,pinnedFingerprint,previousFingerprint);
        if (info.dtlsFingerprint !== undefined && fingerprint(info.dtlsFingerprint) !== pinnedFingerprint) {
          throw new SyncRejected("fingerprint");
        }
      }
      if (retry && this.routes.get(info.id) !== retry) throw new Error("Connection removed");
      if (info.id === this.localId && !managed) throw new Error("Local host already connected");

      if (!stillValid(info.id) || !this.handshakes.has(handle)) throw new Error("Connection removed or superseded");
      this.candidates.set(info.id, ticket);
      handshake.nodeId = info.id;
      // The same negotiation is required on manual first-use, direct, managed,
      // SSH and RTC routes. A transport pin alone is not a sync identity.
      const checkCandidate = () => {
        if (!stillValid(info.id) || !this.handshakes.has(handle)) {
          throw new Error("Connection closed during synchronization");
        }
      };
      const previous = this.cursors.get(info.id) ?? 0;
      const previousAuthEpoch = this.authEpochs.get(info.id);
      const hello = await platform.native.rpcCall<RpcResult<"sync.hello">>(handle, "sync.hello", {
        clientName: brandName,
        clientVersion: "0.2.0",
        lastEventId: previous,
      });
      checkCandidate();
      verifyIdentity(hello?.node, info.id);
      if (pinnedFingerprint && hello.node.dtlsFingerprint !== undefined &&
          fingerprint(hello.node.dtlsFingerprint) !== pinnedFingerprint)
        throw new SyncRejected("fingerprint");
      const replay = await prepareReplay(hello, previous, previousAuthEpoch, async (lastEventId, limit) => {
        checkCandidate();
        const page = await platform.native.rpcCall<RpcResult<"sync.replay">>(
          handle, "sync.replay", {lastEventId, limit},
        );
        checkCandidate();
        return page;
      });
      checkCandidate();

      const fp = pinnedFingerprint ?? info.dtlsFingerprint;
      if (fp && !managed) await platform.native.pinHostFingerprint(endpoint, fp, info.id, previousFingerprint);
      const node: TargetNode = {
        id: info.id,
        preferredOnStartup: managed,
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
      if (
        !this.handshakes.has(handle) ||
        !stillValid(info.id) ||
        (retry && this.routes.get(info.id) !== retry)
      ) {
        throw new Error("Connection closed during synchronization");
      }
      const prior=this.activeHandleFor(info.id)?.handle;
      const epoch=(this.connectionEpochs.get(info.id)??0)+1;
      this.connectionEpochs.set(info.id,epoch);
      if (prior && prior !== handle) {
        this.handleMeta.delete(prior);
        void platform.native.disconnectNode(prior);
      }
      const priorRoute = this.routes.get(info.id);
      if (priorRoute?.sshGateway !== sshGateway) this.releaseSsh(priorRoute);
      const route = { ...req, url, pinnedFingerprint: fp };
      delete route.previousFingerprint;
      this.routes.set(info.id, route);
      this.handleMeta.set(handle, { nodeId: info.id, epoch });
      this.nativeNodes.set(info.id, node);
      if (managed) this.localId = node.id;
      this.handshakes.delete(handle);
      // Keep the candidate private up to the pin write. The previous active
      // handle can advance or change role while that write is in flight.
      const commit = finishRecovery(replay, handshake.queued, previousAuthEpoch, this.authEpochs.get(info.id));
      if (commit.authEpoch !== undefined) this.authEpochs.set(info.id, commit.authEpoch);
      else this.authEpochs.delete(info.id);
      const liveCursor = this.cursors.get(info.id) ?? 0;
      this.emitNodes();
      for (const event of commit.events) {
        if (event.eventId > liveCursor) this.deliver({
          nodeId:handle, method:event.method, params:event.payload, eventId:event.eventId,
          timestamp:event.createdAt,
        });
      }
      if (!this.handleMeta.has(handle)) throw new Error("Connection removed during activation");
      this.cursors.set(info.id, commit.snapshot && previous > commit.latest && liveCursor === previous
        ? commit.latest : Math.max(this.cursors.get(info.id) ?? 0, commit.through));
      for (const event of commit.queued) this.deliver(event);
      if (!this.handleMeta.has(handle)) throw new Error("Connection removed during activation");
      const recovery = previous > 0 || retry || commit.snapshot ? {
        host: info.id,
        count: commit.events.length,
        gap: commit.snapshot,
        snapshotRequired: commit.snapshot,
        authEpoch: commit.authEpoch,
        scannedThrough: commit.through,
      } : undefined;
      this.setState({ phase: "open", latencyMs: node.rttMs, recovery });
      if (commit.snapshot) this.ev.emit("__resync", info.id);
      if (managed) {
        void platform.native.stageEngineUpgrade?.(node.id).catch(() => {
          // A staging failure must never disconnect the active host.
          console.warn("Could not stage the desktop engine upgrade");
        });
      }
      return { node, logs: [node.name + " · " + linkKind] };
    } catch (error) {
      await platform.native.disconnectNode(handle);
      if (error instanceof SyncRejected) {
        if (retry && !this.handleMeta.size && this.routes.get(req.expectedHost ?? "") === retry)
          this.setState({phase: "closed", lastError: error.message});
        throw error;
      }
      throw scrubError(error, [req.token]);
    } finally {
      this.handshakes.delete(handle);
    }
  }

  async removeNode(nodeId: string): Promise<void> {
    if (!this.useNative) return this.wsFallback().removeNode(nodeId);
    this.candidates.set(nodeId, ++this.sequence);
    this.connectionEpochs.set(nodeId, (this.connectionEpochs.get(nodeId) ?? 0) + 1);
    const retired:string[]=[];
    for (const [handle,meta] of this.handleMeta) if (meta.nodeId===nodeId) {
      this.handleMeta.delete(handle);
      retired.push(handle);
    }
    for (const [handle,meta] of this.handshakes) if (meta.nodeId===nodeId) {
      this.handshakes.delete(handle);
      retired.push(handle);
    }
    this.cursors.delete(nodeId);
    this.authEpochs.delete(nodeId);
    this.releaseSsh(this.routes.get(nodeId));
    this.routes.delete(nodeId);
    if (nodeId === this.localId) this.localId = undefined;
    this.nativeNodes.delete(nodeId);
    this.emitNodes();
    if (!this.handleMeta.size) this.setState({ phase: "closed" });
    await Promise.allSettled(retired.map(handle=>platform.native.disconnectNode(handle)));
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
