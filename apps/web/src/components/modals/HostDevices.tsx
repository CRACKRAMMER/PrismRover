import { QRCode } from "@crackrammer/prism-design-react";
import { Copy, Link2, Radio, ShieldCheck, Smartphone, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  initialTransport,
  useWorkbenchStore as store,
} from "@/store/useWorkbenchStore";
import { Action, Choice, Field } from "@/components/ui/Controls";
import type { RpcResult } from "@prism-rover/protocol";
import { platform } from "@/platform";
import { parseInvite } from "@/transport/pairing";
import "./hostDevices.css";

type Directory = RpcResult<"device.list">;
type Invite = { code: string; expires: number; previous: string[] };

function Invitation({
  invite,
  close,
  zh,
}: {
  invite: Invite;
  close: () => void;
  zh: boolean;
}) {
  const [now, setNow] = useState(Date.now);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const seconds = Math.ceil((invite.expires - now) / 1000);
  if (seconds <= 0)
    return (
      <p role="status">
        {zh
          ? "配对码已过期，请重新生成。"
          : "Invitation expired. Generate a new one to continue."}
      </p>
    );
  return (
    <div className="pair-ticket">
      <div className="pair-qr">
        <QRCode
          value={invite.code}
          size={448}
          label={zh ? "一次性配对二维码" : "One-time pairing QR"}
        />
      </div>
      <div className="pair-help">
        <strong>{zh ? "在手机上扫描二维码" : "Scan from your phone"}</strong>
        <p>
          {zh
            ? "在 PrismRover 中打开「连接主机」，拍摄或选择这张二维码。随后在本机核对设备尾号并授权。"
            : "Open Connect to host in PrismRover and scan this code. Match the device suffix here before granting access."}
        </p>
        <time>
          {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}{" "}
          {zh ? "后过期" : "remaining"}
        </time>
        <Action
          className="pair-inline"
          onClick={async () => {
            try {
              await platform.clipboard.writeText(invite.code);
              setCopied(true);
            } catch {
              store
                .getState()
                .showToast(
                  zh ? "无法访问剪贴板" : "Clipboard unavailable",
                  "error",
                );
            }
          }}
        >
          <Copy size={14} />
          {copied
            ? zh
              ? "已复制"
              : "Copied"
            : zh
              ? "复制配对码"
              : "Copy invitation"}
        </Action>
      </div>
      <Action
        className="pair-hide"
        aria-label={zh ? "隐藏配对码" : "Hide invitation"}
        onClick={close}
      >
        <X size={15} />
      </Action>
    </div>
  );
}

export function ManageDevices() {
  const remote = store((s) => s.remoteControlEnabled);
  const nodeId = store(
    (s) =>
      s.nodes.find(
        (n) => n.id === initialTransport.localId && n.status === "online",
      )?.id,
  );
  // A directory, invitation and in-flight actions belong to exactly one
  // sharing state. Clearing them in an effect would leave the old pairing
  // action live for a render after the host or listener changes.
  return (
    <HostDirectory
      key={JSON.stringify([nodeId, remote])}
      nodeId={nodeId}
      remote={remote}
    />
  );
}

function HostDirectory({
  nodeId,
  remote,
}: {
  nodeId?: string;
  remote: boolean;
}) {
  const zh = store((s) => s.locale === "zh");
  const t = (cn: string, en: string) => (zh ? cn : en);
  const busy = store((s) => s.remoteControlBusy);
  const toggle = store((s) => s.toggleRemoteControl);
  const url = store((s) => s.coordUrl);
  const fingerprint = store(
    (s) => s.nodes.find((n) => n.id === nodeId)?.dtlsFingerprint,
  );
  const [directory, list] = useState<Directory>();
  const [address, choose] = useState("");
  const [error, fail] = useState("");
  const [token, setToken] = useState("");
  const [invite, setInvite] = useState<Invite>();
  const [pending, wait] = useState(false);
  type Device = Directory["devices"][number];
  type Access = "view" | "control" | "revoke";
  const [choice, ask] = useState<{device:Device; access:Access}>();
  const lock = useRef(false);
  const generation = useRef(0);
  const [revision, reload] = useState(0);

  useEffect(() => {
    if (!nodeId || busy || pending) return;
    const epoch = ++generation.current;
    let timer: number | undefined;
    async function sync() {
      try {
        const result = await initialTransport.call("device.list", undefined, {
          nodeId,
        });
        if (generation.current !== epoch || initialTransport.localId !== nodeId)
          return;
        if (result.remote !== undefined && result.remote !== remote) {
          store.setState({ remoteControlEnabled: result.remote });
          return;
        }
        list(result);
        ask(before => before && result.devices.some(d =>
          d.id===before.device.id && d.name===before.device.name && d.access===before.device.access
        ) ? before : undefined);
        setInvite((v) =>
          v &&
          result.devices.some(
            (d) => d.access === "pending" && !v.previous.includes(d.id),
          )
            ? undefined
            : v,
        );
        if (result.addresses?.length)
          choose((old) =>
            result.addresses?.some((a) => a.ip === old)
              ? old
              : (result.addresses?.[0]?.ip ?? ""),
          );
      } catch {
        if (epoch === generation.current) list(undefined);
      } finally {
        if (epoch === generation.current)
          timer = window.setTimeout(sync, remote ? 2200 : 6500);
      }
    }
    void sync();
    return () => {
      generation.current++;
      window.clearTimeout(timer);
    };
  }, [nodeId, remote, busy, pending, revision]);

  const act = async (task: () => Promise<void>) => {
    if (lock.current || !nodeId || initialTransport.localId !== nodeId) return;
    generation.current++;
    lock.current = true;
    wait(true);
    fail("");
    try {
      await task();
    } catch {
      fail(
        t(
          "操作失败，请核对主机连接和授权后重试。",
          "Action failed. Check the host connection and permissions.",
        ),
      );
    } finally {
      lock.current = false;
      wait(false);
      reload((v) => v + 1);
    }
  };
  const apply = (d:Device, access:Access) => void act(async()=>{
    ask(undefined);
    await initialTransport.call("device.setAccess",
      { id:d.id, access, expectedAccess:d.access }, {nodeId});
    list(await initialTransport.call("device.list",undefined,{nodeId}));
  });
  const localOnly = address === "127.0.0.1";
  const blocked = busy || pending;
  const dynamic = directory?.managed === true;
  const endpoint = directory?.endpoints[0];
  return (
    <section className="pair-host" data-testid="host-sharing">
      <header>
        <Radio size={17} aria-hidden="true" />
        <strong>{t("远程访问", "Remote access")}</strong>
        <span className="pair-state" data-on={remote}>
          {remote ? t("已开启", "On") : t("仅本机", "Off")}
        </span>
        <Action
          className={remote ? "pair-stop" : "pair-start"}
          disabled={
            busy ||
            (!remote && pending) ||
            (!remote && !!nodeId && (!directory || (dynamic && !address)))
          }
          onClick={() =>
            void toggle(!remote, remote || !dynamic ? undefined : address)
          }
        >
          {busy
            ? "…"
            : remote
              ? t("关闭访问", "Turn off")
              : !nodeId
                ? t("启动本机服务", "Start local host")
                : t("开启访问", "Turn on")}
        </Action>
      </header>
      {nodeId && !directory && !busy && (
        <p role="status">
          {t("正在核对本机连接…", "Checking local connection…")}
        </p>
      )}
      {!remote && dynamic && (
        <label>
          <span>
            {t("只在所选网络上接受配对", "Pair on this network only")}
          </span>
          <Choice
            disabled={blocked}
            value={address}
            aria-label={t("监听地址", "Network address")}
            onChange={(e) => choose(e.target.value)}
          >
            {directory.addresses?.map((r) => (
              <option key={r.ip} value={r.ip}>
                {r.kind === "loopback"
                  ? t("仅本机隧道", "Local tunnel")
                  : r.interface}{" "}
                · {r.ip}
              </option>
            ))}
          </Choice>
        </label>
      )}
      {remote && endpoint && (
        <div className="pair-endpoint">
          <ShieldCheck size={15} />
          <code>{endpoint}</code>
        </div>
      )}
      <p>
        {dynamic && (localOnly || endpoint?.startsWith("wss://127.0.0.1:"))
          ? t(
              "本机隧道只允许经过端口转发的连接。手机直接配对请选择同一局域网的地址。",
              "This route needs port forwarding. Select a shared LAN address to pair directly from a phone.",
            )
          : remote
            ? t(
                "新设备需要在此授权。关闭访问会断开设备，本机任务继续运行。",
                "New devices need your approval here. Turning access off disconnects them and keeps local work running.",
              )
            : t(
                "开启后，已授权的设备可以重新连接。主机服务退出后，需要重新开启访问。",
                "Approved devices can reconnect when sharing is on. Desktop sharing ends when the host service stops.",
              )}
      </p>
      {remote && directory && (
        <>
          {fingerprint && (
            <details>
              <summary>
                {t("核对主机证书指纹", "Verify host fingerprint")}
              </summary>
              <code>{fingerprint}</code>
            </details>
          )}
          <Action
            className="pair-inline"
            data-testid="pair-issue"
            disabled={blocked || (dynamic && !endpoint && !directory.coordinated)}
            onClick={() =>
              void act(async () => {
                setInvite(undefined);
                const { code } = await initialTransport.call(
                  "device.invite",
                  undefined,
                  { nodeId },
                );
                const { expires } = parseInvite(code);
                if (
                  nodeId === initialTransport.localId &&
                  store.getState().remoteControlEnabled
                )
                  setInvite({
                    code,
                    expires,
                    previous: directory.devices.map((d) => d.id),
                  });
              })
            }
          >
            <Link2 size={15} />
            {invite
              ? t("重新生成配对码", "Replace invitation")
              : t("配对新设备", "Pair a device")}
          </Action>
          {invite && (
            <Invitation
              key={invite.expires}
              invite={invite}
              close={() => setInvite(undefined)}
              zh={zh}
            />
          )}
          {!!url && (
            <details>
              <summary>
                {directory.coordinated
                  ? t("WebRTC 已开启", "WebRTC enabled")
                  : t("通过协调服务连接", "Connect via coordinator")}
              </summary>
              {!directory.coordinated && (
                <div className="pair-tools">
                  <Field
                    type="password"
                    autoComplete="off"
                    placeholder={t("主机配对令牌", "Host pairing token")}
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                  />
                  <Action
                    disabled={blocked}
                    onClick={() =>
                      void act(async () => {
                        await initialTransport.call(
                          "engine.coordinate",
                          { url, token },
                          { nodeId },
                        );
                        setToken("");
                        setInvite(undefined);
                      })
                    }
                  >
                    {t("开启 WebRTC", "Enable WebRTC")}
                  </Action>
                </div>
              )}
            </details>
          )}
        </>
      )}
      {directory?.devices.map((d) => (
        <div className="pair-device" key={d.id}>
          <Smartphone size={16} />
          <div className="pair-identity">
            <strong>{d.name}</strong>
            <code>{d.id.slice(-6)}</code>
          </div>
          <span>
            {d.access === "pending"
              ? t("待授权", "Pending")
              : d.access === "control"
                ? t("可控制", "Control")
                : t("只读", "View")}
          </span>
          <div className="pair-tools">
            {(["view", "control", "revoke"] as const)
              .filter(
                (k) =>
                  k !== d.access &&
                  (remote ||
                    k === "revoke" ||
                    (k === "view" && d.access === "control")),
              )
              .map((k) => (
                <Action
                  key={k}
                  disabled={blocked}
                  className={k === "revoke" ? "pair-stop" : ""}
                  onClick={() => k==="view" ? apply(d,k) : ask({device:d,access:k})}
                >
                  {k === "view"
                    ? t("设为只读", "Allow view")
                    : k === "control"
                      ? t("允许控制", "Allow control")
                      : t("撤销", "Revoke")}
                </Action>
              ))}
          </div>
          {choice?.device.id===d.id && choice.device.name===d.name && choice.device.access===d.access &&
            <div className="pair-confirm settings-disclosure" role="group" aria-label={t("确认设备权限","Confirm access")}>
              <strong>{d.name} · {d.id.slice(-6)}</strong>
              <p>{choice.access==="control"
                ? t("允许此设备发送消息、运行命令并处理审批。权限立即生效。","This device will be able to send prompts, run commands and resolve approvals immediately.")
                : t("立即断开该设备并撤销访问。下次需重新配对，正在运行的任务会保留。","Disconnect and revoke access now. Running tasks continue. This device must pair again.")}</p>
              <Action className="wb-secondary" disabled={blocked} onClick={()=>ask(undefined)}>{t("取消","Cancel")}</Action>
              <Action className={choice.access==="control"?"wb-primary":"wb-secondary pair-stop"}
                disabled={blocked} data-testid="confirm-device-access" onClick={()=>apply(d,choice.access)}>
                {choice.access==="control"?t("确认控制权限","Confirm control"):t("确认撤销","Confirm revocation")}
              </Action>
            </div>}
        </div>
      ))}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
