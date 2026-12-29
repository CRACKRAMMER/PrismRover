import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Clock3, Gauge } from "lucide-react";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import {connectedHost, selectedQuotaScope} from "@/store/hostStatus.logic";
import { useV2Store } from "@/store/useV2Store";
import { quotaName, quotaReading, quotaValue, type QuotaTarget } from "./quota.logic";
import { useAnchoredMenu } from "./useAnchoredMenu";
import "./quota.css";

import {saveInterface, useInterface} from "@/store/interfacePreferences";

export function QuotaMeter({provider, selection}: {provider: string; selection: Omit<QuotaTarget, "provider">}) {
  const zh = useWorkbenchStore(s => s.locale === "zh");
  const host = useWorkbenchStore(s => s.activeNodeId);
  const connected = !!useWorkbenchStore(connectedHost);
  const scope = useWorkbenchStore(selectedQuotaScope);
  const cached = useV2Store(s => !connected && scope ? s.quotaHistory.get(scope) : undefined);
  const transport = useWorkbenchStore(s => s.transport);
  const status = useV2Store(s => s.rateLimitHost === host ? s.rateLimitStatus : null);
  const refresh = useV2Store(s => s.refreshRateLimitStatus);
  const preferred = useInterface(s => s.quota);
  const [now, tick] = useState(Date.now);
  const [menu, show] = useState<{page:string; anchor:HTMLElement} | null>(null);
  const id = useId();
  const snap = quotaReading(connected ? status : cached?.report ?? null, {
    provider, model:selection.model, profileId:selection.profileId, instanceId:selection.instanceId,
  }, now, preferred);
  const popup = useAnchoredMenu(menu, () => show(null));
  const t = (a: string, b: string) => zh ? a : b;
  const deadline = snap && Math.min(...[snap.expiresAt, snap.cooldown?.cooldownUntil,
    ...snap.windows.map(w => w.resetsAt)].map(d => d ? Date.parse(d) : Infinity));
  useEffect(() => {
    if (connected && host && preferred !== "hidden") void refresh();
    show(null);
  }, [host, connected, transport, refresh, preferred === "hidden"]);
  useEffect(() => {
    tick(Date.now());
    show(null);
  }, [status, cached, provider, selection.profileId, selection.instanceId, selection.model]);
  useEffect(() => {
    if (deadline == null || !Number.isFinite(deadline)) return;
    const timer = window.setTimeout(() => {
      tick(Date.now());
      show(null);
    }, Math.min(2_100_000_000, Math.max(10, deadline - Date.now() + 5)));
    return () => window.clearTimeout(timer);
  }, [deadline]);
  if (!snap || preferred === "hidden") return null;
  const { primary, cooldown, windows } = snap;
  const label = cooldown ? t("冷却中", "Cooling down") :
    (primary.remainingPercent == null ? quotaName(primary, zh) + " " : "") + quotaValue(primary, zh);
  const title = (cached ? t("离线 · 上次同步 ", "Offline · Last synced ") + new Date(cached.received).toLocaleString() + " · " : "") + (cooldown ? t("冷却至 ", "Cooldown until ") + new Date(cooldown.cooldownUntil).toLocaleTimeString()
    : quotaName(primary, zh) + " · " + t("剩余额度 ", "Remaining ") + label);
  const Icon = cooldown ? Clock3 : Gauge;
  const change = (dimension: string) => {
    if (!saveInterface({quota:dimension})) return;
    show(null);
    menu?.anchor.focus();
  };
  const pinned = windows.some(w => w.kind === preferred) ? preferred : "";
  return <>
    <button type="button" data-testid="quota-meter" className="quota-meter"
      aria-controls={menu ? id : undefined} aria-expanded={!!menu} aria-label={title} title={title}
      data-low={!!cooldown || (primary?.remainingPercent ?? 100) <= 10}
      onClick={e => show(menu ? null : {anchor:e.currentTarget, page:"quota"})}>
      <Icon size={14} aria-hidden/>{cached && t("离线 ", "Offline ")}{label}
    </button>
    {menu && createPortal(
      <div className="quota-menu" ref={popup} id={id} role="group" aria-label={t("额度详情", "Quota details")}>
        <strong>{cached ? t("离线 · 上次报告","Offline · Last report") : t("当前额度", "Current limits")}</strong>
        {cooldown && <p>{title}</p>}
        {windows.length > 0 && <>
          <p>{t("选择要常显的余量", "Choose which remaining limit to show")}</p>
          <button type="button" aria-pressed={!pinned} onClick={() => change("")}>
            <span>{t("自动 · 最低余量", "Auto · lowest remaining")}</span>{!pinned && <Check size={14} />}
          </button>
          {windows.map(w => <button key={w.kind} type="button" aria-pressed={pinned === w.kind}
            onClick={() => change(w.kind)}>
            <span>{quotaName(w, zh)}
              {w.resetsAt && <small>{t("重置于 ", "Resets ") + new Date(w.resetsAt).toLocaleString()}</small>}
            </span>
            <span>{quotaValue(w, zh)}
              {w.limit != null && <small>{w.remaining?.toLocaleString()} / {w.limit.toLocaleString()}</small>}
            </span>
            {pinned === w.kind && <Check size={14} />}
          </button>)}
        </>}
        {snap.observedAt && <small>{t("由供应商报告于 ", "Provider report at ") +
          new Date(snap.observedAt).toLocaleTimeString()}</small>}
        <button type="button" onClick={() => {show(null); useWorkbenchStore.getState().openSettings("usage");}}>
          {t("查看总用量", "View total usage")}
        </button>
      </div>, document.body)}
  </>;
}
