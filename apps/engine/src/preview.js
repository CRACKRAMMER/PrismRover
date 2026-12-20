(a, origin) => {
  if (location.origin !== origin)
    return { error: "Navigation left the preview" };
  if (!document.body || document.readyState === "loading")
    return { loading: true };
  const visible = (el) =>
    el.getClientRects().length && getComputedStyle(el).visibility === "visible";
  const controls = Array.from(
    document.querySelectorAll(
      'a,button,input,textarea,[role="button"],[contenteditable="true"]',
    ),
  ).filter(visible);
  const sensitive =
    /verification.code|security.code|card.number|cvv|cvc|pin.code|one_time|password|passwd|passcode|credit.card|cc-(number|csc)|one.time|secret|token|api.key|密码|验证码|银行卡|密钥/i;
  if (
    document.querySelector("iframe,object,embed, input[type=password]") ||
    controls.some((el) =>
      sensitive.test(
        [
          el.type,
          el.name,
          el.id,
          el.placeholder,
          el.autocomplete,
          el.getAttribute("aria-label"),
          el.labels?.[0]?.textContent,
          el.getAttribute("title"),
        ].join(" "),
      ),
    )
  )
    return { sensitive: true };
  const state = (globalThis.roverState ??= { ids: new WeakMap(), next: 0 });
  const enabled = controls
    .filter(
      (el) =>
        !el.disabled &&
        el.type !== "file" &&
        el.getAttribute("aria-disabled") !== "true",
    )
    .slice(0, 100);
  const items = enabled.map((el) => {
    const label = (
      el.getAttribute("aria-label") ||
      el.innerText ||
      el.placeholder ||
      el.name ||
      el.id ||
      el.tagName
    )
      .trim()
      .slice(0, 100);
    const fill =
      (el.tagName === "TEXTAREA" ||
        (el.tagName === "INPUT" &&
          ["search", "text", "url"].includes(el.type))) &&
      !el.readOnly;
    const fingerprint = JSON.stringify([
      label,
      el.type,
      el.href,
      el.formAction,
      el.form?.action,
      el.form?.method,
      el.disabled,
      el.checked,
      el.readOnly,
    ]);
    if (state.ids.get(el)?.fingerprint !== fingerprint)
      state.ids.set(el, {
        id: performance.timeOrigin + "-" + ++state.next,
        fingerprint,
      });
    const r = el.getBoundingClientRect();
    const x = Math.max(0, r.left),
      y = Math.max(0, r.top);
    const w = Math.min(innerWidth, r.right) - x,
      h = Math.min(innerHeight, r.bottom) - y;
    const rect =
      w > 0 &&
      h > 0 &&
      el.contains(document.elementFromPoint(x + w / 2, y + h / 2))
        ? [x / innerWidth, y / innerHeight, w / innerWidth, h / innerHeight]
        : undefined;
    return { id: state.ids.get(el).id, label, fill, rect };
  });
  if (a.op === "scroll") window.scrollBy(0, a.text === "up" ? -500 : 500);
  if (a.op === "click" || a.op === "fill") {
    const index = items.findIndex((i) => i.id === a.target),
      el = enabled[index];
    if (!el || el.disabled || el.type === "file")
      return { error: "Control changed. Refresh the preview" };
    if (a.op === "fill") {
      if (!items[index].fill) return { error: "Read-only control" };
      el.focus();
      const proto =
        el.tagName === "TEXTAREA"
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, a.text);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      el.scrollIntoView({ block: "center" });
      el.click();
    }
    return {};
  }
  return {
    items,
    text: document.body.innerText.slice(0, 6000),
    title: document.title.slice(0, 100),
  };
};
