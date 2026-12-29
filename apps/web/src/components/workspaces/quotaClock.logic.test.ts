import {describe,expect,it} from "vitest";
import {QuotaClock} from "./quotaClock.logic";
import type {ActiveCooldownView,QuotaSnapshot} from "@prism-rover/protocol";

describe("local rate limit clock",()=>{
  const at=(ms:number)=>new Date(ms).toISOString();
  const cooldown:ActiveCooldownView={targetKey:"cli:a",targetKind:"cli_instance",provider:"codex",cooldownUntil:at(5200),remainingSecs:6,active:true,remainingRequests:0,remainingTokens:-1,reason:"429",updatedAt:at(0)};
  const active={cooldowns:[cooldown]};
  const none={delayMs:null,refresh:false};
  it("schedules only displayed countdown changes and checks each expired version once",()=>{
    const clock=new QuotaClock();
    expect(clock.plan(active,100,true)).toEqual({delayMs:100,refresh:false});
    expect(clock.plan(active,200,true)).toEqual({delayMs:1000,refresh:false});
    expect(clock.plan(active,5199,true)).toEqual({delayMs:1,refresh:false});
    expect(clock.plan(active,5200,true)).toEqual({delayMs:null,refresh:true});
    expect(clock.plan(active,7200,true)).toEqual(none);
    expect(clock.plan({...active,cooldownsAvailable:false},7200,true)).toEqual(none);
    expect(clock.plan({cooldowns:[{...cooldown,updatedAt:at(3)}]},7200,true).refresh).toBe(true);
    expect(clock.plan(null,9999,true)).toEqual(none);
  });
  it("coalesces expirations after sleep and does not infer a new quota on reset",()=>{
    const clock=new QuotaClock();
    const both={cooldowns:[cooldown,{...cooldown,targetKey:"cli:b"}]};
    expect(clock.plan(both,14200,false)).toEqual(none);
    expect(clock.plan(both,14200,true)).toEqual({delayMs:null,refresh:true});
    expect(clock.plan(both,14201,true)).toEqual(none);
    const q:QuotaSnapshot={provider:"api",model:"test",targetKey:"profile:1",observedAt:at(0),expiresAt:at(10000),windows:[{kind:"tokens",resetsAt:at(9000),remaining:1}]};
    const status={cooldowns:[],quotas:[q]};
    expect(clock.plan(status,10,true)).toEqual({delayMs:8990,refresh:false});
    expect(clock.plan(status,9000,true)).toEqual({delayMs:1000,refresh:false});
    expect(clock.plan(status,10000,true)).toEqual(none);
  });
});

