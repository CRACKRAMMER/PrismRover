import type { RateLimitGuardStatus } from "@prism-rover/protocol";

type Limits = Pick<RateLimitGuardStatus,"quotas"|"cooldowns"|"cooldownsAvailable">;

// All deadlines are absolute. No ticks accrue while the device is asleep.
// A repeated stale response for the same 429 must not start a request loop.
export class QuotaClock {
  private checked = new Set<string>();

  plan(status: Limits | null, now: number, visible: boolean) {
    let delayMs: number | null = null;
    let refresh = false;
    if(!visible || !status || status.cooldownsAvailable === false) return {delayMs,refresh};
    const due=new Set<string>();
    const wake=(ms:number)=>{
      delayMs=Math.min(delayMs ?? 2_100_000_000, ms);
    };
    for(const c of status.cooldowns){
      if(!c.active)continue;
      const remaining=Date.parse(c.cooldownUntil)-now;
      if(!Number.isFinite(remaining))continue;
      if(remaining>0)wake(remaining%1000||1000);
      else {
        const id=JSON.stringify([c.targetKey,c.cooldownUntil,c.updatedAt]);
        due.add(id);
        if(!this.checked.has(id))refresh=true;
      }
    }
    this.checked=due;
    for(const q of status.quotas??[]){
      const remaining=Date.parse(q.expiresAt)-now;
      if(!(remaining>0))continue;
      wake(remaining);
      for(const w of q.windows){
        const until=w.resetsAt?Date.parse(w.resetsAt)-now:NaN;
        if(until>0)wake(until);
      }
    }
    return {delayMs,refresh};
  }
}

