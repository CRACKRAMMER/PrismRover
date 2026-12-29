export const fileLimit = 10 * 1024 * 1024;
export const excel = /\.(xlsx|xls|xlsm|xlsb|ods)$/i;
export const delimited = /\.(csv|tsv)$/i;
export const image = /\.(png|jpg|jpeg|webp|gif)$/i;
export const leaf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export function address(raw: string) {
  const input = raw.trim();
  if (
    !input ||
    /[\s\\]/.test(input) ||
    (/^[a-z][\w.+-]*:/i.test(input) &&
      !/^https?:\/\//i.test(input) &&
      !/^localhost:\d+/i.test(input))
  )
    throw Error("URL");
  const url = new URL(
    /^https?:\/\//i.test(input)
      ? input
      : /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(input)
        ? "http://" + input
        : "https://" + input,
  );
  if (
    url.username ||
    url.password ||
    ["tauri.localhost", "asset.localhost", "ipc.localhost"].includes(
      url.hostname,
    ) ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    )
  )
    throw Error("URL");
  return url.href;
}
export function bytesLabel(n: number) {
  return n >= 1048576
    ? (n / 1048576).toFixed(1) + " MiB"
    : n >= 1024
      ? (n / 1024).toFixed(1) + " KiB"
      : n + " B";
}
export type Payload = { encoding: "utf-8" | "base64"; content: string };
export function toBytes(p: Payload) {
  if (p.encoding !== "base64") return new TextEncoder().encode(p.content);
  const raw = atob(p.content);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
export function base64(data: Uint8Array) {
  let s = "";
  for (let i = 0; i < data.length; i += 16384)
    s += String.fromCharCode(...data.subarray(i, i + 16384));
  return btoa(s);
}
export function decode(bytes: Uint8Array): Payload {
  if (!bytes.includes(0)) {
    try {
      return {
        content: new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes),
        encoding: "utf-8",
      };
    } catch {
      /* binary */
    }
  }
  return { content: base64(bytes), encoding: "base64" };
}
export function preflight(
  params: Payload & { path: string; worktreeId: string },
) {
  if (toBytes(params).byteLength > fileLimit) return false;
  return (
    new TextEncoder().encode(JSON.stringify(params)).length + 1024 <
    16 * 1024 * 1024
  );
}
export function suggest(name: string, existing: string[], zh: boolean) {
  const dot = name.lastIndexOf("."),
    ext = dot > 0 ? name.slice(dot) : "",
    stem = dot > 0 ? name.slice(0, dot) : name;
  const used = new Set(existing.map((n) => n.toLowerCase()));
  const prefix = stem + (zh ? "-副本" : "-copy");
  for (let i = 1; ; i++) {
    const next = prefix + (i === 1 ? "" : "-" + i) + ext;
    if (!used.has(next.toLowerCase())) return next;
  }
}
export function validCopy(name: string, source: string) {
  const ext = (s: string) =>
    s.lastIndexOf(".") > 0 ? s.slice(s.lastIndexOf(".")).toLowerCase() : "";
  return (
    !!name &&
    name.trim() === name &&
    !/[\\/:*?"<>|\x00-\x1f]/.test(name) &&
    name !== "." &&
    name !== ".." &&
    name.toLowerCase() !== source.toLowerCase() &&
    ext(name) === ext(source)
  );
}
export function preserveText(next: string, before: string) {
  const bom = before.startsWith("\uFEFF") ? "\uFEFF" : "";
  const crlf = before.includes("\r\n") && !/(^|[^\r])\n/.test(before);
  return bom + (crlf ? next.replace(/\r?\n/g, "\r\n") : next);
}

const mediaFormats = new Map(
  Object.entries({
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    wav: "audio/wav",
    flac: "audio/flac",
    ogg: "audio/ogg",
    opus: "audio/ogg",
    aac: "audio/aac",
    mp4: "video/mp4",
    m4v: "video/mp4",
    webm: "video/webm",
    ogv: "video/ogg",
    mov: "video/quicktime",
  }),
);
export const mediaType = (ext: string) => mediaFormats.get(ext);

// Resolve only workspace-relative paths. Never turn a device file link into
// a read on the remote host or navigate the workbench itself.
export function resolveReference(from: string, href: string) {
  const target = decodeURIComponent(href.split(/[?#]/, 1)[0]);
  if (!target || target.startsWith("/") || /[\\:\0]/.test(target))
    throw Error("path");
  const parts = from.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (!part || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (!parts.pop()) throw Error("path");
  }
  if (!parts.length) throw Error("path");
  return parts.join("/");
}
