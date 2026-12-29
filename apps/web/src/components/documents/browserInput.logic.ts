import type {RpcParams} from "@prism-rover/protocol";

type Input = RpcParams<"automation.run">;
const hover = (req?:Input) => req?.op === "mouse" && req.phase === "move";
const LIMIT = 128, MAX_TEXT = 65536;
const encoder = new TextEncoder();
function bytes(text?:string){
  if (!text)return 0;
  if (text.length>MAX_TEXT)return MAX_TEXT+1;
  return encoder.encode(text).byteLength;
}

/** One queue per attached view. Input already handed to the engine cannot
 * be undone. On a changed lease, failed input or overload never replay
 * a pending suffix (especially Enter) against a different form. */
export class BrowserInput {
  private pending:Input[]=[];
  private generation=0;
  private units=0;
  private active=false;
  get busy(){return this.active;}
  cancel(){
    this.pending.length=0;
    this.units=0;
    this.generation++;
    this.active=false;
  }
  enqueue(req:Input, send:(req:Input)=>Promise<unknown>, interrupted:()=>void){
    const last=this.pending.at(-1);
    if(hover(req)&&hover(last)){
      this.pending[this.pending.length-1]=req;
      return;
    }
    if(this.pending.length>=LIMIT && hover(req))return;
    this.units+=bytes(req.text);
    if(this.units>MAX_TEXT){ this.cancel(); interrupted();return; }
    if(req.op==="insert_text"&&last?.op==="insert_text"&&(req.text?.length??0)+(last.text?.length??0)<4096){
      last.text=(last.text??"")+(req.text??"");
      return;
    }
    if(this.pending.length>=LIMIT){
      const i=this.pending.findIndex(hover);
      if(i<0){this.cancel();interrupted();return;}
      this.pending.splice(i,1);
    }
    this.pending.push({...req});
    if(this.active)return;
    this.active=true;
    const generation=this.generation;
    const pump=async()=>{
      try{
        while(this.generation===generation && this.pending.length){
          const item=this.pending.shift()!;
          this.units-=bytes(item.text);
          await send(item);
        }
      }catch{
        if(this.generation===generation){this.cancel();interrupted();}
      }finally{
        if(this.generation===generation)this.active=false;
      }
    };
    void pump();
  }
}

export function canMeasureBrowser(rect?:{width:number;height:number}|null) {
  return !!rect && Number.isFinite(rect.width) && Number.isFinite(rect.height) && rect.width>=40 && rect.height>=40;
}

export function previewScale(pct:number, op:"browser.in"|"browser.out"|"browser.reset"){
  if (op==="browser.reset") return 100;
  return Math.min(200,Math.max(50,pct+(op==="browser.in"?10:-10)));
}
