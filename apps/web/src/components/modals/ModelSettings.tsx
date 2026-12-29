import { useEffect, useState } from "react";
import { Check, Layers, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import type { AgentInfo, ApiProfile } from "@prism-rover/protocol";
import { useConfiguredModels, useModelSettings, type SavedModel } from "@/store/configuredModels";
import { setAssistantDefault, useAssistantDefault } from "@/store/defaultAssistant";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Action, Field } from "../ui/Controls";
import { useSettingsEditor } from "./useSettingsEditor";
import { SettingsRow } from "./GeneralSettings";
import { profileAvailable } from "../ui/modelCatalog.logic";

function ModelDirectory({
  agent,
  profile,
  host,
  close,
}: {
  agent: AgentInfo;
  profile?: ApiProfile;
  host: string;
  close: () => void;
}) {
  const zh = store((s) => s.locale === "zh");
  const t = (a: string, b: string) => (zh ? a : b);
  const { models, save } = useConfiguredModels(host, agent.id);
  const byProfile = models.filter((m) => m.profileId === profile?.id);
  const [writing, setWriting] = useState<SavedModel>();
  const [target, edit] = useState("");
  const [alias, name] = useState("");
  const [busy, setBusy] = useState(false);
  const [available, list] = useState<string[]>();
  const [error, fail] = useState("");
  const [search, filter] = useState("");
  const [limit, more] = useState(12);
  const def = useAssistantDefault(host);
  const transport = store((s) => s.transport);
  const id = target.trim();
  const duplicate = byProfile.some((m) => m.id === id && m !== writing);
  const valid = !!id && id.length <= 256 && !/[\s\x00-\x1f\x7f]/.test(id) && !duplicate;
  const dirty = !!writing && (target !== writing.id || alias !== (writing.name ?? ""));
  const changed = !!writing?.id && !models.includes(writing);
  const visible = available?.filter((x) => x.toLowerCase().includes(search.trim().toLowerCase()));
  const configure = (model?: SavedModel) => {
    setWriting(model);
    edit(model?.id ?? "");
    name(model?.name ?? "");
    fail("");
  };
  function persist() {
    if (!valid || changed) return false;
    const next = { id, name: alias.trim() || undefined, profileId: profile?.id };
    if (!save(writing?.id ? models.map((m) => (m === writing ? next : m)) : [...models, next])) {
      fail(
        t(
          "目录已更改或本地存储不可用，请检查后重试。",
          "The catalog changed or local storage failed. Review and retry.",
        ),
      );
      return false;
    }
    configure();
    return true;
  }
  useSettingsEditor(dirty, {
    label: t("自定义模型", "Custom model"),
    save: valid && !changed ? persist : undefined,
  });
  const current = () =>
    store.getState().transport === transport &&
    store.getState().activeNodeId === host &&
    store.getState().canManageAgents;
  async function load() {
    if (!current() || busy) return;
    setBusy(true);
    fail("");
    list(undefined);
    more(12);
    try {
      // Credential-bearing discovery only occurs after this explicit action.
      if (profile) {
        const result = await transport.call("provider.probeProfileModels", { id: profile.id });
        if (!result.ok) throw Error();
        if (current()) list([...new Set(result.models ?? [])]);
      } else {
        const result = await transport.call("agent.listModels", {
          provider: agent.id,
          refresh: true,
        });
        if (current()) list([...new Set(result.models.map((m) => m.id).filter(Boolean))]);
      }
    } catch {
      if (current())
        fail(
          t(
            "读取目录失败。请检查助手、连接和授权后重试。",
            "Discovery failed. Check connection and authorization, then retry.",
          ),
        );
    } finally {
      setBusy(false);
    }
  }
  function setDefault(model: string) {
    if (
      !setAssistantDefault(host, { agent: agent.id, selection: { profileId: profile?.id, model } })
    )
      return;
    store
      .getState()
      .showToast(
        t("已设为此设备的新聊天默认模型", "Default for new chats on this device updated"),
        "success",
      );
  }
  const defaultButton = (model: string) => {
    const selected =
      def?.agent === agent.id &&
      def.selection.profileId === profile?.id &&
      def.selection.model === model;
    return (
      <Action
        className="wb-secondary"
        aria-pressed={selected}
        onClick={() => (selected ? setAssistantDefault(host) : setDefault(model))}
      >
        {selected && <Check size={14} />}
        {selected ? t("默认 · 取消", "Default · Reset") : t("设为默认", "Set default")}
      </Action>
    );
  };
  return (
    <div className="model-directory">
      <header>
        <strong>{profile?.name ?? agent.label}</strong>
        <Action className="wb-secondary" disabled={dirty} onClick={close}>
          {t("收起", "Close")}
        </Action>
      </header>
      <SettingsRow
        label={t("助手提供的模型", "Provider models")}
        detail={
          profile
            ? t(
                "点击探测后，主机将向以下地址查询模型。",
                "Discover models sends a request to the address below.",
              ) +
              " " +
              profile.baseUrl
            : t("由主机上安装的助手提供。", "Read from the assistant installed on the host.")
        }
      >
        <Action className="wb-secondary" disabled={busy} onClick={() => void load()}>
          <RefreshCw size={14} className={busy ? "animate-spin" : ""} />
          {t("探测模型", "Discover models")}
        </Action>
      </SettingsRow>
      {error && <p role="alert">{error}</p>}
      {available && (
        <div>
          {available.length > 6 && (
            <Field
              value={search}
              className="catalog-field"
              placeholder={t("搜索模型", "Search models")}
              aria-label={t("搜索模型", "Search models")}
              onChange={(e) => filter(e.target.value)}
            />
          )}
          {visible?.slice(0, limit).map((model) => (
            <SettingsRow key={model} label={model}>
              {defaultButton(model)}
            </SettingsRow>
          ))}
          {!visible?.length && <p role="status">{t("暂无匹配模型", "No matching models")}</p>}
          {!!visible && visible.length > limit && (
            <Action onClick={() => more((n) => n + 20)} className="wb-secondary">
              {t("显示更多", "Show more")}
            </Action>
          )}
        </div>
      )}
      <SettingsRow
        label={t("手动添加 · 此设备", "Custom models · This device")}
        detail={
          profile
            ? t(
                "费用按 API 配置中的单价估算。删除条目不会改变已有会话。",
                "Costs use API profile prices. Removing a model preserves existing chats.",
              )
            : t(
                "供助手未返回完整目录时使用。请核对模型 ID。",
                "Add model IDs missing from discovery. Check the exact ID.",
              )
        }
      >
        <Action disabled={!!writing} className="wb-secondary" onClick={() => configure({ id: "" })}>
          <Plus size={14} />
          {t("添加模型", "Add model")}
        </Action>
      </SettingsRow>
      {writing && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            persist();
          }}
        >
          <label>
            {t("完整模型 ID", "Full model ID")}
            <Field
              required
              maxLength={256}
              autoComplete="off"
              spellCheck={false}
              value={target}
              className="catalog-field"
              onChange={(e) => edit(e.target.value)}
            />
          </label>
          <label>
            {t("显示名称（可选）", "Display name (optional)")}
            <Field
              maxLength={96}
              value={alias}
              className="catalog-field"
              onChange={(e) => name(e.target.value)}
            />
          </label>
          {(duplicate || changed || (!!id && !valid)) && (
            <p role="alert">
              {duplicate
                ? t("此模型已配置", "Already configured")
                : changed
                  ? t(
                      "该条目已更改，请取消后重新打开。",
                      "Entry changed. Cancel and reopen to compare.",
                    )
                  : t(
                      "模型 ID 不能包含空格或控制字符。",
                      "Use an ID without spaces or control characters.",
                    )}
            </p>
          )}
          <footer>
            <Action type="button" className="wb-secondary" onClick={() => configure()}>
              {t("取消", "Cancel")}
            </Action>
            <Action className="wb-primary" type="submit" disabled={!valid || changed}>
              {t("保存模型", "Save model")}
            </Action>
          </footer>
        </form>
      )}
      {byProfile.map((m) => (
        <SettingsRow
          key={m.id}
          label={m.name || m.id}
          detail={
            (m.name ? m.id + " · " : "") +
            (available?.includes(m.id)
              ? t("已在目录中找到", "Listed by provider")
              : t("未验证", "Unverified"))
          }
        >
          {defaultButton(m.id)}
          <Action
            className="wb-secondary"
            aria-label={t("编辑 ", "Edit ") + m.id}
            disabled={!!writing}
            onClick={() => configure(m)}
          >
            <Pencil size={14} />
          </Action>
          <Action
            className="wb-secondary"
            aria-label={t("移除 ", "Remove ") + m.id}
            disabled={!!writing}
            onClick={() => {
              if (
                save(models.filter((x) => x !== m)) &&
                def?.agent === agent.id &&
                def.selection.model === m.id &&
                def.selection.profileId === profile?.id
              )
                setAssistantDefault(host);
            }}
          >
            <Trash2 size={14} />
          </Action>
        </SettingsRow>
      ))}
    </div>
  );
}

export function ModelSettings() {
  const zh = store((s) => s.locale === "zh");
  const t = (a: string, b: string) => (zh ? a : b);
  const host = store((s) => s.activeNodeId);
  const agents = store((s) => s.agents);
  const profiles = store((s) => s.apiProfiles);
  const instances = store((s) => s.providerInstances);
  const preferred = useModelSettings((s) => s.provider);
  const [editing, open] = useState<string>();
  const defs = useAssistantDefault(host);
  useEffect(
    () => () => {
      useModelSettings.setState({ provider: "" });
    },
    [],
  );
  if (!host) return <p>{t("请先连接主机。", "Connect to a host first.")}</p>;
  const rows = agents
    .filter((a) => a.supportsModel && (a.available || a.protocol === "api"))
    .sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred))
    .flatMap((a) =>
      a.protocol === "api"
        ? profiles
            .filter((p) => profileAvailable(p.id, instances))
            .map((profile) => ({ agent: a, profile }))
        : [{ agent: a, profile: undefined as ApiProfile | undefined }],
    );
  return (
    <>
      <h2>{t("模型目录", "Model catalog")}</h2>
      {!rows.length && (
        <p className="wb-note">
          {t(
            "连接支持模型选择的助手，或在下方添加 API 配置。",
            "Connect an assistant with model support or add an API profile below.",
          )}
        </p>
      )}
      {rows.map(({ agent, profile }) => {
        const id = JSON.stringify([agent.id, profile?.id]);
        const preferredModel =
          defs?.agent === agent.id && defs.selection.profileId === profile?.id
            ? defs.selection.model
            : undefined;
        const model = preferredModel || profile?.model || agent.defaultModel;
        if (id === editing)
          return (
            <ModelDirectory
              key={id + profile?.updatedAt}
              agent={agent}
              profile={profile}
              host={host}
              close={() => open(undefined)}
            />
          );
        return (
          <SettingsRow
            key={id}
            label={profile ? "API · " + profile.name : agent.label}
            detail={
              model
                ? (preferredModel
                    ? t("新聊天默认 · ", "New chats · ")
                    : t("主机默认 · ", "Host default · ")) + model
                : t("使用助手提供的目录", "Use the provider catalog")
            }
          >
            <Layers className="settings-entity-icon" size={17} />
            <Action className="wb-secondary" disabled={!!editing} onClick={() => open(id)}>
              {t("管理模型", "Manage models")}
            </Action>
          </SettingsRow>
        );
      })}
    </>
  );
}
