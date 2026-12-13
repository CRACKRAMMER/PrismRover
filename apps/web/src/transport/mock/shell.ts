import type { PtySession } from "@prism-rover/protocol";
import { utf8ToB64 } from "@/lib/b64";
import { GO_TEST_LINES } from "./fixtures";

/** What the fake shell needs to know about the worktree it runs in. */
export interface ShellHost {
  files(worktreeId: string): Record<string, string> | undefined;
  rootPath(worktreeId: string): string;
  branch(worktreeId: string): string;
  gitStatus(worktreeId: string): string[];
  diffStat(worktreeId: string): string[];
  gitLog(worktreeId: string): string[];
  hostLabel(targetId: string): string;
  /** Agent CLI mode: forward a prompt line into the thread. */
  agentPrompt?(threadId: string, text: string): void;
  agentDecision?(threadId: string, key: "y" | "a" | "n"): boolean;
  agentTranscript?(threadId: string): string[];
  agentProvider?(threadId: string): string;
}

const C = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
  sky: "\x1b[38;5;117m",
  violet: "\x1b[38;5;141m",
};

const COMMANDS = [
  "help",
  "ls",
  "pwd",
  "cd",
  "cat",
  "echo",
  "clear",
  "git",
  "go",
  "prover",
  "whoami",
  "hostname",
  "uname",
  "date",
  "history",
  "env",
  "exit",
];

const MAX_BUFFER = 256 * 1024;

export class MockPtySession {
  readonly info: PtySession;
  private seq = 0;
  private buffer = "";
  private line = "";
  private history: string[] = [];
  private histIdx = -1;
  private cwd = "";
  private busy = false;
  private esc = "";
  private readonly host: ShellHost;
  private readonly onOutput: (sessionId: string, dataBase64: string, seq: number) => void;
  private readonly onExit: (sessionId: string, exitCode: number) => void;
  readonly mode: "shell" | "agent";
  readonly threadId?: string;

  constructor(
    info: PtySession,
    host: ShellHost,
    onOutput: (sessionId: string, dataBase64: string, seq: number) => void,
    onExit: (sessionId: string, exitCode: number) => void,
    mode: "shell" | "agent" = "shell",
    threadId?: string,
  ) {
    this.info = info;
    this.host = host;
    this.onOutput = onOutput;
    this.onExit = onExit;
    this.mode = mode;
    this.threadId = threadId;
    this.banner();
  }

  /** Current ring-buffer snapshot (for pty.attach replay). */
  snapshot(): { data: string; seq: number } {
    return { data: this.buffer, seq: this.seq };
  }

  private write(text: string) {
    if (this.info.status === "exited") return;
    this.buffer += text;
    if (this.buffer.length > MAX_BUFFER) this.buffer = this.buffer.slice(this.buffer.length - MAX_BUFFER);
    this.seq += text.length;
    this.info.bufferBytes = this.buffer.length;
    this.onOutput(this.info.id, utf8ToB64(text), this.seq);
  }

  writeln(text = "") {
    this.write(text.replace(/\n/g, "\r\n") + "\r\n");
  }

  private get wt(): string | undefined {
    return this.info.worktreeId;
  }

  private prompt() {
    if (this.mode === "agent") {
      this.write(`${C.violet}❯${C.reset} `);
      return;
    }
    const host = this.host.hostLabel(this.info.targetId);
    const dir = this.wt ? this.host.rootPath(this.wt).split("/").pop() + (this.cwd ? "/" + this.cwd : "") : "~";
    const branch = this.wt ? ` ${C.violet}(${this.host.branch(this.wt)})${C.reset}` : "";
    this.write(`${C.green}dev@${host}${C.reset} ${C.sky}${dir}${C.reset}${branch} ${C.gray}$${C.reset} `);
  }

  private banner() {
    if (this.mode === "agent" && this.threadId) {
      const provider = this.host.agentProvider?.(this.threadId) ?? "agent";
      const title = provider === "claude_code" ? "✻ Claude Code" : provider === "codex" ? "◆ OpenAI Codex CLI" : `● ${provider}`;
      const cwd = this.info.cwd;
      const w = Math.max(48, cwd.length + 12);
      this.writeln(`${C.violet}╭${"─".repeat(w)}╮${C.reset}`);
      this.writeln(`${C.violet}│${C.reset} ${C.bold}${title}${C.reset}${" ".repeat(Math.max(1, w - title.length - 1))}${C.violet}│${C.reset}`);
      const l2 = `  cwd: ${cwd}`;
      this.writeln(`${C.violet}│${C.reset}${C.gray}${l2}${C.reset}${" ".repeat(Math.max(1, w - l2.length))}${C.violet}│${C.reset}`);
      const l3 = "  proverd attached · 会话持久，断线不中断";
      this.writeln(`${C.violet}│${C.reset}${C.gray}${l3}${C.reset}${" ".repeat(Math.max(1, w - l3.length - 4))}${C.violet}│${C.reset}`);
      this.writeln(`${C.violet}╰${"─".repeat(w)}╯${C.reset}`);
      for (const l of this.host.agentTranscript?.(this.threadId) ?? []) this.writeln(l);
      this.writeln("");
      this.prompt();
      return;
    }
    this.writeln(`${C.gray}PrismRover PTY · ${this.info.shell} · ${this.info.cwd}${C.reset}`);
    this.writeln(`${C.gray}proverd attached — 会话由守护进程持有，关闭浏览器不会中断。输入 ${C.reset}${C.sky}help${C.reset}${C.gray} 查看可用命令。${C.reset}`);
    this.prompt();
  }

  /** Agent-mode mirror of thread activity (called by the mock daemon). */
  agentEcho(lines: string[]) {
    if (this.mode !== "agent") return;
    this.write("\r\x1b[2K");
    for (const l of lines) this.writeln(l);
    this.prompt();
    this.write(this.line);
  }

  resize(cols: number, rows: number) {
    this.info.cols = cols;
    this.info.rows = rows;
  }

  kill(code = 130) {
    if (this.info.status === "exited") return;
    this.writeln(`\r\n${C.gray}[process exited with code ${code}]${C.reset}`);
    this.info.status = "exited";
    this.info.exitCode = code;
    this.info.exitedAt = new Date().toISOString();
    this.onExit(this.info.id, code);
  }

  input(data: string) {
    if (this.info.status === "exited") return;
    for (const ch of data) {
      if (this.esc) {
        this.esc += ch;
        if (/^\x1b\[[0-9;]*[A-Za-z~]$/.test(this.esc) || /^\x1bO[A-Za-z]$/.test(this.esc) || (this.esc.length === 2 && !/[[O]/.test(ch))) {
          this.handleEscape(this.esc);
          this.esc = "";
        }
        continue;
      }
      if (ch === "\x1b") {
        this.esc = ch;
        continue;
      }
      this.handleChar(ch);
    }
    // Lone ESC key press.
    if (this.esc === "\x1b") this.esc = "";
  }

  private handleEscape(seq: string) {
    if (this.busy) return;
    const key = seq.replace("\x1bO", "\x1b[");
    if (key === "\x1b[A" || key === "\x1b[B") {
      if (this.history.length === 0) return;
      if (key === "\x1b[A") this.histIdx = this.histIdx < 0 ? this.history.length - 1 : Math.max(0, this.histIdx - 1);
      else this.histIdx = this.histIdx < 0 ? -1 : this.histIdx + 1;
      const next = this.histIdx >= 0 && this.histIdx < this.history.length ? this.history[this.histIdx] : "";
      if (this.histIdx >= this.history.length) this.histIdx = -1;
      this.write("\b \b".repeat(this.line.length));
      this.line = next;
      this.write(next);
    }
    // ←/→ and other CSI keys are accepted but line editing stays append-only.
  }

  private handleChar(ch: string) {
    const code = ch.charCodeAt(0);
    if (ch === "\x03") {
      this.write("^C\r\n");
      this.line = "";
      this.busy = false;
      this.prompt();
      return;
    }
    if (this.busy) return;
    if (this.mode === "agent" && this.threadId && this.line === "" && /^[yan]$/i.test(ch)) {
      const handled = this.host.agentDecision?.(this.threadId, ch.toLowerCase() as "y" | "a" | "n");
      if (handled) {
        this.writeln(ch);
        return;
      }
    }
    if (ch === "\r" || ch === "\n") {
      this.write("\r\n");
      const cmd = this.line;
      this.line = "";
      this.histIdx = -1;
      if (cmd.trim()) this.history.push(cmd);
      void this.exec(cmd.trim());
      return;
    }
    if (ch === "\x7f" || ch === "\b") {
      if (this.line.length > 0) {
        this.line = [...this.line].slice(0, -1).join("");
        this.write("\b \b");
      }
      return;
    }
    if (ch === "\x0c") {
      this.write("\x1b[2J\x1b[H");
      this.prompt();
      this.write(this.line);
      return;
    }
    if (ch === "\x15") {
      this.write("\b \b".repeat(this.line.length));
      this.line = "";
      return;
    }
    if (ch === "\x04") {
      if (!this.line) void this.exec("exit");
      return;
    }
    if (ch === "\t") {
      this.complete();
      return;
    }
    if (code < 32) return;
    this.line += ch;
    this.write(ch);
  }

  private complete() {
    const parts = this.line.split(" ");
    const last = parts[parts.length - 1];
    const pool = parts.length === 1 ? COMMANDS : this.entries(this.cwd).map((e) => e.name + (e.dir ? "/" : ""));
    const matches = pool.filter((p) => p.startsWith(last));
    if (matches.length === 1) {
      const rest = matches[0].slice(last.length) + (parts.length === 1 ? " " : "");
      this.line += rest;
      this.write(rest);
    } else if (matches.length > 1) {
      this.write("\r\n" + matches.join("  ") + "\r\n");
      this.prompt();
      this.write(this.line);
    } else {
      this.write("\x07");
    }
  }

  private resolve(p: string | undefined): string {
    const segs = (p && !p.startsWith("/") ? (this.cwd ? this.cwd + "/" : "") + p : (p ?? "").replace(/^\/+/, "")).split("/");
    const out: string[] = [];
    for (const s of segs) {
      if (!s || s === ".") continue;
      if (s === "..") out.pop();
      else out.push(s);
    }
    return out.join("/");
  }

  private entries(dir: string): Array<{ name: string; dir: boolean; size: number }> {
    const files = this.wt ? this.host.files(this.wt) ?? {} : {};
    const prefix = dir ? dir + "/" : "";
    const seen = new Map<string, { name: string; dir: boolean; size: number }>();
    for (const [path, content] of Object.entries(files)) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const [head, ...tail] = rest.split("/");
      if (!seen.has(head)) seen.set(head, { name: head, dir: tail.length > 0, size: tail.length > 0 ? 4096 : content.length });
    }
    return [...seen.values()].sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
  }

  private async sleep(ms: number) {
    await new Promise((r) => setTimeout(r, ms));
  }

  private async exec(cmd: string) {
    if (this.mode === "agent") {
      if (cmd && this.threadId) {
        if (cmd === "/clear" || cmd === "clear") {
          this.write("\x1b[2J\x1b[H");
        } else {
          this.host.agentPrompt?.(this.threadId, cmd);
          return; // prompt is redrawn by agentEcho as the thread streams
        }
      }
      this.prompt();
      return;
    }
    const [name, ...args] = cmd.split(/\s+/);
    const files = this.wt ? this.host.files(this.wt) ?? {} : {};
    switch (name) {
      case "":
        break;
      case "help":
        this.writeln(`${C.bold}PrismRover mock shell${C.reset} ${C.gray}(Mock Demo transport)${C.reset}`);
        this.writeln(
          [
            `  ${C.sky}ls${C.reset} [-la] [dir]     列出文件`,
            `  ${C.sky}cd${C.reset} <dir> · ${C.sky}pwd${C.reset}       切换 / 显示目录`,
            `  ${C.sky}cat${C.reset} <file>         查看文件`,
            `  ${C.sky}git${C.reset} status|diff --stat|log|branch`,
            `  ${C.sky}go${C.reset} test ./... | go version | go build ./...`,
            `  ${C.sky}prover${C.reset} status|ps  守护进程状态`,
            `  ${C.sky}clear${C.reset} · ${C.sky}history${C.reset} · ${C.sky}whoami${C.reset} · ${C.sky}uname -a${C.reset} · ${C.sky}date${C.reset} · ${C.sky}exit${C.reset}`,
            `  ${C.gray}Ctrl+C 中断 · Ctrl+L 清屏 · ↑/↓ 历史 · Tab 补全${C.reset}`,
          ].join("\n"),
        );
        break;
      case "pwd":
        this.writeln((this.wt ? this.host.rootPath(this.wt) : "/home/dev") + (this.cwd ? "/" + this.cwd : ""));
        break;
      case "cd": {
        const target = args[0] ? this.resolve(args[0]) : "";
        if (target === "" || this.entries(target.split("/").slice(0, -1).join("/")).some((e) => e.dir && e.name === target.split("/").pop())) {
          this.cwd = target;
        } else {
          this.writeln(`cd: no such file or directory: ${args[0]}`);
        }
        break;
      }
      case "ls": {
        const long = args.some((a) => a.startsWith("-") && a.includes("l"));
        const dirArg = args.find((a) => !a.startsWith("-"));
        const dir = dirArg ? this.resolve(dirArg) : this.cwd;
        const list = this.entries(dir);
        if (list.length === 0 && dir) {
          this.writeln(`ls: ${dirArg}: No such file or directory`);
          break;
        }
        if (long) {
          this.writeln(`total ${list.length * 8}`);
          for (const e of list) {
            const perms = e.dir ? "drwxr-xr-x" : "-rw-r--r--";
            this.writeln(`${perms}  1 dev  staff  ${String(e.size).padStart(6)} Dec 13 14:02 ${e.dir ? C.sky + C.bold + e.name + C.reset : e.name}`);
          }
        } else {
          this.writeln(list.map((e) => (e.dir ? `${C.sky}${C.bold}${e.name}${C.reset}` : e.name)).join("  "));
        }
        break;
      }
      case "cat": {
        if (!args[0]) {
          this.writeln("usage: cat <file>");
          break;
        }
        const p = this.resolve(args[0]);
        if (files[p] === undefined) this.writeln(`cat: ${args[0]}: No such file or directory`);
        else this.write(files[p].replace(/\n/g, "\r\n"));
        break;
      }
      case "echo":
        this.writeln(args.join(" ").replace(/^["']|["']$/g, ""));
        break;
      case "clear":
        this.write("\x1b[2J\x1b[3J\x1b[H");
        break;
      case "whoami":
        this.writeln("dev");
        break;
      case "hostname":
        this.writeln(this.host.hostLabel(this.info.targetId));
        break;
      case "uname":
        this.writeln(
          args.includes("-a")
            ? this.info.targetId === "mac-studio"
              ? "Darwin mac-studio 24.2.0 Darwin Kernel Version 24.2.0 arm64"
              : "Linux " + this.host.hostLabel(this.info.targetId) + " 6.8.0-49-generic #49-Ubuntu SMP x86_64 GNU/Linux"
            : this.info.targetId === "mac-studio"
              ? "Darwin"
              : "Linux",
        );
        break;
      case "date":
        this.writeln(new Date().toString());
        break;
      case "history":
        this.history.forEach((h, i) => this.writeln(`${String(i + 1).padStart(4)}  ${h}`));
        break;
      case "env":
        this.writeln(`SHELL=${this.info.shell}\nTERM=xterm-256color\nPROVER_SESSION=${this.info.id}\nPROVER_WORKTREE=${this.wt ?? ""}`);
        break;
      case "exit":
        this.writeln("logout");
        this.kill(0);
        return;
      case "git":
        this.git(args);
        break;
      case "go":
        if (args[0] === "test") {
          await this.goTest();
          return;
        }
        if (args[0] === "version") this.writeln("go version go1.23.4 " + (this.info.targetId === "mac-studio" ? "darwin/arm64" : "linux/amd64"));
        else if (args[0] === "build" || args[0] === "vet") {
          this.busy = true;
          await this.sleep(700);
          this.busy = false;
        } else this.writeln("usage: go test ./... | go build ./... | go vet ./... | go version");
        break;
      case "prover":
        if (args[0] === "ps") {
          this.writeln(`${C.gray}ID            TITLE              PID    STATUS${C.reset}`);
          this.writeln(`${this.info.id.padEnd(13)} ${this.info.title.padEnd(18)} ${String(this.info.pid).padEnd(6)} running`);
        } else {
          this.writeln(`${C.green}●${C.reset} proverd 0.1.0 · ${this.host.hostLabel(this.info.targetId)} · listening 127.0.0.1:7420 · tsnet ${C.green}up${C.reset}`);
        }
        break;
      default:
        this.writeln(`zsh: command not found: ${name}`);
    }
    this.prompt();
  }

  private git(args: string[]) {
    const wt = this.wt;
    if (!wt) {
      this.writeln("fatal: not a git repository (or any of the parent directories): .git");
      return;
    }
    const sub = args[0];
    if (sub === "status") {
      this.writeln(`On branch ${this.host.branch(wt)}`);
      const lines = this.host.gitStatus(wt);
      if (lines.length === 0) this.writeln("nothing to commit, working tree clean");
      else {
        this.writeln("Changes:");
        for (const l of lines) this.writeln(l);
      }
    } else if (sub === "diff") {
      const lines = this.host.diffStat(wt);
      if (lines.length === 0) this.writeln("");
      for (const l of lines) this.writeln(l);
    } else if (sub === "log") {
      for (const l of this.host.gitLog(wt)) this.writeln(l);
    } else if (sub === "branch") {
      this.writeln(`* ${C.green}${this.host.branch(wt)}${C.reset}\n  main`);
    } else {
      this.writeln("usage: git status | git diff --stat | git log --oneline | git branch");
    }
  }

  private async goTest() {
    this.busy = true;
    for (const line of GO_TEST_LINES) {
      if (!this.busy) return;
      await this.sleep(160 + Math.random() * 220);
      if (!this.busy) return;
      this.writeln(line.startsWith("ok") ? `${C.green}ok${C.reset}${line.slice(2)}` : `${C.gray}${line}${C.reset}`);
    }
    this.busy = false;
    this.prompt();
  }
}
