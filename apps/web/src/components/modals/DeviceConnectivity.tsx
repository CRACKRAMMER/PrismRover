import { useEffect, useState } from "react";
import {
  platform,
  type AndroidPushBridge,
  type DeviceIdentitySummary,
  type StunProbeResult,
} from "@/platform";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Action, Field } from "../ui/Controls";
import { SettingsRow } from "./GeneralSettings";
import { useSettingsEditor } from "./useSettingsEditor";
import { canProbeStun, coordinatorAddress } from "@/store/hostPreferences.logic";

function useCopy() {
  const zh = store((s) => s.locale === "zh");
  return (a: string, b: string) => (zh ? a : b);
}

export function PushPreferences({ bridge }: { bridge: AndroidPushBridge }) {
  const t = useCopy();
  const [target, setTarget] = useState(() => bridge.getDistributor() || "io.heckel.ntfy");
  const read = () => ({
    allowed: bridge.hasNotificationPermission?.() ?? true,
    registered: bridge.isRegistered(),
    endpoint: !!bridge.getEndpoint(),
    keep: bridge.isKeepAliveEnabled(),
    sync: document.documentElement.dataset.pushSync,
  });
  const [state, set] = useState(read);
  const [error, fail] = useState("");
  const toast = store((s) => s.showToast);
  useEffect(() => {
    const update = () => set(read());
    window.addEventListener("prismrover-push-status", update);
    window.addEventListener("prismrover-push-state", update);
    bridge.refreshState();
    return () => {
      window.removeEventListener("prismrover-push-status", update);
      window.removeEventListener("prismrover-push-state", update);
    };
  }, [bridge]);
  const keep = t("后台保持连接", "Keep connected");
  const name = t("分发器包名", "Distributor package");
  return (
    <section id="settings-push">
      <h2>{t("通知与唤醒", "Notifications and wakeups")}</h2>
      <p className="wb-note">
        {t(
          "UnifiedPush 只传递唤醒信号。点按通知后，应用会直连已配对主机获取审批内容。",
          "UnifiedPush sends a wakeup only. Tap the notification to fetch approval details directly from the paired host.",
        )}
      </p>
      {!state.allowed && (
        <SettingsRow label={t("系统通知未授权", "Notifications not allowed")}>
          <Action className="wb-secondary" onClick={() => bridge.requestNotificationPermission?.()}>
            {t("授予权限", "Grant")}
          </Action>
        </SettingsRow>
      )}
      <div className="device-fields">
        <label>
          {name}
          <Field
            value={target}
            placeholder="io.heckel.ntfy"
            aria-label={name}
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => {
              setTarget(e.target.value);
              fail("");
            }}
          />
        </label>
        <Action
          className="wb-secondary"
          disabled={!target.trim()}
          onClick={() => {
            if (!bridge.registerUnifiedPush(target.trim())) {
              fail(t("请检查分发器包名后重试。", "Check the distributor package and retry."));
              return;
            }
            fail("");
            toast(t("已请求分发器注册", "Registration requested"), "info");
            bridge.refreshState();
          }}
        >
          {t("注册 UnifiedPush", "Register Push")}
        </Action>
        {state.registered && (
          <Action
            className="wb-secondary"
            onClick={() => {
              bridge.unregisterUnifiedPush();
              bridge.refreshState();
            }}
          >
            {t("注销", "Unregister")}
          </Action>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {state.endpoint && (
        <p role="status">
          {state.sync === "synced"
            ? t("已同步", "Synced")
            : state.sync === "failed"
              ? t("同步失败，正在重试", "Sync failed, retrying")
              : t("仅本机注册", "Registered locally")}
        </p>
      )}
      <SettingsRow
        label={keep}
        detail={t(
          "使用 Android 前台服务。系统可能限制连接，主机任务仍会继续。",
          "Uses an Android foreground service. System limits can end the connection without stopping host tasks.",
        )}
      >
        <Action
          className="settings-toggle"
          role="switch"
          aria-checked={state.keep}
          aria-label={keep}
          onClick={() => {
            bridge.setKeepAlive(!state.keep);
            bridge.refreshState();
          }}
        />
      </SettingsRow>
    </section>
  );
}

export function ThisDevice() {
  const t = useCopy();
  const [identity, setIdentity] = useState<DeviceIdentitySummary | null>();
  const [rotate, ask] = useState(false);
  const [busy, lock] = useState(false);
  const [stun, setStun] = useState("");
  const [probe, check] = useState<StunProbeResult | null>();
  const [probing, wait] = useState(false);
  const toast = store((s) => s.showToast);
  const saved = store((s) => s.coordUrl);
  const [draft, edit] = useState<string>();
  const value = draft ?? saved;
  const url = coordinatorAddress(value);
  const dirty = value !== saved;
  const title = t("协调服务地址", "Coordinator URL");
  const cancel = () => edit(undefined);
  const save = () => {
    if (url === null || !store.getState().setCoordUrl(url)) return false;
    cancel();
    toast(t("已更新此设备的连接设置", "Connection settings saved on this device"), "success");
    return true;
  };
  // This address is an explicit pairing trust decision. Confirm changes
  // inline before saving. Navigation cannot implicitly accept the address.
  const [allowed, approve] = useState(false);
  const ready = url !== null && (!url || url === saved || allowed);
  useSettingsEditor(dirty || busy, {
    label: title,
    discard: cancel,
    save: ready && !busy ? save : undefined,
    busy,
  });
  useEffect(() => {
    let active = true;
    void platform.native
      .getDeviceIdentity()
      .then((data) => {
        if (active) setIdentity(data);
      })
      .catch(() => {
        if (active) setIdentity(null);
      });
    return () => {
      active = false;
    };
  }, []);
  const rotateCert = async () => {
    if (busy || !identity || !rotate) return;
    lock(true);
    try {
      const next = await platform.native.rotateDtlsCert();
      setIdentity(next);
      ask(false);
      toast(t("已更新本机证书", "Local certificate rotated"), "success");
    } catch {
      toast(
        t(
          "轮换证书失败，请检查安全存储。",
          "Check secure storage and try rotating the certificate again.",
        ),
        "error",
      );
    } finally {
      lock(false);
    }
  };
  const test = async () => {
    if (probing || !canProbeStun(stun)) return;
    wait(true);
    check(undefined);
    try {
      check(await platform.native.probeStun(stun.trim()));
    } catch {
      check(null);
    } finally {
      wait(false);
    }
  };
  return (
    <section>
      <h2>{t("此设备", "This device")}</h2>
      <details id="settings-identity">
        <summary>
          {t("设备身份与证书", "Device identity and certificate")}
          {identity?.needsRotation && t(" · 建议轮换", " · Rotation due")}
        </summary>
        {!identity ? (
          <p className="wb-note">
            {identity === null
              ? t("安全存储不可用。", "Secure storage unavailable.")
              : t("读取中…", "Loading…")}
          </p>
        ) : (
          <>
            <dl className="device-details">
              <dt>Ed25519</dt>
              <dd>{identity.ed25519Pubkey}</dd>
              <dt>DTLS SHA-256</dt>
              <dd>{identity.dtlsFingerprint}</dd>
              <dt>{t("到期日期", "Expires")}</dt>
              <dd>{identity.dtlsExpiresAt.slice(0, 10)}</dd>
            </dl>
            {rotate ? (
              <div className="settings-disclosure">
                <p>
                  {t(
                    "轮换后，本机 DTLS 指纹会改变。其他设备需核对新指纹后才能重新连接。",
                    "Rotation changes this device’s DTLS fingerprint. Verify the new fingerprint on peers before reconnecting.",
                  )}
                </p>
                <Action disabled={busy} className="wb-secondary" onClick={() => ask(false)}>
                  {t("取消", "Cancel")}
                </Action>
                <Action disabled={busy} className="wb-secondary" onClick={rotateCert}>
                  {t("确认轮换", "Confirm rotation")}
                </Action>
              </div>
            ) : (
              <Action className="wb-secondary" onClick={() => ask(true)}>
                {t("轮换证书…", "Rotate certificate…")}
              </Action>
            )}
          </>
        )}
      </details>
      <details id="settings-coord">
        <summary>{t("协调服务与直连检测", "Coordinator and direct connectivity")}</summary>
        <p className="wb-note">
          {t(
            "留空时只使用直连。此地址用于核对新配对和启用 WebRTC，不会自动更换已连接主机。",
            "Leave empty for direct connections. This address verifies new pairings and enables WebRTC. Existing host connections stay unchanged.",
          )}
        </p>
        <div className="device-fields">
          <label>
            {title}
            <Field
              value={value}
              aria-label={title}
              aria-invalid={url === null}
              autoCapitalize="none"
              spellCheck={false}
              onChange={(e) => {
                edit(e.target.value);
                approve(false);
              }}
              placeholder="https://coord.example.com"
            />
          </label>
          {dirty && (
            <>
              <Action className="wb-secondary" onClick={cancel}>
                {t("取消", "Cancel")}
              </Action>
              <Action disabled={!ready} className="wb-primary" onClick={save}>
                {t("保存地址", "Save address")}
              </Action>
            </>
          )}
        </div>
        {url === null && (
          <p role="alert">
            {t(
              "使用不含凭据和查询参数的 HTTPS 地址。本机回环地址可用 HTTP。",
              "Use HTTPS without credentials or parameters. HTTP is limited to loopback.",
            )}
          </p>
        )}
        {dirty && url && url !== saved && (
          <label className="settings-disclosure">
            <input type="checkbox" checked={allowed} onChange={(e) => approve(e.target.checked)} />
            {t("新配对信任此协调服务", "Trust this coordinator for new pairings")} · {url}
          </label>
        )}
        <div className="device-fields">
          <label>
            {t("STUN 地址", "STUN address")}
            <Field
              value={stun}
              onChange={(e) => {
                check(undefined);
                setStun(e.target.value);
              }}
              disabled={probing}
              placeholder="stun.example.com:3478"
              spellCheck={false}
              autoCapitalize="none"
            />
          </label>
          <Action className="wb-secondary" onClick={test} disabled={probing || !canProbeStun(stun)}>
            {t("检测 UDP 直连", "Test direct UDP")}
          </Action>
        </div>
        {probe?.reachable && (
          <p role="status">
            {t("可用", "Available")} · {probe.mappedIp}:{probe.mappedPort} · {probe.rttMs} ms
          </p>
        )}
        {(probe === null || probe?.reachable === false) && (
          <p role="alert">
            {t("无法访问 STUN 服务，请核对地址。", "STUN unreachable. Check the address.")}
          </p>
        )}
      </details>
    </section>
  );
}
