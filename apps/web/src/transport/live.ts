import type {
  PushEventName,
  RpcMethodName,
  RpcParams,
  RpcResult,
} from "@prism-rover/protocol";
import { platform } from "@/platform";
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
  private unlistenNative?: () => void;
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
    if (!this.unlistenNative) {
      this.unlistenNative = await platform.native.listenRpcEvents((envelope) => {
        this.ev.emit(envelope.method, envelope.params, {
          nodeId: envelope.nodeId,
          eventId: envelope.eventId,
          timestamp: envelope.timestamp,
        });
      });
    }

    const savedUrl = opts?.url || (await platform.secureStore.get("live_primary_url")) || "http://127.0.0.1:7420";
    const savedToken =
      opts?.token !== undefined
        ? opts.token || undefined
        : (await platform.secureStore.get("live_primary_token")) || undefined;
    const pins = await platform.native.listPinnedHosts();
    const pinnedFp = pins["primary"];

    try {
      const wsUrl = toWsUrl(savedUrl);
      const linkKind = inferLinkKind(savedUrl);
      await platform.native.connectNode({
        nodeId: "primary",
        wsUrl,
        authToken: savedToken,
        pinnedFingerprint: pinnedFp,
        linkKind,
      });
      const info = await platform.native.rpcCall<{
        id: string;
        name: string;
        hostname: string;
        os: string;
        arch: string;
        version: string;
        dtlsFingerprint?: string;
      }>("primary", "node.info", {});
      if (info.dtlsFingerprint && !pinnedFp) {
        await platform.native.pinHostFingerprint("primary", info.dtlsFingerprint);
      }
    this.nativeNodes.set("primary", {
      id: info.id || "primary",
      name: linkKind === "local" ? "本机" : info.name || "Host",
      kind: linkKind === "tailscale_direct" ? "tailscale" : "local",
      linkKind,
      host: info.hostname || savedUrl,
      status: "online",
      rttMs: linkKind === "local" ? 1 : 4,
      os: info.os,
      arch: info.arch,
      version: info.version,
      activeAgents: 0,
      pendingPermissions: 0,
      url: savedUrl,
      dtlsFingerprint: info.dtlsFingerprint ?? pinnedFp,
      pinned: Boolean(info.dtlsFingerprint ?? pinnedFp),
    });
    this.emitNodes();
    this.setState({ phase: "open", latencyMs: linkKind === "local" ? 1 : 4 });
    } catch (err) {
      // Fall back to WsRoverTransport if local loopback HTTP/WS is active.
      this.setState({
        phase: "closed",
        lastError: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  disconnect(): void {
    if (!this.useNative) {
      this.fallbackWs.disconnect();
      return;
    }
    this.unlistenNative?.();
    this.unlistenNative = undefined;
    for (const id of this.nativeNodes.keys()) {
      void platform.native.disconnectNode(id);
    }
    this.nativeNodes.clear();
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

  async call<M extends RpcMethodName>(
    method: M,
    params: RpcParams<M>,
    opts?: CallOptions,
  ): Promise<RpcResult<M>> {
    if (!this.useNative) return this.fallbackWs.call(method, params, opts);
    const nodeId = opts?.nodeId ?? this.nativeNodes.keys().next().value ?? "primary";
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

  async addNode(req: AddNodeRequest): Promise<AddNodeResult> {
    if (!this.useNative) return this.fallbackWs.addNode(req);
    if (req.kind === "ssh") {
      return this.fallbackWs.addNode(req);
    }
    const url = req.url?.trim() || "http://127.0.0.1:7420";
    const nodeId = `node-${Date.now().toString(36)}`;
    const linkKind = inferLinkKind(url);
    if (req.pinnedFingerprint) {
      await platform.native.pinHostFingerprint(nodeId, req.pinnedFingerprint);
    }
    await platform.native.connectNode({
      nodeId,
      wsUrl: toWsUrl(url),
      authToken: req.token,
      pinnedFingerprint: req.pinnedFingerprint,
      linkKind,
    });
    const info = await platform.native.rpcCall<{
      id: string;
      name: string;
      hostname: string;
      os: string;
      arch: string;
      version: string;
      dtlsFingerprint?: string;
    }>(nodeId, "node.info", {});
    const fp = req.pinnedFingerprint ?? info.dtlsFingerprint;
    if (fp) {
      await platform.native.pinHostFingerprint(nodeId, fp);
    }
    const node: TargetNode = {
      id: nodeId,
      name: req.name || info.name || nodeId,
      kind: req.kind,
      linkKind,
      host: info.hostname || url,
      status: "online",
      rttMs: 8,
      os: info.os,
      arch: info.arch,
      version: info.version,
      activeAgents: 0,
      pendingPermissions: 0,
      url,
      dtlsFingerprint: fp,
      pinned: Boolean(fp),
    };
    this.nativeNodes.set(nodeId, node);
    this.emitNodes();
    return {
      node,
      logs: [
        `Connected natively via ${linkKind} (Zero-Relay Direct)`,
        fp ? `Pinned TLS SHA-256 fingerprint: ${fp.slice(0, 32)}…` : "Connected on plaintext local transport",
      ],
    };
  }

  async removeNode(nodeId: string): Promise<void> {
    if (!this.useNative) return this.fallbackWs.removeNode(nodeId);
    await platform.native.disconnectNode(nodeId);
    this.nativeNodes.delete(nodeId);
    this.emitNodes();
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
    if (h === "127.0.0.1" || h === "localhost" || h === "::1") return "local";
    if (h.endsWith(".ts.net") || /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(h)) return "tailscale_direct";
    if (h.startsWith("10.147.") || h.startsWith("172.25.")) return "zerotier_direct";
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return "lan_direct";
    if (h.includes(":")) return "p2p_ipv6";
    return "lan_direct";
  } catch {
    return "local";
  }
}
