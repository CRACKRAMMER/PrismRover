import {
  JsonRpcErrorCode,
  PROTOCOL_VERSION,
  type AgentProvider,
  type ApiProfile,
  type ApiProfileProtocol,
  type Checkpoint,
  type ContextAttachment,
  type CoordDevice,
  type CoordPairingToken,
  type GitDiffResult,
  type GitFileDiff,
  type GitFileStatus,
  type GitStatusResult,
  type InlineDiffComment,
  type NodeInfo,
  type NodeTelemetry,
  type PermissionRequest,
  type PlanStep,
  type PortForward,
  type PushEventName,
  type PushEventPayload,
  type Repository,
  type RpcMethodName,
  type RpcParams,
  type RpcResult,
  type SshTargetConfig,
  type Thread,
  type ThreadEvent,
  type ThreadEventKind,
  type ThreadEventPayloadMap,
  type ThreadStatus,
  type Worktree,
  type PtySession,
} from "@prism-rover/protocol";
import { b64ToUtf8, utf8ToB64 } from "@/lib/b64";
import { diffFile } from "@/lib/diff";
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
} from "../types";
import * as F from "./fixtures";
import { MockPtySession, type ShellHost } from "./shell";

interface WtState {
  wt: Worktree;
  base: Record<string, string>;
  files: Record<string, string>;
  staged: Set<string>;
  log: string[];
}

interface Snapshot {
  files: Record<string, string>;
  eventCount: number;
}

interface TurnCtx {
  signal: AbortSignal;
  wait(ms: number): Promise<void>;
}

class Aborted extends Error {}

const now = () => new Date().toISOString();
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
let uidSeq = 0;
const uid = (p: string) => `${p}-${(++uidSeq).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const sha = () => Array.from({ length: 40 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
const clone = (o: Record<string, string>) => ({ ...o });
const basename = (p: string) => p.split("/").pop() ?? p;
const rand = (a: number, b: number) => a + Math.random() * (b - a);

const MODELS: Record<AgentProvider, string> = {
  claude_code: "claude-sonnet-4.5",
  codex: "gpt-5-codex",
  api: "deepseek-reasoner",
};

const PROVIDER_LABEL: Record<AgentProvider, string> = {
  claude_code: "Claude Code",
  codex: "Codex",
  api: "Native API",
};

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Aborted());
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new Aborted());
      },
      { once: true },
    );
  });
}

/**
 * In-browser fake `proverd`: implements the JSON-RPC method map over an
 * in-memory model of the Section 5 demo scenario and emits real push events.
 */
export class MockRoverTransport implements RoverTransport {
  readonly kind = "mock" as const;
  readonly label = "Mock Demo";
  private readonly ev = new Emitter();
  private state: ConnectionState = { phase: "idle" };
  private eventId = 1000;
  private nodes: TargetNode[] = [];
  private repos: Repository[] = [];
  private wts = new Map<string, WtState>();
  private threads = new Map<string, Thread>();
  private events = new Map<string, ThreadEvent[]>();
  private cps = new Map<string, Checkpoint[]>();
  private snaps = new Map<string, Snapshot>();
  private perms = new Map<string, PermissionRequest>();
  private ptys = new Map<string, MockPtySession>();
  private agentPty = new Map<string, string>();
  private ports: PortForward[] = [];
  private ssh: SshTargetConfig[] = [];
  private profiles: ApiProfile[] = [];
  private coordDevices: CoordDevice[] = [];
  private aborts = new Map<string, AbortController>();
  private streams = new Map<string, string>();
  private allowAlways = new Set<string>();
  private comments: InlineDiffComment[] = [];
  private telemetryTimer?: ReturnType<typeof setInterval>;
  private readonly startedAt = ago(312);

  constructor() {
    this.seed();
  }

  // ---------------------------------------------------------------- lifecycle

  async connect(): Promise<void> {
    this.setState({ phase: "connecting", attempt: 1 });
    await sleep(240);
    this.setState({ phase: "open", latencyMs: 12 });
    clearInterval(this.telemetryTimer);
    this.telemetryTimer = setInterval(() => this.tickTelemetry(), 4000);
  }

  disconnect(): void {
    clearInterval(this.telemetryTimer);
    this.aborts.forEach((a) => a.abort());
    this.setState({ phase: "closed" });
    this.ev.clear();
  }

  getState(): ConnectionState {
    return this.state;
  }

  onState(handler: (s: ConnectionState) => void): () => void {
    return this.ev.on("__state", handler as never);
  }

  private setState(s: ConnectionState) {
    this.state = s;
    this.ev.emit("__state", s);
  }

  on<E extends PushEventName>(event: E, handler: PushHandler<E>): () => void {
    return this.ev.on(event, handler as never);
  }

  private push<E extends PushEventName>(event: E, payload: PushEventPayload<E>, durable = true) {
    const eventId = durable ? ++this.eventId : undefined;
    this.ev.emit(event, payload, { nodeId: "mac-studio", eventId, timestamp: now() });
  }

  listNodes(): TargetNode[] {
    return this.nodes.map((n) => ({
      ...n,
      activeAgents: [...this.threads.values()].filter((t) => t.targetId === n.id).length,
      pendingPermissions: [...this.perms.values()].filter(
        (p) => p.status === "pending" && this.threads.get(p.threadId)?.targetId === n.id,
      ).length,
    }));
  }

  onNodes(handler: (nodes: TargetNode[]) => void): () => void {
    return this.ev.on("__nodes", handler as never);
  }

  private nodesChanged() {
    this.ev.emit("__nodes", this.listNodes());
  }

  private tickTelemetry() {
    const baseRtt: Record<string, number> = {
      "mac-studio": 12,
      "workstation-lan": 2,
      "ubuntu-4090": 34,
      "hk-bastion": 64,
    };
    this.nodes = this.nodes.map((n) => {
      const b = baseRtt[n.id] ?? n.rttMs ?? 50;
      return n.status === "online"
        ? {
            ...n,
            rttMs: Math.max(1, Math.round(b + rand(-2, 3))),
            cpuPercent: Math.round(Math.min(95, Math.max(2, (n.cpuPercent ?? 18) + rand(-4, 4)))),
          }
        : n;
    });
    this.nodesChanged();
    const t = this.telemetry("mac-studio");
    this.push("node.telemetry", { telemetry: t }, false);
  }

  async addNode(req: AddNodeRequest): Promise<AddNodeResult> {
    const id = uid(req.kind === "ssh" ? "ssh" : "node");
    const host =
      req.kind === "ssh"
        ? `${req.user || "root"}@${req.hostname || req.host || req.name}${req.port && req.port !== 22 ? ":" + req.port : ""}`
        : req.url
          ? new URL(req.url.includes("://") ? req.url : `https://${req.url}`).host
          : `${req.name}.ts.net`;
    const node: TargetNode = {
      id,
      name: req.name || host,
      kind: req.kind,
      host,
      status: "connecting",
      rttMs: undefined,
      activeAgents: 0,
      pendingPermissions: 0,
      os: "linux",
      arch: "amd64",
      version: "0.1.0",
      url: req.url,
      sshTargetId: req.kind === "ssh" ? id : undefined,
    };
    this.nodes.push(node);
    this.nodesChanged();
    const logs: string[] =
      req.kind === "ssh"
        ? [
            `解析 ~/.ssh/config → Host ${req.host || req.name} (${req.hostname || req.host})`,
            `ControlMaster 复用连接 · ${host}${req.proxyJump ? ` via ${req.proxyJump}` : ""}`,
            "known_hosts 校验通过 (ED25519 SHA256:7f3a…c19e)",
            "uname -sm → Linux x86_64 → linux/amd64",
            ...(req.autoBootstrap
              ? [
                  "上传 proverd-linux-amd64 (14.2 MB) → ~/.prover/bin/0.1.0/proverd",
                  "sha256 校验通过 · 3c1f9a…e07b",
                  "proverd 已启动 · 127.0.0.1:7420 (经 SSH 隧道转发)",
                ]
              : ["已跳过 Auto-Bootstrap，仅建立 SSH Shell 通道"]),
          ]
        : [`解析 ${host} (Tailscale MagicDNS)`, "WSS 握手 · TLS (tsnet 证书)", "sync.hello → proverd 0.1.0 · protocol " + PROTOCOL_VERSION];
    await sleep(req.kind === "ssh" && req.autoBootstrap ? 1600 : 900);
    const rtt = Math.round(rand(20, 90));
    this.nodes = this.nodes.map((n) => (n.id === id ? { ...n, status: "online", rttMs: rtt, cpuPercent: 7 } : n));
    if (req.kind === "ssh") {
      this.ssh.push({
        id,
        name: req.name,
        host: req.host || req.name,
        hostname: req.hostname || req.host || req.name,
        user: req.user || "root",
        port: req.port ?? 22,
        identityFile: req.identityFile,
        proxyJump: req.proxyJump,
        controlMaster: true,
        autoBootstrap: !!req.autoBootstrap,
        source: "manual",
        status: "online",
        rttMs: rtt,
        remoteOs: "linux",
        remoteArch: "amd64",
        remoteVersion: req.autoBootstrap ? "0.1.0" : undefined,
        updatedAt: now(),
      });
    }
    this.nodesChanged();
    return { node: this.listNodes().find((n) => n.id === id)!, logs };
  }

  async removeNode(nodeId: string): Promise<void> {
    if (nodeId === "mac-studio") throw new RpcCallError(JsonRpcErrorCode.Conflict, "不能移除当前主节点 / cannot remove primary node");
    this.nodes = this.nodes.filter((n) => n.id !== nodeId);
    this.ssh = this.ssh.filter((s) => s.id !== nodeId);
    this.nodesChanged();
  }

  // --------------------------------------------------------------------- seed

  private seed() {
    this.nodes = [
      {
        id: "mac-studio",
        name: "Mac Studio",
        kind: "tailscale",
        linkKind: "tailscale_direct",
        host: "mac-studio.ts.net",
        status: "online",
        rttMs: 12,
        os: "darwin",
        arch: "arm64",
        version: "0.2.0",
        activeAgents: 0,
        pendingPermissions: 0,
        cpuPercent: 23,
        memoryPercent: 41,
        url: "wss://100.88.12.34:7420",
        dtlsFingerprint: "sha-256 7A:3E:19:4C:B8:02:F1:8D:44:9E:12:55:A7:C3:80:16:D2:4B:66:09:3F:88:1A:CC:51:70:E4:29:90:15:AA:31",
        pinned: true,
      },
      {
        id: "workstation-lan",
        name: "Workstation-LAN",
        kind: "local",
        linkKind: "lan_direct",
        host: "192.168.1.42:7420",
        status: "online",
        rttMs: 2,
        os: "linux",
        arch: "amd64",
        version: "0.2.0",
        activeAgents: 0,
        pendingPermissions: 0,
        cpuPercent: 14,
        memoryPercent: 32,
        url: "wss://192.168.1.42:7420",
        dtlsFingerprint: "sha-256 1F:90:AA:52:C8:31:07:6E:44:BB:19:82:D5:0E:77:3A:91:64:2C:F8:05:13:8B:49:60:E7:21:9D:34:5A:C1:08",
        pinned: true,
      },
      {
        id: "ubuntu-4090",
        name: "Ubuntu-4090",
        kind: "tailscale",
        linkKind: "zerotier_direct",
        host: "10.147.20.9:7420",
        status: "online",
        rttMs: 34,
        os: "linux",
        arch: "amd64",
        version: "0.2.0",
        activeAgents: 0,
        pendingPermissions: 0,
        cpuPercent: 61,
        memoryPercent: 58,
        url: "wss://10.147.20.9:7420",
        dtlsFingerprint: "sha-256 9C:44:21:E0:7F:83:5A:1B:62:D9:04:38:FA:17:6C:50:8E:23:B5:91:40:0D:76:C2:39:84:1E:AB:55:F2:10:67",
        pinned: true,
      },
      {
        id: "hk-bastion",
        name: "HK-Bastion",
        kind: "ssh",
        linkKind: "ssh_gateway",
        host: "deploy@hk-bastion",
        status: "online",
        rttMs: 64,
        os: "linux",
        arch: "amd64",
        version: "0.2.0",
        activeAgents: 0,
        pendingPermissions: 0,
        cpuPercent: 9,
        memoryPercent: 22,
        sshTargetId: "hk-bastion",
      },
    ];
    this.profiles = [
      {
        id: "prof-deepseek",
        name: "DeepSeek Reasoner (Host Local)",
        protocol: "openai_compat",
        baseUrl: "https://api.deepseek.com/v1",
        apiKeyMasked: "sk-••••••9f4a",
        hasApiKey: true,
        model: "deepseek-reasoner",
        maxTokens: 8192,
        contextWindow: 128000,
        cliPassthrough: false,
        createdAt: ago(1200),
        updatedAt: ago(90),
      },
      {
        id: "prof-anthropic-relay",
        name: "Anthropic Direct (${ANTHROPIC_API_KEY})",
        protocol: "anthropic",
        baseUrl: "https://api.anthropic.com",
        apiKeyMasked: "${ANTHROPIC_API_KEY}",
        hasApiKey: true,
        model: "claude-sonnet-4-5",
        maxTokens: 8192,
        contextWindow: 200000,
        cliPassthrough: true,
        createdAt: ago(1000),
        updatedAt: ago(60),
      },
      {
        id: "prof-local-vllm",
        name: "Ubuntu-4090 Local vLLM (Qwen3-Coder)",
        protocol: "openai_compat",
        baseUrl: "http://127.0.0.1:8000/v1",
        apiKeyMasked: "",
        hasApiKey: false,
        model: "qwen3-coder-32b",
        maxTokens: 8192,
        contextWindow: 131072,
        cliPassthrough: false,
        createdAt: ago(600),
        updatedAt: ago(25),
      },
    ];
    this.coordDevices = [
      {
        deviceId: "dev_mac_studio",
        ownerSub: "usr_demo_admin",
        alias: "Mac Studio",
        role: "host",
        ed25519Pubkey: "kP9sR2vT4xW7yZ1bN5mQ8cF3hJ6lD0aE2uG4iO9pS1",
        dtlsFingerprint: "sha-256 7A:3E:19:4C:B8:02:F1:8D:44:9E:12:55:A7:C3:80:16",
        dtlsExpiresAt: new Date(Date.now() + 312 * 86_400_000).toISOString(),
        advertisedEndpoints: ["wss://192.168.1.42:7420/ws", "wss://100.88.12.34:7420/ws"],
        lastSeenAt: ago(0.5),
        revoked: false,
      },
      {
        deviceId: "dev_ubuntu_4090",
        ownerSub: "usr_demo_admin",
        alias: "Ubuntu-4090",
        role: "host",
        ed25519Pubkey: "mN2bV5cX8zL1kJ4hG7fD0sA3pO6iU9yT2rE5wQ8aS1",
        dtlsFingerprint: "sha-256 9C:44:21:E0:7F:83:5A:1B:62:D9:04:38:FA:17:6C:50",
        dtlsExpiresAt: new Date(Date.now() + 280 * 86_400_000).toISOString(),
        advertisedEndpoints: ["wss://10.147.20.9:7420/ws"],
        lastSeenAt: ago(1.2),
        revoked: false,
      },
      {
        deviceId: "dev_pixel_android",
        ownerSub: "usr_demo_admin",
        alias: "Pixel-9-Pro (Android)",
        role: "admin",
        ed25519Pubkey: "v6N7qP0mW8xK2yR5jL9tB4cF1hD3sA6eG0uZ8nV5wQ2",
        dtlsFingerprint: "sha-256 4E:A9:1C:77:8B:03:D1:5F:92:10:6A:B4:E8:3C:55:21",
        dtlsExpiresAt: new Date(Date.now() + 340 * 86_400_000).toISOString(),
        advertisedEndpoints: [],
        lastSeenAt: ago(0.1),
        revoked: false,
      },
    ];
    this.ssh = [
      { id: "hk-bastion", name: "HK-Bastion", host: "hk-bastion", hostname: "hk-bastion.example.com", user: "deploy", port: 22, identityFile: "~/.ssh/id_ed25519", controlMaster: true, autoBootstrap: true, remoteBinPath: "~/.prover/bin/0.2.0/proverd", source: "ssh_config", status: "online", rttMs: 64, remoteOs: "linux", remoteArch: "amd64", remoteVersion: "0.2.0", updatedAt: ago(40) },
    ];
    this.repos = [
      { id: "repo-prover", name: "prover", path: "/Users/dev/code/prover", defaultBranch: "main", remoteUrl: "git@github.com:prism-rover/prover.git", addedAt: ago(60 * 24 * 9) },
    ];

    const mkWt = (id: string, name: string, branch: string, path: string, targetId: string, isMain: boolean, mins: number): WtState => ({
      wt: { id, repoId: "repo-prover", name, branch, baseBranch: "main", path, targetId, isMain, status: "ready", ahead: isMain ? 0 : 1, behind: 0, additions: 0, deletions: 0, createdAt: ago(mins), sharedLinks: isMain ? undefined : [{ relativePath: "node_modules", sourcePath: "/Users/dev/code/prover/node_modules", linkPath: `${path}/node_modules`, kind: "symlink" }] },
      base: F.mainFiles(),
      files: F.mainFiles(),
      staged: new Set(),
      log: ["a41c9e2 feat(transport): tsnet TLS listener", "7be03d1 feat(pty): 2 MiB ring buffer replay", "1f0c5aa chore: bootstrap monorepo"],
    });

    const main = mkWt("wt-main", "main", "main", "/Users/dev/code/prover", "mac-studio", true, 60 * 24 * 9);
    const conpty = mkWt("wt-fix-conpty", "fix-conpty", "wt/fix-conpty", "/Users/dev/code/prover/.worktrees/fix-conpty", "mac-studio", false, 95);
    const sshWt = mkWt("wt-ssh-bootstrap", "ssh-bootstrap", "wt/ssh-bootstrap", "/home/dev/prover/.worktrees/ssh-bootstrap", "ubuntu-4090", false, 180);
    for (const w of [main, conpty, sshWt]) this.wts.set(w.wt.id, w);

    // ---------------- Thread 1: Claude Code · wt/fix-conpty · blocked on go test
    const t1: Thread = { id: "th-conpty", worktreeId: conpty.wt.id, repoId: "repo-prover", targetId: "mac-studio", title: "修复 Windows ConPTY Resize 崩溃", provider: "claude_code", model: "claude-sonnet-4.5", status: "blocked", viewMode: "chat", policy: "supervised", turnCount: 1, additions: 0, deletions: 0, inputTokens: 48_210, outputTokens: 6_934, createdAt: ago(42), updatedAt: ago(1) };
    this.threads.set(t1.id, t1);
    this.events.set(t1.id, []);
    this.cps.set(t1.id, []);
    const e1 = (kind: ThreadEventKind, payload: unknown, min: number) => this.seedEvent(t1.id, 1, kind, payload, min);
    e1("user_message", { text: "CI 上 Windows 构建的 TestConPTYResize 挂了，帮我读一下 CI 报错并修复 conpty_windows.go 里的问题，修完跑一遍完整测试。", mode: "execute", attachments: [{ type: "terminal", label: "CI · windows-latest #482", content: F.CI_LOG }, { type: "file", label: "conpty_windows.go", path: "internal/pty/conpty_windows.go" }] }, 41);
    e1("tool_call", { callId: "c1", toolName: "github.get_ci_logs", source: "mcp", summary: "读取 CI 失败日志 · windows-latest #482", input: { repo: "prism-rover/prover", run: 482, job: "test (windows-latest)" } }, 40.8);
    e1("tool_result", { callId: "c1", toolName: "github.get_ci_logs", source: "mcp", ok: true, output: F.CI_LOG, durationMs: 1840 }, 40.6);
    e1("reasoning", { summary: "定位 Resize 与 Close 的句柄竞态", content: "panic 发生在 (*ConPTY).Resize 调用 ResizePseudoConsole 时，HPCON 已被 Close 释放。xterm.js 的 fit 事件与进程退出同时到达，Resize 和 Close 并发执行，没有任何同步。\n\n修复方案：\n1. 增加 sync.Mutex 保护 hpc / closed；\n2. Close 后将 hpc 置零，Resize 返回 ErrClosed；\n3. 先 ClosePseudoConsole 再关闭管道，避免 conhost 写入已关闭的管道；\n4. 对 cols/rows 做 int16 边界钳制。", durationMs: 9_420 }, 40.2);
    e1("plan", { title: "修复计划", steps: [{ id: "s1", title: "通过 MCP 读取 CI 失败日志", status: "done" }, { id: "s2", title: "定位 conpty_windows.go 竞态", status: "done" }, { id: "s3", title: "加锁 + 调整关闭顺序 + 回归测试", status: "done" }, { id: "s4", title: "运行 go test ./... 验证", status: "in_progress" }] satisfies PlanStep[] }, 39.9);
    e1("tool_call", { callId: "c2", toolName: "Read", source: "native", summary: "读取 internal/pty/conpty_windows.go", filePath: "internal/pty/conpty_windows.go", line: 24 }, 39.5);
    e1("tool_result", { callId: "c2", toolName: "Read", source: "native", ok: true, output: "42 lines", durationMs: 12, filePath: "internal/pty/conpty_windows.go" }, 39.4);
    e1("tool_call", { callId: "c3", toolName: "Edit", source: "acp", summary: "编辑 internal/pty/conpty_windows.go · 加锁与 ErrClosed", filePath: "internal/pty/conpty_windows.go", line: 27 }, 38.6);
    e1("tool_result", { callId: "c3", toolName: "Edit", source: "acp", ok: true, output: "Applied 3 hunks", durationMs: 41, filePath: "internal/pty/conpty_windows.go" }, 38.5);
    e1("tool_call", { callId: "c4", toolName: "Write", source: "acp", summary: "新增 internal/pty/conpty_windows_test.go · 并发回归测试", filePath: "internal/pty/conpty_windows_test.go", line: 10 }, 38.1);
    e1("tool_result", { callId: "c4", toolName: "Write", source: "acp", ok: true, output: "Created file (27 lines)", durationMs: 18, filePath: "internal/pty/conpty_windows_test.go" }, 38.0);
    e1("assistant_message", { text: "已修复 `Resize` 与 `Close` 之间的竞态：引入 `sync.Mutex`、`ErrClosed`，并调整为先释放 HPCON 再关闭管道；同时新增 64 路并发的回归测试。\n\n下一步需要运行完整测试 `go test ./...` 验证，当前策略为 **Supervised**，请审批。", model: "claude-sonnet-4.5", inputTokens: 48_210, outputTokens: 6_934 }, 37.6);
    conpty.files["internal/pty/conpty_windows.go"] = F.CONPTY_FIXED;
    conpty.files["internal/pty/conpty_windows_test.go"] = F.CONPTY_TEST;
    const perm1: PermissionRequest = { id: "perm-gotest", threadId: t1.id, worktreeId: conpty.wt.id, nodeId: "mac-studio", actionKind: "shell", title: "运行 Shell 命令", description: "Claude Code 请求在 wt/fix-conpty 中执行完整测试套件", command: "go test ./...", source: "native", toolName: "Bash", status: "pending", createdAt: ago(37.5) };
    this.perms.set(perm1.id, perm1);
    e1("permission_requested", { permission: perm1 }, 37.5);
    e1("status_changed", { previous: "working", current: "blocked", reason: "等待审批 go test ./..." }, 37.5);

    // ---------------- Thread 2: Codex · wt/ssh-bootstrap · 2 checkpoints
    const t2: Thread = { id: "th-ssh", worktreeId: sshWt.wt.id, repoId: "repo-prover", targetId: "ubuntu-4090", title: "SSH Auto-Bootstrap 远端 proverd", provider: "codex", model: "gpt-5-codex", status: "idle", viewMode: "chat", policy: "auto_edit", turnCount: 2, additions: 0, deletions: 0, inputTokens: 91_455, outputTokens: 12_880, createdAt: ago(178), updatedAt: ago(14) };
    this.threads.set(t2.id, t2);
    this.events.set(t2.id, []);
    this.cps.set(t2.id, []);
    const e2 = (turn: number, kind: ThreadEventKind, payload: unknown, min: number) => this.seedEvent(t2.id, turn, kind, payload, min);
    e2(1, "user_message", { text: "实现 SSH Auto-Bootstrap：检测远端 OS/arch，上传匹配的 proverd 并在后台启动。", mode: "execute", attachments: [{ type: "file", label: "internal/ssh/detect.go", path: "internal/ssh/detect.go" }, { type: "mcp", label: "docs · ssh_config(5)" }] }, 176);
    e2(1, "reasoning", { summary: "规划上传路径与幂等启动", content: "需要先把 uname 输出规范化为 GOOS/GOARCH（x86_64→amd64，aarch64→arm64），Windows OpenSSH 无 uname 时回退 PowerShell。上传到 ~/.prover/bin/<version>/proverd，按版本隔离，nohup 后台启动并只监听 127.0.0.1。", durationMs: 5_210 }, 175.5);
    e2(1, "plan", { title: "Auto-Bootstrap", steps: [{ id: "p1", title: "规范化 uname → GOOS/GOARCH", status: "done" }, { id: "p2", title: "按版本上传 proverd", status: "done" }, { id: "p3", title: "nohup 后台启动 · 仅 loopback", status: "done" }] }, 175);
    e2(1, "tool_call", { callId: "d1", toolName: "read_file", source: "native", summary: "读取 internal/ssh/detect.go", filePath: "internal/ssh/detect.go", line: 15 }, 174);
    e2(1, "tool_call", { callId: "d2", toolName: "apply_patch", source: "acp", summary: "编辑 internal/ssh/detect.go · 架构别名 + PowerShell 回退", filePath: "internal/ssh/detect.go", line: 20 }, 172);
    e2(1, "tool_call", { callId: "d3", toolName: "apply_patch", source: "acp", summary: "新增 internal/ssh/bootstrap.go", filePath: "internal/ssh/bootstrap.go", line: 22 }, 170);
    e2(1, "tool_result", { callId: "d3", toolName: "apply_patch", source: "acp", ok: true, output: "2 files changed", durationMs: 96 }, 169.8);
    e2(1, "assistant_message", { text: "已实现 `DetectPlatform` 规范化与 `Bootstrap()`：按版本上传到 `~/.prover/bin/<version>/proverd` 并后台启动。", model: "gpt-5-codex", inputTokens: 40_102, outputTokens: 5_310 }, 169);
    sshWt.files["internal/ssh/detect.go"] = F.DETECT_CP1;
    sshWt.files["internal/ssh/bootstrap.go"] = F.BOOTSTRAP_CP1;
    this.seedCheckpoint(t2.id, 1, "Auto-Bootstrap 基础实现 · detect + upload + start", 168.5);
    e2(2, "user_message", { text: "再加上 sha256 校验，远端已有相同版本时跳过上传，并支持 --force-upgrade。", mode: "execute" }, 40);
    e2(2, "reasoning", { summary: "增量上传与完整性校验", content: "本地计算 sha256，远端 sha256sum 比较；一致则跳过上传，ForceUpgrade 时强制覆盖；上传后再次校验，防止传输截断。", durationMs: 3_870 }, 39.5);
    e2(2, "tool_call", { callId: "d4", toolName: "apply_patch", source: "acp", summary: "编辑 internal/ssh/bootstrap.go · sha256 + ForceUpgrade", filePath: "internal/ssh/bootstrap.go", line: 37 }, 38);
    e2(2, "tool_call", { callId: "d5", toolName: "apply_patch", source: "acp", summary: "编辑 docs/ssh.md · Auto-Bootstrap 文档", filePath: "docs/ssh.md", line: 6 }, 37);
    e2(2, "tool_call", { callId: "d6", toolName: "shell", source: "native", summary: "go vet ./internal/ssh/...", command: "go vet ./internal/ssh/..." }, 36);
    e2(2, "tool_result", { callId: "d6", toolName: "shell", source: "native", ok: true, output: "(no issues)", durationMs: 2_310 }, 35.5);
    e2(2, "assistant_message", { text: "已加入 sha256 增量上传与 `--force-upgrade`，并补充 `docs/ssh.md`。`go vet` 无告警。", model: "gpt-5-codex", inputTokens: 51_353, outputTokens: 7_570 }, 35);
    sshWt.files["internal/ssh/bootstrap.go"] = F.BOOTSTRAP_CP2;
    sshWt.files["docs/ssh.md"] = F.SSH_DOC_CP2;
    this.seedCheckpoint(t2.id, 2, "sha256 校验 + --force-upgrade + 文档", 34.5);
    sshWt.staged.add("docs/ssh.md");

    for (const w of this.wts.values()) this.refreshStats(w.wt.id);

    // ---------------- PTYs & ports
    this.spawnPty({ worktreeId: conpty.wt.id, targetId: "mac-studio", title: "Worktree Shell", shell: "/bin/zsh", cwd: conpty.wt.path });
    this.spawnPty({ targetId: "hk-bastion", title: "SSH · HK-Bastion", shell: "/bin/bash", cwd: "/home/deploy" });
    this.ports = [
      { id: "pf-vite", targetId: "ubuntu-4090", worktreeId: sshWt.wt.id, remoteHost: "127.0.0.1", remotePort: 5173, localPort: 5173, proxyUrl: "http://127.0.0.1:5173/", label: "Vite dev · web", autoDetected: true, status: "active", createdAt: ago(30) },
      { id: "pf-proverd", targetId: "hk-bastion", remoteHost: "127.0.0.1", remotePort: 7420, localPort: 17420, proxyUrl: "http://127.0.0.1:17420/", label: "proverd · HK-Bastion", autoDetected: false, status: "active", createdAt: ago(40) },
    ];
  }

  private seedEvent(threadId: string, turn: number, kind: ThreadEventKind, payload: unknown, minutesAgo: number) {
    const ev = { id: uid("ev"), eventId: ++this.eventId, threadId, turn, kind, timestamp: ago(minutesAgo), payload } as ThreadEvent;
    this.events.get(threadId)!.push(ev);
  }

  private seedCheckpoint(threadId: string, turn: number, summary: string, minutesAgo: number) {
    const cp = this.makeCheckpoint(threadId, turn, summary);
    cp.createdAt = ago(minutesAgo);
    this.seedEvent(threadId, turn, "checkpoint", { checkpoint: cp }, minutesAgo);
    this.snaps.get(cp.id)!.eventCount = this.events.get(threadId)!.length;
  }

  private makeCheckpoint(threadId: string, turn: number, summary: string): Checkpoint {
    const t = this.threads.get(threadId)!;
    const w = this.wts.get(t.worktreeId)!;
    const list = this.cps.get(threadId)!;
    const prev = list.length ? this.snaps.get(list[list.length - 1].id)!.files : w.base;
    const d = this.diffMaps(prev, w.files);
    const commitSha = sha();
    const cp: Checkpoint = {
      id: uid("cp"),
      threadId,
      worktreeId: w.wt.id,
      turn,
      ref: `refs/prover/checkpoints/${threadId}/${list.length + 1}`,
      commitSha,
      summary,
      filesChanged: d.files.length,
      additions: d.totalAdditions,
      deletions: d.totalDeletions,
      createdAt: now(),
    };
    list.push(cp);
    this.snaps.set(cp.id, { files: clone(w.files), eventCount: this.events.get(threadId)!.length + 1 });
    return cp;
  }

  // ------------------------------------------------------------------ helpers

  private diffMaps(a: Record<string, string>, b: Record<string, string>, only?: (p: string) => boolean) {
    const paths = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    const files: GitFileDiff[] = [];
    for (const p of paths) {
      if (only && !only(p)) continue;
      const d = diffFile(p, a[p], b[p]);
      if (d) files.push(d);
    }
    return {
      files,
      totalAdditions: files.reduce((s, f) => s + f.additions, 0),
      totalDeletions: files.reduce((s, f) => s + f.deletions, 0),
    };
  }

  private refreshStats(wtId: string) {
    const w = this.wts.get(wtId);
    if (!w) return;
    const d = this.diffMaps(w.base, w.files);
    w.wt.additions = d.totalAdditions;
    w.wt.deletions = d.totalDeletions;
    for (const t of this.threads.values()) {
      if (t.worktreeId === wtId) {
        t.additions = d.totalAdditions;
        t.deletions = d.totalDeletions;
      }
    }
  }

  private fsChanged(wtId: string, paths: string[]) {
    this.refreshStats(wtId);
    this.push("fs.changed", { worktreeId: wtId, paths, timestamp: now() }, false);
  }

  private wt(id: string): WtState {
    const w = this.wts.get(id);
    if (!w) throw new RpcCallError(JsonRpcErrorCode.NotFound, `worktree ${id} not found`);
    return w;
  }

  private thread(id: string): Thread {
    const t = this.threads.get(id);
    if (!t) throw new RpcCallError(JsonRpcErrorCode.NotFound, `thread ${id} not found`);
    return t;
  }

  private emitEvent<K extends ThreadEventKind>(threadId: string, kind: K, payload: ThreadEventPayloadMap[K], persist = true): ThreadEvent {
    const t = this.thread(threadId);
    const ev = { id: uid("ev"), eventId: persist ? ++this.eventId : undefined, threadId, turn: t.turnCount, kind, timestamp: now(), payload } as unknown as ThreadEvent;
    if (persist) this.events.get(threadId)!.push(ev);
    t.updatedAt = ev.timestamp;
    this.ev.emit("thread.event", { event: ev }, { nodeId: t.targetId, eventId: ev.eventId, timestamp: ev.timestamp });
    this.mirrorToAgentPty(threadId, ev);
    return ev;
  }

  private setStatus(threadId: string, current: ThreadStatus, reason?: string) {
    const t = this.thread(threadId);
    if (t.status === current) return;
    const previous = t.status;
    t.status = current;
    this.emitEvent(threadId, "status_changed", { previous, current, reason });
    this.nodesChanged();
  }

  private async runTurn(threadId: string, fn: (ctx: TurnCtx) => Promise<void>) {
    this.aborts.get(threadId)?.abort();
    const ac = new AbortController();
    this.aborts.set(threadId, ac);
    const ctx: TurnCtx = { signal: ac.signal, wait: (ms) => sleep(ms, ac.signal) };
    try {
      await fn(ctx);
    } catch (err) {
      if (err instanceof Aborted || ac.signal.aborted) {
        const msgId = this.streams.get(threadId);
        if (msgId) this.emitEvent(threadId, "assistant_delta", { messageId: msgId, delta: "", done: true }, false);
        this.emitEvent(threadId, "system", { message: "⏹ 已中断当前回合 (Stop) · interrupted by user" });
        this.setStatus(threadId, "idle", "interrupted");
      } else {
        console.error(err);
        this.emitEvent(threadId, "error", { message: String(err), recoverable: true });
        this.setStatus(threadId, "error", String(err));
      }
    } finally {
      this.streams.delete(threadId);
      if (this.aborts.get(threadId) === ac) this.aborts.delete(threadId);
    }
  }

  private async stream(ctx: TurnCtx, threadId: string, text: string) {
    const t = this.thread(threadId);
    const messageId = uid("msg");
    this.streams.set(threadId, messageId);
    let i = 0;
    while (i < text.length) {
      const n = Math.max(1, Math.round(rand(2, 7)));
      const delta = text.slice(i, i + n);
      i += n;
      this.emitEvent(threadId, "assistant_delta", { messageId, delta }, false);
      await ctx.wait(rand(14, 34));
    }
    this.emitEvent(threadId, "assistant_delta", { messageId, delta: "", done: true }, false);
    this.streams.delete(threadId);
    const inTok = Math.round(rand(1800, 5200));
    const outTok = Math.round(text.length * 1.3);
    t.inputTokens += inTok;
    t.outputTokens += outTok;
    this.emitEvent(threadId, "assistant_message", { text, model: t.model, inputTokens: inTok, outputTokens: outTok });
  }

  /** Stream console output into a running tool card (assistant_delta keyed by callId). */
  private async streamTool(ctx: TurnCtx, threadId: string, callId: string, lines: string[]) {
    for (const line of lines) {
      await ctx.wait(rand(140, 340));
      this.emitEvent(threadId, "assistant_delta", { messageId: callId, delta: line + "\n" }, false);
    }
    this.emitEvent(threadId, "assistant_delta", { messageId: callId, delta: "", done: true }, false);
  }

  private requestPermission(threadId: string, p: Pick<PermissionRequest, "actionKind" | "title" | "command" | "description" | "source" | "toolName" | "filePath" | "diffPreview">) {
    const t = this.thread(threadId);
    const perm: PermissionRequest = { id: uid("perm"), threadId, worktreeId: t.worktreeId, nodeId: t.targetId, status: "pending", createdAt: now(), ...p };
    this.perms.set(perm.id, perm);
    this.emitEvent(threadId, "permission_requested", { permission: perm });
    this.push("permission.requested", { permission: perm });
    this.push("node.alert", { alert: { id: uid("alert"), nodeId: t.targetId, severity: "warning", title: `${PROVIDER_LABEL[t.provider]} 等待审批`, message: perm.command ?? perm.title, threadId, permissionId: perm.id, createdAt: now() } });
    this.setStatus(threadId, "blocked", `等待审批 ${perm.command ?? perm.title}`);
  }

  private lastPlan(threadId: string): PlanStep[] | undefined {
    const evs = this.events.get(threadId) ?? [];
    for (let i = evs.length - 1; i >= 0; i--) {
      const e = evs[i];
      if (e.kind === "plan") return e.payload.steps;
    }
    return undefined;
  }

  private async runTests(ctx: TurnCtx, threadId: string, command: string) {
    const t = this.thread(threadId);
    const callId = uid("call");
    const started = Date.now();
    this.setStatus(threadId, "working", `running ${command}`);
    this.emitEvent(threadId, "tool_call", { callId, toolName: "Bash", source: "native", summary: `运行 ${command}`, command });
    await this.streamTool(ctx, threadId, callId, F.GO_TEST_LINES);
    this.emitEvent(threadId, "tool_result", { callId, toolName: "Bash", source: "native", ok: true, output: F.GO_TEST_LINES.join("\n"), durationMs: Date.now() - started });
    const steps = this.lastPlan(threadId);
    if (steps && steps.some((s) => s.status !== "done")) {
      await ctx.wait(250);
      this.emitEvent(threadId, "plan", { title: "修复计划", steps: steps.map((s) => ({ ...s, status: "done" as const })) });
    }
    await ctx.wait(300);
    const cp = this.makeCheckpoint(threadId, t.turnCount, `${command} 全部通过 · ${t.title}`);
    this.emitEvent(threadId, "checkpoint", { checkpoint: cp });
    this.nodesChanged();
    await ctx.wait(200);
    const n = this.cps.get(threadId)!.length;
    await this.stream(ctx, threadId, `✅ \`${command}\` 全部通过（7 个包 ok，2 个无测试文件）。已自动创建 **检查点 #${n}**（${cp.filesChanged} 个文件，+${cp.additions} −${cp.deletions}），可在右侧 Diff 面板审阅后 Stage / Commit & Push。`);
    this.setStatus(threadId, "idle", "turn complete");
  }

  private afterPermission(perm: PermissionRequest) {
    const threadId = perm.threadId;
    if (perm.decision === "deny") {
      void this.runTurn(threadId, async (ctx) => {
        await ctx.wait(350);
        await this.stream(ctx, threadId, `收到，已跳过 \`${perm.command ?? perm.title}\`。拒绝原因已记录：「${perm.reason || "未填写原因"}」。\n如需改为只运行 \`go test ./internal/pty/...\` 或先在 PTY 终端中手动验证，请告诉我。`);
        this.setStatus(threadId, "idle", "permission denied");
      });
      return;
    }
    if (perm.decision === "allow_always" && perm.command) this.allowAlways.add(perm.command.split(" ").slice(0, 2).join(" "));
    void this.runTurn(threadId, async (ctx) => {
      if (perm.decision === "allow_always") {
        this.emitEvent(threadId, "system", { message: `已将 \`${perm.command}\` 同类命令加入永久放行列表 (allow_always)` });
      }
      await ctx.wait(300);
      await this.runTests(ctx, threadId, perm.command ?? "go test ./...");
    });
  }

  private applyReviewEdit(w: WtState, path: string, line: number, comment: string): string {
    const content = w.files[path];
    if (content === undefined) throw new RpcCallError(JsonRpcErrorCode.NotFound, `${path} not found in worktree`);
    if (path.endsWith("bootstrap.go") && content.includes(F.BOOTSTRAP_START_ORIGINAL) && !content.includes("waitHealthy")) {
      let next = content.replace(F.BOOTSTRAP_START_ORIGINAL, F.BOOTSTRAP_START_FIXED);
      next = next.replace(/import \(([\s\S]*?)\n\)/, (_m, body: string) => `import (${body}\n\t"time"\n)`);
      next = next.trimEnd() + "\n" + F.BOOTSTRAP_WAIT_HELPER;
      w.files[path] = next;
      return "启动后轮询 `/healthz`（5 次线性退避），不再假设 nohup 一定成功";
    }
    const lines = content.split("\n");
    const idx = Math.min(Math.max(0, line), lines.length);
    const indent = (lines[Math.max(0, idx - 1)] ?? "").match(/^\s*/)?.[0] ?? "";
    const isMd = path.endsWith(".md");
    const note = isMd ? `> 评审修订：${comment}` : `${indent}// Review fix: ${comment.replace(/\n/g, " ")}`;
    lines.splice(idx, 0, note);
    w.files[path] = lines.join("\n");
    return `在 ${basename(path)}:${idx + 1} 处按评审意见修订`;
  }

  // --------------------------------------------------------------- PTY plumbing

  private shellHost: ShellHost = {
    files: (wtId) => this.wts.get(wtId)?.files,
    rootPath: (wtId) => this.wts.get(wtId)?.wt.path ?? "~",
    branch: (wtId) => this.wts.get(wtId)?.wt.branch ?? "main",
    gitStatus: (wtId) => {
      const w = this.wts.get(wtId);
      if (!w) return [];
      return this.diffMaps(w.base, w.files).files.map((f) => {
        const st = w.staged.has(f.path) ? "\x1b[32m" : "\x1b[31m";
        const label = f.status === "added" ? "new file:  " : f.status === "deleted" ? "deleted:   " : "modified:  ";
        return `\t${st}${label} ${f.path}\x1b[0m${w.staged.has(f.path) ? " (staged)" : ""}`;
      });
    },
    diffStat: (wtId) => {
      const w = this.wts.get(wtId);
      if (!w) return [];
      const d = this.diffMaps(w.base, w.files);
      return [
        ...d.files.map((f) => ` ${f.path.padEnd(42)} | ${String(f.additions + f.deletions).padStart(3)} \x1b[32m${"+".repeat(Math.min(20, f.additions))}\x1b[31m${"-".repeat(Math.min(20, f.deletions))}\x1b[0m`),
        ` ${d.files.length} files changed, ${d.totalAdditions} insertions(+), ${d.totalDeletions} deletions(-)`,
      ];
    },
    gitLog: (wtId) => (this.wts.get(wtId)?.log ?? []).map((l) => `\x1b[33m${l.slice(0, 7)}\x1b[0m${l.slice(7)}`),
    hostLabel: (targetId) => this.nodes.find((n) => n.id === targetId)?.host.replace(/^.*@/, "").replace(/\.ts\.net$/, "") ?? targetId,
    agentPrompt: (threadId, text) => {
      void this.call("thread.prompt", { threadId, text, mode: "execute" });
    },
    agentDecision: (threadId, key) => {
      const pending = [...this.perms.values()].find((p) => p.threadId === threadId && p.status === "pending");
      if (!pending) return false;
      const decision = key === "y" ? "allow_once" : key === "a" ? "allow_always" : "deny";
      void this.call("permission.resolve", { permissionId: pending.id, decision, reason: decision === "deny" ? "在 Raw CLI 中拒绝" : undefined });
      return true;
    },
    agentTranscript: (threadId) => (this.events.get(threadId) ?? []).flatMap((e) => this.formatForCli(e)),
    agentProvider: (threadId) => this.threads.get(threadId)?.provider ?? "agent",
  };

  private formatForCli(e: ThreadEvent): string[] {
    const g = "\x1b[90m";
    const r = "\x1b[0m";
    switch (e.kind) {
      case "user_message":
        return ["", `\x1b[38;5;141m❯\x1b[0m \x1b[1m${e.payload.text}\x1b[0m`];
      case "reasoning":
        return [`${g}✻ Thinking… ${e.payload.summary} (${(e.payload.durationMs / 1000).toFixed(1)}s)${r}`];
      case "tool_call":
        return [`\x1b[38;5;117m●\x1b[0m ${e.payload.toolName}(${e.payload.command ?? e.payload.filePath ?? e.payload.summary})`];
      case "tool_result":
        return [`${g}  ⎿  ${e.payload.ok ? "\x1b[32m✓\x1b[90m" : "\x1b[31m✗\x1b[90m"} ${e.payload.output.split("\n")[0].slice(0, 80)}${e.payload.durationMs ? ` · ${e.payload.durationMs}ms` : ""}${r}`];
      case "assistant_message":
        return ["", ...e.payload.text.split("\n").map((l) => `  ${l.replace(/\*\*/g, "")}`)];
      case "plan":
        return [`${g}☐ ${e.payload.title}${r}`, ...e.payload.steps.map((s) => `  ${s.status === "done" ? "\x1b[32m☒\x1b[0m" : s.status === "in_progress" ? "\x1b[38;5;117m◐\x1b[0m" : "☐"} ${s.title}`)];
      case "permission_requested":
        if (e.payload.permission.status !== "pending") return [];
        return [
          "",
          `\x1b[33m╭─ 需要审批 · Permission required ─────────────╮\x1b[0m`,
          `\x1b[33m│\x1b[0m  $ ${e.payload.permission.command ?? e.payload.permission.title}`,
          `\x1b[33m│\x1b[0m  [y] 允许本次   [a] 同类永久放行   [n] 拒绝`,
          `\x1b[33m╰──────────────────────────────────────────────╯\x1b[0m`,
        ];
      case "permission_resolved":
        return [`${g}  ⎿  ${e.payload.permission.decision}${e.payload.permission.reason ? ` · ${e.payload.permission.reason}` : ""}${r}`];
      case "checkpoint":
        return [`\x1b[38;5;141m◇ Checkpoint · turn ${e.payload.checkpoint.turn} · ${e.payload.checkpoint.commitSha.slice(0, 7)} · +${e.payload.checkpoint.additions} −${e.payload.checkpoint.deletions}\x1b[0m`];
      case "handoff":
        return [`${g}⇄ Handoff ${e.payload.fromProvider} → ${e.payload.toProvider}${r}`];
      case "system":
        return [`${g}${e.payload.message}${r}`];
      case "error":
        return [`\x1b[31m✗ ${e.payload.message}\x1b[0m`];
      default:
        return [];
    }
  }

  private mirrorToAgentPty(threadId: string, ev: ThreadEvent) {
    const sid = this.agentPty.get(threadId);
    if (!sid) return;
    const pty = this.ptys.get(sid);
    if (!pty || pty.info.status === "exited") return;
    if (ev.kind === "assistant_delta") {
      if (ev.payload.messageId.startsWith("call-") && ev.payload.delta) {
        pty.agentEcho(ev.payload.delta.trimEnd().split("\n").map((l) => `\x1b[90m     ${l}\x1b[0m`));
      }
      return;
    }
    const lines = this.formatForCli(ev);
    if (lines.length) pty.agentEcho(lines);
  }

  private spawnPty(p: { worktreeId?: string; targetId: string; title: string; shell: string; cwd: string; cols?: number; rows?: number }, mode: "shell" | "agent" = "shell", threadId?: string): MockPtySession {
    const info: PtySession = {
      id: uid("pty"),
      worktreeId: p.worktreeId,
      targetId: p.targetId,
      title: p.title,
      shell: p.shell,
      cwd: p.cwd,
      cols: p.cols ?? 100,
      rows: p.rows ?? 30,
      pid: Math.floor(rand(20000, 90000)),
      status: "running",
      attachedClients: 0,
      bufferBytes: 0,
      createdAt: now(),
    };
    const session = new MockPtySession(
      info,
      this.shellHost,
      (sessionId, dataBase64, seq) => this.push("pty.output", { sessionId, dataBase64, seq }, false),
      (sessionId, exitCode) => this.push("pty.exit", { sessionId, exitCode, exitedAt: now() }),
      mode,
      threadId,
    );
    this.ptys.set(info.id, session);
    return session;
  }

  private telemetry(nodeId: string): NodeTelemetry {
    const n = this.nodes.find((x) => x.id === nodeId);
    const threads = [...this.threads.values()];
    return {
      nodeId,
      cpuPercent: n?.cpuPercent ?? 20,
      memoryUsedBytes: Math.round(((n?.memoryPercent ?? 40) / 100) * 64 * 2 ** 30),
      memoryTotalBytes: 64 * 2 ** 30,
      goroutines: 148,
      rttMs: n?.rttMs,
      activePtys: [...this.ptys.values()].filter((p) => p.info.status === "running").length,
      activeThreads: threads.filter((t) => t.status === "working").length,
      blockedThreads: threads.filter((t) => t.status === "blocked").length,
      pendingPermissions: [...this.perms.values()].filter((p) => p.status === "pending").length,
      worktreeCount: this.wts.size,
      collectedAt: now(),
    };
  }

  private nodeInfo(): NodeInfo {
    return {
      id: "mac-studio",
      name: "Mac Studio",
      hostname: "mac-studio",
      os: "darwin",
      arch: "arm64",
      version: "0.1.0",
      commit: "mock",
      protocolVersion: PROTOCOL_VERSION,
      mode: "tailscale",
      listenAddr: "127.0.0.1:7420",
      tsnetUrl: "https://mac-studio.ts.net",
      startedAt: this.startedAt,
      uptimeSec: Math.round((Date.now() - Date.parse(this.startedAt)) / 1000),
      capabilities: { tsnet: true, ssh: true, pty: true, gitWorktree: true, acp: true, p2p: false, apiProfiles: true },
    };
  }

  private gitStatus(w: WtState): GitStatusResult {
    const d = this.diffMaps(w.base, w.files);
    const files: GitFileStatus[] = d.files.map((f) => {
      const code = f.status === "added" ? "A" : f.status === "deleted" ? "D" : "M";
      const staged = w.staged.has(f.path);
      return {
        path: f.path,
        indexStatus: staged ? code : f.status === "added" ? "?" : " ",
        worktreeStatus: staged ? " " : f.status === "added" ? "?" : code,
        staged,
        additions: f.additions,
        deletions: f.deletions,
      };
    });
    return { worktreeId: w.wt.id, branch: w.wt.branch, headSha: sha().slice(0, 12), upstream: w.wt.isMain ? "origin/main" : undefined, ahead: w.wt.ahead, behind: w.wt.behind, clean: files.length === 0, files };
  }

  private draftCommit(w: WtState): { subject: string; body: string } {
    const d = this.diffMaps(w.base, w.files);
    const paths = d.files.map((f) => f.path);
    if (paths.some((p) => p.includes("conpty"))) {
      return {
        subject: "fix(pty): guard ConPTY Resize against concurrent Close",
        body: "Resize raced with Close when xterm.js fit events arrived during process exit,\ncalling ResizePseudoConsole on a released HPCON (0xc0000005).\n\n- protect hpc/closed with a mutex and return ErrClosed after Close\n- close the pseudo console before its pipes\n- clamp dimensions to int16\n- add a 64-way concurrent regression test",
      };
    }
    if (paths.some((p) => p.includes("ssh/"))) {
      return {
        subject: "feat(ssh): auto-bootstrap remote proverd with sha256 verification",
        body: "- normalize uname output to GOOS/GOARCH with a PowerShell fallback\n- upload versioned proverd builds to ~/.prover/bin/<version>/\n- skip uploads when the remote checksum matches; --force-upgrade overrides\n- wait for /healthz before reporting success\n- document Auto-Bootstrap in docs/ssh.md",
      };
    }
    return { subject: `chore: update ${paths.length} file${paths.length === 1 ? "" : "s"}`, body: paths.map((p) => `- ${p}`).join("\n") };
  }

  private listDir(w: WtState, dir: string) {
    const prefix = dir ? dir.replace(/\/$/, "") + "/" : "";
    const seen = new Map<string, { path: string; name: string; isDir: boolean; size: number; modTime: string }>();
    for (const [p, content] of Object.entries(w.files)) {
      if (!p.startsWith(prefix)) continue;
      const [head, ...rest] = p.slice(prefix.length).split("/");
      const full = prefix + head;
      if (!seen.has(full)) seen.set(full, { path: full, name: head, isDir: rest.length > 0, size: rest.length > 0 ? 0 : new TextEncoder().encode(content).length, modTime: w.wt.createdAt });
    }
    return [...seen.values()].sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
  }

  // ------------------------------------------------------------------ RPC API

  async callAll<M extends RpcMethodName>(method: M, params: RpcParams<M>) {
    const result = await this.call(method, params);
    return [{ nodeId: "mac-studio", result }];
  }

  async call<M extends RpcMethodName>(method: M, params: RpcParams<M>, _opts?: CallOptions): Promise<RpcResult<M>> {
    await sleep(rand(15, 55));
    return this.handle(method, params) as RpcResult<M>;
  }

  private handle(method: RpcMethodName, rawParams: unknown): unknown {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const p = (rawParams ?? {}) as any;
    switch (method) {
      case "sync.hello":
        return { node: this.nodeInfo(), latestEventId: this.eventId, missedEvents: [], truncated: false } satisfies RpcResult<"sync.hello">;
      case "sync.replay":
        return { events: [], latestEventId: this.eventId, hasMore: false } satisfies RpcResult<"sync.replay">;
      case "node.info":
        return this.nodeInfo();
      case "node.telemetry":
        return this.telemetry("mac-studio");
      case "ssh.listTargets":
        return { targets: this.ssh.map((s) => ({ ...s })) } satisfies RpcResult<"ssh.listTargets">;
      case "ssh.upsertTarget": {
        const q = p as RpcParams<"ssh.upsertTarget">;
        const existing = this.ssh.find((s) => s.id === q.id);
        const target: SshTargetConfig = { ...(existing ?? { id: uid("ssh"), source: "manual" as const, status: "offline" as const }), name: q.name, host: q.host, hostname: q.hostname, user: q.user, port: q.port ?? 22, identityFile: q.identityFile, proxyJump: q.proxyJump, controlMaster: q.controlMaster ?? true, autoBootstrap: q.autoBootstrap ?? false, remoteBinPath: q.remoteBinPath, updatedAt: now() };
        this.ssh = [...this.ssh.filter((s) => s.id !== target.id), target];
        return { target };
      }
      case "ssh.deleteTarget":
        this.ssh = this.ssh.filter((s) => s.id !== p.id);
        this.nodes = this.nodes.filter((n) => n.id !== p.id);
        this.nodesChanged();
        return { deleted: true };
      case "ssh.connect": {
        const target = this.ssh.find((s) => s.id === p.targetId);
        if (!target) throw new RpcCallError(JsonRpcErrorCode.NotFound, "ssh target not found");
        target.status = "online";
        target.rttMs = target.rttMs ?? 64;
        return { target, connected: true, rttMs: target.rttMs, remoteUrl: "http://127.0.0.1:17420" };
      }
      case "ssh.bootstrap":
        return { targetId: p.targetId, remoteOs: "linux", remoteArch: "amd64", remoteBinPath: "~/.prover/bin/0.1.0/proverd", version: "0.1.0", started: true, logs: ["uname -sm → Linux x86_64", "sha256 match · upload skipped", "proverd started (pid 4182)"] };
      case "ssh.manageRemote":
        return { targetId: p.targetId, action: p.action, ok: true, version: "0.1.0", running: p.action !== "stop", output: p.action === "status" ? "proverd 0.1.0 running · pid 4182 · uptime 3h12m" : `${p.action}: ok` };
      case "port.forward": {
        const fw: PortForward = { id: uid("pf"), targetId: p.targetId ?? "mac-studio", worktreeId: p.worktreeId, remoteHost: p.remoteHost ?? "127.0.0.1", remotePort: p.remotePort, localPort: p.localPort ?? p.remotePort + 10000, proxyUrl: `http://127.0.0.1:${p.localPort ?? p.remotePort + 10000}/`, label: p.label, autoDetected: false, status: "active", createdAt: now() };
        this.ports.push(fw);
        return { forward: fw };
      }
      case "port.list":
        return { forwards: this.ports.filter((f) => (!p.worktreeId || f.worktreeId === p.worktreeId) && (!p.targetId || f.targetId === p.targetId)) };
      case "port.unforward":
        this.ports = this.ports.filter((f) => f.id !== p.id);
        return { closed: true };
      case "repo.list":
        return { repositories: this.repos };
      case "repo.add": {
        const repo: Repository = { id: uid("repo"), name: p.name ?? basename(p.path), path: p.path, defaultBranch: "main", addedAt: now() };
        this.repos.push(repo);
        const files = F.mainFiles();
        this.wts.set(`wt-${repo.id}`, { wt: { id: `wt-${repo.id}`, repoId: repo.id, name: "main", branch: "main", baseBranch: "main", path: repo.path, targetId: "mac-studio", isMain: true, status: "ready", ahead: 0, behind: 0, additions: 0, deletions: 0, createdAt: now() }, base: clone(files), files: clone(files), staged: new Set(), log: ["0000000 initial import"] });
        return { repository: repo };
      }
      case "repo.remove":
        this.repos = this.repos.filter((r) => r.id !== p.id);
        return { removed: true };
      case "worktree.list":
        return { worktrees: [...this.wts.values()].map((w) => ({ ...w.wt })).filter((w) => !p.repoId || w.repoId === p.repoId) };
      case "worktree.create": {
        const q = p as RpcParams<"worktree.create">;
        const repo = this.repos.find((r) => r.id === q.repoId);
        if (!repo) throw new RpcCallError(JsonRpcErrorCode.NotFound, "repository not found");
        const name = q.name || q.branch.replace(/^wt\//, "").replace(/[^\w.-]+/g, "-");
        if ([...this.wts.values()].some((w) => w.wt.branch === q.branch)) throw new RpcCallError(JsonRpcErrorCode.Conflict, `branch ${q.branch} already checked out`);
        const targetId = q.targetId ?? "mac-studio";
        const root = targetId === "mac-studio" ? repo.path : targetId === "ubuntu-4090" ? "/home/dev/prover" : `/srv/${repo.name}`;
        const mainWt = [...this.wts.values()].find((w) => w.wt.repoId === repo.id && w.wt.isMain);
        const files = clone(mainWt?.base ?? F.mainFiles());
        const wt: Worktree = { id: uid("wt"), repoId: repo.id, name, branch: q.branch, baseBranch: q.baseBranch ?? repo.defaultBranch, path: `${root}/.worktrees/${name}`, targetId, isMain: false, status: "ready", ahead: 0, behind: 0, additions: 0, deletions: 0, createdAt: now(), sharedLinks: [{ relativePath: "node_modules", sourcePath: `${root}/node_modules`, linkPath: `${root}/.worktrees/${name}/node_modules`, kind: "symlink" }] };
        this.wts.set(wt.id, { wt, base: clone(files), files, staged: new Set(), log: [...(mainWt?.log ?? [])] });
        return { worktree: wt, setupLogs: [`git worktree add -b ${q.branch} ${wt.path} ${wt.baseBranch}`, `ln -s ${root}/node_modules → .worktrees/${name}/node_modules (sharedDirectories)`, ...(q.runSetupCommands ? ["go mod download", "✓ setup complete"] : [])] };
      }
      case "worktree.remove": {
        this.wts.delete(p.worktreeId);
        for (const t of [...this.threads.values()]) if (t.worktreeId === p.worktreeId) this.threads.delete(t.id);
        this.nodesChanged();
        return { removed: true };
      }
      case "git.status":
        return this.gitStatus(this.wt(p.worktreeId));
      case "git.diff": {
        const w = this.wt(p.worktreeId);
        const filter = (path: string) => (!p.path || path === p.path) && (p.staged === undefined || w.staged.has(path) === p.staged);
        const d = this.diffMaps(w.base, w.files, filter);
        return { worktreeId: w.wt.id, baseRef: w.wt.baseBranch, staged: !!p.staged, ...d } satisfies GitDiffResult;
      }
      case "git.stage": {
        const w = this.wt(p.worktreeId);
        const changed = this.diffMaps(w.base, w.files).files.map((f) => f.path);
        const targets: string[] = p.all ? changed : (p.paths ?? []);
        for (const t of targets) {
          if (p.unstage) w.staged.delete(t);
          else w.staged.add(t);
        }
        return this.gitStatus(w);
      }
      case "git.unstage": {
        const w = this.wt(p.worktreeId);
        const targets: string[] = p.all ? [...w.staged] : (p.paths ?? []);
        for (const t of targets) w.staged.delete(t);
        return this.gitStatus(w);
      }
      case "provider.listProfiles":
        return { profiles: this.profiles.map((x) => ({ ...x })) };
      case "provider.upsertProfile": {
        const q = p as RpcParams<"provider.upsertProfile">;
        const existing = q.id ? this.profiles.find((x) => x.id === q.id) : undefined;
        const rawKey = (q.apiKey ?? "").trim();
        const masked =
          rawKey.startsWith("${") && rawKey.endsWith("}")
            ? rawKey
            : rawKey.length > 6
              ? `${rawKey.slice(0, 3)}••••••${rawKey.slice(-4)}`
              : rawKey
                ? "••••••"
                : existing?.apiKeyMasked ?? "";
        const profile: ApiProfile = {
          id: existing?.id ?? uid("prof"),
          name: q.name,
          protocol: q.protocol as ApiProfileProtocol,
          baseUrl: q.baseUrl,
          apiKeyMasked: masked,
          hasApiKey: Boolean(rawKey || existing?.hasApiKey),
          model: q.model,
          maxTokens: q.maxTokens ?? existing?.maxTokens ?? 8192,
          contextWindow: q.contextWindow ?? existing?.contextWindow ?? 128000,
          cliPassthrough: q.cliPassthrough ?? existing?.cliPassthrough ?? false,
          createdAt: existing?.createdAt ?? now(),
          updatedAt: now(),
        };
        this.profiles = [...this.profiles.filter((x) => x.id !== profile.id), profile];
        return { profile };
      }
      case "provider.deleteProfile":
        this.profiles = this.profiles.filter((x) => x.id !== p.id);
        return { deleted: true };
      case "provider.testProfile": {
        const prof = p.id ? this.profiles.find((x) => x.id === p.id) : undefined;
        const model = p.model || prof?.model || "gpt-5-codex";
        return {
          ok: true,
          rttMs: Math.round(rand(42, 165)),
          statusCode: 200,
          model,
          message: `Connected to ${p.baseUrl || prof?.baseUrl || "endpoint"} · HTTP 200 OK`,
        };
      }
      case "coord.device.list":
        return { devices: this.coordDevices.map((d) => ({ ...d })) };
      case "coord.device.revoke": {
        let found = false;
        this.coordDevices = this.coordDevices.map((d) => {
          if (d.deviceId === p.deviceId) {
            found = true;
            return { ...d, revoked: true };
          }
          return d;
        });
        return { revoked: found };
      }
      case "coord.token.create": {
        const tok: CoordPairingToken = {
          token: `ptk_${sha().slice(0, 24)}`,
          role: p.role === "client" ? "client" : "host",
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        };
        return { pairingToken: tok };
      }
      case "git.commit": {
        const w = this.wt(p.worktreeId);
        const staged = [...w.staged];
        if (staged.length === 0) throw new RpcCallError(JsonRpcErrorCode.GitError, "nothing added to commit (use Stage first)");
        for (const path of staged) {
          if (w.files[path] === undefined) delete w.base[path];
          else w.base[path] = w.files[path];
        }
        w.staged.clear();
        const commitSha = sha();
        const subject = String(p.message).split("\n")[0];
        w.log.unshift(`${commitSha.slice(0, 7)} ${subject}`);
        w.wt.ahead += 1;
        this.fsChanged(w.wt.id, staged);
        return { commitSha, summary: `[${w.wt.branch} ${commitSha.slice(0, 7)}] ${subject}\n ${staged.length} file(s) changed` };
      }
      case "git.draftCommit":
        return this.draftCommit(this.wt(p.worktreeId));
      case "git.push": {
        const w = this.wt(p.worktreeId);
        const ahead = w.wt.ahead;
        w.wt.ahead = 0;
        return { pushed: true, output: `Enumerating objects: ${ahead * 7 + 5}, done.\nWriting objects: 100% (${ahead * 4 + 3}/${ahead * 4 + 3}), 2.31 KiB | 2.31 MiB/s, done.\nTo github.com:prism-rover/prover.git\n * [new branch]      ${w.wt.branch} -> ${w.wt.branch}\nbranch '${w.wt.branch}' set up to track 'origin/${w.wt.branch}'.` };
      }
      case "fs.listTree":
        return { entries: this.listDir(this.wt(p.worktreeId), p.path ?? "") };
      case "fs.readFile": {
        const w = this.wt(p.worktreeId);
        const content = w.files[p.path];
        if (content === undefined) throw new RpcCallError(JsonRpcErrorCode.FilesystemError, `${p.path}: no such file`);
        return { path: p.path, content, encoding: "utf-8", size: content.length };
      }
      case "fs.writeFile": {
        const w = this.wt(p.worktreeId);
        const content = p.encoding === "base64" ? b64ToUtf8(p.content) : p.content;
        w.files[p.path] = content;
        w.staged.delete(p.path);
        this.fsChanged(w.wt.id, [p.path]);
        return { path: p.path, bytesWritten: new TextEncoder().encode(content).length };
      }
      case "checkpoint.list":
        return { checkpoints: [...(this.cps.get(p.threadId) ?? [])] };
      case "checkpoint.diff": {
        for (const [threadId, list] of this.cps) {
          const idx = list.findIndex((c) => c.id === p.checkpointId);
          if (idx < 0) continue;
          const t = this.thread(threadId);
          const w = this.wt(t.worktreeId);
          const prev = idx > 0 ? this.snaps.get(list[idx - 1].id)!.files : w.base;
          const d = this.diffMaps(prev, this.snaps.get(list[idx].id)!.files);
          return { worktreeId: w.wt.id, baseRef: idx > 0 ? list[idx - 1].commitSha.slice(0, 7) : w.wt.baseBranch, staged: false, ...d } satisfies GitDiffResult;
        }
        throw new RpcCallError(JsonRpcErrorCode.NotFound, "checkpoint not found");
      }
      case "checkpoint.rollback": {
        const t = this.thread(p.threadId);
        const list = this.cps.get(t.id)!;
        const idx = list.findIndex((c) => c.id === p.checkpointId);
        if (idx < 0) throw new RpcCallError(JsonRpcErrorCode.NotFound, "checkpoint not found");
        this.aborts.get(t.id)?.abort();
        const cp = list[idx];
        const snap = this.snaps.get(cp.id)!;
        const w = this.wt(t.worktreeId);
        const touched = [...new Set([...Object.keys(w.files), ...Object.keys(snap.files)])];
        w.files = clone(snap.files);
        w.staged.clear();
        if (p.truncateConversation !== false) this.events.set(t.id, this.events.get(t.id)!.slice(0, snap.eventCount));
        for (const later of list.slice(idx + 1)) this.snaps.delete(later.id);
        this.cps.set(t.id, list.slice(0, idx + 1));
        for (const perm of [...this.perms.values()]) if (perm.threadId === t.id && perm.status === "pending") this.perms.delete(perm.id);
        t.turnCount = cp.turn;
        t.status = "idle";
        this.fsChanged(w.wt.id, touched);
        setTimeout(() => this.emitEvent(t.id, "system", { message: `↺ 已回滚到检查点 #${idx + 1}（turn ${cp.turn} · ${cp.commitSha.slice(0, 7)}），之后的对话与文件改动已撤销` }), 30);
        this.nodesChanged();
        return { rolledBack: true, checkpoint: cp, restoredTurn: cp.turn };
      }
      case "pty.create": {
        const q = p as RpcParams<"pty.create">;
        const w = q.worktreeId ? this.wts.get(q.worktreeId) : undefined;
        const targetId = q.targetId ?? w?.wt.targetId ?? "mac-studio";
        const isMac = targetId === "mac-studio";
        const s = this.spawnPty({ worktreeId: q.worktreeId, targetId, title: q.title ?? (w ? `Shell · ${w.wt.name}` : `Shell · ${targetId}`), shell: q.shell ?? (isMac ? "/bin/zsh" : "/bin/bash"), cwd: q.cwd ?? w?.wt.path ?? (isMac ? "/Users/dev" : "/home/dev"), cols: q.cols, rows: q.rows });
        return { session: { ...s.info } };
      }
      case "pty.list":
        return { sessions: [...this.ptys.values()].filter((s) => s.mode === "shell" && (!p.worktreeId || s.info.worktreeId === p.worktreeId)).map((s) => ({ ...s.info })) };
      case "pty.attach": {
        const s = this.ptys.get(p.sessionId);
        if (!s) throw new RpcCallError(JsonRpcErrorCode.PtyError, `pty ${p.sessionId} not found`);
        s.info.attachedClients += 1;
        const snap = s.snapshot();
        return { session: { ...s.info }, snapshotBase64: utf8ToB64(snap.data), seq: snap.seq, droppedBytes: 0 };
      }
      case "pty.detach": {
        const s = this.ptys.get(p.sessionId);
        if (s) s.info.attachedClients = Math.max(0, s.info.attachedClients - 1);
        return { detached: true };
      }
      case "pty.input": {
        const s = this.ptys.get(p.sessionId);
        if (!s) throw new RpcCallError(JsonRpcErrorCode.PtyError, `pty ${p.sessionId} not found`);
        const data: string = p.data ?? (p.dataBase64 ? b64ToUtf8(p.dataBase64) : "");
        s.input(data);
        return { bytesWritten: data.length };
      }
      case "pty.resize": {
        const s = this.ptys.get(p.sessionId);
        s?.resize(p.cols, p.rows);
        return { cols: p.cols, rows: p.rows };
      }
      case "pty.kill": {
        const s = this.ptys.get(p.sessionId);
        s?.kill(p.signal === "SIGKILL" ? 137 : 130);
        this.ptys.delete(p.sessionId);
        for (const [tid, sid] of this.agentPty) if (sid === p.sessionId) this.agentPty.delete(tid);
        return { killed: true };
      }
      case "thread.create": {
        const q = p as RpcParams<"thread.create">;
        const w = this.wt(q.worktreeId);
        const t: Thread = { id: uid("th"), worktreeId: w.wt.id, repoId: w.wt.repoId, targetId: w.wt.targetId, title: q.title || `${PROVIDER_LABEL[q.provider]} · ${w.wt.name}`, provider: q.provider, model: q.model || MODELS[q.provider], status: "idle", viewMode: q.viewMode ?? "chat", policy: q.policy ?? "supervised", turnCount: 0, additions: w.wt.additions, deletions: w.wt.deletions, inputTokens: 0, outputTokens: 0, createdAt: now(), updatedAt: now() };
        this.threads.set(t.id, t);
        this.events.set(t.id, []);
        this.cps.set(t.id, []);
        this.emitEvent(t.id, "system", { message: `Thread 已创建 · ${PROVIDER_LABEL[t.provider]} (${t.model}) · ${t.policy} · ${w.wt.branch}` });
        this.nodesChanged();
        return { thread: { ...t } };
      }
      case "thread.list":
        return { threads: [...this.threads.values()].filter((t) => (!p.worktreeId || t.worktreeId === p.worktreeId) && (!p.repoId || t.repoId === p.repoId)).map((t) => ({ ...t })) };
      case "thread.get": {
        const t = this.thread(p.threadId);
        return { thread: { ...t }, events: [...this.events.get(t.id)!], checkpoints: [...this.cps.get(t.id)!], pendingPermissions: [...this.perms.values()].filter((x) => x.threadId === t.id && x.status === "pending") };
      }
      case "thread.events": {
        const evs = this.events.get(p.threadId) ?? [];
        const after = evs.filter((e) => (e.eventId ?? 0) > (p.afterEventId ?? 0));
        return { events: p.limit ? after.slice(0, p.limit) : after };
      }
      case "thread.prompt":
        return this.prompt(p as RpcParams<"thread.prompt">);
      case "thread.cancel": {
        const ac = this.aborts.get(p.threadId);
        if (ac) ac.abort();
        return { cancelled: !!ac };
      }
      case "thread.setViewMode": {
        const t = this.thread(p.threadId);
        t.viewMode = p.viewMode;
        if (p.viewMode === "raw_cli") {
          let sid = this.agentPty.get(t.id);
          if (!sid || !this.ptys.has(sid) || this.ptys.get(sid)!.info.status === "exited") {
            const w = this.wt(t.worktreeId);
            const s = this.spawnPty({ worktreeId: w.wt.id, targetId: t.targetId, title: `${PROVIDER_LABEL[t.provider]} · Raw CLI`, shell: t.provider === "claude_code" ? "claude" : t.provider, cwd: w.wt.path }, "agent", t.id);
            sid = s.info.id;
            this.agentPty.set(t.id, sid);
          }
          t.ptySessionId = sid;
        }
        return { thread: { ...t }, ptySessionId: t.ptySessionId };
      }
      case "thread.setPolicy": {
        const t = this.thread(p.threadId);
        const label = { supervised: "Supervised", auto_edit: "Auto-Edit", full_access: "Full Access" }[p.policy as Thread["policy"]];
        t.policy = p.policy;
        this.emitEvent(t.id, "system", { message: `权限策略已切换为 ${label}` });
        return { thread: { ...t } };
      }
      case "thread.handoff": {
        const t = this.thread(p.threadId);
        const from = t.provider;
        const to = p.toProvider as AgentProvider;
        const evs = this.events.get(t.id)!;
        const users = evs.filter((e) => e.kind === "user_message").length;
        const cpN = this.cps.get(t.id)!.length;
        const summary = `交接摘要：${t.title}。共 ${t.turnCount} 轮 / ${users} 条用户指令，${cpN} 个检查点，当前改动 +${t.additions} −${t.deletions}（${this.wt(t.worktreeId).wt.branch}）。${p.instructions ? `附加指令：${p.instructions}` : "继续完成未完成的计划项。"}`;
        t.provider = to;
        t.model = p.toModel || MODELS[to];
        const sid = this.agentPty.get(t.id);
        if (sid) {
          this.ptys.get(sid)?.kill(0);
          this.ptys.delete(sid);
          this.agentPty.delete(t.id);
          t.ptySessionId = undefined;
          t.viewMode = "chat";
        }
        this.emitEvent(t.id, "handoff", { fromProvider: from, toProvider: to, toModel: t.model, summary });
        return { thread: { ...t }, handoffSummary: summary };
      }
      case "review.sendInlineComments":
        return this.inlineComments(p as RpcParams<"review.sendInlineComments">);
      case "permission.list": {
        const status = p.status ?? "pending";
        return { permissions: [...this.perms.values()].filter((x) => (!p.threadId || x.threadId === p.threadId) && (status === "all" || x.status === status)) };
      }
      case "permission.resolve": {
        const perm = this.perms.get(p.permissionId);
        if (!perm) throw new RpcCallError(JsonRpcErrorCode.NotFound, "permission not found");
        if (perm.status === "resolved") throw new RpcCallError(JsonRpcErrorCode.Conflict, "permission already resolved");
        perm.status = "resolved";
        perm.decision = p.decision;
        perm.reason = p.reason;
        perm.resolvedAt = now();
        // Reflect resolution on the original timeline event as well.
        for (const e of this.events.get(perm.threadId) ?? []) {
          if (e.kind === "permission_requested" && e.payload.permission.id === perm.id) e.payload.permission = { ...perm };
        }
        this.emitEvent(perm.threadId, "permission_resolved", { permission: { ...perm } });
        this.push("permission.resolved", { permission: { ...perm } });
        this.afterPermission(perm);
        this.nodesChanged();
        return { permission: { ...perm } };
      }
      default:
        throw new RpcCallError(JsonRpcErrorCode.MethodNotFound, `method ${method} not implemented by mock`);
    }
  }

  private prompt(q: RpcParams<"thread.prompt">): RpcResult<"thread.prompt"> {
    const t = this.thread(q.threadId);
    if (t.status === "blocked") {
      throw new RpcCallError(JsonRpcErrorCode.Conflict, "线程正在等待审批，请先处理审批卡片 / thread is blocked on a permission request");
    }
    t.turnCount += 1;
    const attachments: ContextAttachment[] | undefined = q.attachments?.length ? q.attachments : undefined;
    this.emitEvent(t.id, "user_message", { text: q.text, mode: q.mode, attachments });
    const w = this.wt(t.worktreeId);
    void this.runTurn(t.id, async (ctx) => {
      this.setStatus(t.id, "working", "processing prompt");
      await ctx.wait(500);
      const wantsQuota = /\b429\b|quota|额度耗尽|限流/i.test(q.text);
      if (wantsQuota) {
        this.setStatus(t.id, "quota_exhausted", "HTTP 429 rate_limit_error");
        this.emitEvent(t.id, "error", {
          code: "quota_exhausted",
          message: `${PROVIDER_LABEL[t.provider]} returned HTTP 429 (quota exhausted / rate limit). Switch seamlessly to another provider or local API Profile without losing worktree diff or checkpoints.`,
          recoverable: true,
          quotaExhausted: true,
          retryAfter: "15m",
          suggestedProviders: t.provider === "claude_code" ? ["codex", "api"] : ["claude_code", "api"],
        });
        return;
      }
      const wantsTest = /go test|跑.*测试|运行.*测试|\btest\b|测试/i.test(q.text);
      if (q.mode === "plan") {
        this.emitEvent(t.id, "reasoning", { summary: "拆解任务并评估影响范围", content: `分析 ${w.wt.branch} 上的 ${Object.keys(w.files).length} 个文件，确认改动边界与回归风险，生成只读计划（Plan 模式不会修改文件）。`, durationMs: Math.round(rand(2000, 5000)) });
        await ctx.wait(700);
        this.emitEvent(t.id, "plan", { title: "执行计划 (Plan)", steps: [{ id: uid("s"), title: `阅读相关代码 · ${q.text.slice(0, 24)}`, status: "pending" }, { id: uid("s"), title: "编写最小改动并保持向后兼容", status: "pending" }, { id: uid("s"), title: "补充单元测试", status: "pending" }, { id: uid("s"), title: "运行 go test ./... 并创建检查点", status: "pending" }] });
        await ctx.wait(300);
        await this.stream(ctx, t.id, "以上是执行计划。切换到 **Execute** 模式并发送「开始执行」，我会按步骤实施并在每轮结束时创建检查点。");
        this.setStatus(t.id, "idle", "plan ready");
        return;
      }
      this.emitEvent(t.id, "reasoning", { summary: wantsTest ? "需要运行测试验证改动" : "理解指令并检查工作区上下文", content: `工作区 ${w.wt.path}（${w.wt.branch}），当前改动 +${w.wt.additions} −${w.wt.deletions}。${attachments ? `附带上下文：${attachments.map((a) => a.label).join("、")}。` : ""}`, durationMs: Math.round(rand(1200, 4200)) });
      await ctx.wait(600);
      const fileAtt = attachments?.find((a) => a.type === "file" && a.path);
      if (fileAtt?.path) {
        const callId = uid("call");
        this.emitEvent(t.id, "tool_call", { callId, toolName: "Read", source: "native", summary: `读取 ${fileAtt.path}`, filePath: fileAtt.path, line: fileAtt.lineStart ?? 1 });
        await ctx.wait(400);
        this.emitEvent(t.id, "tool_result", { callId, toolName: "Read", source: "native", ok: true, output: `${(w.files[fileAtt.path] ?? "").split("\n").length} lines`, durationMs: 9, filePath: fileAtt.path });
      }
      if (wantsTest) {
        const key = "go test";
        if (t.policy === "full_access" || this.allowAlways.has(key)) {
          await this.runTests(ctx, t.id, "go test ./...");
        } else {
          this.requestPermission(t.id, { actionKind: "shell", title: "运行 Shell 命令", description: `${PROVIDER_LABEL[t.provider]} 请求在 ${w.wt.branch} 中执行测试`, command: "go test ./...", source: "native", toolName: "Bash" });
        }
        return;
      }
      const changed = this.diffMaps(w.base, w.files).files;
      await this.stream(
        ctx,
        t.id,
        `收到：「${q.text.length > 60 ? q.text.slice(0, 60) + "…" : q.text}」\n\n当前 \`${w.wt.branch}\` 有 ${changed.length} 个已修改文件${changed.length ? `（${changed.map((f) => `\`${basename(f.path)}\``).join("、")}）` : ""}。我已结合上下文完成分析：建议先在右侧 Diff 面板逐行审阅，点击任意代码行即可把精确的文件/行号/片段批注发给我直接修复；需要验证时发送「运行测试」。`,
      );
      this.setStatus(t.id, "idle", "turn complete");
    });
    return { turn: t.turnCount, accepted: true };
  }

  private inlineComments(q: RpcParams<"review.sendInlineComments">): RpcResult<"review.sendInlineComments"> {
    const t = this.thread(q.threadId);
    const w = this.wt(q.worktreeId);
    if (t.status === "blocked") throw new RpcCallError(JsonRpcErrorCode.Conflict, "线程正在等待审批 / thread is blocked");
    const first = q.comments[0];
    if (!first) throw new RpcCallError(JsonRpcErrorCode.InvalidParams, "comments cannot be empty");
    const created: InlineDiffComment[] = q.comments.map((c) => ({
      id: uid("rc"),
      threadId: t.id,
      worktreeId: w.wt.id,
      filePath: c.filePath,
      side: c.side,
      lineStart: c.lineStart,
      lineEnd: c.lineEnd,
      codeSnippet: c.codeSnippet,
      comment: c.comment,
      createdAt: now(),
    }));
    this.comments.push(...created);
    t.turnCount += 1;
    const label = `${basename(first.filePath)}:${first.lineStart}${first.lineEnd !== first.lineStart ? "-" + first.lineEnd : ""}`;
    this.emitEvent(t.id, "user_message", {
      text: created.map((c) => c.comment).join("\n"),
      mode: "execute",
      attachments: created.map((c) => ({
        type: "diff_comment" as const,
        label: `${basename(c.filePath)}:${c.lineStart}${c.lineEnd !== c.lineStart ? "-" + c.lineEnd : ""}`,
        path: c.filePath,
        lineStart: c.lineStart,
        lineEnd: c.lineEnd,
        snippet: c.codeSnippet,
        content: c.comment,
      })),
    });
    void this.runTurn(t.id, async (ctx) => {
      this.setStatus(t.id, "working", "addressing inline review");
      await ctx.wait(450);
      this.emitEvent(t.id, "reasoning", { summary: `分析 ${label} 的评审意见`, content: `评审片段：\n${first.codeSnippet}\n\n意见：${first.comment}\n\n定位到 ${first.filePath} 第 ${first.lineStart} 行（${first.side === "new" ? "新" : "旧"}版本），评估修复方式并保持现有错误包装风格。`, durationMs: Math.round(rand(1800, 3600)) });
      await ctx.wait(500);
      await this.stream(ctx, t.id, `好的，针对 \`${label}\` 的评审「${first.comment}」，我来直接修改并重新生成 Diff。`);
      const callId = uid("call");
      this.emitEvent(t.id, "tool_call", { callId, toolName: t.provider === "codex" ? "apply_patch" : "Edit", source: "native", summary: `编辑 ${first.filePath} · 处理行内评审`, filePath: first.filePath, line: first.lineStart });
      await ctx.wait(700);
      const before = w.files[first.filePath];
      const what = this.applyReviewEdit(w, first.filePath, first.lineStart, first.comment);
      const d = diffFile(first.filePath, before, w.files[first.filePath]);
      this.fsChanged(w.wt.id, [first.filePath]);
      this.emitEvent(t.id, "tool_result", { callId, toolName: t.provider === "codex" ? "apply_patch" : "Edit", source: "native", ok: true, output: `Applied patch to ${first.filePath} (+${d?.additions ?? 0} −${d?.deletions ?? 0})`, durationMs: 64, filePath: first.filePath });
      await ctx.wait(350);
      const cp = this.makeCheckpoint(t.id, t.turnCount, `行内评审修复 · ${label}`);
      this.emitEvent(t.id, "checkpoint", { checkpoint: cp });
      await ctx.wait(200);
      await this.stream(ctx, t.id, `已修复：${what}。已创建 **检查点 #${this.cps.get(t.id)!.length}**，Diff 面板已更新；如需撤销可在时间线中「回滚到此检查点」。`);
      this.setStatus(t.id, "idle", "review addressed");
    });
    return { inlineComments: created, turn: t.turnCount };
  }
}
