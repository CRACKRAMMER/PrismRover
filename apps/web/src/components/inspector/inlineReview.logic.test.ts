import {describe,it,expect} from "vitest";
import {editLine,empty,freshness,reviewKey,type ReviewItem} from "./inlineReview.logic";
const row=(id:string):ReviewItem=>({id,lineKey:id,input:{comment:"question "+id,codeSnippet:"code",side:"new",lineStart:2,lineEnd:2,filePath:"doc",reviewRevision:id,scope:"base",ignoreWhitespace:false}});
describe("inline review ownership",()=>{
 it("never shares drafts with another thread, checkout, or host",()=>{
 const s={activeNodeId:"a",activeThreadId:"b",activeWorktreeId:"c"};
 for (const key of Object.keys(s))expect(reviewKey({...s,[key]:"d"})).not.toBe(reviewKey(s));
 expect(reviewKey({...s,activeThreadId:null})).toBe("");
 });
 it("retains unsent edits until the user explicitly cancels or relocates them",()=>{
 const first=editLine(empty,row("1"));
 const b=editLine(first,row("2"));
 expect(b.rows).toEqual([row("1")]);
 expect(editLine({...b,busy:true},row("3")).editing).toEqual(row("2"));
 const moved=editLine({...b,moving:"1"},row("3"));
 expect(moved.editing?.input).toMatchObject({reviewRevision:"3",comment:"question 1"});
 expect(moved.rows).toEqual([row("2")]);
 });
 it("distinguishes changed versions from a different view",()=>{
 const input=row("1").input;
 const diff={staged:false,worktreeId:"wt",baseRef:"HEAD",totalAdditions:0,totalDeletions:0,files:[]};
 expect(freshness(input,diff)).toBe("stale");
 const file={path:"doc",status:"modified" as const, additions:1,deletions:0,hunks:[]};
 expect(freshness(input,{...diff,files:[{...file,preview:"deferred"}]})).toBe("other");
 expect(freshness(input,{...diff,files:[{...file,reviewRevision:"1"}]})).toBe("current");
 expect(freshness(input,{...diff,files:[{...file,reviewRevision:"2"}]})).toBe("stale");
 expect(freshness(input,{...diff,ignoreWhitespace:true})).toBe("other");
 expect(freshness(input,{...diff,baseRef:""})).toBe("other");
 });
});
