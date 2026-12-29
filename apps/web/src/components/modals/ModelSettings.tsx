import { useState } from "react";
import { Trash2, Plus, RefreshCw } from "lucide-react";
import {
  useConfiguredModels,
  useModelSettings,
} from "@/store/configuredModels";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Action, Choice, Field } from "../ui/Controls";

export function ModelSettings() {
  const zh = store((s) => s.locale === "zh");
  const host = store((s) => s.activeNodeId);
  const agents = store((s) => s.agents).filter((a) => a.supportsModel);
  const profiles = store((s) => s.apiProfiles);
  const transport = store((s) => s.transport);
  const showToast = store((s) => s.showToast);
  const current = store(
    (s) => s.threads.find((t) => t.id === s.activeThreadId)?.provider,
  );
  const preferred = useModelSettings((s) => s.provider);
  const provider =
    agents.find((a) => a.id === preferred)?.id ??
    agents.find((a) => a.id === current)?.id ??
    agents[0]?.id ??
    "";
  const api = agents.some((a) => a.id === provider && a.protocol === "api");
  const { models, save } = useConfiguredModels(host, provider);
  const [profile, setProfile] = useState("");
  const profileId = api
    ? (profiles.find((p) => p.id === profile)?.id ?? profiles[0]?.id)
    : undefined;
  const [draft, edit] = useState("");
  const [detecting, setDetecting] = useState(false);
  const [detectedModels, setDetectedModels] = useState<string[]>([]);
  const [detectStatus, setDetectStatus] = useState("");
  const id = draft.trim();
  const duplicate = models.some(
    (m) => m.id === id && m.profileId === profileId,
  );
  const valid =
    !!host &&
    !!provider &&
    !!id &&
    !duplicate &&
    !/[\s\x00-\x1f\x7f]/.test(id) &&
    (!api || !!profileId);

  const handleDetectCatalog = async () => {
    if (detecting || !provider) return;
    setDetecting(true);
    setDetectStatus("");
    try {
      if (api && profileId) {
        const res = await transport.call("provider.probeProfileModels", {
          id: profileId,
        });
        const list = res.models ?? [];
        setDetectedModels(list);
        setDetectStatus(
          res.ok
            ? zh
              ? `已探测到 ${list.length} 个模型 (${res.rttMs}ms)`
              : `Detected ${list.length} models (${res.rttMs}ms)`
            : res.message || (zh ? "未返回模型目录" : "No catalog returned"),
        );
      } else {
        const res = await transport.call("agent.listModels", {
          provider,
          refresh: true,
        });
        const list = (res.models ?? []).map((m) => m.id).filter(Boolean);
        setDetectedModels(list);
        setDetectStatus(
          zh
            ? `已刷新目录：发现 ${list.length} 个模型`
            : `Catalog refreshed: ${list.length} models`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDetectStatus(msg);
      showToast(msg, "error");
    } finally {
      setDetecting(false);
    }
  };

  if (!host || !provider)
    return (
      <p className="wb-note">
        {zh
          ? "请先连接主机并配置支持模型选择的助手。"
          : "Connect a host and configure an agent with model selection."}
      </p>
    );
  return (
    <section className="desk-pane">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3>{zh ? "手动补充模型 ID" : "Manual Model Overrides"}</h3>
        <Action
          type="button"
          disabled={detecting}
          onClick={() => void handleDetectCatalog()}
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--accent-sky)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
        >
          <RefreshCw size={12} className={detecting ? "animate-spin" : ""} />
          <span>{zh ? "探测 / 刷新目录" : "Detect / Refresh Catalog"}</span>
        </Action>
      </div>
      <p>
        {zh
          ? "仅当上游网关未提供 /models 接口时在此手动补充模型 ID。仅保存在本设备，删除不会更改已有会话。"
          : "Use only when an upstream gateway omits /models. Saved on this device only; removing leaves existing chats intact."}
      </p>
      <label>
        {zh ? "助手" : "Agent"}
        <Choice
          aria-label={zh ? "选择助手" : "Model provider"}
          value={provider}
          onChange={(e) => {
            edit("");
            setProfile("");
            setDetectedModels([]);
            setDetectStatus("");
            useModelSettings.setState({ provider: e.target.value });
          }}
        >
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
            </option>
          ))}
        </Choice>
      </label>
      {api &&
        (profiles.length ? (
          <label>
            {zh ? "API 配置" : "API profile"}
            <Choice
              value={profileId}
              onChange={(e) => {
                setProfile(e.target.value);
                setDetectedModels([]);
                setDetectStatus("");
              }}
            >
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Choice>
          </label>
        ) : (
          <Action onClick={() => store.getState().setSettingsTab("models")}>
            {zh ? "添加 API 配置" : "Add API profile"}
          </Action>
        ))}
      {detectStatus && (
        <p className="text-[11px] text-[var(--text-secondary)]">
          {detectStatus}
        </p>
      )}
      {detectedModels.length > 0 && (
        <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5">
          {detectedModels.slice(0, 40).map((mid) => (
            <Action
              key={mid}
              type="button"
              onClick={() => edit(mid)}
              className="font-mono-num rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {mid}
            </Action>
          ))}
        </div>
      )}
      <form
        className="flex min-w-0 gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) {
            save([...models, { id, profileId }]);
            edit("");
          }
        }}
      >
        <Field
          className="min-w-0 flex-1"
          aria-label={zh ? "完整模型 ID" : "Full model ID"}
          placeholder={zh ? "输入完整模型 ID" : "Full model ID"}
          maxLength={256}
          value={draft}
          onChange={(e) => edit(e.target.value)}
        />
        <Action className="desk-primary" type="submit" disabled={!valid}>
          <Plus size={14} />
          {zh ? "添加" : "Add model"}
        </Action>
      </form>
      {duplicate && <small>{zh ? "此模型已配置" : "Already configured"}</small>}
      {models.map((m) => (
        <div key={JSON.stringify([m.id, m.profileId])}>
          <span className="min-w-0 flex-1 wrap-anywhere">
            {m.id}
            {m.profileId && (
              <small>
                {profiles.find((p) => p.id === m.profileId)?.name ??
                  (zh ? "配置已失效" : "Profile unavailable")}
              </small>
            )}
          </span>
          <Action
            aria-label={(zh ? "移除 " : "Remove ") + m.id}
            onClick={() => save(models.filter((item) => item !== m))}
          >
            <Trash2 size={14} />
          </Action>
        </div>
      ))}
    </section>
  );
}
