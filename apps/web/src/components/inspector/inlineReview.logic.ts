import type {GitDiffResult,InlineDiffCommentInput as Comment} from "@prism-rover/protocol";

export type Scope={activeNodeId:string|null;activeWorktreeId:string|null;activeThreadId:string|null};
export function reviewKey({activeNodeId:n,activeWorktreeId:w,activeThreadId:t}:Scope){
  return n&&w&&t?JSON.stringify(["review",n,w,t]):"";
}
export type ReviewItem={id:string;input:Comment;lineKey:string};
export type Batch={rows:ReviewItem[];editing?:ReviewItem;moving?:string;busy?:boolean};
export const empty:Batch={rows:[]};
export function editLine(b:Batch,target:ReviewItem):Batch{
  if(b.busy)return b;
  const previous=b.editing;
  const moving=b.rows.find(x=>x.id===b.moving);
  const next=moving?{...target,input:{...target.input,comment:moving.input.comment}}:target;
  if(!moving && previous?.lineKey===target.lineKey && previous.input.reviewRevision===target.input.reviewRevision)return b;
  const rows=b.rows.filter(r=>r!==moving);
  if(previous?.input.comment.trim())rows.push(previous);
  return {rows,editing:next};
}
export function sameView(diff:GitDiffResult|undefined,scope:Comment["scope"],ignore:boolean){
  return !!diff && diff.staged===(scope==="staged") && (diff.baseRef??"")===(scope==="base"?"HEAD":"") && !!diff.ignoreWhitespace===ignore;
}
export function freshness(i:Comment,diff:GitDiffResult|undefined){
  if(!sameView(diff,i.scope,i.ignoreWhitespace))return "other";
  const f=diff?.files.find(f=>f.path===i.filePath);
  if(f?.preview==="deferred")return "other";
  return f?.reviewRevision===i.reviewRevision?"current":"stale";
}

