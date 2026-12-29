import {useCallback, useRef, useState, type ReactNode} from "react";
import {createPortal} from "react-dom";

// The sidebar and inspector use different parents on phones. Keep one React
// owner for the editor and transcript during a responsive layout change. A real
// navigation away from chat still unmounts the contents and their hotkeys.
export function useCenterStage(content:ReactNode) {
  const [container] = useState(()=>{
    const el=document.createElement("div");
    el.className="flex h-full min-w-0 min-h-0 flex-1 flex-col overflow-hidden";
    return el;
  });
  const [connected,set]=useState(false);
  const restore=useRef<(() => void)|undefined>(undefined);
  const attach=useCallback((slot: HTMLDivElement | null)=>{
    if(!slot){
      const focus=document.activeElement;
      if(focus instanceof HTMLElement && container.contains(focus)){
        const sel=window.getSelection();
        const start=sel?.anchorNode, end=sel?.focusNode;
        const from=sel?.anchorOffset??0, to=sel?.focusOffset??0;
        const reset=()=>{
          if(!container.contains(focus) || (document.activeElement!==document.body&&document.activeElement!==focus))return;
          focus.focus({preventScroll:true});
          if(start&&end && container.contains(start)&&container.contains(end)){
            // A selection can point into a node replaced by an arriving reply.
            if(from<=(start.textContent?.length??0) && to<=(end.textContent?.length??0)){
              try {window.getSelection()?.setBaseAndExtent(start,from,end,to);}catch{/* use the editor's restored selection */}
            }
          }
        };
        restore.current=reset;
        queueMicrotask(()=>{if(restore.current===reset)restore.current=undefined;});
      }
      set(false);
      return;
    }
    slot.appendChild(container);
    set(true);
    const focus=restore.current;
    restore.current=undefined;
    focus?.();
  },[container]);
  return {
    slot:<div ref={attach} className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"/>,
    surface:connected?createPortal(content,container):null,
  };
}
