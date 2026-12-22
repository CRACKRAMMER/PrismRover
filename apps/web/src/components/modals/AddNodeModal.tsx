import { Checkbox } from "@crackrammer/prism-design-react";
import { Action, Field } from "@/components/ui/Controls";
import { PairDevice } from "./Pairing";
import { platform } from "@/platform";
import { useState, type FormEvent } from "react";
import { Globe, Loader2, Terminal } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

export function AddNodeModal() {
  const t = useT();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const open = useWorkbenchStore((s) => s.addNodeOpen);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const addNode = useWorkbenchStore((s) => s.addNode);

  const [tab, setTab] = useState<"tailscale" | "ssh">("tailscale");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("wss://192.168.1.42:7420");
  const [token, setToken] = useState("");
  const [pinnedFingerprint, setPinnedFingerprint] = useState("");

  const [sshHost, setSshHost] = useState("sg-gpu");
  const [sshHostname, setSshHostname] = useState("10.20.4.18");
  const [sshUser, setSshUser] = useState("ubuntu");
  const [sshPort, setSshPort] = useState("22");
  const [sshIdentity, setSshIdentity] = useState("~/.ssh/id_ed25519");
  const [sshPrivateKeyPem, setSshPrivateKeyPem] = useState("");
  const [sshPassword, setSshPassword] = useState("");
  const [sshProxyJump, setSshProxyJump] = useState("");
  const [autoBootstrap, setAutoBootstrap] = useState(true);

  const [busy, setBusy] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    setToken("");
    setSshPassword("");
    setSshPrivateKeyPem("");
    setPinnedFingerprint("");
    setLogs([]);
    setError(null);
    setModal("addNodeOpen", false);
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setLogs([]);
    try {
      if (
        tab === "ssh" &&
        platform.kind === "tauri" &&
        autoBootstrap &&
        (sshPrivateKeyPem.trim() || sshPassword || !useWorkbenchStore.getState().activeNodeId)
      ) {
        const res = await platform.native.sshBootstrapHost({
          hostname: sshHostname.trim(),
          port: Number(sshPort) || 22,
          user: sshUser.trim() || "root",
          privateKeyPem: sshPrivateKeyPem.trim() || undefined,
          identityFile: sshIdentity.trim() || undefined,
          password: sshPassword || undefined,
          trustOnFirstUse: true,
        });
        setLogs(res.logs);
        if (res.remoteWsUrl) {
          await addNode({
            kind: "tailscale",
            name: name.trim() || sshHost.trim() || sshHostname.trim(),
            url: res.remoteWsUrl,
            token: res.authToken || undefined,
            pinnedFingerprint: res.dtlsFingerprint || undefined,
          });
        }
        setTimeout(() => close(), 900);
        return;
      }
      const out = await addNode(
        tab === "tailscale"
          ? {
              kind: "tailscale",
              name: name.trim() || url.replace(/^https?:\/\//, "").split("/")[0],
              url: url.trim(),
              token: token.trim() || undefined,
              pinnedFingerprint: pinnedFingerprint.trim() || undefined,
            }
          : {
              kind: "ssh",
              name: name.trim() || sshHost.trim(),
              host: sshHost.trim(),
              hostname: sshHostname.trim(),
              user: sshUser.trim() || "root",
              port: Number(sshPort) || 22,
              identityFile: sshIdentity.trim() || undefined,
              proxyJump: sshProxyJump.trim() || undefined,
              autoBootstrap,
            },
      );
      setLogs(out);
      setTimeout(() => close(), 900);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={close} title={t("modal.addNode.title")}>
      {open && platform.kind === "tauri" && <PairDevice close={close} name={name} />}
      {/* Mode Tabs */}
      <div className="mb-4 grid grid-cols-2 gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1 text-[11.5px]">
        <Action
          type="button"
          onClick={() => setTab("tailscale")}
          className={`flex items-center justify-center gap-1.5 rounded-md py-1.5 font-medium transition-colors ${
            tab === "tailscale"
              ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
              : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          }`}
        >
          <Globe className="h-3.5 w-3.5 text-[var(--accent-sky)]" />
          <span>{t("modal.addNode.tabTailscale")}</span>
        </Action>
        <Action
          type="button"
          onClick={() => setTab("ssh")}
          className={`flex items-center justify-center gap-1.5 rounded-md py-1.5 font-medium transition-colors ${
            tab === "ssh"
              ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
              : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          }`}
        >
          <Terminal className="h-3.5 w-3.5 text-[var(--accent-emerald)]" />
          <span>{t("modal.addNode.tabSsh")}</span>
        </Action>
      </div>

      <form onSubmit={(e) => void onSubmit(e)} className="space-y-3">
        <div>
          <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">{t("modal.addNode.name")}</label>
          <Field
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={tab === "tailscale" ? "DevBox-A100" : "SG-GPU"}
            autoFocus
            className="prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
          />
        </div>

        {tab === "tailscale" ? (
          <>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">{t("modal.addNode.url")}</label>
              <Field
                type="text"
                required
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://mac-studio.ts.net"
                className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">{t("modal.addNode.token")}</label>
              <Field
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="prv_…"
                className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
              />
            </div>
            {platform.kind === "tauri" && <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                {zh ? "TLS SHA-256 证书指纹（首次直连必填）" : "TLS SHA-256 fingerprint (required on first direct connection)"}
              </label>
              <Field
                type="text"
                value={pinnedFingerprint}
                onChange={(e) => setPinnedFingerprint(e.target.value)}
                placeholder="sha-256 AA:BB:CC:..."
                className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
              />
            </div>}
          </>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">{t("modal.addNode.sshHost")}</label>
                <Field
                  type="text"
                  required
                  value={sshHost}
                  onChange={(e) => setSshHost(e.target.value)}
                  className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">{t("modal.addNode.sshHostname")}</label>
                <Field
                  type="text"
                  required
                  value={sshHostname}
                  onChange={(e) => setSshHostname(e.target.value)}
                  className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
                />
              </div>
            </div>
            <div className="grid grid-cols-3 gap-2.5">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">{t("modal.addNode.sshUser")}</label>
                <Field
                  type="text"
                  required
                  value={sshUser}
                  onChange={(e) => setSshUser(e.target.value)}
                  className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">{t("modal.addNode.sshPort")}</label>
                <Field
                  type="number"
                  value={sshPort}
                  onChange={(e) => setSshPort(e.target.value)}
                  className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">{t("modal.addNode.sshIdentity")}</label>
                <Field
                  type="text"
                  value={sshIdentity}
                  onChange={(e) => setSshIdentity(e.target.value)}
                  className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">{t("modal.addNode.sshProxyJump")}</label>
              <Field
                type="text"
                value={sshProxyJump}
                onChange={(e) => setSshProxyJump(e.target.value)}
                placeholder="deploy@hk-bastion"
                className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
              />
            </div>
            {platform.kind === "tauri" && (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    SSH Password (Optional · Direct Bare-Metal Bootstrap)
                  </label>
                  <Field
                    type="password"
                    value={sshPassword}
                    onChange={(e) => setSshPassword(e.target.value)}
                    placeholder="••••••"
                    className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    OpenSSH Private Key PEM (Optional · Android / Mobile)
                  </label>
                  <Field
                    type="password"
                    value={sshPrivateKeyPem}
                    onChange={(e) => setSshPrivateKeyPem(e.target.value)}
                    placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                    className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
                  />
                </div>
              </div>
            )}
            <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[11.5px] text-[var(--text-secondary)]">
              <Checkbox wrapLabel={false}
                checked={autoBootstrap}
                onChange={(e) => setAutoBootstrap(e.target.checked)}
              />
              <span>{t("modal.addNode.autoBootstrap")}</span>
            </label>
          </>
        )}

        {error && (
          <div className="rounded-md border border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/10 px-3 py-2 text-[11.5px] text-[var(--accent-rose)]">
            {error}
          </div>
        )}

        {logs.length > 0 && (
          <pre className="font-mono-num max-h-36 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 text-[11px] text-[var(--accent-emerald)]">
            {logs.join("\n")}
          </pre>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <Action
            type="button"
            onClick={close}
            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            {t("modal.cancel")}
          </Action>
          <Action
            type="submit"
            disabled={busy}
            className="prism-focus inline-flex items-center gap-1.5 rounded-md bg-[var(--btn-primary-bg)] px-3.5 py-1.5 text-[12px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90 disabled:opacity-50"
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{t("modal.connect")}</span>
          </Action>
        </div>
      </form>
    </Modal>
  );
}
