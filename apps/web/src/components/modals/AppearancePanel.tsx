import { saveText } from "@/lib/saveText";
import { useEffect, useId, useRef, useState } from "react";
import { Choice as Select } from "../ui/Controls";
import { Button, Checkbox } from "@crackrammer/prism-design-react";
import { Check, RotateCcw } from "lucide-react";
import type { RpcResult } from "@prism-rover/protocol";
import { platform } from "@/platform";
import { initialTransport, useWorkbenchStore } from "@/store/useWorkbenchStore";
import {
  choices,
  limits,
  defaults,
  configFor,
  exportBackup,
  names,
  importFile,
  activeAppearance,
  useAppearance,
  maxBytes,
  type Local,
  type Design,
} from "@/theme/appearance";
import { useSync, syncNow } from "@/theme/sync";
import { Action, Field } from "@/components/ui/Controls";

import { Segments, SettingsRow } from "./GeneralSettings";
import { useSettingsEditor } from "./useSettingsEditor";
import { saveInterface, useInterface } from "@/store/interfacePreferences";

const tints = ["#305fc2", "#7854bb", "#087c70", "#ae5315", "#344256"];
const labels: Record<string, [string, string]> = {
  density: ["界面密度", "Density"],
  font: ["界面字体", "Typeface"],
  motion: ["动效", "Motion"],
  terminal: ["终端配色", "Terminal"],
  editor: ["编辑器配色", "Editor"],
  fontSize: ["字号", "Text size"],
  radius: ["圆角", "Radius"],
  opacity: ["面板不透明度", "Panel opacity"],
  blur: ["背景模糊", "Blur"],
  auto: ["随预设", "Preset"],
  compact: ["紧凑", "Compact"],
  comfortable: ["宽松", "Spacious"],
  default: ["标准", "Standard"],
  system: ["跟随系统", "System"],
  full: ["完整", "Full"],
  reduced: ["减少", "Reduced"],
  sans: ["无衬线", "Sans"],
  serif: ["衬线", "Serif"],
  mono: ["等宽", "Mono"],
  dark: ["暗色", "Dark"],
  light: ["亮色", "Light"],
  ocean: ["深海", "Ocean"],
  amber: ["琥珀", "Amber"],
  off: ["关闭", "Off"],
  pending: ["等待主机主题", "Waiting for host"],
  ready: ["已同步", "Up to date"],
  offline: ["暂时不可用，自动重试", "Unavailable · retrying"],
  denied: ["请在主机授权此设备", "Enable this device on the host"],
  conflict: ["请选择要保留的外观", "Choose which look to keep"],
};

function SyncPanel({ zh }: { zh: boolean }) {
  const { link, choose, status, conflict } = useSync();
  const nodes = useWorkbenchStore((s) => s.nodes);
  const remote = useWorkbenchStore((s) => s.remoteControlEnabled);
  const local = initialTransport.localId;
  const [devices, setDevices] = useState<RpcResult<"device.list">["devices"]>([]);
  const [enabled, setEnabled] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const saved = useAppearance((s) => s.saved);
  useEffect(() => {
    if (!local || !remote) return;
    let stopped = false;
    Promise.all([
      initialTransport.call("device.list", undefined, { nodeId: local }),
      initialTransport.call("appearance.get", undefined, { nodeId: local }),
    ])
      .then(([d, p]) => {
        if (stopped) return;
        setDevices(d.devices.filter((v) => v.access !== "pending"));
        setEnabled(d.devices.filter((v) => p.devices?.[v.id]).map((v) => v.id));
      })
      .catch((e) => {
        if (!stopped) setError(String(e));
      });
    return () => {
      stopped = true;
    };
  }, [local, remote]);
  const grant = async (id: string, allow: boolean) => {
    if (!local || busy) return;
    setBusy(true);
    setError("");
    const ids = allow ? [...enabled, id] : enabled.filter((k) => k !== id);
    try {
      await initialTransport.call("appearance.configure", { devices: ids }, { nodeId: local });
      setEnabled(ids);
      if (!ids.length && link?.host === local) choose("");
      else if (ids.length && !link) choose(local);
      else void syncNow();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const available = nodes.filter((n) => initialTransport.canSync(n.id) && (n.id !== local || enabled.length > 0));
  return (
    <section className="appearance-section">
      <div className="flex items-center justify-between gap-2">
        <strong>{zh ? "个人设备同步" : "Personal devices"}</strong>
        <span role="status">{labels[status][zh ? 0 : 1]}</span>
      </div>
      <p>
        {zh
          ? "仅同步预设和强调色。本机字号、密度与代码配色保持独立。"
          : "Share presets and accent only. Size, density and code palettes stay local."}
      </p>
      {remote && local && devices.length > 0 && (
        <>
          <p>
            {zh
              ? "允许以下设备读取本机共享外观。开发控制设备可写回。取消全部授权将清空共享副本。"
              : "Grant access on this host. Developers can write back. Removing all grants clears the shared copy."}
          </p>
          {devices.map((d) => (
            <Checkbox
              key={d.id}
              disabled={busy}
              label={d.name + " · " + d.id.slice(-6) + " · " + d.access}
              checked={enabled.includes(d.id)}
              onChange={(e) => void grant(d.id, e.target.checked)}
            />
          ))}
        </>
      )}
      <label className="grid gap-1">
        {zh ? "本设备跟随的主机" : "Sync this device with"}
        <Select disabled={busy} value={link?.host ?? ""} onChange={(e) => choose(e.target.value)}>
          <option value="">{zh ? "关闭本设备同步" : "Off for this device"}</option>
          {link && !available.some((n) => n.id === link.host) && <option value={link.host}>{link.host}</option>}
          {available.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name} · {n.id.slice(-6)}
            </option>
          ))}
        </Select>
      </label>
      {conflict && (
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => void syncNow("receive")}>
            {zh ? "采用主机" : "Use host"} · {names[conflict.value.style]} {conflict.value.accent}
          </Button>
          {conflict.writable && (
            <Button onClick={() => void syncNow("send")}>
              {zh ? "采用本机" : "Use mine"} · {names[saved.shared.style]} {saved.shared.accent}
            </Button>
          )}
          <Button onClick={() => choose("")}>{zh ? "保留本机并关闭同步" : "Keep mine and disconnect"}</Button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function ThemeGallery({zh}:{zh:boolean}) {
  const preference = useWorkbenchStore(s=>s.themePreference);
  const setTheme = useWorkbenchStore(s=>s.setThemePreference);
  const id = useId().replace(/:/g,"");
  return <section id="settings-appearance">
    <h2>{zh?"主题":"Theme"}</h2>
    <div className="settings-looks">
      {(["system","light","dark"] as const).map((mode,i)=> <Action key={mode} data-theme-mode={mode}
        aria-pressed={preference===mode} onClick={()=>setTheme(mode)}>
        <svg viewBox="0 0 230 126" aria-hidden>
          <clipPath id={id+mode}><rect x={mode==="system"?115:0} width={mode==="system"?115:230} height={126}/></clipPath>
          {[false,true].map(dark=>mode===(dark?"light":"dark") ? null :
            <g key={String(dark)} clipPath={dark?"url(#"+id+mode+")":undefined}>
              <rect width={230} height={126} fill={dark?"#3b4760":"#d5e5ff"}/>
              <path d="M0 25L88 72L230 0V126H0" fill={dark?"#4c5d7e":"#bdd2fc"}/>
              <path d="M0 25L104 86L230 38V126H0" fill={dark?"#546799":"#9db9f0"}/>
              <rect x="24" y="14" width="182" height="112" rx="8" fill={dark?"#252830":"white"}/>
              <path d="M72 14H32Q24 14 24 22V118Q24 126 32 126H72Z" fill={dark?"#191c23":"#f4f5f7"}/>
              <path stroke="#98a2b4" strokeWidth="3.5" strokeLinecap="round" d="M33 23h.5m6 0h.5m6 0h.5M33 41h26M33 51h16M33 61h21M87 58h87M87 68h64"/>
              <rect x="124" y="30" width="68" height="16" rx="8" fill={dark?"#1a1d24":"#f4f5f7"}/>
              <rect x="84" y="87" width="108" height="27" rx="9" fill="none" stroke={dark?"#6d7588":"#bec6d6"}/>
              <circle cx="179" cy="100" r="6.5" fill={dark?"#90b5fa":"#4c7be9"}/>
            </g>)}
        </svg>
        <span>{(zh?["跟随系统","浅色","深色"]:["System","Light","Dark"])[i]}{mode===preference&&<Check size={14}/>}</span>
      </Action>)}
    </div>
  </section>;
}

export function AppearancePanel() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const { saved, draft, previous, preview, commit } = useAppearance();
  const value = useAppearance(activeAppearance);
  const { shared, local, custom } = value;
  const config = configFor(value);
  const reader = useRef<HTMLInputElement>(null);
  const {chatSize,editorLayout}=useInterface();
  const t=(a:string,b:string)=>zh?a:b;
  const language=t("设计语言","Design language");
  const size=t("聊天字号","Chat text size");
  const layout=t("专业编辑布局","Editor layout");
  useSettingsEditor(!!draft, {label:t("外观预览","Appearance preview"), save:()=>commit(value), discard:()=>preview()});
  const [msg, message] = useState("");
  const [error, fail] = useState("");
  const [mode, setMode] = useState<"standard" | "full">("standard");
  const label = (key: string) => labels[key]?.[zh ? 0 : 1] ?? key;
  useEffect(() => () => preview(), [preview]);
  function attempt(fn: () => void) {
    fail("");
    message("");
    try {
      fn();
    } catch (e) {
      fail(String(e));
    }
  }
  const adjust = (change: Local) => preview({ ...value, local: { ...local, ...change } });
  const select = (style: Design) =>
    preview({ ...value, shared: { style, accent: shared.accent, config: style === "custom" ? custom : undefined } });
  const text = () => (mode === "standard" ? JSON.stringify(config) : exportBackup(value));
  const [exporting, setExporting] = useState(false);
  async function download() {
    if(exporting)return;
    setExporting(true);fail("");message("");
    try {
      if(await saveText(mode === "standard" ? "prism.json" : "rover-appearance.json",text()))
        message(t("已导出外观","Appearance exported"));
    } catch {fail(t("导出失败，请检查文件位置。","Could not export. Check the file location."))}
    finally {setExporting(false)}
  }
  const fallback = {
    fontSize: config.variables?.fontSize ?? 14,
    radius: config.variables?.radius ?? 8,
    opacity: shared.style === "glass" ? 86 : 100,
    blur: shared.style === "glass" ? 18 : 0,
  };
  return (
    <div className="appearance-panel">
      <ThemeGallery zh={zh}/>
      {draft && <div className="appearance-bar" data-preview>
        <strong>{t("正在预览","Preview")}</strong>
        <Button size="small" onClick={()=>attempt(()=>preview())}>{t("取消","Cancel")}</Button>
        <Button size="small" preset="primary" onClick={()=>attempt(()=>{commit(value);message(t("已应用","Applied"));})}>{t("应用","Apply")}</Button>
      </div>}
      {error && <p role="alert" className="break-words text-[var(--accent-rose)]">{error}</p>}
      {msg && <span role="status">{msg}</span>}
      <section>
        <SettingsRow id="style" label={language} detail={t("使用内置样式或导入 PrismDesign 工坊配置。","Use a preset or import a PrismDesign Workshop configuration.")}>
          <Select value={shared.style} aria-label={language} onChange={e=>select(e.target.value as Design)}>
            {(Object.keys(names) as Design[]).filter(k=>k!=="custom"||custom).map(k=>
              <option key={k} value={k}>{k==="custom" && zh?"已导入":names[k]}</option>)}
          </Select>
        </SettingsRow>
        <SettingsRow label={t("强调色","Accent")}>
          {tints.map((hex) => (
            <Button
              key={hex}
              className="look-accent"
              style={{ background: hex }}
              aria-pressed={shared.accent === hex}
              aria-label={hex}
              onClick={() => preview({ ...value, shared: { ...shared, accent: hex } })}
            >{shared.accent===hex && <Check size={14} color="white"/>}</Button>
          ))}
          <input
            type="color"
            aria-label={zh ? "自定义强调色" : "Custom accent"}
            value={shared.accent ?? config.variables?.light?.accent ?? "#0284c7"}
            onChange={(e) => preview({ ...value, shared: { ...shared, accent: e.target.value } })}
          />
          <Button size="small" onClick={() => preview({ ...value, shared: { ...shared, accent: undefined } })}>
            {zh ? "随预设" : "Preset"}
          </Button>
        </SettingsRow>
      </section>
      <section id="settings-read">
        <h2>{t("阅读与布局","Reading & layout")}</h2>
        <SettingsRow label={size} detail={t("只调整消息正文。","Only change the size of chat messages.")}>
          <Segments label={size} selected={chatSize} items={[[14,"14"],[15,"15"],[16,"16"],[18,"18"]]}
            onSelect={v=>saveInterface({chatSize:v})}/>
        </SettingsRow>
        <SettingsRow label={label("density")} detail={t("控制导航和列表行距。","Space between navigation and list items.")}>
          <Segments label={label("density")} selected={local.density??"auto"}
            items={choices.density.map(v=>[v,label(v)] as const)} onSelect={density=>adjust({density})}/>
        </SettingsRow>
        <SettingsRow label={layout} detail={t("在宽屏上为看板和编辑器分配更多空间。","Give dashboards and editors more space on wide screens.")}>
          <Select value={editorLayout} aria-label={layout} onChange={e=>saveInterface({editorLayout:e.target.value==="keep"?"keep":e.target.value==="wide"?"wide":"auto"})}>
            <option value="auto">{t("自动调整","Automatic")}</option>
            <option value="keep">{t("保留栏宽","Keep widths")}</option>
            <option value="wide">{t("保持加宽","Keep wide")}</option>
          </Select>
        </SettingsRow>
      </section>
      <details className="appearance-section">
        <summary>{t("字体、动效与配色","Typography, motion & colors")}</summary>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {(Object.keys(choices) as (keyof typeof choices)[]).filter(k=>k!=="density").map((k) => (
            <label key={k} className="grid gap-1">
              {label(k)}
              <Select value={local[k] ?? choices[k][0]} onChange={(e) => adjust({ [k]: e.target.value })}>
                {choices[k].map((x) => (
                  <option key={x} value={x}>
                    {x === "auto" && (k === "terminal" || k === "editor")
                      ? zh
                        ? "跟随应用"
                        : "Application"
                      : label(x)}
                  </option>
                ))}
              </Select>
            </label>
          ))}
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {(Object.keys(limits) as (keyof typeof limits)[]).map((k) => (
            <div key={k} className="flex items-center gap-2">
              <label className="flex flex-1 flex-col gap-1">
                {label(k)} · {local[k] ?? fallback[k]}
                {k === "opacity" ? "%" : "px"}
                <input
                  type="range"
                  min={limits[k][0]}
                  max={limits[k][1]}
                  value={local[k] ?? fallback[k]}
                  onChange={(e) => adjust({ [k]: e.target.valueAsNumber })}
                />
              </label>
              <Button
                size="small"
                iconOnly
                icon={<RotateCcw size={13} />}
                aria-label={(zh ? "重置" : "Reset ") + label(k)}
                disabled={local[k] === undefined}
                onClick={() => adjust({ [k]: undefined })}
              />
            </div>
          ))}
        </div>
      </details>
      <section id="settings-import" className="appearance-section">
        <h2>{t("设计配置","Design configuration")}</h2>
        <div className="flex flex-wrap gap-2">
          <Button size="small" disabled={!previous||!!draft} onClick={()=>attempt(()=>preview(previous))}>{t("上次外观","Previous")}</Button>
          <Button size="small" onClick={()=>attempt(()=>preview(defaults))}>{t("恢复默认","Reset")}</Button>
        </div>
        <strong>{zh ? "导入与导出" : "Import and export"}</strong>
        <p>
          {zh
            ? "工坊文件只包含兼容的设计配置。完整备份另含本机外观选项，不包含设备授权。"
            : "Workshop JSON contains compatible design settings. Backups also include local appearance, excluding device grants."}
        </p>
        <Field
          hidden
          ref={reader}
          type="file"
          accept=".json,application/json"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            try {
              if (file.size > maxBytes * 3) throw Error("192 KiB");
              const data = await file.text();
              if (reader.current)
                attempt(() => {
                  preview(importFile(data, value));
                  message(zh ? "已导入预览，应用后生效" : "Imported for preview. Apply to save.");
                });
            } catch (e) {
              fail(String(e));
            }
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={() => reader.current?.click()}>{zh ? "导入文件" : "Import"}</Button>
          <Select
            aria-label={zh ? "导出格式" : "Export format"}
            value={mode}
            onChange={(e) => setMode(e.target.value === "full" ? "full" : "standard")}
          >
            <option value="standard">prism.json</option>
            <option value="full">{zh ? "外观备份" : "Backup"}</option>
          </Select>
          <Button
            onClick={() =>
              void platform.clipboard
                .readText()
                .then((data) => {
                  if (reader.current) attempt(() => preview(importFile(data, value)));
                })
                .catch((e) => fail(String(e)))
            }
          >
            {zh ? "粘贴导入" : "Paste JSON"}
          </Button>
          <Button disabled={exporting} onClick={download}>{zh ? "导出" : "Export"}</Button>
          <Button
            onClick={() =>
              void platform.clipboard
                .writeText(text())
                .then(() => message(zh ? "已复制" : "Copied"))
                .catch((e) => fail(String(e)))
            }
          >
            {zh ? "复制" : "Copy"}
          </Button>
        </div>
      </section>
      {!draft && <SyncPanel zh={zh} />}
      {draft && saved.shared.style !== shared.style && (
        <p>
          {zh ? "预览时暂停同步，应用后恢复。" : "Sync pauses during preview. Apply to resume."}
        </p>
      )}
    </div>
  );
}
