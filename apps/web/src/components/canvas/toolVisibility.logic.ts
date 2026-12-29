import type { MediaAttachment, ThreadEvent } from "@prism-rover/protocol";

export type ToolDisplayCategory = "shell" | "workspace" | "internal";

const INTERNAL_EXACT = new Set([
  "read_repo_memory",
  "read_diff_comments",
  "ask_user_question",
  "request_approval",
]);

const SHELL_NAMES = new Set([
  "exec",
  "run_shell",
  "bash",
  "sh",
  "zsh",
  "shell",
  "commandExecution",
  "command_execution",
  "terminal",
]);

/**
 * Classifies a tool call so the timeline shows bash/terminal commands prominently,
 * folds workspace edits/reads into compact summaries, and silences built-in internal
 * module calls (`rover_*`, internal MCP plumbing) unless they fail.
 */
export function classifyToolCall(
  toolName: string,
  _source?: string,
  command?: string,
): ToolDisplayCategory {
  const clean = (toolName ?? "").trim();
  const lower = clean.toLowerCase();
  if (
    lower.startsWith("rover_") ||
    lower.startsWith("prover_") ||
    lower.startsWith("prismrover_") ||
    INTERNAL_EXACT.has(lower)
  ) {
    return "internal";
  }
  if (
    SHELL_NAMES.has(clean) ||
    SHELL_NAMES.has(lower) ||
    Boolean(command?.trim())
  ) {
    return "shell";
  }
  return "workspace";
}

/**
 * Internal module calls are hidden when succeeded (or running); when failed they remain
 * visible as a compact single-line collapsible error-code row.
 */
export function shouldRenderToolCallRow(
  category: ToolDisplayCategory,
  resultEv?: ThreadEvent<"tool_result">,
): boolean {
  if (category !== "internal") return true;
  return resultEv?.payload.ok === false;
}

/**
 * Extracts a concise machine-readable error code for failed tool calls.
 */
export function resolveToolErrorCode(
  toolName: string,
  resultEv?: ThreadEvent<"tool_result">,
): string {
  const explicit = resultEv?.payload.errorCode?.trim();
  if (explicit) return explicit;
  const out = (resultEv?.payload.output ?? "").toLowerCase();
  const isRover = toolName.toLowerCase().startsWith("rover_");
  if (out.includes("timeout") || out.includes("timed out")) {
    return isRover ? "MCP_E_TIMEOUT" : "E_TIMEOUT";
  }
  if (
    out.includes("denied") ||
    out.includes("rejected") ||
    out.includes("declined") ||
    out.includes("permission")
  ) {
    return isRover ? "MCP_E_REJECTED" : "E_PERMISSION_DENIED";
  }
  if (out.includes("not found")) return "E_NOT_FOUND";
  return isRover ? "MCP_E_INTERNAL" : "E_TOOL_FAILED";
}

// Raster images and ordinary media containers only. Ignore SVG, URLs,
// unbounded media or malformed old records before rendering any component.
const SAFE_DATA_MEDIA_RE =
  /^data:(image\/(?:png|jpeg|webp|avif|gif)|video\/(?:ogg|webm|mp4|quicktime)|audio\/(?:mpeg|wav|ogg|mp4|webm|flac));base64,/i;
const INLINE_MEDIA_LIMIT = 4 * 1024 * 1024;

function inlineMime(url: unknown): string | undefined {
  if (typeof url !== "string" || url.length > INLINE_MEDIA_LIMIT) return;
  const match = SAFE_DATA_MEDIA_RE.exec(url);
  if (!match) return;
  const data = url.slice(match[0].length);
  if (
    !data ||
    data.length % 4 === 1 ||
    (data.endsWith("=") && data.length % 4 !== 0) ||
    !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)
  )
    return;
  return match[1]?.toLowerCase();
}

export function isSafeInlineMediaUrl(url: string): boolean {
  return inlineMime(url) !== undefined;
}

export function mediaDownloadName(item: MediaAttachment, index = 0): string {
  const mime = inlineMime(item.url);
  const ext = mime?.split("/")[1] ?? "bin";
  const extension =
    (
      {
        mpeg: "mp3",
        jpeg: "jpg",
        quicktime: "mov",
        mp4: mime === "audio/mp4" ? "m4a" : "mp4",
      } as Record<string, string>
    )[ext] || ext;
  const fallback = item.kind + "-" + (index + 1);
  let stem = (typeof item.alt === "string" ? item.alt : "")
    .replace(/\.[A-Za-z0-9]{1,6}$/u, "")
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N} _-]+/gu, "_")
    .trim()
    .slice(0, 64)
    .replace(/^_+|_+$/g, "");
  if (!stem || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem)) stem = fallback;
  return stem + "." + extension;
}

/**
 * Extracts safe inline media attachments (`image` / `video` / `audio`) from a
 * `tool_result` or `assistant_message` event for native main-session rendering.
 */
export function extractMediaFromEvent(
  ev: ThreadEvent<"tool_result"> | ThreadEvent<"assistant_message">,
): MediaAttachment[] {
  const out: MediaAttachment[] = [];
  const seen = new Set<string>();
  let budget = INLINE_MEDIA_LIMIT;
  const pushIfSafe = (item: MediaAttachment) => {
    if (
      out.length >= 16 ||
      typeof item?.url !== "string" ||
      item.url.length > budget ||
      seen.has(item.url)
    )
      return;
    const mime = inlineMime(item.url);
    if (
      !mime ||
      !mime.startsWith(item.kind + "/") ||
      (item.mime != null &&
        (typeof item.mime !== "string" || item.mime.toLowerCase() !== mime))
    )
      return;
    seen.add(item.url);
    budget -= item.url.length;
    const alt =
      typeof item.alt === "string"
        ? item.alt.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 256)
        : undefined;
    out.push({ kind: item.kind, url: item.url, mime, alt });
  };

  const payloadMedia = ev.payload.media;
  if (Array.isArray(payloadMedia)) {
    for (const m of payloadMedia.slice(0, 128)) {
      if (
        m &&
        (m.kind === "image" || m.kind === "video" || m.kind === "audio")
      ) {
        pushIfSafe(m);
      }
    }
  }

  if (ev.kind === "tool_result" && typeof ev.payload.output === "string") {
    const trimmed = ev.payload.output.trim();
    if (trimmed.length <= INLINE_MEDIA_LIMIT && trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as {
          _mcpContent?: Array<{
            type?: string;
            data?: string;
            mimeType?: string;
            alt?: string;
          }>;
          imageBase64?: string;
          format?: string;
          title?: string;
        };
        if (Array.isArray(parsed?._mcpContent)) {
          for (const block of parsed._mcpContent.slice(0, 128)) {
            if (
              !block ||
              (block.mimeType != null && typeof block.mimeType !== "string")
            )
              continue;
            if (
              (block.type === "image" ||
                block.type === "video" ||
                block.type === "audio") &&
              typeof block.data === "string" &&
              block.data.length > 0
            ) {
              const fallbackMime =
                block.type === "video"
                  ? "video/mp4"
                  : block.type === "audio"
                    ? "audio/mpeg"
                    : "image/png";
              const mime =
                block.mimeType ||
                (block.data.startsWith("data:")
                  ? inlineMime(block.data)
                  : fallbackMime);
              if (!mime) continue;
              const url = block.data.startsWith("data:")
                ? block.data
                : `data:${mime};base64,${block.data}`;
              pushIfSafe({
                kind: block.type,
                url,
                mime,
                alt: block.alt || "Generated media",
              });
            }
          }
        }
        if (
          typeof parsed.imageBase64 === "string" &&
          parsed.imageBase64.length > 0
        ) {
          const mime =
            parsed.format === "jpeg" || parsed.format === "jpg"
              ? "image/jpeg"
              : parsed.format === "webp"
                ? "image/webp"
                : "image/png";
          pushIfSafe({
            kind: "image",
            url: `data:${mime};base64,${parsed.imageBase64}`,
            mime,
            alt: parsed.title || "Generated image",
          });
        }
      } catch {
        // Non-JSON tool output — ignore.
      }
    }
  }

  return out;
}

const activityTitles = new Map<string, [string, string]>([
  ["read", ["Read file", "读取文件"]],
  ["read_file", ["Read file", "读取文件"]],
  ["edit_file", ["Edit file", "编辑文件"]],
  ["write_file", ["Write file", "写入文件"]],
  ["patch", ["Edit file", "编辑文件"]],
  ["apply_patch", ["Apply patch", "应用补丁"]],
  ["list", ["List directory", "列出目录"]],
  ["list_files", ["List files", "列出文件"]],
  ["search", ["Search", "搜索"]],
  ["search_files", ["Search files", "搜索文件"]],
  ["exec", ["Run command", "执行命令"]],
  ["run_shell", ["Run command", "执行命令"]],
  ["webSearch", ["Search web", "搜索网页"]],
]);

/** The file button owns the path. Don't repeat it or lose the action on narrow screens. */
export function toolPresentation(
  tool: string,
  zh: boolean,
  summary?: string,
  path?: string,
  label?: string,
) {
  const file = path?.split(/[/\\]/).pop();
  const title = label || activityTitles.get(tool)?.[zh ? 1 : 0] || tool;
  const detail = (summary ?? "").trim();
  return {
    title,
    file,
    subtitle:
      !detail ||
      [file, path, title, tool, tool + " " + path, tool + " " + file].includes(
        detail,
      )
        ? ""
        : detail,
  };
}
