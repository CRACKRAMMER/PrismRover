import { useEffect, useMemo, useRef, useState } from "react";
import { apiVersion } from "@prism-rover/extension-api";
import { currentReceipt } from "./plugin.logic";

// Third-party assets never supply markup or executable code. The only script
// in the opaque frame is this fixed, render-only viewer. No ambient commands,
// same-origin privileges, network, popups, form submission or downloads.
function viewer(instance: string) {
  return [
    '<!doctype html><meta charset="utf-8">',
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'nonce-" +
      instance +
      "'; style-src 'nonce-" +
      instance +
      "'; base-uri 'none'; form-action 'none'\">",
    '<style nonce="' +
      instance +
      '">body{font:14px/1.55 system-ui;margin:0;white-space:pre-wrap;overflow-wrap:anywhere;color:#242931}body[data-dark=true]{color:#edf2fa}</style>',
    '<body><script nonce="' + instance + '">',
    'addEventListener("message",e=>{if(e.source!==parent||e.data!=="' +
      instance +
      '"||!e.ports[0])return;',
    "const p=e.ports[0];let last=0;p.onmessage=ev=>{const v=ev.data;",
    "if(v.api!==" +
      JSON.stringify(apiVersion) +
      '||v.instance!==e.data||v.seq!==last+1||typeof v.text!=="string"||v.text.length>8192)return;',
    "last=v.seq;document.body.dataset.dark=String(v.dark);document.body.textContent=v.text;",
    'p.postMessage({type:"rendered",instance:e.data,api:v.api,seq:last})};},{once:true});',
    "</script>",
  ].join("");
}
export function IsolatedPreview({ text }: { text: string }) {
  const id = useMemo(
    () =>
      Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) =>
        x.toString(16).padStart(2, "0"),
      ).join(""),
    [],
  );
  const channel = useRef<MessagePort | null>(null);
  const sequence = useRef(0);
  const [ready, mark] = useState(false);
  const [fallback, stop] = useState(false);
  const [round, next] = useState(0);
  useEffect(() => {
    if (fallback) return;
    const p = channel.current;
    const timeout = setTimeout(() => {
      p?.close();
      stop(true);
    }, 1600);
    if (p) {
      const seq = ++sequence.current;
      p.onmessage = ({ data }) => {
        if (!currentReceipt(data, id, seq)) return;
        clearTimeout(timeout);
        mark(true);
      };
      p.postMessage({
        api: apiVersion,
        instance: id,
        seq,
        text,
        dark:
          document.documentElement.classList.contains("dark") ||
          document.documentElement.dataset.theme === "dark",
      });
    }
    return () => clearTimeout(timeout);
  }, [id, text, round, fallback]);
  useEffect(() => () => channel.current?.close(), []);
  if (fallback) return <pre>{text}</pre>;
  return (
    <iframe
      sandbox="allow-scripts"
      title="Isolated template preview"
      referrerPolicy="no-referrer"
      srcDoc={viewer(id)}
      data-ready={ready}
      onLoad={(e) => {
        const child = e.currentTarget.contentWindow;
        if (!child || typeof MessageChannel === "undefined") {
          stop(true);
          return;
        }
        channel.current?.close();
        sequence.current = 0;
        const ports = new MessageChannel();
        channel.current = ports.port1;
        // A sandboxed opaque origin has no resolvable target origin. Deliver only a
        // session nonce and render-only port to this frame's exact WindowProxy.
        child.postMessage(id, "*", [ports.port2]);
        next((n) => n + 1);
      }}
    />
  );
}
