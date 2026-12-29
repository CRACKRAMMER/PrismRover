import {useEffect,useRef,useState} from "react";
import {Gauge,RefreshCw} from "lucide-react";
import {Checkbox} from "@crackrammer/prism-design-react";
import type {ActiveCooldownView,RateLimitGuardStatus} from "@prism-rover/protocol";
import {Action} from "@/components/ui/Controls";
import {quotaName,quotaReading,quotaValue} from "@/components/ui/quota.logic";
import {useWorkbenchStore} from "@/store/useWorkbenchStore";
import {connectedHost, selectedQuotaScope, type QuotaReport} from "@/store/hostStatus.logic";
import {useV2Store} from "@/store/useV2Store";
import {formatCooldownCountdown} from "./usageAnalytics.logic";
import {QuotaClock} from "./quotaClock.logic";
import "./usage.css";

function useQuotaClock(status: QuotaReport|null,refresh:()=>Promise<void>){
  const [now,setNow]=useState(Date.now);
  const [clock]=useState(()=>new QuotaClock());
  useEffect(()=>{
    let timer:ReturnType<typeof setTimeout>|undefined;
    const next=()=>{
      clearTimeout(timer);
      const time=Date.now();
      const {delayMs,refresh:due}=clock.plan(status,time,!document.hidden);
      setNow(time);
      if(due)void refresh();
      if(delayMs!=null)timer=setTimeout(next,delayMs+5);
    };
    document.addEventListener("visibilitychange",next);
    next();
    return ()=>{
      document.removeEventListener("visibilitychange",next);
      clearTimeout(timer);
    };
  },[status,clock,refresh]);
  return now;
}

export function QuotaWindows({zh,settings=false}:{zh:boolean;settings?:boolean}){
  const host=useWorkbenchStore(connectedHost);
  const scope=useWorkbenchStore(selectedQuotaScope);
  const cached=useV2Store(s=>!host && scope ? s.quotaHistory.get(scope):undefined);
  const transport=useWorkbenchStore(s=>s.transport);
  const owner=useWorkbenchStore(s=>!!host && s.access==="control"&&s.canManageAgents);
  const refresh=useV2Store(s=>s.refreshRateLimitStatus);
  const live=useV2Store(s=>host && s.rateLimitHost===host ? s.rateLimitStatus:null);
  const status=live ?? cached?.report ?? null;
  const profiles=useWorkbenchStore(s=>s.apiProfiles);
  const instances=useWorkbenchStore(s=>s.providerInstances);
  const [busy,setBusy]=useState(false);
  const pending=useRef(false);
  const now=useQuotaClock(status,refresh);
  useEffect(()=>{if(host)void refresh()},[host,transport,refresh]);
  const t=(a:string,b:string)=>zh?a:b;
  const current=()=>{
    const wb=useWorkbenchStore.getState();
    return host && connectedHost(wb)===host && wb.transport===transport && wb.access==="control" && wb.canManageAgents;
  };
  const save=async(operation:()=>Promise<boolean>)=>{
    if(!current()||pending.current)return;
    pending.current=true;
    setBusy(true);
    try{
      const saved=await operation();
      if(!saved && current())useWorkbenchStore.getState().showToast(t("记录已变化，请核对最新状态","Record changed. Check the latest status."),"info");
    }catch{
      if(current())useWorkbenchStore.getState().showToast(t("操作未完成，请刷新后重试","Unable to apply changes. Refresh and try again."),"error");
    }finally{
      if(current())void refresh();
      pending.current=false;
      setBusy(false);
    }
  };
  const clear=(c:ActiveCooldownView)=>save(async()=>{
    if(!(Date.parse(c.cooldownUntil)>Date.now()))return false;
    return (await transport.call("rateLimit.clearCooldown",{targetKey:c.targetKey,expectedUpdatedAt:c.updatedAt})).cleared;
  });
  const update=(patch:Partial<RateLimitGuardStatus["config"]>)=>save(async()=>{
    await transport.call("rateLimit.setConfig",patch);
    return true;
  });
  const name=(key:string,provider:string)=>{
    if(key.startsWith("profile:"))return profiles.find(p=>p.id===key.slice(8))?.name||"API";
    return instances.find(i=>i.id===key.slice(4))?.name||provider;
  };
  const windows=(status?.quotas??[]).flatMap(q=>{
    const api=q.provider==="api";
    if(!q.targetKey.startsWith(api?"profile:":"cli:"))return [];
    const profileId=api?q.targetKey.slice(8):undefined;
    const instanceId=api?undefined:q.targetKey.slice(4);
    const reading=quotaReading(status,{provider:q.provider,profileId,instanceId,model:q.model},now);
    if(!reading?.windows.length)return [];
    const title=name(q.targetKey,q.provider);
    return [<div key={JSON.stringify([q.targetKey,q.model])} className="quota-window">
      <strong>{[title,q.model].filter(Boolean).join(" / ")}</strong>
      {reading.windows.map((w,i)=><div key={w.kind+i}>
        <span>{quotaName(w,zh)}</span>
        {w.resetsAt&&<time dateTime={w.resetsAt} title={new Date(w.resetsAt).toLocaleString()}>{t("重置于 ","Resets ")}{new Date(w.resetsAt).toLocaleString(zh?"zh-CN":"en-US",{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"})}</time>}
        <b>{quotaValue(w,zh)}</b>
      </div>)}
    </div>];
  });
  const active=status?.cooldowns.filter(c=>c.active && Date.parse(c.cooldownUntil)>now)??[];
  const unavailable=!status || status.cooldownsAvailable===false;
  const config=live?.config;
  return <div className="quota-report">
    <div className="quota-report-title">
      <Gauge size={16} aria-hidden/>
      <h3>{settings?t("限流与 CLI 配置","Rate limits and CLI settings"):t("额度与冷却","Quota and cooldowns")}</h3>
      {settings&&<Action type="button" disabled={!host||busy} onClick={()=>void refresh()} aria-label={t("刷新限流状态","Refresh rate-limit status")}><RefreshCw size={14}/></Action>}
    </div>
    {settings&&config&&<div className="quota-policy">
      <label><span>{t("为 CLI 实例启用独立配置目录","Use separate config directories for CLI instances")}</span>
        <Checkbox wrapLabel={false} disabled={!owner||busy} checked={config.managedEnvsEnabled} onChange={e=>void update({managedEnvsEnabled:e.target.checked})}/>
      </label>
      <label><span>{t("遇到 429 时推荐备用 API 配置，确认后切换","Suggest an alternative API profile after a 429. Ask before switching.")}</span>
        <Checkbox wrapLabel={false} disabled={!owner||busy} checked={config.apiAutoFailover} onChange={e=>void update({apiAutoFailover:e.target.checked})}/>
      </label>
      {!owner&&<p>{t("请在主机上修改策略或清除冷却","Change policy or clear a cooldown on the host.")}</p>}
    </div>}
    <section className="quota-summary" aria-label={t("已报告的剩余额度","Reported remaining quota")}>
      {cached && <p role="status">{t("主机离线 · 上次同步 ","Host offline · Last synced ")}
        <time data-testid="quota-cache-time" dateTime={cached.received}>{new Date(cached.received).toLocaleString()}</time>
      </p>}
      {unavailable?<p role="status">{!host?t("主机离线，暂时无法读取额度","Host offline. Quota unavailable."):t("暂时无法读取额度与冷却状态","Quota and cooldown status unavailable.")}</p>:<>
        {windows.length?windows:<p>{status.quotas?.length?t("上次额度报告已失效","Last quota report expired."):t("尚未收到供应商额度报告","No quota report from the provider yet.")}</p>}
        {active.length?active.map(c=><div className="quota-cooldown" key={c.targetKey}>
          <strong>{name(c.targetKey,c.provider)}</strong>
          <time dateTime={c.cooldownUntil}>{t("本地冷却 ","Local cooldown ")}{formatCooldownCountdown(c.cooldownUntil,now)}</time>
          {owner&&<Action type="button" disabled={busy} onClick={()=>void clear(c)}>{t("清除冷却","Clear cooldown")}</Action>}
        </div>):!cached&&<p>{t("当前没有本地冷却计时","No local cooldown in effect.")}</p>}
      </>}
    </section>
    <p>{t("仅使用正常请求返回的数据。冷却结束后，以供应商的下一次报告为准。","Based on normal requests. After a cooldown, wait for the next provider report.")}</p>
  </div>;
}

