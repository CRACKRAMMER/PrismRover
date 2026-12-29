import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import type { AutomationSnapshot, PolicyRules } from "@prism-rover/protocol";
import { useVerificationReview } from "@/components/inspector/VerificationReview";
import { Action, Choice, Field, TextField } from "@/components/ui/Controls";
import { VerificationResults } from "@/components/ui/VerificationResults";
import { connectedHost } from "@/store/hostStatus.logic";
import { saveInterface, useInterface } from "@/store/interfacePreferences";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";
import { SettingsRow, Segments } from "./GeneralSettings";
import { policyDraft, policyPatch, type PolicyDraft } from "./policyDraft.logic";
import { useSettingsEditor } from "./useSettingsEditor";

function useCopy() {
  const zh = store((s) => s.locale === "zh");
  return (a: string, b: string) => (zh ? a : b);
}

function CheckEngines() {
  const t = useCopy();
  const transport = store((s) => s.transport);
  const [checking, check] = useState(false);
  const [caps, show] = useState<AutomationSnapshot | null>();
  async function probe() {
    if (checking) return;
    check(true);
    show(undefined);
    try {
      show(await transport.call("automation.run", { op: "capabilities" }, { timeoutMs: 8000 }));
    } catch {
      show(null);
    } finally {
      check(false);
    }
  }
  const available = (ok?: boolean) => (ok ? t("可用", "Available") : t("不可用", "Unavailable"));
  return (
    <>
      <SettingsRow label={t("桌面与浏览器引擎", "Desktop and browser engines")}>
        <Action type="button" className="wb-secondary" disabled={checking} onClick={probe}>
          <RefreshCw size={14} className={checking ? "animate-spin" : ""} />
          {t("检测环境", "Check readiness")}
        </Action>
      </SettingsRow>
      {caps === null && (
        <p role="alert">
          {t("未能获取引擎状态，请重试。", "Could not check readiness. Try again.")}
        </p>
      )}
      {caps && (
        <p role="status" className="settings-disclosure">
          {t("内置浏览器", "Browser")} · {available(!!caps.browser)}　
          {t("虚拟显示", "Virtual display")} ·{" "}
          {(caps.desktop?.isolatedVirtualDisplay && caps.desktop.virtualDisplayBackend) ||
            available(caps.desktop?.isolatedVirtualDisplay)}
          　{t("辅助功能", "Accessibility")} · {available(caps.desktop?.backgroundA11y)}
        </p>
      )}
    </>
  );
}

function HostRules() {
  const t = useCopy();
  const profiles = store((s) => s.apiProfiles);
  const hostName = store((s) => s.nodes.find((n) => n.id === s.activeNodeId)?.name);
  const host = store(connectedHost);
  const rules = useV2Store((s) => s.policyRules);
  const refresh = useV2Store((s) => s.refreshPolicyRules);
  const [loading, load] = useState(true);
  const [edit, begin] = useState<{ base: PolicyRules; form: PolicyDraft }>();
  const [failed, fail] = useState(false);
  const [saving, busy] = useState(false);
  const pending = useRef(false);
  const [accepted, confirm] = useState("");
  useEffect(() => {
    if (!host) return;
    load(true);
    void refresh().finally(() => load(false));
  }, [host, refresh]);
  const base = edit?.base ?? rules;
  const form = edit?.form ?? (base ? policyDraft(base) : null);
  const patch = base && form ? policyPatch(base, form) : null;
  const stale = !!edit && edit.base.revision !== rules?.revision;
  const targets = patch?.changedDestinations.map((id) => profiles.find((p) => p.id === id)) ?? [];
  const unavailable = targets.some((p) => !p);
  const consent = !!patch && (!!targets.length || patch.weaker || patch.changesLimit);
  const scope = JSON.stringify(targets.map((p) => [p?.id, p?.updatedAt, p?.baseUrl]));
  const disabled = saving || stale || !host || !rules?.revision;
  const ready =
    !!edit && !disabled && patch?.valid && !unavailable && (!consent || scope === accepted);
  const reset = () => {
    begin(undefined);
    fail(false);
    confirm("");
  };
  const save = async () => {
    if (!ready || !patch || pending.current) return false;
    pending.current = true;
    busy(true);
    fail(false);
    try {
      const saved = await useV2Store.getState().savePolicyRules(patch.rules);
      if (saved) reset();
      else fail(true);
      return saved;
    } finally {
      pending.current = false;
      busy(false);
    }
  };
  const heading = t("主机权限与预算", "Host permissions and budget");
  useSettingsEditor(!!edit || saving, {
    label: heading,
    save: ready ? save : undefined,
    busy: saving,
    discard: reset,
  });
  if (!base || !form || !patch)
    return (
      <section>
        <p role="status" className="wb-note">
          {!host
            ? t("主机离线", "Host offline")
            : loading
              ? t("正在读取主机规则…", "Loading host policy…")
              : t("无法读取主机规则", "Could not read host policy")}
        </p>
        {host && !loading && (
          <Action className="wb-secondary" onClick={() => void refresh()}>
            {t("重试", "Retry")}
          </Action>
        )}
      </section>
    );
  const update = (change: Partial<PolicyDraft>) => {
    if (disabled) return;
    const draft = { ...form, ...change };
    begin(
      JSON.stringify(draft) === JSON.stringify(policyDraft(base))
        ? undefined
        : { base, form: draft },
    );
    confirm("");
    fail(false);
  };
  const toggle = (id: "pause" | "desktop" | "scan", label: string, detail: string) => (
    <SettingsRow label={label} detail={detail}>
      <Action
        type="button"
        className="settings-toggle"
        role="switch"
        aria-label={label}
        aria-checked={form[id]}
        disabled={disabled}
        onClick={() => update({ [id]: !form[id] })}
      />
    </SettingsRow>
  );
  const profile = (id: "compaction" | "judge", label: string, detail: string, fallback: string) => (
    <SettingsRow label={label} detail={detail}>
      <Choice
        aria-label={label}
        className="destination"
        disabled={disabled}
        value={form[id]}
        onChange={(e) => update({ [id]: e.target.value })}
      >
        <option value="">{fallback}</option>
        {form[id] && !profiles.some((p) => p.id === form[id]) && (
          <option disabled value={form[id]}>
            {t("原配置不可用", "Profile unavailable")}
          </option>
        )}
        {profiles.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
            {p.model ? " / " + p.model : ""}
          </option>
        ))}
      </Choice>
    </SettingsRow>
  );
  const list = (id: "allow" | "deny" | "protected", label: string) => (
    <label>
      <span>{label}</span>
      <TextField
        disabled={disabled}
        aria-label={label}
        value={form[id]}
        rows={4}
        spellCheck={false}
        onChange={(e) => update({ [id]: e.target.value })}
      />
    </label>
  );
  const budget = t("每日预算（美元）", "Daily budget (USD)");
  const retries = t("自动修复次数", "Automatic fix attempts");
  return (
    <div className="host-rules">
      <section id="settings-budget">
        <h2>{t("主机预算", "Host budget")}</h2>
        <SettingsRow
          label={budget}
          detail={t(
            "填 0 取消上限。未定价的请求无法计入估算。",
            "Enter 0 for no limit. Estimates exclude unpriced requests.",
          )}
        >
          <Field
            type="number"
            min={0}
            step="any"
            aria-label={budget}
            aria-invalid={!patch.valid}
            disabled={disabled}
            value={form.budget}
            onChange={(e) => update({ budget: e.target.value })}
          />
        </SettingsRow>
        {!patch.valid && (
          <p role="alert">{t("请填写大于等于 0 的金额。", "Enter a nonnegative amount.")}</p>
        )}
        {toggle(
          "pause",
          t("达到上限后暂停", "Pause at the limit"),
          t("暂停新请求和自动修复。", "Pause new requests and automatic fixes."),
        )}
      </section>
      <section>
        <h2>{t("安全规则", "Safeguards")}</h2>
        {toggle(
          "scan",
          t("拦截密钥写入", "Block secret writes"),
          t(
            "检查写入内容中的访问密钥、私钥和令牌。",
            "Check for access keys, private keys and tokens before writing.",
          ),
        )}
        {toggle(
          "desktop",
          t("允许申请桌面控制", "Allow desktop control requests"),
          t(
            "申请仍需单独审批，运行时可以暂停或停止。",
            "Each request still needs approval. Pause or stop at any time.",
          ),
        )}
        <SettingsRow
          label={retries}
          detail={t(
            "验证失败后最多重试的轮数。0 表示关闭。",
            "Maximum rounds after failed verification. Set 0 to turn off.",
          )}
        >
          <Choice
            aria-label={retries}
            disabled={disabled}
            value={form.fixes}
            onChange={(e) => update({ fixes: e.target.value })}
          >
            {[0, 1, 2, 3].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </Choice>
        </SettingsRow>
        <details>
          <summary>{t("命令与文件保护", "Commands and protected files")}</summary>
          <p className="wb-note">
            {t(
              "每行一条规则。先检查命令前缀和受保护路径，再保存到此主机。",
              "One entry per line. Check command prefixes and file patterns before saving on this host.",
            )}
          </p>
          <div className="policy-lists">
            {list("allow", t("允许的命令前缀", "Allowed command prefixes"))}
            {list("deny", t("拒绝的命令", "Denied commands"))}
            {list("protected", t("受保护的路径模式", "Protected path patterns"))}
          </div>
        </details>
        <details>
          <summary>{t("桌面与浏览器能力", "Desktop and browser capabilities")}</summary>
          <CheckEngines />
        </details>
        <details>
          <summary>{t("上下文压缩与评审模型", "Compaction and review models")}</summary>
          {profile(
            "compaction",
            t("上下文压缩", "Context compaction"),
            t(
              "选择 API 后会向该端点发送对话内容。",
              "An API profile sends conversation content to that endpoint.",
            ),
            t("本地处理", "Local processing"),
          )}
          {profile(
            "judge",
            t("方案评审", "Candidate review"),
            t("每次发送前预览并确认。", "Review and confirm before each request."),
            t("本地评分", "Local scoring"),
          )}
        </details>
      </section>
      {consent && !unavailable && (
        <label className="settings-disclosure">
          <input
            type="checkbox"
            checked={scope === accepted}
            disabled={disabled}
            onChange={(e) => confirm(e.target.checked ? scope : "")}
          />
          {t("确认保存后在主机生效", "Apply on the host when saved")} ·{" "}
          {hostName || t("当前主机", "Current host")}
          {patch.weaker && (
            <p>
              {t(
                "部分命令、写入或桌面控制限制将放宽。",
                "Some command, write or desktop controls will be relaxed.",
              )}
            </p>
          )}
          {patch.changesLimit && (
            <p>
              {t(
                "每日可用预算将增加或取消限制。",
                "The daily spending limit will increase or be removed.",
              )}
            </p>
          )}
          {targets.map(
            (p) =>
              p && (
                <p key={p.id}>
                  {t("允许发送到 ", "Allow delivery to ")}
                  {p.name} · {p.baseUrl}
                </p>
              ),
          )}
        </label>
      )}
      {unavailable && (
        <p role="alert">
          {t(
            "所选配置已不可用，请重新选择。",
            "The destination is unavailable. Choose another profile.",
          )}
        </p>
      )}
      {(!rules?.revision || !host || stale || failed) && (
        <p role="alert">
          {stale
            ? t(
                "主机配置已更新。已保留你的编辑，放弃修改后可加载新版。",
                "Host settings changed. Your edits are still here. Discard them to load the new version.",
              )
            : t(
                "无法保存主机设置。请检查连接并重试。",
                "Cannot save host settings. Check your connection and retry.",
              )}
          <Action
            className="wb-secondary"
            disabled={!host || saving}
            onClick={() => void refresh()}
          >
            {t("重新读取", "Reload")}
          </Action>
        </p>
      )}
      {edit && (
        <div className="profile-actions" role="group" aria-label={heading}>
          <Action className="wb-primary" disabled={!ready} onClick={save}>
            {saving
              ? t("正在保存…", "Saving…")
              : t("保存权限与预算", "Save permissions and budget")}
          </Action>
          <Action className="wb-secondary" disabled={saving} onClick={reset}>
            {t("放弃修改", "Discard changes")}
          </Action>
        </div>
      )}
    </div>
  );
}

export function TelemetryPolicyTab() {
  const t = useCopy();
  const owner = store((s) => s.canManageAgents && s.access === "control");
  const worktree = store((s) => s.activeWorktreeId);
  const thread = store((s) => s.activeThreadId);
  const active = store((s) => s.threads.find((th) => th.id === s.activeThreadId));
  const policy = useInterface((s) => s.defaultPolicy);
  const verification = useVerificationReview(worktree, thread);
  const checking = useV2Store((s) => !!s.loading.verification);
  const report = useV2Store(
    (s) =>
      (thread ? s.verificationReports[thread] : undefined) ??
      (worktree ? s.verificationReports[worktree] : undefined),
  );
  const mode = t("新聊天默认权限", "Default access for new chats");
  return (
    <>
      <section id="settings-policy">
        <div className="settings-entity-header">
          <h2>{t("会话权限", "Session access")}</h2>
          <Action
            className="wb-secondary"
            data-testid="open-total-usage-btn"
            onClick={() => store.getState().openSettings("usage")}
          >
            {t("查看总用量", "View total usage")}
            <ArrowUpRight size={14} />
          </Action>
        </div>
        <SettingsRow
          label={mode}
          detail={t(
            "只影响本设备新聊天。完全访问需在会话中单独开启。",
            "Applies to new chats on this device. Enable full access per session.",
          )}
        >
          <Segments
            label={mode}
            selected={policy}
            items={[
              ["request_review", t("逐项审批", "Ask first")],
              ["auto", t("自动", "Auto")],
            ]}
            onSelect={(defaultPolicy) => saveInterface({ defaultPolicy })}
          />
        </SettingsRow>
        {active && (
          <SettingsRow label={t("当前会话", "Current session")} detail={active.title}>
            <span>
              {active.policy === "turbo"
                ? t("完全访问", "Full access")
                : active.policy === "request_review"
                  ? t("逐项审批", "Ask first")
                  : t("自动", "Auto")}
            </span>
          </SettingsRow>
        )}
      </section>
      {owner ? (
        <HostRules />
      ) : (
        <p className="settings-disclosure">
          {t("请在主机上调整预算和安全规则。", "Manage budget and safeguards on the host.")}
        </p>
      )}
      {owner && worktree && (
        <section>
          <SettingsRow
            label={t("工作树验证", "Worktree checks")}
            detail={t(
              "运行前查看 prover.yaml 中声明的命令。",
              "Inspect commands declared in prover.yaml before running.",
            )}
          >
            <Action disabled={checking} className="wb-secondary" onClick={verification.toggle}>
              {checking ? t("运行中…", "Running…") : t("查看命令", "Review checks")}
            </Action>
          </SettingsRow>
          {verification.sheet}
          {!verification.sheet && report?.worktreeId === worktree && (
            <VerificationResults report={report} />
          )}
        </section>
      )}
    </>
  );
}
