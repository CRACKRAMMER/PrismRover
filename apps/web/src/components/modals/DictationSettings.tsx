import { useEffect, useState } from "react";
import { ArrowRight, Plus, X } from "lucide-react";
import { Checkbox } from "@crackrammer/prism-design-react";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { connectedHost } from "@/store/hostStatus.logic";
import { Action, Choice, Field } from "../ui/Controls";
import { SettingsRow } from "./GeneralSettings";
import { editSpeech, speechInput, speechIssue, type SpeechDraft } from "./dictation.logic";
import { useSettingsEditor } from "./useSettingsEditor";

export function DictationSettings() {
  const zh = store((s) => s.locale === "zh");
  const t = (a: string, b: string) => (zh ? a : b);
  const title = t("语音听写 · 主机", "Dictation · Host");
  const available = store(connectedHost);
  const transport = store((s) => s.transport);
  const profiles = store((s) => s.apiProfiles).filter((p) => p.protocol === "openai_compat");
  const [revision, reload] = useState(0);
  const [original, baseline] = useState<SpeechDraft>();
  const [draft, edit] = useState<SpeechDraft>();
  const [approval, allow] = useState("");
  const [state, status] = useState<
    "load" | "ready" | "save" | "failed" | "conflict" | "unavailable"
  >("load");

  useEffect(() => {
    let current = true;
    status("load");
    transport
      .call("speech.getConfig", undefined)
      .then((config) => {
        if (!current) return;
        const data = editSpeech(config);
        baseline(data);
        edit(data);
        allow("");
        status("ready");
      })
      .catch(() => {
        if (current) status("unavailable");
      });
    return () => {
      current = false;
    };
  }, [transport, revision]);

  const profile = profiles.find((p) => p.id === draft?.whisperProfileId);
  const dirty = !!draft && JSON.stringify(original) !== JSON.stringify(draft);
  const issue = draft && speechIssue(draft, profile);
  const api = draft?.mode !== "web_speech" && !!draft?.whisperProfileId;
  const destination =
    api && profile
      ? JSON.stringify([draft?.mode, profile.id, profile.updatedAt, draft.whisperModel])
      : "";
  const changed =
    draft?.mode !== original?.mode ||
    draft?.whisperProfileId !== original?.whisperProfileId ||
    draft?.whisperModel !== original?.whisperModel;
  const confirm = !!destination && changed;
  const busy = state === "save" || state === "load";
  const ready =
    !!available &&
    !!draft?.configRevision &&
    !issue &&
    !busy &&
    state !== "conflict" &&
    (!confirm || destination === approval);
  const discard = () => {
    edit(original);
    allow("");
    if (state === "conflict") reload((r) => r + 1);
    else status("ready");
  };
  const save = async () => {
    const canSave = () => {
      const s = store.getState();
      return (
        s.transport === transport && s.canManageAgents && s.access === "control" && connectedHost(s)
      );
    };
    if (!ready || !draft || !canSave()) return false;
    status("save");
    try {
      const next = editSpeech(
        await transport.call("speech.setConfig", speechInput(draft, profile)),
      );
      if (!canSave()) return false;
      baseline(next);
      edit(next);
      allow("");
      status("ready");
      store.getState().showToast(t("已保存听写设置", "Dictation saved"), "success");
      return true;
    } catch (error) {
      status(String(error).includes("changed") ? "conflict" : "failed");
      return false;
    } finally {
      status((v) => (v === "save" ? "failed" : v));
    }
  };
  useSettingsEditor(dirty, {
    label: title,
    save: ready ? save : undefined,
    busy: state === "save",
    discard,
  });
  const mode = t("识别方式", "Recognition");
  const server = t("转写服务", "Transcription profile");
  const model = t("转写模型", "Transcription model");
  const language = t("识别语言", "Language code");
  const cleanup = t("清理口头语", "Remove filler words");
  const issues = {
    profile: t("请选择已配置密钥的转写服务。", "Choose a profile with a saved API key."),
    model: t("请输入有效的转写模型名称。", "Enter a valid transcription model name."),
    language: t("请检查语言代码，例如 zh 或 en。", "Check the language code, e.g. zh or en."),
    duplicate: t("同一个词只能设置一种替换。", "Specify only one replacement per term."),
    terms: t(
      "每一行都要填完，每项最长 64 个字符。",
      "Complete each pair with up to 64 characters per field.",
    ),
  };
  const change = (patch: Partial<SpeechDraft>) => {
    if (draft && !busy) edit({ ...draft, ...patch });
    if ("whisperProfileId" in patch || "mode" in patch || "whisperModel" in patch) allow("");
  };
  return (
    <section id="settings-speech">
      <h2>{title}</h2>
      {state === "unavailable" ? (
        <Action className="wb-secondary" onClick={() => reload((r) => r + 1)}>
          {t("加载失败，重试", "Could not load · Retry")}
        </Action>
      ) : !draft ? (
        <p role="status">…</p>
      ) : (
        <>
          <SettingsRow
            label={mode}
            detail={t(
              "使用听写时才申请麦克风。系统识别可能调用设备厂商的在线服务。",
              "Microphone access is requested when you dictate. System recognition may use an online service.",
            )}
          >
            <Choice
              aria-label={mode}
              disabled={busy}
              value={draft.mode}
              onChange={(e) => change({ mode: e.target.value as SpeechDraft["mode"] })}
            >
              <option value="hybrid">{t("优先系统识别", "Prefer system")}</option>
              <option value="web_speech">{t("仅系统识别", "System only")}</option>
              <option value="whisper_api">{t("仅转写服务", "API only")}</option>
            </Choice>
          </SettingsRow>
          {draft.mode !== "web_speech" && (
            <SettingsRow
              label={server}
              detail={
                draft.mode === "hybrid"
                  ? t(
                      "系统不支持语音识别时使用。未选择服务时不会向 API 发送录音。",
                      "Used if system recognition is unavailable. No API receives audio without a profile.",
                    )
                  : t(
                      "录音将通过主机发送给所选服务。",
                      "Recordings are sent by the host to the selected profile.",
                    )
              }
            >
              <Choice
                aria-label={server}
                disabled={busy}
                value={draft.whisperProfileId}
                onChange={(e) => change({ whisperProfileId: e.target.value })}
              >
                <option value="">{t("不使用", "None")}</option>
                {draft.whisperProfileId && !profile && (
                  <option disabled value={draft.whisperProfileId}>
                    {t("已不可用", "Unavailable")}
                  </option>
                )}
                {profiles.map((p) => (
                  <option key={p.id} value={p.id} disabled={!p.hasApiKey}>
                    {p.name}
                  </option>
                ))}
              </Choice>
            </SettingsRow>
          )}
          <SettingsRow
            label={cleanup}
            detail={t(
              "从听写结果中移除「嗯」「那个」等常见填充词。",
              "Remove common Chinese and English fillers such as “um”.",
            )}
          >
            <Action
              disabled={busy}
              type="button"
              role="switch"
              className="settings-toggle"
              aria-label={cleanup}
              aria-checked={draft.fillerCleanup}
              onClick={() => change({ fillerCleanup: !draft.fillerCleanup })}
            >
              <span />
            </Action>
          </SettingsRow>
          <details>
            <summary>
              {t("语言与词表", "Language & glossary")} · {draft.words.length}
            </summary>
            <div className="device-fields">
              <label>
                {language}
                <Field
                  disabled={busy}
                  value={draft.language}
                  maxLength={32}
                  placeholder={t("自动", "Automatic")}
                  onChange={(e) => change({ language: e.target.value })}
                />
              </label>
              {api && (
                <label>
                  {model}
                  <Field
                    disabled={busy}
                    value={draft.whisperModel}
                    maxLength={128}
                    onChange={(e) => change({ whisperModel: e.target.value })}
                  />
                </label>
              )}
            </div>
            <p className="wb-note">
              {t(
                "将易识别错误的词替换为准确写法。",
                "Replace misheard words with their correct spelling.",
              )}
            </p>
            {draft.words.map(([from, to], i) => (
              <div className="speech-term" key={i}>
                <Field
                  aria-label={t("原词 ", "Original ") + (i + 1)}
                  disabled={busy}
                  value={from}
                  onChange={(e) =>
                    change({
                      words: draft.words.map((row, j) => (i === j ? [e.target.value, to] : row)),
                    })
                  }
                />
                <ArrowRight size={15} aria-hidden />
                <Field
                  aria-label={t("替换为 ", "Replacement ") + (i + 1)}
                  disabled={busy}
                  value={to}
                  onChange={(e) =>
                    change({
                      words: draft.words.map((row, j) => (i === j ? [from, e.target.value] : row)),
                    })
                  }
                />
                <Action
                  aria-label={t("移除词条 ", "Remove term ") + (i + 1)}
                  disabled={busy}
                  onClick={() => change({ words: draft.words.filter((_, j) => j !== i) })}
                >
                  <X size={15} />
                </Action>
              </div>
            ))}
            <Action
              className="wb-secondary"
              disabled={busy || draft.words.length >= 200}
              onClick={() => change({ words: [...draft.words, ["", ""]] })}
            >
              <Plus size={14} />
              {t("添加词条", "Add term")}
            </Action>
          </details>
          {api && profile && (
            <p className="wb-note">
              {profile.name} · {profile.baseUrl} · {draft.whisperModel}
            </p>
          )}
          {confirm && (
            <label className="speech-consent">
              <Checkbox
                wrapLabel={false}
                disabled={busy}
                checked={approval === destination}
                onChange={(e) => allow(e.target.checked ? destination : "")}
              />
              {t(
                "同意将录音发给此服务，可能产生费用。这将影响使用该主机的设备。",
                "Allow this service to receive audio. Charges may apply. Affects devices using this host.",
              )}
            </label>
          )}
          {!draft.configRevision && (
            <p role="status">{t("更新主机后可编辑。", "Update the host to edit dictation.")}</p>
          )}
          {issue && <p role="alert">{issues[issue]}</p>}
          {state === "conflict" && (
            <p role="alert">
              {t(
                "主机配置已变化。已保留输入，请取消后重新载入。",
                "Host settings changed. Your edits are retained. Cancel to reload.",
              )}
            </p>
          )}
          {state === "failed" && (
            <p role="alert">
              {t("保存失败，已保留输入。", "Save failed. Your edits are retained.")}
            </p>
          )}
          {dirty && (
            <div className="speech-save">
              <Action className="wb-secondary" disabled={busy} onClick={discard}>
                {t("取消", "Cancel")}
              </Action>
              <Action className="wb-primary" disabled={!ready} onClick={() => void save()}>
                {t("保存听写设置", "Save dictation")}
              </Action>
            </div>
          )}
        </>
      )}
    </section>
  );
}
