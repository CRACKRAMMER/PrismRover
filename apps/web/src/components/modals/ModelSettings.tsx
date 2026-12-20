import { useState } from "react";
import { Trash2, Plus } from "lucide-react";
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
  const current = store(
    (s) => s.threads.find((t) => t.id === s.activeThreadId)?.provider,
  );
  const preferred = useModelSettings((s) => s.provider);
  const provider =
    agents.find((a) => a.id === preferred)?.id ??
    agents.find((a) => a.id === current)?.id ??
    agents[0]?.id ??
    "";
  const api=agents.some(a=>a.id===provider&&a.protocol==="api");
  const { models, save } = useConfiguredModels(host, provider);
  const [profile, setProfile] = useState("");
  const profileId =
    api
      ? (profiles.find((p) => p.id === profile)?.id ?? profiles[0]?.id)
      : undefined;
  const [draft, edit] = useState("");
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
      <h3>{zh ? "配置模型" : "Configure models"}</h3>
      <p>
        {zh
          ? "为当前主机上的助手补充模型。仅保存在本设备，删除不会更改已有会话，也不会修改助手原生配置。"
          : "Add models for an agent on this host. Saved on this device only. Removing a model leaves existing chats and agent configuration intact."}
      </p>
      <label>
        {zh ? "助手" : "Agent"}
        <Choice
          aria-label={zh ? "选择助手" : "Model provider"}
          value={provider}
          onChange={(e) => {
            edit("");
            setProfile("");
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
              onChange={(e) => setProfile(e.target.value)}
            >
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Choice>
          </label>
        ) : (
          <Action onClick={() => store.getState().setSettingsTab("profiles")}>
            {zh ? "添加 API 配置" : "Add API profile"}
          </Action>
        ))}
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
