import type {
  PushEventName,
  PushEventPayload,
  RpcMethodName,
  RpcParams,
  RpcResult,
  TargetKind,
  TargetStatus,
} from "@prism-rover/protocol";

export type TransportKind = "mock" | "live";

export type ConnectionState =
  | { phase: "idle" }
  | { phase: "connecting"; attempt: number }
  | { phase: "open"; latencyMs?: number }
  | { phase: "reconnecting"; attempt: number; retryInMs: number; lastError?: string }
  | { phase: "unauthorized"; message: string }
  | { phase: "closed"; lastError?: string };

export type LinkKind =
  | "local"
  | "lan_direct"
  | "tailscale_direct"
  | "zerotier_direct"
  | "p2p_ipv6"
  | "ssh_gateway";

/** UI-level view of a reachable PrismRover target (proverd node or SSH host). */
export interface TargetNode {
  id: string;
  name: string;
  kind: TargetKind;
  /** Effective data-plane route label (Zero-Relay direct or P2P). */
  linkKind?: LinkKind;
  /** Display domain, e.g. `mac-studio.ts.net` or `deploy@hk-bastion`. */
  host: string;
  status: TargetStatus;
  rttMs?: number;
  os?: string;
  arch?: string;
  version?: string;
  activeAgents: number;
  pendingPermissions: number;
  cpuPercent?: number;
  memoryPercent?: number;
  /** For Tailscale / direct nodes: the base URL of its proverd. */
  url?: string;
  /** Pinned SHA-256 TLS/DTLS certificate fingerprint for zero-CA verification. */
  dtlsFingerprint?: string;
  /** True when the certificate fingerprint is locally pinned in native storage. */
  pinned?: boolean;
  /** Backing SSH target id when kind === "ssh". */
  sshTargetId?: string;
  /** Which proverd connection serves this target (live pool routing). */
  viaNodeId?: string;
}

export interface AddNodeRequest {
  kind: TargetKind;
  name: string;
  /** Tailscale / direct proverd URL (https://host.ts.net or wss://192.168.x.x:7420). */
  url?: string;
  token?: string;
  /** Optional SHA-256 fingerprint to pin in Tauri native storage. */
  pinnedFingerprint?: string;
  /** SSH fields */
  host?: string;
  hostname?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
  autoBootstrap?: boolean;
}

export interface AddNodeResult {
  node: TargetNode;
  logs: string[];
}

export interface PushMeta {
  nodeId: string;
  eventId?: number;
  timestamp?: string;
}

export type PushHandler<E extends PushEventName> = (payload: PushEventPayload<E>, meta: PushMeta) => void;

export interface CallOptions {
  /** Explicit routing to a node in the pool; otherwise inferred from params. */
  nodeId?: string;
  timeoutMs?: number;
}

/**
 * Transport-agnostic access to one or many `proverd` daemons.
 * Every panel in the workbench talks exclusively through this interface, so the
 * Mock Demo and Live proverd modes exercise the exact same UI code paths.
 */
export interface RoverTransport {
  readonly kind: TransportKind;
  readonly label: string;
  connect(): Promise<void>;
  disconnect(): void;
  getState(): ConnectionState;
  onState(handler: (state: ConnectionState) => void): () => void;

  call<M extends RpcMethodName>(method: M, params: RpcParams<M>, opts?: CallOptions): Promise<RpcResult<M>>;
  /** Fan a call out to every connected node; failures are reported per node. */
  callAll<M extends RpcMethodName>(
    method: M,
    params: RpcParams<M>,
  ): Promise<Array<{ nodeId: string; result?: RpcResult<M>; error?: string }>>;
  on<E extends PushEventName>(event: E, handler: PushHandler<E>): () => void;

  listNodes(): TargetNode[];
  onNodes(handler: (nodes: TargetNode[]) => void): () => void;
  addNode(req: AddNodeRequest): Promise<AddNodeResult>;
  removeNode(nodeId: string): Promise<void>;
}

export class RpcCallError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RpcCallError";
    this.code = code;
    this.data = data;
  }
}

/** Tiny typed event emitter shared by both transports. */
export class Emitter {
  private handlers = new Map<string, Set<(...args: never[]) => void>>();

  on(event: string, fn: (...args: never[]) => void): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
    };
  }

  emit(event: string, ...args: unknown[]): void {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        (fn as (...a: unknown[]) => void)(...args);
      } catch (err) {
        console.error(`[prismrover] handler for ${event} failed`, err);
      }
    }
  }

  clear(): void {
    this.handlers.clear();
  }
}
