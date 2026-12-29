type Size={cols:number;rows:number};
/** The design terminal exposes fit(), without a fixed-cell mode. Measure
 * the local grid, keeping its native cell metrics and scrollbar. A second
 * pass corrects the rounding caused by partial cells and custom fonts. */
export function fitGrid(target:Size, measure:()=>Size|undefined, width:()=>number,height:()=>number,apply:(w:number,h:number)=>void){
 if(!Number.isSafeInteger(target.cols)||!Number.isSafeInteger(target.rows)||target.cols<2||target.rows<1||target.cols>4096||target.rows>4096)return;
 for(let i=0;i<6;i++){
  const size=measure();
  if(!size||!width()||!height()||(size.cols===target.cols&&size.rows===target.rows))return size;
  const w=width(),h=height();
  const cw=Math.max(3,Math.min(25,(w-14)/(size.cols+0.4)));
  const ch=Math.max(8,Math.min(42,h/(size.rows+0.4)));
  apply(Math.max(20,Math.round(w+cw*(target.cols-size.cols))),Math.max(10,Math.round(h+ch*(target.rows-size.rows))));
 }
 return measure();
}

