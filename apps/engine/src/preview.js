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

  // Deep interactive DOM collector (pierces open Shadow DOM roots cleanly).
  const collectInteractive = (root, out, depth = 0) => {
    if (!root || depth > 8 || out.length >= 260) return;
    const sel =
      'a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="checkbox"],[role="menuitem"],[role="combobox"],[contenteditable="true"]';
    try {
      for (const el of root.querySelectorAll(sel)) {
        if (out.length >= 260) break;
        if (el.id === "__prismrover_vcursor") continue;
        const rects = el.getClientRects();
        if (!rects.length) continue;
        const cs = getComputedStyle(el);
        if (cs.visibility !== "visible" || cs.display === "none") continue;
        out.push(el);
      }
      for (const node of root.querySelectorAll("*")) {
        if (out.length >= 260) break;
        if (node.shadowRoot) {
          collectInteractive(node.shadowRoot, out, depth + 1);
        }
      }
    } catch {}
  };

  const controls = [];
  collectInteractive(document, controls, 0);

  // Field-level sensitive credential detection:
  // Protects real passwords, payment cards, OTP/verification codes & secret input fields
  // WITHOUT blacking out the whole page or false-positiving on developer UI text like "Design Token".
  const sensitiveAttr =
    /^(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)$/i;
  const sensitiveInputLabel =
    /\b(password|passwd|passcode|credit[\s_-]?card|card[\s_-]?number|security[\s_-]?code|cvv|cvc|pin[\s_-]?code|otp|verification[\s_-]?code|one[\s_-]?time[\s_-]?code)\b|密码|验证码|银行卡|安全码/i;

  const isSensitiveControl = (el) => {
    const tag = el.tagName;
    if (tag !== "INPUT" && tag !== "TEXTAREA") return false;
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
    return sensitiveInputLabel.test(meta);
  };

  const state = (globalThis.roverState ??= { ids: new WeakMap(), next: 0 });
  const enabled = controls.filter(
    (el) => !el.disabled && el.getAttribute("aria-disabled") !== "true",
  );

  const redactedBoxes = [];
  const items = enabled.map((el) => {
    const redacted = isSensitiveControl(el);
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
      !redacted &&
      ((el.tagName === "TEXTAREA" ||
        el.isContentEditable ||
        (el.tagName === "INPUT" &&
          !["checkbox", "radio", "button", "submit", "reset", "file", "image", "hidden"].includes(
            el.type,
          ))) &&
        !el.readOnly);
    const role = el.getAttribute("role") || el.tagName.toLowerCase();
    const fingerprint = JSON.stringify([
      label,
      role,
      el.type || "",
      el.href || "",
      !!el.disabled,
      !!el.checked,
      !!el.readOnly,
      redacted,
    ]);
    if (state.ids.get(el)?.fingerprint !== fingerprint) {
      state.ids.set(el, {
        id: "ref_" + ++state.next,
        fingerprint,
      });
    }
    const r = el.getBoundingClientRect();
    const x = Math.max(0, r.left);
    const y = Math.max(0, r.top);
    const w = Math.min(innerWidth, r.right) - x;
    const h = Math.min(innerHeight, r.bottom) - y;
    const visibleRect =
      w > 0 && h > 0
        ? [x / innerWidth, y / innerHeight, w / innerWidth, h / innerHeight]
        : undefined;
    const centerX = r.left + r.width / 2;
    const centerY = r.top + r.height / 2;
    if (redacted && w > 0 && h > 0) {
      redactedBoxes.push({ x, y, width: w, height: h });
    }
    return {
      id: state.ids.get(el).id,
      label: redacted ? `${label || "Sensitive field"} [REDACTED]` : label,
      role,
      fill,
      redacted,
      rect: visibleRect,
      cx: Math.round(centerX),
      cy: Math.round(centerY),
    };
  });

  if (a.op === "resolve_target") {
    const idx = items.findIndex((i) => i.id === a.target);
    if (idx === -1) return { error: "Control changed or not found. Refresh snapshot." };
    const el = enabled[idx];
    const item = items[idx];
    if (item.redacted) {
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
      cx: Math.max(1, Math.min(innerWidth - 1, r.left + r.width / 2)),
      cy: Math.max(1, Math.min(innerHeight - 1, r.top + r.height / 2)),
    };
  }

  if (a.op === "select_option") {
    const idx = items.findIndex((i) => i.id === a.target);
    if (idx === -1) return { error: "Select control not found" };
    const el = enabled[idx];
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
    const idx = items.findIndex((i) => i.id === a.target);
    if (idx !== -1) {
      const el = enabled[idx];
      if (items[idx].redacted) return { error: "Sensitive credential field is protected" };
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
    const cssPath = (node) => {
      const parts = [];
      let cur = node;
      while (cur && cur.nodeType === 1 && parts.length < 6) {
        let seg = cur.tagName.toLowerCase();
        if (cur.id) {
          seg += "#" + CSS.escape(cur.id);
          parts.unshift(seg);
          break;
        }
        const cls = Array.from(cur.classList || []).slice(0, 2);
        if (cls.length) seg += "." + cls.map((c) => CSS.escape(c)).join(".");
        parts.unshift(seg);
        cur = cur.parentElement;
      }
      return parts.join(" > ");
    };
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
    const computedCss = {};
    for (const p of props) computedCss[p] = cs[p];
    const rect = targetEl.getBoundingClientRect();
    return {
      picked: {
        url: location.href,
        selector: cssPath(targetEl),
        tagName: targetEl.tagName.toLowerCase(),
        outerHtml: (targetEl.outerHTML || "").slice(0, 4000),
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

  // Field-level sensitive credential signal: pauses autonomous agent writes on real
  // password/card/OTP fields without blacking out the page or false-positiving on
  // iframes or developer words like "token".
  return {
    url: location.href,
    title: (document.title || "").slice(0, 120),
    viewport: { width: innerWidth, height: innerHeight },
    items,
    redactedBoxes,
    sensitive: redactedBoxes.length > 0,
    hasSensitiveFields: redactedBoxes.length > 0,
    text: (document.body.innerText || "").slice(0, 8000),
    mode: cfg?.mode || "dev",
  };
};
