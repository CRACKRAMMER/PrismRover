import type {QuotaReport} from "@/store/hostStatus.logic";
import type { QuotaWindow } from "@prism-rover/protocol";

export interface QuotaTarget {
  provider: string;
  profileId?: string;
  instanceId?: string;
  model?: string;
}

export function quotaReading(status: QuotaReport | null, target: QuotaTarget, now: number, preferred = "") {
  const { provider, profileId, instanceId, model } = target;
  if (status?.cooldownsAvailable===false || !provider || (provider === "api" && !profileId)) return null;
  const key = provider === "api" ? "profile:" + profileId : "cli:" + (instanceId || provider);
  const cooldown = status?.cooldowns?.find(c => c.targetKey === key && c.active &&
    Date.parse(c.cooldownUntil) > now && (provider === "api" || c.provider === provider));
  const match = status?.quotas?.find(s =>
    s.targetKey === key && s.provider === provider && s.model === (provider === "api" ? model ?? "" : "") &&
    Date.parse(s.observedAt) <= now + 30_000 && Date.parse(s.expiresAt) > now);
  const windows = (match?.windows ?? []).filter(w => {
    if (w.resetsAt != null && !(Date.parse(w.resetsAt) > now)) return false;
    if (w.remainingPercent != null) return Number.isFinite(w.remainingPercent)
      && w.remainingPercent >= 0 && w.remainingPercent <= 100;
    return w.remaining != null && Number.isSafeInteger(w.remaining) && w.remaining >= 0;
  });
  if (!windows.length && !cooldown) return null;
  // Never compare a token count to a number of requests or infer an account balance.
  const lowest = windows.filter(w => w.remainingPercent != null)
    .sort((a, b) => a.remainingPercent! - b.remainingPercent!)[0];
  const primary = windows.find(w => w.kind === preferred) ?? lowest ?? windows[0];
  return { primary, windows, observedAt:match?.observedAt, expiresAt:match?.expiresAt, cooldown };
}

export function quotaName(window: QuotaWindow, zh: boolean) {
  const mins = window.minutes ?? 0;
  if (mins && mins % 1440 === 0) return mins / 1440 + (zh ? " 天" : " d");
  if (mins && mins % 60 === 0) return mins / 60 + (zh ? " 小时" : " h");
  if (mins) return mins + (zh ? " 分钟" : " min");
  switch (window.kind) {
    case "requests": return zh ? "请求" : "Requests";
    case "tokens": return "Tokens";
    case "input-tokens": return zh ? "输入" : "Input tokens";
    case "output-tokens": return zh ? "输出" : "Output tokens";
    case "secondary": return zh ? "次窗口" : "Secondary";
    default: return zh ? "主窗口" : "Primary";
  }
}

export function quotaValue(w: QuotaWindow, zh: boolean) {
  if (w.remainingPercent == null) return w.remaining?.toLocaleString(zh ? "zh-CN" : "en-US") ?? "—";
  if (w.remainingPercent > 0 && w.remainingPercent < 1) return "<1%";
  return Math.floor(w.remainingPercent + 1e-9) + "%";
}
