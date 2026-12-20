import type { State } from "@prism-rover/extension-api";
// The second window never receives a host URL, credential or command bridge.
// All data requests are handled by the extension's read-only callback.
export async function present(
  title: string,
  html: string,
  read: (query: State) => Promise<unknown>,
) {
  const key = crypto.randomUUID(),
    bus = new BroadcastChannel("present-" + key);
  let live = true;
  const stop = () => {
    if (!live) return;
    live = false;
    clearTimeout(timer);
    window.removeEventListener("pagehide", stop);
    bus.postMessage({ end: true });
    bus.close();
  };
  const timer = setTimeout(stop, 30000);
  window.addEventListener("pagehide", stop);
  bus.onmessage = async ({ data }) => {
    if (data.ready) {
      clearTimeout(timer);
      bus.postMessage({ html, title });
      return;
    }
    if (data.end) {
      stop();
      return;
    }
    if (!Number.isSafeInteger(data.id)) return;
    try {
      const result = await read(data.request);
      if (live) bus.postMessage({ id: data.id, result });
    } catch (e) {
      if (live) bus.postMessage({ id: data.id, error: String(e) });
    }
  };
  try {
    if (window.__TAURI_INTERNALS__)
      await window.__TAURI_INTERNALS__.invoke("present_document", {
        key,
        title,
      });
    else if (!window.open("?presentation=" + key, "_blank"))
      throw Error("Popup blocked");
  } catch (e) {
    stop();
    throw e;
  }
  return stop;
}
export function mount(key: string) {
  const bus = new BroadcastChannel("present-" + key);
  const iframe = document.createElement("iframe");
  iframe.sandbox.add("allow-scripts");
  iframe.style.cssText =
    "position:fixed;inset:0;width:100%;height:100%;border:0;background:white";
  const port = new MessageChannel();
  port.port1.onmessage = (e) => bus.postMessage(e.data);
  bus.onmessage = ({ data }) => {
    if (data.end) {
      iframe.remove();
      window.close();
      return;
    }
    if (data.html) {
      document.title = data.title;
      iframe.onload = () =>
        iframe.contentWindow?.postMessage({ display: true }, "*", [port.port2]);
      iframe.srcdoc = data.html;
      document.body.append(iframe);
    } else port.port1.postMessage(data);
  };
  window.addEventListener(
    "pagehide",
    () => {
      bus.postMessage({ end: true });
      bus.close();
      port.port1.close();
    },
    { once: true },
  );
  bus.postMessage({ ready: true });
}
