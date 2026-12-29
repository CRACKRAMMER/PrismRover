import { useEffect, useState } from "react";
import { Wifi } from "lucide-react";
import { platform } from "@/platform";
import { connectedHost } from "@/store/hostStatus.logic";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";
import { Action, Field } from "../ui/Controls";
import { EngineCard } from "../Automation";
import { ManageDevices } from "./HostDevices";
import { SettingsRow } from "./GeneralSettings";
import { ThisDevice, PushPreferences } from "./DeviceConnectivity";
import { CoordinatorDevices } from "./CoordinatorDevices";

type RemoteAction = "status" | "upgrade" | "stop" | "clean";
function RemoteServices() {
  const zh = store((s) => s.locale === "zh");
  const t = (a: string, b: string) => (zh ? a : b);
  const targets = store((s) => s.sshTargets);
  const refresh = store((s) => s.refreshSshTargets);
  const manage = store((s) => s.manageRemoteSsh);
  const wake = useV2Store((s) => s.wakeHost);
  const [mac, setMac] = useState("");
  const [broadcast, setBroadcast] = useState("255.255.255.255:9");
  const [ip, setIp] = useState("");
  const [waking, wait] = useState(false);
  const [busy, lock] = useState(false);
  const [review, select] = useState<{ key: string; action: RemoteAction }>();
  const [result, show] = useState<{ key: string; output: string }>();
  const host = store(connectedHost);
  const transport = store((s) => s.transport);
  useEffect(() => {
    if (host) void refresh();
  }, [host, refresh]);
  const labels = {
    status: t("状态", "Status"),
    upgrade: t("升级", "Upgrade"),
    stop: t("停止", "Stop"),
    clean: t("清理", "Clean"),
  };
  const macOK = /^([\da-f]{2}[:-]){5}[\da-f]{2}$|^[\da-f]{12}$/i.test(mac.trim());
  return (
    <section>
      <h2>{t("远程维护", "Remote management")}</h2>
      <details id="settings-ssh-targets">
        <summary>
          {t("SSH 主机", "SSH hosts")} · {targets.length}
        </summary>
        <p className="wb-note">
          {t(
            "管理远程会话服务。SSH 私钥保留在本机。",
            "Manage remote session services. SSH private keys stay on this device.",
          )}
        </p>
        {!targets.length && (
          <p className="wb-note">
            {t("从主机菜单添加 SSH 连接。", "Add an SSH connection from the host menu.")}
          </p>
        )}
        {targets.map((s) => {
          const identity = s.user + "@" + s.hostname + ":" + s.port;
          const key = JSON.stringify([
            s.id,
            identity,
            s.remoteBinPath,
            s.proxyJump,
            s.identityFile,
          ]);
          const run = async (action: RemoteAction) => {
            if (!host || busy || transport !== store.getState().transport) return;
            if (action !== "status" && (review?.key !== key || review.action !== action)) {
              select({ key, action });
              show(undefined);
              return;
            }
            lock(true);
            select(undefined);
            try {
              const output = await manage(s.id, action);
              show({ key, output });
            } catch {
              show({
                key,
                output: t(
                  "请核对远程服务状态、主机和 SSH 凭据。",
                  "Check service status, host and SSH credentials.",
                ),
              });
            } finally {
              lock(false);
            }
          };
          return (
            <div key={key}>
              <SettingsRow
                label={s.name}
                detail={[identity, s.remoteOs, s.remoteArch, s.remoteVersion || s.status]
                  .filter(Boolean)
                  .join(" · ")}
              >
                {(Object.keys(labels) as RemoteAction[]).map((k) => (
                  <Action
                    key={k}
                    className="wb-secondary"
                    disabled={!host || busy}
                    onClick={() => run(k)}
                  >
                    {labels[k]}
                  </Action>
                ))}
              </SettingsRow>
              {review?.key === key && (
                <div className="settings-disclosure">
                  <p>
                    {labels[review.action]} · {identity}
                  </p>
                  <p>
                    {t(
                      "会影响此主机的会话服务。请先检查运行中的任务，确认后继续。",
                      "This affects the session service on this host. Review running work before continuing.",
                    )}
                  </p>
                  <Action className="wb-secondary" onClick={() => select(undefined)}>
                    {t("取消", "Cancel")}
                  </Action>
                  <Action
                    className="wb-secondary"
                    disabled={!host || busy}
                    onClick={() => run(review.action)}
                  >
                    {t("确认", "Confirm ") + labels[review.action]}
                  </Action>
                </div>
              )}
              {result?.key === key && <pre role="status">{result.output}</pre>}
            </div>
          );
        })}
      </details>
      <details id="settings-wol" data-testid="settings-wol-section">
        <summary>{t("局域网唤醒", "Wake-on-LAN")}</summary>
        <div className="device-fields">
          <label>
            {t("MAC 地址", "MAC address")}
            <Field
              placeholder="AA:BB:CC:DD:EE:FF"
              value={mac}
              aria-invalid={!!mac && !macOK}
              onChange={(e) => setMac(e.target.value)}
            />
          </label>
          <label>
            {t("广播地址", "Broadcast address")}
            <Field value={broadcast} onChange={(e) => setBroadcast(e.target.value)} />
          </label>
          <label>
            {t("探测 IP（可选）", "Probe IP (optional)")}
            <Field placeholder="192.168.1.20" value={ip} onChange={(e) => setIp(e.target.value)} />
          </label>
        </div>
        <Action
          className="wb-secondary"
          disabled={waking || !host || !macOK || !broadcast.trim()}
          onClick={async () => {
            wait(true);
            try {
              await wake(mac.trim(), broadcast.trim(), ip.trim() || undefined, 7420);
            } finally {
              wait(false);
            }
          }}
        >
          {t("发送唤醒包", "Send wake packet")}
        </Action>
      </details>
    </section>
  );
}

export function HostSettings() {
  const zh = store((s) => s.locale === "zh");
  const t = (a: string, b: string) => (zh ? a : b);
  const owner = store((s) => s.canManageAgents && s.access === "control");
  const setModal = store((s) => s.setModal);
  const node = store((s) => s.nodes.find((x) => x.id === s.activeNodeId));
  const online = store(connectedHost);
  const [engineOpen, showEngine] = useState(false);
  const name = node?.name || t("当前主机", "Current host");
  const status = online ? t("已连接", "Connected") : t("离线", "Offline");
  return (
    <div className="host-settings">
      <section>
        <SettingsRow
          label={name}
          detail={[status, node?.version, node?.linkKind, node?.rttMs ? node.rttMs + " ms" : ""]
            .filter(Boolean)
            .join(" · ")}
        >
          <Action
            className="wb-secondary"
            data-testid="settings-open-diagnostics-btn"
            onClick={() => setModal("diagnosticsOpen", true)}
          >
            <Wifi size={15} />
            {t("网络诊断", "Network Diagnostics")}
          </Action>
        </SettingsRow>
        {!owner && (
          <p className="wb-note">
            {t(
              "请在主机上设置配对权限、后台服务和 SSH 连接。",
              "Manage pairings, background services and SSH on the host.",
            )}
          </p>
        )}
      </section>
      {window.AndroidPush && <PushPreferences bridge={window.AndroidPush} />}
      {owner && !platform.isMobileOS && (
        <section id="settings-sharing">
          <h2>{t("设备与访问", "Devices and access")}</h2>
          {platform.kind === "tauri" && <ManageDevices />}
          <CoordinatorDevices />
          <details onToggle={(e) => showEngine(e.currentTarget.open)}>
            <summary>{t("后台服务与升级", "Background service and updates")}</summary>
            {engineOpen && online && <EngineCard key={online} />}
            {!online && <p role="status">{status}</p>}
          </details>
        </section>
      )}
      <ThisDevice />
      {owner && !platform.isMobileOS && <RemoteServices />}
    </div>
  );
}
