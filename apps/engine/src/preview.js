(a, origin) => {
  if (location.origin !== origin) return {error:"Navigation left the preview"};
  if (!document.body || document.readyState === "loading") return {loading:true};
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === "visible";
  const controls = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"]')).filter(visible);
  const sensitive = /password|passwd|passcode|credit.card|cc-(number|csc)|one.time|secret|token|api.key|密码|验证码|银行卡|密钥/i;
  if (document.querySelector("iframe,object,embed") || controls.some(el =>
    sensitive.test([el.type, el.name, el.id, el.placeholder, el.autocomplete, el.getAttribute("aria-label"), el.labels?.[0]?.textContent].join(" "))))
    return {sensitive:true};
  const state = globalThis.roverState ??= {ids:new WeakMap(), next:0};
  const items = controls.slice(0,100).map(el=>{
    const label=(el.getAttribute("aria-label") || el.innerText || el.placeholder || el.name || el.id || el.tagName).trim().slice(0,100);
    const fill = (el.tagName==="TEXTAREA" || (el.tagName==="INPUT" && ["search","text","url"].includes(el.type))) && !el.readOnly;
    const fingerprint=JSON.stringify([label,el.type,el.href,el.formAction,el.disabled]);
    if (state.ids.get(el)?.fingerprint!==fingerprint) state.ids.set(el,{id:performance.timeOrigin+"-"+(++state.next),fingerprint});
    return {id:state.ids.get(el).id,label,fill};
  });
  if (a.op==="scroll") window.scrollBy(0,a.text==="up"?-500:500);
  if (a.op==="click" || a.op==="fill") {
    const index=items.findIndex(i=>i.id===a.target), el=controls[index];
    if(!el || el.disabled || el.type==="file") return {error:"Control changed. Refresh the preview"};
    if(a.op==="fill") {
      if(!items[index].fill) return {error:"Read-only control"};
      el.focus();
      el.value=a.text;
      el.dispatchEvent(new Event("input",{bubbles:true}));
      el.dispatchEvent(new Event("change",{bubbles:true}));
    } else {
      el.scrollIntoView({block:"center"});
      el.click();
    }
    return {};
  }
  return {items, text:document.body.innerText.slice(0,6000), title:document.title.slice(0,100)};
}
