import { platform } from "@/platform";
import { utf8ToB64 } from "./b64";

// Tauri webviews do not share a browser download manager. The native
// command opens the OS chooser, including Android's content provider.
export async function saveText(
  filename: string,
  content: string,
  mime = "application/json;charset=utf-8",
) {
  if (platform.native.saveDownload)
    return platform.native.saveDownload(filename, utf8ToB64(content));
  if (platform.kind === "tauri") throw Error("File picker unavailable");
  const link = document.createElement("a");
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  try {
    link.download = filename;
    link.href = url;
    document.body.appendChild(link);
    link.click();
    return true;
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}
