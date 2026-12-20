# PrismRover (`prover`) — Engineering Specification (`SPEC.md`)

> **文档用途**：本文件是 **PrismRover** 仓库的最高架构、功能与交互设计规范（Single Source of Truth），供人类开发者与 AI 编程助手共同遵循。任何模块实现、接口扩展与界面开发均不得违背本文档定义的安全红线与交互边界。

---

## 1. 产品定位、命名与核心边界

**PrismRover** 是一个面向 **Windows / macOS / Linux / Android** 四端原生客户端的远程开发与多 Coding Agent 编排工作台（基于 Tauri v2 封装 React 19 UI 渲染层；开发期保留 `vite dev` + `MockRoverTransport` 用于本地调试，**不再发布独立公网 Web/PWA 版**），以独立 Git Worktree 为任务隔离核心，将远端算力主机、持久化终端、代码审阅与多模型编程代理收口到一套高密度工程控制面中。

- **命名规范**：
  - 产品品牌：`PrismRover`
  - 仓库名与 CLI 命令：`prover`（全局配置目录：`~/.config/prism-rover/`，仓库级配置：`prover.yaml`）
  - 宿主机守护进程：`proverd`
  - 公网协调节点：`prover-coord`
- **第一版核心范围与明确边界（Strict Non-Goals）**：
  - **四端纯原生客户端收敛**：面向 Windows / macOS / Linux / Android 纯 Tauri v2 原生发布，取消 `proverd` 内置 `embed.FS` 托管公网 Web/PWA、Service Worker、PWA 清单及针对浏览器 Mixed-Content / 自签名 WSS 的妥协逻辑；客户端 Ed25519 私钥与钉扎证书指纹统一存于平台原生安全存储（Keychain / Credential Manager / Secret Service / Android Keystore），不依赖浏览器 IndexedDB。
  - **零业务中转红线**：严禁通过公网服务器中转业务数据（强制禁用 TURN / Relay，采用 Fail-Closed 策略）。
  - **无独立公网后台**：严禁在 `prover-coord` 上暴露独立公网 Admin 登录网页，统一由客户端内嵌管理抽屉 + VPS 本地 Unix Socket CLI 管理。
  - **轻量 SSH 边界**：内置 SSH 仅承担远程主机通道、临时终端与远端 `proverd` 自动引导（Tauri Rust 层使四端含 Android 均可直接发起轻量 SSH）；**不做**双栏图形 SFTP 管理器、**不做**多端私钥云同步、**不做**服务器硬件监控大盘。
  - **Agent 自动发现**由当前主机负责，支持 CLI、ACP、Pi RPC、内置 API 及本机自定义程序，见[助手接入说明](docs/agents.md)。

---

## 2. 安全红线与数据边界（物理分离）

严格实行 **控制面（Control Plane）与数据面（Data Plane）分离**：

| 维度 | 公网协调节点（`prover-coord`） | 端到端数据通道（`Client <-> proverd`） |
|---|---|---|
| **传输内容** | Citadel 身份校验、设备公钥目录、STUN 探测、加密 Trickle ICE/SDP 信令、零内容盲推送唤醒 | 仓库与 Worktree 列表、代码文件、Git Diff、行内批注、PTY/SSH 字节流、Agent 对话、审批明细、API Key 配置 |
| **持久化数据** | 仅存极简 `devices` 与 `pairing_tokens` 表；**0 项目信息、0 业务日志** | 宿主机本地 SQLite（事件溯源、Checkpoint）与 `0600` 凭据；客户端仅内存缓存业务态 |
| **信任验证** | Citadel 认证 + Ed25519 设备签名 | 本地持久化 ECDSA P-256 证书并钉扎对端 **SHA-256 指纹**（预留临期轮换与重新绑定机制，防 VPS 被攻破后的中间人劫持） |
| **故障策略** | 宕机不影响已建立的直连或 P2P 会话 | **强制 No-TURN（Fail-Closed）**：无虚拟网且 P2P 打洞失败时输出明确诊断，绝不降级中转 |

---

## 3. Monorepo 目录结构与技术栈

    prover/
    ├── SPEC.md                    # 本规范文档
    ├── packages/
    │   └── protocol/
    │       └── schema.ts          # 唯一事实来源：Coord 信令/管理 + P2P/直连 JSON-RPC 2.0 协议
    ├── apps/
    │   ├── daemon/                # Go 1.23+（零 CGO 强依赖，支持全平台单文件静态编译）
    │   │   ├── cmd/prover/        # 人类与 Agent 共用的 CLI 工具（支持 --json 机器输出）
    │   │   ├── cmd/proverd/       # 宿主机常驻引擎（纯控制面与数据面守护进程，无 Web 静态托管）
    │   │   ├── cmd/prover-coord/  # 公网极简协调节点（Citadel 认证 + 直连 UDP STUN + WSS 信令 + 本地 Unix Socket CLI）
    │   │   └── internal/
    │   │       ├── auth/          # Citadel Native 认证（OAuth2+PKCE / Introspect / ForwardAuth v2 HMAC / 自注册）+ 可选 OIDC/JWKS
    │   │       ├── coord/         # 设备公钥表、Ed25519 鉴权、Trickle ICE 信令、STUN、盲推送与限流
    │   │       ├── netroute/      # 多网卡发现与兼容层（LAN / Tailscale / ZeroTier / IPv6 / 可选 tsnet）
    │   │       ├── p2p/           # pion/webrtc/v4 纯 P2P 引擎、持久化 ECDSA P-256 指纹钉扎、No-TURN、DataChannel 路由
    │   │       ├── pty/           # 跨平台 PTY（Unix PTY + Windows ConPTY）+ 8 MiB Ring Buffer 保活
    │   │       ├── ssh/           # 轻量 SSH 通道（~/.ssh/config、连接复用、端口转发、远端自动引导）
    │   │       ├── git/           # Worktree、prover.yaml 依赖共享、File Watcher、Diff、审阅批注与隐藏 Checkpoint
    │   │       ├── agent/         # 主机助手注册表（CLI / ACP / Pi RPC / API）、双视图、审批、Handoff
    │   │       └── store/         # 纯 Go SQLite（modernc.org/sqlite）事件溯源与状态持久化
    │   ├── web/                   # React 19 + TypeScript + Vite + Tailwind + Zustand + xterm.js（Tauri v2 UI 渲染层）
    │   └── native/                # Tauri v2 四端原生应用（Win / macOS / Linux / Android，含 Rust 传输/安全存储/SSH/托盘桥接）
    └── docs/                      # Citadel 对接指南、VPS 零日志 Nginx/Caddy 与 Systemd 只读沙箱模板、四端构建指南

**核心依赖锁定**：
- **Go (`apps/daemon`)**：Go 1.23+，零 CGO；`pion/webrtc/v4`、`pion/stun/v3`、`golang.org/x/crypto/ssh`、`coder/websocket`、`modernc.org/sqlite`、`aymanbagabas/go-pty`、`spf13/cobra`。
- **Web UI 层 (`apps/web`)**：React 19、TypeScript、Tailwind CSS、`lucide-react`、Zustand、`@xterm/xterm`（含 fit/web-links 插件），通过 Tauri IPC 桥接 Rust 原生传输与存储层。
- **Native (`apps/native`)**：Tauri v2 四端原生外壳（Windows / macOS / Linux / Android），承载 Rust 直连 TLS 指纹校验、纯 P2P、轻量 SSH 与原生安全密钥存储。

---

## 4. 网络组网与 `prover-coord` 规范

### 4.1 `prover-coord`：接入现有 Citadel 与零日志运行
- **Citadel Native 认证集成（`internal/auth`）**：
  - 抽象可插拔 `AuthProvider`：以 **Citadel Native** 为一等默认实现——对接 Citadel `OAuth2 Authorization Code + PKCE (S256)`（`/oauth/authorize`、`/oauth/token`、`/api/v1/oauth/userinfo`，自动支持 Tauri 自定义 Scheme / Loopback 回调 CORS）、内网 Token 自省（`POST /internal/v1/auth/introspect` 校验 `cit_at_*` 与 `cit_pat_*`）、ForwardAuth v2 HMAC-SHA256 签名头校验（`X-Citadel-*` + `v2=` 规范串 + `±60s` 防重放）与启动非阻塞应用自注册（`POST /internal/v1/apps/register`）；同时保留通用 **OIDC / JWKS** 模式供非 Citadel 开源自部署选用（通过 `prover-coord.yaml` 切换，仓库内绝不硬编码私有域名或密钥）。
  - **人机解耦**：用户经 Citadel 登录并注册设备（提交设备本地生成的 **Ed25519 公钥**与持久化 **ECDSA P-256 证书 SHA-256 指纹**）后，日常设备心跳与信令直接走 Ed25519 签名鉴权，按 Citadel 用户标识（`owner_sub`）严格隔离名下设备；证书临期轮换由设备 Ed25519 私钥签名提交重新绑定。
- **极简存储与零日志**：
  - SQLite 仅含 `devices`（`device_id`, `owner_sub`, `alias`, `role`, `ed25519_pubkey`, `dtls_fingerprint`, `dtls_expires_at`, `advertised_endpoints`, `last_seen_at`, `revoked`）与 `pairing_tokens`（5 分钟过期、用后即毁）。
  - 进程内禁用业务负载与 HTTP Access Log 打印；前置反代默认提供 **Nginx 反代模板**（端口顺延监听 `127.0.0.1:8092`，显式 `access_log off;`）与独立 **Caddyfile** 模板，配合 Systemd 只读沙箱（`MemoryMax=128M`、`GOMEMLIMIT=96MiB`）适配 2 GB VPS。
- **内置直连 UDP STUN 与盲推送（硬性网络约束）**：
  - **Nginx 仅反代 TCP 443（HTTPS / WSS `/ws/signal` 与 `/api/v1/*`）；`prover-coord` 内置的 UDP STUN（默认 `UDP 3478`）必须直接监听宿主机公网网卡，严禁经由 Nginx UDP 转发或 Cloudflare Tunnel/橙云代理**，确保 STUN 准确读取客户端真实公网源 `IP:Port`；配置项将 `signaling_url`（WSS 域名）与 `stun_host:port`（直连灰云域名/公网 IP）显式分离。
  - 盲推送端点（`/api/v1/notify/blind`）：仅接收 `{"device_id": "...", "event_type": "approval_waiting"}`，通过可配置 Webhook（UnifiedPush / ntfy / FCM）唤醒 Android，客户端打开后经直连/P2P 从宿主机拉取真实审批明细。
- **双通道管理**：
  - **VPS 本地 CLI**：经 `/run/prover-coord.sock` 执行 `prover-coord status`、`device list|revoke`、`token create`、`reload`。
  - **客户端内嵌管理 API（`/api/v1/admin/*`）**：受 Citadel 管理员授权（`allow_admin == true` / `super_admin`）+ Ed25519 设备私钥双重签名保护。

### 4.2 多组网兼容、持久证书钉扎与纯 P2P 数据面（`netroute` + `p2p`）
- **零冲突网卡感知**：`proverd` 自动识别并标记 `lan`（RFC1918）、`tailscale`（`100.64.0.0/10`、`fd7a:115c:a1e0::/48` 及 MagicDNS，不抢占系统 `tailscaled`，`--tsnet` 仅作可选参数）、`zerotier`（`zt*` 虚拟网卡，不干扰 `zerotier-one`）、`ipv6`（公网原生 IPv6）。
- **持久化 ECDSA P-256 证书钉扎与轮换**：`proverd`（`0600` 本地文件）与 Tauri 四端原生客户端（平台安全存储）均持久化 ECDSA P-256 证书，支持临期自动轮换并通过 Ed25519 身份私钥向 `prover-coord` 重新签发新指纹。
- **两级极简多路径择优（`TransportResolver`，强制 No-TURN）**：
  1. **同局域网 / Tailscale / ZeroTier 直连优先**：由 Tauri Rust 底层直接向宿主机发起 TLS/WSS 直连并校验宿主机真实证书/公钥 SHA-256 指纹，无需 CA 域名证书，即使 `prover-coord` 离线亦可秒连；
  2. **跨公网纯 P2P（WebRTC DataChannel）**：经 `prover-coord` 交换加密 Trickle ICE/SDP，优先 IPv6 与直连 STUN 映射，强制校验钉扎 DTLS 指纹；建连成功后脱离 `prover-coord` 独立存活，严禁降级 TURN 中继。
  3. **SCTP 多通道隔离**：
     - `dc_control`（高优先级有序可靠）：JSON-RPC 2.0 控制面，永不被终端日志阻塞；
     - `dc_pty_<sessionId>`（二进制流）：PTY 与 SSH 原始字节流，带 `Seq` 断线重放；
     - `dc_port_<portId>`（二进制流）：远程 Dev Server 端口转发流量。

---

## 5. 宿主机核心功能模块详细规范（`proverd` & `prover`）

### 5.1 多仓库与 Git Worktree 隔离编排引擎（`internal/git`）
以 **Worktree** 作为所有开发任务与并行 Agent 的一等隔离单位，支持同一仓库同时开启多条互不干扰的任务分支（如并行模块开发或多模型同题竞速）：
- **仓库与 Worktree 全生命周期**：
  - 纳管本地或远端宿主机上的任意 Git 仓库，支持一键基于指定基础分支/Tag/Commit 执行 `git worktree add` 创建隔离工作区与命名分支。
  - 支持 Worktree 列表查询（附带实时脏状态、领先/落后提交数、增删行数统计 `+A -D`）、归档、安全清理（检测未提交变更防误删）以及异常退出后的孤儿 Worktree 探测与回收（`git worktree prune`）。
- **项目级 `prover.yaml` 工作区初始化与依赖共享**：
  - 创建新 Worktree 时自动读取仓库根目录的 `prover.yaml`：

        worktree:
          sharedDirectories:
            - node_modules
            - .cache
            - .venv
          setupCommands:
            - cp -n .env.example .env || true
          envPassthrough:
            - NODE_ENV
          ports:
            - 3000
            - 5173
          defaultAgent: claude_code

  - **跨平台目录共享**：将 `sharedDirectories` 从主工作区映射至新 Worktree，避免每个并行任务重复安装数 GB 依赖；Linux/macOS 使用符号链接（Symlink），Windows 自动降级为无需管理员权限的目录联接（Junction）。
  - **初始化钩子**：按顺序执行 `setupCommands`，并将执行日志实时流式推送给前端展示。
- **实时文件监听与轻量远端文件操作**：
  - 为每个活跃 Worktree 挂载防抖动文件监听器（File Watcher），工作区产生文件增删改时主动向客户端推送轻量变更通知，即时刷新文件树与 Diff 统计。
  - 提供安全的 Worktree 沙箱内文件读写接口（`fs.listTree`、`fs.readFile`、`fs.writeFile`、仅新建的 `fs.createFile`），严格校验路径逃逸（禁止越权访问 Worktree 根目录外文件），支持前端快速微调代码并实时落盘至远端宿主机。
- **完整代码审阅、行内批注与 Git 提交闭环**：
  - 提供结构化变更接口：支持未暂存（Unstaged）/ 已暂存（Staged）/ 相对基础分支（Branch Diff）/ 单轮检查点（Turn Diff）四种 Diff 对比模式，返回精确的文件状态（Added/Modified/Deleted/Renamed）与按行拆分的 Hunk 数据。
  - **行内审阅批注回传（Inline Review-to-Agent）**：接收前端针对任意文件、指定行号或代码行区间提交的批注数组，由后端组装为高信噪比的结构化上下文块（包含文件路径、行号范围、原始前后文代码片段与审阅意见），直接注入当前线程的 Agent 队列触发精准修复。
  - **Git 提交工作流**：支持单文件或单 Hunk 级 Stage/Unstage、丢弃单文件变更、调用当前配置模型生成 AI Commit Message 草案、Commit、Amend、Push 与新建/切换分支。
- **隐藏式每轮检查点（Per-Turn Hidden Checkpoint）**：
  - 每轮 Agent Turn 结束时，异步将当前 Worktree 的完整工作树状态（含未追踪文件，且显式通过 pathspec 排除 `prover.yaml` 中配置的 `sharedDirectories`，避免 Windows Junction / 庞大依赖目录被打包）写入隐藏 Git ref（`refs/prover/checkpoints/<thread-id>/<turn>`），**绝不污染用户正常的 Git Commit 历史**。
  - 支持随时查看任意历史轮次的独立 Diff，以及执行 **代码与对话状态联动回滚**：恢复工作区文件至目标检查点（完整保留 `sharedDirectories` 链接/目录），同时截断或标记该轮之后的会话上下文，避免出现“代码已回退但 Agent 记忆停留在未来”的割裂问题。

### 5.2 轻量内置 SSH 通道、远程引导与端口转发引擎（`internal/ssh`）
将任意未安装 `proverd` 或未加入虚拟网的远程服务器无摩擦纳入统一工作台：
- **SSH Config 解析与连接池**：
  - 自动解析宿主机 `~/.ssh/config`（支持 `Include`、`Host` 通配符、`HostName`、`User`、`Port`、`IdentityFile`、`ProxyJump` 跳板机链），支持通过前端弹窗增删改自定义 SSH Target。
  - 强制执行 `known_hosts` 主机指纹校验（首次连接或指纹变更时必须经由前端交互确认），优先复用本机 `ssh-agent` 与密钥认证，支持按主机粒度开启连接复用（Multiplexing）及网络抖动后的指数退避自动重连。
- **远端宿主机自动引导与生命周期管理（Auto-Bootstrap）**：
  - 首次通过 SSH 将远程主机升级为完整 Worktree 节点时，自动探测远端 OS/Arch（`linux/amd64`、`linux/arm64`、`darwin/arm64` 等），检测 `~/.prover/bin/proverd` 版本。
  - 若缺失或版本过旧，通过 SFTP 传输对应静态编译二进制并校验 SHA-256，以无头后台模式拉起远端 `proverd` 并建立安全控制通道；在前端支持查看远端引擎版本、一键热升级、重启、停止与卸载清理。
- **全自动与手动端口转发（Port Forwarding）**：
  - 支持手动指定远端 Worktree 端口，或自动探测 Worktree 进程新监听的本地 TCP 端口（如 Dev Server 的 `3000`/`5173`/`8080`）。
  - 将远端端口流量经由 SSH 隧道或 P2P `dc_port_<portId>` 通道安全映射至本地/客户端预览器，支持多端口并发转发与按 Worktree 隔离管理。

### 5.3 跨平台持久化 PTY 终端引擎（`internal/pty`）
- **统一跨平台抽象**：封装 `PTYSession` 接口，Linux/macOS 对接原生 Unix PTY，Windows 对接 ConPTY（零 CGO），统一支持进程环境变量注入、初始工作目录锁定与信号传递（`SIGINT`/`SIGTERM`/`SIGWINCH`）。
- **断线保活与环形缓冲**：每个 PTY 会话由 `proverd` 独立托管生命周期（客户端合盖、刷新网页或手机切后台均不终止进程），内置 **默认 8 MiB 环形缓冲区（Ring Buffer）** 并为输出块分配单调递增序号 `Seq`；客户端重连时携带 `lastSeq` 即可秒级回放历史屏幕内容并无缝接管输入。
- **多端并发附着与尺寸协商**：支持桌面与手机同时观察同一个终端会话，自动协商终端行列尺寸（`cols x rows`）并同步窗口变更事件。

### 5.4 多 Coding Agent 调度与控制引擎（`internal/agent` + `internal/store`）
助手运行时按主机注册和发现，工作树创建、会话创建与交接复用主机返回的能力列表。

1. **`claude_code`（Claude Code CLI 适配）**：
   - 以受控子进程模式启动并解析原生结构化流式 JSON 输出，准确抽取思考过程、任务计划、工具调用参数与执行结果；
   - 持久化并映射原生会话 ID（支持 `--resume` 跨进程续接），将统一的三级权限策略精准映射至对应启动标志与拦截点；
   - 支持无损切换至原生 PTY 交互模式（Raw CLI 视图）。
2. **`codex`（Codex CLI 适配）**：
   - 对接原生结构化 JSON 事件流 / 服务协议，实时解析推理步骤、文件补丁与命令执行请求；
   - 映射审批模式与工作区沙箱策略，支持会话续接与无损切换至 Raw CLI 视图。
3. **`api`（宿主机内置轻量 Go Agent Loop）**：
   - **多 Profile 管理**：支持在宿主机配置多个命名 API Profile（`id`, `name`, `protocol`: `openai_compat | anthropic | gemini`, `base_url`, `api_key`, `model`, `max_tokens`, `context_window`）。其中 `openai_compat` 完整支持流式 SSE + Function/Tool Calling，统一覆盖 OpenAI、DeepSeek、OpenRouter、LiteLLM 及本地 Ollama/vLLM。
   - **内置 5 原子沙箱工具循环**：在 Go 内部实现流式推理与多步 Tool-Calling 循环，仅暴露 5 个高内聚工具：`read_file`、`edit_file`、`list_dir`、`grep_search`、`run_shell`。所有文件操作严格锁定在当前 Worktree 沙箱内，敏感修改与 Shell 执行统一经过权限护栏，每轮结束自动生成隐藏 Checkpoint。
   - **API Key 安全红线与环境变量透传**：所有 `api_key` 仅存于宿主机本地（支持 `${ENV_VAR}` 引用或 `0600` 权限受保护文件），**严禁上传或途经 `prover-coord`**，返回给前端列表一律脱敏掩码；支持可选将指定 API Profile 的 `base_url`/`api_key` 以环境变量方式透传注入 `claude_code` 或 `codex` 进程。

4. **ACP** 通过标准输入输出接入 OpenCode 和 Antigravity，支持会话、工具事件、权限请求、MCP 与动态指令。
5. **Pi RPC** 使用持续运行的 JSONL 子进程，处理流式回复、取消、命令以及工具开始和结束事件。
6. **自定义助手** 由本机连接维护，允许注册 ACP、交互式 CLI 与 Pi RPC 程序。配对设备读取脱敏摘要。工具权限由实际协议能力决定，Pi 和通用 CLI 由助手自身控制。

**跨 Provider 统一核心能力**
- **Chat UI / Raw CLI 无损双视图切换**：同一 Agent 线程可随时在「结构化事件流控制面」与「原始交互式终端（Raw CLI）」之间切换，底层进程与上下文不中断；`api` 模式下切至 Raw CLI 时展示实时原始 SSE/工具调用 JSON 轨迹，并支持一键切入当前 Worktree Shell。
- **精确状态机与全端广播**：实时判定并同步每个线程的精确状态——`working`（推理或工具执行中）、`blocked`（等待人工权限审批或交互输入）、`idle`（本轮完成空闲）、`error`（异常中断）、`quota_exhausted`（触发限流或额度耗尽）。
- **三级权限拦截护栏**：
  - `Supervised`（全审批：写文件、执行 Shell 命令均挂起审批）；
  - `Auto-Edit`（自动放行 Worktree 内文件编辑，执行 Shell 命令需审批）；
  - `Full Access`（Worktree 内全自动放行）。
  - 命中拦截时执行循环严格挂起，向所有在线客户端推高优先级审批请求（含命令/Diff 预览），并向 `prover-coord` 发一条零内容盲推送唤醒移动端；支持 `allow_once`（本次允许）、`allow_always`（当前线程同类永久放行）与 `deny`（拒绝并附修改理由回灌模型）。
- **Quota Handoff（便携交接）**支持在同一 Git Worktree 的已注册助手之间切换。当用户手动切换或系统检测到 `429 / Quota Exceeded` 时，自动生成包含“原始任务目标 + 当前分支 Git Diff 摘要 + 按 Token 预算裁剪的关键历史步骤”的交接包，由目标 Provider 接续执行。
- **事件溯源持久化（SQLite）**：所有仓库、Worktree、线程元数据、结构化事件（带单调递增 `eventId`）、审批策略与 Checkpoint 原子落盘至宿主机本地 SQLite，支持任意客户端断线后携带 `lastEventId` 增量追平。

### 5.5 人类与 Agent 共用的自驱动 CLI（`cmd/prover`）
所有子命令支持 `--json` 结构化输出，既供人类终端操作，也可由主 Coding Agent 自主调用以实现自动化工作流编排（如派生子 Worktree、查询状态或拉起转发端口）：
- `prover login --coord https://...`（触发 Citadel 浏览器回调或 Device Code 登录并绑定设备）
- `prover up [--coord https://...] [--direct-only] [--bind auto|lan|tailscale|zerotier] [--tsnet]`（启动 `proverd` 并打印局域网/虚拟网地址及配对二维码）
- `prover status [--json]`
- `prover worktree create|list|remove [--json]`
- `prover ssh list|connect|bootstrap <host>`
- `prover forward <port> [--worktree <id>]`

---

## 6. 四端原生客户端 UX/UI 详细设计规范（`apps/web` + `apps/native`）

前端坚持 **极简暗色工程美学、低视觉噪音、高信息密度、键盘优先（桌面）与审批优先（移动）** 四大原则，一套 React 19 渲染层经由 Tauri v2 同时构建 **Windows、macOS、Linux 与 Android** 四端原生应用（开发期使用 `vite dev`，隔离测试由测试脚本提供模拟传输）。

当前发版范围与验证记录见[发布前审查](docs/release-review-2026-12-20.md)。工作区支持原有外观和 PrismDesign 多套外观。以下固定色值用于原有暗色外观，其他主题遵循工坊配置与语义变量。

### 6.1 视觉系统与 Design Tokens
- **暗色中性层级（Dark-First）**：
  - 主画布底色：`#09090B`
  - 侧边栏 / 面板 / 卡片背景：`#111114`
  - 悬浮面 / 输入框 / 弹层背景：`#18181B`
  - 统一细边框：`1px solid #27272A`（聚焦边框 `#3F3F46`），**禁用大面积重度毛玻璃、花哨背景渐变与营销风大留白**。
- **文本层级**：主文本 `#FAFAFA`、次级标签 `#A1A1AA`、弱化元数据/时间戳 `#71717A`。
- **遥测语义状态色**：
  - 运行中 / 推理中：青蓝 `#38BDF8`（配 6px 微呼吸圆点动画）
  - 待审批 / 阻塞 / 额度告警：琥珀黄 `#F59E0B`
  - 直连在线 / 测试通过 / 新增行：翠绿 `#10B981`
  - 断线 / 报错 / P2P 受阻 / 删除行：玫红 `#F43F5E`
- **品牌棱镜微光（Prismatic Hairline）**：仅允许在 PrismRover 几何 Logo、当前激活节点左侧 2px 指示条及主操作焦点边框处使用极克制的冷白→青蓝/紫罗兰细微高光，其余界面严格保持中性暗色调。
- **排版与密度规范**：
  - UI 正文使用无衬线字体（Inter / System UI），基础字号 `13px`，标题 `14px–15px`；侧栏列表行高严格控制在 `28px–32px` 保持高信息密度。
  - 所有主机域名、IPv6/Tailscale/ZeroTier 地址、RTT 延迟、仓库路径、分支名、Shell 命令、Diff 代码、JSON 参数与 Token 计数强制使用等宽字体（`JetBrains Mono / monospace`）并启用 `font-variant-numeric: tabular-nums` 防止数字跳动。

### 6.2 传输抽象与平台解耦层
- **传输模式**。原生端由 `LiveRoverTransport` 调用 Rust 连接池，浏览器开发与预览由 `WsRoverTransport` 连接测试服务。按所选主机绑定 RPC、实时事件、文件和终端，重连按事件编号增量追赶。模拟数据只在隔离测试中使用。
- **平台抽象层（`src/platform/`）**：统一封装剪贴板、系统通知、平台原生安全密钥存储（Keychain / Credential Manager / Secret Service / Android Keystore）、系统托盘与外部链接打开，开发期在 `vite dev` 下优雅回退。

### 6.3 桌面端与宽屏布局规范（宽度 >= 768px）

采用 **顶部遥测栏 + 可拖拽折叠三栏工作台** 架构：

#### A. 顶部状态遥测栏（Topbar，固定高度 40px）
- **左区**：左侧栏折叠按钮（`Cmd/Ctrl + B`）+ PrismRover 极简几何 Logo + **链路遥测胶囊**（实时展示当前节点名、直连协议标签如 `Tailscale Direct` / `ZeroTier Direct` / `P2P IPv6` / `LAN Direct` / `SSH Gateway`、实时 RTT 如 `12ms` 及“零中继纯 P2P”绿盾图标；点击胶囊展开网络路由诊断浮层，显示当前生效 IP、ICE 候选类型、DTLS 指纹校验状态与传输模式切换）。
- **中区**：当前上下文面包屑（`节点名 / 仓库名 / Worktree 分支`），点击或按 `Cmd/Ctrl + K` 唤起全局命令面板。
- **右区**：
  - **全局待审批队列角标**：跨所有在线节点统计 `blocked` 线程总数；数量大于 0 时呈琥珀色脉冲，点击一键跳转至下一条卡住的权限审批卡片。
  - **右侧检查器布局切换器**：一键切换「隐藏」「单面板」「上下分屏（如上 Diff 下终端）」或「左右分屏」。
  - **设置抽屉入口**：快速打开 Citadel 登录、协调节点与 API Profiles 管理。

#### B. 左侧导航栏（Left Sidebar，默认 260px，支持 220–360px 拖拽调宽与折叠）
1. **节点切换区（Nodes & Targets）**：
   - 分组紧凑列出所有在线/离线宿主机（`proverd` 节点）与轻量 SSH 主机，每行展示：2px 激活棱镜指示条、在线状态点、节点别名、链路标签（`TS` / `ZT` / `P2P` / `SSH`）、活跃 Agent 计数。
   - 右上角 `+ 添加节点` 按钮唤起多标签配置弹窗：支持「通过 `prover-coord` 自动发现/配对」「直连 Tailscale/ZeroTier/LAN 地址」「新增 SSH 主机（含自动引导 `proverd` 开关）」。
2. **仓库与并行 Worktree 线程树（Workspaces & Threads）**：
   - 按仓库折叠分组，仓库标题行右侧提供 `+ 新建 Worktree` 快捷按钮（弹窗选择基础分支、命名 Worktree、目标主机与初始 Provider，并自动提示检测到的 `prover.yaml` 共享目录）。
   - 每个 Worktree/线程条目单行或紧凑双行展示：分支/任务标题、Provider 缩写徽章（`Claude` / `Codex` / `API`）、精确状态指示灯（青蓝呼吸 / 琥珀待审批 / 绿空闲 / 红异常）、Git 改动统计（`+58 -14`）；存在待审批线程自动高亮置顶。
   - 支持右键菜单：重命名、新建并行线程、在终端打开、归档/清理 Worktree。

#### C. 中央主控制画布（Main Control Canvas）
1. **线程控制顶栏（44px）**：
   - 左侧：当前分支名与 Worktree 相对路径（点击复制）、当前 **Provider / 模型下拉选择器**（按主机发现的助手动态生成，支持随时触发 Handoff 切换并提示保留当前工作区上下文）。
   - 右侧：**`Chat UI` / `Raw CLI` 分段切换开关**（无缝切换结构化控制流与原生 PTY 终端/日志流）+ **三级权限护栏分段选择器**（`Supervised` / `Auto-Edit` / `Full Access`）。
2. **结构化 Agent 事件时间流（Chat UI 模式核心体验）**：
   严禁将所有交互渲染成平铺聊天文本气泡，必须拆分为高可读性结构化工程卡片：
   - **用户指令块**：干净左对齐排版，顶部展示引用的 `@文件`、`@终端片段`、`@行内批注` 胶囊（点击可定位原文件或展开详情）。
   - **思考过程折叠块（Reasoning）**：默认单行折叠，显示推理摘要与精确耗时（如 `Thought for 4.2s`），点击平滑展开完整推理链。
   - **执行计划卡片（Plan）**：紧凑步骤清单，带 `待执行 / 进行中 / 已完成` 图标状态与进度统计。
   - **工具调用卡片（Tool Call）**：按操作语义区分左侧细条与图标（读文件、修改补丁、运行 Shell、检索），展示紧凑参数摘要、执行耗时与展开输出；点击文件路径直接联动右侧 Diff 面板定位至目标文件与行号。
   - **高优先级内联权限审批卡片（Permission Request）**：带醒目琥珀色 `1px` 边框与微弱顶部强调线，内联预览即将执行的 Shell 命令或受影响文件补丁 Diff；提供键盘直达的三按钮操作条：`允许本次 (Enter)`、`同类永久放行 (Shift+Enter)`、`拒绝并附原因 (Esc)`（选拒绝时内联展开简短原因输入框直接回灌模型）。
   - **额度耗尽与一键 Handoff 警告条**：检测到 `429 / Quota Exceeded` 时在流末尾呈现琥珀/玫红操作条，展示当前分支进度摘要，提供一键将上下文原地转交至 Codex CLI、Claude Code 或指定 API Profile 的快捷按钮。
   - **每轮检查点分割条（Per-Turn Checkpoint）**：位于每轮 Turn 结束处，显示轮次编号、耗时、本轮变动文件数，提供两个轻量操作：`查看本轮 Diff` | `回滚代码与对话到此节点`（点击弹出二次确认框并列出将被还原的文件）。
3. **底部增强型输入框（Composer）**：
   - 自适应多行文本域，支持输入 `/` 呼出快捷命令菜单（`/plan`、`/handoff`、`/checkpoint`、`/worktree`、`/ssh`、`/clear`），输入 `@` 呼出上下文检索面板（文件、Git 变更、终端最近输出片段）。
   - 底部工具栏：Plan Mode / Execute Mode 开关、当前上下文窗口 Token 预算进度条、附加截图/日志按钮、发送（`Cmd/Ctrl + Enter`）与运行时的红色 `Stop (Esc)` 中断按钮。

#### D. 右侧可拖拽检查器（Right Inspector，默认 440px，支持自由分屏）
顶部标签栏支持自由切换或拆分为上下/左右双子面板，涵盖 4 大核心工程工具：
1. **代码 Diff 与行内审阅面板（Code Review & Git）**：
   - 顶部提供 Diff 模式切换（`未暂存` / `已暂存` / `相对基础分支` / `单轮 Checkpoint`）与视图切换（`Unified` / `Split`）。
   - 可折叠文件变更树（带 `A / M / D` 徽章与单文件增删统计）。
   - **行内审阅批注交互**：悬停或点击任意代码行号出现 `+` 按钮，点击后在代码行下方内联展开批注输入框，输入修改意见后可选择「加入待发送审阅批注（批量）」或「立即发送给 Agent 修复」，将精确文件路径、行号范围与上下文代码直接回灌至中央线程。
   - 底部固定 Git 提交条：一键 Stage All / Hunk Stage、Commit Message 输入框（带「AI 起草提交信息」闪电按钮）、`Commit` 与 `Push` 操作按钮。
2. **多标签持久化 PTY 终端（Terminals）**：
   - 使用 PrismDesign Terminal 承载 xterm.js。工作台管理多终端标签、移动输入、断线恢复与显式接管。输出有缺口时显示字节数，观看者可以选择复制，不能发送命令。
3. **文件与浏览器标签**。
   - 从工作树目录树或设备选择文件，主画布按类型加载独立组件。编辑器支持源码、Markdown、HTML、表格和图片，PDF 与媒体只读。浏览器与文件共享标签栏，小屏使用当前标签名下拉列表。
   - 原件写入必须带读取版本。仅新建使用独占创建，冲突不自动重试。图片、HTML 和 XLSX 优先另存，覆盖需要确认。见[完整格式边界](docs/workspace-documents.md)。
4. **远程端口转发与实时预览（Preview）**：
   - 列出当前 Worktree 自动发现与手动添加的转发端口，支持一键新增/停止转发；内嵌预览框带地址栏、刷新、桌面/移动端视口比例切换与外部浏览器打开按钮。

#### E. 全局命令面板与快捷键系统
- `Cmd/Ctrl + K` 全局模糊搜索与指令执行：快速切换任意节点、仓库、Worktree、线程、SSH 主机，或直接执行“新建 Worktree”“跳转下一条待审批”“切换 Chat/Raw CLI”“触发 Provider Handoff”。
- 常用热键：`Cmd/Ctrl + B`（折叠左栏）、`Cmd/Ctrl + J`（聚焦/展开终端）、`Cmd/Ctrl + \`（右侧分屏切换）、审批卡片激活时支持 `Enter` / `Esc` 快速响应。

#### F. 内嵌设置与管理抽屉（零独立公网后台）
在应用内设置面板提供主机助手检测、添加、修改和移除，以及以下配置。
1. **Citadel 认证与协调节点（Coord）**：显示 Citadel 登录用户身份与退出/重登按钮、`prover-coord` 地址与连接健康度、实时网络探测诊断卡片（展示本机 STUN 结果、IPv6 可用性、检测到的 Tailscale/ZeroTier 网卡）、一键生成 5 分钟一次性设备配对码与扫码二维码、所有已绑定设备列表（别名、角色、最后活跃时间、DTLS/Ed25519 指纹摘要）及一键吊销丢失设备按钮。
2. **宿主机 API Profiles 管理**：针对当前在线宿主机管理直连 API Profiles（协议、Base URL、脱敏 API Key、模型名、上下文上限、CLI 环境变量透传开关），提供实时连通性与延迟测试按钮，所有凭据仅直连宿主机落盘。
3. **SSH 主机与远端引擎管理**：展示解析自 `~/.ssh/config` 与手动添加的 SSH Target，支持查看远端 `proverd` 安装状态、版本号及一键执行引导部署/热升级/停止。

### 6.4 移动端 / Android 专属重构规范（宽度 < 768px）
**严禁把桌面三栏机械缩放挤压到手机屏幕上**，必须按「随时随地审阅与秒级审批」重构交互流：
- **吸顶全局待审批横幅**：当任意远端节点存在 `blocked` 权限请求时，顶部常驻紧凑琥珀色提醒条（显示节点名与命令摘要），支持一键展开预览 Diff/命令并直接点击「允许本次」或「拒绝」，无需层层翻找线程。
- **紧凑顶部栏 + 左侧滑出抽屉**：左上角呼出抽屉管理节点切换、仓库/Worktree 线程与 Citadel/Coord/API 设置；顶栏居中显示当前节点链路绿点与线程名；右上角保留快捷模式切换与网络状态图标。
- **底部固定 3-Tab 导航栏**（高度 52px，适配底部安全区）：
  1. **`会话与审批`**：全屏展示优化间距的结构化 Agent 事件流、审批卡片与精简版底部 Composer（支持快捷语音/快捷短语输入）；
  2. **`Diff 与批注`**：移动端强制采用单栏 Unified Diff 视图，优化左右横向滚动与代码折行切换；点击任意变更行从底部弹出 **Bottom Sheet 行内批注面板**，一键发回 Agent 修复，并保留底部一键 Stage/Commit 入口；
  3. **`PTY 终端`**：全屏触控终端，支持双指缩放字号与触摸滚动历史输出。
- **Android 专属终端虚拟快捷条**：固定悬浮在移动端软键盘正上方，支持横向顺滑滚动，内置高频触控按键：`Esc`、`Tab`、`Ctrl`（点击锁定/高亮以组合输入）、`Alt`、`↑`、`↓`、`←`、`→`、`Ctrl+C`、`/`、`|`、`~`、`粘贴`，彻底解决手机操作远端 Shell 与 SSH 的输入痛点。

### 6.5 网络受阻（Fail-Closed）诊断弹窗规范
当客户端与宿主机不在同一虚拟网/局域网且 WebRTC ICE 因双对称 NAT 或企业防火墙封禁 UDP 导致直连失败时，严禁静默转圈或偷偷中继，必须弹出清晰的网络诊断卡片：
- 展示 STUN 探测结果、本地与远端 NAT/UDP 连通性摘要及“已启用零业务中继（No-TURN）安全策略”说明；
- 给出可执行的 3 条恢复建议按钮：重试 ICE 探测、手动填写局域网/Tailscale/ZeroTier 直连地址、提示切换至支持 IPv6 的 5G 移动网络。

---

## 7. 核心协议面概览（`packages/protocol/schema.ts`）

- **Coord 控制与管理协议**：`coord.auth.citadel`、`coord.device.register`、`coord.device.list`、`coord.device.revoke`、`coord.token.create`、`coord.signal.offer|answer|ice`、`coord.notify.blind`
- **节点、网络与 SSH**：`node.info`、`node.telemetry`、`ssh.listTargets`、`ssh.upsertTarget`、`ssh.connect`、`ssh.bootstrap`、`ssh.manageRemote`、`port.list`、`port.forward`、`port.unforward`
- **仓库、文件系统与 Git**：`repo.list`、`repo.add`、`worktree.create|list|remove`、`fs.listTree|searchFiles|readFile|createFile|writeFile`、`git.status|diff|stage|unstage|draftCommit|commit|push`、`checkpoint.list|diff|rollback`
- **持久化终端**：`pty.create|attach|input|resize|kill` + 推送 `pty.output`、`pty.exit`
- **Agent 与 API Profile**：`provider.listProfiles`、`provider.upsertProfile`、`provider.deleteProfile`、`provider.testProfile`、`thread.create|list|prompt|cancel`、`thread.setViewMode`、`thread.setPolicy`、`thread.handoff`、`review.sendInlineComments`、`permission.resolve` + 推送 `thread.event`、`permission.requested`

---

## 8. 交付里程碑与 AI 编码执行铁律

- **执行模式铁律**：默认强制使用 **单 Agent 顺序执行（严禁未经许可自动开启 `/swarm`）**，禁止推倒重写已完成阶段，禁止留存核心逻辑的 `TODO` 或伪代码；每阶段必须通过对应编译与单元测试验收后再推进下一阶段。
- **阶段推进计划**：
  P0–P5 实施与四端验收状态见 [实施记录](docs/implementation-acceptance.md)。以下里程碑保留原始规划状态。

  1. **[DONE] Milestone 1**：Monorepo 基础骨架、`packages/protocol/schema.ts` 初始定义与基础服务底座。
  2. **[DONE] Milestone 2**：宿主机基础引擎落地（跨平台持久化 PTY + 2MB 环缓 + 裸 SSH PTY 桥接、轻量 SSH 通道与自动引导/端口转发、Git Worktree 依赖共享/文件监听/Diff/Commit/隐藏 Checkpoint、多 Agent 引擎与 429 检测/便携 Handoff）。
  3. **[IN PROGRESS] Milestone 2.5a（宿主机 Agent / Profiles / Checkpoint 补齐与协议规范统一）**：取消 `embed.FS` Web/PWA 托管、统一 `SPEC.md` 规范命名（零历史别名债）、落地命名 API Profiles（`0600` 本地存储 + 掩码 + CLI 透传）、内置 `api` 5 原子沙箱工具循环（`read_file`/`edit_file`/`list_dir`/`grep_search`/`run_shell`）与 Checkpoint 排除 `sharedDirectories`。验收：`go test ./... && go build ./...`。
  4. **[NEXT] Milestone 2.5b（控制面与纯 P2P 底座）**：增量落地 `cmd/prover-coord`（Citadel Native + 可选 OIDC `AuthProvider`、极简设备公钥 SQLite、直连公网 UDP 3478 STUN、Trickle ICE WSS、盲推送、VPS 本地 Unix Socket CLI）、`internal/netroute`（Tailscale/ZeroTier/LAN/IPv6 兼容）与 `internal/p2p`（`pion/webrtc/v4` + 持久化 ECDSA P-256 DTLS 指纹钉扎与轮换 + 强制 No-TURN）。验收：`go test ./... && go build ./...`。
  5. **[PENDING] Milestone 3**：同步初始化 `apps/native`（Tauri v2 四端原生壳，将 `LiveRoverTransport` 直连 TLS 指纹校验、纯 P2P、轻量 SSH 与原生安全存储落在 Rust 层）并升级 `apps/web`（四端高密度工程 UI + Android 审批优先重构 + 虚拟终端键条 + Diff 批量行内批注 + 内嵌 Citadel/Coord 与 API Profiles 抽屉）。
  6. **[PENDING] Milestone 4**：四端（Win / macOS / Linux / Android）原生打包脚本与 `docs/` 零日志部署文档（Citadel 对接指南、仅反代 TCP 443 且显式关闭访问日志的 VPS Nginx 配置、独立 Caddyfile 与 Systemd 只读沙箱 `MemoryMax=128M` 模板）。
