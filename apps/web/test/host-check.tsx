import { platform } from "../src/platform";
import { preflight } from "../src/components/documents/formats";
import { createRoot } from "react-dom/client";
import { TerminalView } from "../src/components/pty/TerminalView";
import { WindowDrafts } from "../src/components/documents/WindowDrafts";
import { FileDocument } from "../src/components/documents/FileDocument";
import { useDocuments, scopeOf } from "../src/store/documents";
import { useWorkbenchStore as store } from "../src/store/useWorkbenchStore";
const data = {
  inputs: [],
  writes: [],
  attaches: [],
  detached: 0,
  cancelled: false,
};
platform.native.saveDownload = async () => {
  data.cancelled = true;
  return false;
};
const events = new Map();
const disk = {
  path: "note.md",
  size: 4,
  content: "test",
  encoding: "utf-8",
  revision: "one",
};
const transport = {
  getState() {
    return { phase: "open" };
  },
  onState(fn) {
    events.set("state", fn);
    return () => events.delete("state");
  },
  on(event, fn) {
    events.set(event, fn);
    return () => events.delete(event);
  },
  async call(name, args) {
    if (name === "pty.attach") {
      data.attaches.push(args.sinceSeq);
      return { seq: 5, snapshotBase64: btoa("hello"), controlling: true, controlEpoch: 1 };
    }
    if (name === "pty.input") data.inputs.push(args.data);
    if (name === "pty.detach") data.detached++;
    if (name === "fs.readFile") return { ...disk };
    if (name === "fs.writeFile" || name === "fs.createFile") {
      data.writes.push(name);
      if (!data.online) throw Error("Offline");
      data.sent = args;
      return new Promise((resolve, reject) => {
        data.confirm = (lost) => {
          data.confirm = null;
          disk.revision += "X";
          disk.content = args.content;
          if (lost) reject(Error("Lost acknowledgement"));
          else
            resolve({
              revision: disk.revision,
              bytesWritten: disk.content.length,
            });
        };
      });
    }
    if (name === "fs.listTree") return { entries: [] };
  },
};
store.setState({
  access: "control",
  activeNodeId: "local",
  activeWorktreeId: "temp",
  locale: "en",
  transport,
});
const item = {
  scope: scopeOf(store.getState()),
  kind: "file",
  id: "one",
  path: "note.md",
};
useDocuments.getState().open(item);
function Doc() {
  const tab = useDocuments((s) => s.tabs[0]);
  return <WindowDrafts tab={tab}><FileDocument tab={tab} /></WindowDrafts>;
}
const root = createRoot(document.querySelector("#root"));
root.render(<TerminalView sessionId="local" />);
Object.assign(window, {
  data,
  preflight,
  fallback(id, path, encoding) {
    localStorage.setItem("prism.rover.disable." + id, "1");
    disk.path = path;
    disk.content =
      encoding === "base64"
        ? "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2wMkAAAAASUVORK5CYII="
        : "test";
    disk.encoding = encoding;
    const tab = { ...item, id, path };
    root.render(<WindowDrafts key={id} tab={tab}><FileDocument tab={tab} /></WindowDrafts>);
  },
  stage() {
    root.render(<Doc />);
  },
  phase(phase) {
    events.get("state")({ phase });
  },
  role(access) {
    store.setState({ access });
  },
});
