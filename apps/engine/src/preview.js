(a, cfg) => {
  if (!document.body || document.readyState === "loading") {
    return { loading: true };
  }

  // Independent visual virtual cursor overlay inside the isolated browser page
  // (never touches host physical mouse; makes AI pointer trajectory & click ripples visible).
  const showCursor = (x, y, clicked) => {
    try {
      let el = document.getElementById("__prismrover_vcursor");
      if (!el) {
        el = document.createElement("div");
        el.id = "__prismrover_vcursor";
        Object.assign(el.style, {
          position: "fixed",
          left: "0px",
          top: "0px",
          width: "18px",
          height: "18px",
          marginLeft: "-4px",
          marginTop: "-4px",
          pointerEvents: "none",
          zIndex: "2147483647",
          transition: "transform 90ms ease-out",
        });
        el.innerHTML =
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none">' +
          '<path d="M4 3L19 11.5L12 13.5L9.5 20.5L4 3Z" fill="#38BDF8" stroke="#09090B" stroke-width="1.8" stroke-linejoin="round"/></svg>';
        document.documentElement.appendChild(el);
      }
      el.style.display = "block";
      el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
      if (clicked) {
        const ring = document.createElement("div");
        Object.assign(ring.style, {
          position: "fixed",
          left: `${Math.round(x - 14)}px`,
          top: `${Math.round(y - 14)}px`,
          width: "28px",
          height: "28px",
          borderRadius: "9999px",
          border: "2px solid #38BDF8",
          background: "rgba(56,189,248,0.22)",
          pointerEvents: "none",
          zIndex: "2147483646",
        });
        document.documentElement.appendChild(ring);
        setTimeout(() => ring.remove(), 420);
      }
    } catch {}
  };

  if (a.op === "__cursor_overlay") {
    showCursor(a.x ?? 0, a.y ?? 0, !!a.clicked);
    return { ok: true };
  }

  if (a.op === "__cursor_hide") {
    try {
      const el = document.getElementById("__prismrover_vcursor");
      if (el) el.style.display = "none";
    } catch {}
    return { ok: true };
  }

  const isVisibleElement = (el) => {
    if (!el || el.nodeType !== 1 || el.id === "__prismrover_vcursor") return false;
    const rects = el.getClientRects();
    if (!rects.length) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility !== "visible" || cs.display === "none") return false;
    if (Number(cs.opacity) === 0) return false;
    return true;
  };

  const isFillableElement = (el) => {
    if (!el || el.readOnly) return false;
    if (el.tagName === "TEXTAREA" || el.isContentEditable) return true;
    if (el.tagName === "INPUT") {
      const t = (el.type || "text").toLowerCase();
      return !["checkbox", "radio", "button", "submit", "reset", "file", "image", "hidden"].includes(t);
    }
    const role = (el.getAttribute("role") || "").toLowerCase();
    return role === "textbox" || role === "searchbox";
  };

  // Field-level sensitive credential detection:
  // Protects real passwords, payment cards, OTP/verification codes & secret input fields
  // WITHOUT blacking out the whole page or false-positiving on developer UI text like "Design Token".
  const sensitiveAttr =
    /(?:^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp(?:-month|-year)?)(?:\s|$)/i;
  const sensitiveInputLabel =
    /\b(password|passwd|passcode|api[\s_-]?key|private[\s_-]?key|client[\s_-]?secret|credit[\s_-]?card|card[\s_-]?number|security[\s_-]?code|cvv|cvc|pin[\s_-]?code|otp|verification[\s_-]?code|one[\s_-]?time[\s_-]?code)\b|密码|验证码|银行卡|安全码|私钥|密钥/i;

  const isSensitiveControl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT" && !el.isContentEditable && el.getAttribute("role") !== "textbox") return false;
    if (el.type === "password") return true;
    const ac = (el.getAttribute("autocomplete") || "").trim();
    if (sensitiveAttr.test(ac)) return true;
    const meta = [
      el.name,
      el.id,
      el.placeholder,
      el.getAttribute("aria-label"),
      el.labels?.[0]?.textContent,
    ]
      .filter(Boolean)
      .join(" ");
    return sensitiveInputLabel.test(meta.replace(/([a-z])([A-Z])/g,"$1 $2").replace(/_/g," "));
  };

  // Privacy is independent of the 260 actionable item cap, viewport and
  // enabled state. Check shadow trees as well. Unknown pages stay private.
  const protectedPage = () => {
    let remaining = 50000;
    const scan = (root, depth) => {
      if (!root || depth > 12) return true;
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for(let el=walk.nextNode();el;el=walk.nextNode()) {
        if(--remaining<0) return true;
        if (isSensitiveControl(el) && (isVisibleElement(el) ||
            el.matches(":focus") || el.getAttribute("type")==="password" && !!el.value)) return true;
        if (el.shadowRoot && scan(el.shadowRoot,depth+1)) return true;
        if (el.tagName === "IFRAME" && isVisibleElement(el)) {
          // Cross-origin frame contents cannot be verified in this world.
          if (!el.contentDocument || scan(el.contentDocument,depth+1)) return true;
        }
      }
      return false;
    };
    try {return scan(document,0);}catch{return true;}
  };
  if (a.op === "privacy_check") {
    if (protectedPage()) return {sensitive:true};
    return {
      sensitive:false,
      url:location.href,
      ...(a.quote ? {title:document.title.slice(0,200),text:(document.body.innerText||"").slice(0,8000)} : {}),
    };
  }
  if (a.op === "page_find") {
    if (protectedPage()) return {sensitive:true,passed:false};
    const query=String(a.text||"");
    const passed=!!query && window.find(query,false,!!a.reverse,true,false,false,false);
    return {sensitive:false,passed};
  }

  const cssEscape = (str) => {
    try {
      if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
        return CSS.escape(str);
      }
    } catch {}
    return String(str).replace(/([^\w-])/g, "\\$1");
  };

  const buildSelector = (el) => {
    const tag = el.tagName.toLowerCase();
    if (el.id) {
      const idSel = "#" + cssEscape(el.id);
      try {
        if (document.querySelectorAll(idSel).length === 1) return idSel;
      } catch {}
    }
    const nameAttr = el.getAttribute("name");
    if (nameAttr) {
      const nameSel = `${tag}[name="${nameAttr.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
      try {
        if (document.querySelectorAll(nameSel).length === 1) return nameSel;
      } catch {}
    }
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 4) {
      let seg = cur.tagName.toLowerCase();
      if (cur.id) {
        seg += "#" + cssEscape(cur.id);
        parts.unshift(seg);
        break;
      }
      const cls = Array.from(cur.classList || [])
        .filter((c) => c.length > 0 && c.length <= 32)
        .slice(0, 2);
      if (cls.length) seg += "." + cls.map((c) => cssEscape(c)).join(".");
      parts.unshift(seg);
      cur = cur.parentElement;
    }
    return parts.join(" > ").slice(0, 120);
  };

  // Priority-ordered deep interactive DOM collector (pierces open Shadow DOM roots).
  // Collects primary inputs/textareas/buttons FIRST so search boxes and forms are never
  // crowded out by hundreds of navigation/hot-search links on portal homepages.
  const primarySel =
    'textarea,input:not([type="hidden"]),select,[contenteditable="true"],[role="textbox"],[role="searchbox"],[role="combobox"],button,[role="button"]';
  const secondarySel = 'a,[role="link"],[role="tab"],[role="checkbox"],[role="menuitem"]';

  const seen = new Set();
  const collectPass = (root, sel, out, depth = 0) => {
    if (!root || depth > 8 || out.length >= 260) return;
    try {
      for (const el of root.querySelectorAll(sel)) {
        if (out.length >= 260) break;
        if (seen.has(el) || !isVisibleElement(el)) continue;
        seen.add(el);
        out.push(el);
      }
      for (const node of root.querySelectorAll("*")) {
        if (out.length >= 260) break;
        if (node.shadowRoot) {
          collectPass(node.shadowRoot, sel, out, depth + 1);
        }
      }
    } catch {}
  };

  const controls = [];
  collectPass(document, primarySel, controls, 0);
  collectPass(document, secondarySel, controls, 0);

  const state = (globalThis.roverState ??= { ids: new WeakMap(), next: 0 });
  const enabled = controls.filter(
    (el) => !el.disabled && el.getAttribute("aria-disabled") !== "true",
  );

  const ensureStableId = (el, redacted) => {
    // Key ref_N purely on DOM element identity + tagName + redaction state so dynamic
    // placeholders (e.g. rotating hot-search prompts) or typed text NEVER invalidate refs.
    const existing = state.ids.get(el);
    if (existing && existing.tag === el.tagName && existing.redacted === redacted) {
      return existing.id;
    }
    const nextId = "ref_" + ++state.next;
    state.ids.set(el, {
      id: nextId,
      tag: el.tagName,
      redacted,
    });
    return nextId;
  };

  const readElementValue = (el, redacted) => {
    if (redacted) return "";
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") {
      return String(el.value || "").slice(0, 120);
    }
    if (el.isContentEditable) {
      return String(el.innerText || el.textContent || "").trim().slice(0, 120);
    }
    return "";
  };

  const round3 = (n) => Math.round(n * 1000) / 1000;

  const redactedBoxes = [];
  const items = enabled.map((el) => {
    const redacted = isSensitiveControl(el);
    const labelText = el.labels?.[0]?.textContent || "";
    const aria = el.getAttribute("aria-label") || "";
    const titleAttr = el.getAttribute("title") || "";
    const placeholder = !redacted ? String(el.placeholder || "").trim().slice(0, 80) : "";
    const tag = el.tagName.toLowerCase();
    const isInputLike = tag === "input" || tag === "textarea" || el.isContentEditable;
    const rawLabel = (
      aria ||
      labelText ||
      titleAttr ||
      (!isInputLike ? el.innerText : "") ||
      placeholder ||
      el.name ||
      el.id ||
      el.value ||
      el.tagName
    )
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 100);
    const fill = !redacted && isFillableElement(el);
    const role = el.getAttribute("role") || tag;
    const id = ensureStableId(el, redacted);
    const selector = buildSelector(el);
    const r = el.getBoundingClientRect();
    const x = Math.max(0, r.left);
    const y = Math.max(0, r.top);
    const w = Math.min(innerWidth, r.right) - x;
    const h = Math.min(innerHeight, r.bottom) - y;
    const visibleRect =
      w > 0 && h > 0
        ? [round3(x / innerWidth), round3(y / innerHeight), round3(w / innerWidth), round3(h / innerHeight)]
        : undefined;
    const centerX = r.left + r.width / 2;
    const centerY = r.top + r.height / 2;
    if (redacted && w > 0 && h > 0) {
      redactedBoxes.push({ x, y, width: w, height: h });
    }
    const item = {
      id,
      label: redacted ? `${rawLabel || "Sensitive field"} [REDACTED]` : rawLabel,
      tag,
      role,
      selector,
      fill,
      redacted,
      rect: visibleRect,
      cx: Math.round(centerX),
      cy: Math.round(centerY),
    };
    if (placeholder && placeholder !== rawLabel) {
      item.placeholder = placeholder;
    }
    if (fill) {
      const val = readElementValue(el, redacted);
      if (val) item.value = val;
    }
    if (document.activeElement === el) {
      item.focused = true;
    }
    return item;
  });

  const queryDeepAll = (root, selector, out = [], depth = 0) => {
    if (!root || depth > 8 || out.length >= 64) return out;
    try {
      for (const el of root.querySelectorAll(selector)) {
        if (out.length >= 64) break;
        out.push(el);
      }
      for (const node of root.querySelectorAll("*")) {
        if (out.length >= 64) break;
        if (node.shadowRoot) queryDeepAll(node.shadowRoot, selector, out, depth + 1);
      }
    } catch {}
    return out;
  };

  const findControl = (req, preferFill = false) => {
    const target = typeof req.target === "string" ? req.target.trim() : "";
    const selector = typeof req.selector === "string" ? req.selector.trim() : "";
    if (target) {
      const idx = items.findIndex((i) => i.id === target);
      if (idx !== -1) {
        return { el: enabled[idx], item: items[idx] };
      }
    }
    const cssQuery = selector || (target && !/^ref_\d+$/.test(target) ? target : "");
    if (cssQuery) {
      let matches = [];
      try {
        matches = queryDeepAll(document, cssQuery, [], 0);
      } catch {
        return { error: `Invalid CSS selector: ${cssQuery}` };
      }
      if (!matches.length) {
        return { error: `No element matched selector "${cssQuery}". Refresh snapshot.` };
      }
      // Prefer visible, enabled (and fillable when filling) match over hidden duplicates.
      const candidates = matches
        .map((m) => {
          if (preferFill && !isFillableElement(m)) {
            const nested = m.querySelector?.(
              'textarea, input:not([type="hidden"]), [contenteditable="true"]',
            );
            if (nested && isVisibleElement(nested)) return nested;
          }
          return m;
        })
        .filter((m) => !m.disabled && m.getAttribute?.("aria-disabled") !== "true");
      const visible = candidates.filter(isVisibleElement);
      const chosen =
        (preferFill && visible.find(isFillableElement)) ||
        visible[0] ||
        (preferFill && candidates.find(isFillableElement)) ||
        candidates[0] ||
        matches[0];
      if (!chosen) {
        return { error: `No interactable element matched selector "${cssQuery}".` };
      }
      const redacted = isSensitiveControl(chosen);
      const id = ensureStableId(chosen, redacted);
      const existingItem = items.find((i) => i.id === id);
      return {
        el: chosen,
        item: existingItem || {
          id,
          tag: chosen.tagName.toLowerCase(),
          role: chosen.getAttribute("role") || chosen.tagName.toLowerCase(),
          selector: buildSelector(chosen),
          fill: !redacted && isFillableElement(chosen),
          redacted,
        },
      };
    }
    return { error: "Control changed or not found. Refresh snapshot." };
  };

  if (a.op === "resolve_target") {
    const found = findControl(a, !!a.preferFill);
    if (found.error) return { error: found.error };
    const { el, item } = found;
    if (item.redacted || isSensitiveControl(el)) {
      return {
        error: "Sensitive credential field is protected ([REDACTED]). Please type it manually in the preview.",
        redactedField: true,
      };
    }
    el.scrollIntoView({ block: "center", inline: "center" });
    const r = el.getBoundingClientRect();
    return {
      id: item.id,
      fill: item.fill,
      tagName: el.tagName.toLowerCase(),
      selector: item.selector || buildSelector(el),
      cx: Math.max(1, Math.min(innerWidth - 1, r.left + r.width / 2)),
      cy: Math.max(1, Math.min(innerHeight - 1, r.top + r.height / 2)),
    };
  }

  if (a.op === "select_option") {
    const found = findControl(a, false);
    if (found.error) return { error: found.error };
    const { el } = found;
    if (el.tagName !== "SELECT") return { error: "Target is not a <select> element" };
    const wanted = String(a.text || "");
    const opt = Array.from(el.options).find(
      (o) => o.value === wanted || o.text.trim() === wanted,
    );
    if (!opt) return { error: `Option not found: ${wanted}` };
    el.value = opt.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, selected: opt.value };
  }

  if (a.op === "clear_target") {
    const found = findControl(a, true);
    if (!found.error) {
      const { el, item } = found;
      if (item.redacted || isSensitiveControl(el)) {
        return { error: "Sensitive credential field is protected" };
      }
      el.focus();
      if (el.isContentEditable) {
        el.textContent = "";
      } else if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
        const proto =
          el.tagName === "TEXTAREA"
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, "");
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
    return { ok: true };
  }

  if (a.op === "verify_fill") {
    const wanted = String(a.text || "");
    const found = findControl(a, true);
    if (found.error) return { ok: false, error: found.error };
    const { el, item } = found;
    if (item.redacted || isSensitiveControl(el)) {
      return { error: "Sensitive credential field is protected", redactedField: true };
    }
    let current = readElementValue(el, false);
    let fallbackApplied = false;
    if (wanted && current !== wanted && !current.includes(wanted)) {
      el.focus();
      if (el.isContentEditable) {
        el.textContent = wanted;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        fallbackApplied = true;
      } else if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
        const proto =
          el.tagName === "TEXTAREA"
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, wanted);
        try {
          el.dispatchEvent(
            new InputEvent("input", {
              bubbles: true,
              inputType: "insertText",
              data: wanted,
            }),
          );
        } catch {
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }
        el.dispatchEvent(new Event("change", { bubbles: true }));
        fallbackApplied = true;
      }
      current = readElementValue(el, false);
    }
    return {
      ok: true,
      id: item.id,
      selector: item.selector || buildSelector(el),
      value: current,
      fallbackApplied,
    };
  }

  if (a.op === "wait_check") {
    if (typeof a.selector === "string" && a.selector.trim()) {
      try {
        return { matched: !!document.querySelector(a.selector.trim()) };
      } catch {
        return { error: "Invalid CSS selector" };
      }
    }
    if (typeof a.text === "string" && a.text.trim()) {
      return { matched: (document.body.innerText || "").includes(a.text.trim()) };
    }
    return { matched: document.readyState === "complete" };
  }

  if (a.op === "design_pick") {
    let targetEl = null;
    if (typeof a.selector === "string" && a.selector.trim()) {
      try {
        targetEl = document.querySelector(a.selector.trim());
      } catch {
        return { error: "Invalid CSS selector" };
      }
    } else if (typeof a.x === "number" && typeof a.y === "number") {
      const px = Math.max(0, Math.min(innerWidth - 1, a.x <= 1 ? a.x * innerWidth : a.x));
      const py = Math.max(0, Math.min(innerHeight - 1, a.y <= 1 ? a.y * innerHeight : a.y));
      targetEl = document.elementFromPoint(px, py);
      showCursor(px, py, true);
    }
    if (!targetEl) return { error: "No element found at target position" };
    if (isSensitiveControl(targetEl)) {
      return { error: "Sensitive input element cannot be inspected in Design Mode" };
    }
    const cs = getComputedStyle(targetEl);
    const props = [
      "display",
      "position",
      "width",
      "height",
      "margin",
      "padding",
      "color",
      "backgroundColor",
      "fontSize",
      "fontWeight",
      "fontFamily",
      "borderRadius",
      "border",
      "gap",
      "flexDirection",
      "justifyContent",
      "alignItems",
      "zIndex",
    ];
    // Share layout hints only. Raw outerHTML can contain invisible form
    // values, event handlers, URLs, tokens or unrelated sibling content.
    const name=targetEl.tagName.toLowerCase().replace(/[^a-z0-9:-]/g,"");
    const classes=Array.from(targetEl.classList || [])
      .filter(c=>/^[a-zA-Z0-9_-]{1,48}$/.test(c)).slice(0,12);
    const layoutTag="<"+name+(classes.length?' class="'+classes.join(" ")+'"':"")+">";
    const computedCss = {};
    for (const p of props) computedCss[p] = cs[p];
    const rect = targetEl.getBoundingClientRect();
    return {
      picked: {
        url: location.href,
        selector: buildSelector(targetEl),
        tagName: targetEl.tagName.toLowerCase(),
        outerHtml: layoutTag,
        computedCss,
        textPreview: (targetEl.innerText || "").trim().slice(0, 400),
        boundingBox: {
          x: Math.max(0, rect.left),
          y: Math.max(0, rect.top),
          width: Math.max(1, Math.min(innerWidth, rect.width)),
          height: Math.max(1, Math.min(innerHeight, rect.height)),
        },
        viewport: { width: innerWidth, height: innerHeight },
      },
    };
  }

  const sensitive = redactedBoxes.length > 0 || protectedPage();
  return {
    url: location.href,
    title: (document.title || "").slice(0, 120),
    viewport: { width: innerWidth, height: innerHeight },
    items,
    redactedBoxes,
    sensitive,
    hasSensitiveFields: sensitive,
    text: (document.body.innerText || "").slice(0, 8000),
    mode: cfg?.mode || "dev",
  };
};
