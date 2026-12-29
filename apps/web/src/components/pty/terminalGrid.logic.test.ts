import {it,expect} from "vitest";
import {fitGrid} from "./terminalGrid.logic";
it("fits another screen's dimensions without requesting a remote resize",()=>{
 for(const width of [254,620,1050]){
   for(const target of [{cols:70,rows:40},{cols:133,rows:27},{cols:40,rows:99}]){
    let w=width,h=590;
    const size=fitGrid(target,()=>({cols:Math.floor((w-14)/7.625),rows:Math.floor(h/16)}),()=>w,()=>h,(x,y)=>{w=x;h=y});
    expect(size).toEqual(target);
   }
 }
});

