import { useEffect, useRef, useState } from "react";
import type { CoordDevice, CoordPairingToken, RpcResult } from "@prism-rover/protocol";
import { platform } from "@/platform";
import { connectedHost } from "@/store/hostStatus.logic";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Action, Choice } from "../ui/Controls";
import { SettingsRow } from "./GeneralSettings";
import { coordinatorAddress } from "@/store/hostPreferences.logic";

function Directory() {
  const zh = store((s) => s.locale === "zh");
  const t = (a: string, b: string) => (zh ? a : b);
  const transport = store((s) => s.transport);
  const host = store(connectedHost);
  const toast = store((s) => s.showToast);
  const [directory, show] = useState<RpcResult<"coord.device.list">>();
  const [selected, select] = useState<CoordDevice>();
  const [error, fail] = useState("");
  const [role, choose] = useState<CoordPairingToken["role"]>("client");
  const [invite, issue] = useState<CoordPairingToken>();
  const [busy, lock] = useState(false);
  const pending = useRef(false);
  const generation = useRef(0);
  const active = () => {
    const state = store.getState();
    return (
      !!host &&
      connectedHost(state) === host &&
      transport === state.transport &&
      state.access === "control" &&
      state.canManageAgents
    );
  };
  const service = directory?.coordinator;
  const run = async (work: (current: () => boolean) => Promise<void>) => {
    if (!active() || pending.current) return;
    const id = ++generation.current;
    const current = () => id === generation.current && active();
    pending.current = true;
    lock(true);
    fail("");
    try {
      await work(current);
    } catch {
      if (current())
        fail(
          t(
            "未能完成操作。请检查协调服务连接。创建或撤销需同时通过管理员与设备认证。",
            "Check coordinator connectivity. Both administrator and device authentication are required to issue or revoke access.",
          ),
        );
    } finally {
      if (id === generation.current) {
        pending.current = false;
        lock(false);
      }
    }
  };
  useEffect(() => {
    return () => {
      generation.current++;
      pending.current = false;
    };
  }, []);
  useEffect(() => {
    if (!invite) return;
    const timer = setTimeout(
      () => issue(undefined),
      Math.max(0, Math.min(Date.parse(invite.expiresAt) - Date.now(), 300000)),
    );
    return () => clearTimeout(timer);
  }, [invite]);
  const refresh = () =>
    run(async (current) => {
      show(undefined);
      select(undefined);
      issue(undefined);
      const result = await transport.call("coord.device.list", undefined);
      if (current()) show(result);
    });
  const create = () =>
    run(async (current) => {
      if (!service) return;
      const result = await transport.call("coord.token.create", {
        role,
        ttlSeconds: 300,
        expectedCoordinator: service,
      });
      const token = result.pairingToken;
      if (!token?.token || token.role !== role || !(Date.parse(token.expiresAt) > Date.now()))
        throw Error();
      if (current()) issue(token);
    });
  const revoke = (d: CoordDevice) =>
    run(async (current) => {
      if (!service || selected !== d) return;
      const { revoked } = await transport.call("coord.device.revoke", {
        deviceId: d.deviceId,
        expectedCoordinator: service,
      });
      if (!revoked) throw Error();
      if (!current()) return;
      select(undefined);
      show(
        (old) =>
          old && {
            ...old,
            devices: old.devices.map((row) => (row === d ? { ...row, revoked: true } : row)),
          },
      );
    });
  const label = t("配对设备类型", "Pairing device type");
  const ready = service && coordinatorAddress(service) === service;
  return (
    <>
      <SettingsRow
        label={service || t("主机的协调服务", "Host coordinator")}
        detail={t(
          "可选服务。直接配对和工作台权限由主机单独管理。",
          "Optional. The host manages direct pairings and workspace permissions separately.",
        )}
      >
        <Action className="wb-secondary" disabled={busy || !host} onClick={refresh}>
          {directory ? t("刷新", "Refresh") : t("加载设备", "Load devices")}
        </Action>
      </SettingsRow>
      {directory && !ready && (
        <p role="status">
          {t(
            "请更新主机以确认协调服务地址。",
            "Update the host to confirm the coordinator address.",
          )}
        </p>
      )}
      {ready && (
        <SettingsRow
          label={t("一次性配对码", "One-time code")}
          detail={t(
            "5 分钟内有效。仅与可信设备共享。",
            "Valid for five minutes. Share only with a trusted device.",
          )}
        >
          {!invite ? (
            <>
              <Choice
                aria-label={label}
                disabled={busy}
                value={role}
                onChange={(e) => choose(e.target.value === "host" ? "host" : "client")}
              >
                <option value="client">{t("配对端", "Client")}</option>
                <option value="host">{t("主机", "Host")}</option>
              </Choice>
              <Action disabled={busy} className="wb-secondary" onClick={create}>
                {t("生成配对码", "Create code")}
              </Action>
            </>
          ) : (
            <>
              <Action
                className="wb-secondary"
                onClick={async () => {
                  if (!active() || Date.parse(invite.expiresAt) <= Date.now()) return;
                  try {
                    await platform.clipboard.writeText(invite.token);
                    toast(
                      t(
                        "已复制配对码，使用后请清空剪贴板。",
                        "Code copied. Clear the clipboard after use.",
                      ),
                      "success",
                    );
                  } catch {
                    toast(t("无法访问剪贴板", "Clipboard unavailable"), "error");
                  }
                }}
              >
                {t("复制配对码", "Copy code")}
              </Action>
              <Action className="wb-secondary" onClick={() => issue(undefined)}>
                {t("隐藏", "Hide")}
              </Action>
            </>
          )}
        </SettingsRow>
      )}
      {error && <p role="alert">{error}</p>}
      {directory && !directory.devices.length && (
        <p className="wb-note">{t("尚无已注册设备", "No registered devices")}</p>
      )}
      {directory?.devices.map((d) => (
        <div key={d.deviceId}>
          <SettingsRow label={d.alias || d.deviceId} detail={d.role + " · " + d.deviceId}>
            {d.revoked ? (
              <span>{t("已撤销", "Revoked")}</span>
            ) : (
              <Action disabled={busy || !ready} className="wb-secondary" onClick={() => select(d)}>
                {t("撤销…", "Revoke…")}
              </Action>
            )}
          </SettingsRow>
          {selected === d && (
            <div className="settings-disclosure">
              <p>
                {d.alias || d.deviceId} · {d.deviceId} ·{" "}
                {t(
                  "确认从协调服务撤销并断开信令连接？主机直连授权需另外撤销。",
                  "Revoke coordinator access and disconnect signaling? Revoke direct access separately on the host.",
                )}
              </p>
              <Action className="wb-secondary" disabled={busy} onClick={() => select(undefined)}>
                {t("取消", "Cancel")}
              </Action>
              <Action className="wb-secondary" disabled={busy} onClick={() => revoke(d)}>
                {t("确认撤销", "Confirm revocation")}
              </Action>
            </div>
          )}
        </div>
      ))}
    </>
  );
}

export function CoordinatorDevices() {
  const zh = store((s) => s.locale === "zh");
  const host = store(connectedHost);
  return (
    <details>
      <summary>{zh ? "协调服务上的设备" : "Coordinator devices"}</summary>
      {host ? (
        <Directory key={host} />
      ) : (
        <p className="wb-note">{zh ? "主机离线" : "Host offline"}</p>
      )}
    </details>
  );
}
