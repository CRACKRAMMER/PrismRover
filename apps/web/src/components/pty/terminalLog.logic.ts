/** One bounded, ephemeral log per mounted PTY view, never persisted or sent
 * by search. The renderer keeps its own visual scrollback. */
export const terminalLogBytes = 512 * 1024;
export class TerminalLog {
  private data?: Uint8Array;
  private size=0;
  private head=0;
  private clipped=false;
  constructor(private limit=terminalLogBytes){}
  push(bytes:Uint8Array) {
    if (!bytes.length || this.limit<1) return;
    const data=this.data??=new Uint8Array(this.limit);
    if (this.size+bytes.length>this.limit) this.clipped=true;
    if (bytes.length>=this.limit) {
      data.set(bytes.subarray(bytes.length-this.limit));
      this.size=this.limit;this.head=0;return;
    }
    const count=Math.min(bytes.length,this.limit-this.head);
    data.set(bytes.subarray(0,count),this.head);
    if (count<bytes.length) data.set(bytes.subarray(count),0);
    this.head=(this.head+bytes.length)%this.limit;
    this.size=Math.min(this.limit,this.size+bytes.length);
  }
  recent(lines=5000) {
    const data=this.data;
    if (!data || !this.size) return "";
    const decoder=new TextDecoder();
    const text=this.size<this.limit?decoder.decode(data.subarray(0,this.size)):
      decoder.decode(data.subarray(this.head),{stream:true})+decoder.decode(data.subarray(0,this.head));
    // Never begin a result in the middle of a truncated control string.
    if (this.clipped && !text.includes("\n")) return "";
    const raw=this.clipped?text.slice(text.indexOf("\n")+1):text;
    const clean=cleanLog(raw).trim();
    return clean.split("\n").slice(-Math.max(1,lines)).join("\n");
  }
}

// No terminal escape sequences, titles, clipboard commands, C0/C1 bytes or
// unterminated OSC payloads in plain-text results and prompt attachments.
export function cleanLog(raw:string) {
  return raw.replace(/(?:\x1b[\]P_^X]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g,"")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*(?:[@-~]|$)/g,"")
    .replace(/\x1b[ -/]*[0-~]/g,"")
    .replace(/\r\n?/g,"\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,"");
}
export function searchTerminalLog(text:string, query:string) {
  const needle=query.trim().slice(0,160);
  if (!needle || !text) return [];
  const re=new RegExp(needle.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g,"\\$&"),"iu");
  const lines=text.split("\n");
  const hits:{prefix:string;hit:string;suffix:string}[]=[];
  for (let i=lines.length-1;i>=0 && hits.length<200;i--){
    const m=lines[i].match(re); if(m?.index===undefined)continue;
    const pos=m.index;
    const end=pos+m[0].length;
    hits.push({prefix:(pos>120?"…":"")+lines[i].slice(Math.max(0,pos-120),pos),hit:m[0],
     suffix:lines[i].slice(end,end+160)+(lines[i].length>end+160?"…":"")});
  }
  return hits;
}
