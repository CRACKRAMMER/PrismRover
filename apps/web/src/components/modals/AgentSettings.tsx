import { agentAvailable, agentNotice } from "@/store/agentAvailability";
import { useEffect, useState, type FormEvent } from "react";
import { Plus, RefreshCw, Pencil, Trash2, Bot } from "lucide-react";
import type { CustomProvider } from "@prism-rover/protocol";
import { Action, Choice, Field, TextField } from "@/components/ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { platform } from "@/platform";

const input =
  "prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-xs";
const button =
  "prism-focus inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[var(--border-subtle)] px-2.5 py-1.5 hover:bg-[var(--bg-hover)] disabled:opacity-50";
const primary =
  "prism-focus inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-3 py-2 text-[var(--btn-primary-fg)] disabled:opacity-50";
const blank: CustomProvider = {
  id: "",
  label: "",
  command: "",
  protocol: "acp",
  args: [],
};

export function AgentSettings() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const agents = useWorkbenchStore((s) => s.agents);
  const worktree = useWorkbenchStore((s) => s.activeWorktreeId);
  const usable = (agent: typeof agents[number]) => agentAvailable(agent, worktree) ||
    (!worktree && agent.available && !!agent.allowedWorktrees?.length && agent.readOnly);
  const host = useWorkbenchStore((s) =>
    s.nodes.find((n) => n.id === s.activeNodeId),
  );
  const canManage = useWorkbenchStore((s) => s.canManageAgents);
  const refresh = useWorkbenchStore((s) => s.refreshAgents);
  const scanError = useWorkbenchStore((s) => s.agentError);
  const scanning = useWorkbenchStore((s) => s.scanningAgents);
  const transport = useWorkbenchStore((s) => s.transport);
  const [login, setLogin] = useState<Record<string, string>>({});
  const threads = useWorkbenchStore((s) => s.threads);
  const probe = async (id: string) => {
    const key = JSON.stringify([host?.id, id]);
    const save = (status: string) => setLogin((s) => ({ ...s, [key]: status }));
    save("…");
    try {
      const result = await transport.call("automation.run", {
        op: "login",
        target: id,
      });
      save(
        result.login === "signed_in"
          ? zh
            ? "已登录"
            : "Signed in"
          : zh
            ? "登录未确认"
            : "Login unconfirmed",
      );
    } catch {
      save(zh ? "无法检测" : "Probe unavailable");
    }
  };
  const [editing, setEditing] = useState<CustomProvider>();
  const [draft, setDraft] = useState(blank);
  const [models, setModels] = useState("");
  const [args, setArgs] = useState("");
  const [remove, setRemove] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const edit = (value: CustomProvider) => {
    setDraft(value);
    setModels(value.models?.join(", ") ?? "");
    setArgs(value.args.join("\n"));
    setEditing(value);
    setRemove("");
    setError("");
  };
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await action();
      setEditing(undefined);
      setRemove("");
      if (transport === useWorkbenchStore.getState().transport) await refresh();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!editing?.id && agents.some((a) => a.id === draft.id)) {
      setError(zh ? "此标识已存在" : "This ID is already in use");
      return;
    }
    void run(() =>
      transport.call("agent.saveProvider", {
        ...draft,
        label: draft.label.trim(),
        command: draft.command.trim(),
        args: args
          ? args
              .replace(/\r/g, "")
              .split("\n")
              .filter((x) => x !== "")
          : [],
        models: [...new Set(models.split(/[,，\s]+/).filter(Boolean))],
        modelFlag: draft.modelFlag?.trim() || undefined,
      }),
    );
  };
  const manage = useWorkbenchStore((s) => s.setSettingsTab);
  return (
    <section className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto flex min-w-0 items-center gap-2 font-semibold">
          <Bot size={16} />
          <span className="truncate">
            {host?.name ?? (zh ? "未连接主机" : "No host connected")}
          </span>
          {host && (
            <span className="text-[var(--text-muted)]">
              {agents.filter(usable).length}/{agents.length}
            </span>
          )}
        </h3>
        {host && (
          <Action
            type="button"
            className={button}
            disabled={scanning}
            onClick={() => void refresh()}
          >
            <RefreshCw size={13} className={scanning ? "animate-spin" : ""} />
            {zh ? "重新检测" : "Rescan"}
          </Action>
        )}
        {canManage && !editing && (
          <Action className={primary} onClick={() => edit(blank)}>
            <Plus size={14} />
            {zh ? "添加助手" : "Add agent"}
          </Action>
        )}
      </div>
      {!host && !platform.isMobileOS && (
        <Action
          className={primary}
          disabled={busy}
          onClick={() =>
            void run(async () => {
              if (!(await useWorkbenchStore.getState().ensureLocalConnection()))
                throw Error(zh ? "本机引擎不可用" : "Local engine unavailable");
            })
          }
        >
          {zh ? "启动本机引擎并检测" : "Start local engine and scan"}
        </Action>
      )}
      {host && (
        <p className="leading-relaxed text-[var(--text-secondary)]">
          {zh
            ? "已发现表示主机上有可执行程序或 API 配置。登录状态由助手启动时确认。"
            : "Detection checks executables or API configuration. Sign-in is checked at launch."}
          {!canManage &&
            !scanning &&
            (zh
              ? " 请在主机上管理启动命令。"
              : " Manage launch commands on the host.")}
        </p>
      )}
      {(error || scanError) && (
        <p role="alert" className="break-words text-[var(--accent-rose)]">
          {error || scanError}
          {scanError &&
            /method not found|-32601/i.test(scanError) &&
            (zh
              ? " 请在保存工作后重启主机上的旧版引擎。"
              : " Save your work and restart the older host engine.")}
        </p>
      )}
      {editing && canManage && (
        <form
          onSubmit={save}
          className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4"
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label>
              {zh ? "唯一标识" : "Unique ID"}
              <Field
                required
                disabled={!!editing.id}
                className={input}
                pattern="[a-z]([a-z0-9_]|-){0,47}"
                value={draft.id}
                placeholder="my-agent"
                onChange={(e) => setDraft({ ...draft, id: e.target.value })}
              />
            </label>
            <label>
              {zh ? "显示名称" : "Name"}
              <Field
                required
                className={input}
                value={draft.label}
                maxLength={80}
                placeholder="My Agent"
                onChange={(e) => setDraft({ ...draft, label: e.target.value })}
              />
            </label>
            <label>
              {zh ? "协议" : "Protocol"}
              <Choice
                className={input}
                value={draft.protocol}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    protocol: e.target.value as CustomProvider["protocol"],
                  })
                }
              >
                <option value="acp">ACP · stdio</option>
                <option value="cli">CLI · PTY</option>
                <option value="pi-rpc">Pi RPC · JSONL</option>
              </Choice>
            </label>
            <label>
              {zh ? "模型参数（可选）" : "Model flag (optional)"}
              <Field
                className={input}
                value={draft.modelFlag ?? ""}
                placeholder="--model"
                onChange={(e) =>
                  setDraft({ ...draft, modelFlag: e.target.value })
                }
              />
            </label>
          </div>
          <label className="block">
            {zh
              ? "可执行程序名称或绝对路径"
              : "Executable name or absolute path"}
            <Field
              className={input}
              required
              value={draft.command}
              placeholder="opencode"
              onChange={(e) => setDraft({ ...draft, command: e.target.value })}
            />
          </label>
          <label className="block">
            {zh
              ? "启动参数，每行一个，无需加引号"
              : "Arguments, one per line, without quotes"}
            <TextField
              rows={3}
              className={input + " font-mono"}
              value={args}
              placeholder={
                draft.protocol === "pi-rpc"
                  ? "--mode\nrpc"
                  : draft.protocol === "acp"
                    ? "acp"
                    : ""
              }
              onChange={(e) => setArgs(e.target.value)}
            />
          </label>
          <label className="block">
            {zh
              ? "可选模型 ID（逗号分隔，非 ACP 需填写模型参数）"
              : "Model IDs (comma-separated, non-ACP needs a model flag)"}
            <Field
              className={input}
              value={models}
              onChange={(e) => setModels(e.target.value)}
              placeholder="provider/model-a, provider/model-b"
            />
          </label>
          <p className="leading-relaxed text-[var(--text-secondary)]">
            {zh
              ? "只添加可信程序。参数以明文保存在主机，请勿填写密钥。修改在下次启动助手时生效。"
              : "Add trusted executables only. Arguments are stored as plain text on the host. Omit secrets. Changes apply on next launch."}
          </p>
          <div className="flex justify-end gap-2">
            <Action
              type="button"
              className={button}
              onClick={() => {
                setEditing(undefined);
                setError("");
              }}
            >
              {zh ? "取消" : "Cancel"}
            </Action>
            <Action type="submit" disabled={busy} className={primary}>
              {zh ? "保存" : "Save"}
            </Action>
          </div>
        </form>
      )}
      <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)]">
        {agents.map((a) => (
          <div key={a.id} className="flex flex-wrap items-center gap-2 p-3">
            <div className="min-w-0 flex-1 basis-44 space-y-1">
              <div className="flex items-center gap-2">
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${usable(a) ? "bg-[var(--accent-emerald)]" : "bg-[var(--text-muted)]"}`}
                />
                <strong className="truncate">{a.label}</strong>
                <span className="text-[var(--text-muted)]">{a.version}</span>
                <span className="shrink-0 text-[var(--text-secondary)]">
                  {agentNotice(a, worktree, zh)
                    ? zh ? "受限" : "Restricted"
                    : usable(a)
                    ? zh
                      ? "已发现"
                      : "Detected"
                    : a.id === "api"
                      ? zh
                        ? "未配置"
                        : "Unconfigured"
                      : zh
                        ? "未找到"
                        : "Missing"}
                </span>
              </div>
              <p className="text-[11px] text-[var(--text-secondary)]">
                {[
                  a.protocol.toUpperCase(),
                  a.supportsMcp && "MCP",
                  a.supportsModel && (zh ? "模型" : "Model"),
                  a.readOnly
                    ? zh
                      ? "只读模式"
                      : "Read-only"
                    : a.supportsPolicy
                      ? zh
                        ? "审批"
                        : "Approvals"
                      : zh
                        ? "助手管理权限"
                        : "Agent permissions",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              {agentNotice(a, worktree, zh) && (
                <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)] wrap-anywhere">
                  {agentNotice(a, worktree, zh)}
                </p>
              )}
              {usable(a) && (
                <div className="flex flex-wrap items-center gap-1 text-[11px] text-[var(--text-secondary)]">
                  {canManage && ["codex", "claude_code"].includes(a.id) ? (
                    <Action className={button} onClick={() => probe(a.id)}>
                      {login[JSON.stringify([host?.id, a.id])] ??
                        (zh ? "检查登录" : "Check login")}
                    </Action>
                  ) : (
                    <span>
                      {a.id === "api"
                        ? zh
                          ? "可在 API 配置中测试"
                          : "Test under API profiles"
                        : zh
                          ? "登录状态未知"
                          : "Login unknown"}
                    </span>
                  )}
                  <span>
                    ·{" "}
                    {threads.some(
                      (th) => th.provider === a.id && th.outputTokens > 0,
                    )
                      ? zh
                        ? "有成功调用记录"
                        : "Prior model output"
                      : zh
                        ? "模型调用未验证"
                        : "Model use unverified"}
                  </span>
                  {a.id === "api" && (
                    <span>
                      · Browser / Computer ·{" "}
                      {zh ? "单独授权" : "Separate grants"}
                    </span>
                  )}
                </div>
              )}
              {(a.path || a.config) && (
                <code
                  className="block truncate text-[11px] text-[var(--text-muted)]"
                  title={a.path}
                >
                  {a.path || a.config?.command}
                </code>
              )}
            </div>
            {a.id === "api" && canManage && (
              <Action className={button} onClick={() => manage("profiles")}>
                {zh ? "配置 API" : "API profiles"}
              </Action>
            )}
            {a.config &&
              !editing &&
              (remove === a.id ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    {zh
                      ? "移除后无法重启相关助手。"
                      : "Linked agents cannot restart after removal."}
                  </span>
                  <Action
                    disabled={busy}
                    className={button}
                    onClick={() => setRemove("")}
                  >
                    {zh ? "取消" : "Cancel"}
                  </Action>
                  <Action
                    disabled={busy}
                    className={button}
                    onClick={() =>
                      void run(() =>
                        transport.call("agent.deleteProvider", { id: a.id }),
                      )
                    }
                  >
                    {zh ? "确认移除" : "Remove"}
                  </Action>
                </div>
              ) : (
                <>
                  <Action
                    className={button}
                    aria-label={zh ? "编辑" : "Edit"}
                    onClick={() => edit(a.config!)}
                  >
                    <Pencil size={14} />
                  </Action>
                  <Action
                    className={button}
                    aria-label={zh ? "移除" : "Remove"}
                    onClick={() => setRemove(a.id)}
                  >
                    <Trash2 size={14} />
                  </Action>
                </>
              ))}
          </div>
        ))}
      </div>
    </section>
  );
}
