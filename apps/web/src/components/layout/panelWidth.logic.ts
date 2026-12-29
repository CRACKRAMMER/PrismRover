import type {InterfacePreferences} from "@/store/interfacePreferences.logic";

export type Widths = {
  tools?: number;
  editor?: number;
  locked?: number;
};

export function widePanel(professional:boolean,preference:InterfacePreferences["editorLayout"]){
  return preference==="wide" || preference==="auto" && professional;
}

// Scale the threshold only when the user requests larger conversation text.
// Chrome and OS zoom already reduce the available width in CSS pixels.
export function singlePanel(width:number,textSize:number){
  return width<=820+Math.max(0,textSize-16)*32;
}

export function borrowSidebar(width:number,tools:boolean,editor:boolean) {
  return tools&&(width<=1180||editor);
}

/** The stored values are intent. Never persist a viewport-induced clamp. */
export function panelWidth(width:number,wide:boolean,sizes:Widths,available=width){
  const regular=sizes.tools??(available>1180?Math.round(.36*available):Math.max(354,Math.round(.44*width)));
  // Entering a wide editor must not shrink a manually enlarged normal panel,
  // or change the normal preference. The host drawer may have yielded space.
  const editor=sizes.editor??Math.max(regular,Math.min(.58*width,width-360));
  const requested=sizes.locked??(wide?editor:regular);
  const actual=Math.max(0,Math.min(width-320,Math.max(Math.min(320,width*.45),requested)));
  return {actual:Math.round(actual),key:sizes.locked!==undefined?"locked":wide?"editor":"tools"} as const;
}
