import { useEffect, useRef, useState, type FormEvent } from "react";
import { KeyRound, Loader2, ShieldCheck, Terminal } from "lucide-react";
import { Checkbox } from "@crackrammer/prism-design-react";
import { platform, type SshBootstrapResult } from "@/platform";
import { Action, Choice, Field } from "@/components/ui/Controls";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import type { HostFormProps } from "./AddNodeModal";

const native = platform.kind === "tauri";
const closeGateway = (id: string) =>
  void platform.native.closeSshGateway(id).catch(() => {});

export function SshConnection({ close, busy, setBusy }: HostFormProps) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const t = useT();
  const label = (cn: string, en: string) => (zh ? cn : en);
  const [host, setHost] = useState("");
  const [user, setUser] = useState("");
  const [port, setPort] = useState("22");
  const [auth, method] = useState(platform.isMobileOS ? "password" : "file");
  const [identity, setIdentity] = useState("~/.ssh/id_ed25519");
  const [key, setKey] = useState<File>();
  const [password, setPassword] = useState("");
  const [jump, setJump] = useState("");
  const [agent, setAgent] = useState(native);
  const [keyCheck, confirm] = useState("");
  const [receipt, wait] = useState<SshBootstrapResult>();
  const [error, fail] = useState("");
  const pending = useRef<string | undefined>(undefined);
  const available = useRef(false);
  const lock = useRef(false);
  useEffect(() => {
    available.current = true;
    return () => {
      available.current = false;
      if (pending.current) closeGateway(pending.current);
    };
  }, []);
  const connect = async (res: SshBootstrapResult) => {
    if (!available.current) {
      closeGateway(res.gatewayId);
      return;
    }
    pending.current = undefined;
    try {
      await useWorkbenchStore.getState().addNode({
        name: host.trim(),
        kind: "tailscale",
        url: "ssh",
        expectedHost: res.expectedHost,
        sshGateway: res.gatewayId,
        pinnedFingerprint: res.dtlsFingerprint,
      });
      if (available.current) close();
    } catch {
      if (!available.current) closeGateway(res.gatewayId);
      else {
        pending.current = res.gatewayId;
        wait(res);
        fail(
          label(
            "请检查主机授权，通道失效时请重新连接。",
            "Check approval on the host. Reconnect if the tunnel has expired.",
          ),
        );
      }
    }
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (lock.current || busy) return;
    lock.current = true;
    setBusy(true);
    fail("");
    try {
      if (receipt) {
        await connect(receipt);
        return;
      }
      const hostname = host.trim();
      const username = user.trim();
      const sshPort = Number(port);
      if (
        !hostname ||
        !username ||
        !Number.isInteger(sshPort) ||
        sshPort < 1 ||
        sshPort > 65535
      ) {
        fail(
          label("请核对 SSH 主机、用户和端口。", "Check host, user and port."),
        );
        return;
      }
      if (!agent) {
        await useWorkbenchStore.getState().addNode({
          kind: "ssh",
          expectedHostKeySha256: keyCheck || undefined,
          host: hostname,
          name: hostname,
          hostname,
          user: username,
          port: sshPort,
          proxyJump: jump.trim() || undefined,
          identityFile: identity.trim() || undefined,
          autoBootstrap: false,
        });
        if (available.current) close();
        return;
      }
      if (auth === "upload" && (!key || key.size > 65536)) {
        fail(
          label(
            "请选择不超过 64 KB 的私钥文件。",
            "Choose a key file up to 64 KB.",
          ),
        );
        return;
      }
      const privateKeyPem = auth === "upload" ? await key?.text() : undefined;
      if (!available.current) return;
      const res = await platform.native.sshBootstrapHost({
        hostname,
        user: username,
        port: sshPort,
        expectedHostKeySha256: keyCheck || undefined,
        password: auth === "password" ? password : undefined,
        passphrase: auth === "password" ? undefined : password || undefined,
        identityFile: auth === "file" ? identity.trim() : undefined,
        privateKeyPem,
      });
      if (!available.current) {
        closeGateway(res.gatewayId);
        return;
      }
      confirm("");
      setKey(undefined);
      setPassword("");
      if (res.access === "pending") {
        pending.current = res.gatewayId;
        wait(res);
      } else await connect(res);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const pin = message.match(/^SSH_CONFIRM:(SHA256:[a-z0-9+/]{43})$/i);
      if (pin) {
        confirm(pin[1]);
        return;
      }
      confirm("");
      if (message.includes("known_hosts"))
        fail(label("请先在主机的 known_hosts 中核验 SSH 主机和跳板机。", "Verify the host and jump in known_hosts first."));
      else if (message.includes("host key changed"))
        fail(
          label(
            "SSH 主机密钥已变化，连接已停止。请在主机上核验密钥。",
            "SSH host key changed. Connection stopped. Verify the key on the host.",
          ),
        );
      else if (message.includes("Local tunnel"))
        fail(
          label(
            "请在主机开启「远程访问 → 仅本机隧道」，或使用新版 proverd 的回环 TLS 服务。",
            "Enable Remote access → Local tunnel on the host, or use an updated loopback TLS daemon.",
          ),
        );
      else if (message.includes("Install proverd"))
        fail(
          label(
            "主机尚未安装 proverd，请先安装到 PATH 或 ~/.prover/bin。",
            "Install proverd on the host in PATH or ~/.prover/bin first.",
          ),
        );
      else if (/identity|key storage|trust storage|key file/i.test(message))
        fail(
          label(
            "无法读取密钥，请核对密钥文件和安全存储。",
            "Check key file and secure storage.",
          ),
        );
      else
        fail(
          label(
            "SSH 连接失败，请核对主机地址、身份凭据和网络。",
            "SSH connection failed. Check host, credentials and network.",
          ),
        );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const cancel = () => {
    if (keyCheck) {
      confirm("");
      return;
    }
    if (receipt) {
      if (pending.current) closeGateway(pending.current);
      pending.current = undefined;
      wait(undefined);
      fail("");
      return;
    }
    close();
  };
  return (
    <form className="host-form" onSubmit={(e) => void submit(e)}>
      {receipt ? (
        <>
          <strong>
            <ShieldCheck size={16} />
            {label(
              "请在主机上核对 SSH 设备",
              "Check this SSH device on the host",
            )}
          </strong>
          <p>
            {label(
              "在远程访问设置中核对尾号并授权。无桌面时，在主机上执行以下只读授权命令。",
              "Grant access in Remote access. For read-only access on a headless host, run this command there.",
            )}
          </p>
          <code>prover device view {receipt.deviceId}</code>
          <small>
            {label(
              "需要控制权限时将 view 改为 control。",
              "For control access, replace view with control.",
            )}
          </small>
        </>
      ) : keyCheck ? (
        <>
          <strong>
            <KeyRound size={16} />
            {label("确认 SSH 主机密钥", "Verify SSH host key")}
          </strong>
          <p>
            {host}:{port} ·{" "}
            {label(
              "首次连接，请用可信渠道核对以下指纹。确认后才会发送登录凭据。",
              "First connection. Verify this fingerprint through a trusted channel before offering credentials.",
            )}
          </p>
          <code>{keyCheck}</code>
        </>
      ) : (
        <>
          <fieldset disabled={busy} className="host-form">
            <div className="host-address">
              <label>
                {t("modal.addNode.sshHostname")}
                <Field
                  required
                  value={host}
                  placeholder="devbox.local"
                  autoCapitalize="off"
                  spellCheck={false}
                  onChange={(e) => setHost(e.target.value)}
                />
              </label>
              <label>
                {t("modal.addNode.sshPort")}
                <Field
                  required
                  type="number"
                  min={1}
                  max={65535}
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                />
              </label>
            </div>
            <label>
              {t("modal.addNode.sshUser")}
              <Field
                required
                value={user}
                autoComplete="username"
                autoCapitalize="off"
                onChange={(e) => setUser(e.target.value)}
              />
            </label>
            {native && !platform.isMobileOS && (
              <label className="host-toggle">
                <Checkbox
                  wrapLabel={false}
                  checked={agent}
                  onChange={(e) => {
                    setAgent(e.target.checked);
                    setPassword("");
                    setKey(undefined);
                  }}
                />
                {label("通过 SSH 连接工作台", "Connect the workbench over SSH")}
              </label>
            )}
            {agent ? (
              <>
                <small>
                  {label(
                    "通过隧道连接主机。如服务尚未运行，会尝试启动已安装的 proverd，仅监听回环地址。",
                    "Tunnel to the host. If needed, start the installed proverd on loopback only.",
                  )}
                </small>
                <label>
                  {label("登录方式", "Authentication")}
                  <Choice
                    value={auth}
                    onChange={(e) => {
                      method(e.target.value);
                      setPassword("");
                      setKey(undefined);
                    }}
                  >
                    {!platform.isMobileOS && (
                      <option value="file">
                        {label("本机密钥路径", "Local key path")}
                      </option>
                    )}
                    <option value="upload">
                      {label("选择密钥文件", "Choose key file")}
                    </option>
                    <option value="password">
                      {label("密码", "Password")}
                    </option>
                  </Choice>
                </label>
                {auth === "upload" && (
                  <label>
                    {label("OpenSSH 私钥", "OpenSSH private key")}
                    <input
                      required
                      type="file"
                      onChange={(e) => setKey(e.target.files?.[0])}
                    />
                  </label>
                )}
                {auth === "file" && (
                  <label>
                    {t("modal.addNode.sshIdentity")}
                    <Field
                      required
                      value={identity}
                      onChange={(e) => setIdentity(e.target.value)}
                    />
                  </label>
                )}
                <label>
                  {auth === "password"
                    ? label("密码", "Password")
                    : label("密钥口令 · 可选", "Passphrase · optional")}
                  <Field
                    type="password"
                    autoComplete="off"
                    required={auth === "password"}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </label>
              </>
            ) : (
              <>
                <small>
                  <Terminal size={15} />
                  {label(
                    "仅在当前桌面打开 SSH 终端，使用本机 SSH 配置。",
                    "Open a terminal using local SSH configuration.",
                  )}
                </small>
                <label>
                  {t("modal.addNode.sshIdentity")}
                  <Field
                    value={identity}
                    onChange={(e) => setIdentity(e.target.value)}
                  />
                </label>
                <label>
                  {t("modal.addNode.sshProxyJump")}
                  <Field
                    value={jump}
                    onChange={(e) => setJump(e.target.value)}
                  />
                </label>
              </>
            )}
          </fieldset>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="host-actions">
        <Action type="button" onClick={cancel} disabled={busy}>
          {keyCheck || receipt ? label("返回", "Back") : t("modal.cancel")}
        </Action>
        <Action type="submit" disabled={busy}>
          {busy && <Loader2 size={15} className="animate-spin" />}
          {keyCheck
            ? label("指纹一致，继续", "Trust matching key")
            : receipt
              ? label("已授权，连接", "Connect after approval")
              : t("modal.connect")}
        </Action>
      </div>
    </form>
  );
}
