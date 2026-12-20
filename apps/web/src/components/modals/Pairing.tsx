import { Action, Field } from "@/components/ui/Controls";
import { useEffect, useState } from "react";
import type { RpcResult } from "@prism-rover/protocol";
import { initialTransport, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { platform } from "@/platform";
import { parseInvite, redeem, remember } from "@/transport/pairing";

export function ManageDevices() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const url = useWorkbenchStore((s) => s.coordUrl);
  const [token, setToken] = useState("");
  const [coordinated, setCoordinated] = useState(false);
  const [invite, setInvite] = useState<RpcResult<"device.invite">>();
  const [devices, setDevices] = useState<RpcResult<"device.list">["devices"]>([]);
  const [error, setError] = useState("");
  const nodeId = initialTransport.localId;
  useEffect(() => {
    if (!nodeId) return;
    let stopped = false;
    const refresh = async () => {
      try {
        const { devices } = await initialTransport.call("device.list", undefined, { nodeId });
        if (!stopped) {
          setDevices(devices);
          if (devices.some((d) => d.access === "pending")) setInvite(undefined);
        }
      } catch (e) {
        if (!stopped) setError(String(e));
      }
    };
    void refresh();
    const timer = setInterval(refresh, 1800);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [nodeId]);
  if (!nodeId) return null;
  return (
    <div className="space-y-2 text-xs">
      {url && (
        <div className="flex gap-2">
          <Field
            className="min-w-0 flex-1"
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="prover-coord host token"
          />
          <Action
            disabled={coordinated}
            onClick={async () => {
              try {
                await initialTransport.call("engine.coordinate", { url, token }, { nodeId });
                setToken("");
                setCoordinated(true);
                setInvite(undefined);
                setError("");
              } catch (e) {
                setError(String(e));
              }
            }}
          >
            {coordinated ? "WebRTC ✓" : zh ? "启用 WebRTC" : "Enable WebRTC"}
          </Action>
        </div>
      )}
      <Action
        className="text-[var(--accent-sky)]"
        onClick={async () => {
          try {
            setError("");
            setInvite(await initialTransport.call("device.invite", undefined, { nodeId }));
          } catch (e) {
            setError(String(e));
          }
        }}
      >
        {zh ? "生成一次性配对码 · 5 分钟有效" : "New invitation · valid for 5 minutes"}
      </Action>
      {invite && (
        <div className="space-y-2">
          <img className="mx-auto w-64" src={invite.image} alt="Pairing QR" />
          <Field className="w-full" readOnly onFocus={(e) => e.target.select()} value={invite.code} />
        </div>
      )}
      {devices.map((d) => (
        <div key={d.id} className="flex flex-wrap gap-3 rounded bg-[var(--bg-elevated)] p-2">
          <span className="mr-auto">
            {d.name} · {d.id.slice(-6)} · {d.access}
          </span>
          {(["view", "control", "revoke"] as const).map((access, i) => (
            <Action
              key={access}
              className="text-[var(--accent-sky)] disabled:opacity-40"
              disabled={access === d.access}
              onClick={async () => {
                try {
                  setError("");
                  await initialTransport.call("device.setAccess", { id: d.id, access }, { nodeId });
                  setDevices((await initialTransport.call("device.list", undefined, { nodeId })).devices);
                } catch (e) {
                  setError(String(e));
                }
              }}
            >
              {zh ? ["只读", "控制", "撤销"][i] : access}
            </Action>
          ))}
        </div>
      ))}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

async function readQR(file: File) {
  const { default: jsQR } = await import("jsqr");
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  canvas.width = bitmap.width * scale;
  canvas.height = bitmap.height * scale;
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const code = jsQR(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
  if (!code) throw new Error("未识别二维码 / QR not found");
  return code.data;
}

export function PairDevice({ close, name }: { close: () => void; name: string }) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const [coordToken, setCoordToken] = useState("");
  const [code, setCode] = useState("");
  const [pending, setPending] = useState<Awaited<ReturnType<typeof redeem>>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pair = async (input: string | File) => {
    setBusy(true);
    setError("");
    try {
      const text = typeof input === "string" ? input : await readQR(input);
      if (coordToken) {
        const parsed = parseInvite(text);
        if (parsed.coordinator?.coordUrl !== useWorkbenchStore.getState().coordUrl.trim().replace(/\/$/, "")) {
          throw new Error("请先在设置中核对协调服务地址 / Verify the coordinator URL in Settings");
        }
      }
      setPending(await redeem(text, name || (platform.isMobileOS ? "Android" : "Desktop"), coordToken));
      setCoordToken("");
      setCode("");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const connect = async () => {
    if (!pending) return;
    setBusy(true);
    try {
      await useWorkbenchStore.getState().addNode(pending.route);
      await remember(pending.route);
      close();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mb-4 space-y-2 rounded-lg border border-[var(--border-subtle)] p-3 text-xs">
      {pending ? (
        <>
          <p>
            {zh ? "在桌面确认设备尾号后连接" : "Confirm this suffix on the desktop"} · <b>{pending.id.slice(-6)}</b>
          </p>
          <Action disabled={busy} onClick={connect}>
            {zh ? "已确认，连接" : "Connect after approval"}
          </Action>
          <Action className="ml-4" onClick={() => setPending(undefined)}>
            {zh ? "取消" : "Cancel"}
          </Action>
        </>
      ) : (
        <>
          <Field
            className="w-full"
            type="password"
            value={coordToken}
            onChange={(e) => setCoordToken(e.target.value)}
            placeholder={zh ? "可选 · 协调服务客户端配对令牌" : "Optional coordinator client pairing token"}
          />
          <label className="cursor-pointer text-[var(--accent-sky)]">
            {zh ? "拍摄或选择配对二维码" : "Capture or select a pairing QR"}
            <Field
              hidden
              disabled={busy}
              type="file"
              accept="image/*"
              capture="environment"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void pair(file);
                e.target.value = "";
              }}
            />
          </label>
          <div className="flex gap-2">
            <Field
              className="min-w-0 flex-1"
              type="password"
              autoComplete="off"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder={zh ? "或粘贴配对码" : "Or paste invitation"}
            />
            <Action disabled={!code || busy} onClick={() => void pair(code)}>
              {zh ? "配对" : "Pair"}
            </Action>
          </div>
        </>
      )}
      {busy && <span>…</span>}
      {error && (
        <p role="alert" className="break-words text-red-500">
          {error}
        </p>
      )}
    </div>
  );
}
