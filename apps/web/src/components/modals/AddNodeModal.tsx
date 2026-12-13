import { useState, type FormEvent } from "react";
import { Globe, Loader2, Terminal } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

export function AddNodeModal() {
  const t = useT();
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
  const [sshProxyJump, setSshProxyJump] = useState("");
  const [autoBootstrap, setAutoBootstrap] = useState(true);

  const [busy, setBusy] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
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
      {/* Mode Tabs */}
      <div className="mb-4 grid grid-cols-2 gap-1 rounded border border-[#27272A] bg-[#09090B] p-1 text-[11.5px]">
        <button
          type="button"
          onClick={() => setTab("tailscale")}
          className={`flex items-center justify-center gap-1.5 rounded py-1.5 font-medium ${
            tab === "tailscale" ? "bg-[#18181B] text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
          }`}
        >
          <Globe className="h-3.5 w-3.5 text-sky-400" />
          <span>{t("modal.addNode.tabTailscale")}</span>
        </button>
        <button
          type="button"
          onClick={() => setTab("ssh")}
          className={`flex items-center justify-center gap-1.5 rounded py-1.5 font-medium ${
            tab === "ssh" ? "bg-[#18181B] text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
          }`}
        >
          <Terminal className="h-3.5 w-3.5 text-emerald-400" />
          <span>{t("modal.addNode.tabSsh")}</span>
        </button>
      </div>

      <form onSubmit={(e) => void onSubmit(e)} className="space-y-3">
        <div>
          <label className="mb-1 block text-[11px] text-zinc-400">{t("modal.addNode.name")}</label>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={tab === "tailscale" ? "DevBox-A100" : "SG-GPU"}
            autoFocus
            className="prism-focus w-full rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 text-[12px] text-zinc-100"
          />
        </div>

        {tab === "tailscale" ? (
          <>
            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">{t("modal.addNode.url")}</label>
              <input
                type="text"
                required
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://mac-studio.ts.net"
                className="font-mono-num prism-focus w-full rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 text-[12px] text-zinc-100"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">{t("modal.addNode.token")}</label>
              <input
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="prv_…"
                className="font-mono-num prism-focus w-full rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 text-[12px] text-zinc-100"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">
                TLS SHA-256 Certificate Pin (Optional · Zero-CA Direct LAN/Tailscale/ZeroTier)
              </label>
              <input
                type="text"
                value={pinnedFingerprint}
                onChange={(e) => setPinnedFingerprint(e.target.value)}
                placeholder="sha-256 AA:BB:CC:..."
                className="font-mono-num prism-focus w-full rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 text-[11.5px] text-zinc-100"
              />
            </div>
          </>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">{t("modal.addNode.sshHost")}</label>
                <input
                  type="text"
                  required
                  value={sshHost}
                  onChange={(e) => setSshHost(e.target.value)}
                  className="font-mono-num prism-focus w-full rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 text-[12px] text-zinc-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">{t("modal.addNode.sshHostname")}</label>
                <input
                  type="text"
                  required
                  value={sshHostname}
                  onChange={(e) => setSshHostname(e.target.value)}
                  className="font-mono-num prism-focus w-full rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 text-[12px] text-zinc-100"
                />
              </div>
            </div>
            <div className="grid grid-cols-3 gap-2.5">
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">{t("modal.addNode.sshUser")}</label>
                <input
                  type="text"
                  required
                  value={sshUser}
                  onChange={(e) => setSshUser(e.target.value)}
                  className="font-mono-num prism-focus w-full rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 text-[12px] text-zinc-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">{t("modal.addNode.sshPort")}</label>
                <input
                  type="number"
                  value={sshPort}
                  onChange={(e) => setSshPort(e.target.value)}
                  className="font-mono-num prism-focus w-full rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 text-[12px] text-zinc-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">{t("modal.addNode.sshIdentity")}</label>
                <input
                  type="text"
                  value={sshIdentity}
                  onChange={(e) => setSshIdentity(e.target.value)}
                  className="font-mono-num prism-focus w-full rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 text-[12px] text-zinc-100"
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">{t("modal.addNode.sshProxyJump")}</label>
              <input
                type="text"
                value={sshProxyJump}
                onChange={(e) => setSshProxyJump(e.target.value)}
                placeholder="deploy@hk-bastion"
                className="font-mono-num prism-focus w-full rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 text-[12px] text-zinc-100"
              />
            </div>
            <label className="flex cursor-pointer items-center gap-2 rounded border border-[#27272A] bg-[#09090B] px-3 py-2 text-[11.5px] text-zinc-200">
              <input
                type="checkbox"
                checked={autoBootstrap}
                onChange={(e) => setAutoBootstrap(e.target.checked)}
                className="accent-sky-400"
              />
              <span>{t("modal.addNode.autoBootstrap")}</span>
            </label>
          </>
        )}

        {error && (
          <div className="rounded border border-[#F43F5E]/40 bg-[#F43F5E]/10 px-3 py-2 text-[11.5px] text-[#F43F5E]">
            {error}
          </div>
        )}

        {logs.length > 0 && (
          <pre className="font-mono-num max-h-36 overflow-auto rounded border border-[#27272A] bg-[#09090B] p-2.5 text-[11px] text-emerald-300">
            {logs.join("\n")}
          </pre>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={close}
            className="rounded border border-[#27272A] bg-[#18181B] px-3 py-1.5 text-[12px] text-zinc-300 hover:text-zinc-100"
          >
            {t("modal.cancel")}
          </button>
          <button
            type="submit"
            disabled={busy}
            className="prism-focus inline-flex items-center gap-1.5 rounded bg-zinc-100 px-3.5 py-1.5 text-[12px] font-semibold text-[#09090B] hover:bg-white disabled:opacity-50"
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{t("modal.connect")}</span>
          </button>
        </div>
      </form>
    </Modal>
  );
}
