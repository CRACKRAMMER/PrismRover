import { describe, expect, it } from "vitest";
import type { ThreadEvent } from "@prism-rover/protocol";
import {
  classifyToolCall,
  toolPresentation,
  mediaDownloadName,
  extractMediaFromEvent,
  isSafeInlineMediaUrl,
  resolveToolErrorCode,
  shouldRenderToolCallRow,
} from "./toolVisibility.logic";

describe("toolVisibility.logic", () => {
  it("classifies internal rover_*, bash/shell, and workspace tools distinctly", () => {
    expect(classifyToolCall("rover_workbench_overview", "mcp")).toBe(
      "internal",
    );
    expect(classifyToolCall("rover_list_context", "mcp")).toBe("internal");
    expect(classifyToolCall("read_repo_memory", "mcp")).toBe("internal");
    expect(classifyToolCall("exec", "native", "cargo test")).toBe("shell");
    expect(classifyToolCall("run_shell", "native")).toBe("shell");
    expect(classifyToolCall("patch", "native")).toBe("workspace");
    expect(classifyToolCall("read", "native")).toBe("workspace");
  });

  it("hides internal tools on success/running and shows single-line error code on failure", () => {
    const okRes: ThreadEvent<"tool_result"> = {
      id: "r1",
      eventId: 1,
      threadId: "th_1",
      turn: 1,
      kind: "tool_result",
      timestamp: "2026-12-24T00:00:00Z",
      payload: {
        callId: "c1",
        toolName: "rover_workbench_overview",
        source: "mcp",
        ok: true,
        output: "{}",
      },
    };
    const failRes: ThreadEvent<"tool_result"> = {
      ...okRes,
      id: "r2",
      payload: {
        ...okRes.payload,
        ok: false,
        output: "Tool call rejected by host policy",
      },
    };

    expect(shouldRenderToolCallRow("internal", undefined)).toBe(false);
    expect(shouldRenderToolCallRow("internal", okRes)).toBe(false);
    expect(shouldRenderToolCallRow("internal", failRes)).toBe(true);
    expect(resolveToolErrorCode("rover_workbench_overview", failRes)).toBe(
      "MCP_E_REJECTED",
    );
    expect(shouldRenderToolCallRow("shell", okRes)).toBe(true);
  });

  it("extracts safe data-URI image/video/audio media while blocking untrusted remote URLs", () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const ev: ThreadEvent<"tool_result"> = {
      id: "r_media",
      eventId: 3,
      threadId: "th_1",
      turn: 1,
      kind: "tool_result",
      timestamp: "2026-12-24T00:00:00Z",
      payload: {
        callId: "c_media",
        toolName: "image_gen",
        source: "mcp",
        ok: true,
        output: JSON.stringify({
          _mcpContent: [
            {
              type: "image",
              data: pngBase64,
              mimeType: "image/png",
              alt: "Mock render",
            },
          ],
        }),
        media: [
          {
            kind: "image",
            url: "https://evil.example/tracker.png",
            alt: "Blocked",
          },
          {
            kind: "video",
            url: `data:video/mp4;base64,${pngBase64}`,
            alt: "Clip",
          },
        ],
      },
    };

    const extracted = extractMediaFromEvent(ev);
    expect(extracted).toHaveLength(2);
    expect(extracted.map((m) => m.kind)).toEqual(["video", "image"]);
    expect(isSafeInlineMediaUrl("https://evil.example/x.png")).toBe(false);
    expect(isSafeInlineMediaUrl(`data:image/png;base64,${pngBase64}`)).toBe(
      true,
    );
  });
});

it("keeps file commands readable and preserves distinct tool details", () => {
  expect(toolPresentation("edit_file", true, "README.md", "README.md")).toEqual(
    { title: "编辑文件", file: "README.md", subtitle: "" },
  );
  expect(
    toolPresentation("read", false, "dir\\notes.md", "dir\\notes.md"),
  ).toEqual({ title: "Read file", file: "notes.md", subtitle: "" });
  expect(
    toolPresentation("query", true, "Sales", "data/sales.sql", "运行查询"),
  ).toEqual({ title: "运行查询", file: "sales.sql", subtitle: "Sales" });
  expect(toolPresentation("plugin.abc", false, "plugin.abc").title).toBe(
    "plugin.abc",
  );
});

it("ignores malformed media, excess metadata and active formats before rendering the gallery", () => {
  const ev = {
    kind: "tool_result",
    payload: {
      media: [
        { kind: "image", url: {} },
        { kind: "image", url: "data:image/svg+xml;base64,AAAA" },
        { kind: "image", url: "data:audio/wav;base64,AAAA" },
        { kind: "video", url: "data:video/mp4;base64,AAAA", mime: 3 },
        {
          kind: "image",
          url: "data:image/png;base64,AAAA",
          alt: {},
          path: "private",
        },
      ],
      output: JSON.stringify({
        _mcpContent: [
          null,
          {
            type: "image",
            mimeType: "image/jpeg",
            data: "BBBB",
            alt: "销售图.png",
          },
        ],
      }),
    },
  } as unknown as ThreadEvent<"tool_result">;
  const media = extractMediaFromEvent(ev);
  expect(media).toHaveLength(2);
  expect(media[0]?.alt).toBeUndefined();
  expect(media[0]).not.toHaveProperty("path");
  expect(media.map((m, i) => mediaDownloadName(m, i))).toEqual([
    "image-1.png",
    "销售图.jpg",
  ]);
  expect(isSafeInlineMediaUrl("data:image/png;base64,$")).toBe(false);
  expect(
    isSafeInlineMediaUrl(
      "data:image/png;base64," + "A".repeat(4 * 1024 * 1024),
    ),
  ).toBe(false);
  expect(
    mediaDownloadName({
      kind: "video",
      url: "data:video/webm;base64,AAAA",
      alt: "Preview",
    }),
  ).toBe("Preview.webm");
});
