export const BASELINE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function generateBridgeToken(itemId: string): string {
  const bytes = new Uint8Array(16);
  if (!globalThis.crypto?.getRandomValues) throw new Error("Secure random numbers unavailable");
  globalThis.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `mcp_${itemId}_${hex}`;
}

export function buildSandboxedDocument(
  rawHtml: string,
  extraCsp: string,
  bridgeToken: string,
): string {
  const baseCspMeta = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(BASELINE_CSP)}">`;
  // Multiple CSP meta tags intersect per W3C CSP3: any server-supplied CSP can only tighten the baseline, never weaken it.
  const trimmedExtra = extraCsp.trim();
  const extraCspMeta =
    trimmedExtra && trimmedExtra !== BASELINE_CSP
      ? `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(trimmedExtra)}">`
      : "";
  const sanitizedHtml = rawHtml
    .replace(/<meta[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, "")
    .replace(/<base\b[^>]*>/gi, "");
  const helperScript = `<script>
(function(){
  const TOKEN = ${JSON.stringify(bridgeToken).replace(/</g, "\\u003c")};
  let seq = 1;
  const waiters = new Map();
  window.addEventListener("message", function(ev){
    const d = ev.data;
    if (ev.source !== window.parent || !d || d.token !== TOKEN || d.dir !== "host") return;
    const w = waiters.get(d.id);
    if (!w) return;
    waiters.delete(d.id);
    if (d.error) w.reject(new Error(d.error));
    else w.resolve(d.result);
  });
  function invoke(action, payload){
    return new Promise(function(resolve, reject){
      const id = seq++;
      if (waiters.size >= 8) { reject(new Error("Too many concurrent requests")); return; }
      const timer = setTimeout(function(){ waiters.delete(id); reject(new Error("Panel timed out")); }, 345000);
      waiters.set(id, {
        resolve: function(value) {clearTimeout(timer);resolve(value);},
        reject: function(error) {clearTimeout(timer);reject(error);}
      });
      parent.postMessage({ token: TOKEN, dir: "app", id: id, action: action, payload: payload }, "*");
    });
  }
  window.prismMcpApp = {
    callTool: function(name, args){ return invoke("tools/call", { name: name, arguments: args || {} }); },
    readResource: function(uri){ return invoke("resources/read", { uri: uri }); },
    updateModelContext: function(text){ return invoke("ui/update-model-context", { text: String(text || "") }); }
  };
})();
</script>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">${baseCspMeta}${extraCspMeta}<style>body{margin:0;padding:10px;font-family:system-ui,-apple-system,sans-serif;font-size:14px;color-scheme:light dark;color:CanvasText;background:Canvas;}</style>${helperScript}</head><body>${sanitizedHtml}</body></html>`;
}
