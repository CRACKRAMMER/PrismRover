export type Lease = {viewId:string;controlEpoch:number};
export function validEpoch(value:unknown):value is number{
 return typeof value==="number"&&Number.isSafeInteger(value)&&value>0;
}
/** Each input packet is acknowledged before the next is sent. Socket RPC
 * dispatch is concurrent. Buffered keys must not cross a control handover. */
export class TerminalWriter {
  private pending:{data:string;resolve:()=>void;reject:(e:unknown)=>void}[]=[];
  private busy=false;
  private stopped=false;
  private size=0;
  constructor(private readonly write:(data:string)=>Promise<unknown>){}
  stop(reason:unknown=new Error("Terminal control changed")){
    this.stopped=true;
    for(const row of this.pending)row.reject(reason);
    this.pending=[];
    this.size=0;
  }
  send(data:string):Promise<void>{
    if(!data)return Promise.resolve();
    if(this.stopped)return Promise.reject(new Error("Terminal control changed"));
    if(this.size+data.length>256*1024)return Promise.reject(new Error("Terminal input queue full"));
    return new Promise((resolve,reject)=>{
      this.pending.push({data,resolve,reject});
      this.size+=data.length;
      void this.drain();
    });
  }
  private async drain(){
    if(this.busy)return;
    this.busy=true;
    try {
      while(this.pending.length&&!this.stopped){
        const batch=this.pending.splice(0);
        const data=batch.map(x=>x.data).join("");
        this.size-=data.length;
        try{
          await this.write(data);
          batch.forEach(x=>x.resolve());
        }catch(err){
          batch.forEach(x=>x.reject(err));
          this.stop(err);
        }
      }
    } finally {this.busy=false;}
  }
}

