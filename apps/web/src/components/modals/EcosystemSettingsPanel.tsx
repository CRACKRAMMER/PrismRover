import { useCallback, useEffect, useState } from "react";
import {
  Cpu,
  HardDrive,
  Mic,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import type {
  McpPoolSnapshot,
  RateLimitGuardStatus,
  SpeechDictationConfig,
} from "@prism-rover/protocol";
import { Action, Field } from "@/components/ui/Controls";
import { WorktreeCleanupModal } from "./WorktreeCleanupModal";
import { WorkflowsPanel } from "./WorkflowsPanel";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

export function EcosystemSettingsPanel() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const readOnly = useWorkbenchStore((s) => s.access === "view");
  const profiles = useWorkbenchStore((s) => s.apiProfiles);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const [rlStatus, setRlStatus] = useState<RateLimitGuardStatus | null>(null);
  const [mcpPool, setMcpPool] = useState<McpPoolSnapshot | null>(null);
  const [speechCfg, setSpeechCfg] = useState<SpeechDictationConfig | null>(null);
  const [cleanupOpen, setCleanupOpen] = useState(false);

  const loadAll = useCallback(async () => {
    const transport = useWorkbenchStore.getState().transport;
    try {
      const [rl, pool, sp] = await Promise.all([
        transport.call("rateLimit.status", undefined),
        transport.call("mcp.poolStatus", undefined),
        transport.call("speech.getConfig", undefined),
      ]);
      setRlStatus(rl);
      setMcpPool(pool);
      setSpeechCfg(sp);
    } catch {
      // ignore if transport offline
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const updateRateLimit = async (patch: Partial<RateLimitGuardStatus["config"]>) => {
    if (readOnly) return;
    try {
      const res = await useWorkbenchStore
        .getState()
        .transport.call("rateLimit.setConfig", patch);
      setRlStatus((prev) => (prev ? { ...prev, config: res.config } : prev));
      showToast(zh ? "已更新被动限流策略" : "Updated rate-limit guard policy", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const updateSpeech = async (next: SpeechDictationConfig) => {
    if (readOnly) return;
    try {
      const saved = await useWorkbenchStore
        .getState()
        .transport.call("speech.setConfig", next);
      setSpeechCfg(saved);
      showToast(zh ? "已保存语音听写配置" : "Speech dictation config saved", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const openaiProfiles = profiles.filter((p) => p.protocol === "openai_compat");

  return (
    <div className="space-y-4 text-xs">
      {/* 1. Passive Rate-Limit Guard & Isolated CLI Homes (Default OFF) */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
            <ShieldCheck size={14} className="text-[var(--accent-emerald)]" />
            <span>
              {zh
                ? "多环境隔离与纯被动限流护栏（默认关闭 · 0 私有探测）"
                : "Isolated Envs & Passive Rate-Limit Guard (Default OFF)"}
            </span>
          </div>
          <Action
            type="button"
            onClick={() => void loadAll()}
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw size={12} />
          </Action>
        </div>
        <p className="text-[11px] text-[var(--text-muted)]">
          {zh
            ? "严禁后台探测私有 OAuth 用量接口：仅从正常对话 429 与 HTTP 响应头被动记录冷却；关闭时绝不注入 CLAUDE_CONFIG_DIR / CODEX_HOME。"
            : "Zero background OAuth usage polling: passively tracks 429 errors and HTTP headers only. When OFF, never injects CLAUDE_CONFIG_DIR / CODEX_HOME."}
        </p>

        {rlStatus && (
          <div className="space-y-2">
            <label className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2">
              <span>
                {zh
                  ? "启用 CLI 隔离环境（允许按实例注入独立配置目录，限流后仅手动一键切换）"
                  : "Enable isolated CLI config homes (manual switch only on 429)"}
              </span>
              <input
                type="checkbox"
                disabled={readOnly}
                checked={rlStatus.config.managedEnvsEnabled}
                onChange={(e) =>
                  void updateRateLimit({ managedEnvsEnabled: e.target.checked })
                }
              />
            </label>
            <label className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2">
              <span>
                {zh
                  ? "合规 API Profile 429 自动故障转移到同协议备用 Profile（不影响 CLI 订阅号）"
                  : "Auto-failover API Profiles to same-protocol backup on 429 (API only)"}
              </span>
              <input
                type="checkbox"
                disabled={readOnly}
                checked={rlStatus.config.apiAutoFailover}
                onChange={(e) =>
                  void updateRateLimit({ apiAutoFailover: e.target.checked })
                }
              />
            </label>
            {rlStatus.cooldowns.length > 0 && (
              <div className="space-y-1">
                {rlStatus.cooldowns.map((c) => (
                  <div
                    key={c.targetKey}
                    className="flex items-center justify-between gap-2 rounded border border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/8 px-2.5 py-1.5 font-mono-num text-[11px]"
                  >
                    <span className="truncate">
                      {c.targetKey} · {c.active ? `${c.remainingSecs}s` : "ready"} · {c.reason}
                    </span>
                    <Action
                      type="button"
                      disabled={readOnly}
                      onClick={async () => {
                        await useWorkbenchStore
                          .getState()
                          .transport.call("rateLimit.clearCooldown", { targetKey: c.targetKey });
                        await loadAll();
                      }}
                      className="text-[10.5px] text-[var(--accent-sky)] underline"
                    >
                      {zh ? "清除冷却" : "Clear"}
                    </Action>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 2. Shared MCP Process Pool & Worktree Disk Space */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
            <Cpu size={14} className="text-[var(--accent-sky)]" />
            <span>{zh ? "共享 MCP 进程池与 Worktree 磁盘清理" : "Shared MCP Pool & Worktree Disk Cleanup"}</span>
          </div>
          <Action
            type="button"
            onClick={() => setCleanupOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <HardDrive size={12.5} />
            <span>{zh ? "Worktree 空间分析与清理" : "Worktree Space Cleanup"}</span>
          </Action>
        </div>

        {mcpPool && mcpPool.entries.length > 0 ? (
          <div className="space-y-1.5">
            {mcpPool.entries.map((entry) => (
              <div
                key={entry.fingerprint}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 font-mono-num text-[11px]"
              >
                <div>
                  <span className="font-medium text-[var(--text-primary)]">{entry.name}</span>{" "}
                  <span className="text-[var(--text-muted)]">
                    ({entry.state}
                    {entry.pid ? ` · pid ${entry.pid}` : ""} · {entry.totalRequests} reqs)
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <Action
                    type="button"
                    disabled={readOnly}
                    onClick={async () => {
                      await useWorkbenchStore
                        .getState()
                        .transport.call("mcp.poolRestart", { fingerprint: entry.fingerprint });
                      await loadAll();
                    }}
                    className="rounded border border-[var(--border-subtle)] px-2 py-0.5 text-[10.5px]"
                  >
                    {zh ? "重启" : "Restart"}
                  </Action>
                  <Action
                    type="button"
                    disabled={readOnly}
                    onClick={async () => {
                      await useWorkbenchStore
                        .getState()
                        .transport.call("mcp.poolEvict", { fingerprint: entry.fingerprint });
                      await loadAll();
                    }}
                    className="rounded border border-[var(--accent-rose)]/40 p-1 text-[var(--accent-rose)]"
                  >
                    <Trash2 size={11} />
                  </Action>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-[11px] text-[var(--text-muted)]">
            {zh
              ? "当前无常驻共享 MCP 子进程（多 Worktree/竞速调用同配置 MCP 时自动按 sha256 复用并自带 10s 失败熔断）。"
              : "No active shared MCP processes yet. Identical MCP configs share one stdio process with 10s failed-start circuit breaking."}
          </p>
        )}
      </div>

      {/* 3. Hybrid Speech Dictation */}
      {speechCfg && (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-2.5">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
            <Mic size={14} className="text-[var(--accent-sky)]" />
            <span>{zh ? "混合双模语音听写与口语清洗" : "Hybrid Speech Dictation & Glossary"}</span>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <select
              disabled={readOnly}
              value={speechCfg.mode}
              onChange={(e) =>
                void updateSpeech({
                  ...speechCfg,
                  mode: e.target.value as SpeechDictationConfig["mode"],
                })
              }
              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px]"
            >
              <option value="hybrid">{zh ? "混合双模（优先端侧）" : "Hybrid (Web Speech + Whisper)"}</option>
              <option value="web_speech">{zh ? "仅端侧 Web Speech" : "Web Speech only"}</option>
              <option value="whisper_api">{zh ? "仅 Whisper API 转写" : "Whisper API only"}</option>
            </select>

            <select
              disabled={readOnly}
              value={speechCfg.whisperProfileId}
              onChange={(e) =>
                void updateSpeech({ ...speechCfg, whisperProfileId: e.target.value })
              }
              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px]"
            >
              <option value="">{zh ? "选择 Whisper API Profile…" : "Select Whisper API Profile…"}</option>
              {openaiProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>

            <Field
              disabled={readOnly}
              value={speechCfg.whisperModel}
              onChange={(e) => setSpeechCfg({ ...speechCfg, whisperModel: e.target.value })}
              onBlur={() => void updateSpeech(speechCfg)}
              placeholder="whisper-1"
              className="font-mono-num rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px]"
            />
          </div>
          <label className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2">
            <span>
              {zh
                ? "自动清洗中英文口语废话并纠偏技术词汇（PrismRover / Worktree / WebRTC / DTLS 等）"
                : "Clean CN/EN filler words and normalize technical glossary"}
            </span>
            <input
              type="checkbox"
              disabled={readOnly}
              checked={speechCfg.fillerCleanup}
              onChange={(e) =>
                void updateSpeech({ ...speechCfg, fillerCleanup: e.target.checked })
              }
            />
          </label>
        </div>
      )}

      {/* 4. Durable Workflows */}
      <WorkflowsPanel />

      <WorktreeCleanupModal open={cleanupOpen} onClose={() => setCleanupOpen(false)} />
    </div>
  );
}
