import { beforeEach,afterEach,describe, expect, it,vi } from "vitest";
import { MAX_PROMPT_STASH_ENTRIES,exchangeDraft,type Draft } from "./promptStash.logic";
import {changeStash,entriesFor} from "./promptStash";
import {persistComposer,threadDrafts} from "./threadDrafts";

const draft=(text:string):Draft=>({text,mode:"execute",attachments:[]});
describe("scoped draft stash",()=>{
  let saved:Map<string,string>;
  const scopes=["A","B",'["A","t1"]','["B","t1"]'];
  beforeEach(async ()=>{
     saved=new Map();
     vi.stubGlobal("localStorage",{getItem:saved.get.bind(saved),setItem:saved.set.bind(saved),removeItem:saved.delete.bind(saved)});
     await Promise.all(scopes.map(scope=>threadDrafts.open(scope)));
  });
  afterEach(()=>{
    for (const scope of scopes) threadDrafts.close(scope);
    vi.unstubAllGlobals();
  });

  it("preserves original rich document, mode and ordered terminal attachments",async ()=>{
    const scoped='["A","t1"]';
    expect(changeStash(scoped,draft("   "),{kind:"add"})).toBeUndefined();
    const first:Draft={...draft("Refactor [[ref:r1]] carefully"),doc:{type:"doc",content:[{type:"paragraph"}]},attachments:[
      {type:"terminal",label:"zsh",refId:"r1",snippet:"err"}
    ],mode:"plan"};
    expect(changeStash(scoped,first,{kind:"add"})).toMatchObject(draft(""));
    persistComposer(scoped,draft(""));
    expect(threadDrafts.get(scoped)?.stashed).toHaveLength(1);
    expect([...saved.keys()]).toContain("prism.rover.v1.messages."+scoped);
    threadDrafts.close(scoped);
    await threadDrafts.open(scoped);
    expect(threadDrafts.key(scoped)).toBe(scoped);
    const [stored]=entriesFor(scoped);
    expect(stored.preview).toBe("Refactor carefully");
    expect(entriesFor('["B","t1"]')).toHaveLength(0);
    expect(changeStash('["B","t1"]',draft("unchanged"),{kind:"restore",id:stored.id})).toBeUndefined();
    expect(changeStash(scoped,draft(""),{kind:"restore",id:stored.id})).toEqual(first);
    expect(entriesFor(scoped)).toHaveLength(0);
  });

  it("exchanges a full shelf in one write and rejects overflow or cross-scope ids",()=>{
    for(let i=0;i<MAX_PROMPT_STASH_ENTRIES;i++)changeStash("A",draft("draft "+i),{kind:"add"});
    const full=entriesFor("A");
    expect(full).toHaveLength(MAX_PROMPT_STASH_ENTRIES);
    expect(changeStash("A",draft("new"),{kind:"add"})).toBeUndefined();
    expect(exchangeDraft("B",full,draft("new"),{kind:"restore",id:full.at(-1)!.id},"zz","now")).toBeUndefined();
    const write=vi.spyOn(localStorage,"setItem");
    expect(changeStash("A",draft("new"),{kind:"restore",id:full.at(-1)!.id})?.text).toBe("draft 0");
    expect(write).toHaveBeenCalledTimes(1);
    expect(entriesFor("A")).toHaveLength(MAX_PROMPT_STASH_ENTRIES);
    expect(entriesFor("A")[0].text).toBe("new");
    expect(threadDrafts.get("A")?.text).toBe("draft 0");
    expect(changeStash("B",draft("new"),{kind:"add"})).toBeTruthy();
  });

  it("keeps both copies if saving an exchange fails or the selection disappeared",()=>{
    changeStash("A",draft("first"),{kind:"add"});
    persistComposer("A",draft("second"));
    const id=entriesFor("A")[0].id;
    vi.spyOn(localStorage,"setItem").mockImplementation(()=>{throw Error("quota")});
    expect(changeStash("A",draft("second"),{kind:"restore",id})).toBeUndefined();
    expect(changeStash("A",draft("second"),{kind:"restore",id:"stale"})).toBeUndefined();
    expect(entriesFor("A")[0].text).toBe("first");
    expect(threadDrafts.get("A")?.text).toBe("second");
  });
});
