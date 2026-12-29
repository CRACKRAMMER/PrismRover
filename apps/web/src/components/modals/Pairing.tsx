import { Camera, ImagePlus, ShieldAlert } from "lucide-react";
import { Action, Field } from "@/components/ui/Controls";
import { useRef, useState } from "react";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { platform } from "@/platform";
import {
  PairingError,
  parseInvite,
  replacedPin,
  redeem,
  remember,
} from "@/transport/pairing";
import "./hostDevices.css";

async function readQR(file: File) {
  if (
    file.size > 16 * 1024 * 1024 ||
    !/^(image\/(?:png|jpeg|webp|bmp))$/i.test(file.type)
  )
    throw new PairingError(
      "请选择 16 MB 以内的图片 / Choose a PNG, JPEG, WebP or BMP up to 16 MB",
    );
  const { default: jsQR } = await import("jsqr");
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    canvas.width = bitmap.width * scale;
    canvas.height = bitmap.height * scale;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const code = jsQR(
      ctx.getImageData(0, 0, canvas.width, canvas.height).data,
      canvas.width,
      canvas.height,
    );
    if (!code) throw new PairingError("未识别二维码 / QR not found");
    return code.data;
  } finally {
    bitmap.close();
  }
}

export function PairDevice({
  close,
  name,
  onBusy,
}: {
  close: () => void;
  name: string;
  onBusy: (busy: boolean) => void;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [coordToken, setCoordToken] = useState("");
  const [code, setCode] = useState("");
  const [change, verify] = useState<{
    text: string;
    host: string;
    before: string;
    after: string;
  }>();
  const [pending, setPending] = useState<Awaited<ReturnType<typeof redeem>>>();
  const [busy, markBusy] = useState(false);
  const setBusy = (state: boolean) => {
    markBusy(state);
    onBusy(state);
  };
  const [error, setError] = useState("");
  const guard = useRef(false);
  const chooser = useRef<HTMLInputElement>(null);
  const capture = useRef<HTMLInputElement>(null);

  const pair = async (input: string | File, previous?: string) => {
    if (guard.current) return;
    guard.current = true;
    setBusy(true);
    setError("");
    try {
      const text = typeof input === "string" ? input : await readQR(input);
      const parsed = parseInvite(text);
      const before = await replacedPin(parsed);
      if (before && before !== previous) {
        verify({ before, after: parsed.fingerprint, host: parsed.host, text });
        return;
      }
      const configured = useWorkbenchStore
        .getState()
        .coordUrl.trim()
        .replace(/\/+$/, "");
      setPending(
        await redeem(
          text,
          name || (platform.isMobileOS ? "Android" : "Desktop"),
          coordToken.trim(),
          before,
          configured,
        ),
      );
      verify(undefined);
      setCoordToken("");
      setCode("");
    } catch (e) {
      verify(undefined);
      setError(
        e instanceof PairingError
          ? e.message
          : t(
              "无法配对，请检查设备身份和安全存储。",
              "Pairing failed. Check device identity and secure storage.",
            ),
      );
    } finally {
      guard.current = false;
      setBusy(false);
    }
  };
  const connect = async () => {
    if (!pending || guard.current) return;
    guard.current = true;
    setBusy(true);
    setError("");
    try {
      await useWorkbenchStore.getState().addNode(pending.route);
      try {
        await remember(pending.route);
      } catch {
        useWorkbenchStore
          .getState()
          .showToast(
            t(
              "已连接，配对信息未保存。下次需要重新配对。",
              "Connected without saving. Pair again next time.",
            ),
            "error",
          );
      }
      close();
    } catch {
      setError(
        t(
          "暂时无法连接。请先在主机确认设备尾号并授权，再重试。",
          "Verify the device suffix on the host and grant access, then retry.",
        ),
      );
    } finally {
      guard.current = false;
      setBusy(false);
    }
  };
  const picked = (input: HTMLInputElement) => {
    const file = input.files?.[0];
    if (file) void pair(file);
    input.value = "";
  };
  const cancel = () => {
    setPending(undefined);
    verify(undefined);
    setCode("");
    setCoordToken("");
    setError("");
  };
  return (
    <section className="pair-client" aria-busy={busy}>
      {change ? (
        <>
          <strong className="flex items-center gap-2">
            <ShieldAlert size={17} />
            {t("主机证书已变更", "Host certificate changed")}
          </strong>
          <p>
            {change.host} ·{" "}
            {t(
              "只在主机的「远程访问」中核对新指纹后继续。",
              "Compare the new fingerprint with Remote access on the host before continuing.",
            )}
          </p>
          <div>
            {t("旧指纹", "Previous")}
            <code>{change.before}</code>
          </div>
          <div>
            {t("新指纹", "New")}
            <code>{change.after}</code>
          </div>
          <div className="pair-tools">
            <Action disabled={busy} onClick={cancel}>
              {t("取消", "Cancel")}
            </Action>
            <Action
              disabled={busy}
              onClick={() => void pair(change.text, change.before)}
            >
              {t("已核对，重新配对", "Verified, pair again")}
            </Action>
          </div>
        </>
      ) : pending ? (
        <>
          <p>
            {t(
              "请在主机核对设备尾号并授权",
              "Grant access to this device on the host",
            )}{" "}
            · <b>{pending.id.slice(-6)}</b>
          </p>
          <div className="pair-tools">
            <Action disabled={busy} onClick={connect}>
              {t("已确认，连接", "Connect after approval")}
            </Action>
            <Action disabled={busy} onClick={cancel}>
              {t("取消", "Cancel")}
            </Action>
          </div>
        </>
      ) : (
        <>
          <strong>{t("使用主机配对码", "Pair with a host")}</strong>
          <div className="pair-tools">
            {platform.isMobileOS && (
              <>
                <input
                  ref={capture}
                  hidden
                  type="file"
                  accept="image/*"
                  capture="environment"
                  onChange={(e) => picked(e.currentTarget)}
                />
                <Action
                  disabled={busy}
                  onClick={() => capture.current?.click()}
                >
                  <Camera size={15} />
                  {t("拍摄二维码", "Capture QR")}
                </Action>
              </>
            )}
            <input
              ref={chooser}
              hidden
              type="file"
              accept="image/png,image/jpeg,image/webp,image/bmp"
              onChange={(e) => picked(e.currentTarget)}
            />
            <Action disabled={busy} onClick={() => chooser.current?.click()}>
              <ImagePlus size={15} />
              {t("选择二维码", "Choose QR image")}
            </Action>
          </div>
          <div className="flex items-center gap-2">
            <Field
              className="min-w-0 flex-1"
              type="password"
              disabled={busy}
              autoComplete="off"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && code && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void pair(code);
                }
              }}
              placeholder={t("或粘贴配对码", "Or paste invitation")}
            />
            <Action
              className="pair-confirm"
              aria-label={t("请求配对", "Pair device")}
              disabled={!code || busy}
              onClick={() => void pair(code)}
            >
              {t("配对", "Pair")}
            </Action>
          </div>
          <details>
            <summary>
              {t("可选 · 通过协调服务连接", "Optional coordinator")}
            </summary>
            <Field
              type="password"
              value={coordToken}
              disabled={busy}
              autoComplete="off"
              onChange={(e) => setCoordToken(e.target.value)}
              placeholder={t(
                "协调服务客户端配对令牌",
                "Coordinator client pairing token",
              )}
            />
          </details>
        </>
      )}
      {busy && <span role="status">{t("正在连接…", "Connecting…")}</span>}
      {error && (
        <p role="alert" className="break-words text-red-500">
          {error}
        </p>
      )}
    </section>
  );
}
