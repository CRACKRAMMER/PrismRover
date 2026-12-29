import { Action, Field } from "@/components/ui/Controls";
import { platform } from "@/platform";
import { useState, type FormEvent } from "react";
import { Globe, Loader2, ScanLine, Terminal } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { PairDevice } from "./Pairing";
import { SshConnection } from "./SshConnection";
import "./hostDevices.css";

type Method = "pair" | "direct" | "ssh";
const native = platform.kind === "tauri";

export function AddNodeModal() {
  const open = useWorkbenchStore((s) => s.addNodeOpen);
  // Keep credentials and unconsumed codes only for this instance of the form.
  return open ? <ConnectHost /> : null;
}

function ConnectHost() {
  const t = useT();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const setModal = useWorkbenchStore((s) => s.setModal);
  const [method, setMethod] = useState<Method>(native ? "pair" : "direct");
  const [busy, setBusy] = useState(false);
  const close = () => setModal("addNodeOpen", false);
  const options = [
    { key: "pair", label: zh ? "配对" : "Pair", Icon: ScanLine },
    { key: "direct", label: zh ? "直连" : "Direct", Icon: Globe },
    { key: "ssh", label: "SSH", Icon: Terminal },
  ] as const;
  return (
    <Modal open onClose={close} title={t("modal.addNode.title")}>
      <div
        className="host-method"
        role="group"
        aria-label={zh ? "连接方式" : "Connection method"}
      >
        {options
          .filter((m) => native || m.key !== "pair")
          .map(({ key, label, Icon }) => (
            <Action
              key={key}
              type="button"
              aria-pressed={method === key}
              disabled={busy}
              onClick={() => setMethod(key)}
            >
              <Icon size={15} />
              {label}
            </Action>
          ))}
      </div>
      {method === "pair" ? (
        <PairDevice close={close} name="" onBusy={setBusy} />
      ) : method === "ssh" ? (
        <SshConnection close={close} busy={busy} setBusy={setBusy} />
      ) : (
        <DirectConnection close={close} busy={busy} setBusy={setBusy} />
      )}
    </Modal>
  );
}

export type HostFormProps = {
  close: () => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
};
function DirectConnection({ close, busy, setBusy }: HostFormProps) {
  const t = useT();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [pin, setPin] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !url.trim()) return;
    setError("");
    setBusy(true);
    try {
      await useWorkbenchStore
        .getState()
        .addNode({
          kind: "tailscale",
          name: name.trim(),
          url: url.trim(),
          token: token.trim() || undefined,
          pinnedFingerprint: pin.trim() || undefined,
        });
      close();
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : zh
            ? "请检查地址、设备权限和主机证书。"
            : "Check address, device access and certificate.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="host-form" onSubmit={(e) => void submit(e)}>
      <label>
        {t("modal.addNode.url")}
        <Field
          required
          placeholder={native ? "wss://devbox:7420" : "http://127.0.0.1:7420"}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
      </label>
      {native && (
        <label>
          {zh
            ? "主机证书指纹 · 首次直连必填"
            : "Certificate fingerprint · required on first use"}
          <Field
            value={pin}
            onChange={(e) => setPin(e.target.value)}
            placeholder="sha-256 AA:BB:CC:…"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
      )}
      <label>
        {native
          ? zh
            ? "已授权的设备令牌"
            : "Authorized device token"
          : t("modal.addNode.token")}
        <Field
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          autoComplete="off"
          required={native}
        />
      </label>
      <label>
        {t("modal.addNode.name")}
        <Field
          placeholder={
            zh ? "可选 · 默认使用主机名称" : "Optional · use host name"
          }
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="host-actions">
        <Action onClick={close} type="button">
          {t("modal.cancel")}
        </Action>
        <Action type="submit" disabled={busy || !url.trim()}>
          {busy && <Loader2 size={15} className="animate-spin" />}
          {t("modal.connect")}
        </Action>
      </div>
    </form>
  );
}
