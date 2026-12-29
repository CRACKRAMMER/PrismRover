import { setAssistantDefault, useAssistantDefault } from "@/store/defaultAssistant";
import { SettingsRow } from "./GeneralSettings";
import { useSettingsEditor } from "./useSettingsEditor";
import { leaveSettings } from "@/store/settingsTransitions";
import { connectedHost } from "@/store/hostStatus.logic";
import { agentAvailable, agentNotice } from "@/store/agentAvailability";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Plus, RefreshCw, Pencil, Trash2, FolderSearch } from "lucide-react";
import type { CustomProvider, ProviderInstance } from "@prism-rover/protocol";
import { Action, Choice, Field, TextField } from "@/components/ui/Controls";
import { ModelField } from "@/components/ui/ModelPicker";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { platform } from "@/platform";
import { useV2Store } from "@/store/useV2Store";
import { Checkbox } from "@crackrammer/prism-design-react";
import { homeKey, instanceVariables, type EnvPair } from "./instanceForm.logic";

const input =
  "prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-xs";
const button = "wb-secondary";
const primary = "wb-primary";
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
  const canManage = useWorkbenchStore((s) => s.canManageAgents && s.access === "control" && !!connectedHost(s));
  const panel = useRef<HTMLElement>(null);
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
  const [overrideTarget, setOverrideTarget] = useState<string>("");
  const [originalPath, setOriginalPath] = useState("");
  const [overridePathInput, setOverridePathInput] = useState<string>("");
  const [draft, setDraft] = useState(blank);
  const [models, setModels] = useState("");
  const [args, setArgs] = useState("");
  const [remove, setRemove] = useState<CustomProvider>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const providerInstances = useWorkbenchStore((s) => s.providerInstances);
  const refreshProviderInstances = useWorkbenchStore((s) => s.refreshProviderInstances);
  const upsertProviderInstance = useWorkbenchStore((s) => s.upsertProviderInstance);
  const deleteProviderInstance = useWorkbenchStore((s) => s.deleteProviderInstance);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const [showInstanceForm, setShowInstanceForm] = useState(false);
  const [instId, setInstId] = useState("");
  const [instDriver, setInstDriver] = useState("codex");
  const [instName, setInstName] = useState("");
  const [instConfigHome, setInstConfigHome] = useState("");
  const [instBinOverride, setInstBinOverride] = useState("");
  const [instDefaultModel, setInstDefaultModel] = useState("");
  const [instBase, setInstBase] = useState<ProviderInstance>();
  const [instEnabled, setInstEnabled] = useState(true);
  const [instEnv, setInstEnv] = useState<EnvPair[]>([]);
  const [confirmRemoveInstance, setConfirmRemoveInstance] = useState<ProviderInstance>();
  const managedHomes = useV2Store(s => host && s.rateLimitHost === host.id && s.rateLimitStatus?.config.managedEnvsEnabled);
  const [instBusy, setInstBusy] = useState(false);

  const namedCliInstances = providerInstances.filter(
    (i) =>
      i.driver !== "api" &&
      !i.id.startsWith("inst_api_") &&
      !i.id.startsWith("inst_default_"),
  );

  const openInstanceEditor = (inst?: ProviderInstance, defaultDriver = "codex") => {
    setInstBase(inst);
    setInstEnabled(inst?.enabled ?? true);
    setInstEnv(Object.entries(inst?.env ?? {}).map(([key,value]) => ({key,value})));
    setConfirmRemoveInstance(undefined);
    if (inst) {
      setInstId(inst.id);
      setInstDriver(inst.driver);
      setInstName(inst.name);
      setInstConfigHome(inst.configHome ?? "");
      setInstBinOverride(inst.binaryOverride ?? "");
      setInstDefaultModel(inst.defaultModel ?? "");
    } else {
      setInstId("");
      setInstDriver(defaultDriver);
      setInstName("");
      setInstConfigHome("");
      setInstBinOverride("");
      setInstDefaultModel("");
    }
    setShowInstanceForm(true);
    setError("");
  };

  const saveInstance = async (e: FormEvent) => {
    e.preventDefault();
    if (!canManage || instBusy) return;
    if (!instName.trim()) {
      setError(zh ? "请输入实例名称" : "Instance name is required");
      return;
    }
    const env = instanceVariables(instEnv);
    if (!env) {
      setError(zh ? "请填写有效且不重复的环境变量名称" : "Use valid, unique environment variable names.");
      return;
    }
    setInstBusy(true);
    setError("");
    try {
      const res = await upsertProviderInstance({
        ...instBase,
        id: instId || undefined,
        driver: instDriver,
        name: instName.trim(),
        enabled: instEnabled,
        configHome: instConfigHome.trim() || undefined,
        binaryOverride: instBinOverride.trim() || undefined,
        defaultModel: instDefaultModel.trim() || undefined,
        env: Object.keys(env).length > 0 ? env : undefined,
      });
      if (useWorkbenchStore.getState().transport !== transport) return;
      setShowInstanceForm(false);
      showToast(
        res.catalogOnly
          ? zh
            ? `已热更新实例「${res.instance.name}」（不中断运行中会话）`
            : `Hot-reloaded instance "${res.instance.name}" without interrupting active turns`
          : zh
            ? `已保存实例「${res.instance.name}」（新环境变量将于下轮生效）`
            : `Saved instance "${res.instance.name}" (runtime changes apply on next turn)`,
        "success",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstBusy(false);
    }
  };

  useEffect(() => {
    void refresh();
    void refreshProviderInstances();
  }, [refresh, refreshProviderInstances]);
  const edit = (value: CustomProvider) => {
    setDraft(value);
    setModels(value.models?.join(", ") ?? "");
    setArgs(value.args.join("\n"));
    setEditing(value);
    setRemove(undefined);
    setError("");
  };
  const run = async (action: () => Promise<unknown>) => {
    if (busy || instBusy || useWorkbenchStore.getState().transport !== transport) return;
    setBusy(true);
    setError("");
    try {
      await action();
      setEditing(undefined);
      setOverrideTarget("");
      setRemove(undefined);
      if (transport === useWorkbenchStore.getState().transport) await refresh(true);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!canManage || !editing) return;
    if (!editing.id && agents.some((a) => a.id === draft.id)) {
      setError(zh ? "此标识已存在" : "This ID is already in use");
      return;
    }
    void run(() =>
      transport.call("agent.saveProvider", {
        ...draft,
        expectedConfig: editing.id ? editing : null,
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
  const sourceBadge = (src?: string) => {
    if (!src || src === "missing") return "";
    const map: Record<string, [string, string]> = {
      override: ["手动覆盖", "Override"],
      explicit_path: ["绝对路径", "Explicit path"],
      inherited_path: ["进程 PATH", "Process PATH"],
      login_shell: ["登录 Shell", "Login shell"],
      launchctl: ["launchctl", "launchctl"],
      version_manager: ["版本管理器", "Version mgr"],
      package_manager: ["全局包目录", "Global bin"],
      system_dir: ["系统目录", "System dir"],
      app_bundle: ["应用内置", "App bundle"],
    };
    const hit = map[src];
    return hit ? (zh ? hit[0] : hit[1]) : src;
  };
  const manage = useWorkbenchStore((s) => s.setSettingsTab);
  const prefer=useAssistantDefault(host?.id);
  const profiles=useWorkbenchStore(s=>s.apiProfiles);
  const defaults=agents.filter(a=>usable(a) && a.roleAccess!=="full").flatMap(a=>
    a.protocol==="api" ? profiles.map(p=>({label:"API · "+p.name,agent:a.id,profileId:p.id}))
    : [{agent:a.id,profileId:undefined as string|undefined,label:a.label}]);
  const preference=JSON.stringify([prefer?.agent,prefer?.selection.profileId]);
  const defLabel=zh ? "新聊天默认助手" : "Default for new chats";
  const canStart=useWorkbenchStore(s=>s.access==="control");
  const active = !!(editing || showInstanceForm || overrideTarget);
  const clear = () => {
    setEditing(undefined); setShowInstanceForm(false); setOverrideTarget("");
    setInstEnv([]); setInstBase(undefined); setRemove(undefined); setConfirmRemoveInstance(undefined);
    setError("");
  };
  useSettingsEditor(active, {
    label:zh?"助手配置":"Assistant settings", busy:busy||instBusy, discard:clear
  });
  const begin = (proceed:()=>void) => leaveSettings(() => {
    if (useWorkbenchStore.getState().transport !== transport || !canManage) return;
    clear();
    proceed();
  });
  useEffect(() => {
    if (!active) return;
    const form=panel.current?.querySelector("form");
    form?.querySelector<HTMLInputElement>("input:not([disabled]):not([type=hidden])")?.focus({preventScroll:true});
    form?.scrollIntoView({block:"nearest"});
  },[active, overrideTarget, editing, showInstanceForm, instBase]);
  return (
    <section className="settings-agents" ref={panel}>
      {host && canStart && <SettingsRow label={defLabel}
        detail={zh?"仅影响此设备在当前主机上新建的聊天。已有草稿与会话保持原模型。":"Applies to new chats on this device and host. Existing drafts and chats keep their selection."}>
        <Choice value={prefer?preference:""} aria-label={defLabel}
          onChange={e=>{
            const target=defaults.find(a=>JSON.stringify([a.agent,a.profileId])===e.target.value);
            if (!target && e.target.value) return;
            setAssistantDefault(host.id,target?{agent:target.agent,selection:{profileId:target.profileId}}:undefined);
          }}>
          <option value="">{zh?"沿用项目选择":"Last used in project"}</option>
          {prefer && !defaults.some(a=>JSON.stringify([a.agent,a.profileId])===preference) &&
            <option value={preference} disabled>{zh?"原助手不可用":"Unavailable"}</option>}
          {defaults.map(a=><option key={JSON.stringify([a.agent,a.profileId])} value={JSON.stringify([a.agent,a.profileId])}>{a.label}</option>)}
        </Choice>
      </SettingsRow>}
      <div className="agent-toolbar">
        <h2>
          <span className="truncate">
            {zh ? "可用助手" : "Available agents"}
          </span>
          {host && <small>{agents.filter(usable).length} / {agents.length}</small>}
        </h2>
        {host && (
          <Action
            type="button"
            className={button}
            disabled={scanning}
            onClick={() => void refresh(true)}
          >
            <RefreshCw size={13} className={scanning ? "animate-spin" : ""} />
            {zh ? "重新检测" : "Rescan"}
          </Action>
        )}
        {canManage && !editing && (
          <Action className={primary} onClick={() => begin(()=>edit(blank))}>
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
      {host && <p className="wb-note">
        {host.name} · {zh ? "检测程序与 API 配置。登录状态由助手确认。" : "Detects executables and profiles. Sign-in is checked by the agent."}
        {canManage ? <Action className="agent-diagnostics" onClick={()=>manage("doctor")}>
          {zh ? "打开诊断" : "Open diagnostics"}
        </Action> : (zh ? " 请在主机上管理启动命令。" : " Manage launch commands on the host.")}
      </p>}
      {((error && !showInstanceForm) || scanError) && (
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
                <option value="cli">CLI · stdin / stdout</option>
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
          {draft.protocol !== "acp" && <p className="text-xs text-[var(--text-secondary)]">
            {draft.protocol === "pi-rpc"
              ? zh ? "自动使用 RPC 和独立上下文。请勿指定恢复会话参数。" : "Uses Pi RPC with an isolated context. Omit session resume arguments."
              : zh ? "每次通过标准输入发送请求，读取纯文本回复，程序退出后结束。交互程序请在终端打开。"
                : "Reads a prompt from stdin and returns plain text on stdout. Use a terminal for interactive programs."}
          </p>}
          <p className="leading-relaxed text-[var(--text-secondary)]">
            {zh
              ? "只添加可信程序。参数以明文保存在主机，请勿填写密钥。修改在下次启动助手时生效。"
              : "Add trusted executables only. Arguments are stored as plain text on the host. Omit secrets. Changes apply on next launch."}
          </p>
          <div className="flex justify-end gap-2">
            <Action
              type="button"
              className={button}
              disabled={busy}
              onClick={() => {
                clear();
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
      <div className="agent-inventory">
        {agents.slice().sort((a,b)=>Number(usable(b))-Number(usable(a))).map((a) => (
          <div key={a.id} data-provider={a.id}>
            <div className="min-w-0 flex-1 basis-44 space-y-1">
              <div className="agent-name">
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${usable(a) ? "bg-[var(--accent-emerald)]" : "bg-[var(--text-muted)]"}`}
                />
                <strong className="truncate">{a.label}</strong>
                {a.version && <small>{a.version}</small>}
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
              <div className="agent-details">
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
              </div>
              {agentNotice(a, worktree, zh) && (
                <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)] wrap-anywhere">
                  {agentNotice(a, worktree, zh)}
                </p>
              )}
              {usable(a) && (
                <div className="agent-details">
                  {canManage && ["codex", "claude_code"].includes(a.id) ? (
                    <Action className="agent-diagnostics" disabled={login[JSON.stringify([host?.id,a.id])]==="…"} onClick={() => probe(a.id)}>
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
              {canManage && (a.path || a.config) && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                  <code className="max-w-full truncate" title={a.path}>
                    {a.path || a.config?.command}
                  </code>
                  {a.resolutionSource && sourceBadge(a.resolutionSource) && (
                    <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-px text-[10px] text-[var(--text-secondary)]">
                      {sourceBadge(a.resolutionSource)}
                    </span>
                  )}
                </div>
              )}
              {canManage && a.probeDiagnostic && (!usable(a) || a.probeDiagnostic.includes("override not executable")) &&
                <details className="agent-reason">
                  <summary>{zh?"检测详情":"Detection details"}</summary>
                  <p>{a.probeDiagnostic}</p>
                </details>}
              {overrideTarget === a.id && canManage && (
                <form
                  className="mt-2 flex flex-wrap items-center gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run(() =>
                      transport.call("agent.setCliOverride", {
                        providerId: a.id,
                        path: overridePathInput.trim(), expectedPath:originalPath,
                      }),
                    );
                  }}
                >
                  <Field
                    className="prism-focus font-mono-num min-w-[200px] flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11px]"
                    value={overridePathInput}
                    placeholder={
                      zh
                        ? "输入绝对路径（如 /opt/homebrew/bin/claude，留空恢复自动检测）"
                        : "Absolute CLI path (leave empty to auto-detect)"
                    }
                    onChange={(e) => setOverridePathInput(e.target.value)}
                  />
                  <Action type="submit" disabled={busy} className={primary}>
                    {zh ? "应用" : "Apply"}
                  </Action>
                  {a.overridePath && (
                    <Action
                      type="button"
                      disabled={busy}
                      className={button}
                      onClick={() =>
                        void run(() =>
                          transport.call("agent.setCliOverride", {
                            providerId: a.id,
                            path: "", expectedPath:originalPath,
                          }),
                        )
                      }
                    >
                      {zh ? "清除覆盖" : "Clear"}
                    </Action>
                  )}
                  <Action
                    type="button"
                    className={button}
                    disabled={busy} onClick={clear}
                  >
                    {zh ? "取消" : "Cancel"}
                  </Action>
                </form>
              )}
            </div>
            {a.id === "api" && canManage && (
              <Action
                className={button}
                onClick={() => {
                  const el = document.getElementById("settings-api-profiles");
                  if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
                  else manage("models");
                }}
              >
                {zh ? "配置 API" : "API profiles"}
              </Action>
            )}
            {!a.custom &&
              ["codex","claude_code","opencode","pi"].includes(a.id) &&
              canManage &&
              overrideTarget !== a.id && (
                <Action
                  type="button"
                  className={button}
                  title={zh ? "覆盖内置 CLI 可执行路径" : "Override built-in CLI binary path"}
                  onClick={() => begin(() => {
                    setOverrideTarget(a.id);
                    setOriginalPath(a.overridePath || "");
                    setOverridePathInput(a.overridePath || a.path || "");
                  })}
                >
                  <FolderSearch size={13} />
                  <span>{a.overridePath ? (zh ? "修改路径" : "Edit path") : (zh ? "自定义路径" : "Path")}</span>
                </Action>
              )}
            {canManage && a.config &&
              !editing &&
              (remove?.id === a.id ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    {zh
                      ? "移除后无法重启相关助手。"
                      : "Linked agents cannot restart after removal."}
                  </span>
                  <Action
                    disabled={busy}
                    className={button}
                    onClick={() => setRemove(undefined)}
                  >
                    {zh ? "取消" : "Cancel"}
                  </Action>
                  <Action
                    disabled={busy}
                    className={button}
                    onClick={() =>
                      void run(() =>
                        transport.call("agent.deleteProvider", { id: a.id, expectedConfig:remove }),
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
                    onClick={() => begin(()=>edit(a.config!))}
                  >
                    <Pencil size={14} />
                  </Action>
                  <Action
                    className={button}
                    aria-label={zh ? "移除" : "Remove"}
                    onClick={() => begin(()=>setRemove(a.config))}
                  >
                    <Trash2 size={14} />
                  </Action>
                </>
              ))}
          </div>
        ))}
      </div>

      {/* Multi-Instance Named CLI Registry (M3) */}
      {canManage && (
        <section id="settings-instances">
          <div className="agent-toolbar">
            <h2>{zh ? "CLI 实例" : "CLI instances"}<small>{namedCliInstances.length}</small></h2>
            {!showInstanceForm && (
              <Action
                type="button"
                className={button}
                onClick={() => begin(()=>openInstanceEditor())}
              >
                <Plus size={13} />
                {zh ? "新增实例" : "Add instance"}
              </Action>
            )}
          </div>
          <p className="wb-note">
            {zh ? "为同一助手指定不同的配置目录和默认模型。运行中的会话会继续使用原配置。"
              : "Give the same agent separate configuration directories and default models. Active turns keep their current setup."}
          </p>
          {showInstanceForm && (
            <form
              onSubmit={(e) => void saveInstance(e)}
              className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3.5"
            >
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label>
                  {zh ? "CLI 驱动" : "CLI driver"}
                  <Choice
                    className={input}
                    value={instDriver}
                    disabled={!!instId}
                    onChange={(e) => setInstDriver(e.target.value)}
                  >
                    <option value="codex">codex (OpenAI Codex)</option>
                    <option value="claude_code">claude_code (Claude Code)</option>
                    <option value="opencode">opencode (OpenCode)</option>
                    <option value="pi">pi (Pi)</option>
                  </Choice>
                </label>
                <label>
                  {zh ? "实例名称（展示为 driver/名称/模型）" : "Instance name"}
                  <Field
                    required
                    className={input}
                    value={instName}
                    placeholder={zh ? "如：公司、个人" : "e.g. Work, Personal"}
                    onChange={(e) => setInstName(e.target.value)}
                  />
                </label>
                <label>
                  {zh
                    ? "独立配置目录" : "Config home"} ({homeKey(instDriver)})
                  <Field
                    className={input + " font-mono-num"}
                    value={instConfigHome}
                    placeholder={
                      instDriver === "claude_code"
                        ? "~/.claude-work"
                        : instDriver === "pi" ? "~/.pi/work" : instDriver === "opencode" ? "~/.config/opencode-work" : "~/.codex-work"
                    }
                    onChange={(e) => setInstConfigHome(e.target.value)}
                  />
                </label>
                <div className="space-y-1">
                  <span className="block">{zh ? "默认模型（可选）" : "Default model (optional)"}</span>
                  <ModelField
                    provider={instDriver}
                    value={{
                      model: instDefaultModel || undefined,
                      instanceId: instId || undefined,
                    }}
                    onChange={(sel) => setInstDefaultModel(sel.model ?? "")}
                    hideEffort
                    compact
                    label=""
                    placeholder={
                      instDriver === "claude_code"
                        ? "claude-sonnet-4-6"
                        : "gpt-5.3-codex"
                    }
                  />
                </div>
              </div>
              <label className="block">
                {zh ? "自定义二进制路径（可选）" : "Binary path override (optional)"}
                <Field
                  className={input + " font-mono-num"}
                  value={instBinOverride}
                  placeholder="/opt/homebrew/bin/codex"
                  onChange={(e) => setInstBinOverride(e.target.value)}
                />
              </label>
              {instConfigHome.trim() && !managedHomes && <p className="text-xs text-[var(--accent-amber)]" role="status">
                {zh ? "使用前请在限流与 CLI 配置中启用独立配置目录。关闭时此实例不会启动。" :
                  "Enable separate config directories in Rate limits and CLI settings before using this instance."}
              </p>}
              <fieldset className="space-y-1.5">
                <legend>{zh ? "附加环境变量" : "Environment variables"}</legend>
                {instEnv.map((row,index) => <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-2" key={index}>
                  <Field className={input} aria-label={zh?"变量名称":"Variable name"} placeholder="NAME" value={row.key}
                    onChange={e => setInstEnv(instEnv.map((v,i)=>i===index?{...v,key:e.target.value}:v))}/>
                  <Field className={input} aria-label={zh?"变量值":"Variable value"} placeholder={zh?"值":"Value"} value={row.value}
                    onChange={e => setInstEnv(instEnv.map((v,i)=>i===index?{...v,value:e.target.value}:v))}/>
                  <Action type="button" className={button} aria-label={zh?"移除变量":"Remove variable"}
                    onClick={()=>setInstEnv(instEnv.filter((_,i)=>i!==index))}><Trash2 size={13}/></Action>
                </div>)}
                <Action type="button" className={button} onClick={()=>setInstEnv([...instEnv,{key:"",value:""}])}>
                  <Plus size={13}/>{zh?"添加变量":"Add variable"}
                </Action>
                <p className="text-[11px] text-[var(--text-muted)]">{zh?"变量以明文保存。密钥请保存在 API 配置中。":
                  "Values are stored as plain text. Store keys in an API profile."}</p>
              </fieldset>
              <label className="flex items-center gap-2">
                <Checkbox wrapLabel={false} checked={instEnabled} onChange={e=>setInstEnabled(e.target.checked)}/>
                {zh?"启用此实例":"Enable instance"}
              </label>
              {error && <p role="alert" className="text-xs text-[var(--accent-rose)]">{error}</p>}
              <div className="flex justify-end gap-2">
                <Action
                  type="button"
                  className={button}
                  disabled={instBusy} onClick={() => {setError("");setShowInstanceForm(false)}}
                >
                  {zh ? "取消" : "Cancel"}
                </Action>
                <Action type="submit" disabled={instBusy} className={primary}>
                  {zh ? "保存实例" : "Save instance"}
                </Action>
              </div>
            </form>
          )}

          {namedCliInstances.length > 0 && (
            <div className="agent-inventory">
              {namedCliInstances.map((inst) => (
                <div
                  key={inst.id}
                  className="flex flex-wrap items-center justify-between gap-2 p-3"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-2">
                      <strong className="font-mono-num text-[var(--text-primary)]">
                        {inst.driver}/{inst.name}
                      </strong>
                      {!inst.enabled && <span>{zh?"已禁用":"Disabled"}</span>}
                      {inst.defaultModel && (
                        <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-px font-mono-num text-[10px] text-[var(--text-secondary)]">
                          {inst.defaultModel}
                        </span>
                      )}
                    </div>
                    <div className="font-mono-num truncate text-[10.5px] text-[var(--text-muted)]">
                      {[
                        inst.configHome && homeKey(inst.driver) + `=${inst.configHome}`,
                        inst.binaryOverride && `BIN=${inst.binaryOverride}`,
                        Object.keys(inst.env ?? {}).length > 0 &&
                          `${Object.keys(inst.env ?? {}).length} env`,
                      ]
                        .filter(Boolean)
                        .join(" · ") || (zh ? "继承默认环境" : "Inherits default env")}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Action
                      type="button"
                      className={button}
                      aria-label={zh ? "编辑实例" : "Edit instance"}
                      onClick={() => begin(()=>openInstanceEditor(inst))}
                    >
                      <Pencil size={13} />
                    </Action>
                    {confirmRemoveInstance?.id === inst.id ? <>
                      <Action type="button" disabled={instBusy} className={button}
                        onClick={()=>setConfirmRemoveInstance(undefined)}>{zh?"取消":"Cancel"}</Action>
                      <Action type="button" disabled={instBusy} className={button} onClick={async()=>{
                        setInstBusy(true);
                        try {
                          await deleteProviderInstance(inst.id, confirmRemoveInstance.updatedAt);
                          if (inst.id === instId) setShowInstanceForm(false);
                          setConfirmRemoveInstance(undefined);
                        } catch (err) {
                          showToast(err instanceof Error?err.message:String(err),"error");
                        } finally { setInstBusy(false); }
                      }}>{zh?"确认删除实例":"Confirm deletion"}</Action>
                    </> : <Action type="button" className={button}
                      aria-label={zh ? "删除实例" : "Delete instance"}
                      onClick={()=>begin(()=>setConfirmRemoveInstance(inst))}>
                      <Trash2 size={13} />
                    </Action>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </section>
  );
}
